import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { confirmLaunch } from '../src/tunnel.mjs'

const alias = 'orca-cs-1-2'
const generation = 'a'.repeat(32)
const other = 'b'.repeat(32)

function handshake() {
  const controller = new AbortController()
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), unref() {}
  })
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

test('abort before ready closes the pipes without committing or stopping any relay', async () => {
  const { controller, child, stops, result } = handshake()
  controller.abort()
  await assert.rejects(result, /launch/)
  assert.ok(child.stdin.destroyed && child.stdout.destroyed)
  assert.deepEqual(stops, [])
})

for (const event of ['abort', 'eof', 'timeout', 'wrong generation', 'inspection failed']) {
  test('after commit, stop only the intended idle generation on ' + event, async t => {
    if (event === 'timeout') t.mock.timers.enable({ apis: ['setTimeout'] })
    const { controller, child, stops, relay, result, commit } = handshake()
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

test('a matching acknowledgement and status leave the relay running', async () => {
  const { child, stops, result, commit } = handshake()
  commit()
  child.stdout.write(generation + '\n')
  assert.deepEqual(await result, { alias, generation, active: 0 })
  assert.ok(child.stdin.writable)
  assert.deepEqual(stops, [])
})
