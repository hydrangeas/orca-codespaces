import {
  atom, derived, Badge, Box, Button, Callout, Collapsible, Heading, IconButton, Input,
  List, ListItem, plugin, type PanelContext, read, Row, Select, Separator, set, Skeleton, Spinner,
  Stack, Tab, Tabs, Text, Toolbar
} from 'orca'
import { commandText, type CopyRequest } from './commands'
import { hostAlias, type Target, type Request } from './connection'
import type { Diagnostic } from './github'
import type { FastRequest, Overview } from './fast'
import { counts, reviewKey, groups, hasRepository, repositoryKey, localTime, sameRows, sameSpace, rows, stateLabel, type Filter, type Snapshot } from './list'

// Never persist credentials, relay control IDs, consent or pending operations.
const remember = { persist: 'plugin' } as const
const accountId = atom<number | null>('accountId', null, remember)
const query = atom('search', '', remember)
const reviewInput = atom('')
const browseReviews = atom(false)
const filter = atom<Filter>('filter', '全件', remember)
const page = atom('page', 0, remember)
const selected = atom<number | null>('selected', null, remember)
const details = atom('details', false, remember)
const interval = atom('autoCheckSeconds', '60', remember)
const diagnostic = atom<Diagnostic | null>(null)
const snapshot = atom<Index | null>(null)
// Undefined until the SSH inventory is loaded, null if the read failed.
const local = atom<Overview | null | undefined>(undefined)
const loading = atom(false)
const accountOpen = atom(false)
const switching = atom('')
const failure = atom('')
const stale = atom(false)
const pending = atom<{ alias: string, label: string } | null>(null)
const busy = derived(() => !!read(pending) || read(loading))
// Only deadlines survive a remount. A saved value can suppress a button, never start a host.
const createUntil = atom<Record<string, number>>('createUntil', {}, remember)
const submitted = atom<Record<string, number>>('resumeUntil', {}, remember)
const transitionWindow = 120_000
let lastCheck = 0
let nextCheck = 0
let transitionSince: number | null = null
let checking = false
const consent = atom<{ alias: string, label: string, explanation: string, run: () => Promise<void> } | null>(null)
const notice = atom<{ alias: string, text: string, error?: boolean } | null>(null)
const copied = atom('')
let generation = 0
let copyGeneration = 0

// Recreating a tab starts a fresh panel. Restore display data before its first render.
type Preview = { saved: number, info: Diagnostic, data: Snapshot, status: Overview | null }
const preview = atom<Preview | null>('lastView', null, remember)

function rememberView(saved: number) {
  const info = read(diagnostic)
  const index = read(snapshot)
  if (!info || !index || info.account.id !== read(accountId)) return
  const localState = read(local) ?? null
  const { view: { aliases }, source: data } = index
  const status = localState && {
    configured: localState.configured.filter(a => aliases.has(a)),
    trusted: localState.trusted.filter(a => aliases.has(a)),
    unavailable: localState.unavailable,
    routes: localState.routes.filter(r => aliases.has(r.alias)).map(r => ({ alias: r.alias, revision: '' })),
    session: localState.session && aliases.has(localState.session.alias)
      ? { ...localState.session, generation: '' } : null
  }
  const view = { saved, info: { ...info, others: null }, data, status }
  set(preview, JSON.stringify(view).length < 32000 ? view : null)
}

function clearList() {
  transitionSince = null
  set(snapshot, null)
  set(preview, null)
}

function clearAction() {
  set(consent, null)
  set(notice, null)
  set(copied, '')
  copyGeneration++
}

function select(id: number | null) {
  if (read(pending)) return
  clearAction()
  set(details, false)
  set(selected, id)
}

function resetSelection() {
  set(inbox,null)
  set(createUntil, {})
  set(submitted, {})
  clearList()
  set(query, '')
  set(reviewInput, '')
  set(browseReviews, false)
  set(filter, '全件')
  set(page, 0)
  select(null)
}

function forget() {
  generation++
  set(accountId, null)
  resetSelection()
  set(local, undefined)
  set(recovery, false)
  set(diagnostic, null)
  set(switching, '')
  set(accountOpen, false)
  set(failure, '')
  set(loading, false)
  set(stale, false)
}

function inventory(signal?: AbortSignal) {
  return plugin.request('tunnel.overview', undefined, { timeoutMs: 10000, signal }).catch(() => null)
}

async function inspect(version: number, current?: Overview) {
  const result = current ?? await inventory()
  if (version !== generation) return
  set(local, result)
  const cached = read(preview)
  if (cached) rememberView(cached.saved)
}

function failed(message: string) {
  set(stale, true)
  set(failure, message)
}

async function checkAccount(version: number, reuseUntil: number) {
  const checked = await plugin.request('github.check', undefined, { timeoutMs: 35000 })
  if (version !== generation) return
  if ('error' in checked) {
    clearList()
    return failed(checked.error)
  }
  const info = checked.value
  const prior = read(accountId)
  const changed = prior && prior !== info.account.id
  if (changed) resetSelection()
  const requested = read(switching)
  set(diagnostic, info)
  if (requested && requested !== info.account.login) {
    return failed('gh で @' + requested + ' に切り替えてから、一覧を更新してください。')
  }
  set(switching, '')
  if (changed && !requested) {
    set(accountId, null)
    set(failure, 'アカウントが変更されました。@' + info.account.login + ' で一覧を取得しますか？')
    return
  }
  set(accountId, info.account.id)
  if (info.scope === 'missing') return clearList()
  // Keep a recent snapshot only after validating the account again.
  if (prior === info.account.id && read(snapshot) && Date.now() < reuseUntil) return
  return info
}

async function updateList(version: number, reuseUntil: number, ctx?: PanelContext) {
  const load = async () => {
    const info = ctx ? read(diagnostic) : await checkAccount(version, reuseUntil)
    if (!info || version !== generation) return
    return plugin.request('github.list', info.account, { timeoutMs: 55000, signal: ctx?.signal })
  }
  const [status, result] = await Promise.all([inventory(ctx?.signal), load().catch(() => null)])
  if (version !== generation || (ctx && !canCheck(ctx))) return
  set(local, status)
  if (result === null) return failed(ctx ? '自動チェックに失敗しました。通信状況を確認してください。' : '一覧を取得できません。通信状況と gh の認証状態を確認してください。')
  if (!result) {
    if (read(snapshot) && !read(stale)) rememberView(lastCheck)
    return
  }
  if ('error' in result) {
    if (result.retry !== 'list') clearList()
    return failed(result.error)
  }
  const info = read(diagnostic)
  if (info) {
    applyList(result.value, info)
    const live=read(session)
    if(live.phase==='error'&&live.sessionId)void sessionRequest({mode:'read'})
    if(live.phase==='ready'&&live.alias){
      const row=read(snapshot)?.view.aliases.get(live.alias)
      if(!row||['Shutdown','ShuttingDown','Deleted'].includes(row.state))void sessionRequest({mode:'read'})
    }
  }
  set(stale, false)
  set(failure, '')
}

// An explicit first load opts into read-only restoration for this account only.
async function refresh(reuseUntil = 0) {
  if (read(busy)) return
  clearAction()
  nextCheck = 0
  const version = ++generation
  const requested = read(switching)
  set(loading, true)
  set(failure, '')
  try {
    await updateList(version, reuseUntil)
  } finally {
    if (version === generation) {
      if (requested && !read(stale) && read(snapshot)) set(accountOpen, false)
      lastCheck = read(stale) ? Date.now() : read(preview)?.saved ?? Date.now()
      set(loading, false)
    }
  }
}

function makeItem(space: SpaceRow): Item {
  const number = space.pr ?? space.display?.match(/-pr-([1-9]\d*)$/)?.[1]
  const key = number ? reviewKey(space.owner + '/' + space.repo + '#' + number) : null
  const dedicated = !!key && space.display === key.display
  const ref = key && (space.pr || dedicated) ? key.repository + '#' + key.number : null
  return { ...space, ref, dedicated, closed: spaceRow(space) }
}

// Reuse immutable rows across refreshes, never across accounts.
function buildIndex(data: Snapshot, info: Diagnostic, previous?: Item[]) {
  const aliases = new Map<string, Item>()
  const reviews: Reviews = new Map()
  let changing = false
  const items = rows(data).map((space, i) => {
    changing ||= ['ShuttingDown', 'Starting', 'Queued', 'Provisioning', 'Created'].includes(space.state)
    const old = previous?.[i]
    const item = old && sameSpace(old, space) && old.reasons.length === space.reasons.length &&
      old.reasons.every((reason, j) => reason === space.reasons[j]) ? old : makeItem(space)
    if (item.ref) reviews.set(item.ref, reviews.has(item.ref) ? null : item)
    aliases.set(hostAlias({ id: item.id, account: info.account }), item)
    return item
  })
  const totals = counts(items)
  return { source: data, changing, aliases, items, reviews, totals,
    account: info.account, layout: createLayout(items, reviews, totals), requests: createInbox(reviews) }
}

type ViewIndex = ReturnType<typeof buildIndex>
type Index = { source: Snapshot, updated: string, view: ViewIndex, recent: ViewIndex[] }

// A resume/stop cycle can pass through four states. Retain their display
// indexes only while the same account and ordered Codespace IDs are present.
// Always persist the latest response and advance the poll clock independently.
function indexList(data: Snapshot, info: Diagnostic, now: number, prior?: Index | null): Index {
  const previous = prior?.view
  const sameAccount = previous && previous.account.id === info.account.id &&
    previous.account.login === info.account.login
  const updated = localTime(data.now)
  if (prior && sameAccount && sameRows(prior.source, data)) {
    return { source: data, updated, view: previous, recent: prior.recent }
  }
  const recent = prior && sameAccount && previous.items.length === data.spaces.length &&
    previous.items.every((item, i) => item.id === data.spaces[i].id) ? prior.recent : null
  const restored = recent?.find(entry => sameRows(entry.source, data))
  const view = restored ?? buildIndex(data, info, sameAccount ? previous.items : undefined)
  transitionSince = view.changing ? transitionSince ?? now : null
  const next: ViewIndex[] = []
  if (prior && recent) {
    next.push(prior.view)
    for (let i = 0; i < recent.length && next.length < 3; i++) {
      if (recent[i] !== restored) next.push(recent[i])
    }
  }
  return { source: data, updated, view, recent: next }
}

function applyList(data: Snapshot, info: Diagnostic) {
  const now = Date.now()
  const index = indexList(data, info, now, read(snapshot))
  const id = read(selected)
  if (id !== null && !index.view.aliases.has(hostAlias({ id, account: info.account }))) select(null)
  const deadlines = Object.entries(read(submitted))
  if (deadlines.length) set(submitted, Object.fromEntries(deadlines.filter(([alias, until]) =>
    Number.isFinite(until) && until > now && until <= now + transitionWindow &&
    ['Shutdown', 'Starting', 'Provisioning', 'Queued'].includes(index.view.aliases.get(alias)?.state ?? '')
  )))
  set(snapshot, index)
  rememberView(now)
}

function canCheck(ctx: PanelContext) {
  return !ctx.signal.aborted && read(ctx.visible) && !!read(accountId) && !!read(snapshot) &&
    !!Number(read(interval)) && !read(busy) && !read(consent) && !read(switching)
}

async function checkStatus(ctx: PanelContext) {
  const now = Date.now()
  if (checking || now < nextCheck || !canCheck(ctx)) return
  const fast = (Object.values(read(submitted)).some(until => until > now) ||
    (transitionSince !== null && now - transitionSince < transitionWindow)) && !read(stale)
  nextCheck = lastCheck + (fast ? 5000 : Number(read(interval)) * 1000)
  if (now < nextCheck) return
  const version = generation
  checking = true
  try {
    await updateList(version, 0, ctx)
  } finally {
    checking = false
    if (version === generation) lastCheck = Date.now()
  }
}

export function setup(ctx: PanelContext) {
  // Versions through 0.1.12 saved the PR in the Codespace filter.
  if(reviewKey(read(query)))set(query,'')
  set(reviewInput,'')
  const cached = read(preview)
  const age = cached ? Date.now() - cached.saved : -1
  let reuseUntil = 0
  if (cached && cached.info.account.id === read(accountId) && age >= 0 && age < 300000) {
    set(snapshot, indexList(cached.data, cached.info, cached.saved))
    set(diagnostic, cached.info)
    set(local, cached.status ?? undefined)
    lastCheck = cached.saved
    if (transitionSince === null && !Object.keys(read(submitted)).length) reuseUntil = cached.saved + (Number(read(interval)) || 300) * 1000
  } else if (cached) set(preview, null)
  if (read(accountId)) void refresh(reuseUntil)
  if(read(accountId))void sessionRequest({mode:'read'})
  const closed=plugin.on('review.closed',id=>{
    const live=read(session)
    if((live.phase==='ready'||live.phase==='error')&&live.sessionId===id)void sessionRequest({mode:'read'})
  })
  const timer = setInterval(() => {
    if(active() && read(session).phase!=='unknown' && Date.now()>=pollAt && (read(session).phase==='busy'||read(ctx.visible)))void sessionRequest({mode:'read'})
    if(read(session).phase!=='busy')void checkStatus(ctx)
  },1000)
  return () => { closed.dispose(); clearInterval(timer); sequence++; generation++; copyGeneration++ }
}

async function copy(request: CopyRequest) {
  const version = ++copyGeneration
  set(copied, 'pending-' + request.action)
  const ok = await plugin.request('command.copy', request).catch(() => false)
  if (version === copyGeneration) set(copied, ok ? request.action : 'failed-' + request.action)
}

function command(request: CopyRequest, label: string) {
  const state = read(copied)
  const done = state === request.action
  return <Stack gap="none">
    <Row justify="between" align="center" gap="xs">
      <Text size="xs" muted>{request.action === 'alias' ? 'SSH ホスト名（Orca の接続先）' : label}</Text>
      <IconButton icon={done ? 'check' : 'copy'} label={done ? 'コピーしました' : label + 'をコピー'}
        disabled={state.startsWith('pending-')} size="xs" onPress={() => copy(request)} />
    </Row>
    {state === 'failed-' + request.action
      ? <Input label="手動でコピー" value={commandText(request)} />
      : <Text size="xs">{commandText(request)}</Text>}
  </Stack>
}

async function action(alias: string, label: string, run: () => Promise<void>) {
  if (read(busy)) return
  generation++
  set(pending, { alias, label })
  set(notice, null)
  try { await run() }
  catch { set(consent, null); set(notice, { alias, text: '結果を確認できません。一覧を更新して状態を確認してください。', error: true }) }
  finally { set(pending, null) }
}

function confirm(alias: string, label: string, explanation: string, run: () => Promise<void>) {
  set(notice, null)
  set(consent, { alias, label, explanation, run })
}

function confirmation(alias: string) {
  const choice = read(consent)
  if (choice?.alias !== alias) return null
  return <Stack gap="sm">
    <Text size="xs">{choice.explanation}</Text>
    <Row wrap gap="xs">
      <Button size="xs" variant="ghost" disabled={!!read(pending)} onPress={clearAction}>キャンセル</Button>
      <Button size="xs" variant="solid" tone="accent" disabled={read(busy)}
        onPress={() => action(alias, choice.label, choice.run)}>{choice.label}</Button>
    </Row>
  </Stack>
}

function normal(target: Target, resume: boolean) {
  const alias = hostAlias(target)
  confirm(alias, resume ? '再開する' : '設定を作成',
    resume ? '再開すると、利用料金が発生する場合があります。'
      : 'gh で接続し、SSH 設定を追加します。既存の設定は保持されます。SSH 鍵の生成・移行や環境の起動により、料金が発生する場合があります。',
    () => manage(alias, { target, operation: resume ? 'resume' : 'prepare' }))
}

async function manage(alias: string, request: FastRequest | Request) {
  const options = { timeoutMs: 115000 }
  const result = 'operation' in request
    ? await plugin.request('github.connect', request, options)
    : await plugin.request('tunnel.manage', request, options)
  // Keep the confirmation mounted until the new inventory is available.
  if ('action' in request || result.status === 'prepared')
    await inspect(generation, result.status === 'idle' ? result.inventory : undefined)
  set(consent, null)
  if (result.status === 'error') {
    if ('reset' in result && result.reset) set(stale, true)
    set(notice, { alias, text: result.message, error: true })
  } else if (result.status === 'submitted') {
    nextCheck = 0
    lastCheck = Date.now()
    set(submitted, { ...read(submitted), [alias]: lastCheck + transitionWindow })
  } else if (result.status === 'prepared') {
    set(notice, { alias, text: '専用の設定を確認しました。' })
  } else if (result.status === 'idle') {
    set(notice, { alias, text: result.restored ? '通常の SSH 設定に戻しました。' : '中継を終了しました。高速設定は維持されています。' })
  } else if (result.session.alias !== alias) {
    set(notice, { alias, text: '先に別の環境の中継を終了してください。' })
  }
}

function relayControls(alias: string, expanded: boolean) {
  const info = read(local)
  const session = info?.session?.alias === alias ? info.session : null
  const route = info?.routes.find(r => r.alias === alias)
  const request = expanded
    ? route && { action: 'restore' as const, route, ...(session && { generation: session.generation }) }
    : session && { action: 'stop' as const, generation: session.generation }
  if (!request) return null
  const label = expanded ? '通常設定に戻す' : '終了する'
  const finish = () => {
    if (session?.active) {
      confirm(alias, label, '作業を保存してください。' +
        (expanded ? '中継の接続をすべて切断し、専用の SSH 設定を元に戻します。' : '中継の接続をすべて切断します。高速設定は維持されます。'), () => manage(alias, request))
    } else {
      return action(alias, expanded ? '復元中' : '中継を終了中', () =>
        manage(alias, session ? { ...request, onlyIdle: true } : request))
    }
  }
  return <Button size="xs" variant="outline" disabled={read(busy)} onPress={finish}>
    {expanded ? session ? '中継を終了して通常設定に戻す' : label : '中継を終了'}
  </Button>
}

function feedback(alias: string) {
  const message = read(notice)
  const progress = read(pending)
  if (progress?.alias === alias) return <Spinner label={progress.label + '…'} />
  if (message?.alias !== alias) return null
  return <Text size="xs" tone={message.error ? 'warning' : 'neutral'}>{message.text}</Text>
}

function registration(alias: string) {
  return <Stack gap="sm">
    <Text size="xs">1. 次の設定行がない場合は、~/.ssh/config の先頭に追加します。</Text>
    {command({ action: 'include', alias }, '~/.ssh/config に追加する設定')}
    <Text size="xs">2. リモートホストで SSH 設定を同期し、起動時の再接続を無効にします。</Text>
    {command({ action: 'alias', alias }, 'ホスト名')}
    <Text size="xs">3. ホスト鍵を確認して接続し、その後、一度切断してください。</Text>
  </Stack>
}

type SpaceRow = ReturnType<typeof rows>[number]
// null means multiple matches. An absent key means creation is possible.
type Reviews = Map<string, Item | null>
type Item = SpaceRow & { ref:string|null, dedicated:boolean, closed: ReturnType<typeof spaceRow> }
function actions(space: SpaceRow, info: Diagnostic) {
  const { id, name, owner, repo, branch, state } = space
  const target = { id, name, owner, repo, branch, state, account: info.account }
  const alias = hostAlias(target)
  const status = read(local)
  const ready = status?.session?.alias === alias
  const configured = status?.configured.includes(alias)
  const trusted = status?.trusted.includes(alias)
  const fixed = status?.routes.some(route => route.alias === alias)
  const blocked = read(busy) || read(stale) || !!read(switching) || !!read(consent)
  const register = configured && !trusted && !fixed && !ready && state === 'Available'
  function next() {
    if (ready) return <Stack gap="xs">
      <Text size="xs">リモートホストで {alias} に接続してください。</Text>
      {relayControls(alias, false)}
    </Stack>
    if (read(submitted)[alias]) return read(interval) === '0' || read(stale)
      ? <Text size="xs">再開を要求しました。一覧を更新してください。</Text>
      : <Spinner label="起動を確認中…" />
    if (state === 'Shutdown') return <Button size="xs" variant="solid" tone="accent" disabled={blocked}
      onPress={() => normal(target, true)}>再開</Button>
    if (['ShuttingDown', 'Starting', 'Provisioning', 'Rebuilding'].includes(state) && read(interval) !== '0' && !read(stale))
      return <Spinner label={stateLabel(state) + '…'} />
    if (state !== 'Available') return <Text size="sm">{read(interval) === '0' ? '状態が変わったら、一覧を更新してください。' : '状態の変化を自動で確認しています。'}</Text>
    if (!info.ssh) return <Text size="sm">この端末に OpenSSH が必要です。</Text>
    if (status === null) return null
    if (!status) return <Skeleton lines={2} label="SSH 設定を確認中" />
    if (!configured) return <Button size="xs" variant="solid" tone="accent" disabled={blocked}
      onPress={() => normal(target, false)}>SSH 設定を準備</Button>
    if (register) return <Stack gap="xs">
      {registration(alias)}
      <Button size="sm" disabled={read(busy)} onPress={() => action(alias, '確認中', async () => {
        await inspect(generation)
        if (!read(local)?.trusted.includes(alias)) set(notice, { alias, text: '専用の known_hosts が見つかりません。初回接続を確認してください。', error: true })
      })}>初回接続を確認</Button>
    </Stack>
    if (status.unavailable) {
      const message = fixed ? '中継の状態を確認できません。' : 'Orca のリモートホストから通常接続できます。'
      return <Text size="sm">{message + '高速接続に必要な .NET 10 以降と、同梱 DLL を確認してください。'}</Text>
    }
    if (status.session) {
      const other = read(snapshot)?.view.aliases.get(status.session.alias)
      return <Text size="sm">{other?.name ?? status.session.alias} を中継中です。切り替えるには、先に中継を終了してください。</Text>
    }
    return <Stack gap="xs">
      <Button size="xs" tone="accent" variant="solid" disabled={blocked}
        onPress={() => action(alias, '中継を準備中', () => manage(alias, { action: 'start', target }))}>高速接続を準備</Button>
      <Text size="xs" muted>先に切断してください。SSH 設定を切り替えます。環境の起動や料金が発生する場合があります。</Text>
    </Stack>
  }
  const expanded = read(details)
  const toggle = <Button size="xs" variant="ghost" icon={expanded ? 'collapse' : 'expand'}
    tooltip={expanded ? '詳細を閉じる' : '詳細を表示'} onPress={() => set(details, !expanded)}>詳細</Button>
  const primary = confirmation(alias) ?? next()
  const compact = !ready && !read(submitted)[alias] && !read(consent) &&
    (state === 'Shutdown' || (state === 'Available' && status && info.ssh && !configured))
  return <Box gap="sm" padding="sm" radius="md" background="muted">
    {warnings(space)}
    {space.display && <Text size="xs" muted>{space.name}</Text>}
    <Text size="xs">{owner}/{repo} · {branch}</Text>
    {compact ? <Row align="center" gap="xs" wrap>{primary}{toggle}</Row> : primary}
    {feedback(alias)}
    {!compact && toggle}
    {expanded && <Stack gap="sm">
      <Separator />
      {space.state === 'Shutdown' && <Text size="xs" muted>削除予定: {localTime(space.expiresAt, true)}</Text>}
      {space.unpushed === undefined && <Text size="xs" muted>未 push の状態は未取得です</Text>}
      <Text size="xs">{fixed ? '高速設定 · 中継終了後も設定は維持されます' : configured ? '通常の SSH 設定' : 'SSH 未設定'}</Text>
      {configured && !register && command({ action: 'alias', alias }, 'ホスト名')}
      {configured && !register && !fixed && command({ action: 'include', alias }, '~/.ssh/config に追加する設定')}
      {configured && command({ action: 'inspect', alias }, 'SSH 設定の確認コマンド')}
      {configured && state === 'Available' && <Text size="xs" muted>標準タスクでは、接続先に Git フォルダーを登録し、このホストを選択します。PR ごとにワークツリーを作成してください。</Text>}
      {!read(consent) && relayControls(alias, true)}
    </Stack>}
  </Box>
}

function warnings(space: SpaceRow) {
  return space.reasons.length > 0 && <Text tone="warning" size="xs">{space.reasons.join(' · ')}</Text>
}

function spaceRow(space: SpaceRow, open?: Diagnostic, active = false, waiting = false, disabled = false) {
  const state = waiting ? '再開を要求済み' : stateLabel(space.state)
  const description = [active && '中継中', state, !open && space.repo, space.pr && '#' + space.pr, !open && space.branch]
    .filter(Boolean).join(' · ')
  return <Stack key={space.id} gap="none">
    <Collapsible title={space.display || space.name} description={description}
      open={!!open} disabled={disabled} onChange={v => select(v ? space.id : null)}>
      {open && actions(space, open)}
    </Collapsible>
    {!open && warnings(space)}
  </Stack>
}

// Index the flat display order so updates touch only the selected and live rows.
function isReviewRow(item: Item, reviews: Reviews) {
  return item.ref && (item.dedicated || reviews.get(item.ref) !== null)
}

type LayoutState = {
  term: string, mode: Filter, page: number, inline: string, account: Diagnostic['account'],
  disabled: boolean, blocked: boolean, connected: boolean, pinned?: Item, requests?: string[]
}

// Bound the native view tree, not the search, PR matching or status totals.
const pageSize = 40
function groupRows(items: Item[], reviews: Reviews, totals: ReturnType<typeof counts>, state: LayoutState) {
  const { term, mode, disabled } = state
  const owners = groups(items, term, mode)
  const pinned = state.pinned && owners.get(state.pinned.owner)?.includes(state.pinned)
  let count = 0
  for (const spaces of owners.values()) count += spaces.length
  if (pinned) count--
  const pages = Math.ceil(count / pageSize)
  const index = Math.max(0, Math.min(state.page, pages - 1))
  const start = index * pageSize
  const positions = new Map<Item, number>()
  const entries = []
  const offered = new Set([state.inline])
  for (const url of state.requests ?? []) {
    const pr = reviewKey(url)
    if (pr) offered.add(pr.repository + '#' + pr.number)
  }
  let canConnect = false
  let offset = 0
  for (const [owner, spaces] of owners) {
    if (offset >= start + pageSize) break
    let showOwner = owners.size > 1 || owner !== state.account.login
    for (const space of spaces) {
      if (offset >= start + pageSize) break
      if (space === state.pinned) continue
      offset++
      if (offset <= start) continue
      if (showOwner) {
        entries.push(<Box key={'owner-' + owner} direction="row" gap="sm" align="center" paddingY="xs">
          <Text size="xs" weight="medium" muted>{owner}</Text>
          <Box grow><Separator /></Box>
        </Box>)
        showOwner = false
      }
      positions.set(space, entries.length)
      if (space.ref && isReviewRow(space, reviews)) {
        const duplicate = reviews.get(space.ref) === null
        const enabled = !duplicate && !state.connected && !offered.has(space.ref) &&
          (space.state === 'Available' || space.state === 'Shutdown')
        canConnect ||= enabled
        entries.push(cachedReviewRow(space, space.ref, duplicate, enabled, state))
      } else {
        entries.push(disabled ? spaceRow(space, undefined, false, false, true) : space.closed)
      }
    }
  }
  const pager = pages > 1 && <Row gap="xs" justify="between">
    <Button size="xs" variant="ghost" disabled={disabled || !index}
      onPress={() => { clearAction(); set(page, index - 1) }}>前へ</Button>
    <Text size="xs" muted>{start + 1}–{start + positions.size} / {count}</Text>
    <Button size="xs" variant="ghost" disabled={disabled || index + 1 === pages}
      onPress={() => { clearAction(); set(page, index + 1) }}>次へ</Button>
  </Row>
  const tabs = <Tabs label="状態" value={mode} onChange={v => { clearAction(); set(page, 0); set(filter, v as Filter) }}>
    {(Object.keys(totals) as Filter[]).map(key =>
      <Tab key={key} label={key === '全件' ? 'すべて' : key} value={key} disabled={disabled} />)}
  </Tabs>
  // Only the idle list can be reused in full. Keep session controls live.
  type Content = ReturnType<typeof reviewInbox>
  return { positions, entries, tabs, pager, pinned, state, canConnect, idle: null as { inbox: Content, content: Content } | null }
}

// A ListItem gives the whole row one hit target. Long unbroken GitHub names
// need Text's word wrapping even in the 220 px sidebar.
function actionLabel(name: string, joiner: string, label: string) {
  if (name.length <= 12) return name + joiner + label
  return [<Text key="name" weight="medium">{name}</Text>, <Text key="action" size="xs" muted>{label}</Text>]
}

const creation = 'repository'
function prepareRepository(items: Item[], info: Diagnostic, term: string) {
  if (!term) return null
  const repository = repositoryKey(term)
  if (!repository) return null
  const existing = hasRepository(items, repository)
  const key = info.account.id + '/' + repository
  const waiting = !existing && read(createUntil)[key] > Date.now()
  const progress = feedback(creation)
  if (waiting) return progress ?? <Text size="xs">作成結果を確認中です。再送せずに一覧を更新してください。</Text>
  const ask = () => {
    confirm(creation, '新規作成する',
      '@' + info.account.login + ' で、' + repository + ' の既定ブランチと既定の構成を使って環境を作成します。コードが実行され、料金が発生する場合があります。信頼できるリポジトリでのみ続行してください。',
      async () => {
        set(consent, null)
        const now = Date.now()
        const previous = Object.fromEntries(Object.entries(read(createUntil)).filter(([, until]) => until > now))
        set(createUntil, { ...previous, [key]: now + 5 * 60_000 })
        const result = await plugin.request('github.provision',
          { account: info.account, repository, confirmed: true }, { timeoutMs: 100000 })
          .catch(() => ({ status: 'unknown' as const }))
        if (result.status === 'error') {
          set(createUntil, previous)
          set(notice, { alias: creation, text: result.message, error: true })
          return
        }
        set(filter, '全件')
        set(page, 0)
        const unknown = result.status === 'unknown'
        set(notice, { alias: creation, error: unknown, text: unknown
          ? '作成結果を確認できません。再送せずに GitHub の Codespaces 一覧を確認してください。'
          : '作成を要求しました。表示されない場合は、再送せずに一覧を更新してください。' })
        await updateList(generation, 0)
      })
  }
  return <Stack gap="xs">
    {existing ? read(filter) !== '全件' &&
      <Button size="xs" disabled={read(busy)} onPress={() => { clearAction(); set(page, 0); set(filter, '全件') }}>既存の環境をすべて表示</Button>
      : confirmation(creation) ?? <List label="新規作成">
        <ListItem icon="add" disabled={read(busy) || read(stale) || !!read(switching) || !!read(consent)} onPress={ask}>
          {actionLabel(repository, ' の', '環境を準備')}
        </ListItem>
      </List>}
    {progress}
  </Stack>
}

const inbox = atom<{owner:number, urls:string[], total:number}|null>(null)
const reviewRisk = '信頼できる PR にのみ接続してください。コードが実行され、料金が発生する場合があります。'

function reviewNotice(create: boolean) {
  return <Text size="xs" muted>
    {reviewRisk + '未導入の Codex と Claude Code を追加します。'}
    {create && '新規作成時は、アイドル状態になると30分後に停止するよう要求します。'}
  </Text>
}

// Read reactive dependencies before the cache lookup, including feedback changes.
function createInbox(reviews: Reviews) {
  let previous: unknown[] = []
  let view: ReturnType<typeof reviewInbox>
  return (info: Diagnostic, state: LayoutState) => {
    const inputs = [info.account.id, info.account.login, state.connected, state.blocked,
      read(inbox), read(reviewInput), read(pending), read(notice)]
    if (inputs.some((input, i) => input !== previous[i])) {
      view = reviewInbox(info, reviews, state.blocked)
      previous = inputs
    }
    return view
  }
}

function reviewInbox(info: Diagnostic, reviews: Reviews, disabled: boolean) {
  const account = info.account
  const data = read(inbox)
  const url = read(reviewInput)
  const pr = url ? reviewKey(url) : null
  const results = !url && data?.owner === account.id ? data : null
  const searching = read(pending)?.alias === 'inbox'
  const load = () => action('inbox', 'レビュー依頼を検索中', async () => {
    set(inbox, null)
    const result = await plugin.request('github.requests', account, { timeoutMs: 50000 })
    if ('error' in result) set(notice, { alias: 'inbox', text: result.error, error: true })
    else set(inbox, { owner: account.id, ...result.value })
  })
  return <Stack gap="sm">
    <Box direction="row" gap="xs" wrap align="center">
      <Box grow width={104}>
        <Input label="PR URL" labelHidden placeholder="PR の URL"
          value={url} disabled={!!read(pending)} onChange={v => { clearAction(); set(reviewInput, v) }} />
      </Box>
      {url ? <IconButton size="sm" icon="close" label="PR 入力をクリア" disabled={!!read(pending)}
        onPress={() => { clearAction(); set(reviewInput, '') }} /> :
        results ? <Toolbar label="レビュー依頼" gap="xs">
          <IconButton size="sm" icon="refresh" label="レビュー依頼を更新" disabled={disabled} onPress={load} />
          <IconButton size="sm" icon="close" label="レビュー依頼を閉じる" disabled={!!read(pending)} onPress={() => set(inbox, null)} />
        </Toolbar> :
        !searching && <Button size="xs" variant="ghost" icon="branch" disabled={disabled}
          onPress={load}>自分へのレビュー依頼を取得</Button>}
    </Box>
    {!!url && !pr && <Text size="xs" muted>GitHub の PR URL または owner/repo#番号を入力してください。</Text>}
    {pr && reviewPanel(info, url, reviews, pr, false)}
    {feedback('inbox')}
    {results && <Stack gap="xs">
      <Text weight="medium" size="xs">{results.total
        ? 'レビュー依頼 ' + results.total + ' 件 · 更新日時順' + (results.total > results.urls.length ? '（上位 ' + results.urls.length + ' 件）' : '')
        : 'レビュー依頼はありません。'}</Text>
      {!!results.urls.length && (active()
        ? <Text size="xs" muted>別の PR に接続するには、先に切断してください。</Text>
        : reviewNotice(true))}
      <List label="レビュー依頼">
        {results.urls.map(link => {
          const key = reviewKey(link)
          return key && reviewPanel(info, link, reviews, key, true)
        })}
      </List>
    </Stack>}
  </Stack>
}

const session = atom<import('./protocol').SessionState>({phase:'idle',text:''})
let sequence = 0, pollAt = 0, failures = 0
function active() { return ['busy','ready','unknown'].includes(read(session).phase) }
async function sessionRequest(input:import('./protocol').SessionInput) {
  if(input.mode!=='read'||read(session).phase==='unknown')failures=0
  const ticket = ++sequence
  pollAt = Infinity
  if(input.mode==='start'){
    const pr=reviewKey(input.url)
    set(session,{phase:'busy',text:'接続を準備中',pr:pr?pr.repository+'#'+pr.number:undefined,
      alias:input.spaceId?hostAlias({id:input.spaceId,account:input.account}):undefined})
  }else if(input.mode==='shutdown'||input.mode==='stop')set(session,{...read(session),phase:'busy',text:'終了中'})
  try {
    const state = await plugin.request('review.session',input,{timeoutMs:45000})
    if(ticket!==sequence)return
    failures=0
    const previous = read(session)
    if(state.phase!=='ready'||state.sessionId!==previous.sessionId)set(toolsState,{id:''})
    if((state.phase==='ready'&&previous.phase!=='ready')||(state.phase==='idle'&&active())){
      set(reviewInput,'')
      set(browseReviews, false)
      set(inbox,null)
    }
    if(previous.phase!==state.phase || previous.text!==state.text || previous.alias!==state.alias ||
       previous.selecting!==state.selecting || previous.warning!==state.warning || previous.sessionId!==state.sessionId || previous.auth!==state.auth || previous.agents!==state.agents || previous.pr!==state.pr || previous.sha!==state.sha)set(session,state)
    if((['busy','unknown'].includes(previous.phase) && state.phase!=='busy') ||
       (previous.phase==='ready' && !active()))void refresh()
  } catch {
    if(ticket===sequence && (input.mode!=='read'||active())){
      const {alias,pr,sessionId}=read(session)
      failures++
      set(session,{alias,pr,sessionId,...(failures>=3?
        {phase:'unknown',text:'接続状態を取得できないため、自動再試行を終了しました。Codespace は稼働中の可能性があります。'}:
        {phase:'busy',text:'状態を再確認中（'+failures+'/2）'})})
    }
  } finally {
    if(ticket===sequence)pollAt=Date.now()+(read(session).phase==='ready'&&!read(session).selecting?30000:1500)
  }
}
type Legacy = import('./protocol').Legacy
const toolsState=atom<{id:string,busy?:boolean,items?:Legacy[],message?:string,registrations?:import("./protocol").Registration[],remove?:string,confirm?:Legacy}>({id:''})
async function desktop(input:import('./protocol').DesktopInput){
  const id=input.sessionId
  if(read(session).sessionId!==id||(read(toolsState).id===id&&read(toolsState).busy))return
  set(toolsState,{id,busy:true})
  const result=await plugin.request('review.desktop',input,{timeoutMs:45000})
    .catch(()=>({message:'応答を確認できません。もう一度一覧を確認してください。'}))
  if(read(toolsState).id===id)set(toolsState,{id,...result})
  if(input.action==="open"&&read(session).phase==="ready"&&read(session).sessionId===id)await sessionRequest({mode:"read"})
}

function cleanup(id: string) {
  const state = read(toolsState)
  const view = state.id === id ? state : undefined
  const pick = view?.confirm
  const load = () => desktop({ action: 'list', sessionId: id })
  if (!view?.items) return <Button size="xs" variant="ghost" icon="settings" disabled={!!view?.busy}
    onPress={load}>旧接続先を整理</Button>
  return <Stack gap="sm">
    <Row gap="xs" justify="between" wrap>
      <Text size="xs" weight="semibold">旧接続先</Text>
      <Toolbar label="旧接続先の操作" gap="xs">
        <IconButton size="xs" icon="refresh" label="候補を再取得" onPress={load} />
        <IconButton size="xs" icon="close" label="閉じる" onPress={() => set(toolsState, { id: '' })} />
      </Toolbar>
    </Row>
    {!pick && !view.remove && view.message && <Text size="xs" muted>{view.message}</Text>}
    {!pick && view.registrations?.map(reg => (!view.remove || view.remove === reg.token) && <Box key={reg.token} gap="xs">
      <Text size="xs" weight="semibold">{reg.name}</Text>
      <Text size="xs" muted>{'127.0.0.1:' + reg.port}</Text>
      {view.remove === reg.token ? <Stack gap="sm">
        <Callout tone="warning" title="登録を解除">
          <Text size="xs">旧名から所有者を判別できません。接続先とポートを確認してください。この端末の関連行は削除され、再利用するには再登録が必要です。Codespace とファイルは残ります。</Text>
        </Callout>
        <Row gap="xs" wrap>
          <Button size="xs" variant="ghost" onPress={() => set(toolsState, { ...state, remove: undefined })}>キャンセル</Button>
          <Button size="xs" tone="danger" onPress={() => desktop({ action: 'unregister', sessionId: id, token: reg.token })}>この登録を解除する</Button>
        </Row>
      </Stack> : <Button size="xs" onPress={() => set(toolsState, { ...state, confirm: undefined, remove: reg.token })}>登録解除を確認</Button>}
    </Box>)}
    {!view.remove && view.items.map(item => {
      const chosen = pick && pick.hostId === item.hostId && pick.projectId === item.projectId
      if (pick && !chosen) return null
      return <Box key={item.hostId + item.projectId} gap="xs">
        <Text size="xs">{item.label + ' · ' + item.branch}</Text>
        {chosen ? <Stack gap="xs">
          <Text size="xs">このホストに接続する全員の表示が変わります。ファイルと履歴は残ります。</Text>
          <Row gap="xs" wrap>
            <Button size="xs" variant="ghost" onPress={() => set(toolsState, { ...state, confirm: undefined })}>キャンセル</Button>
            <Button size="xs" onPress={() => desktop({ action: 'toggle', sessionId: id, item })}>{item.hidden ? '再表示する' : '非表示にする'}</Button>
          </Row>
        </Stack> : <Button size="xs" onPress={() => set(toolsState, { ...state, remove: undefined, confirm: item })}>{item.hidden ? '再表示を確認' : '非表示を確認'}</Button>}
      </Box>
    })}
  </Stack>
}

function connectionStatus(item?: Item) {
  const { phase, text, agents, auth, warning, pr, sha, alias, sessionId, selecting } = read(session)
  const disconnect = () => sessionRequest({ mode: 'stop' })
  if (phase === 'unknown') return <Stack gap="sm">
    <Callout tone="warning" title={pr}>{text}</Callout>
    <Row gap="xs" wrap>
      <Button size="xs" icon="refresh" onPress={() => sessionRequest({ mode: 'read' })}>状態を再取得</Button>
      <Button size="xs" variant="ghost" onPress={disconnect}>接続を中止</Button>
    </Row>
  </Stack>
  if (phase === 'error') return <Callout tone="warning">{text}</Callout>
  if (!active()) return null
  const title = pr ?? item?.display ?? 'PR レビュー'
  if (phase === 'busy') {
    const ending = ['終了中', '接続を終了中', '切断して停止中', '停止を確認中'].includes(text)
    return <Box padding="md" gap="sm" radius="lg" background="muted">
      <Text weight="semibold">{title}</Text>
      <Row gap="xs" justify="between" wrap>
        <Spinner label={text} />
        {!ending && <Button size="xs" variant="ghost" onPress={disconnect}>中止</Button>}
      </Row>
    </Box>
  }
  const tools = read(toolsState)
  const view = tools.id === sessionId ? tools : undefined
  const authenticated = auth === 'Codex 認証済み / Claude Code 認証済み'
  const installed = agents === 'Codex 導入済み / Claude Code 導入済み'
  const complete = installed && authenticated
  return <Box key="connected" padding="md" gap="sm" radius="lg" background="muted">
    <Stack gap="xs">
      <Row align="center" justify="between" gap="xs" wrap>
        <Badge tone="success">{'接続中' + (sha ? ' · ' + sha : '')}</Badge>
        {sessionId && read(snapshot) && <IconButton icon="branch" size="xs"
          label={read(browseReviews) ? 'PR 検索を閉じる' : '別の PR を検索'}
          variant={read(browseReviews) ? 'solid' : 'ghost'} onPress={() => set(browseReviews, !read(browseReviews))} />}
      </Row>
      <Text weight="semibold">{title}</Text>
      {item && warnings(item)}
    </Stack>
    {warning && <Callout tone="warning">{warning}</Callout>}
    {sessionId && <Stack align="stretch" gap="xs">
      <Button size="sm" variant="solid" tone="accent" icon="folder" disabled={!!view?.busy || !!selecting}
        onPress={() => desktop({ action: 'open', sessionId })}>ワークスペースを開く</Button>
      {selecting && <Spinner label="ワークスペースを選択中" />}
      {view?.busy && <Spinner label="接続先を確認中" />}
      {!view?.items && view?.message && view.message !== warning && <Text size="xs">{view.message}</Text>}
    </Stack>}
    {!complete && <Stack gap="xs">
      {agents && (!installed || !auth) && <Text size="xs">{agents}</Text>}
      {auth && <Text size="xs" tone={authenticated ? 'neutral' : 'warning'}>{auth}</Text>}
      {auth?.includes('未認証') && <Text size="xs">ターミナルでログインしてください。</Text>}
      {auth?.includes('Codex 未認証') && <Text size="xs">codex login --device-auth</Text>}
      {auth?.includes('Claude Code 未認証') && <Text size="xs">claude auth login</Text>}
    </Stack>}
    <Collapsible title="接続の詳細" defaultOpen={!!auth?.includes('未認証')}
      onChange={open => { if (!open && view?.items) set(toolsState, { id: '' }) }}
      description={complete ? 'Codex・Claude Code は導入済みで、認証も完了しています' : undefined}>
      <Stack gap="sm">
        {!view?.items && <Stack gap="xs">
          <Text size="xs">接続先: {text}</Text>
          {item && <Text size="xs" muted>{item.name} · {item.branch}</Text>}
          {installed && auth && <Text size="xs">{agents}</Text>}
          {complete && <Text size="xs">{auth}</Text>}
        </Stack>}
        {sessionId && cleanup(sessionId)}
      </Stack>
    </Collapsible>
    <Separator />
    <Row gap="xs" wrap>
      <Button size="xs" variant="ghost" onPress={disconnect}>切断</Button>
      {alias && sessionId && <Button size="xs" icon="stop" variant="outline"
        onPress={() => sessionRequest({ mode: 'shutdown', alias, sessionId })}>切断して停止</Button>}
    </Row>
    <Text size="xs" muted>切断後も料金が発生する場合があります。{alias && sessionId && '停止すると、他の接続や処理も終了します。'}</Text>
  </Box>
}

function startReview(account: Diagnostic['account'], url: string, target?: Item) {
  if (active() || read(busy) || read(stale) || read(switching) || read(consent)) return
  clearAction()
  return sessionRequest({ mode: 'start', account, url, spaceId: target?.id ?? null,
    resume: target?.state === 'Shutdown', confirmed: true })
}

function reviewPanel(info: Diagnostic, url: string, reviews: Reviews, pr: NonNullable<ReturnType<typeof reviewKey>>, compact: boolean) {
  const name = pr.repository + '#' + pr.number
  const target = reviews.get(name)
  if (target === null) {
    const warning = <Text size="xs" tone="warning">{name} に複数の候補があります。GitHub で確認してください。</Text>
    return compact ? <ListItem key={url}>{warning}</ListItem> : warning
  }
  const label = !target ? '作成して接続' : target.state === 'Shutdown' ? '再開して接続' :
    target.state === 'Available' ? '接続' : '起動を待って接続'
  const disabled = active() || read(busy) || read(stale) || !!read(switching) || !!read(consent)
  const connect = () => startReview(info.account, url, target)
  if (compact) return <ListItem key={url} disabled={disabled} onPress={connect} icon="branch">
    {actionLabel(name, ' · ', label)}
  </ListItem>
  if (active() && read(session).pr === name) return null
  return <Box gap="sm" padding="sm" radius="md" background="muted">
    <Text weight="semibold">{name}</Text>
    {target && <Text size="xs" muted>{target.name}</Text>}
    {active() ? <Text size="xs" muted>別の PR に接続するには、先に切断してください。</Text> :
      <Stack gap="sm">
        {reviewNotice(!target)}
        <Button variant="solid" tone="accent" size="sm" disabled={disabled} onPress={connect}>{label}</Button>
      </Stack>}
  </Box>
}

// Each row keeps one variant. A changed duplicate count must invalidate its action.
const renderedReviews = new WeakMap<Item, {
  duplicate: boolean, enabled: boolean, blocked: boolean, account: Diagnostic['account'],
  row: ReturnType<typeof reviewRow>
}>()

function cachedReviewRow(item: Item, ref: string, duplicate: boolean, enabled: boolean, state: LayoutState) {
  const { account, blocked } = state
  const cached = renderedReviews.get(item)
  if (cached && cached.duplicate === duplicate && cached.enabled === enabled && cached.blocked === blocked &&
      cached.account.id === account.id && cached.account.login === account.login) return cached.row
  const row = reviewRow(item, ref, duplicate, enabled, blocked, account)
  renderedReviews.set(item, { duplicate, enabled, blocked, account, row })
  return row
}

function reviewRow(item: Item, ref: string, duplicate: boolean, enabled: boolean,
  blocked: boolean, account: Diagnostic['account']) {
  return <Box key={item.id} gap="xs" paddingY="xs">
    <Box direction="row" align="center" gap="sm" wrap>
      <Box grow width={134} gap="xs">
        <Text weight="semibold">{ref}</Text>
        <Text size="xs" muted truncate>{stateLabel(item.state)} · {item.branch}</Text>
      </Box>
      {enabled && <Button size="xs" icon="plug" disabled={blocked} tooltip={item.name + ' · ' + item.branch}
        onPress={() => startReview(account, ref, item)}>{item.state === 'Shutdown' ? '再開して接続' : '接続'}</Button>}
    </Box>
    {(!item.dedicated || duplicate) && <Text size="xs" muted>{item.name}</Text>}
    {warnings(item)}
    {duplicate && <Text size="xs" tone="warning">同じ PR に複数の候補があります。GitHub で確認してください。</Text>}
  </Box>
}

// Manual refresh alternates between blocked and interactive layouts.
// Live actions and session status are always overlaid on a fresh copy.
function createLayout(items: Item[], reviews: Reviews, totals: ReturnType<typeof counts>) {
  const layouts = new Map<boolean, ReturnType<typeof groupRows>>()
  return (term: string, mode: Filter, inline: string, account: Diagnostic['account'], pinned?: Item, requests?: string[]) => {
    const disabled = !!read(pending)
    const blocked = read(busy) || read(stale) || !!read(switching) || !!read(consent)
    const connected = active()
    const currentPage = read(page)
    const cached = layouts.get(blocked)
    const state = cached?.state
    if (cached && state && state.term === term && state.mode === mode && state.page === currentPage && state.inline === inline &&
        state.disabled === disabled && state.connected === connected && state.pinned === pinned && state.requests === requests &&
        state.account.id === account.id && state.account.login === account.login) return cached
    const layout = groupRows(items, reviews, totals, {
      term, mode, page: currentPage, inline, account, disabled, blocked, connected, pinned, requests
    })
    layouts.set(blocked, layout)
    return layout
  }
}

function list({ items, totals, layout, aliases, reviews, requests }: ViewIndex, info: Diagnostic) {
  const term = read(query)
  const mode = read(filter)
  const url = read(reviewInput)
  const inline = url ? reviewKey(url) : null
  const ref = inline ? inline.repository + '#' + inline.number : ''
  const id = read(selected)
  const selectedRow = id === null ? undefined : aliases.get(hostAlias({ id, account: info.account }))
  const current = aliases.get(read(local)?.session?.alias ?? '')
  const live = read(session)
  const review = active() ? aliases.get(live.alias ?? '') : undefined
  const inboxData = read(inbox)
  const urls = !url && inboxData?.owner === info.account.id ? inboxData.urls : undefined
  const visible = layout(term, mode, ref && reviews.has(ref) ? ref : '', info.account, review, urls)
  const { disabled } = visible.state
  let entries = visible.entries
  const submittedAliases = Object.keys(read(submitted))
  const showReviews = !active() || (live.phase === 'ready' && (!live.sessionId || read(browseReviews)))
  const inboxView = showReviews ? requests(info, visible.state) : null
  const overlay = selectedRow || current || submittedAliases.length
  const idle = !overlay && live.phase === 'idle' && !url && !term
  if (idle && visible.idle?.inbox === inboxView) return visible.idle.content
  if (overlay) {
    const waiting = new Set(submittedAliases.map(alias => aliases.get(alias)))
    entries = entries.slice()
    for (const item of new Set([selectedRow, current, ...waiting])) {
      if (!item) continue
      const i = visible.positions.get(item)
      if (i === undefined || (item !== current && isReviewRow(item, reviews))) continue
      entries[i] = spaceRow(item, item === selectedRow ? info : undefined,
        item === current, waiting.has(item), disabled)
    }
  }
  const content = <Stack gap="sm">
    {connectionStatus(review)}
    {inboxView}
    <Stack gap="xs">
      {visible.tabs}
      <Input label="検索" labelHidden type="search" placeholder="検索・作成: owner/repo"
        value={term} disabled={disabled} onChange={v => {
          clearAction()
          if (reviewKey(v)) {
            set(browseReviews, true)
            set(reviewInput, v)
          } else {
            set(page, 0)
            set(query, v)
          }
        }} />
      {prepareRepository(items, info, term)}
    </Stack>
    {visible.pager}
    {visible.canConnect && (!ref || reviews.get(ref) === null) && !urls?.length && <Text size="xs" muted>{reviewRisk}</Text>}
    {entries.length ? <Stack gap="xs">{entries}</Stack>
      : repositoryKey(term) || visible.pinned ? null
      : <Box paddingY="lg" align="center" gap="sm">
          <Text size="sm" weight="medium">{totals.全件 ? '条件に一致する環境はありません。' : '環境はまだありません。'}</Text>
          {totals.全件 > 0 && (term || mode !== '全件')
            ? <Button size="xs" variant="ghost" disabled={disabled}
                onPress={() => { clearAction(); set(query, ''); set(page, 0); set(filter, '全件') }}>絞り込みを解除</Button>
            : <Text size="xs" muted>検索欄に owner/repo を入力すると、環境を作成できます。</Text>}
        </Box>}
  </Stack>
  if (idle && inboxView) visible.idle = { inbox: inboxView, content }
  return content
}

const recovery = atom(false)
function offline(data: ViewIndex | null | undefined) {
  const status = read(local)
  const aliases = new Set(status?.routes.map(r => r.alias))
  if (status?.session) aliases.add(status.session.alias)
  for (const alias of aliases) if (data?.aliases.has(alias)) aliases.delete(alias)
  const message = read(notice)
  const recovered = message && message.alias !== creation && message.alias !== 'inbox' &&
    !aliases.has(message.alias) && !data?.aliases.has(message.alias)
  if (data && !aliases.size && status !== null && !recovered) return null
  return <Collapsible title="この端末の中継" open={read(recovery)} disabled={!!read(pending)}
    onChange={async open => {
      clearAction()
      set(recovery, open)
      if (open) await action('', '確認中', () => inspect(generation))
    }}>
    <Stack gap="sm">
      {recovered && <Text size="sm">{message.text}</Text>}
      {!aliases.size && <Text size="sm">{read(pending) ? '確認中…' : status?.unavailable ? '中継の状態を確認できません。' : '一覧にない中継設定はありません。'}</Text>}
      {Array.from(aliases, alias => <Stack key={alias} gap="xs">
        <Text size="sm">{alias}</Text>
        {confirmation(alias) ?? <Row gap="xs" wrap>{relayControls(alias, false)}{relayControls(alias, true)}</Row>}
        {feedback(alias)}
      </Stack>)}
    </Stack>
  </Collapsible>
}

function setting(label: string, value: string, options: { label: string, value: string }[],
  onChange: (value: string) => void, disabled = false, accessibleLabel = label) {
  return <Box direction="row" align="center" gap="xs" wrap>
    <Box width={96}><Text size="xs" muted>{label}</Text></Box>
    <Box grow minWidth={132}>
      <Select label={accessibleLabel} labelHidden value={value} options={options} onChange={onChange} disabled={disabled} />
    </Box>
  </Box>
}

function accountSettings(info: Diagnostic | null) {
  const other = read(switching)
  return <Box gap="sm" padding="md" background="muted" radius="lg">
    {setting('自動チェック', read(interval),
      [{ value: '0', label: 'オフ' }, { value: '30', label: '30秒ごと' },
        { value: '60', label: '1分ごと' }, { value: '300', label: '5分ごと' }],
      value => { set(interval, value); lastCheck = Date.now(); nextCheck = 0 })}
    <Text size="xs" muted>{read(interval) === '0' ? '更新ボタンから手動で更新できます。'
      : '一覧を表示している間だけ更新します。起動中・停止中は、最長2分間、5秒ごとに状態を確認します。'}</Text>
    {info && !info.others?.length && <Text size="xs">GitHub CLI · @{info.account.login}</Text>}
    {!!info?.others?.length && setting('GitHub CLI', other || info.account.login,
      [info.account, ...info.others].map(o => ({ label: '@' + o.login, value: o.login })),
      login => { clearAction(); set(switching, login === info.account.login ? '' : login) },
      read(busy)||active(), 'GitHub CLI のアカウント')}
    {other && <Stack gap="xs">
      <Text size="xs">端末で切り替えてから一覧を更新してください。他の gh 操作にも反映されます。</Text>
      {command({ action: 'switch', login: other }, '切り替えコマンド')}
    </Stack>}
    <Separator />
    <Text size="xs" muted>消去すると自動読み込みは解除されます。認証と中継の設定は維持されます。</Text>
    <Button size="xs" variant="outline" disabled={read(busy)||active()} onPress={forget}>表示履歴を消去</Button>
  </Box>
}

export default function CodespacesPanel() {
  const data = read(snapshot)
  const info = read(diagnostic)
  const connected = !!read(accountId)
  return <Stack gap="md">
    {connected ? <Box direction="row" align="center" gap="xs">
      <Box grow width={0} gap="none">
        <Row gap="xs">
          <Box shrink={false}><Heading level={2}>Codespaces</Heading></Box>
          {info && <Text size="xs" muted truncate>@{info.account.login}</Text>}
        </Row>
        {data && !read(stale) ? <Row gap="xs" wrap>
          <Text size="xs" muted>最終更新 {data.updated} · {data.view.totals.全件} 件</Text>
          <Text size="xs" muted>稼働中 {data.view.totals.稼働中}</Text>
          {data.view.totals.要確認 > 0 && <Text size="xs" tone="warning">要確認 {data.view.totals.要確認}</Text>}
        </Row> : <Text size="xs" muted>{read(stale) ? '更新できませんでした' : read(loading) ? '更新中…' : 'github.com'}</Text>}
      </Box>
      {read(loading) && <Spinner label={data ? '前回の一覧を更新中' : '更新中'} labelHidden />}
      <Toolbar label="一覧の操作" gap="xs">
        <IconButton size="xs" label="更新" icon="refresh" disabled={read(busy)} onPress={() => refresh()} />
        <IconButton size="xs" label="アカウント設定" icon="settings" variant={read(accountOpen) ? 'solid' : 'ghost'}
          disabled={!!read(pending)} onPress={() => set(accountOpen, !read(accountOpen))} />
      </Toolbar>
    </Box> : <Stack gap="sm">
      <Heading level={1}>GitHub Codespaces</Heading>
      <Text size="sm" muted>GitHub CLI で一覧を取得し、次回以降も表示します。環境の起動や接続は行いません。</Text>
      <Button variant="solid" icon="cloud" tone="accent" disabled={read(busy)} onPress={() => refresh()}>GitHub から取得</Button>
    </Stack>}
    {(!data || !info) && connectionStatus()}
    {connected && read(accountOpen) && accountSettings(info)}
    {read(failure) && <Callout tone="warning">{read(failure)}</Callout>}
    {read(local) === null && <Callout tone="warning">端末の SSH 設定を確認できません。</Callout>}
    {info?.scope === 'missing' && <Stack gap="xs">
      <Text size="sm">端末で Codespaces の権限を追加してから、一覧を更新してください。</Text>
      {command({ action: 'refresh' }, '認証コマンド')}
    </Stack>}
    {data && info ? list(data.view, info) : read(loading) && <Box minHeight={220} gap="sm">
      <Skeleton lines={2} label="一覧を読み込み中" />
      <Skeleton shape="block" /><Skeleton shape="block" /><Skeleton shape="block" />
    </Box>}
    {(!read(loading) || data || read(recovery)) && offline(data?.view)}
  </Stack>
}
