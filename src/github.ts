import { msg, prefixed, type Message } from './messages.ts'
import type { Snapshot, Space } from './list'

export type Account = { login: string, id: number }
type Scope = 'present' | 'missing' | 'unknown'
type Login = { login: string, verified: boolean, scope: Scope }
export type Diagnostic = { account: Account, scope: Scope, others: Login[] | null, ssh: boolean, api: string }
export type Result<T> = { value: T } | { error: Message, retry?: 'account' | 'list' }
type Run = (args: string[]) => Promise<string>
const get = ['api', '--hostname', 'github.com', '--method', 'GET']
const changed = msg.accountChanged
const authError = msg.checkAuth

const messages = new Map([
  ['Account changed', changed],
  ['OLD_CLI', msg.ghVersion],
  ['HTTP_401', prefixed('HTTP 401 · ', authError)],
  ['HTTP_403', msg.ghForbidden],
  ['HTTP_404', msg.ghNotFound],
  ['RATE_LIMIT', msg.ghLimit],
  ['TIMEOUT', msg.ghTimeout],
  ['NETWORK', msg.ghNetwork],
  ['BUFFER', msg.ghSize],
  ['Unexpected owner', msg.ghOwner],
  ['Invalid page', msg.ghPage],
  ['Incomplete list', msg.ghCount],
])

export function explain(cause: unknown, fallback: Message): Message {
  const code = cause instanceof Error ? cause.message : ''
  return messages.get(code === 'HTTP_429' ? 'RATE_LIMIT' : code) ?? fallback
}

function record(value: unknown, error = 'Invalid object'): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(error)
  return value as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid text')
  return value
}

function id(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid ID')
  return value
}

export async function identity(run: Run): Promise<Account> {
  const user = record(JSON.parse(await run([...get, '/user', '--jq', '{login, id}'])))
  return { login: text(user.login), id: id(user.id) }
}

export async function matches(run: Run, expected: Account) {
  const actual = await identity(run)
  return actual.id === expected.id && actual.login === expected.login
}

function codespaceScope(state: unknown, scopes: unknown): Scope {
  if (state !== 'success' || typeof scopes !== 'string' || !scopes.trim()) return 'unknown'
  const names = scopes.split(/[,\s]+/).filter(Boolean)
  if (!names.length || names.some(name => !/^[a-z0-9_:-]+$/i.test(name))) return 'unknown'
  return names.includes('codespace') ? 'present' : 'missing'
}

async function loginStatus(run: Run, current: Account) {
  try {
    const raw = await run(['auth', 'status', '--hostname', 'github.com', '--json', 'hosts',
      '--jq', '[.hosts["github.com"][] | {login, active, state, scopes}]'])
    const entries: unknown = JSON.parse(raw)
    if (!Array.isArray(entries)) return null
    const others = new Map<string, Login>()
    const expected = current.login.toLowerCase()
    let active = ''
    let scope: Scope = 'unknown'
    for (const entry of entries) {
      const { login, active: inUse, state, scopes } = record(entry)
      if (typeof login !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,99}$/i.test(login)) continue
      const key = login.toLowerCase()
      if (inUse === true) {
        if (active && active !== key) return null
        active = key
        scope = codespaceScope(state, scopes)
      } else if (inUse === false && key !== expected) {
        others.set(key, { login, verified: state === 'success', scope: codespaceScope(state, scopes) })
      }
    }
    if (!active) return null
    if (active !== expected) throw new Error('Account changed')
    return { scope, others: [...others.values()] }
  } catch (cause) {
    if (cause instanceof Error && cause.message === 'Account changed') throw cause
    // Older CLI versions may lack JSON status output. Keep the verified account usable.
    return null
  }
}

export async function diagnose(run: Run, ssh: boolean, api: string): Promise<Result<Diagnostic>> {
  try {
    const account = await identity(run)
    const status = await loginStatus(run, account)
    return { value: { account, scope: status?.scope ?? 'unknown', others: status?.others ?? null, ssh, api } }
  } catch (cause) {
    return { error: explain(cause, authError) }
  }
}

export function parseSpace(raw: unknown, account: Account): Space {
  const item = record(raw)
  if (id(record(item.owner).id) !== account.id) throw new Error('Unexpected owner')
  const repo = record(item.repository)
  const status = record(item.git_status ?? {})
  const pr = typeof item.pulls_url === 'string' && item.pulls_url.match(/\/pulls\/(\d+)$/)
  const space: Space = {
    id: id(item.id), name: text(item.name), state: text(item.state),
    owner: text(record(repo.owner).login), repo: text(repo.name),
    branch: typeof status.ref === 'string' && status.ref ? status.ref : ''
  }
  if (typeof repo.id === 'number' && Number.isSafeInteger(repo.id) && repo.id > 0) space.repoId = repo.id
  if (typeof item.display_name === "string" && item.display_name) space.display = item.display_name
  if (pr) space.pr = Number(pr[1])
  if (typeof status.has_unpushed_changes === 'boolean') space.unpushed = status.has_unpushed_changes
  if (typeof status.has_uncommitted_changes === 'boolean') space.uncommitted = status.has_uncommitted_changes
  const expiry = item.retention_expires_at
  if (typeof expiry === 'string' && Number.isFinite(Date.parse(expiry))) space.expiresAt = expiry
  return space
}

export async function listSpaces(run: Run, expected: Account): Promise<Result<Snapshot>> {
  let error = authError
  try {
    if (!await matches(run, expected)) return { error: changed }
    error = msg.ghList
    const output = await run([...get, '--paginate', '--slurp', '/user/codespaces'])
    error = msg.ghJson
    const pages: unknown = JSON.parse(output)
    if (!Array.isArray(pages) || !pages.length) throw new Error('Invalid page')
    const spaces = new Map<number, Space>()
    const total = record(pages[0], 'Invalid page').total_count
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) throw new Error('Invalid page')
    error = msg.ghItem
    for (const raw of pages) {
      const page = record(raw, 'Invalid page')
      if (!Array.isArray(page.codespaces) || total !== page.total_count) throw new Error('Invalid page')
      for (const item of page.codespaces) {
        const space = parseSpace(item, expected)
        spaces.set(space.id, space)
      }
    }
    if (spaces.size !== total) throw new Error('Incomplete list')
    error = authError
    if (!await matches(run, expected)) return { error: changed }
    return { value: { now: new Date().toISOString(), spaces: [...spaces.values()] } }
  } catch (cause) {
    const message = explain(cause, error)
    if (cause instanceof Error && cause.message === 'Unexpected owner') return { error: message }
    const expired = cause instanceof Error && cause.message === 'HTTP_401'
    return { error: message, retry: error !== authError && !expired ? 'list' : 'account' }
  }
}
