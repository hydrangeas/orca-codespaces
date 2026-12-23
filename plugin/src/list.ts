export type Space = {
  id: number
  owner: string
  repo: string
  name: string
  branch: string
  pr?: number
  display?: string
  state: string
  expiresAt?: string
  unpushed?: boolean
  uncommitted?: boolean
}

export type Snapshot = { now: string, spaces: Space[] }
export type Filter = '全件' | '稼働中' | '要確認'

export function sample(): Snapshot {
  const api = { owner: 'orchard', repo: 'api', branch: 'fix/session', pr: 24 }
  return {
    now: '2026-12-19T03:00:00Z',
    spaces: [
      { ...api, id: 1, name: 'cedar', state: 'Shutdown', unpushed: true,
        expiresAt: '2026-12-19T07:00:00Z' },
      { ...api, id: 2, name: 'maple', state: 'Available', unpushed: false },
      { id: 3, owner: 'harbor', repo: 'web', branch: 'main', name: 'dune',
        state: 'Shutdown' }
    ]
  }
}

function expiryReason(space: Space, timestamp: number) {
  if (space.state !== 'Shutdown' || !space.expiresAt) return
  const remaining = Date.parse(space.expiresAt) - timestamp
  if (remaining <= 6 * 3600000) return remaining <= 0 ? '削除予定時刻を過ぎています' : '削除まで6時間以内'
}

// Timestamps may change the warnings even when GitHub returns identical spaces.
export function sameRows(a: Snapshot, b: Snapshot) {
  if (a.spaces.length !== b.spaces.length) return false
  let before: number | undefined
  let after: number | undefined
  return a.spaces.every((x, i) => {
    if (!sameSpace(x, b.spaces[i])) return false
    if (x.state !== 'Shutdown' || !x.expiresAt) return true
    before ??= Date.parse(a.now)
    after ??= Date.parse(b.now)
    return expiryReason(x, before) === expiryReason(x, after)
  })
}

export function sameSpace(x: Space, y: Space) {
  return x.id === y.id && x.owner === y.owner && x.repo === y.repo && x.name === y.name &&
    x.branch === y.branch && x.pr === y.pr && x.display === y.display && x.state === y.state &&
    x.unpushed === y.unpushed && x.uncommitted === y.uncommitted && x.expiresAt === y.expiresAt
}

export function rows({ now, spaces }: Snapshot) {
  const timestamp = Date.parse(now)
  const unique = new Map<number, Space>()
  for (const space of spaces) unique.set(space.id, space)
  return Array.from(unique.values(), space => {
    const reasons: string[] = []
    const expiry = expiryReason(space, timestamp)
    if (expiry) reasons.push(expiry)
    if (space.unpushed) reasons.push('未 push の変更があります')
    if (space.uncommitted) reasons.push('未コミットの変更があります')
    return { ...space, reasons }
  })
}

type Row = ReturnType<typeof rows>[number]

export function counts(items: Row[]) {
  const totals = { 全件: items.length, 稼働中: 0, 要確認: 0 }
  for (const item of items) {
    if (item.state === 'Available') totals.稼働中++
    if (item.reasons.length) totals.要確認++
  }
  return totals
}

export function groups<T extends Row>(items: T[], query: string, filter: Filter) {
  const result = new Map<string, T[]>()
  const term = query.trim().toLowerCase()
  for (const item of items) {
    if (filter === '稼働中' && item.state !== 'Available') continue
    if (filter === '要確認' && !item.reasons.length) continue
    if (term) {
      const fields = [item.owner + '/' + item.repo, item.branch, item.name, item.display ?? "", item.pr ? '#' + item.pr : '']
      if (!fields.some(field => field.toLowerCase().includes(term))) continue
    }
    const group = result.get(item.owner)
    if (group) group.push(item)
    else result.set(item.owner, [item])
  }
  return result
}

const states = new Map([
  ['Available', '稼働中'], ['Shutdown', '停止中'], ['ShuttingDown', '停止処理中'],
  ['Starting', '起動中'], ['Queued', '順番待ち'], ['Provisioning', '準備中'],
  ['Created', '作成済み'], ['Awaiting', '待機中'], ['Unavailable', '利用不可'],
  ['Deleted', '削除済み'], ['Moved', '移動済み'], ['Rebuilding', '再構築中'],
  ['Updating', '更新中'], ['Exporting', 'エクスポート中'], ['Failed', '失敗'],
  ['Unknown', '状態不明']
])

export function stateLabel(state: string) {
  return states.get(state) ?? '状態不明'
}

export function localTime(value?: string, withDate = false) {
  if (!value) return '未取得'
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return '未取得'
  const two = (n: number) => String(n).padStart(2, '0')
  const clock = two(date.getHours()) + ':' + two(date.getMinutes())
  return withDate
    ? date.getFullYear() + '/' + two(date.getMonth() + 1) + '/' + two(date.getDate()) + ' ' + clock
    : clock + ':' + two(date.getSeconds())
}

// Restrict creation to an explicit GitHub repository, never a search fragment or URL.
export function repositoryKey(input: string) {
  if (typeof input !== 'string') return null
  const key = input.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/.test(key) ? key : null
}

export function hasRepository(spaces: Space[], key: string) {
  return spaces.some(space => (space.owner + '/' + space.repo).toLowerCase() === key)
}

export function reviewKey(input: string) {
  if (typeof input !== 'string') return null
  const match = /^(?:https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/([1-9]\d*)\/?|([^/]+\/[^/#]+)#([1-9]\d*))$/i.exec(input.trim())
  if (!match) return null
  const repository = repositoryKey(match[1] || match[3])
  const number = Number(match[2] || match[4])
  if (!repository || !Number.isSafeInteger(number)) return null
  const suffix = '-pr-' + number
  const name = repository.split('/')[1].replace(/[^a-z0-9-]/g, '-').slice(0, 48 - suffix.length)
  return { repository, number, display: name + suffix }
}
