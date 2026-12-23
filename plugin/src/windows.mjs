import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, delimiter } from 'node:path'
import { env, platform } from 'node:process'

/** @param {string} name */
export function locate(name) {
  if (platform !== 'win32') name = name.replace(/\.exe$/, '')
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    const folder = dir.replace(/^"|"$/g, '')
    if (!isAbsolute(folder) || platform === 'win32' && !/^[a-z]:[\\/]/i.test(folder)) continue
    const path = join(folder, name)
    if (existsSync(path)) {
      // gh uses the executable's resolved path when producing its SSH configuration.
      if (platform !== 'win32' && name === 'gh') return realpathSync(path)
      return path
    }
  }
}

/** @param {string} stderr */
export function failureCode(stderr) {
  if (/unknown flag: --slurp/i.test(stderr)) return 'OLD_CLI'
  if (/rate limit/i.test(stderr)) return 'RATE_LIMIT'
  const status = stderr.match(/\bHTTP (\d{3})\b/i)?.[1]
  if (status) return 'HTTP_' + status
  if (/timeout|deadline exceeded/i.test(stderr)) return 'TIMEOUT'
  if (/dial tcp|connection refused|no such host|proxyconnect|x509:/i.test(stderr)) return 'NETWORK'
  return 'CLI'
}

// Recovery must work even if GitHub CLI or OpenSSH was removed.
export function localPaths() {
  const home = homedir()
  if (isAbsolute(home)) return { key: join(home, '.ssh', 'codespaces.auto') }
}

export function cliEnv() {
  return { ...env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }
}

/** @returns {Promise<string>} */
export function runFile(file, args, options, failure, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { ...options, shell: false, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout)
        const code = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'BUFFER'
          : error.killed ? 'TIMEOUT' : failureCode(stderr)
        reject(new Error(failure ?? code))
      })
    if (input !== undefined) {
      child.stdin.on('error', () => reject(new Error(failure)))
      child.stdin.end(input)
    }
  })
}

/** @param {AbortSignal} signal */
export function localClient(signal) {
  if (!['win32', 'darwin', 'linux'].includes(platform)) return { error: 'この OS はサポートされていません。' }
  const gh = locate('gh.exe')
  if (!gh) return { error: 'この端末に GitHub CLI をインストールし、PATH を確認してから Orca を再起動してください。' }
  const ssh = locate('ssh.exe')
  const local = localPaths()
  return {
    ssh: Boolean(ssh),
    paths: ssh && local ? { gh, ssh, ...local } : undefined,
    /** @param {string} alias @param {string} config */
    async save(alias, config) {
      if (!ssh || !local) throw new Error('SSH unavailable')
      return installConfig(dirname(local.key), alias, config, file =>
        runFile(ssh, ['-G', '-F', file, alias], { timeout: 5000, signal }, 'Invalid configuration'), signal)
    },
    /** @param {string[]} args */
    run(args) {
      return runFile(gh, args, {
        signal, timeout: args[0] === 'codespace' ? 45000 : 15000, maxBuffer: 16 * 1024 * 1024, env: cliEnv()
      })
    }
  }
}

/** @param {string} text @param {AbortSignal} signal */
export function copyToClipboard(text, signal) {
  const root = env.SystemRoot || env.windir
  const tool = platform === 'win32' && root && isAbsolute(root) ? join(root, 'System32', 'clip.exe')
    : platform === 'darwin' ? '/usr/bin/pbcopy' : platform === 'linux' ? locate('wl-copy') : undefined
  if (!tool) return Promise.resolve(false)
  const input = Buffer.from(text, platform === 'win32' ? 'utf16le' : 'utf8')
  return runFile(tool, [], { timeout: 4000, signal }, 'clipboard', input).then(() => true, () => false)
}

/**
 * @param {string} directory
 * @param {string} alias
 * @param {string} config
 * @param {(file: string) => Promise<string>} inspect
 * @param {AbortSignal} signal
 */
export async function installConfig(directory, alias, config, inspect, signal) {
  if (!/^orca-cs-[0-9]+-[0-9]+$/.test(alias)) throw new Error('Invalid alias')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('Unexpected directory')
  const file = join(directory, alias + '.conf')
  const tmp = await mkdtemp(join(directory, '.orca-'))
  try {
    const staged = join(tmp, 'config')
    await writeFile(staged, config, { flag: 'wx', mode: 0o600 })
    const lines = (await inspect(staged)).split(/\r?\n/)
    const value = (/** @type {string} */ key) => lines.find(line => line.startsWith(key + ' '))?.slice(key.length + 1)
    const directives = config.split('\n')
    const expected = (/** @type {string} */ key) => directives.find(line => line.startsWith('  ' + key + ' '))?.slice(key.length + 3)
    if (value('host') !== alias || value('user') !== expected('User') ||
        value('identityfile') !== expected('IdentityFile')?.replaceAll('"', '') ||
        value('proxycommand') !== expected('ProxyCommand') ||
        value('stricthostkeychecking') !== 'accept-new' || value('identitiesonly') !== 'yes') {
      throw new Error('SSH configuration mismatch')
    }
    signal.throwIfAborted()
    try {
      // Publish only if absent. A concurrent edit must never be replaced.
      await link(staged, file)
      return false
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      const stat = await lstat(file)
      if (!stat.isFile() || stat.size !== Buffer.byteLength(config) || await readFile(file, 'utf8') !== config) {
        throw new Error('Existing file differs')
      }
      return true
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}
