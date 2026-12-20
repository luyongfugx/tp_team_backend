import assert from "node:assert/strict"
import test from "node:test"
import { readCpuTotals, loadSample } from "../lib/feedBackfillLoad.ts"

test("backfill pauses on either threshold and can resume after recovery", () => {
  const before = readCpuTotals("cpu  10 0 10 70 10 0 0 0 5 0")
  assert.equal(before.total, 100)
  assert.equal(loadSample(before, { total: 200, wait: 30 }, 1).pause, true)
  assert.equal(loadSample(before, { total: 200, wait: 10 }, 20).pause, true)
  assert.equal(loadSample(before, { total: 200, wait: 29 }, 19).pause, false)
  assert.throws(() => loadSample(before, before, 2))
  assert.throws(() => loadSample(before, { total: 200, wait: 10 }, NaN))
  assert.throws(() => readCpuTotals("cpu0 1 2"))
})

import { nextBatch } from "../lib/feedBackfillLoad.ts"

test("ramp in 100-row increments, cap at 600 and reset on pressure", () => {
  const idle = { ioWait: 1, threads: 2 }
  let state = { size: 100, stable: 0 }
  for (let i = 0; i < 140; i++) {
    assert.equal(state.size, Math.min(600, 100 + 100 * Math.floor(i / 20)))
    state = nextBatch(state.size, state.stable, idle, false)
  }
  assert.equal(nextBatch(600, 10, idle, true).size, 100)
  assert.equal(nextBatch(600, 10, { ...idle, threads: 10 }, false).size, 100)
})
