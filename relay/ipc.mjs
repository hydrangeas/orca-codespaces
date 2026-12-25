import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdtemp, readFile, rename, rmdir, unlink } from 'node:fs/promises'
import net from 'node:net'
import { basename, isAbsolute, join } from 'node:path'
import tls from 'node:tls'
import { checkRoot, digest, privateFile, root, stage, windows } from './files.mjs'

const location = join(root, '.orca-relay-dir')
const prefix = windows ? 'OrcaCodespaces-v2 ' : 'OrcaCodespaces-v1 '
const tlsOptions = { minVersion: 'TLSv1.3', ciphers: 'TLS_AES_128_GCM_SHA256', handshakeTimeout: 2500 }

// Unix sockets live inside a user-owned 0700 directory. Windows pipe names
// can be enumerated, so authenticate both peers using a fresh per-run PSK
// stored only in the user's private file. Never put it in argv or the name.
export function secureServer(key, accept) {
  const server = tls.createServer({ ...tlsOptions, pskCallback: (_, id) => id === 'orca' ? key : null },
    socket => socket.isSessionReused() ? accept(socket) : socket.destroy())
  server.on('tlsClientError', (_, socket) => socket.destroy())
  return server
}

export function secureClient(path, key) {
  return tls.connect({ ...tlsOptions, path, pskCallback: () => ({ identity: 'orca', psk: key }) })
}

async function readAddress() {
  checkRoot()
  const info = await lstat(location)
  if (!privateFile(info) || info.size > 512) throw Error('location')
  const raw = await readFile(location, 'utf8')
  if (!raw.startsWith(prefix)) throw Error('location')
  const address = raw.slice(prefix.length)
  if (windows) {
    if (!/^[0-9a-f]{64}$/.test(address)) throw Error('key')
  } else {
    if (!isAbsolute(address) || !/^orca-[a-zA-Z0-9]+$/.test(basename(address)) ||
        Buffer.byteLength(address) + 17 > 103) throw Error('path')
    const dir = await lstat(address)
    if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o777) !== 0o700) throw Error('directory')
  }
  return address
}

export function pipeName(address, alias) {
  const kind = alias ? '-v2-' + alias : '-ctl'
  if (windows) return '\\\\.\\pipe\\orca-cs-' + digest(address + kind)
  return join(address, digest(kind).slice(0, 16).toUpperCase())
}

export async function connect(alias, timeout, signal) {
  const address = await readAddress()
  const path = pipeName(address, alias)
  const socket = windows ? secureClient(path, Buffer.from(address, 'hex')) : net.connect(path)
  socket.on('error', () => socket.destroy())
  try {
    const deadline = AbortSignal.timeout(timeout)
    await once(socket, windows ? 'secureConnect' : 'connect', {
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline
    })
    if (windows && !socket.isSessionReused()) throw Error('authentication')
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

export async function listen(alias, data, control, abort) {
  // A live v1 Unix relay must finish before this install can take over.
  try {
    const existing = await connect(null, 750)
    existing.destroy()
    throw Error('busy')
  } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error
  }
  const address = windows ? randomBytes(32).toString('hex') : await mkdtemp('/tmp/orca-')
  const servers = []
  const clients = new Set()
  let published = false
  async function close() {
    if (published && await readFile(location, 'utf8').catch(() => '') === prefix + address) {
      await unlink(location).catch(() => {})
    }
    for (const client of clients) client.destroy()
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
    if (!windows) await rmdir(address).catch(() => {})
  }
  try {
    for (const [target, accept] of [[alias, data], [null, control]]) {
      const server = windows ? secureServer(Buffer.from(address, 'hex'), accept) : net.createServer(accept)
      server.maxConnections = target ? 64 : 8
      servers.push(server)
      server.on('connection', client => {
        clients.add(client)
        client.once('close', () => clients.delete(client))
        client.on('error', () => client.destroy())
      })
      server.listen(pipeName(address, target))
      await once(server, 'listening')
      server.on('error', abort)
    }
    const staged = await stage(location, prefix + address, true)
    try {
      await rename(staged, location)
      published = true
      // TODO(PR #9): Abort the relay if its address file, socket directory
      // or control socket disappears, even while an SSH stream is active.
    } catch (error) {
      await unlink(staged)
      throw error
    }
    return close
  } catch (error) {
    await close()
    throw error
  }
}

export async function request(command, generation) {
  let pipe
  try {
    pipe = await connect(null, 750)
  } catch (error) {
    if (command === 'status' && ['ENOENT', 'ECONNREFUSED'].includes(error.code)) return 'idle'
    throw error
  }
  const deadline = setTimeout(() => pipe.destroy(Error('timeout')), 5000)
  try {
    pipe.write(command === 'status' ? '?' : (command === 'stop' ? '!' : '-') + generation)
    let reply = ''
    for await (const part of pipe) {
      reply += part.toString('utf8')
      if (reply.length > 512) throw Error('status')
      if (reply.endsWith('\n')) return reply.trim()
    }
    throw Error('closed')
  } finally {
    clearTimeout(deadline)
    pipe.destroy()
  }
}
