import { isAbsolute } from 'node:path'
import { aliasPattern, replace, root } from './files.mjs'
import { request } from './ipc.mjs'
import { serve } from './manager.mjs'
import { proxy } from './streams.mjs'

async function readConfig() {
  let encoded = ''
  for await (const chunk of process.stdin) {
    if (chunk.length + encoded.length > 88000) throw Error('size')
    encoded += chunk.toString('latin1')
  }
  return encoded.trimEnd()
}

async function main(args) {
  const [mode, alias, name, login, gh, ssh, parent] = args
  if (Number(process.versions.node.split('.')[0]) < 24) return 2
  if (mode === 'status' && args.length === 1 ||
      ['stop', 'stop-idle'].includes(mode) && args.length === 2 && /^[a-f0-9]{32}$/.test(alias)) {
    console.log(await request(mode, alias))
    return 0
  }
  if (!aliasPattern.test(alias)) return 2
  if (mode === 'proxy' && args.length === 2) return proxy(alias)
  if (mode === 'replace' && args.length === 3) return replace(alias, name, await readConfig())
  if (mode !== 'serve' || args.length !== 7 || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(name) ||
      !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(login) || !/^[1-9]\d{0,9}$/.test(parent) ||
      Number(parent) > 0x7fffffff) return 2
  const paths = [process.execPath, process.argv[1], gh, ssh, root]
  if (paths.some(path => !isAbsolute(path) || /[\x00-\x1f"<>|&%!^$`]/.test(path))) return 2
  const command = paths.slice(0, 2).map(path => '"' + path.replaceAll('\\', '/') + '"').join(' ')
  return serve({ alias, name, login, gh: [gh], ssh: [ssh], parent: Number(parent), proxy: command + ' proxy ' + alias })
}

try {
  process.exitCode = await main(process.argv.slice(2))
} catch (error) {
  if (process.argv[2] === 'serve') console.log(error.message === 'busy' ? 'busy' : 'failed-init')
  else console.error('Codespaces relay unavailable')
  process.exitCode = 1
}
