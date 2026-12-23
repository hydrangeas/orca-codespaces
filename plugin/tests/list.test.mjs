// Run with Node.js 24: node --test tests/list.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { counts, groups, rows, sample } from '../src/list.ts'

test('counts unique environments independently of search and warning count', () => {
  const data = sample()
  data.spaces.push({ ...data.spaces[0] })
  const items = rows(data)
  assert.deepEqual(counts(items), { 全件: 3, 稼働中: 1, 要確認: 1 })
  const api = groups(items, ' API ', '全件').get('orchard')
  assert.deepEqual(api.map(item => item.name), ['cedar', 'maple'])
  assert.equal(groups(items, '#24', '稼働中').get('orchard').length, 1)
  assert.equal(groups(items, 'fix/session', '要確認').get('orchard')[0].reasons.length, 2)
  assert.equal(groups(items, 'dune', '全件').get('harbor')[0].id, 3)
  assert.equal(groups(items, 'missing', '全件').size, 0)
})

test('includes exactly six hours and keeps missing retention unknown', () => {
  const data = sample()
  assert.equal(data.now, '2026-12-19T03:00:00Z')
  const stopped = data.spaces[2]
  assert.equal(stopped.expiresAt, undefined)
  stopped.expiresAt = '2026-12-19T09:00:00Z'
  assert.equal(counts(rows(data)).要確認, 2)
  stopped.expiresAt = '2026-12-19T09:01:00Z'
  assert.equal(counts(rows(data)).要確認, 1)
})

test('keeps distinct IDs across a larger list', () => {
  const data = sample()
  data.spaces = Array.from({ length: 35 }, (_, id) => ({ ...data.spaces[1], id, name: 'demo-' + id }))
  assert.equal(counts(rows(data)).全件, 35)
  assert.equal(groups(rows(data), 'demo-34', '全件').get('orchard')[0].id, 34)
})
