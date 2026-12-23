import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { stage, system } from '../relay/files.mjs'
import { pipeName, secureServer } from '../relay/ipc.mjs'

const alias = 'orca-cs-1-2'
const relay = fileURLToPath(new URL('../relay/cli.mjs', import.meta.url))
const windows = process.platform === 'win32'

async function temporaryHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'orca relay-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

for (const localEOF of [true, false]) {
  test(localEOF ? 'proxy drains delayed output after stdin EOF' : 'proxy exits on remote EOF with stdin open', async t => {
    const home = await temporaryHome(t)
    const address = windows ? randomBytes(32).toString('hex') : await mkdtemp(join(tmpdir(), 'orca-'))
    if (!windows) t.after(() => rm(address, { recursive: true, force: true }))
    await mkdir(join(home, '.ssh'))
    const version = windows ? 'v2' : 'v1'
    await writeFile(join(home, '.ssh', '.orca-relay-dir'), 'OrcaCodespaces-' + version + ' ' + address, { mode: 0o600 })
    function accept(socket) {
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
    }
    const server = windows ? secureServer(Buffer.from(address, 'hex'), accept) : createServer(accept)
    t.after(() => server.close())
    server.listen(pipeName(address, alias))
    await once(server, 'listening')
    const result = promisify(execFile)(process.execPath, [relay, 'proxy', alias], {
      env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 6000
    })
    if (localEOF) result.child.stdin.end()
    assert.equal((await result).stdout, 'firstlast')
  })
}

test('offline inventory and restore with an empty PATH, no SSH keys or executables', async t => {
  const home = await temporaryHome(t)
  const bin = join(home, 'bin')
  await mkdir(bin)
  await mkdir(join(home, '.ssh'))
  // Isolate HOME and PATH from the test runner and the user's SSH settings.
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { readFile, writeFile } from 'node:fs/promises'
    import { overview, fastHandler } from './src/fast.ts'
    import { route } from './src/tunnel.mjs'
    import { localPaths } from './src/windows.mjs'
    const alias = '${alias}'
    const key = localPaths().key.split(String.fromCharCode(92)).join('/')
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
  `], { cwd: new URL('../', import.meta.url), env: { ...process.env, HOME: home, USERPROFILE: home, PATH: bin }, timeout: 15000 })
})

test('relay refuses unsafe home paths before launching gh', async t => {
  const base = await temporaryHome(t)
  for (const suffix of ['%h', 'quote"', 'line\nbreak']) {
    const home = join(base, suffix)
    if (!windows) await mkdir(join(home, '.ssh'), { recursive: true })
    await assert.rejects(promisify(execFile)(process.execPath, [relay, 'serve', alias, 'test', 'dev',
      '/missing/gh', '/missing/ssh', String(process.pid)], { env: { ...process.env, HOME: home, USERPROFILE: home } }), { code: 2 })
  }
})

test('replace rejects extra SSH blocks and control characters without modifying the file', async t => {
  const home = await temporaryHome(t)
  await mkdir(join(home, '.ssh'))
  const file = join(home, '.ssh', alias + '.conf')
  const original = ['Host ' + alias, '  User dev', '  IdentityFile "/key"', '  IdentitiesOnly yes',
    '  ProxyCommand example', '  StrictHostKeyChecking accept-new',
    '  UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts', ''].join('\r\n')
  const digest = createHash('sha256').update(original).digest('hex')
  await writeFile(file, original)
  for (const extra of ['Host *', 'User dev\0', 'User dev\nHost *', '\tmAtCh all', ' Include=other', '# x\rHost *', 'User bad\0']) {
    const result = promisify(execFile)(process.execPath, [relay, 'replace', alias, digest], { env: { ...process.env, HOME: home, USERPROFILE: home } })
    result.child.stdin.end(Buffer.from(original.replace('User dev', extra)).toString('base64') + '\n')
    await assert.rejects(result, { code: 2 })
    assert.equal(await readFile(file, 'utf8'), original)
  }
})

test('only one concurrent replacement wins and the stale revision cannot overwrite it', async t => {
  const home = await temporaryHome(t)
  await mkdir(join(home, '.ssh'), { mode: 0o700 })
  const target = join(home, '.ssh', alias + '.conf')
  const source = ['Host ' + alias, 'User dev', 'IdentityFile "/key"', 'IdentitiesOnly yes',
    'ProxyCommand original', 'ForwardAgent no', 'ForwardX11 no', 'StrictHostKeyChecking accept-new',
    'UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts', ''].join('\n')
  await writeFile(target, source, { mode: 0o600 })
  const revision = createHash('sha256').update(source).digest('hex')
  const edit = text => {
    const result = promisify(execFile)(process.execPath, [relay, 'replace', alias, revision],
      { env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 10000 })
    result.child.stdin.end(Buffer.from(text).toString('base64') + '\n')
    return result
  }
  const variants = ['one', 'two'].map(value => source.replace('original', value))
  const results = await Promise.allSettled(variants.map(edit))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const winner = variants[results.findIndex(r => r.status === 'fulfilled')]
  await assert.rejects(edit(source))
  assert.equal(await readFile(target, 'utf8'), winner)
})

test('symbolic links and multiple hard links cannot redirect a replacement', async t => {
  const { link, symlink, unlink } = await import('node:fs/promises')
  const home = await temporaryHome(t)
  await mkdir(join(home, '.ssh'))
  const file = join(home, '.ssh', alias + '.conf')
  const other = join(home, 'other')
  const text = ['Host ' + alias, 'User dev', 'IdentityFile "/key"', 'IdentitiesOnly yes',
    'ProxyCommand x', 'StrictHostKeyChecking accept-new', 'UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts'].join('\n')
  await writeFile(other, text)
  // A directory junction is an unprivileged Windows reparse point.
  for (const indirect of [true, false]) {
    if (indirect && windows) {
      const directory = join(home, 'other-directory')
      await mkdir(directory)
      await symlink(directory, file, 'junction')
    } else if (indirect) await symlink(other, file)
    else await link(other, file)
    const digest = createHash('sha256').update(text).digest('hex')
    const result = promisify(execFile)(process.execPath, [relay, 'replace', alias, digest], { env: { ...process.env, HOME: home, USERPROFILE: home } })
    result.child.stdin.end(Buffer.from(text.replace('User dev', 'User other')).toString('base64') + '\n')
    await assert.rejects(result)
    assert.equal(await readFile(other, 'utf8'), text)
    await unlink(file)
  }
})

test('the per-session secret is readable only by its owner', async t => {
  const home = await temporaryHome(t)
  const path = await stage(join(home, 'endpoint'), 'fixture', true)
  assert.equal(await readFile(path, 'utf8'), 'fixture')
  if (windows) {
    const { stdout } = await promisify(execFile)(system('WindowsPowerShell/v1.0/powershell.exe'), [
      '-NoProfile', '-NonInteractive', '-Command', `
        $acl = [IO.File]::GetAccessControl($env:TEST_FILE)
        $rules = $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
        $acl.AreAccessRulesProtected -and $rules.Count -eq 1 -and
          ($rules[0].IdentityReference -eq [Security.Principal.WindowsIdentity]::GetCurrent().User)`
    ], { env: { ...process.env, TEST_FILE: path } })
    assert.equal(stdout.trim(), 'True')
  } else {
    const { stat } = await import('node:fs/promises')
    assert.equal((await stat(path)).mode & 0o777, 0o600)
  }
})

test('ssh -G rejection rolls the exact previous file back, including CRLF', async t => {
  const home = await temporaryHome(t)
  await mkdir(join(home, '.ssh'), { mode: 0o700 })
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { readFile, writeFile } from 'node:fs/promises'
    import { route, switchRoute } from './src/tunnel.mjs'
    import { localPaths } from './src/windows.mjs'
    const alias = '${alias}'
    const key = localPaths().key.split(String.fromCharCode(92)).join('/')
    const paths = { key, gh: '/bin/gh', ssh: process.execPath }
    const file = process.env.HOME + '/.ssh/' + alias + '.conf'
    const normal = ['Host ' + alias, 'User dev', 'IdentityFile "' + key + '"', 'IdentitiesOnly yes',
      'ProxyCommand "/bin/gh" cs ssh -c space --stdio -- -i "' + key + '"',
      'ForwardAgent no', 'ForwardX11 no', 'StrictHostKeyChecking accept-new',
      'UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts', ''].join('\\r\\n')
    await writeFile(file, normal, { mode: 0o600 })
    const { revision } = route(normal, paths, alias, 'space', 'unused')
    await assert.rejects(switchRoute(paths, alias, revision, true, new AbortController().signal), /include/)
    assert.equal(await readFile(file,'utf8'), normal)
  `], { cwd: new URL('../', import.meta.url), env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 15000 })
})

test('a reader does not block the single writer and a crash releases its reservation', async t => {
  const home = await temporaryHome(t)
  await mkdir(join(home, '.ssh'), { mode: 0o700 })
  const { DatabaseSync } = await import('node:sqlite')
  const { spawn } = await import('node:child_process')
  const file = join(home, '.ssh', '.orca-relay.lock')
  await writeFile(file, '', { mode: 0o600 })
  const reader = new DatabaseSync(file)
  try {
    reader.exec('BEGIN; SELECT name FROM sqlite_schema')
    const options = { cwd: new URL('../', import.meta.url), env: { ...process.env, HOME: home, USERPROFILE: home } }
    const module = "import {lock} from './relay/files.mjs'; const release = await lock('relay');"
    const run = () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', module + 'release()'], options)
    const owner = spawn(process.execPath, ['--input-type=module', '-e',
      module + "console.log('locked'); process.stdin.resume()"], options)
    const end = once(owner, 'exit')
    try {
      const result = await Promise.race([once(owner.stdout, 'data'), end])
      assert.equal(String(result[0]).trim(), 'locked')
      await assert.rejects(run(), error => /Error: busy/.test(error.stderr))
    } finally {
      owner.kill('SIGKILL')
      await end
    }
    await run()
  } finally {
    // Windows prevents cleanup of the temporary home while this file is open.
    reader.close()
  }
})
