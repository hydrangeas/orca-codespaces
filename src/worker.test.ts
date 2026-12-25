import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as entry from './worker'
import * as panel from './panel'
import { sample } from './list'
import type { Overview, FastRequest } from './fast'

const account = { id: 17, login: 'demo' }
const checked = { value: { account, scope: 'present' as const, others: [], ssh: true, api: '1.10' } }
const alias = 'orca-cs-17-2'
const route = { alias, revision: 'original' }
const session = { alias, generation: 'current', active: 2 }
const empty: Overview = { configured: [], trusted: [], routes: [], session: null, unavailable: false }
const trusted = { ...empty, configured: [alias], trusted: [alias] }
const ready = { ...trusted, session, routes: [route] }
const requests = { 'github.check': checked, 'github.list': { value: sample() }, 'tunnel.overview': empty }
const load = { text: 'GitHub から取得' }
const refresh = { label: '更新' }
const maple = { label: 'maple' }
const details = { text: '詳細' }

test('only Orca’s initial workspace context on install, navigation persists across remount, forget removes opt-in', async () => {
  const host = mockHost({ requests })
  const worker = await mountWorker(entry, { host })
  await worker.deactivate()
  let view = await mount(panel, { locale: 'ja-JP', host })
  try {
    assert.deepEqual(host.calls, [{ method: 'workspace.readContext', params: undefined }])
    await view.press(load)
    await view.type({ label: '検索' }, 'api')
    await view.select({ type: 'Tabs' }, 'running')
    await view.toggle(maple)
    await view.press(details)
    await view.setVisible(false)
    await view.setVisible(true)
    const persisted = view.persisted
    await view.unmount()
    view = await mount(panel, { locale: 'ja-JP', host, persisted })
    assert.ok(view.find({ text: 'SSH 設定を準備' }))
    assert.equal(view.valueOf({ label: '検索' }), 'api')
    assert.equal(view.find({ label: 'cedar' }), null)
    assert.ok(view.find({ text: 'SSH 未設定' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
    await view.press({ label: 'アカウント設定' })
    await view.press({ text: '表示履歴を消去' })
    assert.ok(view.find(load))
  } finally { await view.unmount() }
})

test('refresh preserves the selected row while waiting, on failure and after reorder, clears on deletion', async () => {
  let release!: () => void
  let began!: () => void
  const waiting = new Promise<void>(resolve => { began = resolve })
  let n = 0
  const host = mockHost({ requests: { ...requests, 'github.list': async () => {
    const value = sample()
    n++
    if (n === 2) {
      await new Promise<void>(resolve => { release = resolve; began() })
      return { error: { en: 'offline', ja: 'offline' }, retry: 'list' as const }
    }
    if (n === 3) { value.spaces.reverse(); value.spaces[1].name = 'renamed' }
    if (n === 4) value.spaces.splice(1, 1)
    return { value }
  } } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press(load)
    await view.toggle(maple)
    await view.press(details)
    const job = view.press(refresh)
    await waiting
    const kept = view.find({ text: 'SSH 未設定' })
    release()
    await job
    assert.ok(kept)
    assert.ok(view.find({ text: 'offline' }))
    assert.equal(view.find({ text: 'SSH 設定を準備' })?.props.disabled, true)
    await view.press(refresh)
    assert.ok(view.find({ label: 'renamed' }))
    assert.ok(view.find({ text: 'SSH 未設定' }))
    await view.press(refresh)
    assert.equal(view.find(details), null)
    await view.type({ label: '検索' }, 'not-found')
    assert.ok(view.find({ text: '条件に一致する環境はありません。' }))
  } finally { await view.unmount() }
})

test('account drift requires consent before another list, no selection reused', async () => {
  let lists = 0
  let id = 17
  const host = mockHost({ requests: { ...requests,
    'github.check': () => ({ value: { ...checked.value, account: { id, login: 'user' + id } } }),
    'github.list': () => { lists++; return { value: sample() } }
  } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press(load)
    await view.toggle(maple)
    id++
    await view.press(refresh)
    assert.equal(lists, 1)
    assert.equal(view.find(maple), null)
    await view.press(load)
    assert.equal(lists, 2)
    assert.equal(view.find(details), null)
  } finally { await view.unmount() }
})

test('missing permission blocks reads, unknown scope allows them, account switch is manual', async () => {
  let lists = 0
  let missing = true
  const host = mockHost({ requests: { ...requests,
    'github.check': () => ({ value: { ...checked.value, scope: missing ? 'missing' as const : 'unknown' as const,
      others: [{ login: 'other', scope: 'unknown' as const, verified: true }] } }),
    'github.list': () => { lists++; return { value: { ...sample(), spaces: [] } } }
  } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press(load)
    assert.equal(lists, 0)
    assert.ok(view.find({ text: '認証コマンド' }))
    missing = false
    await view.press(refresh)
    assert.ok(view.find({ text: '環境はまだありません。' }))
    await view.press({ label: 'アカウント設定' })
    await view.select({ label: 'GitHub CLI のアカウント' }, 'other')
    assert.ok(view.find({ text: 'gh auth switch --hostname github.com --user other' }))
    await view.press(refresh)
    assert.equal(lists, 1)
  } finally { await view.unmount() }
})

test('selection, cancel and filtering never start anything, setup and copy stay in the selected row', async () => {
  const calls: string[] = []
  const host = mockHost({ requests: { ...requests,
    'tunnel.overview': () => calls.length ? { ...empty, configured: [alias] } : empty,
    'github.connect': request => { calls.push(request.operation); return { status: 'prepared' as const, existing: false } },
    'command.copy': request => { calls.push(request.action); return true }
  } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press(load)
    await view.toggle({ label: 'cedar' })
    await view.press({ text: '再開' })
    await view.press({ text: 'キャンセル' })
    await view.toggle(maple)
    await view.press({ text: 'SSH 設定を準備' })
    await view.select({ type: 'Tabs' }, 'attention')
    assert.equal(view.find(details), null)
    await view.select({ type: 'Tabs' }, 'all')
    assert.deepEqual(calls, [])
    await view.press({ text: 'SSH 設定を準備' })
    await view.press({ text: '設定を作成' })
    await view.press({ label: '~/.ssh/config に追加する設定をコピー' })
    assert.ok(view.find({ label: 'コピーしました' }))
    assert.ok(view.find({ text: alias }))
    assert.deepEqual(calls, ['prepare', 'include'])
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('one-click start, stop and restore use the selected alias and current generation', async () => {
  const calls: FastRequest[] = []
  let state: Overview = trusted
  const host = mockHost({ requests: { ...requests,
    'tunnel.overview': () => state,
    'tunnel.manage': request => {
      calls.push(request)
      if (request.action === 'start') {
        state = ready
        return { status: 'ready' as const, session }
      }
      state = request.action === 'stop' ? { ...ready, session: null } : trusted
      return { status: 'idle' as const }
    }
  } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press(load)
    await view.toggle(maple)
    await view.press({ text: '高速接続を準備' })
    assert.equal(calls.length, 1)
    const [start] = calls
    assert.ok(start.action === 'start' && start.target.id === 2)
    await view.press({ text: '中継を終了' })
    assert.equal(calls.length, 1)
    await view.press({ text: '終了する' })
    assert.deepEqual(calls[1], { action: 'stop', generation: session.generation })
    await view.press(details)
    await view.press({ text: '通常設定に戻す' })
    assert.equal(calls.length, 3)
    assert.equal(calls[2].action, 'restore')
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('offline recovery is explicit and needs no GitHub requests', async () => {
  const calls: FastRequest[] = []
  const host = mockHost({ requests: {
    'tunnel.overview': () => calls.length ? empty : ready,
    'tunnel.manage': request => { calls.push(request); return { status: 'idle' as const, restored: alias } }
  } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.toggle({ label: 'この端末の中継' })
    await view.press({ text: '中継を終了して通常設定に戻す' })
    assert.deepEqual(calls, [])
    await view.press({ text: '通常設定に戻す' })
    assert.deepEqual(calls, [{ action: 'restore', route, generation: session.generation }])
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('pending SSH setup stays in place until local inventory catches up', async () => {
  let resolve!: (data: Overview) => void
  let started!: () => void
  const began = new Promise<void>(notify => { started = notify })
  let prepared = false
  const host = mockHost({ requests: { ...requests,
    'tunnel.overview': () => prepared ? new Promise<Overview>(done => { resolve = done; started() }) : empty,
    'github.connect': () => { prepared = true; return { status: 'prepared' as const, existing: false } }
  } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press(load)
    await view.toggle(maple)
    await view.press({ text: 'SSH 設定を準備' })
    const task = view.press({ text: '設定を作成' })
    await began
    const previous = view.find({ text: 'SSH 設定を準備' })
    const waiting = view.find({ text: '設定を作成' })
    resolve(trusted)
    await task
    assert.equal(previous, null)
    assert.ok(waiting)
    assert.ok(view.find({ text: '高速接続を準備' }))
    assert.deepEqual(view.refusals, [])
  } finally { await view.unmount() }
})

test('a submitted resume cannot be sent twice by toggling the row or reopening the panel', async () => {
  const host = mockHost({ requests: { ...requests, 'github.connect': { status: 'submitted' as const } } })
  let view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press(load)
    await view.toggle({ label: 'cedar' })
    await view.press({ text: '再開' })
    await view.press({ text: '再開する' })
    await view.toggle(maple)
    await view.toggle({ label: 'cedar' })
    assert.equal(view.find({ text: '再開' }), null)
    assert.ok(view.find({ type: 'Spinner' }))
    const persisted = view.persisted
    await view.unmount()
    view = await mount(panel, { locale: 'ja-JP', host, persisted })
    await view.settled()
    assert.equal(view.find({ text: '再開' }), null)
    assert.ok(view.find({ type: 'Spinner' }))
  } finally { await view.unmount() }
})

test('slow or unavailable clipboard retains the current row, command and details without refetching', async () => {
  let resolve!: (ok: boolean) => void
  let started!: () => void
  const began = new Promise<void>(notify => { started = notify })
  let loads = 0
  const host = mockHost({ requests: { ...requests,
    'tunnel.overview': () => { loads++; return ready },
    'command.copy': () => new Promise<boolean>(done => { resolve = done; started() })
  } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press(load)
    await view.toggle(maple)
    await view.press(details)
    const job = view.press({ label: 'ホスト名をコピー' })
    await began
    const during = view.find({ text: '中継を終了して通常設定に戻す' })
    const field = view.find({ text: alias })
    resolve(false)
    await job
    assert.ok(during)
    assert.ok(field)
    assert.equal(view.valueOf({ label: '手動でコピー' }), alias)
    assert.ok(view.find({ text: 'SSH ホスト名（Orca の接続先）' }))
    assert.ok(view.find({ text: '中継を終了' }))
    assert.equal(loads, 1)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally { await view.unmount() }
})

test('visible checks accelerate after resume, keep details, pause for confirmation and respect saved off', async () => {
  const originalTimer = globalThis.setInterval
  const originalNow = Date.now
  let now = originalNow()
  let tick!: () => void
  globalThis.setInterval = ((callback: () => void) => { tick = callback; return 123 }) as typeof setInterval
  Date.now = () => now
  let reads = 0
  let starts = 0
  const host = mockHost({ requests: { ...requests,
    'github.list': () => {
      const value = sample()
      if (++reads >= 3) value.spaces[0].state = 'Available'
      return { value }
    },
    'github.connect': () => { starts++; return { status: 'submitted' as const } }
  } })
  let view = await mount(panel, { locale: 'ja-JP', host })
  async function advance(seconds: number) {
    now += seconds * 1000
    tick()
    await view.settled()
  }
  try {
    await view.press(load)
    await view.toggle({ label: 'cedar' })
    await view.press(details)
    await view.press({ text: '再開' })
    await advance(65)
    assert.equal(reads, 1)
    await view.press({ text: '再開する' })
    await advance(4)
    assert.equal(reads, 1)
    await advance(1)
    assert.equal(reads, 2)
    assert.equal(view.find({ text: '再開' }), null)
    await advance(5)
    assert.equal(starts, 1)
    assert.ok(view.find({ text: 'SSH 設定を準備' }))
    assert.ok(view.find({ text: 'SSH 未設定' }))
    await advance(10)
    assert.equal(reads, 3)
    await view.setVisible(false)
    await advance(60)
    assert.equal(reads, 3)
    await view.setVisible(true)
    await advance(1)
    assert.equal(reads, 4)
    await view.press({ label: 'アカウント設定' })
    await view.select({ label: '自動チェック' }, '30')
    await advance(30)
    assert.equal(reads, 5)
    await view.select({ label: '自動チェック' }, '0')
    await advance(120)
    assert.equal(reads, 5)
    const persisted = view.persisted
    await view.unmount()
    view = await mount(panel, { locale: 'ja-JP', host, persisted })
    await advance(600)
    assert.equal(reads, 5)
    await view.press(refresh)
    assert.equal(reads, 6)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally {
    Date.now = originalNow
    globalThis.setInterval = originalTimer
    await view.unmount()
  }
})

test('tab remount shows the previous row and details on the first frame, and forget clears it', async () => {
  const host = mockHost({ requests: { ...requests, 'tunnel.overview': trusted } })
  let view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press(load)
    await view.type({ label: '検索' }, 'api')
    await view.toggle(maple)
    await view.press(details)
    const persisted = view.persisted
    await view.unmount()
    const frames: string[] = []
    view = await mount({ setup: panel.setup, default() {
      const tree = panel.default()
      frames.push(JSON.stringify(tree))
      return tree
    } }, { locale: 'ja-JP', host, persisted })
    assert.ok(frames[0].includes('前回の一覧'))
    assert.ok(frames.every(frame => frame.includes('maple') && frame.includes('通常の SSH 設定')))
    assert.ok(frames.every(frame => !frame.includes('一覧を読み込み中')))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    await view.press({ label: 'アカウント設定' })
    await view.press({ text: '表示履歴を消去' })
    assert.ok(!JSON.stringify(view.persisted).includes('maple'))
  } finally { await view.unmount() }
})

test('expired and wrong-account previews never render, relay control data is not retained', async () => {
  const host = mockHost({ requests: { ...requests, 'tunnel.overview': ready } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  await view.press(load)
  const { plugin } = view.persisted
  await view.unmount()
  const cached = plugin.lastView as { saved: number }
  assert.ok(cached.saved > 0)
  assert.ok(!JSON.stringify(cached).includes('current'))
  assert.ok(!JSON.stringify(cached).includes('original'))
  for (const changes of [{ lastView: { ...cached, saved: Date.now() - 301000 } }, { accountId: 999 }]) {
    const frames: string[] = []
    const restored = await mount({ setup: panel.setup, default() {
      const tree = panel.default()
      frames.push(JSON.stringify(tree))
      return tree
    } }, { locale: 'ja-JP', host, persisted: { plugin: { ...plugin, ...changes } } })
    try { assert.ok(!frames[0].includes('maple')) }
    finally { await restored.unmount() }
  }
})

test('stopping is localized and only Shutdown allows resume', async () => {
  const value = sample()
  value.spaces[0].state = 'ShuttingDown'
  const host = mockHost({ requests: { ...requests, 'github.list': { value } } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press(load)
    await view.toggle({ label: 'cedar' })
    assert.ok(view.find({ type: 'Spinner' }))
    assert.ok(String(view.find({ label: 'cedar' })?.props.description).includes('停止処理中'))
    assert.equal(view.find({ text: '再開' }), null)
    assert.ok(view.find({ text: /最終更新 \d\d:\d\d:\d\d/ }))
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('idle relay stop and combined restore use a single guarded press', async () => {
  for (const restore of [false, true]) {
    const calls: FastRequest[] = []
    const host = mockHost({ requests: { ...requests,
      'tunnel.overview': { ...ready, session: { ...session, active: 0 } },
      'tunnel.manage': request => { calls.push(request); return { status: 'idle' as const } }
    } })
    const view = await mount(panel, { locale: 'ja-JP', host })
    try {
      await view.press(load)
      await view.toggle(maple)
      if (restore) await view.press(details)
      await view.press({ text: restore ? '中継を終了して通常設定に戻す' : '中継を終了' })
      assert.deepEqual(calls, [{ action: restore ? 'restore' : 'stop', ...(restore ? { route } : {}), generation: session.generation, onlyIdle: true }])
      assert.deepEqual(view.errors, [])
    } finally { await view.unmount() }
  }
})

test('compact details stay scoped to the expanded space and settings keep accessible labels', async () => {
  const view = await mount(panel, { locale: 'ja-JP', host: mockHost({ requests: { ...requests, 'tunnel.overview': trusted } }) })
  try {
    await view.press(load)
    await view.toggle(maple)
    assert.equal(view.find(details)?.props.size, 'xs')
    await view.press(details)
    assert.equal(view.find({ text: alias })?.props.size, 'xs')
    await view.toggle({ label: 'cedar' })
    assert.equal(view.find({ text: alias }), null)
    assert.equal(view.find({ text: 'SSH 未設定' }), null)
    await view.press({ label: 'アカウント設定' })
    assert.equal(view.find({ label: '自動チェック' })?.props.labelHidden, true)
    assert.equal(view.find({ text: '自動チェック' })?.props.size, 'xs')
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally { await view.unmount() }
})
