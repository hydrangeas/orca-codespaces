import {
  atom, derived, env, Badge, Box, Button, Callout, Collapsible, Heading, IconButton, Input,
  List, ListItem, on, plugin, type PanelContext, read, Row, Select, Separator, set, Skeleton, Spinner,
  Stack, Tab, Tabs, Text, Toolbar
} from 'orca'
import { commandText, type CopyRequest } from './commands'
import { hostAlias, type Target, type Request } from './connection'
import type { DeleteTarget, Offer } from './delete'
import type { Diagnostic } from './github'
import type { FastRequest, Overview } from './fast'
import { counts, reviewKey, groups, hasRepository, repositoryKey, localTime, sameRows, sameSpace, rows, type Filter, type Snapshot } from './list'
import { en, ja, languageOf, type Language } from './ui'
import { msg } from './messages'
import type { SessionState, ToolStatus } from './protocol'

let language: Language = 'en'
let t = en

function stateLabel(state: string) {
  return Object.hasOwn(t.states, state) ? t.states[state as keyof typeof t.states] : t.states.Unknown
}

function branchLabel(branch: string) {
  // Older snapshots stored the Japanese placeholder for a missing Git ref.
  return !branch || branch === ja.noBranch ? t.noBranch : branch
}

const toolNames = { codex: 'Codex', claude: 'Claude Code' }
const toolKeys = ['codex', 'claude'] as const

function sameTools(a?: ToolStatus, b?: ToolStatus) {
  return a?.codex === b?.codex && a?.claude === b?.claude
}

// Never persist credentials, relay control IDs, consent or pending operations.
const remember = { persist: 'plugin' } as const
const accountId = atom<number | null>('accountId', null, remember)
const query = atom('search', '', remember)
const reviewInput = atom('')
const browseReviews = atom(false)
// The PR linked to the focused workspace is a default, never a reason to connect.
let focused = ''
let linked = ''
let filled = ''
let dismissed = ''

function pullName(url: string) {
  const pr = reviewKey(url)
  return pr ? pr.repository + '#' + pr.number : ''
}

function offerLinked() {
  const current = read(reviewInput)
  if (active() || (current && current !== filled)) return
  filled = linked && pullName(linked) !== dismissed ? linked : ''
  set(reviewInput, filled)
}

async function follow(workspaceId = '') {
  if (workspaceId === focused) return
  focused = workspaceId
  const url = workspaceId ? await plugin.request('workspace.pull', workspaceId, { timeoutMs: 35000 }).catch(() => null) : null
  if (focused !== workspaceId) return
  linked = url ?? ''
  dismissed = ''
  offerLinked()
}
const filter = atom<Filter>('filter', 'all', remember)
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
type Deletion = {
  offer?: Offer, target: DeleteTarget, mode: 'preview' | 'delete' | 'check',
  error?: string, warning?: string, unconfirmed?: boolean
}
const deletion = atom<Deletion | null>(null)
let refreshAfterDeletion = false
const busy = derived(() => !!read(pending) || read(loading) || !!read(deletion))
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

function clearAction(dismissOffer = false) {
  const closing = read(deletion)
  if (closing?.offer && !dismissOffer) return
  set(deletion, null)
  set(consent, null)
  set(notice, null)
  set(copied, '')
  copyGeneration++
  // A changed target, failed DELETE or unfinished status check can leave
  // the row stale. A successful retry already supplied a fresh list.
  if (refreshAfterDeletion || (closing && closing.mode !== 'preview' && (closing.error || closing.warning))) {
    refreshAfterDeletion = false
    void refresh()
  }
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
  set(filter, 'all')
  set(page, 0)
  select(null)
}

function forget() {
  void plugin.request('workspace.dismiss', null).catch(() => {})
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
    return failed(checked.error[language])
  }
  const info = checked.value
  const prior = read(accountId)
  const changed = prior && prior !== info.account.id
  if (changed) resetSelection()
  const requested = read(switching)
  set(diagnostic, info)
  if (requested && requested !== info.account.login) {
    return failed(t.switchBack(requested))
  }
  set(switching, '')
  if (changed && !requested) {
    set(accountId, null)
    set(failure, t.newAccount(info.account.login))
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
  if (result === null) return failed(ctx ? t.autoFailed : t.listFailed)
  if (!result) {
    if (read(snapshot) && !read(stale)) rememberView(lastCheck)
    return
  }
  if ('error' in result) {
    if (result.retry !== 'list') clearList()
    return failed(result.error[language])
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
      offersDue = true
      void checkOffers()
    }
  }
}

let offersDue = false
let checkingOffers = false
let panelContext: PanelContext | undefined

async function checkOffers() {
  const ctx = panelContext
  const info = read(diagnostic)
  const available = () => ctx && !ctx.signal.aborted && read(ctx.visible) && !read(busy) &&
    !read(consent) && !read(switching) && !read(stale) && !!read(snapshot) &&
    info?.account.id === read(accountId) && read(session).phase !== 'busy'
  if (!offersDue || checkingOffers || !info || !ctx || !available()) return
  checkingOffers = true
  offersDue = false
  const version = generation
  try {
    const result = await plugin.request('workspace.offer', info.account, { signal: ctx.signal, timeoutMs: 115000 })
    if (result && version === generation && available() && !offersDue)
      set(deletion, { ...result, mode: 'delete' })
    else if (result) offersDue = true
  } catch {
    // Retry on the next refresh. Workspace discovery must not block the list.
  } finally {
    checkingOffers = false
  }
}

async function closeDeletion(choice: Deletion) {
  if (read(pending) || read(deletion) !== choice) return
  if (choice.offer && choice.mode !== 'check' && !choice.unconfirmed) {
    set(pending, { alias: 'dismiss', label: t.keep })
    try {
      await plugin.request('workspace.dismiss', choice.offer.id)
    } catch {
      set(deletion, { ...choice, error: undefined, warning: t.keepFailed })
      return
    } finally {
      set(pending, null)
    }
  }
  if (choice.offer) offersDue = true
  clearAction(true)
  void checkOffers()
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
  const updated = localTime(data.now, false, t.notFetched)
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
  panelContext = ctx
  offersDue = false
  const removals = plugin.on('workspace.removals', () => {
    offersDue = true
    void checkOffers()
  })
  language = languageOf(env.locale)
  t = language === 'ja' ? ja : en
  // Migrate the old tab names without invalidating the user's saved view.
  const saved: string = read(filter)
  if (saved === '全件') set(filter, 'all')
  if (saved === '稼働中') set(filter, 'running')
  if (saved === '要確認') set(filter, 'attention')
  // Versions through 0.1.12 saved the PR in the Codespace filter.
  if(reviewKey(read(query)))set(query,'')
  set(reviewInput,'')
  focused = linked = filled = dismissed = ''
  refreshAfterDeletion = false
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
  const workspace = on('workspace.changed', ({ context }) => void follow(context?.workspaceId))
  const timer = setInterval(() => {
    if (offersDue) void checkOffers()
    if(active() && read(session).phase!=='unknown' && Date.now()>=pollAt && (read(session).phase==='busy'||read(ctx.visible)))void sessionRequest({mode:'read'})
    if(read(session).phase!=='busy')void checkStatus(ctx)
  },1000)
  return () => { removals.dispose(); closed.dispose(); workspace.dispose(); focused = ''; clearInterval(timer); sequence++; generation++; copyGeneration++ }
}

async function copy(request: CopyRequest) {
  const version = ++copyGeneration
  set(copied, 'pending-' + request.action)
  const ok = await plugin.request('command.copy', request).catch(() => false)
  if (version === copyGeneration) set(copied, ok ? request.action : 'failed-' + request.action)
}

function command(request: CopyRequest) {
  const commandLabel = request.action === 'codex' || request.action === 'claude'
    ? { label: toolNames[request.action], copy: toolNames[request.action] + ': ' + t.commands.refresh.copy }
    : t.commands[request.action]
  const state = read(copied)
  const done = state === request.action
  return <Stack gap="none">
    <Row justify="between" align="center" gap="xs">
      <Text size="xs" muted>{commandLabel.label}</Text>
      <IconButton icon={done ? 'check' : 'copy'} label={done ? t.copied : commandLabel.copy}
        disabled={state.startsWith('pending-')} size="xs" onPress={() => copy(request)} />
    </Row>
    {state === 'failed-' + request.action
      ? <Input label={t.manualCopy} value={commandText(request)} />
      : <Text size="xs">{commandText(request)}</Text>}
  </Stack>
}

async function action(alias: string, label: string, run: () => Promise<void>) {
  if (read(busy)) return
  generation++
  set(pending, { alias, label })
  set(notice, null)
  try { await run() }
  catch { set(consent, null); set(notice, { alias, text: t.actionUnknown, error: true }) }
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
      <Button size="xs" variant="ghost" disabled={!!read(pending)} onPress={clearAction}>{t.cancel}</Button>
      <Button size="xs" variant="solid" tone="accent" disabled={read(busy)}
        onPress={() => action(alias, choice.label, choice.run)}>{choice.label}</Button>
    </Row>
  </Stack>
}

function trash(space: SpaceRow, account: Diagnostic['account'], blocked: boolean, choice?: Deletion) {
  const { id, name, owner, repo, branch, state } = space
  const target: DeleteTarget = { id, name, owner, repo, branch, state, account }
  if (space.unpushed !== undefined) target.unpushed = space.unpushed
  if (space.uncommitted !== undefined) target.uncommitted = space.uncommitted
  // Keep this button mounted and focusable while its confirmation opens.
  return <IconButton icon="delete" size="xs" variant="ghost" label={t.deleteLabel(name)}
    disabled={blocked && !choice} onPress={() => {
      if (choice) {
        if (!read(pending) && read(deletion) === choice) clearAction()
      } else if (!blocked && !read(busy)) return removeSpace({ target, mode: 'preview' })
    }} />
}

async function removeSpace(choice: Deletion) {
  if (read(pending) || read(loading) || (read(deletion) && read(deletion) !== choice)) return
  const info = read(diagnostic)
  const { target, mode, offer } = choice
  if (!info || info.account.id !== target.account.id || read(stale) || read(switching)) return
  const version = ++generation
  if (!read(deletion)) clearAction()
  set(pending, { alias: 'delete', label: t.deleting })
  set(deletion, { offer, target, mode })
  const finish = (data: Snapshot) => {
    set(pending, null)
    applyList(data, info)
    lastCheck = Date.now()
    nextCheck = 0
    if (offer) {
      set(deletion, null)
      offersDue = true
    }
    clearAction()
  }
  let retry = mode
  const fail = (message?: string) => {
    const unconfirmed = retry === 'delete' && message === undefined
    const error = message ?? (unconfirmed ? t.deleteRefreshOnClose
      : t.deleteRetry(retry === 'check' ? t.retryStatus : t.tryAgain))
    set(deletion, { offer, target, mode: retry, error, unconfirmed })
  }
  try {
    // A remounted panel must fetch a new list if a delete was in flight.
    if (mode === 'delete') set(preview, null)
    if (mode !== 'check') {
      const result = await plugin.request('github.delete', mode === 'preview'
        ? { mode, target } : { mode, target, confirmed: true, ...(offer && { offer }) }, { timeoutMs: 115000 })
      if (version !== generation) return
      if (result.status === 'error') return fail(result.message[language])
      if (result.status === 'unknown') return fail()
      if (result.status === 'preview') {
        set(deletion, { offer, target: result.target, mode: 'delete', warning: result.message?.[language] })
        return
      }
      if (result.status === 'absent') return finish(result.snapshot)
    }
    // Accepted deletes can remain visible for a while. Even with auto-check
    // off, retry only the complete listing, never the successful DELETE.
    retry = 'check'
    const until = Date.now() + transitionWindow
    set(deletion, { offer, target, mode: retry })
    while (version === generation) {
      const result = await plugin.request('github.list', target.account, { timeoutMs: 55000 })
      if (version !== generation) return
      if ('error' in result) return fail(result.error[language])
      if (!result.value.spaces.some(s => s.id === target.id)) return finish(result.value)
      if (Date.now() >= until) return fail(t.deleteWaiting)
      await new Promise(resolve => setTimeout(resolve, 2500))
    }
  } catch {
    if (version === generation) fail()
  } finally {
    if (version === generation) set(pending, null)
  }
}

function gitLosses({ uncommitted, unpushed }: DeleteTarget) {
  if (uncommitted && unpushed) return [t.deleteBoth]
  if (uncommitted === undefined && unpushed === undefined) return [t.deleteUnknown]
  const losses = []
  if (uncommitted !== false) losses.push(uncommitted ? t.deleteUncommitted : t.deleteUnknownChanges)
  if (unpushed !== false) losses.push(unpushed ? t.deleteUnpushed : t.deleteUnknownCommits)
  return losses
}

function deleteConfirmation(choice: Deletion) {
  const { target, mode, error, warning, unconfirmed } = choice
  const waiting = !!read(pending)
  const dismissing = read(pending)?.alias === 'dismiss'
  if (mode === 'preview' && waiting) return <Spinner label={t.checking + '…'} />
  const requested = mode === 'check'
  const label = waiting && !dismissing ? t.deleting : requested ? t.retryStatus : error ? t.tryAgain : t.deleteAction
  return <Box key={'delete-' + target.id} gap="sm" padding="sm" radius="md" border background="card">
    <Text weight="semibold">{requested ? t.deleteRequested : unconfirmed ? t.deleteUnconfirmed : choice.offer ? t.workspaceDeleted : t.deleteTitle}</Text>
    <Stack gap="xs">
      {choice.offer && <Text size="xs">{choice.offer.ref}</Text>}
      <Text size="xs">{target.name}</Text>
      {!requested && <Stack gap="xs">
        {gitLosses(target).map(loss => <Text key={loss} size="xs" tone="danger">{loss}</Text>)}
        <Text size="xs" tone="danger">{t.deleteLocal}</Text>
        <Text size="xs">{target.state === 'Available' ? t.deleteRunning : t.deletePermanent}</Text>
      </Stack>}
      {(error || warning) && <Text size="xs" tone="warning">{error || warning}</Text>}
    </Stack>
    <Row gap="xs" wrap>
      <Button size="xs" variant="ghost" disabled={waiting} onPress={() => closeDeletion(choice)}>{requested || unconfirmed ? t.close : choice.offer ? t.keep : t.cancel}</Button>
      <Button size="xs" variant="solid" tone={mode === 'delete' ? 'danger' : 'neutral'}
        disabled={waiting} onPress={() => read(deletion) === choice && removeSpace(choice)}>{label}</Button>
    </Row>
  </Box>
}

function normal(target: Target, resume: boolean) {
  const alias = hostAlias(target)
  confirm(alias, resume ? t.confirmResume : t.configure,
    resume ? t.resumeCost
      : t.sshConsent,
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
    set(notice, { alias, text: result.message[language], error: true })
  } else if (result.status === 'submitted') {
    nextCheck = 0
    lastCheck = Date.now()
    set(submitted, { ...read(submitted), [alias]: lastCheck + transitionWindow })
  } else if (result.status === 'prepared') {
    set(notice, { alias, text: t.configured })
  } else if (result.status === 'idle') {
    if ('generation' in request && request.generation) offersDue = true
    set(notice, { alias, text: result.restored ? t.restored : t.relayStopped })
  } else if (result.session.alias !== alias) {
    set(notice, { alias, text: t.stopOther })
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
  const label = expanded ? t.restore : t.stop
  const finish = () => {
    if (session?.active) {
      confirm(alias, label, t.relayWarning, () => manage(alias, request))
    } else {
      return action(alias, expanded ? t.restoring : t.stoppingRelay, () =>
        manage(alias, session ? { ...request, onlyIdle: true } : request))
    }
  }
  return <Button size="xs" variant="outline" disabled={read(busy)} onPress={finish}>
    {expanded ? session ? t.stopAndRestore : label : t.stopRelay}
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
    <Text size="xs">{t.addInclude}</Text>
    {command({ action: 'include', alias })}
    <Text size="xs">{t.syncSsh}</Text>
    {command({ action: 'alias', alias })}
    <Text size="xs">{t.firstStep}</Text>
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
      <Text size="xs">{t.connectHost(alias)}</Text>
      {relayControls(alias, false)}
    </Stack>
    if (read(submitted)[alias]) return read(interval) === '0' || read(stale)
      ? <Text size="xs">{t.resumeSent}</Text>
      : <Spinner label={t.checkingStart} />
    if (state === 'Shutdown') return <Button size="xs" variant="solid" tone="accent" disabled={blocked}
      onPress={() => normal(target, true)}>{t.resume}</Button>
    if (['ShuttingDown', 'Starting', 'Provisioning', 'Rebuilding'].includes(state) && read(interval) !== '0' && !read(stale))
      return <Spinner label={stateLabel(state) + '…'} />
    if (state !== 'Available') return <Text size="sm">{read(interval) === '0' ? t.refreshLater : t.checkingChanges}</Text>
    if (!info.ssh) return <Text size="sm">{t.openSshRequired}</Text>
    if (status === null) return null
    if (!status) return <Skeleton lines={2} label={t.checkingSsh} />
    if (!configured) return <Button size="xs" variant="solid" tone="accent" disabled={blocked}
      onPress={() => normal(target, false)}>{t.prepareSsh}</Button>
    if (register) return <Stack gap="xs">
      {registration(alias)}
      <Button size="sm" disabled={read(busy)} onPress={() => action(alias, t.checking, async () => {
        await inspect(generation)
        if (!read(local)?.trusted.includes(alias)) set(notice, { alias, text: t.missingKnownHosts, error: true })
      })}>{t.firstConnect}</Button>
    </Stack>
    if (status.unavailable) {
      return <Text size="sm">{fixed ? t.noRelay : t.standardAvailable}</Text>
    }
    if (status.session) {
      const other = read(snapshot)?.view.aliases.get(status.session.alias)
      return <Text size="sm">{t.otherRelay(other?.name ?? status.session.alias)}</Text>
    }
    return <Stack gap="xs">
      <Button size="xs" tone="accent" variant="solid" disabled={blocked}
        onPress={() => action(alias, t.startingRelay, () => manage(alias, { action: 'start', target }))}>{t.prepareRelay}</Button>
      <Text size="xs" muted>{t.relayCost}</Text>
    </Stack>
  }
  const removing = read(deletion)
  const choice = !removing?.offer && removing?.target.id === id ? removing : undefined
  const expanded = read(details)
  const toggle = <Button size="xs" variant="ghost" icon={expanded ? 'collapse' : 'expand'}
    tooltip={expanded ? t.collapse : t.expand} onPress={() => set(details, !expanded)}>{t.details}</Button>
  const primary = confirmation(alias) ?? next()
  const compact = !ready && !read(submitted)[alias] && !read(consent) &&
    (state === 'Shutdown' || (state === 'Available' && status && info.ssh && !configured))
  return <Box gap="sm" padding="sm" radius="md" background="muted">
    {!choice && warnings(space)}
    {!choice && space.display && <Text size="xs" muted>{space.name}</Text>}
    <Text size="xs">{owner}/{repo} · {choice?.target.branch ?? branch}</Text>
    {!compact && primary}
    <Box direction="row" align="center" justify="between" gap="xs">
      <Row align="center" gap="xs" wrap>{compact && primary}{toggle}</Row>
      {!ready && trash(space, info.account, blocked, choice)}
    </Box>
    {choice && deleteConfirmation(choice)}
    {feedback(alias)}
    {expanded && <Stack gap="sm">
      <Separator />
      {space.state === 'Shutdown' && <Text size="xs" muted>{t.deletion(localTime(space.expiresAt, true, t.notFetched))}</Text>}
      {space.unpushed === undefined && <Text size="xs" muted>{t.pushUnknown}</Text>}
      <Text size="xs">{fixed ? t.fastSsh : configured ? t.normalSsh : t.noSsh}</Text>
      {configured && !register && command({ action: 'alias', alias })}
      {configured && !register && !fixed && command({ action: 'include', alias })}
      {configured && command({ action: 'inspect', alias })}
      {!read(consent) && relayControls(alias, true)}
    </Stack>}
  </Box>
}

function warnings(space: SpaceRow) {
  return space.reasons.length > 0 && <Text tone="warning" size="xs">{space.reasons.map(reason => t[reason]).join(' · ')}</Text>
}

function spaceRow(space: SpaceRow, open?: Diagnostic, active = false, waiting = false, disabled = false) {
  const removing = open && read(deletion)
  const state = waiting ? t.resumeRequested : stateLabel(removing?.target.id === space.id ? removing.target.state : space.state)
  const description = [active && t.relaying, state, !open && space.repo, space.pr && '#' + space.pr, !open && branchLabel(space.branch)]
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
  deletion: Deletion | null, disabled: boolean, blocked: boolean, connected: boolean, ready: boolean, pinned?: Item, requests?: string[]
}

// Bound the native view tree, not the search, PR matching or status totals.
const pageSize = 40
function groupRows(items: Item[], reviews: Reviews, totals: ReturnType<typeof counts>, state: LayoutState) {
  const { term, mode, disabled } = state
  const owners = groups(items, term, mode)
  let count = 0
  for (const spaces of owners.values()) count += spaces.length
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
  let shown = 0
  for (const [owner, spaces] of owners) {
    if (offset >= start + pageSize) break
    let showOwner = owners.size > 1 || owner !== state.account.login
    for (const space of spaces) {
      if (offset >= start + pageSize) break
      offset++
      if (offset <= start) continue
      if (showOwner) {
        entries.push(<Box key={'owner-' + owner} direction="row" gap="sm" align="center" paddingY="xs">
          <Text size="xs" weight="medium" muted>{owner}</Text>
          <Box grow><Separator /></Box>
        </Box>)
        showOwner = false
      }
      shown++
      // The card above owns this environment's controls. Keep its row so the list matches the total.
      if (space === state.pinned) {
        entries.push(connectedRow(space, state.ready))
        continue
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
      onPress={() => { clearAction(); set(page, index - 1) }}>{t.previous}</Button>
    <Text size="xs" muted>{start + 1}–{start + shown} / {count}</Text>
    <Button size="xs" variant="ghost" disabled={disabled || index + 1 === pages}
      onPress={() => { clearAction(); set(page, index + 1) }}>{t.next}</Button>
  </Row>
  const tabs = <Tabs label={t.state} value={mode} onChange={v => { clearAction(); set(page, 0); set(filter, v as Filter) }}>
    {(Object.keys(totals) as Filter[]).map(key =>
      <Tab key={key} label={t[key]} value={key} disabled={disabled} />)}
  </Tabs>
  // Only the idle list can be reused in full. Keep session controls live.
  type Content = ReturnType<typeof reviewInbox>
  return { positions, entries, tabs, pager, state, canConnect, idle: null as { inbox: Content, content: Content } | null }
}

// A ListItem gives the whole row one hit target. Long unbroken GitHub names
// need Text's word wrapping even in the 220 px sidebar.
function actionLabel(name: string, label: string, short = name + ' · ' + label) {
  if (name.length <= 12) return short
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
  if (waiting) return progress ?? <Text size="xs">{t.creating}</Text>
  const ask = () => {
    confirm(creation, t.confirmCreate,
      t.createWarning(info.account.login, repository),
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
          set(notice, { alias: creation, text: result.message[language], error: true })
          return
        }
        set(filter, 'all')
        set(page, 0)
        const unknown = result.status === 'unknown'
        set(notice, { alias: creation, error: unknown, text: unknown
          ? t.createUnknown
          : t.createRequested })
        await updateList(generation, 0)
      })
  }
  return <Stack gap="xs">
    {existing ? read(filter) !== 'all' &&
      <Button size="xs" disabled={read(busy)} onPress={() => { clearAction(); set(page, 0); set(filter, 'all') }}>{t.showExisting}</Button>
      : confirmation(creation) ?? <List label={t.create}>
        <ListItem icon="add" disabled={read(busy) || read(stale) || !!read(switching) || !!read(consent)} onPress={ask}>
          {actionLabel(repository, t.prepare, t.prepareRepo(repository))}
        </ListItem>
      </List>}
    {progress}
  </Stack>
}

const inbox = atom<{owner:number, urls:string[], total:number}|null>(null)

function reviewNotice(create: boolean) {
  return <Text size="xs" muted>
    {t.risk + t.installTools}
    {create && t.idleTimeout}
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
  const load = () => action('inbox', t.searchingRequests, async () => {
    set(inbox, null)
    const result = await plugin.request('github.requests', account, { timeoutMs: 50000 })
    if ('error' in result) set(notice, { alias: 'inbox', text: result.error[language], error: true })
    else set(inbox, { owner: account.id, ...result.value })
  })
  return <Stack gap="sm">
    <Box direction="row" gap="xs" wrap align="center">
      <Box grow width={104}>
        <Input label={t.prUrl} labelHidden placeholder={t.prUrl}
          value={url} disabled={!!read(pending)} onChange={v => { clearAction(); set(reviewInput, v) }} />
      </Box>
      {url ? <IconButton size="sm" icon="close" label={t.clearPr} disabled={!!read(pending)}
        onPress={() => { clearAction(); dismissed = pullName(linked); set(reviewInput, '') }} /> :
        results ? <Toolbar label={t.requests} gap="xs">
          <IconButton size="sm" icon="refresh" label={t.refreshRequests} disabled={disabled} onPress={load} />
          <IconButton size="sm" icon="close" label={t.closeRequests} disabled={!!read(pending)} onPress={() => set(inbox, null)} />
        </Toolbar> :
        !searching && <Button size="xs" variant="ghost" icon="branch" disabled={disabled}
          onPress={load}>{t.fetchRequests}</Button>}
    </Box>
    {!!url && !pr && <Text size="xs" muted>{t.prHint}</Text>}
    {pr && url === filled && !active() && reviews.get(pullName(url)) !== null && <Text size="xs" muted>{t.linkedPr}</Text>}
    {pr && reviewPanel(info, url, reviews, pr, false)}
    {feedback('inbox')}
    {results && <Stack gap="xs">
      <Text weight="medium" size="xs">{results.total
        ? t.requestCount(results.total, results.urls.length)
        : t.noRequests}</Text>
      {!!results.urls.length && (active()
        ? <Text size="xs" muted>{t.disconnectFirst}</Text>
        : reviewNotice(true))}
      <List label={t.requests}>
        {results.urls.map(link => {
          const key = reviewKey(link)
          return key && reviewPanel(info, link, reviews, key, true)
        })}
      </List>
    </Stack>}
  </Stack>
}

const session = atom<SessionState<string>>({phase:'idle',text:''})
let sequence = 0, pollAt = 0, failures = 0
function active() { return ['busy','ready','unknown'].includes(read(session).phase) }
async function sessionRequest(input:import('./protocol').SessionInput) {
  if(input.mode!=='read'||read(session).phase==='unknown')failures=0
  const ticket = ++sequence
  pollAt = Infinity
  if(input.mode==='start'){
    const pr=reviewKey(input.url)
    set(session,{phase:'busy',text:t.preparing,pr:pr?pr.repository+'#'+pr.number:undefined,
      alias:input.spaceId?hostAlias({id:input.spaceId,account:input.account}):undefined})
  }else if(input.mode==='shutdown'||input.mode==='stop')set(session,{...read(session),phase:'busy',text:t.ending,ending:true})
  try {
    const result = await plugin.request('review.session',input,{timeoutMs:45000})
    const state = {
      ...result,
      text: typeof result.text === 'string' ? result.text : result.text[language],
      warning: result.warning?.[language]
    }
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
       previous.selecting!==state.selecting || previous.ending!==state.ending || previous.warning!==state.warning ||
       previous.sessionId!==state.sessionId || previous.links?.join()!==state.links?.join() ||
       !sameTools(previous.auth,state.auth) || !sameTools(previous.agents,state.agents) ||
       previous.pr!==state.pr || previous.sha!==state.sha)set(session,state)
    if(state.phase==='ready')dismissed=(state.pr??'').toLowerCase()
    if(state.phase==='idle'&&['busy','ready','unknown'].includes(previous.phase))offerLinked()
    if((['busy','unknown'].includes(previous.phase) && state.phase!=='busy') ||
       (previous.phase==='ready' && !active())) {
      // Keep the card open and coalesce session changes until it closes.
      if (read(deletion)) {
        refreshAfterDeletion = true
        set(preview, null)
      } else void refresh()
    }
  } catch {
    if(ticket===sequence && (input.mode!=='read'||active())){
      const {alias,pr,sessionId}=read(session)
      failures++
      set(session,{alias,pr,sessionId,...(failures>=3?
        {phase:'unknown',text:t.pollFailed}:
        {phase:'busy',text:t.retry(failures)})})
    }
  } finally {
    if(ticket===sequence)pollAt=Date.now()+(read(session).phase==='ready'&&!read(session).selecting?30000:1500)
  }
}
type Legacy = import('./protocol').Legacy
const toolsState=atom<{id:string,busy?:boolean,unlink?:boolean,items?:Legacy[],message?:string,registrations?:import("./protocol").Registration[],remove?:string,confirm?:Legacy}>({id:''})
async function desktop(input:import('./protocol').DesktopInput){
  const id=input.sessionId
  if(read(session).sessionId!==id||(read(toolsState).id===id&&read(toolsState).busy))return
  set(toolsState,{id,busy:true})
  const result=await plugin.request('review.desktop',input,{timeoutMs:45000})
    .then(result => ({ ...result, message: result.message[language] }))
    .catch(()=>({message:input.action==='unlink'?msg.unlinkUnknown[language]:t.responseFailed}))
  if(read(toolsState).id===id)set(toolsState,{id,...result})
  if((input.action==='open'||input.action==='unlink')&&read(session).phase==='ready'&&read(session).sessionId===id)
    await sessionRequest({mode:'read'})
}

function cleanup(id: string) {
  const state = read(toolsState)
  const view = state.id === id ? state : undefined
  const pick = view?.confirm
  const load = () => desktop({ action: 'list', sessionId: id })
  if (!view?.items) return <Button size="xs" variant="ghost" icon="settings" disabled={!!view?.busy}
    onPress={load}>{t.cleanup}</Button>
  return <Stack gap="sm">
    <Row gap="xs" justify="between" wrap>
      <Text size="xs" weight="semibold">{t.oldConnections}</Text>
      <Toolbar label={t.cleanupActions} gap="xs">
        <IconButton size="xs" icon="refresh" label={t.refetch} onPress={load} />
        <IconButton size="xs" icon="close" label={t.close} onPress={() => set(toolsState, { id: '' })} />
      </Toolbar>
    </Row>
    {!pick && !view.remove && view.message && <Text size="xs" muted>{view.message}</Text>}
    {!pick && view.registrations?.map(reg => (!view.remove || view.remove === reg.token) && <Box key={reg.token} gap="xs">
      <Text size="xs" weight="semibold">{reg.name}</Text>
      <Text size="xs" muted>{'127.0.0.1:' + reg.port}</Text>
      {view.remove === reg.token ? <Stack gap="sm">
        <Callout tone="warning" title={t.unregister}>
          <Text size="xs">{t.unregisterInfo}</Text>
        </Callout>
        <Row gap="xs" wrap>
          <Button size="xs" variant="ghost" onPress={() => set(toolsState, { ...state, remove: undefined })}>{t.cancel}</Button>
          <Button size="xs" tone="danger" onPress={() => desktop({ action: 'unregister', sessionId: id, token: reg.token })}>{t.removeThis}</Button>
        </Row>
      </Stack> : <Button size="xs" onPress={() => set(toolsState, { ...state, confirm: undefined, remove: reg.token })}>{t.confirmRemove}</Button>}
    </Box>)}
    {!view.remove && view.items.map(item => {
      const chosen = pick && pick.hostId === item.hostId && pick.projectId === item.projectId
      if (pick && !chosen) return null
      return <Box key={item.hostId + item.projectId} gap="xs">
        <Text size="xs">{(item.label || t.orphan(item.hostId.slice('runtime:'.length))) + ' · ' + item.branch}</Text>
        {chosen ? <Stack gap="xs">
          <Text size="xs">{t.visibilityInfo}</Text>
          <Row gap="xs" wrap>
            <Button size="xs" variant="ghost" onPress={() => set(toolsState, { ...state, confirm: undefined })}>{t.cancel}</Button>
            <Button size="xs" onPress={() => desktop({ action: 'toggle', sessionId: id, item })}>{item.hidden ? t.show : t.hide}</Button>
          </Row>
        </Stack> : <Button size="xs" onPress={() => set(toolsState, { ...state, remove: undefined, confirm: item })}>{item.hidden ? t.confirmShow : t.confirmHide}</Button>}
      </Box>
    })}
  </Stack>
}

function connectionStatus(item?: Item) {
  const { phase, text, agents, auth, links, warning, pr, sha, alias, sessionId, selecting, ending } = read(session)
  const disconnect = () => sessionRequest({ mode: 'stop' })
  if (phase === 'unknown') return <Stack gap="sm">
    <Callout tone="warning" title={pr}>{text}</Callout>
    <Row gap="xs" wrap>
      <Button size="xs" icon="refresh" onPress={() => sessionRequest({ mode: 'read' })}>{t.retryStatus}</Button>
      <Button size="xs" variant="ghost" onPress={disconnect}>{t.cancelConnect}</Button>
    </Row>
  </Stack>
  if (phase === 'error') return <Callout tone="warning">{text}</Callout>
  if (!active()) return null
  const title = pr ?? item?.display ?? t.review
  if (phase === 'busy') {
    return <Box padding="md" gap="sm" radius="lg" background="muted">
      <Text weight="semibold">{title}</Text>
      <Row gap="xs" justify="between" wrap>
        <Spinner label={text} />
        {!ending && <Button size="xs" variant="ghost" onPress={disconnect}>{t.cancelOperation}</Button>}
      </Row>
    </Box>
  }
  const tools = read(toolsState)
  const view = tools.id === sessionId ? tools : undefined
  const failedTools = toolKeys.filter(key => agents && !['existing', 'installed', 'unknown'].includes(agents[key]))
  const logins = toolKeys.filter(key => auth?.[key] === 'out')
  return <Box key="connected" padding="md" gap="sm" radius="lg" background="muted">
    <Stack gap="xs">
      <Row align="center" justify="between" gap="xs" wrap>
        <Badge tone="success">{t.connected + (sha ? ' · ' + sha : '')}</Badge>
        {sessionId && read(snapshot) && <IconButton icon="branch" size="xs"
          label={read(browseReviews) ? t.closeSearch : t.anotherPr}
          variant={read(browseReviews) ? 'solid' : 'ghost'} onPress={() => set(browseReviews, !read(browseReviews))} />}
      </Row>
      <Text weight="semibold">{title}</Text>
      {item && warnings(item)}
    </Stack>
    {warning && <Callout tone="warning">{warning}</Callout>}
    {sessionId && <Stack align="stretch" gap="xs">
      <Button size="sm" variant="solid" tone="accent" icon="folder" disabled={!!view?.busy || !!selecting}
        onPress={() => desktop({ action: 'open', sessionId })}>{t.openWorkspace}</Button>
      {selecting && <Spinner label={t.selecting} />}
      {view?.busy && <Spinner label={t.checkingTarget} />}
      {!view?.items && view?.message && view.message !== warning && <Text size="xs">{view.message}</Text>}
    </Stack>}
    {(failedTools.length > 0 || logins.length > 0) && <Stack gap="xs">
      {failedTools.map(key => agents && <Text key={key} size="xs" tone="warning">{toolNames[key] + ': ' + t.tools[agents[key]]}</Text>)}
      {logins.length > 0 && <Text size="xs">{t.signIn}</Text>}
      {logins.map(key => <Box key={'login-' + key}>{command({ action: key })}</Box>)}
    </Stack>}
    <Collapsible title={t.connectionDetails}
      onChange={open => { if (!open && (view?.items || view?.unlink)) set(toolsState, { id: '' }) }}>
      <Stack gap="sm">
        {!view?.items && <Stack gap="xs">
          <Text size="xs">{t.destination(text)}</Text>
          {item && <Text size="xs" muted>{item.name} · {branchLabel(item.branch)}</Text>}
          {(agents || auth) && toolKeys.map(key => <Text key={key} size="xs">
            {toolNames[key] + ': ' + [agents && t.tools[agents[key]], auth && auth[key] !== 'unknown' && t.tools[auth[key]]].filter(Boolean).join(' · ')}
          </Text>)}
        </Stack>}
        {sessionId && !view?.unlink && cleanup(sessionId)}
        {sessionId && !!links?.length && !view?.items && (view?.unlink ? <Stack gap="xs">
          <Text size="xs">{t.unlinkInfo(links.map(name => '~/.local/bin/' + name).join(', '))}</Text>
          <Row gap="xs" wrap>
            <Button size="xs" variant="ghost" onPress={() => set(toolsState, { id: '' })}>{t.cancel}</Button>
            <Button size="xs" tone="danger" onPress={() => desktop({ action: 'unlink', sessionId, confirmed: true })}>{t.unlinkConfirm}</Button>
          </Row>
        </Stack> : <Button size="xs" variant="ghost" disabled={!!view?.busy || !!selecting}
          onPress={() => set(toolsState, { id: sessionId, unlink: true })}>{t.unlink}</Button>)}
      </Stack>
    </Collapsible>
    <Separator />
    <Row gap="xs" wrap>
      <Button size="xs" variant="ghost" onPress={disconnect}>{t.disconnect}</Button>
      {alias && sessionId && <Button size="xs" icon="stop" variant="outline"
        onPress={() => sessionRequest({ mode: 'shutdown', alias, sessionId })}>{t.disconnectStop}</Button>}
    </Row>
    <Text size="xs" muted>{t.billing}{alias && sessionId && t.stopWarning}</Text>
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
    const warning = <Text size="xs" tone="warning">{t.ambiguous(name)}</Text>
    return compact ? <ListItem key={url}>{warning}</ListItem> : warning
  }
  const label = !target ? t.createConnect : target.state === 'Shutdown' ? t.resumeConnect :
    target.state === 'Available' ? t.connect : t.waitConnect
  const disabled = active() || read(busy) || read(stale) || !!read(switching) || !!read(consent)
  const connect = () => startReview(info.account, url, target)
  if (compact) return <ListItem key={url} disabled={disabled} onPress={connect} icon="branch">
    {actionLabel(name, label)}
  </ListItem>
  if (active() && read(session).pr === name) return null
  return <Box gap="sm" padding="sm" radius="md" background="muted">
    <Text weight="semibold">{name}</Text>
    {target && <Text size="xs" muted>{target.name}</Text>}
    {active() ? <Text size="xs" muted>{t.disconnectFirst}</Text> :
      <Stack gap="sm">
        {reviewNotice(!target)}
        <Button variant="solid" tone="accent" size="sm" disabled={disabled} onPress={connect}>{label}</Button>
      </Stack>}
  </Box>
}

function connectedRow(item: Item, ready: boolean) {
  return <Box key={item.id} gap="xs" paddingY="xs">
    <Text weight="semibold">{item.ref ?? (item.display || item.name)}</Text>
    <Text size="xs" tone={ready ? 'success' : 'neutral'} truncate>{ready ? t.connected : stateLabel(item.state)} · {branchLabel(item.branch)}</Text>
  </Box>
}

// Each row keeps one variant. A changed duplicate count must invalidate its action.
const renderedReviews = new WeakMap<Item, {
  duplicate: boolean, enabled: boolean, blocked: boolean, account: Diagnostic['account'],
  row: ReturnType<typeof reviewRow>
}>()

function cachedReviewRow(item: Item, ref: string, duplicate: boolean, enabled: boolean, state: LayoutState) {
  const { account, blocked } = state
  if (state.deletion?.target.id === item.id)
    return reviewRow(item, ref, duplicate, enabled, blocked, account, state.deletion)
  const cached = renderedReviews.get(item)
  if (cached && cached.duplicate === duplicate && cached.enabled === enabled && cached.blocked === blocked &&
      cached.account.id === account.id && cached.account.login === account.login) return cached.row
  const row = reviewRow(item, ref, duplicate, enabled, blocked, account)
  renderedReviews.set(item, { duplicate, enabled, blocked, account, row })
  return row
}

function reviewRow(item: Item, ref: string, duplicate: boolean, enabled: boolean,
  blocked: boolean, account: Diagnostic['account'], choice?: Deletion) {
  const current = choice?.target ?? item
  return <Box key={item.id} gap="xs" paddingY="xs">
    <Box direction="row" align="center" gap="xs">
      <Box grow width={0} direction="row" align="center" gap="sm" wrap>
        <Box grow width={134} gap="xs">
          <Text weight="semibold">{ref}</Text>
          <Text size="xs" muted truncate>{stateLabel(current.state)} · {branchLabel(current.branch)}</Text>
        </Box>
        {enabled && <Button size="xs" icon="plug" disabled={blocked} tooltip={item.name + ' · ' + branchLabel(current.branch)}
          onPress={() => startReview(account, ref, item)}>{current.state === 'Shutdown' ? t.resumeConnect : t.connect}</Button>}
      </Box>
      {trash(item, account, blocked, choice)}
    </Box>
    {!choice && (!item.dedicated || duplicate) && <Text size="xs" muted>{item.name}</Text>}
    {choice ? deleteConfirmation(choice) : warnings(item)}
    {duplicate && <Text size="xs" tone="warning">{t.duplicatePr}</Text>}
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
    const ready = read(session).phase === 'ready'
    const currentPage = read(page)
    const removing = read(deletion)?.offer ? null : read(deletion)
    const cached = layouts.get(blocked)
    const state = cached?.state
    if (cached && state && state.term === term && state.mode === mode && state.page === currentPage && state.inline === inline &&
        state.deletion === removing && state.disabled === disabled && state.connected === connected &&
        state.ready === ready && state.pinned === pinned && state.requests === requests &&
        state.account.id === account.id && state.account.login === account.login) return cached
    const layout = groupRows(items, reviews, totals, {
      term, mode, page: currentPage, inline, account, deletion: removing, disabled, blocked, connected, ready, pinned, requests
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
      <Input label={t.search} labelHidden type="search" placeholder={t.searchHint}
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
    {visible.canConnect && (!ref || reviews.get(ref) === null) && !urls?.length && reviewNotice(false)}
    {entries.length ? <Stack gap="xs">{entries}</Stack>
      : repositoryKey(term) ? null
      : <Box paddingY="lg" align="center" gap="sm">
          <Text size="sm" weight="medium">{totals.all ? t.noMatches : t.noSpaces}</Text>
          {totals.all > 0 && (term || mode !== 'all')
            ? <Button size="xs" variant="ghost" disabled={disabled}
                onPress={() => { clearAction(); set(query, ''); set(page, 0); set(filter, 'all') }}>{t.clearFilters}</Button>
            : <Text size="xs" muted>{t.createHint}</Text>}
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
  return <Collapsible title={t.localRelay} open={read(recovery)} disabled={!!read(pending)}
    onChange={async open => {
      clearAction()
      set(recovery, open)
      if (open) await action('', t.checking, () => inspect(generation))
    }}>
    <Stack gap="sm">
      {recovered && <Text size="sm">{message.text}</Text>}
      {!aliases.size && <Text size="sm">{read(pending) ? t.checkingRelay : status?.unavailable ? t.relayUnknown : t.noOtherRelays}</Text>}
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
    {setting(t.autoCheck, read(interval),
      [{ value: '0', label: t.off }, { value: '30', label: t.every30 },
        { value: '60', label: t.every60 }, { value: '300', label: t.every300 }],
      value => { set(interval, value); lastCheck = Date.now(); nextCheck = 0 })}
    {read(interval) === '0' && <Text size="xs" muted>{t.manualRefresh}</Text>}
    {info && !info.others?.length && <Text size="xs">GitHub CLI · @{info.account.login}</Text>}
    {!!info?.others?.length && setting('GitHub CLI', other || info.account.login,
      [info.account, ...info.others].map(o => ({ label: '@' + o.login, value: o.login })),
      login => { clearAction(); set(switching, login === info.account.login ? '' : login) },
      read(busy)||active(), t.ghAccount)}
    {other && <Stack gap="xs">
      <Text size="xs">{t.switchInfo}</Text>
      {command({ action: 'switch', login: other })}
    </Stack>}
    <Separator />
    <Text size="xs" muted>{t.forgetInfo}</Text>
    <Button size="xs" variant="outline" disabled={read(busy)||active()} onPress={forget}>{t.forget}</Button>
  </Box>
}

export default function CodespacesPanel() {
  const data = read(snapshot)
  const info = read(diagnostic)
  const connected = !!read(accountId)
  const removing = read(deletion)
  return <Stack gap="md">
    {removing?.offer && deleteConfirmation(removing)}
    {connected ? <Box direction="row" align="center" gap="xs">
      <Box grow width={0} gap="none">
        <Row gap="xs">
          <Box shrink={false}><Heading level={2}>Codespaces</Heading></Box>
          {info && <Text size="xs" muted truncate>@{info.account.login}</Text>}
        </Row>
        {data && !read(stale) ? <Row gap="xs" wrap>
          <Text size="xs" muted>{t.updated(data.updated, data.view.totals.all)}</Text>
          <Text size="xs" muted>{t.running} {data.view.totals.running}</Text>
          {data.view.totals.attention > 0 && <Text size="xs" tone="warning">{t.attention} {data.view.totals.attention}</Text>}
        </Row> : <Text size="xs" muted>{read(stale) ? t.refreshFailed : read(loading) ? t.refreshing : 'github.com'}</Text>}
      </Box>
      {read(loading) && <Spinner label={data ? t.updatingList : t.updating} labelHidden />}
      <Toolbar label={t.listActions} gap="xs">
        <IconButton size="xs" label={t.refresh} icon="refresh" disabled={read(busy)} onPress={() => refresh()} />
        <IconButton size="xs" label={t.accountSettings} icon="settings" variant={read(accountOpen) ? 'solid' : 'ghost'}
          disabled={!!read(pending)} onPress={() => set(accountOpen, !read(accountOpen))} />
      </Toolbar>
    </Box> : <Stack gap="sm">
      <Heading level={1}>GitHub Codespaces</Heading>
      <Text size="sm" muted>{t.intro}</Text>
      <Button variant="solid" icon="cloud" tone="accent" disabled={read(busy)} onPress={() => refresh()}>{t.fetch}</Button>
    </Stack>}
    {(!data || !info) && connectionStatus()}
    {connected && read(accountOpen) && accountSettings(info)}
    {read(failure) && <Callout tone="warning">{read(failure)}</Callout>}
    {read(local) === null && <Callout tone="warning">{t.sshUnavailable}</Callout>}
    {info?.scope === 'missing' && <Stack gap="xs">
      <Text size="sm">{t.scopeRequired}</Text>
      {command({ action: 'refresh' })}
    </Stack>}
    {data && info ? list(data.view, info) : read(loading) && <Box minHeight={220} gap="sm">
      <Skeleton lines={2} label={t.loading} />
      <Skeleton shape="block" /><Skeleton shape="block" /><Skeleton shape="block" />
    </Box>}
    {(!read(loading) || data || read(recovery)) && offline(data?.view)}
  </Stack>
}
