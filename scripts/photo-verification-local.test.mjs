import assert from 'node:assert/strict'
import { test } from 'node:test'
import { localDetails, localSummary } from '../lib/photo-verification-local.ts'

const local = {
  mode: 'observe', status: 'STRONG_SIGNAL', profile: 'legacy',
  window: { x: 24, y: 360, size: 25, validPixels: 625 }, windows: 1067,
  changedRatio: .3728, ssimLoss: .948152, addedEdgeRatio: .2784, removedEdgeRatio: 0,
  largestConnectedArea: 258, noiseP90: 7, pixelThreshold: 32,
}
const task = {
  verified: true, content: { verified: true, score: .830555, threshold: .78, localDetection: local },
  timings: { steps: [{ name: 'verify.content', durationMs: 45 }, { name: 'verify.local_content', durationMs: 3.8 }] },
}

test('observation and final decision remain independent, list contains only summary', () => {
  for (const verified of [true, false]) {
    assert.deepEqual(localSummary({ ...task, verified }), { status: 'STRONG_SIGNAL', observing: true })
  }
  const data = localDetails(task)
  assert.equal(data.duration, 3.8)
  assert.equal(data.score, .830555)
  assert.equal(data.threshold, .78)
  assert.equal(data.removed, 0)
  assert.equal(data.connected, 258)
  assert.deepEqual(data.region, { x: 24, y: 360, size: 25, valid: 625 })
})

test('missing or malformed historical observations are not clean results', () => {
  for (const result of [null, {}, { content: [] }, { content: { localDetection: { status: 'UNKNOWN' } } }]) {
    assert.equal(localSummary(result), null)
    assert.equal(localDetails(result), null)
  }
})

test('keeps distinct detection states, rejects invalid regions and missing metrics', () => {
  for (const status of ['NO_SIGNAL', 'REVIEW', 'INSUFFICIENT_AREA', 'UNAVAILABLE']) {
    const data = localDetails({ content: { localDetection: { status, window: { x: 390, y: 0, size: 25 } } } })
    assert.equal(data.status, status)
    assert.equal(data.observing, false)
    assert.equal(data.region, null)
    assert.equal(data.duration, null)
    assert.equal(data.changed, null)
  }
})
