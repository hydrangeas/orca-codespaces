import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { locate } from '../src/windows.mjs'

const alias = 'orca-cs-1-2'
const dll = fileURLToPath(new URL('../relay/runtime/CodespacesRelay.dll', import.meta.url))
const dotnet = locate('dotnet.exe')
const skip = process.platform !== 'linux' || !dotnet || !existsSync(dll)

async function temporaryHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'orca relay-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

for (const localEOF of [true, false]) {
  test(localEOF ? 'proxy drains delayed output after stdin EOF' : 'proxy exits on remote EOF with stdin open', { skip }, async t => {
    const home = await temporaryHome(t)
    const directory = await mkdtemp(join(tmpdir(), 'orca-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    await mkdir(join(home, '.ssh'))
    await writeFile(join(home, '.ssh', '.orca-relay-dir'), 'OrcaCodespaces-v1 ' + directory)
    const name = createHash('sha256').update('-v2-' + alias).digest('hex').slice(0, 16).toUpperCase()
    const server = createServer(socket => {
      socket.on('error', () => socket.destroy())
      socket.write('first')
      if (localEOF) {
        // Delay the response until the proxy explicitly signals the end of input.
        let frames = Buffer.alloc(0)
        socket.on('data', data => {
          frames = Buffer.concat([frames, data])
          if (frames.equals(Buffer.from([0, 0]))) setTimeout(() => socket.end('last'), 600)
        })
      } else socket.end('last')
    })
    t.after(() => server.close())
    server.listen(join(directory, name))
    await once(server, 'listening')
    const result = promisify(execFile)(dotnet, [dll, 'proxy', alias], {
      env: { ...process.env, HOME: home }, timeout: 6000
    })
    if (localEOF) result.child.stdin.end()
    assert.equal((await result).stdout, 'firstlast')
  })
}

test('offline inventory and restore with only dotnet on PATH, no SSH keys or executables', { skip }, async t => {
  const home = await temporaryHome(t)
  const bin = join(home, 'bin')
  await mkdir(bin)
  await symlink(dotnet, join(bin, 'dotnet'))
  await mkdir(join(home, '.ssh'))
  // Isolate HOME and PATH from the test runner and the user's SSH settings.
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { readFile, writeFile } from 'node:fs/promises'
    import { overview, fastHandler } from './src/fast.ts'
    import { route } from './src/tunnel.mjs'
    import { localPaths } from './src/windows.mjs'
    const alias = '${alias}'
    const { key } = localPaths()
    const file = process.env.HOME + '/.ssh/' + alias + '.conf'
    const normal = ['Host ' + alias, 'User dev', 'IdentityFile "' + key + '"', 'IdentitiesOnly yes',
      'ProxyCommand "/gone/gh" cs ssh -c space --stdio -- -i "' + key + '"',
      'StrictHostKeyChecking accept-new', 'UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts', ''].join('\\n')
    const { fixed } = route(normal, { key, gh: '/gone/gh' }, alias, 'space', 'relay proxy ' + alias)
    await writeFile(file, fixed)
    const signal = new AbortController().signal
    const handle = fastHandler()
    const { routes } = await overview(signal)
    assert.equal(routes[0].alias, alias)
    assert.equal((await handle({ action: 'start' }, signal)).status, 'error')
    const result = await handle({ action: 'restore', route: routes[0] }, signal)
    assert.equal(result.restored, alias, result.message)
    assert.equal(await readFile(file, 'utf8'), normal)
  `], { cwd: new URL('../', import.meta.url), env: { ...process.env, HOME: home, PATH: bin }, timeout: 15000 })
})

test('relay refuses unsafe home paths before launching gh', { skip }, async t => {
  const base = await temporaryHome(t)
  for (const suffix of ['%h', 'quote"', 'line\nbreak']) {
    const home = join(base, suffix)
    await mkdir(join(home, '.ssh'), { recursive: true })
    await assert.rejects(promisify(execFile)(dotnet, [dll, 'serve', alias, 'test', 'dev',
      '/missing/gh', '/missing/ssh', String(process.pid)], { env: { ...process.env, HOME: home } }), { code: 2 })
  }
})

test('replace rejects extra SSH blocks and control characters without modifying the file', { skip }, async t => {
  const home = await temporaryHome(t)
  await mkdir(join(home, '.ssh'))
  const file = join(home, '.ssh', alias + '.conf')
  const original = ['Host ' + alias, '  User dev', '  IdentityFile "/key"', '  IdentitiesOnly yes',
    '  ProxyCommand example', '  StrictHostKeyChecking accept-new',
    '  UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts', ''].join('\r\n')
  const digest = createHash('sha256').update(original).digest('hex')
  await writeFile(file, original)
  for (const extra of ['Host *', 'User dev\0', 'User dev\nHost *', '\tmAtCh all', ' Include=other', '# x\rHost *', 'User bad\0']) {
    const result = promisify(execFile)(dotnet, [dll, 'replace', alias, digest], { env: { ...process.env, HOME: home } })
    result.child.stdin.end(Buffer.from(original.replace('User dev', extra)).toString('base64') + '\n')
    await assert.rejects(result, { code: 2 })
    assert.equal(await readFile(file, 'utf8'), original)
  }
})
