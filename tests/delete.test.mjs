import test from 'node:test'
import assert from 'node:assert/strict'
import { deleteSpace } from '../src/delete.ts'
import { msg } from '../src/messages.ts'

const account = { id: 17, login: 'demo' }
const other = { id: 18, login: 'other' }
const target = { account, id: 9, name: 'demo-one', owner: 'team', repo: 'app', branch: 'main', state: 'Shutdown' }
const request = { mode: 'delete', target, confirmed: true }
const raw = { id: 9, name: target.name, owner: account, state: target.state,
  repository: { name: target.repo, owner: { login: target.owner } }, git_status: { ref: 'main' } }
const empty = [{ total_count: 0, codespaces: [] }]
const missing = new Error('HTTP_404')
const api = ['api', '--hostname', 'github.com', '--method']
const user = [...api, 'GET', '/user', '--jq', '{login, id}']
const get = [...api, 'GET', '/user/codespaces/demo-one']
const remove = [...api, 'DELETE', '/user/codespaces/demo-one']
const list = [...api, 'GET', '--paginate', '--slurp', '/user/codespaces']

function fake(...answers) {
  const calls = []
  async function run(args) {
    calls.push(args)
    const answer = answers.shift()
    if (answer instanceof Error) throw answer
    return JSON.stringify(answer)
  }
  return { calls, send(input = request, session = () => ({ phase: 'idle' }), relay = async () => undefined,
    signal = new AbortController().signal) {
    return deleteSpace(run, input, signal, session, relay)
  } }
}

test('preview never sends DELETE even when the target is unchanged', async () => {
  const gh = fake(account, raw, account)
  assert.deepEqual(await gh.send({ mode: 'preview', target }), { status: 'preview', target })
  assert.deepEqual(gh.calls, [user, get, user])
})

test('preview reads fresh metadata without waking the host, delete verifies it again', async () => {
  const current = { ...raw, git_status: { ref: 'main', has_uncommitted_changes: true, has_unpushed_changes: false } }
  const gh = fake(account, current, account, account, current, account, {})
  const preview = await gh.send({ mode: 'preview', target })
  assert.equal(preview.status, 'preview')
  assert.equal(preview.target.uncommitted, true)
  assert.equal(preview.target.unpushed, false)
  assert.deepEqual(gh.calls, [user, get, user])
  assert.deepEqual(await gh.send({ ...request, target: preview.target }), { status: 'submitted' })
  assert.deepEqual(gh.calls, [user, get, user, user, get, user, remove])
})

test('changed losses, branch or running state require fresh confirmation', async () => {
  for (const change of [{ state: 'Available' }, { git_status: { ref: 'main', has_unpushed_changes: true } },
    { git_status: { ref: 'changed' } }, { git_status: { ref: 'main', has_uncommitted_changes: false } }]) {
    const gh = fake(account, { ...raw, ...change }, account)
    const result = await gh.send()
    assert.equal(result.status, 'preview')
    assert.deepEqual(result.message, msg.deleteChanged)
    assert.deepEqual(gh.calls, [user, get, user])
  }
})

test('unconfirmed, invalid, cancelled, connected or relaying targets cannot be deleted', async () => {
  for (const args of [
    [{ ...request, confirmed: false }], [{ ...request, mode: 'other' }],
    [{ ...request, target: { ...target, name: '../demo' } }],
    [request, undefined, undefined, AbortSignal.abort()],
    [request, () => ({ phase: 'ready', alias: 'orca-cs-17-9' })],
    [request, undefined, async () => 'orca-cs-17-9'],
    [request, undefined, async () => { throw Error('unknown') }]
  ]) {
    const gh = fake(account, raw, account)
    assert.equal((await gh.send(...args)).status, 'error')
    assert.ok(!gh.calls.some(args => args.includes('DELETE')))
  }
})

test('session checks distinguish an unknown destination from a connection to the target', async () => {
  for (const [state, message] of [
    [{ phase: 'busy' }, msg.busy],
    [{ phase: 'busy', alias: 'orca-cs-17-9' }, msg.deleteConnected]
  ]) {
    const early = fake()
    assert.deepEqual(await early.send(request, () => state), { status: 'error', message })
    assert.deepEqual(early.calls, [])

    let live = { phase: 'idle' }
    const gh = fake(account, raw, account)
    const result = await gh.send(request, () => live, async () => { live = state })
    assert.deepEqual(result, { status: 'error', message })
    assert.deepEqual(gh.calls, [user, get, user])
  }
})

test('rejects ID, name, owner, repository or account drift before DELETE', async () => {
  for (const answers of [[other], [account, raw, other], [missing], [account, raw, missing],
    ...[{ id: 10 }, { name: 'new' }, { owner: other }, { repository: { ...raw.repository, name: 'new' } }]
      .map(change => [account, { ...raw, ...change }, account])]) {
    const gh = fake(...answers)
    assert.equal((await gh.send()).status, 'error')
    assert.ok(!gh.calls.some(args => args.includes('DELETE') || args.includes('--paginate')))
  }
})

test('a repository transfer blocks deletion even when the Codespace owner and ID match', async () => {
  const moved = { ...raw, repository: { ...raw.repository, owner: { login: 'another-team' } } }
  const gh = fake(account, moved, account)
  assert.deepEqual(await gh.send(), { status: 'error', message: msg.accountOrSpaceChanged })
  assert.deepEqual(gh.calls, [user, get])
})

test('cancellation during the relay check prevents DELETE', async () => {
  const controller = new AbortController()
  const gh = fake(account, raw, account)
  const result = await gh.send(request, undefined, async () => controller.abort(), controller.signal)
  assert.equal(result.status, 'error')
  assert.ok(!gh.calls.some(args => args.includes('DELETE')))
})

test('404 on GET or DELETE requires absence by ID on a complete same-account list', async () => {
  for (const before of [[account, missing], [account, raw, account, missing]]) {
    const gh = fake(...before, account, empty, account)
    const result = await gh.send()
    assert.equal(result.status, 'absent')
    assert.deepEqual(result.snapshot.spaces, [])
    assert.deepEqual(gh.calls, [user, get, ...(before.length === 4 ? [user, remove] : []), user, list, user])
    const secondPage = [
      { total_count: 2, codespaces: [{ ...raw, id: 12, name: 'other' }] },
      { total_count: 2, codespaces: [{ ...raw, name: 'renamed' }] }
    ]
    for (const after of [[other], [account, empty, other], [account, missing],
      [account, secondPage.slice(0, 1), account], [account, secondPage, account]]) {
      const denied = fake(...before, ...after)
      assert.equal((await denied.send()).status, 'error')
      assert.equal(denied.calls.filter(args => args.includes('DELETE')).length, before.length === 4 ? 1 : 0)
    }
  }
})

test('a lost DELETE response leaves the outcome unknown without retrying or exposing CLI output', async () => {
  for (const code of ['TIMEOUT', 'NETWORK', 'HTTP_408', 'HTTP_500', 'HTTP_503', 'CLI', 'sensitive data']) {
    const gh = fake(account, raw, account, new Error(code))
    assert.deepEqual(await gh.send(), { status: 'unknown' })
    assert.deepEqual(gh.calls, [user, get, user, remove])
  }
})

test('preflight errors and explicit DELETE rejections retain their specific diagnostics', async () => {
  const preflight = fake(account, new Error('TIMEOUT'))
  assert.deepEqual(await preflight.send(), { status: 'error', message: msg.ghTimeout })
  assert.deepEqual(preflight.calls, [user, get])
  for (const [code, message] of [
    ['HTTP_403', msg.ghForbidden], ['HTTP_422', msg.deleteFailed], ['RATE_LIMIT', msg.ghLimit]
  ]) {
    const gh = fake(account, raw, account, new Error(code))
    assert.deepEqual(await gh.send(), { status: 'error', message })
    assert.deepEqual(gh.calls, [user, get, user, remove])
  }
})

test('workspace cleanup requires the same dedicated PR on preview and confirmation', async () => {
  const offer = { id: 'removed', ref: 'team/app#7', repoId: 11 }
  const original = { ...raw, repository: { ...raw.repository, id: 11 } }
  for (const space of [original, { ...raw, display_name: 'app-pr-7' }, { ...original, display_name: 'app-pr-7', pulls_url: '/pulls/8' },
    { ...original, display_name: 'app-pr-7', state: 'Deleting' }]) {
    for (const mode of ['preview', 'delete']) {
      const gh = fake(account, space, account, {})
      assert.deepEqual(await gh.send({ ...request, mode, offer }), { status: 'error', message: msg.accountOrSpaceChanged })
      assert.deepEqual(gh.calls, [user, get])
    }
  }
  const gh = fake(account, { ...original, display_name: 'app-pr-7' }, account, {})
  assert.equal((await gh.send({ ...request, offer })).status, 'submitted')
  assert.deepEqual(gh.calls, [user, get, user, remove])
})
