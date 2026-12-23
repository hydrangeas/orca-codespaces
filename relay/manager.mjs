import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { lock, root, run, system, windows } from './files.mjs'
import { listen } from './ipc.mjs'
import { freePort, owned } from './listener.mjs'
import { forward } from './streams.mjs'

function launch([file, ...prefix], args, stdio) {
  const child = spawn(file, [...prefix, ...args], { shell: false, windowsHide: true, stdio, detached: !windows })
  child.on('error', () => {})
  return child
}

async function killTree(child) {
  if (!child?.pid) return
  const alive = () => child.exitCode === null && child.signalCode === null
  const exited = alive() ? once(child, 'exit', { signal: AbortSignal.timeout(3000) }) : Promise.resolve()
  try {
    if (!windows) {
      // Every Unix child leads its own process group, including gh's SSH child.
      try { process.kill(-child.pid, 'SIGKILL') }
      catch (error) { if (error.code !== 'ESRCH') throw error }
    } else if (alive()) {
      // Keep Windows children attached to libuv's kill-on-close job. On
      // orderly shutdown also terminate descendants that gh spawned.
      await run(system('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 2200 }).catch(() => {
        if (alive()) child.kill('SIGKILL')
      })
    }
  } finally { await exited }
}

function pollParent(pid, abort) {
  function check() {
    try { process.kill(pid, 0) } catch { abort() }
  }
  check()
  return setInterval(check, 1000)
}

export function idleTimer(expire, ms = 300000) {
  let timeout
  let active = 0
  function cancel() { clearTimeout(timeout) }
  function arm() {
    cancel()
    if (!active) timeout = setTimeout(expire, ms)
  }
  return {
    get active() { return active },
    open() { active++; cancel() },
    close() { if (--active === 0) arm() },
    arm, cancel
  }
}

function handleControl(pipe, status, stop) {
  pipe.on('error', () => pipe.destroy())
  pipe.setTimeout(4000, () => pipe.destroy())
  let input = ''
  function read(chunk) {
    if (chunk.length + input.length > 33) return pipe.destroy()
    input += chunk.toString('latin1')
    if (input !== '?' && input.length < 33) return
    pipe.off('data', read)
    pipe.pause()
    const state = status()
    if (!state) return pipe.destroy()
    if ((input === '!' + state.generation || input === '-' + state.generation && !state.active)) {
      stop(pipe)
    } else pipe.end(JSON.stringify(state) + '\n')
  }
  pipe.on('data', read)
}

async function probe(ssh, args, login, signal) {
  const child = launch(ssh, args, ['ignore', 'pipe', 'ignore'])
  try {
    let result = ''
    child.stdout.on('data', data => {
      if (result.length + data.length > 1024) child.kill('SIGKILL')
      else result += data.toString('latin1')
    })
    const [code] = await once(child, 'close', { signal })
    if (code !== 0 || result.trim() !== login) throw Error('ssh')
  } finally { await killTree(child) }
}

export async function serve({ alias, name, login, gh, ssh, parent, proxy }) {
  const unlock = await lock('relay')
  const session = new AbortController()
  const { signal } = session
  const abort = () => session.abort()
  const watcher = pollParent(parent, abort)
  const setup = setTimeout(abort, 50000)
  const idle = idleTimer(abort)
  const generation = randomBytes(16).toString('hex')
  const stopped = once(signal, 'abort').catch(() => {})
  let phase = 'listener'
  let tunnel, dispose, reply
  let ready = false
  let committed = false
  let input = ''
  const commit = Promise.withResolvers()
  process.once('SIGTERM', abort)
  process.once('SIGINT', abort)
  process.stdout.on('error', abort)
  process.stdin.on('error', abort)
  process.stdin.on('data', data => {
    if (!ready || data.length + input.length > 7) return abort()
    input += data.toString('latin1')
    if (input === 'commit\n') commit.resolve()
    else if (!'commit\n'.startsWith(input)) abort()
  })
  process.stdin.on('end', () => { if (input !== 'commit\n') abort() })
  function accept(pipe) {
    if (signal.aborted) return pipe.destroy()
    idle.open()
    forward(pipe, tunnel, port).catch(() => pipe.destroy()).finally(() => idle.close())
  }
  function control(pipe) {
    handleControl(pipe, () => ready && !signal.aborted && { alias, generation, active: idle.active },
      client => {
        // The generation/idle check and closing admission are one synchronous turn.
        reply = client
        abort()
      })
  }
  let port
  try {
    signal.throwIfAborted()
    port = await freePort()
    const options = ['-4', '-F', 'none', '-i', join(root, 'codespaces.auto'), '-T',
      '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=15',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'GlobalKnownHostsFile=none',
      '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'NoHostAuthenticationForLocalhost=no',
      '-o', 'HostKeyAlias=' + alias, '-o', 'UserKnownHostsFile="' + join(root, alias + '.known_hosts').replaceAll('\\', '/') + '"']
    signal.throwIfAborted()
    tunnel = launch(gh, ['codespace', 'ssh', '-c', name, '--server-port', String(port), '--', ...options, '-N'], 'ignore')
    tunnel.once('exit', abort)
    tunnel.once('error', abort)
    while (!await owned(tunnel, port, signal)) await delay(150, undefined, { signal })
    phase = 'ssh'
    dispose = await listen(alias, accept, control, abort)
    signal.throwIfAborted()
    await probe(ssh, [...options, '-o', 'ProxyCommand=' + proxy, login + '@' + alias, 'whoami'], login, signal)
    if (!await owned(tunnel, port, signal)) throw Error('listener')
    phase = 'ack'
    ready = true
    process.stdout.write('ready ' + generation + '\n')
    await Promise.race([commit.promise, stopped])
    signal.throwIfAborted()
    committed = true
    clearTimeout(setup)
    process.stdout.write(generation + '\n')
    idle.arm()
    await stopped
    return 0
  } catch (error) {
    if (!committed) process.stdout.write((error.message === 'busy' ? 'busy' : 'failed-' + phase) + '\n')
    return 1
  } finally {
    abort()
    clearInterval(watcher)
    clearTimeout(setup)
    idle.cancel()
    process.stdin.destroy()
    try {
      await killTree(tunnel)
      if (reply && !reply.destroyed) {
        reply.end('stopped\n')
        await once(reply, 'finish', { signal: AbortSignal.timeout(800) }).catch(() => {})
      }
    } finally {
      try { await dispose?.() } finally { idle.cancel(); unlock() }
    }
  }
}
