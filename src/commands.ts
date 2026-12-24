export type CopyRequest = { action: 'switch', login: string } | { action: 'refresh' }
  | { action: 'codex' | 'claude' }
  | { action: 'include' | 'inspect' | 'alias', alias: string }

export function commandText(request: CopyRequest): string {
  if (request?.action === 'refresh') return 'gh auth refresh --hostname github.com --scopes codespace'
  if (request?.action === 'codex') return 'codex login --device-auth'
  if (request?.action === 'claude') return 'claude auth login'
  if (request?.action === 'switch' && typeof request.login === 'string' &&
      /^[a-z0-9][a-z0-9_-]{0,99}$/i.test(request.login)) {
    return 'gh auth switch --hostname github.com --user ' + request.login
  }
  if ((request?.action === 'include' || request?.action === 'inspect' || request?.action === 'alias') &&
      typeof request.alias === 'string' && /^orca-cs-[1-9]\d{0,15}-[1-9]\d{0,15}$/.test(request.alias)) {
    if (request.action === 'include') return 'Include ' + request.alias + '.conf'
    if (request.action === 'inspect') return 'ssh -G ' + request.alias
    return request.alias
  }
  throw new Error('Invalid command')
}
