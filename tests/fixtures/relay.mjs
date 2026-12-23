// Each stub is a separate process. Use real sockets, ownership inspection,
// framing, process cleanup, and the proxy that OpenSSH would execute.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { serve } from '../../relay/manager.mjs'

const [mode, ...args] = process.argv.slice(2)
const alias = 'orca-cs-1-2'
const node = process.execPath
const cli = fileURLToPath(new URL('../../relay/cli.mjs', import.meta.url))
const proxy = '"' + node + '" "' + cli + '" proxy ' + alias

if (mode === 'manager') {
  const [parent, login] = args
  const command = [node, process.argv[1]]
  process.exitCode = await serve({ alias, name: 'test', login, proxy,
    parent: Number(parent), ssh: [...command, 'ssh'], gh: [...command, 'gh'] })
} else {
  for (const arg of ['StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ForwardX11=no',
    'IdentitiesOnly=yes', 'GlobalKnownHostsFile=none', 'UpdateHostKeys=no', 'HostKeyAlias=' + alias]) {
    assert.ok(args.includes(arg))
  }
  if (mode === 'gh') {
    assert.deepEqual(args.slice(0, 5), ['codespace', 'ssh', '-c', 'test', '--server-port'])
    const port = Number(args[5])
    const server = createServer({ allowHalfOpen: true }, socket => {
      socket.on('error', () => socket.destroy())
      socket.pipe(socket, { end: false })
      socket.once('end', () => setTimeout(() => socket.end('done'), 40))
    })
    server.listen(port, '127.0.0.1', () => writeFileSync('listener.json', JSON.stringify({ port, pid: process.pid })))
  } else {
    assert.equal(mode, 'ssh')
    assert.ok(args.includes('ProxyCommand=' + proxy))
    const check = spawnSync(node, [cli, 'proxy', alias], { input: 'probe', encoding: 'utf8', timeout: 6000 })
    assert.equal(check.stdout, 'probedone')
    assert.equal(check.status, 0)
    console.log('dev')
  }
}
