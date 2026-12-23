import { matches, parseSpace, type Account } from './github.ts'
import type { Space } from './list'

export type Target = Pick<Space, 'id' | 'name' | 'owner' | 'repo' | 'branch' | 'state'> & { account: Account }
export type Operation = 'resume' | 'prepare'
export type Request = { target: Target, operation: Operation }
export type Outcome =
  | { status: 'submitted' }
  | { status: 'prepared', existing: boolean }
  | { status: 'error', message: string, reset?: boolean }

type Client = {
  run: (args: string[]) => Promise<string>
  paths?: { gh: string, key: string }
  save?: (alias: string, config: string) => Promise<boolean>
}

export function hostAlias(target: Pick<Target, 'id' | 'account'>) {
  return 'orca-cs-' + target.account.id + '-' + target.id
}

function safePath(path: string) {
  const value = path.replaceAll('\\', '/')
  if (!/^(?:[a-z]:)?\//i.test(value) || /[\x00-\x1f"<>|&%!^$`]/.test(value)) throw new Error('path')
  return value
}

// Rebuild a single host from validated values. Never import arbitrary SSH directives.
export function sshConfig(target: Target, raw: string, paths: NonNullable<Client['paths']>) {
  if (!validTarget(target)) throw new Error('target')
  const gh = safePath(paths.gh)
  const key = safePath(paths.key)
  if (!/\/gh(?:\.exe)?$/i.test(gh) || !/\/\.ssh\/codespaces\.auto$/i.test(key)) throw new Error('path')
  const lines = raw.trim().split(/\r?\n/).map(line => line.trim())
  const host = lines[0]
  const user = /^User\s+([a-zA-Z_][a-zA-Z0-9_.-]*)$/.exec(lines[1])?.[1]
  const proxy = ' cs ssh -c ' + target.name + ' --stdio -- -i '
  const normalize = (value: string) => value.replaceAll('\\', '/')
  if (!user || host !== 'Host cs.' + target.name + '.' + target.branch.replaceAll('/', '-') || /\s/.test(host.slice(5)) ||
      lines.length !== 8 || normalize(lines[2]) !== 'ProxyCommand ' + gh + proxy + key ||
      lines[3] !== 'UserKnownHostsFile=/dev/null' || lines[4] !== 'StrictHostKeyChecking no' ||
      lines[5] !== 'LogLevel quiet' || lines[6] !== 'ControlMaster auto' ||
      normalize(lines[7]) !== 'IdentityFile ' + key) throw new Error('format')
  const originalKey = lines[7].slice('IdentityFile '.length)
  const alias = hostAlias(target)
  return [
    'Host ' + alias,
    '  User ' + user,
    '  IdentityFile "' + key + '"',
    '  IdentitiesOnly yes',
    '  ProxyCommand "' + gh + '"' + proxy + '"' + originalKey + '"',
    '  ForwardAgent no',
    '  ForwardX11 no',
    '  StrictHostKeyChecking accept-new',
    '  UserKnownHostsFile ~/.ssh/' + alias + '.known_hosts',
    ''
  ].join('\n')
}

export function validTarget(target: Target) {
  return typeof target?.name === 'string' && /^[a-z0-9][a-z0-9-]{0,99}$/.test(target.name) &&
    [target.id, target.account?.id].every(id => Number.isSafeInteger(id) && id > 0)
}

const mismatch: Outcome = {
  status: 'error', reset: true, message: '認証先または環境が変更されました。アカウントと一覧を再確認してください。'
}

export async function verifyTarget(run: Client['run'], target: Target, signal: AbortSignal) {
  if (!validTarget(target) || signal.aborted || !await matches(run, target.account)) return false
  const raw = await run(['api', '--hostname', 'github.com', '--method', 'GET', '/user/codespaces/' + target.name])
  const space = parseSpace(JSON.parse(raw), target.account)
  return space.id === target.id && space.name === target.name && space.state === target.state &&
    space.owner === target.owner && space.repo === target.repo && space.branch === target.branch &&
    await matches(run, target.account) && !signal.aborted
}

export async function perform(client: Client, request: Request, signal: AbortSignal): Promise<Outcome> {
  const { target, operation } = request
  const start = operation === 'resume'
  if ((!start && operation !== 'prepare') || !validTarget(target) ||
      target.state !== (start ? 'Shutdown' : 'Available')) return mismatch
  const { run, paths, save } = client
  if (!start && (!paths || !save)) return { status: 'error', message: 'OpenSSH とホームフォルダーを確認してください。' }
  const endpoint = '/user/codespaces/' + target.name
  let message = '対象を照合できません。一覧を更新してください。'
  try {
    if (!await verifyTarget(run, target, signal)) return mismatch
    if (start) {
      message = '再開結果を確認できません。再送せずに一覧を更新し、状態を確認してください。'
      const started = JSON.parse(await run(['api', '--hostname', 'github.com', '--method', 'POST',
        endpoint + '/start', '--jq', '{id, name}']))
      if (started.id !== target.id || started.name !== target.name) throw new Error('Unexpected response')
      return { status: 'submitted' }
    }
    if (!paths || !save) return mismatch
    message = 'SSH 設定を生成できません。gh と環境の SSH サーバーを確認してください。sshd がない場合は、管理者に devcontainer.json への sshd Feature の追加と再ビルドを依頼してください。'
    const output = await run(['codespace', 'ssh', '--config', '-c', target.name])
    message = 'SSH 設定の対象、鍵、ProxyCommand を検証できません。保存を中止しました。'
    const config = sshConfig(target, output, paths)
    if (!await matches(run, target.account) || signal.aborted) return mismatch
    message = '専用ファイルの競合、書き込み権限、または ssh -G による検証でエラーが発生しました。既存ファイルは上書きしません。'
    const existing = await save(hostAlias(target), config)
    return { status: 'prepared', existing }
  } catch {
    return { status: 'error', message }
  }
}

// A single worker owns both normal SSH setup and relay mutations. Reject duplicate
// clicks immediately instead of queuing a command against a potentially stale target.
export function operationGuard() {
  let busy = false
  return function guard<Args extends unknown[], Result>(run: (...args: Args) => Promise<Result>) {
    return async (...args: Args) => {
      if (busy) return { status: 'error' as const, message: '別の操作を実行中です。完了するまでお待ちください。' }
      busy = true
      try {
        return await run(...args)
      } finally {
        busy = false
      }
    }
  }
}
