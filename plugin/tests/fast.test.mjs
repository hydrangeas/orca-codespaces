import assert from 'node:assert/strict'
import test from 'node:test'
import { operationGuard } from '../src/connection.ts'
import { fastHandler } from '../src/fast.ts'
import { readConfig } from '../src/tunnel.mjs'

const target = { account: { id: 5, login: 'dev' }, id: 7, name: 'space', state: 'Available', owner: 'org', repo: 'app', branch: 'main' }
const alias = 'orca-cs-5-7'
const signal = new AbortController().signal
const start = { action: 'start', target }

function setup(change = {}) {
  const calls = []
  const backend = {
    async checkRestore() {},
    async managedRoutes() { return [] },
    async switchRoute() { return 'new' },
    async inspect() { return null },
    async prepare() { return { revision: 'one', login: 'dev' } },
    async launch(_, id) { calls.push(id); return { alias: id } },
    async stop(id) { calls.push(id); return null }
  }
  const handle = fastHandler(backend, () => ({
    paths: { ssh: 'ssh' },
    async run(args) {
      calls.push(args[4])
      return JSON.stringify(args[5] === '/user' ? target.account : {
        id: 7, name: 'space', state: 'Available', owner: target.account, repository: { owner: { login: 'org' }, name: 'app' },
        git_status: { ref: 'main' }, ...change
      })
    }
  }))
  return { calls, handle: operationGuard()(handle), backend }
}

test('fast path rejects concurrent starts and rechecks account and target before launch', async () => {
  const { handle, calls } = setup()
  assert.equal((await handle({ action: 'start' }, signal)).status, 'error')
  assert.deepEqual(calls, [])
  const results = await Promise.all([handle(start, signal), handle(start, signal)])
  assert.deepEqual(results.map(r => r.status), ['ready', 'error'])
  assert.deepEqual(calls, ['GET', 'GET', 'GET', alias])
})

test('stop needs no GitHub calls and changed or stopped targets never launch', async () => {
  for (const change of [{ id: 8 }, { state: 'Shutdown' }, { owner: { id: 9 } }, { git_status: { ref: 'other' } }]) {
    const { handle, calls } = setup(change)
    assert.equal((await handle(start, signal)).status, 'error')
    assert.ok(calls.every(c => c === 'GET'))
  }
  const { handle, calls, backend } = setup()
  let revision = 0
  backend.prepare = async () => ({ revision: String(++revision) })
  assert.equal((await handle(start, signal)).status, 'error')
  await handle({ action: 'stop', generation: 'old' }, signal)
  assert.deepEqual(calls, ['GET', 'GET', 'GET', 'old'])
})

test('proxy configuration must match target, key, paths and host policy across platforms', () => {
  for (const [gh, home] of [['/usr/bin/gh', '/home/dev'], ['/opt/homebrew/bin/gh', '/Users/dev'],
    ['C:/Program Files/GitHub CLI/gh.exe', 'C:/Users/test user']]) {
    const paths = { gh, key: home + '/.ssh/codespaces.auto' }
    const proxy = '"' + gh + '" cs ssh -c space --stdio -- -i "' + paths.key + '"'
    const config = ['Host ' + alias, 'User dev', 'IdentityFile "' + paths.key + '"', 'IdentitiesOnly yes',
      'ProxyCommand ' + proxy, 'StrictHostKeyChecking accept-new', 'UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts'].join('\r\n')
    assert.equal(readConfig(config, paths, alias, 'space').original, proxy)
    for (const bad of [config + '\nHost *', config.replace('-c space', '-c other'), config.replace('accept-new', 'no')])
      assert.throws(() => readConfig(bad, paths, alias, 'space'))
  }
})

test('managed ProxyCommand is reversible and rejects edited files', async () => {
  const { route } = await import('../src/tunnel.mjs')
  const paths = { gh: 'C:/Program Files/gh.exe', key: 'C:/Users/Test/.ssh/codespaces.auto' }
  const normal = '"C:/Program Files/gh.exe" cs ssh -c space --stdio -- -i "C:\\Users\\Test\\.ssh/codespaces.auto"'
  const proxy = '"C:/Program Files/dotnet.exe" "C:/test/relay.dll" proxy ' + alias
  for (const newline of ['\n', '\r\n']) {
    const text = ['Host ' + alias, '  User dev', '  IdentityFile "' + paths.key + '"', '  IdentitiesOnly yes',
      '  ProxyCommand ' + normal, '  StrictHostKeyChecking accept-new', '  UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts', ''].join(newline)
    const { fixed } = route(text, paths, alias, 'space', proxy)
    const next = route(fixed, paths, alias, undefined, proxy)
    const offline = { key: paths.key }
    assert.equal(route(fixed, offline, alias, undefined, proxy).normal, text)
    assert.throws(() => route(fixed, { ...paths, gh: 'C:/other/gh.exe' }, alias, 'space', proxy))
    assert.throws(() => route(fixed.replace('User dev', 'User other'), offline, alias, undefined, proxy))
    assert.equal(next.normal, text)
    assert.equal(next.fixed, fixed)
    for (const bad of [fixed.replace('relay.dll', 'other.dll'), fixed.replace('User dev', 'User other'), fixed + 'Host *'])
      assert.throws(() => route(bad, paths, alias, 'space', proxy))
  }
})

test('restore stops only the confirmed session before editing, even offline', async () => {
  const { handle, backend, calls } = setup()
  const route = { alias, revision: 'known' }
  backend.managedRoutes = async () => [route]
  backend.inspect = async () => ({ generation: 'current', alias })
  backend.switchRoute = async (_, id, rev, enable) => calls.push([id, rev, enable])
  const request = { action: 'restore', route }
  assert.equal((await handle(request, signal)).status, 'error')
  assert.equal((await handle({ ...request, generation: 'stale' }, signal)).status, 'error')
  assert.deepEqual(calls, [])
  assert.equal((await handle({ ...request, generation: 'current' }, signal)).restored, alias)
  assert.deepEqual(calls, ['current', [alias, route.revision, false]])
})

test('failed automatic configuration stops newly launched relay', async () => {
  const { handle, backend, calls } = setup()
  backend.launch = async () => ({ generation: 'new', alias })
  backend.switchRoute = async () => { throw new Error('include') }
  assert.equal((await handle(start, signal)).status, 'error')
  assert.equal(calls.at(-1), 'new')
})

test('local inventory ignores unrelated files and separates configured hosts, pins and managed routes', async t => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { localFiles } = await import('../src/tunnel.mjs')
  const directory = await mkdtemp(join(tmpdir(), 'orca-inventory-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const paths = { key: join(directory, 'codespaces.auto') }
  await writeFile(join(directory, 'unrelated.conf'), '# OrcaCodespaces-v1 marker')
  await writeFile(join(directory, alias + '.conf'), 'Host ' + alias)
  await writeFile(join(directory, alias + '.known_hosts'), '')
  assert.deepEqual(await localFiles(paths), { configured: [alias], trusted: [], routes: [] })
  await writeFile(join(directory, alias + '.known_hosts'), 'test')
  await writeFile(join(directory, alias + '.conf'), '# OrcaCodespaces-v1 marker')
  const result = await localFiles(paths)
  assert.deepEqual(result.trusted, [alias])
  assert.deepEqual(result.routes.map(r => r.alias), [alias])
  assert.match(result.routes[0].revision, /^[a-f0-9]{64}$/)
})

test('a new connection blocks unconfirmed stop and restore before writing', async () => {
  const { handle, backend } = setup()
  const route = { alias, revision: 'known' }
  backend.managedRoutes = async () => [route]
  backend.inspect = async () => ({ alias, generation: 'current', active: 1 })
  let writes = 0
  const guards = []
  backend.stop = async (_, __, onlyIdle) => { guards.push(onlyIdle); throw new Error('changed') }
  backend.switchRoute = async () => { writes++ }
  for (const action of ['stop', 'restore']) {
    const result = await handle({ action, generation: 'current', route, onlyIdle: true }, signal)
    assert.equal(result.status, 'error')
  }
  assert.deepEqual(guards, [true, true])
  assert.equal(writes, 0)
})

test('an edited configuration prevents disconnecting a working relay', async () => {
  const { handle, backend, calls } = setup()
  backend.inspect = async () => ({ alias, generation: 'current', active: 1 })
  backend.checkRestore = async () => { throw new Error('conflict') }
  backend.switchRoute = async () => calls.push('write')
  const result = await handle({ action: 'restore', route: { alias, revision: 'edited' }, generation: 'current' }, signal)
  assert.equal(result.status, 'error')
  assert.deepEqual(calls, [])
})

test('normal and fast operations share a lock and release it after an exception', async () => {
  const guard = operationGuard()
  const failing = guard(async () => { throw new Error('failed') })
  const other = guard(async () => 'done')
  const pending = failing()
  assert.equal((await other()).status, 'error')
  await assert.rejects(pending, /failed/)
  assert.equal(await other(), 'done')
})
