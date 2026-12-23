import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { sample } from './list'

test('repository setup respects hidden environments and requires a separate confirmation', async () => {
  const account = { id: 17, login: 'demo' }
  let submissions = 0
  const host = mockHost({ requests: {
    'github.check': { value: { account, scope: 'present' as const, others: [], ssh: true, api: '1.10' } },
    'github.list': { value: sample() },
    'tunnel.overview': { configured: [], trusted: [], routes: [], session: null, unavailable: false },
    'github.provision': request => {
      submissions++
      assert.deepEqual(request, { account, repository: 'team/web', confirmed: true })
      return { status: 'submitted' as const }
    }
  } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press({ text: 'GitHub から取得' })
    await view.select({ type: 'Tabs' }, 'running')
    await view.type({ label: '検索' }, 'Harbor/Web')
    assert.equal(view.find({ text: 'harbor/web の環境を準備' }), null)
    await view.press({ text: '既存の環境をすべて表示' })
    assert.ok(view.find({ label: 'dune' }))
    await view.type({ label: '検索' }, 'Team/Web', { replace: true })
    const prepare = { text: 'team/web の環境を準備' }
    assert.equal(view.valueOf({ label: "検索" }), "Team/Web")
    await view.press(prepare)
    await view.press({ text: 'キャンセル' })
    assert.equal(submissions, 0)
    await view.press(prepare)
    await view.press({ text: '新規作成する' })
    assert.equal(submissions, 1)
    await view.press({ label: '更新' })
    assert.equal(view.find(prepare), null)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.warnings, [])
  } finally { await view.unmount() }
})
