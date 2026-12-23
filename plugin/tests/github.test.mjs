import test from 'node:test'
import assert from 'node:assert/strict'
import { diagnose, listSpaces } from '../src/github.ts'

const account = { login: 'example', id: 12 }
const other = { login: 'other', id: 13 }
const userArgs = ['api', '--hostname', 'github.com', '--method', 'GET', '/user', '--jq', '{login, id}']
const statusArgs = ['auth', 'status', '--hostname', 'github.com', '--json', 'hosts',
  '--jq', '[.hosts["github.com"][] | {login, active, state, scopes}]']
const listArgs = ['api', '--hostname', 'github.com', '--method', 'GET', '--paginate', '--slurp', '/user/codespaces']
const entry = {
  id: 1, owner: account, name: 'dev-one', state: 'Starting',
  repository: { name: 'project', owner: { login: 'team' } },
  git_status: { ref: 'topic', has_uncommitted_changes: true },
  pulls_url: 'https://api.github.com/repos/team/project/pulls/15'
}
function fake(...answers) {
  const calls = []
  return {
    calls,
    async run(args) {
      calls.push(args)
      const answer = answers.shift()
      if (answer instanceof Error) throw answer
      return JSON.stringify(answer)
    }
  }
}

test('diagnostics return only identity and availability', async () => {
  const gh = fake({ ...account, email: 'unused' })
  assert.deepEqual(await diagnose(gh.run, false, '1.10'), {
    value: { account, scope: 'unknown', others: null, ssh: false, api: '1.10' }
  })
  assert.deepEqual(gh.calls, [userArgs, statusArgs])
})

test('reads 31 environments over two pages with only fixed GET arguments', async () => {
  const first = Array.from({ length: 30 }, (_, i) => ({ ...entry, id: i + 1, name: 'dev-' + i }))
  const gh = fake(account, [
    { total_count: 31, codespaces: first },
    { total_count: 31, codespaces: [{ ...entry, id: 31, state: 'Available' }] }
  ], account)
  const { value } = await listSpaces(gh.run, account)
  assert.deepEqual(gh.calls, [userArgs, listArgs, userArgs])
  assert.equal(value.spaces.length, 31)
  assert.deepEqual(value.spaces[0], {
    id: 1, name: 'dev-0', owner: 'team', repo: 'project', branch: 'topic',
    state: 'Starting', uncommitted: true, pr: 15
  })
  assert.equal(value.spaces[30].state, 'Available')
})

test('rejects account changes before or during fetching, including mixed pages', async () => {
  const empty = [{ total_count: 0, codespaces: [] }]
  const switched = fake(other)
  assert.ok((await listSpaces(switched.run, account)).error)
  assert.deepEqual(switched.calls, [userArgs])
  assert.ok((await listSpaces(fake(account, empty, other).run, account)).error)
  const mixed = [{ total_count: 1, codespaces: [{ ...entry, owner: other }] }]
  assert.ok((await listSpaces(fake(account, mixed, account).run, account)).error)
  assert.deepEqual((await listSpaces(fake(account, empty, account).run, account)).value.spaces, [])
})

test('never returns partial lists, samples or raw error details', async () => {
  for (const reply of [new Error('private details'), [], null, [{ total_count: 2, codespaces: [entry] }]]) {
    const result = await listSpaces(fake(account, reply, account).run, account)
    assert.ok(result.error)
    assert.equal(result.value, undefined)
    for (const message of Object.values(result.error)) assert.doesNotMatch(message, /private details/)
  }
})

test('reports safe diagnostics without returning raw GitHub output', async () => {
  const { failureCode } = await import('../src/windows.mjs')
  for (const [stderr, label] of [
    ['gh: private details (HTTP 403)', 'HTTP 403'],
    ['unknown flag: --slurp', 'GH-VERSION'],
    ['gh: rate limit exceeded (HTTP 403)', 'GH-LIMIT'],
    ['dial tcp: private details', 'GH-NETWORK'],
    ['private details', 'GH-CLI']
  ]) {
    const gh = fake(account, new Error(failureCode(stderr)))
    const result = await listSpaces(gh.run, account)
    for (const message of Object.values(result.error)) assert.ok(message.startsWith(label))
    for (const message of Object.values(result.error)) assert.doesNotMatch(message, /private details/)
  }
  const result = await listSpaces(fake(account, [{ total_count: 1, codespaces: [] }]).run, account)
  for (const message of Object.values(result.error)) assert.match(message, /GH-COUNT/)
})

test('only allows list retry for a verified identity and non-auth list errors', async () => {
  const denied = new Error('HTTP_403')
  assert.equal((await listSpaces(fake(account, denied).run, account)).retry, 'list')
  assert.equal((await listSpaces(fake(denied).run, account)).retry, 'account')
  assert.equal((await listSpaces(fake(account, new Error('HTTP_401')).run, account)).retry, 'account')
  assert.equal((await listSpaces(fake(other).run, account)).retry, undefined)
})

test('discovers github.com logins without accepting commands or exporting extra fields', async () => {
  const gh = fake(account, [
    { login: account.login, active: true, state: 'success' },
    { login: 'another_user', active: false, state: 'success', extra: 'unused' },
    { login: 'another_USER', active: false, state: 'success' },
    { login: 'expired', active: false, state: 'error' },
    { login: 'invalid;command', active: false, state: 'success' }
  ])
  const result = await diagnose(gh.run, true, '1.10')
  assert.deepEqual(gh.calls, [userArgs, statusArgs])
  assert.deepEqual(result.value.others, [
    { login: 'another_USER', verified: true, scope: 'unknown' },
    { login: 'expired', verified: false, scope: 'unknown' }
  ])
})

test('discards discovery when active login changes during the check', async () => {
  const gh = fake(account, [{ login: 'second', active: true, state: 'success' }])
  assert.match((await diagnose(gh.run, true, '1.10')).error.ja, /認証先が変更されました/)
})

test('checks exact scope names independently and never returns the raw scopes', async () => {
  for (const [scopes, expected] of [
    ['gist, read:org, repo, workflow', 'missing'],
    ['codespace:secrets, repo', 'missing'],
    ['repo, codespace, workflow', 'present'],
    [undefined, 'unknown'], ['', 'unknown']
  ]) {
    const gh = fake(account, [
      { login: account.login, active: true, state: 'success', scopes },
      { login: 'second', active: false, state: 'success', scopes: 'repo' }
    ])
    const { value } = await diagnose(gh.run, true, '1.10')
    assert.equal(value.scope, expected)
    assert.equal(value.others[0].scope, 'missing')
    assert.equal(JSON.stringify(value).includes('repo'), false)
    assert.deepEqual(gh.calls, [userArgs, statusArgs])
  }
})

test('clipboard text is one fixed command without a trailing newline', async () => {
  const { commandText } = await import('../src/commands.ts')
  assert.equal(commandText({ action: 'refresh' }), 'gh auth refresh --hostname github.com --scopes codespace')
  assert.equal(commandText({ action: 'switch', login: 'example_test-1' }),
    'gh auth switch --hostname github.com --user example_test-1')
  for (const login of ['-flag', 'bad name', 'name\n', 'user;echo', '$(echo)', '']) {
    assert.throws(() => commandText({ action: 'switch', login }))
  }
  assert.throws(() => commandText({ action: 'other' }))
})
