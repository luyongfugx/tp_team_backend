import assert from "node:assert/strict"
import { test } from "node:test"
import { createHash, createHmac, hkdfSync, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import sharp from "sharp"
import * as share from "../lib/clientVerificationShare"
import { verificationReport } from "../lib/verificationReport"
import type { Prisma } from "@prisma/client"

const key = Buffer.alloc(32, 42)
process.env.VERIFICATION_AES_KEY_77 = key.toString("base64")
const code = "ABCD12345678"
const field = { verified: true, expected: "test", recognized: "test" }
const checks = { code: true, time: field, address: field, content: { verified: true } }
const result = { requestID: randomUUID(), photoCode: code, verified: true, checks, verificationSource: "server" }
const jpeg = sharp({ create: { width: 20, height: 20, channels: 3, background: "red" } }).withMetadata().jpeg().toBuffer()
async function request(value: unknown, bytes?: Buffer, corrupt = false) {
  const photo = bytes ?? await jpeg
  const json = JSON.stringify(value)
  const digest = createHash("sha256").update(photo).digest("hex")
  const signingKey = Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "timeprint/verification-share/v1", 32))
  const mac = createHmac("sha256", signingKey).update("77\n" + digest + "\n" + json).digest("hex")
  const body = new FormData()
  body.set("image", new Blob([new Uint8Array(photo)]), "image.jpg")
  body.set("result", json)
  return new Request("https://example.test/api/photoCode/verify/share", {
    method: "POST", body, headers: { "X-Verification-Kid": "77", "X-Verification-Signature": corrupt ? "0".repeat(64) : mac },
  })
}

function fixture() {
  type Row = Prisma.PhotoVerificationTaskUncheckedCreateInput
  const rows = new Map<string, Row>()
  const images: Buffer[] = []
  const deps = {
    ...share, sharp, requireUser: async () => null,
    badFor: () => ({ status: 400 }), serverError: () => ({ status: 500 }),
    ok: (data: unknown) => ({ status: 200, data }),
    fetchTrustedPhotoRecord: async (photoCode: string) => photoCode === code
      ? { photoCode, captureRecord: { photoCode, address: "test", deviceID: "private" } } : null,
    uploadVerificationImage: async (key: string, bytes: Buffer) => { images.push(bytes); return key },
    prisma: { photoVerificationTask: {
      findUnique: async ({ where }: { where: { id: string } }) => rows.get(where.id),
      create: async ({ data }: { data: Row }) => { rows.set(data.id!, data); return data },
    } },
  }
  const post = loadHandler("app/api/photoCode/verify/share/route.ts", "POST", deps)
  return { post, rows, images }
}

test("share uses existing report, strips metadata, keeps source internal and deduplicates retries", async () => {
  const { post, rows, images } = fixture()
  const first = await post(await request(result))
  assert.equal(first.status, 200)
  assert.deepEqual(await post(await request(result)), first)
  assert.equal(images.length, 1)
  assert.equal((await sharp(images[0]).metadata()).exif, undefined)
  const [row] = rows.values()
  assert.equal(first.data.shareUrl, "https://h5.timeprint.net/verify/" + row.taskID)
  assert.equal(share.verificationSource(row.id), "client")
  assert.equal(share.verificationSource("legacy"), "server")
  assert.doesNotMatch(JSON.stringify(row.result), /private|verificationSource/)
  assert.equal(verificationReport(row).state, "passed")
  for (const verified of [false, null]) {
    const content = verified === false ? { verified, localStatus: "STRONG_SIGNAL" } : { verified }
    const response = await post(await request({ ...result, verified: verified === null, checks: { ...checks, content } }))
    assert.equal(response.status, 200)
    const item = [...rows.values()].find(r => r.taskID === response.data.taskID)
    assert.equal(verificationReport(item).state, verified === false ? "mismatch" : "partial")
  }
  assert.equal(rows.size, 3)
})

test("reject invalid signatures, non JPEG, unknown codes, oversized and inconsistent results before upload", async () => {
  const { post, images, rows } = fixture()
  for (const req of [
    await request(result, undefined, true), await request(result, Buffer.from("bad")),
    await request({ ...result, photoCode: "CCCC12345678" }), await request(result, Buffer.alloc(1024 * 1024)),
    await request({ ...result, verified: false }),
    await request({ ...result, checks: { ...checks, content: { verified: true, localStatus: "STRONG_SIGNAL" } } }),
  ]) assert.equal((await post(req)).status, 400)
  assert.equal(images.length, 0)
  assert.equal(rows.size, 0)
})

function loadHandler(path: string, name: string, deps: Record<string, unknown>) {
  const source = readFileSync(path, "utf8").replace(/^import .*$/gm, "").replace(/^export /gm, "")
  return new Function(...Object.keys(deps), stripTypeScriptTypes(source) + "\nreturn " + name)(...Object.values(deps))
}

test("admin list and detail use internal source and read the matching client snapshot", async () => {
  const client = { id: share.clientSharePrefix + "abc", taskID: randomUUID(), photoCode: code, result: { verified: false } }
  const reads: string[] = []
  const deps = {
    ...share, requireUser: async () => ({}), isSuperAdmin: () => true,
    ok: (data: unknown) => data, jsonSafe: (data: unknown) => data,
    localSummary: () => null, recognitionTotalMs: () => null, verificationFailureAnalysis: () => null,
    safeReadPhotoJSON: async (key: string) => { reads.push(key); return {} },
    signedVerificationImageURL: () => "test",
    prisma: { photoVerificationTask: {
      count: async () => 2, findUnique: async () => client,
      findMany: async ({ select }: { select: { id: boolean } }) => {
        assert.equal(select.id, true)
        return [client, { id: "old", result: {} }]
      },
    } },
  }
  const req = new Request("https://example.test")
  const base = "app/api/admin/photo-verifications/"
  const list = await loadHandler(base + "route.ts", "GET", deps)(req)
  assert.equal(list.tasks[0].verificationSource, "client")
  assert.equal(list.tasks[1].verificationSource, "server")
  const detail = await loadHandler(base + "[taskID]/route.ts", "GET", deps)(req, { params: { taskID: client.taskID } })
  assert.equal(detail.task.verificationSource, "client")
  assert.deepEqual(detail.verifyJSON.document, client.result)
  assert.equal(reads.length, 1)
  assert.ok(reads[0].endsWith(code + ".json"))
})

test("legacy links exclude client submissions", async () => {
  const taskID = randomUUID()
  const legacy = loadHandler("lib/publicVerificationReport.ts", "legacyReportTaskID", {
    ...share, normalizePhotoCode: () => code, normalizeTaskID: String, text: String,
    prisma: { photoVerificationTask: { findFirst: async ({ where }: { where: unknown }) => {
      assert.deepEqual(where, { photoCode: code, status: "SUCCEEDED", NOT: { id: { startsWith: share.clientSharePrefix } } })
      return { taskID }
    } } },
  })
  assert.equal(await legacy(code), taskID)
})
