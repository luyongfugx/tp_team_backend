import type { Prisma } from "@prisma/client"
import { createHash, createHmac, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto"
import { normalizePhotoCode, normalizeTaskID, object } from "./verificationReport"
import { completedVerificationProgress } from "./photoVerification"

export class ShareInputError extends Error {}
function requireInput(condition: unknown): asserts condition {
  if (!condition) throw new ShareInputError("Invalid share request")
}

export const clientSharePrefix = "client-share-"

export function verificationSource(id: unknown) {
  return typeof id === "string" && id.startsWith(clientSharePrefix) ? "client" : "server"
}

const maxBytes = 1024 * 1024
export async function readShareRequest(req: Request) {
  const type = req.headers.get("content-type") || ""
  requireInput(/^multipart\/form-data;/i.test(type) && req.body && Number(req.headers.get("content-length")) <= maxBytes)
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.length
    if (size > maxBytes) { await reader.cancel(); throw new ShareInputError() }
    chunks.push(value)
  }
  const form = await new Response(Buffer.concat(chunks), { headers: { "content-type": type } })
    .formData().catch(() => { throw new ShareInputError() })
  const file = form.get("image"), json = form.get("result")
  requireInput(file instanceof File && file.size > 0 && file.size <= 800 * 1024)
  requireInput(typeof json === "string" && Buffer.byteLength(json) <= 16384)
  const jpeg = Buffer.from(await file.arrayBuffer())
  const kid = req.headers.get("X-Verification-Kid") || ""
  const signature = req.headers.get("X-Verification-Signature") || ""
  requireInput(/^[1-9]\d{0,8}$/.test(kid) && /^[a-f0-9]{64}$/.test(signature))
  const key = Buffer.from(process.env[`VERIFICATION_AES_KEY_${kid}`] || "", "base64")
  requireInput(key.length === 32)
  const signingKey = hkdfSync("sha256", key, Buffer.alloc(0), "timeprint/verification-share/v1", 32)
  const digest = createHash("sha256").update(jpeg).digest("hex")
  const mac = createHmac("sha256", Buffer.from(signingKey)).update(kid + "\n" + digest + "\n" + json).digest()
  requireInput(timingSafeEqual(mac, Buffer.from(signature, "hex")))
  let input: unknown
  try { input = JSON.parse(json) } catch { throw new ShareInputError() }
  const data = object(input)
  const requestID = normalizeTaskID(data.requestID)
  const code = normalizePhotoCode(data.photoCode)
  requireInput(requestID && code && typeof data.verified === "boolean")
  const checks = object(data.checks)
  const readText = (value: unknown) => {
    requireInput(typeof value === "string" && value.length <= 512)
    return value.trim()
  }
  function field(value: unknown) {
    const item = object(value)
    requireInput(typeof item.verified === "boolean")
    const recognized = readText(item.recognized)
    const expected = readText(item.expected)
    requireInput(!item.verified || (recognized && expected))
    return { verified: item.verified, recognized, expected }
  }
  const time = field(checks.time), address = field(checks.address)
  const content = object(checks.content)
  const signal = content.localStatus
  requireInput(signal === undefined || (typeof signal === "string" && ["NO_SIGNAL", "REVIEW", "STRONG_SIGNAL", "INSUFFICIENT_AREA", "UNAVAILABLE"].includes(signal)))
  requireInput(typeof checks.code === "boolean" && (typeof content.verified === "boolean" || content.verified === null))
  requireInput(signal !== "STRONG_SIGNAL" || content.verified === false)
  const score = content.score
  requireInput(score === undefined || typeof score === "number" && score >= 0 && score <= 1)
  const errorCode = !checks.code ? "409" : !time.verified ? "412" : !address.verified ? "416" : content.verified === false ? "406" : null
  requireInput(data.verified === (errorCode === null))
  const result = {
    verified: data.verified, errorCode,
    photoCode: { recognized: code, matched: checks.code }, time, address,
    content: { supported: content.verified !== null, verified: content.verified,
      ...(score === undefined ? {} : { score }),
      ...(signal ? { localDetection: { status: signal, mode: "enforce" } } : {}),
      ...(signal === "STRONG_SIGNAL" ? { reason: "local_strong_signal" } : {}) },
  }
  return { jpeg, code, result, requestID, digest }
}

type Input = Awaited<ReturnType<typeof readShareRequest>>
function captureFields(record: Record<string, unknown>, code: string) {
  const c = object(record.captureRecord)
  requireInput(normalizePhotoCode(record.photoCode) === code && normalizePhotoCode(c.photoCode) === code)
  const keys = ["photoCode", "captureTime", "timestamp", "address", "latlng", "locationAccuracyMeters",
    "deviceModel", "os", "versionCode", "timezoneAbbreviation", "timezoneID", "captureSource", "countryCode", "coordinateSystem"]
  const safe: Record<string, string | number> = {}
  for (const k of keys) {
    const value = c[k]
    if (typeof value === "string" || typeof value === "number") safe[k] = value
  }
  return safe
}

export async function saveClientShare(input: Input, userID: string | null, deps: {
  lookup: (code: string) => Promise<Record<string, unknown> | null>
  upload: (key: string, bytes: Buffer) => Promise<string>
  find: (id: string) => Promise<{taskID: string} | null>
  insert: (row: Prisma.PhotoVerificationTaskUncheckedCreateInput) => Promise<{taskID: string}>
}) {
  const { requestID, code, digest, result, jpeg } = input
  const hash = createHash("sha256").update(JSON.stringify([userID, requestID, digest, result])).digest("hex")
  const id = clientSharePrefix + hash
  const previous = await deps.find(id)
  if (previous) return previous
  const record = await deps.lookup(code)
  if (!record) throw new ShareInputError("Capture not found")
  const captureRecord = captureFields(record, code)
  const imageObjectKey = `verify/client-share/${hash}.jpg`
  const imageUrl = await deps.upload(imageObjectKey, jpeg)
  const row: Prisma.PhotoVerificationTaskUncheckedCreateInput = {
    id, userID, taskID: randomUUID(), imageUrl, imageObjectKey, photoCode: code,
    status: "SUCCEEDED", verified: result.verified, errorCode: result.errorCode,
    result: { ...result, captureRecord }, verificationProgress: completedVerificationProgress(),
    completedAt: new Date(),
  }
  try { return await deps.insert(row) }
  catch (err) {
    const winner = await deps.find(id)
    if (winner) return winner
    throw err
  }
}
