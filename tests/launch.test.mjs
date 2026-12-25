import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { closeRelays, confirmLaunch } from '../src/tunnel.mjs'

const alias = 'orca-cs-1-2'
const generation = 'a'.repeat(32)
const other = 'b'.repeat(32)

function handshake(t) {
  const controller = new AbortController()
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough()
  })
  t.after(() => child.emit('close'))
  const stops = []
  const relay = {
    async inspect() { return { alias, generation, active: 0 } },
    async stop(id, signal, onlyIdle) { stops.push({ id, aborted: signal.aborted, onlyIdle }) }
  }
  const result = confirmLaunch(child, alias, controller.signal, relay)
  function commit() {
    child.stdout.write('ready ' + generation + '\n')
    assert.equal(child.stdin.read().toString(), 'commit\n')
  }
  return { controller, child, stops, relay, result, commit }
}

test('abort before ready closes the pipes without committing or stopping any relay', async t => {
  const { controller, child, stops, result } = handshake(t)
  controller.abort()
  await assert.rejects(result, /launch/)
  assert.ok(child.stdin.destroyed && child.stdout.destroyed)
  assert.deepEqual(stops, [])
})

for (const event of ['abort', 'eof', 'timeout', 'wrong generation', 'inspection failed']) {
  test('after commit, stop only the intended idle generation on ' + event, async t => {
    if (event === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] })
    const { controller, child, stops, relay, result, commit } = handshake(t)
    commit()
    switch (event) {
      case 'abort': controller.abort(); break
      case 'eof': child.stdout.end(); break
      case 'timeout': t.mock.timers.tick(55000); break
      case 'wrong generation': child.stdout.write(other + '\n'); break
      case 'inspection failed':
        relay.inspect = async () => { throw new Error('status') }
        child.stdout.write(generation + '\n')
        break
    }
    await assert.rejects(result, /launch|status/)
    assert.deepEqual(stops, [{ id: generation, aborted: false, onlyIdle: true }])
  })
}

test('cancellation during inspection preserves an already active stream', async t => {
  const { controller, child, relay, result, commit } = handshake(t)
  relay.inspect = async () => {
    controller.abort()
    return { alias, generation, active: 1 }
  }
  relay.stop = async () => { throw new Error('active') }
  commit()
  child.stdout.write(generation + '\n')
  await assert.rejects(result, { name: 'AbortError' })
  assert.ok(child.stdin.writable)
})

test('worker shutdown closes the confirmed relay pipe and waits for its exit', async t => {
  const { child, stops, result, commit } = handshake(t)
  commit()
  child.stdout.write(generation + '\n')
  assert.deepEqual(await result, { alias, generation, active: 0 })
  assert.ok(child.stdin.writable)
  assert.deepEqual(stops, [])
  let closed = false
  const shutdown = closeRelays().then(() => { closed = true })
  assert.ok(child.stdin.writableEnded)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, false)
  child.emit('close')
  await shutdown
  assert.deepEqual(stops, [])
})
