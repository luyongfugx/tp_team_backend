import assert from 'node:assert/strict'
import test from 'node:test'
import { simulate } from '../scripts/simulate.mjs'

test('refuses invalid workload sizes before startup', async () => {
  for (const args of [{ size: 51 }, { size: 0 }, { rps: -1 }, { seconds: 1.2 }, { rps: 500, seconds: 1800, size: 50 }]) {
    await assert.rejects(simulate(args), /must be an integer|Limit one simulation/)
  }
})

for (const size of [3, 30, 50]) {
  test('isolated gzip upload, replay and concurrent report with ' + size + ' events', { timeout: 30000 }, async () => {
    const result = await simulate({ rps: 6, seconds: 1, size })
    assert.equal(result.acceptedEvents, 6 * size)
    assert.equal(result.replayDuplicates, 2 * size)
    assert.equal(result.failedBatches + result.failedReports + result.unsentBatches, 0)
    assert.equal(result.verifiedCounts, true)
    assert.ok(result.reports >= 1)
    assert.ok(result.httpMs.p95 >= result.httpMs.p50)
    assert.ok(result.dbBytesAfterClose > 0)
    assert.ok(result.walBytesAfterClose >= 0)
    assert.ok(result.dbLogicalBytes > 0)
    assert.equal(result.storedEvents, result.acceptedEvents)
  })
}
