import { strict as assert } from 'node:assert'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { idleTimer } from '../relay/manager.mjs'
import { macOwner, owned, windowsOwner } from '../relay/listener.mjs'
import { receive } from '../relay/streams.mjs'
import { secureClient, secureServer } from '../relay/ipc.mjs'

const node = process.execPath
const cli = fileURLToPath(new URL('../relay/cli.mjs', import.meta.url))
const fixture = fileURLToPath(new URL('fixtures/relay.mjs', import.meta.url))
const alias = 'orca-cs-1-2'

async function setup(t, login = 'dev', parent = process.pid) {
  const cwd = await mkdtemp(join(tmpdir(), 'cs test-'))
  const options = { cwd, env: { ...process.env, HOME: cwd, USERPROFILE: cwd } }
  await mkdir(join(cwd, '.ssh'), { mode: 0o700 })
  const run = (...args) => promisify(execFile)(node, [cli, ...args], { ...options, timeout: 10000 })
  const child = spawn(node, [fixture, 'manager', String(parent), login], options)
  const exited = once(child, 'close')
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const line = async () => (await reader.next()).value
  let log = ''
  child.stderr.on('data', data => { log += data })
  t.after(async () => {
    child.stdin.destroy()
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
    await rm(cwd, { force: true, recursive: true, maxRetries: 4 })
  })
  const first = await line()
  async function commit() {
    assert.match(first ?? '', /^ready [0-9a-f]{32}$/, log)
    child.stdin.write('commit\n')
    const generation = first.split(' ')[1]
    assert.equal(await line(), generation)
    return generation
  }
  return { first, run, child, commit, exited, cwd, options }
}

test('one verified tunnel, stale control rejected, concurrent streams and graceful stop', { timeout: 40000 }, async t => {
  const { commit, exited, run, cwd, options } = await setup(t)
  const generation = await commit()
  const status = async () => JSON.parse((await run('status')).stdout)
  assert.deepEqual(await status(), { alias, generation, active: 0 })
  const listener = JSON.parse(await readFile(join(cwd, 'listener.json')))
  const other = { pid: process.pid, exitCode: null, signalCode: null }
  assert.equal(await owned(other, listener.port, new AbortController().signal), false)
  await assert.rejects(run('serve', alias, 'test', 'dev', node, node, String(process.pid)),
    error => error.stdout.trim() === 'busy')
  await assert.rejects(run('proxy', 'orca-cs-1-3'))
  const proxy = spawn(node, [cli, 'proxy', alias], options)
  t.after(() => proxy.kill())
  proxy.stdin.write('open')
  assert.equal(String((await once(proxy.stdout, 'data'))[0]), 'open')
  assert.equal((await status()).active, 1)
  assert.equal(JSON.parse((await run('stop-idle', generation)).stdout).active, 1)
  assert.equal(JSON.parse((await run('stop', '0'.repeat(32))).stdout).generation, generation)
  const bytes = randomBytes(2 * 1024 * 1024)
  const transfer = promisify(execFile)(node, [cli, 'proxy', alias], {
    ...options, encoding: 'buffer', maxBuffer: bytes.length + 64, timeout: 10000
  })
  transfer.child.stdin.end(bytes)
  assert.deepEqual((await transfer).stdout, Buffer.concat([bytes, Buffer.from('done')]))
  const ended = once(proxy, 'exit')
  assert.equal((await run('stop', generation)).stdout.trim(), 'stopped')
  await ended
  assert.equal((await exited)[0], 0)
  assert.equal((await run('status')).stdout.trim(), 'idle')
  assert.throws(() => process.kill(listener.pid, 0))
  await assert.rejects(readFile(join(cwd, '.ssh', '.orca-relay-dir')), { code: 'ENOENT' })
})

for (const reason of ['EOF before commit', 'worker unload after commit', 'unexpected login', 'parent exits']) {
  test('relay tears down when ' + reason, { timeout: 30000 }, async t => {
    const parent = spawn(node, ['-e', 'setInterval(()=>{},10000)'])
    t.after(() => parent.kill())
    const login = reason === 'unexpected login' ? 'other' : 'dev'
    const { child, first, commit, exited, run, cwd, options } = await setup(t, login, parent.pid)
    if (reason === 'unexpected login') assert.equal(first, 'failed-ssh')
    else if (reason === 'worker unload after commit') {
      await commit()
      const proxy = spawn(node, [cli, 'proxy', alias], options)
      t.after(() => proxy.kill())
      const ended = once(proxy, 'exit')
      proxy.stdin.write('open')
      assert.equal(String((await once(proxy.stdout, 'data'))[0]), 'open')
      child.stdin.end()
      await ended
    } else if (reason === 'parent exits') { await commit(); parent.kill() }
    else { assert.match(first, /^ready /); child.stdin.end() }
    await exited
    assert.equal((await run('status')).stdout.trim(), 'idle')
    const { pid } = JSON.parse(await readFile(join(cwd, 'listener.json')))
    assert.throws(() => process.kill(pid, 0))
  })
}

test('idle expiry only after five minutes without a connection', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let expired = 0
  const timer = idleTimer(() => expired++)
  timer.arm()
  t.mock.timers.tick(299999)
  timer.open()
  timer.open()
  timer.close()
  t.mock.timers.tick(600000)
  timer.close()
  t.mock.timers.tick(299999)
  assert.equal(expired, 0)
  t.mock.timers.tick(1)
  assert.equal(expired, 1)
})

test('reject truncated, oversized and invalid trailing frames', async () => {
  for (const data of [[0], [0, 4, 1], [64, 1], [0, 0, 1]]) {
    const pipe = new PassThrough()
    pipe.end(Buffer.from(data))
    await assert.rejects(receive(pipe, new PassThrough(), new AbortController().signal))
  }
})

test('OS listener snapshots match only the unique IPv4 loopback owner', () => {
  for (const [match, line] of [[windowsOwner, 'TCP 127.0.0.1:8080 0.0.0.0:0 LISTENING 42\r\n'],
    [macOwner, 'p42\nn127.0.0.1:8080\n']]) {
    assert.ok(match(line, 8080, 42))
    assert.ok(!match(line, 8080, 41))
    assert.ok(!match(line.replace('127.0.0.1', '0.0.0.0'), 8080, 42))
    assert.ok(!match(line + line, 8080, 42))
  }
})

test('private pipe accepts only the current session key', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ipc-'))
  const path = process.platform === 'win32' ? '\\\\.\\pipe\\cs-' + randomBytes(16).toString('hex') : join(dir, 's')
  const key = randomBytes(32)
  let accepted = 0
  const server = secureServer(key, socket => { accepted++; socket.end('ready') })
  t.after(async () => { server.close(); await rm(dir, { recursive: true, force: true }) })
  server.listen(path)
  await once(server, 'listening')
  const wrong = secureClient(path, randomBytes(32))
  await assert.rejects(once(wrong, 'secureConnect'))
  const right = secureClient(path, key)
  assert.equal(String((await once(right, 'data'))[0]), 'ready')
  right.destroy()
  assert.equal(accepted, 1)
})
