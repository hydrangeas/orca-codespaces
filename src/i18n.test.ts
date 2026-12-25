import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { sample } from './list'
import { legacySummary, msg, preflightError, sessionError } from './messages'
import { en, ja, languageOf } from './ui'

const requests = {
  'github.check': { value: {
    account: { id: 17, login: 'demo' }, scope: 'present' as const, others: [], ssh: true, api: '1.10'
  } },
  'github.list': { value: sample() },
  'tunnel.overview': { configured: [], trusted: [], routes: [], session: null, unavailable: false },
}
const japanese = /[ぁ-んァ-ヶ一-龠]/

test('only the Japanese language tag selects Japanese', () => {
  for (const locale of ['ja', 'ja-JP', 'JA-jp', 'ja-Jpan-JP']) assert.equal(languageOf(locale), 'ja')
  for (const locale of ['en', 'en-US', 'fr', 'zh-Hans', 'jaunty', '', undefined]) assert.equal(languageOf(locale), 'en')
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ja).sort())
  assert.ok(!japanese.test(JSON.stringify(en)))
  for (const { en, ja } of Object.values(msg)) {
    assert.ok(en && !japanese.test(en))
    assert.ok(japanese.test(ja))
  }
})

for (const locale of ['ja', 'ja-JP', 'en-GB', 'ko-KR']) test('Orca locale ' + locale + ' controls the panel and worker errors', async () => {
  const isJapanese = locale.startsWith('ja')
  const t = isJapanese ? ja : en
  const host = mockHost({ requests: { ...requests, 'github.requests': { error: msg.requestsFailed } } })
  const view = await mount(panel, { host, locale })
  try {
    assert.ok(view.find({ text: t.intro }))
    await view.press({ text: isJapanese ? 'GitHub から取得' : 'Fetch from GitHub' })
    assert.ok(view.find({ label: t.search }))
    await view.press({ text: t.fetchRequests })
    assert.ok(view.find({ text: isJapanese ? msg.requestsFailed.ja : msg.requestsFailed.en }))
    await view.press({ label: t.accountSettings })
    assert.ok(view.find({ text: t.forget }))
    assert.equal(japanese.test(JSON.stringify(view.tree())), isJapanese)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally { await view.unmount() }
})

test('old saved filters and a cached list survive a language change', async () => {
  const host = mockHost({ requests })
  const first = await mount(panel, { host, locale: 'ja-JP' })
  await first.press({ text: ja.fetch })
  const { plugin } = first.persisted
  await first.unmount()
  const view = await mount(panel, { host, locale: 'fr-FR', persisted: { plugin: { ...plugin, filter: '要確認' } } })
  try {
    assert.ok(view.find({ label: 'cedar' }))
    assert.equal(view.find({ label: 'maple' }), null)
    assert.match(JSON.stringify(view.tree()), /Unpushed changes/)
    assert.ok(!japanese.test(JSON.stringify(view.tree())))
    await view.select({ type: 'Tabs' }, 'running')
    assert.ok(view.find({ label: 'maple' }))
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('English fallback renders login actions, warnings and old connections from structured status', async () => {
  const host = mockHost({ requests: {
    ...requests,
    'review.session': {
      phase: 'ready', sessionId: 'current', text: 'demo-pr-24', pr: 'orchard/api#24', alias: 'orca-cs-17-1',
      agents: { codex: 'download', claude: 'existing' }, auth: { codex: 'out', claude: 'in' }, warning: msg.switchFailed
    },
    'review.desktop': {
      message: legacySummary(0, 1, []),
      items: [{ label: '', branch: 'fix/session', hostId: 'runtime:old', projectId: 'old', hidden: false }]
    }
  } })
  const view = await mount(panel, { host, locale: 'es', persisted: { plugin: { accountId: 17 } } })
  try {
    assert.ok(view.find({ text: 'Codex: download failed' }))
    assert.ok(view.find({ text: 'codex login --device-auth' }))
    assert.equal(view.find({ text: 'claude auth login' }), null)
    assert.ok(view.find({ text: msg.switchFailed.en }))
    await view.toggle({ label: en.connectionDetails })
    await view.press({ text: 'Clean up old connections' })
    assert.ok(view.find({ text: 'Visibility changes: 1' }))
    assert.ok(view.find({ text: 'Unregistered · old · fix/session' }))
    assert.ok(!japanese.test(JSON.stringify(view.tree())))
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('dynamic messages keep their arguments and punctuation in both languages', () => {
  assert.equal(ja.updated('12:34:56', 2), '最終更新 12:34:56 · 2 件')
  assert.equal(ja.requestCount(11, 10), 'レビュー依頼 11 件 · 更新日時順（上位 10 件）')
  assert.equal(en.updated('12:34:56', 1), 'Updated 12:34:56 · 1 Codespace')
  assert.equal(ja.commands.alias.copy, 'ホスト名をコピー')
  assert.equal(ja.createWarning('demo', 'owner/repo').startsWith('@demo で owner/repo の'), true)
  const result = sessionError(msg.checkingPr, msg.operationFailed)
  assert.equal(result.ja, 'PR と既存の環境を確認中 · 処理に失敗しました。GitHub で稼働状況を確認してください。')
  assert.ok(!japanese.test(result.en))
  assert.match(preflightError(msg.cliInit).en, /No Codespace was created or resumed/)
})

test('English creation prompts keep the account and repository in the right order', async () => {
  const host = mockHost({ requests })
  const view = await mount(panel, { host, locale: 'en' })
  try {
    await view.press({ text: 'Fetch from GitHub' })
    await view.type({ label: 'Search' }, 'team/web')
    await view.press({ text: 'Prepare Codespace for team/web' })
    assert.ok(view.find({ text: en.createWarning('demo', 'team/web') }))
    await view.press({ text: 'Cancel' })
    assert.ok(!japanese.test(JSON.stringify(view.tree())))
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('closing a session hides Cancel independently of the localized progress label', async () => {
  const host = mockHost({ requests: {
    ...requests,
    'review.session': { phase: 'busy', ending: true, text: msg.checkingStop }
  } })
  const view = await mount(panel, { host, locale: 'de', persisted: { plugin: { accountId: 17 } } })
  try {
    assert.ok(view.find({ label: 'Checking for shutdown' }))
    assert.equal(view.find({ text: 'Cancel' }), null)
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

for (const t of [en, ja]) test('unlink only after confirming the listed paths in ' + t.connectionDetails, async () => {
  const calls: unknown[] = []
  const host = mockHost({ requests: {
    ...requests,
    'review.session': () => ({
      phase: 'ready', sessionId: 'current', text: 'demo-pr-24', pr: 'orchard/api#24', alias: 'orca-cs-17-1',
      links: calls.length ? [] : ['claude'], auth: { codex: 'out', claude: 'in' }
    }),
    'review.desktop': input => {
      calls.push(input)
      return { message: msg.linksRemoved }
    }
  } })
  const view = await mount(panel, { host, locale: t === ja ? 'ja' : 'en', persisted: { plugin: { accountId: 17 } } })
  try {
    await view.toggle({ label: t.connectionDetails })
    await view.press({ text: t.unlink })
    assert.ok(view.find({ text: t.unlinkInfo('~/.local/bin/claude') }))
    await view.press({ text: t.cancel })
    assert.deepEqual(calls, [])
    await view.press({ text: t.unlink })
    await view.toggle({ label: t.connectionDetails })
    await view.toggle({ label: t.connectionDetails })
    assert.equal(view.find({ text: t.unlinkConfirm }), null)
    await view.press({ text: t.unlink })
    await view.press({ text: t.unlinkConfirm })
    assert.deepEqual(calls, [{ action: 'unlink', sessionId: 'current', confirmed: true }])
    assert.equal(view.find({ text: t.unlink }), null)
    assert.ok(view.find({ text: t === ja ? msg.linksRemoved.ja : msg.linksRemoved.en }))
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})

test('a lost unlink reply prompts a manual check and refreshes the offered links', async () => {
  let sent = 0
  const host = mockHost({ requests: {
    ...requests,
    'review.session': () => ({
      phase: 'ready', sessionId: 'current', text: 'demo-pr-24', links: sent ? [] : ['codex', 'claude']
    }),
    'review.desktop': () => { sent++; throw Error('timeout') }
  } })
  const view = await mount(panel, { host, locale: 'en', persisted: { plugin: { accountId: 17 } } })
  try {
    await view.toggle({ label: en.connectionDetails })
    await view.press({ text: en.unlink })
    assert.ok(view.find({ text: en.unlinkInfo('~/.local/bin/codex, ~/.local/bin/claude') }))
    await view.press({ text: en.unlinkConfirm })
    assert.equal(sent, 1)
    assert.ok(view.find({ text: msg.unlinkUnknown.en }))
    assert.equal(view.find({ text: en.unlink }), null)
    assert.deepEqual(view.errors, [])
  } finally { await view.unmount() }
})
