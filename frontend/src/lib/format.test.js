import test from 'node:test'
import assert from 'node:assert/strict'
import { fmtDuration, timeAgo, visibleHours } from './format.js'

test('durations read naturally', () => {
  assert.equal(fmtDuration(null), '-')
  assert.equal(fmtDuration(0), '<1 min')
  assert.equal(fmtDuration(59), '59 min')
  assert.equal(fmtDuration(60), '1 h')
  assert.equal(fmtDuration(65), '1 h 05 m')
  assert.equal(fmtDuration(300), '5 h')
})

test('time ago', () => {
  const now = Date.parse('2026-10-05T10:00:00Z')
  assert.equal(timeAgo('2026-10-05T09:59:50Z', now), 'just now')
  assert.equal(timeAgo('2026-10-05T09:30:00Z', now), '30 min ago')
  assert.equal(timeAgo('2026-10-05T07:00:00Z', now), '3 h ago')
  assert.equal(timeAgo('2026-10-03T10:00:00Z', now), '2 d ago')
  assert.equal(timeAgo('2026-10-05T10:05:00Z', now), 'just now') // a clock slightly ahead never shows negative time
})

test('chart range', () => {
  const none = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0 }))
  assert.deepEqual(visibleHours(none), { from: 8, to: 18 })
  const wide = none.map((h) => ({ ...h, count: h.hour === 6 || h.hour === 21 ? 2 : 0 }))
  assert.deepEqual(visibleHours(wide), { from: 6, to: 21 })
})
