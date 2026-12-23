import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync } from 'node:fs'
import { lstat, open, readFile, rename, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

export const windows = process.platform === 'win32'
export const root = join(homedir(), '.ssh')
export const aliasPattern = /^orca-cs-[1-9]\d{0,15}-[1-9]\d{0,15}$/
export const digest = data => createHash('sha256').update(data).digest('hex')
export const run = promisify(execFile)

export function system(name) {
  const dir = process.env.SystemRoot
  if (!windows || !dir || !/^[a-z]:\\/i.test(dir)) throw Error('system')
  return join(dir, 'System32', name)
}

export function checkRoot() {
  const stat = lstatSync(root)
  if (!isAbsolute(root) || !stat.isDirectory() ||
      !windows && (stat.uid !== process.getuid() || (stat.mode & 0o022))) throw Error('directory')
}

export function privateFile(stat) {
  return stat.isFile() && stat.nlink === 1 &&
    (windows || (stat.uid === process.getuid() && !(stat.mode & 0o077)))
}

// SQLite reserves a single writer across processes and releases it on crash.
// BEGIN EXCLUSIVE also conflicts with the short read another opener needs,
// so two contenders could both fail. We never write any rows or need a journal.
export async function lock(name) {
  checkRoot()
  const file = join(root, '.orca-' + name + '.lock')
  const { DatabaseSync } = await import('node:sqlite')
  try {
    const handle = await open(file, 'wx', 0o600)
    await handle.close()
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const stat = await lstat(file)
  if (!privateFile(stat) || stat.size !== 0) throw Error('lock')
  const db = new DatabaseSync(file, { allowExtension: false })
  try {
    db.exec('PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE')
    return () => db.close()
  } catch (error) {
    db.close()
    if (error.errcode === 5) throw Error('busy')
    throw error
  }
}

// Node's rename on Windows would inherit the temporary file's ACL. Use the
// Windows system shell only for OS operations unavailable through node:fs.
// Paths are data in the environment, never interpolated into script text.
async function fileOperation(command, file, target = '', revision = '') {
  const env = { ...process.env, ORCA_STAGE: file, ORCA_TARGET: target, ORCA_REVISION: revision }
  // Do not import a caller's PowerShell Core module paths into Windows PowerShell.
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'PSMODULEPATH') delete env[key]
  await run(system('WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop';" + command
  ], {
    shell: false, windowsHide: true, timeout: 4000, maxBuffer: 4096,
    env
  })
}

export async function stage(file, bytes, secret = false) {
  const path = file + '.' + randomUUID() + '.tmp'
  const out = await open(path, 'wx', 0o600)
  try {
    if (windows && secret) {
      await fileOperation(`
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = [Security.AccessControl.FileSecurity]::new()
        $acl.SetAccessRuleProtection($true,$false)
        $acl.SetOwner($sid)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
        [IO.File]::SetAccessControl($env:ORCA_STAGE,$acl)`, path)
    }
    await out.writeFile(bytes)
    await out.sync()
    await out.close()
    return path
  } catch (error) {
    await out.close()
    await unlink(path).catch(() => {})
    throw error
  }
}

function dedicated(text, alias) {
  const lines = text.replaceAll('\r\n', '\n').replace(/\n+$/, '').split('\n')
  if (lines[0] !== 'Host ' + alias || lines.some(line => /[\x00-\x08\x0a-\x1f\x7f]/.test(line))) return false
  if (lines[5]?.startsWith('# OrcaCodespaces-v1 ')) lines.splice(5, 1)
  if (lines[5]?.trim() === 'ForwardAgent no' && lines[6]?.trim() === 'ForwardX11 no') lines.splice(5, 2)
  return lines.length === 7 && /^User [a-zA-Z_][a-zA-Z0-9_.-]*$/.test(lines[1].trim()) &&
    lines[2].trimStart().startsWith('IdentityFile ') && lines[3].trim() === 'IdentitiesOnly yes' &&
    lines[4].trimStart().startsWith('ProxyCommand ') && lines[5].trim() === 'StrictHostKeyChecking accept-new' &&
    lines[6].trim() === 'UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts'
}

export async function replace(alias, revision, encoded) {
  const bytes = Buffer.from(encoded, 'base64')
  if (!aliasPattern.test(alias) || !/^[a-f0-9]{64}$/.test(revision) ||
      bytes.length > 65536 || bytes.toString('base64') !== encoded ||
      !dedicated(bytes.toString('utf8'), alias)) return 2
  const unlock = await lock(alias)
  const file = join(root, alias + '.conf')
  try {
    const temp = await stage(file, bytes)
    try {
      const stat = await lstat(file)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536 ||
          !privateFile(await lstat(temp)) || !(await readFile(temp)).equals(bytes)) return 3
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      try {
        const current = await handle.stat()
        if (stat.dev !== current.dev || stat.ino !== current.ino || current.nlink !== 1) return 3
        const previous = await handle.readFile()
        if (digest(previous) !== revision || !dedicated(previous.toString('utf8'), alias)) return 3
      } finally { await handle.close() }
      if (windows) {
        await fileOperation(`
          $file = $env:ORCA_TARGET
          if ([IO.File]::GetAttributes($file) -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
          $sha = [Security.Cryptography.SHA256]::Create()
          $hash = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($file))).Replace('-','')
          if ($hash -ne $env:ORCA_REVISION) { throw 'changed' }
          [IO.File]::Replace($env:ORCA_STAGE, $file, [System.Management.Automation.Language.NullString]::Value)`, temp, file, revision)
      } else await rename(temp, file)
      return 0
    } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error }) }
  } finally { unlock() }
}
