import assert from "node:assert/strict"
import { test, after, beforeEach } from "node:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const directory = await mkdtemp(join(tmpdir(), "photo-code-routes-"))
process.env.PERFORMANCE_LOG_FILE = join(directory, "performance.log")
process.env.PHOTO_CODE_BODY_TIMEOUT_MS = "150"
process.env.PHOTO_CODE_MAX_BATCH_SIZE = "100"
process.env.PHOTO_CODE_DEFAULT_BATCH_SIZE = "10"
process.env.PERFORMANCE_LOG_ENABLED = "1"
delete process.env.AUTH_AUDIT_KEY_FILE
delete process.env.ERROR_LOG_FILE
const { flushPerformance } = require("../lib/apiPerformance.ts")

// Load the actual routes, including authentication and timings, against an
// isolated in-memory Prisma delegate. No network or production credentials.
const writes = [], reads = [], lookups = []
const codes = {}, tasks = {}
globalThis.prisma = {
  session: { findUnique: async () => ({
    user: { id: "owner" }, expiresAt: new Date("9999-12-31T23:59:59.999Z"),
  }) },
  photoCode: codes, photoVerificationTask: tasks,
}
const issue = require("../app/api/photoCode/gen/route.ts").POST
const status = require("../app/api/photoCode/verify/task/status/route.ts").POST
const headers = { authorization: "Bearer synthetic-token" }
function req(body, options = {}, query = "") {
  return new Request("http://localhost/api/" + query, {
    method: "POST", headers, body, duplex: "half", ...options,
  })
}
beforeEach(() => {
  writes.length = reads.length = lookups.length = 0
  codes.createMany = async args => {
    writes.push(args)
    return { count: args.data.length }
  }
  codes.findMany = async args => {
    reads.push(args)
    return []
  }
  tasks.findFirst = async args => {
    lookups.push(args)
    return { taskID: args.where.taskID, status: "PROCESSING", userID: "private" }
  }
})
after(async () => {
  await flushPerformance()
  await rm(directory, { recursive: true, force: true })
})
test("normal issue returns the exact inserted batch without a read", async () => {
  const r = await issue(req('{"device_id":"android","count":3}', {}, "?count=7"))
  assert.equal(r.status, 200)
  const body = await r.json()
  assert.equal(body.count, 3)
  assert.equal(writes.length, 1)
  assert.equal(writes[0].skipDuplicates, true)
  assert.deepEqual(body.antiFakeCodes, writes[0].data.map(x => x.code))
  assert.ok(writes[0].data.every(x => x.userID === "owner" && x.deviceID === "android"
    && x.batchID === writes[0].data[0].batchID && x.expiresAt.toISOString() === body.expiresAt))
  assert.equal(reads.length, 0)
})
test("default object, query-only count and maximum remain supported", async () => {
  assert.equal((await (await issue(req("{}"))).json()).count, 10)
  assert.equal((await (await issue(req(undefined, {}, "?count=2"))).json()).count, 2)
  assert.equal((await (await issue(req('{"count":"5000"}'))).json()).count, 100)
  assert.equal((await issue(req("{}", {headers:{}}))).status, 401)
  assert.equal(writes.length, 3)
})
test("concurrent requests have separate batches", async () => {
  const results = await Promise.all(Array.from({ length: 20 }, () => issue(req('{"count":5}'))))
  const batches = await Promise.all(results.map(r => r.json()))
  assert.equal(new Set(writes.map(x => x.data[0].batchID)).size, 20)
  assert.equal(new Set(batches.flatMap(b => b.antiFakeCodes)).size, 100)
  assert.equal(reads.length, 0)
})
test("skipped codes are replenished and only persisted codes returned", async () => {
  const stored = []
  codes.createMany = async args => {
    writes.push(args)
    const accepted = writes.length === 1 ? args.data.slice(1) : args.data
    stored.push(...accepted)
    return { count: accepted.length }
  }
  codes.findMany = async args => { reads.push(args); return stored }
  const r = await issue(req('{"count":4,"length":13}'))
  assert.equal(r.status, 200)
  assert.deepEqual(writes.map(x => x.data.length), [4, 1])
  assert.ok(writes.every(batch => batch.data.every(row => row.code.length === 13)))
  assert.equal(reads.length, 1)
  assert.deepEqual(reads[0].where, { batchID: stored[0].batchID, userID: "owner" })
  assert.ok(stored.every(x => x.batchID === stored[0].batchID))
  assert.deepEqual((await r.json()).antiFakeCodes, stored.map(x => x.code))
})
test("bounded retries never issue an incomplete batch", async () => {
  codes.createMany = async args => { writes.push(args); return { count: 0 } }
  assert.equal((await issue(req('{"count":1}'))).status, 500)
  assert.equal(writes.length, 5)
  assert.equal(reads.length, 0)
})
test("aborting during a database call prevents more inserts or readback", async () => {
  const controller = new AbortController()
  codes.createMany = async args => { writes.push(args); controller.abort(); return {count: 1} }
  assert.equal((await issue(req('{"count":2}', {signal:controller.signal}))).status, 499)
  assert.equal(writes.length, 1)
  assert.equal(reads.length, 0)
})
test("invalid, truncated, oversized or reset bodies never issue or query codes", async () => {
  for (const handler of [issue, status]) {
    for (const value of [undefined, "", " ", "{", "null", "[]", "false", new Uint8Array([255])]) {
      assert.equal((await handler(req(value))).status, 400)
    }
    assert.equal((await handler(req("{", {}, "?count=1"))).status, 400)
    assert.equal((await handler(req("{}", {headers:{...headers, "content-length":"3"}}))).status, 400)
    assert.equal((await handler(req(" ".repeat(17000)))).status, 413)
    assert.equal((await handler(req("{}", {headers:{...headers, "content-length":"50000"}}))).status, 413)
    const reset = new ReadableStream({ start(c) { c.error(Object.assign(new Error("aborted"), {code:"ECONNRESET"})) } })
    assert.equal((await handler(req(reset))).status, 499)
  }
  for (const count of [null, 0, -1, 1.5, [], true, "invalid"]) {
    assert.equal((await issue(req(JSON.stringify({ count })))).status, 400)
  }
  assert.equal(writes.length + lookups.length, 0)
})
test("stalled and disconnected uploads stop reading and log only diagnostics", async () => {
  for (const handler of [issue, status]) {
    for (const abort of [false, true]) {
      const controller = new AbortController()
      let cancelled = false
      const stream = new ReadableStream({
        start(c) { c.enqueue(Buffer.from('{"sensitive-field":')) },
        cancel() { cancelled = true; return new Promise(() => {}) },
      })
      const response = handler(req(stream, {signal: controller.signal}))
      if (abort) setTimeout(() => controller.abort(), 15)
      assert.equal((await response).status, abort ? 499 : 408)
      assert.equal(cancelled, true)
      await flushPerformance()
      const text = await readFile(process.env.PERFORMANCE_LOG_FILE, "utf8")
      assert.doesNotMatch(text, /sensitive-field|synthetic-token/)
      const row = JSON.parse(text.trim().split("\n").at(-1))
      assert.equal(row.failureReason, abort ? "disconnected" : "body_timeout")
      assert.equal(row.lastStage, "body")
      assert.equal(row.bodyBytes, 19)
      assert.equal(row.sampleRate, 1)
      assert.ok(row.timing.body > 0)
    }
  }
  assert.equal(writes.length + lookups.length, 0)
})
test("public task status accepts chunked JSON, hides owner and validates taskID", async () => {
  const stream = new ReadableStream({ start(c) {
    c.enqueue(Buffer.from('{"task'))
    c.enqueue(Buffer.from('ID":" test "}'))
    c.close()
  } })
  const r = await status(req(stream, {headers:{}}))
  assert.equal(r.status, 200)
  assert.deepEqual(await r.json(), {taskID:"test", status:"PROCESSING"})
  assert.equal((await status(req("{}"))).status, 400)
  assert.deepEqual(lookups, [{where:{taskID:"test"}}])
})

test("length is per batch, independent of count and defaults to 12", async () => {
  for (const [body, query, length, count] of [
    ['{"count":2,"length":13}', "?length=14", 13, 2],
    [undefined, "?length=13", 13, 10],
    ["{}", "?length=14&count=3", 14, 3],
    ['{"length":"12"}', "", 12, 10],
    ['{"count":1}', "", 12, 1],
  ]) {
    const response = await issue(req(body, {}, query))
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.equal(data.count, count)
    assert.equal(data.antiFakeCodes.length, count)
    assert.ok(data.antiFakeCodes.every(c => c.length === length && /^[9ABFIKMNOPRSTUWXYZ]+$/.test(c)))
    assert.deepEqual(data.antiFakeCodes, writes.at(-1).data.map(row => row.code))
  }
  assert.equal(reads.length, 0)
})

test("invalid lengths never generate a default or truncated batch", async () => {
  for (const length of [null, true, [], {}, 0, 11, 15, 13.5, "13x", "", "1e1", "013"]) {
    assert.equal((await issue(req(JSON.stringify({ length }), {}, "?length=13"))).status, 400)
  }
  for (const query of ["?length=", "?length=15", "?length=12.5"]) {
    assert.equal((await issue(req(undefined, {}, query))).status, 400)
  }
  assert.equal(writes.length + reads.length, 0)
})
