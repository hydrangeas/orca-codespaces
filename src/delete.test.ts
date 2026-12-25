import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { sample } from './list'
import { msg } from './messages'
import { en, ja } from './ui'

const account = { id: 17, login: 'demo' }
const value = sample()
value.spaces[0].display = 'api-pr-24'
delete value.spaces[1].pr
const empty = { configured: [], trusted: [], routes: [], session: null, unavailable: false }
const requests = {
  'github.check': { value: { account, scope: 'present' as const, others: [], ssh: true, api: '1.10' } },
  'github.list': { value },
  'tunnel.overview': empty
}

test('PR confirmation uses fresh status, keeps the row and cancel first, and retries in place', async () => {
  const modes: string[] = []
  let lists = 0
  let poll!: () => void
  const timer = globalThis.setTimeout
  const host = mockHost({ requests: { ...requests,
    'github.delete': input => {
      modes.push(input.mode)
      assert.equal(input.target.id, 1)
      if (input.mode === 'preview') {
        const target = { ...input.target, uncommitted: true }
        delete target.unpushed
        return { status: 'preview', target }
      }
      assert.equal(input.confirmed, true)
      assert.equal(input.target.uncommitted, true)
      return modes.length === 2 ? { status: 'error', message: msg.ghForbidden } : { status: 'submitted' }
    },
    'github.list': () => {
      if (++lists <= 2) return { value }
      return { value: { ...value, spaces: value.spaces.slice(1) } }
    }
  } })
  const view = await mount(panel, { host, locale: 'en', persisted: { plugin: { autoCheckSeconds: '0' } } })
  try {
    await view.press({ text: en.fetch })
    const trash = { label: en.deleteLabel('cedar') }
    await view.press(trash)
    assert.deepEqual(modes, ['preview'])
    assert.ok(view.find({ text: 'orchard/api#24' }))
    assert.equal(view.find(trash)?.disabled, false)
    assert.equal(view.find({ text: en.resumeConnect })?.disabled, true)
    assert.equal(view.find({ text: en.deleteUncommitted })?.props.tone, 'danger')
    assert.equal(view.find({ text: en.deleteUnknownCommits })?.props.tone, 'danger')
    assert.equal(view.find({ text: en.deleteUnpushed }), null)
    assert.ok(view.find({ text: en.deleteLocal }))
    assert.deepEqual(view.findAll({ type: 'Button', text: /^(Cancel|Delete)$/ }).map(b => b.text), ['Cancel', 'Delete'])
    assert.equal(view.find({ text: en.deleteAction })?.props.tone, 'danger')
    await view.press({ text: en.deleteAction })
    assert.ok(view.find({ text: msg.ghForbidden.en }))
    assert.ok(view.find({ text: en.deleteTitle }))
    globalThis.setTimeout = ((callback: () => void, ms: number) => {
      if (ms !== 2500) return timer(callback, ms)
      poll = callback
      return 1
    }) as typeof setTimeout
    await view.press({ text: en.tryAgain })
    assert.ok(view.find({ text: en.deleting })?.disabled)
    assert.ok(view.find({ text: en.close })?.disabled)
    assert.ok(view.find({ text: en.deleteRequested }))
    assert.equal(lists, 2)
    poll()
    await view.settled()
    assert.equal(lists, 3)
    assert.deepEqual(modes, ['preview', 'delete', 'delete'])
    assert.equal(view.find(trash), null)
    assert.equal(view.find({ text: en.deleteTitle }), null)
    assert.ok(view.find({ label: 'maple' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
    assert.deepEqual(view.refusals, [])
  } finally { globalThis.setTimeout = timer; await view.unmount() }
})

test('expanded non-PR row warns even with clean Git and never deletes on cancel or preview retry', async () => {
  let attempts = 0
  const host = mockHost({ requests: { ...requests,
    'github.delete': input => {
      assert.equal(input.mode, 'preview')
      if (++attempts === 1) return { status: 'error', message: msg.ghNetwork }
      return { status: 'preview', target: { ...input.target, unpushed: false, uncommitted: false } }
    }
  } })
  const view = await mount(panel, { host, locale: 'ja' })
  try {
    await view.press({ text: ja.fetch })
    const trash = { label: ja.deleteLabel('maple') }
    assert.equal(view.find(trash), null)
    await view.toggle({ label: 'maple' })
    await view.press(trash)
    assert.ok(view.find({ text: msg.ghNetwork.ja }))
    assert.equal(view.find({ text: ja.deleteAction }), null)
    await view.press({ text: ja.tryAgain })
    assert.ok(view.find({ text: ja.deleteRunning }))
    assert.equal(view.find({ text: ja.deleteLocal })?.props.tone, 'danger')
    assert.equal(view.find({ text: ja.deleteUnknownCommits }), null)
    assert.equal(view.find({ text: ja.deleteUnknownChanges }), null)
    assert.equal(view.find({ text: ja.prepareSsh })?.disabled, true)
    await view.press({ text: ja.cancel })
    assert.equal(view.find({ text: ja.deleteTitle }), null)
    assert.equal(view.find({ text: ja.prepareSsh })?.disabled, false)
    assert.equal(attempts, 2)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally { await view.unmount() }
})

test('connected PR and active relay have no delete controls', async () => {
  const host = mockHost({ requests: { ...requests,
    'review.session': { phase: 'ready', text: 'ready', alias: 'orca-cs-17-1', pr: 'orchard/api#24' },
    'tunnel.overview': { ...empty, session: { alias: 'orca-cs-17-2', generation: 'live', active: 0 } }
  } })
  const view = await mount(panel, { host, locale: 'en', persisted: { plugin: { accountId: 17 } } })
  try {
    assert.equal(view.find({ label: en.deleteLabel('cedar') }), null)
    await view.toggle({ label: 'maple' })
    assert.equal(view.find({ label: en.deleteLabel('maple') }), null)
    await view.toggle({ label: 'dune' })
    assert.ok(view.find({ label: en.deleteLabel('dune') }))
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('retry after accepted deletion only checks the list and clears the expanded selection', async () => {
  let lists = 0
  let deletes = 0
  const host = mockHost({ requests: { ...requests,
    'github.delete': input => {
      if (input.mode === 'preview') return { status: 'preview', target: input.target }
      deletes++
      return { status: 'submitted' }
    },
    'github.list': () => {
      if (++lists === 1) return { value }
      if (lists === 2) return { error: msg.ghCount }
      return { value: { ...value, spaces: value.spaces.slice(0, 2) } }
    }
  } })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.press({ text: en.fetch })
    await view.toggle({ label: 'dune' })
    await view.press({ label: en.deleteLabel('dune') })
    assert.equal(view.find({ text: en.resume })?.disabled, true)
    await view.press({ text: en.deleteAction })
    assert.ok(view.find({ text: msg.ghCount.en }))
    assert.ok(view.find({ text: en.deleteRequested }))
    assert.equal(view.find({ text: en.deleteTitle }), null)
    assert.equal(view.find({ text: en.deleteLocal }), null)
    assert.equal(view.find({ text: en.deleteUnknown }), null)
    assert.equal(view.find({ text: en.cancel }), null)
    assert.equal(view.find({ text: en.close })?.disabled, false)
    assert.ok(view.find({ label: 'dune' }))
    await view.press({ text: en.retryStatus })
    assert.equal(view.find({ label: 'dune' }), null)
    assert.equal(deletes, 1)
    assert.equal(lists, 3)
    assert.equal(view.persisted.plugin.selected, null)
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

for (const dismiss of [en.cancel, en.close]) test('session changes refresh on ' + dismiss + ' with auto-check off', async () => {
  let connected = true
  let lists = 0
  const host = mockHost({ requests: { ...requests,
    'github.list': () => {
      lists++
      if (dismiss === en.close && lists === 2) throw new Error('timeout')
      const data = sample()
      data.spaces[0].display = 'api-pr-24'
      data.spaces[0].state = connected ? 'Available' : 'Shutdown'
      delete data.spaces[1].pr
      return { value: data }
    },
    'review.session': () => connected
      ? { phase: 'ready', text: 'ready', alias: 'orca-cs-17-1', pr: 'orchard/api#24', sessionId: 'current' }
      : { phase: 'idle', text: '' },
    'github.delete': input => input.mode === 'preview'
      ? { status: 'preview', target: input.target }
      : { status: 'submitted' }
  } })
  const view = await mount(panel, { host, locale: 'en', persisted: { plugin: { accountId: 17, autoCheckSeconds: '0' } } })
  try {
    await view.toggle({ label: 'dune' })
    await view.press({ label: en.deleteLabel('dune') })
    connected = false
    await view.post('review.closed', 'current')
    assert.ok(view.find({ text: en.deleteTitle }))
    assert.equal(lists, 1)
    if (dismiss === en.close) {
      await view.press({ text: en.deleteAction })
      assert.ok(view.find({ text: en.deleteRetry(en.retryStatus) }))
      assert.ok(view.find({ text: en.retryStatus }))
      assert.equal(lists, 2)
    }
    await view.press({ text: dismiss })
    assert.equal(lists, dismiss === en.close ? 3 : 2)
    assert.ok(view.find({ text: en.resumeConnect }))
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('failed preview retains known Git losses and points to the inline retry', async () => {
  const data = sample()
  data.spaces[0].display = 'api-pr-24'
  data.spaces[0].uncommitted = true
  const host = mockHost({ requests: { ...requests,
    'github.list': { value: data },
    'github.delete': () => { throw new Error('timeout') }
  } })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.press({ text: en.fetch })
    await view.press({ label: en.deleteLabel('cedar') })
    assert.ok(view.find({ text: en.deleteBoth }))
    assert.equal(view.find({ text: en.deleteUnknown }), null)
    assert.ok(view.find({ text: en.deleteRetry(en.tryAgain) }))
    assert.ok(view.find({ text: en.tryAgain }))
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

for (const failure of ['unknown', 'timeout', 'denied']) test('closing after DELETE refreshes with auto-check off: ' + failure, async () => {
  const locale = failure === 'timeout' ? 'ja' : 'en'
  const t = locale === 'ja' ? ja : en
  let lists = 0
  let deletes = 0
  const host = mockHost({ requests: { ...requests,
    'github.delete': input => {
      if (input.mode === 'preview') return { status: 'preview', target: input.target }
      deletes++
      if (failure === 'timeout') throw new Error('worker timeout')
      if (failure === 'denied') return { status: 'error', message: msg.ghForbidden }
      return { status: 'unknown' }
    },
    'github.list': () => {
      if (++lists === 1 || failure === 'denied') return { value }
      return { value: { ...value, spaces: value.spaces.slice(1) } }
    }
  } })
  const view = await mount(panel, { host, locale, persisted: { plugin: { autoCheckSeconds: '0' } } })
  try {
    await view.press({ text: t.fetch })
    const trash = { label: t.deleteLabel('cedar') }
    await view.press(trash)
    await view.press({ text: t.deleteAction })
    assert.equal(lists, 1)
    assert.ok(view.find(trash))
    assert.ok(view.find({ text: t.tryAgain }))
    if (failure === 'denied') {
      assert.ok(view.find({ text: msg.ghForbidden[locale] }))
      await view.press({ text: t.cancel })
      assert.ok(view.find(trash))
    } else {
      assert.ok(view.find({ text: t.deleteUnconfirmed }))
      assert.ok(view.find({ text: t.deleteRefreshOnClose }))
      assert.equal(view.find({ text: t.deleteRequested }), null)
      await view.press({ text: t.close })
      assert.equal(view.find(trash), null)
    }
    assert.equal(lists, 2)
    assert.equal(deletes, 1)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally { await view.unmount() }
})

for (const reason of ['list failure', 'poll timeout']) test('closing after accepted deletion refreshes on ' + reason, async () => {
  const clock = Date.now
  let lists = 0
  let deletes = 0
  const host = mockHost({ requests: { ...requests,
    'github.delete': input => {
      if (input.mode === 'preview') return { status: 'preview', target: input.target }
      deletes++
      return { status: 'submitted' }
    },
    'github.list': () => {
      if (++lists === 1) return { value }
      if (lists === 2) {
        if (reason === 'list failure') return { error: msg.ghNetwork }
        Date.now = () => clock() + 120_000
        return { value }
      }
      return { value: { ...value, spaces: value.spaces.slice(1) } }
    }
  } })
  const view = await mount(panel, { host, locale: 'en', persisted: { plugin: { autoCheckSeconds: '0' } } })
  try {
    await view.press({ text: en.fetch })
    const trash = { label: en.deleteLabel('cedar') }
    await view.press(trash)
    await view.press({ text: en.deleteAction })
    assert.ok(view.find({ text: en.deleteRequested }))
    assert.ok(view.find({ text: reason === 'list failure' ? msg.ghNetwork.en : en.deleteWaiting }))
    assert.equal(lists, 2)
    await view.press({ text: en.close })
    assert.equal(lists, 3)
    assert.equal(view.find(trash), null)
    assert.equal(deletes, 1)
    assert.deepEqual(view.errors, [])
  } finally { Date.now = clock; await view.unmount() }
})

for (const retry of [false, true]) test('cancel refreshes a changed target on ' + (retry ? 'retry' : 'first attempt'), async () => {
  let lists = 0
  let attempts = 0
  const host = mockHost({ requests: { ...requests,
    'github.delete': input => {
      if (input.mode === 'preview') return { status: 'preview', target: input.target }
      attempts++
      if (retry && attempts === 1) return { status: 'unknown' }
      return { status: 'preview', target: { ...input.target, state: 'Available' }, message: msg.deleteChanged }
    },
    'github.list': () => {
      if (++lists === 1) return { value }
      return { value: { ...value, spaces: [{ ...value.spaces[0], state: 'Available' }] } }
    }
  } })
  const view = await mount(panel, { host, locale: 'en', persisted: { plugin: { autoCheckSeconds: '0' } } })
  try {
    await view.press({ text: en.fetch })
    assert.ok(view.find({ text: en.resumeConnect }))
    await view.press({ label: en.deleteLabel('cedar') })
    await view.press({ text: en.deleteAction })
    if (retry) await view.press({ text: en.tryAgain })
    assert.ok(view.find({ text: msg.deleteChanged.en }))
    assert.equal(lists, 1)
    await view.press({ text: en.cancel })
    assert.equal(lists, 2)
    assert.equal(view.find({ text: en.connect })?.disabled, false)
    assert.equal(attempts, retry ? 2 : 1)
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})
