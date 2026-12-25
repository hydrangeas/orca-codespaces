import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { execPath, pid, versions } from 'node:process'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { cliEnv, localPaths, locate, runFile } from './windows.mjs'

const relay = fileURLToPath(new URL('../relay/cli.mjs', import.meta.url))
const aliasPattern = /^orca-cs-[1-9]\d{0,15}-[1-9]\d{0,15}$/
const generationPattern = /^[a-f0-9]{32}$/
const env = cliEnv()
delete env.NODE_OPTIONS
delete env.NODE_PATH
delete env.ELECTRON_RUN_AS_NODE
const options = { shell: false, windowsHide: true, env }

// Orca workers may be hosted by Electron or an AOT executable. Only a
// standalone Node executable can also serve as an OpenSSH ProxyCommand.
function runtime() {
  if (/^node(?:\.exe)?$/i.test(basename(execPath)) && Number(versions.node.split('.')[0]) >= 24) return execPath
  const node = locate('node.exe')
  if (!node) throw new Error('runtime')
  return node
}

function quoted(path) {
  if (/[\x00-\x1f"<>|&%!^$`]/.test(path)) throw new Error('path')
  return '"' + path.replaceAll('\\', '/') + '"'
}

function command(alias) {
  if (!aliasPattern.test(alias)) throw new Error('alias')
  return quoted(runtime()) + ' ' + quoted(relay) + ' proxy ' + alias
}

export function readConfig(text, paths, alias, name) {
  if (!aliasPattern.test(alias) || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(name)) throw new Error('target')
  const lines = text.trim().split(/\r?\n/).map(s => s.trim())
  const login = /^User ([a-zA-Z_][a-zA-Z0-9_.-]*)$/.exec(lines[1])?.[1]
  const expected = 'ProxyCommand ' + quoted(paths.gh) + ' cs ssh -c ' + name + ' --stdio -- -i ' + quoted(paths.key)
  // Accept the original layout for existing aliases and offline restoration.
  if (lines.length === 9 && lines[5] === 'ForwardAgent no' && lines[6] === 'ForwardX11 no') {
    lines.splice(5, 2)
  }
  if (lines.length !== 7 || lines[0] !== 'Host ' + alias || !login ||
      lines[2] !== 'IdentityFile ' + quoted(paths.key) || lines[3] !== 'IdentitiesOnly yes' ||
      lines[4].replaceAll('\\', '/') !== expected || lines[5] !== 'StrictHostKeyChecking accept-new' ||
      lines[6] !== 'UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts') throw new Error('config')
  return { login, original: lines[4].slice('ProxyCommand '.length) }
}

const marker = '# OrcaCodespaces-v1 '
const hash = text => createHash('sha256').update(text).digest('hex')

// The original line stays in the same ACL-protected file. Reject edited blocks,
// additional directives and stale restore requests before replacing anything.
export function route(text, paths, alias, name, proxy) {
  const entry = /^([ \t]*ProxyCommand[ \t]+)([^\r\n]+)(\r?\n)/m.exec(text)
  if (!entry || !text.startsWith('Host ' + alias) || text.includes('\0')) throw new Error('config')
  const prefix = text.slice(0, entry.index) + entry[1]
  const newline = entry[3]
  let original = entry[2]
  let rest = text.slice(entry.index + entry[0].length)
  const managed = rest.startsWith(marker)
  let configPaths = paths
  if (managed) {
    const line = rest.split('\n', 1)[0].trimEnd()
    const [fingerprint, encoded] = line.slice(marker.length).split(' ')
    original = Buffer.from(encoded, 'base64').toString('utf8')
    if (/[\r\n\0]/.test(original) || hash(entry[2] + '\n' + original + '\n' + text.replace(line, '')) !== fingerprint)
      throw new Error('conflict')
    // Offline restore only. Validate the saved executable as data, never execute it.
    // Starting a relay still requires an exact match with the installed gh.
    if (!paths.gh && name === undefined) {
      const gh = /^"((?:[a-z]:)?\/[^"]*\/gh(?:\.exe)?)" cs ssh /i.exec(original)?.[1]
      if (!gh) throw new Error('config')
      configPaths = { ...paths, gh }
    }
    rest = rest.slice(line.length + newline.length)
  }
  const normal = managed ? prefix + original + newline + rest : text
  const space = name ?? / cs ssh -c ([a-z0-9-]+) --stdio /.exec(normal)?.[1]
  const details = readConfig(normal, configPaths, alias, space)
  if (!space || original !== details.original) throw new Error('config')
  // Only switchRoute needs the encoded block. Validation and restore skip its construction.
  return {
    ...details, normal, managed, revision: hash(text), text,
    get fixed() {
      const before = prefix + proxy + newline
      const fingerprint = hash(proxy + '\n' + original + '\n' + before + newline + rest)
      return before + marker + fingerprint + ' ' + Buffer.from(original).toString('base64') + newline + rest
    }
  }
}

async function loadRoute(paths, alias, name) {
  const proxy = command(alias)
  const file = join(dirname(paths.key), alias + '.conf')
  const stat = await lstat(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw new Error('config')
  return route(await readFile(file, 'utf8'), paths, alias, name, proxy)
}

export async function prepare(paths, alias, name) {
  const pins = join(dirname(paths.key), alias + '.known_hosts')
  const files = await Promise.all([paths.key, paths.key + '.pub', pins, relay].map(path => lstat(path)))
  if (files.some(file => !file.isFile() || !file.size || file.size > 1024 * 1024)) throw new Error('file')
  const { login, revision } = await loadRoute(paths, alias, name)
  return { login, revision }
}

// Check file presence only. Never read private keys or launch SSH to choose the next action.
export async function localFiles(paths) {
  const configured = []
  const trusted = []
  const routes = []
  if (!paths) return { configured, trusted, routes }
  const root = dirname(paths.key)
  const entries = await readdir(root).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const file of entries) {
    const alias = file.endsWith('.conf') && file.slice(0, -5)
    if (!alias || !aliasPattern.test(alias)) continue
    const path = join(root, file)
    const stat = await lstat(path)
    if (!stat.isFile() || stat.size > 65536) continue
    const [text, known] = await Promise.all([
      readFile(path, 'utf8'), lstat(join(root, alias + '.known_hosts')).catch(() => null)
    ])
    configured.push(alias)
    if (known?.isFile() && known.size) trusted.push(alias)
    if (text.includes(marker)) routes.push({ alias, revision: hash(text) })
  }
  return { configured, trusted, routes }
}

export async function overview(paths, signal) {
  const [files, status] = await Promise.all([
    localFiles(paths),
    inspect(signal).then(session => ({ session, unavailable: false }),
      () => ({ session: null, unavailable: true }))
  ])
  return { ...files, ...status }
}

function replace(alias, revision, content) {
  return runFile(runtime(), [relay, 'replace', alias, revision], { ...options, timeout: 6000 },
    'conflict', Buffer.from(content).toString('base64') + '\n')
}

// Do not disconnect a working session if the file has already been edited.
// switchRoute validates again after the relay has stopped.
export async function checkRestore(paths, alias, revision) {
  const current = await loadRoute(paths, alias)
  if (!current.managed || current.revision !== revision) throw new Error('conflict')
}

export async function switchRoute(paths, alias, revision, enable, signal) {
  const current = await loadRoute(paths, alias)
  if (revision !== current.revision || (!enable && !current.managed)) throw new Error('conflict')
  const next = enable ? current.fixed : current.normal
  const nextRevision = current.text === next ? revision : hash(next)
  signal.throwIfAborted()
  if (current.text !== next) await replace(alias, revision, next)
  if (enable) {
    try {
      const output = await runFile(paths.ssh, ['-G', alias], { ...options, signal, timeout: 5000 }, 'include')
      const effective = output.split(/\r?\n/)
      if (!effective.includes('proxycommand ' + command(alias)) ||
          !effective.includes('forwardagent no') || !effective.includes('forwardx11 no')) throw new Error('include')
    } catch {
      if (current.text !== next) await replace(alias, nextRevision, current.text)
      throw new Error('include')
    }
  }
  return nextRevision
}

async function control(args, signal) {
  const output = await runFile(runtime(), [relay, ...args], { ...options, signal, timeout: 6000, maxBuffer: 4096 }, 'runtime')
  return output.trim()
}

export async function inspect(signal) {
  const reply = await control(['status'], signal)
  if (reply === 'idle') return null
  const { alias, generation, active } = JSON.parse(reply)
  if (!aliasPattern.test(alias) || !generationPattern.test(generation) ||
      !Number.isSafeInteger(active) || active < 0) throw new Error('status')
  return { alias, generation, active }
}

// Skip the Node runtime check for standard SSH users without a relay address.
// This assumes the address file and control socket stay published. External
// cleanup can make a relay appear idle while existing SSH streams still work.
export async function relayAlias(signal) {
  const local = localPaths()
  if (local) {
    try { await lstat(join(dirname(local.key), '.orca-relay-dir')) }
    catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
  }
  return (await inspect(signal))?.alias
}

export async function stop(generation, signal, onlyIdle = false) {
  if (!generationPattern.test(generation) || await control([onlyIdle ? 'stop-idle' : 'stop', generation], signal) !== 'stopped')
    throw new Error('changed')
  for (let i = 0; i < 10; i++) {
    const current = await inspect(signal)
    if (current?.generation !== generation) return current
  }
  throw new Error('timeout')
}

// A worker owns only the managers it started. Keep their pipes open for the
// worker's lifetime so even an ungraceful exit is observable without a PID file.
const managers = new Map()
export async function closeRelays() {
  for (const child of managers.keys()) child.stdin.end()
  await Promise.all(managers.values())
}

export async function launch(paths, alias, name, login, signal) {
  signal.throwIfAborted()
  const child = spawn(runtime(), [relay, 'serve', alias, name, login, paths.gh, paths.ssh, String(pid)],
    { ...options, stdio: ['pipe', 'pipe', 'ignore'] })
  return confirmLaunch(child, alias, signal)
}

export async function confirmLaunch(child, alias, signal, relay = { inspect, stop }) {
  managers.set(child, new Promise(resolve => child.once('close', () => {
    managers.delete(child)
    resolve()
  })))
  const lines = createInterface({ input: child.stdout })
  let generation
  let timer
  let fail
  try {
    await new Promise((resolve, reject) => {
      fail = () => reject(new Error('launch'))
      timer = setTimeout(fail, 55000)
      signal.addEventListener('abort', fail, { once: true })
      child.once('error', fail)
      child.stdin.on('error', fail)
      lines.once('error', fail)
      lines.once('close', fail)
      lines.on('line', line => {
        if (signal.aborted) return fail()
        const ready = /^ready ([a-f0-9]{32})$/.exec(line)
        if (!generation && ready) {
          // Record the ID before writing, even if the acknowledgement never arrives.
          generation = ready[1]
          child.stdin.write('commit\n')
        } else if (generation && line === generation) {
          resolve()
        } else {
          reject(new Error(['busy', 'failed-init', 'failed-ssh', 'failed-listener'].includes(line) ? line : 'launch'))
        }
      })
      if (signal.aborted) fail()
    }).finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', fail)
      lines.close()
      // An acknowledgement can still be in flight when the request is cancelled.
      if (generation) child.stdout.resume()
      else child.stdout.destroy()
    })
    const state = await relay.inspect(signal)
    signal.throwIfAborted()
    if (!state || state.generation !== generation || state.alias !== alias) throw new Error('changed')
    return state
  } catch (error) {
    // After commit an SSH stream may already be active. Closing stdin would
    // bypass the idle check, so leave that pipe owned by the worker.
    if (!generation) child.stdin.destroy()
    else await relay.stop(generation, new AbortController().signal, true).catch(() => {})
    throw error
  }
}
