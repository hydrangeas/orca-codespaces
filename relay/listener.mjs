import { readdir, readFile, readlink } from 'node:fs/promises'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { run, system } from './files.mjs'

export async function freePort() {
  // Another loopback address (e.g. a container DNS server) can have a
  // listener on the same port. Don't start gh on a known ambiguous port.
  const table = process.platform === 'linux' ? await readFile('/proc/net/tcp', 'utf8') : ''
  for (let i = 0; i < 8; i++) {
    const probe = createServer()
    probe.listen({ host: '127.0.0.1', port: 0, exclusive: true })
    await once(probe, 'listening')
    const { port } = probe.address()
    await new Promise(resolve => probe.close(resolve))
    if (!table.includes(':' + port.toString(16).toUpperCase().padStart(4, '0') + ' ')) return port
  }
  throw Error('port')
}

export function windowsOwner(table, port, pid) {
  // The state column is localized. A listening IPv4 socket has no remote peer.
  const rows = table.trim().split(/\r?\n/).map(row => row.trim().split(/\s+/))
    .filter(row => row[0] === 'TCP' && row[1]?.endsWith(':' + port) && row[2] === '0.0.0.0:0')
  return rows.length === 1 && rows[0][1] === '127.0.0.1:' + port && rows[0].at(-1) === String(pid)
}

export function macOwner(output, port, pid) {
  const records = output.split('\n').filter(line => /^[pn]/.test(line))
  return records.length === 2 && records[0] === 'p' + pid && records[1] === 'n127.0.0.1:' + port
}

async function linuxOwner(port, pid) {
  const suffix = ':' + port.toString(16).toUpperCase().padStart(4, '0')
  const table = await readFile('/proc/net/tcp', 'utf8')
  const rows = table.split('\n').filter(row => row.includes(suffix))
    .map(row => row.trim().split(/\s+/)).filter(row => row[3] === '0A' && row[1].endsWith(suffix))
  if (rows.length !== 1 || rows[0][1] !== '0100007F' + suffix || !/^[1-9]\d*$/.test(rows[0][9])) return false
  const fd = '/proc/' + pid + '/fd/'
  const socket = 'socket:[' + rows[0][9] + ']'
  for (const entry of await readdir(fd)) {
    if (await readlink(fd + entry).catch(() => '') === socket) return true
  }
  return false
}

// Verify the live child on BOTH sides of connect, before forwarding any bytes.
export async function owned(child, port, signal) {
  const alive = () => child.pid && child.exitCode === null && child.signalCode === null && !signal.aborted
  if (!alive()) return false
  const options = { windowsHide: true, timeout: 2000, maxBuffer: 8 * 1024 * 1024, signal }
  try {
    let match = false
    if (process.platform === 'linux') match = await linuxOwner(port, child.pid)
    if (process.platform === 'win32') {
      const { stdout } = await run(system('netstat.exe'), ['-ano', '-p', 'tcp'], options)
      match = windowsOwner(stdout, port, child.pid)
    }
    if (process.platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-i4TCP:' + port, '-sTCP:LISTEN', '-Fpn'], options)
      match = macOwner(stdout, port, child.pid)
    }
    return match && alive()
  } catch { return false }
}
