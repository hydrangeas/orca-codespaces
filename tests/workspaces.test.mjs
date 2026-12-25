import test from 'node:test'
import assert from 'node:assert/strict'
import { boundSpace, workspaceTracker } from '../src/workspaces.ts'

function fixture() {
  let state = null
  const storage = {
    get: async () => structuredClone(state),
    set: async (_, value) => { state = structuredClone(value) },
    delete: async () => { state = null }
  }
  const list = { truncated: false, workspaces: [] }
  const calls = []
  const host = { call: async () => list }
  const run = async (...args) => {
    calls.push(args)
    const remote = args.at(-1) === 'server-1'
    const rows = list.workspaces.filter(w => w.hostId === (remote ? 'runtime:server-1' : 'local'))
    return { truncated: false, worktrees: rows.map(w => ({
      repoId: w.projectId, path: w.path, hostId: 'local',
      linkedWorkItem: w.url ? { provider: 'github', type: 'pr', url: w.url } : null
    })) }
  }
  const start = () => workspaceTracker({ storage, host }, run)
  function add(id, remote = false, number = 4) {
    list.workspaces.push({ id, kind: 'worktree', hostId: remote ? 'runtime:server-1' : 'local',
      projectId: 'project', path: '/src/' + id, url: 'https://github.com/TEAM/web/pull/' + number })
  }
  return { start, add, list, calls }
}

test('queued removals survive a worker restart, serialize and stay dismissed', async () => {
  const { start, add, list, calls } = fixture()
  add('a')
  add('b', true, 5)
  const tracker = start()
  await tracker.scan()
  assert.equal(calls.length, 0)
  await tracker.scan(17)
  await tracker.bind(17, 'a', 'team/web#4', { space: 2, repoId: 11 })
  await tracker.bind(17, 'b', 'team/web#5', { space: 3, repoId: 11 })
  assert.deepEqual(calls[1].slice(-2), ['--environment', 'server-1'])
  list.workspaces = []
  await Promise.all([tracker.removed('a'), tracker.removed('b')])
  const next = start()
  assert.deepEqual((await next.scan(17)).map(p => p.ref), ['team/web#4', 'team/web#5'])
  await next.dismiss('a')
  await next.removed('a')
  assert.deepEqual((await start().scan(17)).map(p => p.id), ['b'])
  assert.deepEqual(await next.scan(18), [])
})

for (const truncated of [false, true]) test('binding after a PR link without a focus change, truncated=' + truncated, async () => {
  const { start, add, list } = fixture()
  const tracker = start()
  const binding = { space: 2, repoId: 11 }
  add('a')
  const row = list.workspaces[0]
  const url = row.url
  row.url = null
  await tracker.scan(17)
  row.url = url
  list.truncated = truncated
  await tracker.bind(17, 'a', 'team/web#4', binding)
  list.truncated = false
  list.workspaces = []
  await start().removed('a')
  const pending = await start().scan(17)
  assert.deepEqual(pending.map(p => p.binding), truncated ? [] : [binding])
})

test('the last workspace inherits the verified binding across hosts and worker restarts', async () => {
  const { start, add, list } = fixture()
  const binding = { space: 2, repoId: 11 }
  add('a')
  add('b', true)
  await start().scan(17)
  await start().bind(17, 'a', 'team/web#4', binding)
  list.workspaces.shift()
  await start().removed('a')
  assert.deepEqual(await start().scan(17), [])
  list.workspaces = []
  await start().removed('b')
  assert.deepEqual(await start().scan(17), [
    { id: 'b', host: 'runtime:server-1', ref: 'team/web#4', binding }
  ])
})

test('another workspace on any host suppresses cleanup, including after preview', async () => {
  const { start, add, list } = fixture()
  const tracker = start()
  add('a')
  add('b', true)
  await tracker.scan(17)
  await tracker.bind(17, 'a', 'team/web#4', { space: 2, repoId: 11 })
  await tracker.bind(17, 'b', 'team/web#4', { space: 3, repoId: 11 })
  list.workspaces.shift()
  await tracker.removed('a')
  assert.deepEqual(await tracker.scan(), [])
  list.workspaces = []
  await tracker.removed('b')
  assert.deepEqual((await tracker.scan()).map(p => [p.id, p.binding.space]), [['b', 3]])
  add('replacement')
  assert.deepEqual(await tracker.scan(), [])
})

test('infer missed local removals only from complete lists and never infer a remote disconnect', async () => {
  const { start, add, list } = fixture()
  const id = 'identity:wt2:local:004a075f-8d18-4ae5-812f-7f41967ec8aa'
  add(id)
  add('remote', true, 5)
  await start().scan(17)
  await start().bind(17, id, 'team/web#4', { space: 2, repoId: 11 })
  await start().bind(17, 'remote', 'team/web#5', { space: 3, repoId: 11 })
  list.workspaces = []
  list.truncated = true
  assert.deepEqual(await start().scan(17), [])
  list.truncated = false
  assert.deepEqual((await start().scan(17)).map(p => p.id), [id])
  await start().forget()
  assert.deepEqual(await start().scan(17), [])
})

test('only a binding recorded before removal qualifies, even if the same PR is reused', async () => {
  const { start, add, list } = fixture()
  const tracker = start()
  const binding = { space: 2, repoId: 11 }
  add('removed')
  await tracker.scan(17)
  await tracker.bind(18, 'removed', 'team/web#4', binding)
  await tracker.bind(17, 'removed', 'team/web#5', binding)
  await tracker.removed('removed')
  list.workspaces = []
  await tracker.bind(17, 'removed', 'team/web#4', binding)
  assert.deepEqual(await tracker.scan(17), [])

  add('next')
  await tracker.scan(17)
  await tracker.bind(17, 'next', 'team/web#4', binding)
  await start().scan(17)
  list.workspaces = []
  await start().removed('next')
  await start().bind(17, 'next', 'team/web#4', { space: 3, repoId: 11 })
  assert.deepEqual((await start().scan(17))[0].binding, binding)
})

test('relinking a workspace clears its previous Codespace binding', async () => {
  const { start, add, list } = fixture()
  const tracker = start()
  add('a')
  await tracker.scan(17)
  await tracker.bind(17, 'a', 'team/web#4', { space: 2, repoId: 11 })
  list.workspaces[0].url = 'https://github.com/team/web/pull/9'
  await tracker.scan()
  list.workspaces = []
  await tracker.removed('a')
  assert.deepEqual(await tracker.scan(), [])
})

test('a matching display name and PR cannot replace the recorded Codespace or repository', () => {
  const link = { id: 'source', host: 'local', ref: 'team/web#4' }
  const binding = { space: 2, repoId: 11 }
  const space = { id: 2, repoId: 11, owner: 'Team', repo: 'web', pr: 4, display: 'web-pr-4', state: 'Shutdown' }
  assert.equal(boundSpace(link, [space]), undefined)
  const bound = { ...link, binding }
  for (const change of [{ id: 3 }, { repoId: 12 }, { repoId: undefined }, { owner: 'other' },
    { pr: 5 }, { display: 'custom' }, { state: 'Deleted' }])
    assert.equal(boundSpace(bound, [{ ...space, ...change }]), undefined)
  assert.equal(boundSpace(bound, [{ ...space, id: 3 }, space]), space)
})
