import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { operationGuard, hostAlias, perform, sshConfig } from '../src/connection.ts'
import { installConfig } from '../src/windows.mjs'

const account = { id: 17, login: 'demo' }
const target = { id: 20, name: 'demo-one', account, owner: 'team', repo: 'app', branch: 'fix/topic', state: 'Shutdown' }
const request = { target, operation: 'resume' }
const signal = new AbortController().signal
const paths = { gh: 'C:\\Program Files\\GitHub CLI\\gh.exe', key: 'C:\\Users\\試験 User\\.ssh\\codespaces.auto' }
const raw = [
  'Host cs.demo-one.fix-topic', 'User codespace',
  'ProxyCommand ' + paths.gh + ' cs ssh -c demo-one --stdio -- -i ' + paths.key,
  'UserKnownHostsFile=/dev/null', 'StrictHostKeyChecking no', 'LogLevel quiet',
  'ControlMaster auto', 'IdentityFile ' + paths.key
].join('\r\n')
const alias = hostAlias(target)
const config = sshConfig(target, raw, paths)

function mock(changes = {}, drift = 0) {
  const calls = []
  let checks = 0
  return { calls, paths, async run(args) {
    calls.push(args)
    if (args.includes('/user')) return JSON.stringify(++checks === drift ? { ...account, id: 91 } : account)
    if (args.includes('GET')) return JSON.stringify({
      ...target, owner: account, repository: { owner: { login: 'team' }, name: 'app' },
      git_status: { ref: 'fix/topic' }, ...changes
    })
    if (args.includes('POST')) return JSON.stringify(target)
    if (args[0] === 'codespace') return raw
    throw new Error()
  } }
}

test('resume once, including overlapping requests', async () => {
  const client = mock()
  const execute = operationGuard()(perform)
  const [first, second] = await Promise.all([execute(client, request, signal), execute(client, request, signal)])
  assert.equal(first.status, 'submitted')
  assert.equal(second.status, 'error')
  assert.equal(client.calls.length, 4)
  assert.deepEqual(client.calls.at(-1), ['api', '--hostname', 'github.com', '--method', 'POST',
    '/user/codespaces/demo-one/start', '--jq', '{id, name}'])
})

test('reject account, state, branch, ownership or ID changes before starting', async () => {
  for (const client of [mock({}, 1), mock({}, 2), mock({ id: 21 }), mock({ state: 'Available' }),
    mock({ git_status: { ref: 'other' } }), mock({ owner: { id: 47 } })]) {
    assert.equal((await perform(client, request, signal)).status, 'error')
    assert.ok(client.calls.every(args => args.includes('GET')))
  }
  const client = mock()
  await perform(client, { ...request, target: { ...target, name: '../other' } }, signal)
  await perform(client, request, AbortSignal.abort())
  assert.deepEqual(client.calls, [])
})

test('never retry an uncertain start', async () => {
  const client = mock()
  const run = client.run
  client.run = async args => {
    const response = await run(args)
    if (args.includes('POST')) throw new Error('timeout')
    return response
  }
  assert.equal((await perform(client, request, signal)).status, 'error')
  assert.equal(client.calls.filter(args => args.includes('POST')).length, 1)
})

test('prepare a single running target and recheck identity before saving', async () => {
  for (const drift of [0, 3]) {
    const state = 'Available'
    const client = mock({ state }, drift)
    const saves = []
    client.save = async (...args) => { saves.push(args); return false }
    const outcome = await perform(client, { operation: 'prepare', target: { ...target, state } }, signal)
    assert.equal(outcome.status, drift ? 'error' : 'prepared')
    assert.deepEqual(saves, drift ? [] : [[alias, config]])
    assert.deepEqual(client.calls.filter(args => !args.includes('GET')), [['codespace', 'ssh', '--config', '-c', target.name]])
  }
})

test('validate host, proxy, key and user before rebuilding a single SSH block', () => {
  assert.ok(config.includes('Host orca-cs-17-20\n'))
  assert.ok(config.includes('ProxyCommand "C:/Program Files/GitHub CLI/gh.exe" cs ssh -c demo-one --stdio -- -i "' + paths.key + '"'))
  for (const bad of [raw + '\nHost *', raw.replace('fix-topic', 'main'), raw.replace('-c demo-one', '-c other'),
    raw.replace('User codespace', 'User %h'), raw.replace('gh.exe', 'other.exe'), raw.replace('codespaces.auto', 'id_rsa')]) {
    assert.throws(() => sshConfig(target, bad, paths))
  }
})

test('publish only a verified file and preserve existing files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ssh-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const existing = join(dir, 'config')
  const file = join(dir, alias + '.conf')
  await writeFile(existing, 'original')
  const inspect = async () => ['host ' + alias, 'user codespace', 'identitiesonly yes',
    'identityfile ' + paths.key.replaceAll('\\', '/'), 'stricthostkeychecking accept-new',
    'proxycommand ' + config.split('\n')[4].trim().slice('ProxyCommand '.length)].join('\n')
  const publish = () => installConfig(dir, alias, config, inspect, signal)
  await assert.rejects(installConfig(dir, alias, config, async () => '', signal))
  assert.deepEqual(await readdir(dir), ['config'])
  assert.equal(await publish(), false)
  assert.equal(await publish(), true)
  await writeFile(file, 'custom')
  await assert.rejects(publish())
  assert.equal(await readFile(file, 'utf8'), 'custom')
  assert.equal(await readFile(existing, 'utf8'), 'original')
})

test('SSH clipboard actions accept only generated aliases', async () => {
  const { commandText } = await import('../src/commands.ts')
  assert.equal(commandText({ action: 'include', alias }), 'Include orca-cs-17-20.conf')
  assert.equal(commandText({ action: 'inspect', alias }), 'ssh -G orca-cs-17-20')
  assert.equal(commandText({ action: 'alias', alias }), alias)
  for (const action of ['include', 'inspect', 'alias']) {
    assert.throws(() => commandText({ action, alias: alias + ';echo' }))
  }
})
