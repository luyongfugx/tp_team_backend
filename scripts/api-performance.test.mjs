import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { flushPerformance, timedRoute, samplingRate } from "../lib/apiPerformance.ts"

test("fast samples, slow requests and business errors", () => {
  assert.equal(samplingRate(200, 499), 0.05)
  assert.equal(samplingRate(200, 500), 1)
  assert.equal(samplingRate(401, 2), 1)
  assert.equal(samplingRate(200, 3, 400), 1)
})
test("concurrent request timings are independent and log failures do not break responses", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tp-perf-"))
  const file = join(dir, "perf.log")
  process.env.PERFORMANCE_LOG_FILE = file
  const handler = timedRoute("/api/feed/list", async (req, perf) => {
    perf.fields.groupID = req.headers.get("group")
    perf.stage("auth")
    perf.stage("deduplicate")
    await perf.measure("deduplicateOss", Promise.resolve(1))
    await perf.measure("deduplicateMedia", Promise.resolve(2))
    await perf.concurrent("example", Promise.resolve(1))
    return new Response("original", {status:403})
  })
  try {
    const requests = Array.from({length:12}, (_, i) => new Request("http://localhost/?secret=notlogged", {headers:{group:"group"+i, authorization:"notlogged"}}))
    const results = await Promise.all(requests.map(handler))
    assert.ok(results.every(response => response.status === 403))
    await flushPerformance()
    const text = await readFile(file, "utf8")
    assert.ok(!text.includes("notlogged"))
    const rows = text.trim().split("\n").map(line=>JSON.parse(line))
    assert.equal(new Set(rows.map(row=>row.groupID)).size, 12)
    assert.equal(new Set(rows.map(row=>row.requestID)).size, 12)
    assert.ok(rows.every(row => row.timing.auth >= 0 && row.parallel.example >= 0))
    assert.ok(rows.every(({timing}) => timing.deduplicate >= 0 &&
      timing.deduplicateOss >= 0 && timing.deduplicateMedia >= 0))
    process.env.PERFORMANCE_LOG_FILE = dir
    assert.equal(await (await handler(requests[0])).text(),"original")
    await flushPerformance()
  } finally {
    delete process.env.PERFORMANCE_LOG_FILE
    await rm(dir,{recursive:true,force:true})
  }
})
