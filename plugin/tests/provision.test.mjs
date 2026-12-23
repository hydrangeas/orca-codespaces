import test from 'node:test'
import assert from 'node:assert/strict'
import { provisionHandler } from '../src/provision.ts'
import { operationGuard } from '../src/connection.ts'

const account = { id: 7, login: 'demo' }
const input = { account, repository: 'Team/Web', confirmed: true }
const signal = new AbortController().signal

function mock({ spaces = [], fail, name = 'team/web', switchUser = false } = {}) {
  const posts = []
  let checks = 0
  const run = async args => {
    if (args.includes('POST')) {
      posts.push(args)
      if (fail) throw new Error(fail)
      return ''
    }
    if (args.includes('/user')) return JSON.stringify(++checks === 3 && switchUser ? { ...account, id: 8 } : account)
    if (args.includes('/user/codespaces')) return JSON.stringify([{ total_count: spaces.length, codespaces: spaces }])
    if (args.includes('/repos/team/web')) return JSON.stringify({ full_name: name, id: 15 })
    throw new Error('unexpected')
  }
  return { run, posts }
}

test('only confirmed, explicit repository names can reach GitHub', async () => {
  let calls = 0
  for (const request of [{ ...input, confirmed: false }, ...['a/..','team/web/extra','team/web?ref=x','team/web;id','web'].map(repository => ({ ...input, repository }))]) {
    assert.equal((await provisionHandler()(async () => { calls++ }, request, signal)).status, 'error')
  }
  assert.equal(calls, 0)
})

test('existing stopped workspace, changed account, redirect and cancellation prevent creation', async () => {
  const space = { id: 1, name: 'one', state: 'Shutdown', owner: account, repository: { name: 'Web', owner: { login: 'TEAM' } } }
  for (const config of [{ spaces: [space] }, { switchUser: true }, { name: 'team/other' }, { cancel: true }]) {
    const { run, posts } = mock(config)
    const result = await provisionHandler()(run, input, config.cancel ? AbortSignal.abort() : signal)
    assert.equal(result.status, 'error')
    assert.equal(posts.length, 0)
  }
})

for (const fail of [undefined, 'TIMEOUT']) {
  test('one repository POST across concurrent and repeated requests, result ' + (fail ?? 'accepted'), async () => {
    const { run, posts } = mock({ fail })
    const create = operationGuard()(provisionHandler())
    const first = create(run, input, signal)
    assert.equal((await create(run, input, signal)).status, 'error')
    assert.equal((await first).status, fail ? 'unknown' : 'submitted')
    assert.equal((await create(run, input, signal)).status, 'error')
    assert.deepEqual(posts, [['api', '--hostname', 'github.com', '--method', 'POST', '/user/codespaces',
      '-F', 'repository_id=15', '-F', 'multi_repo_permissions_opt_out=true']])
  })
}
