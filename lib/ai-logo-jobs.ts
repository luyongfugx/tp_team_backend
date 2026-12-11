import { createHash, randomUUID } from "node:crypto"
import { prisma } from "./prisma"
import { uploadLogoAsset, recoverLogoAsset, signedLogoAsset, deleteLogoAsset, assertLogoStorageConfigured } from "./ai-logo-cos"
import { generateLogo, LogoError, parseLogoInput } from "./logo-generation"

const RETENTION_MS = 7 * 86400000
const LEASE_MS = 300000
export const MAX_JOB_BYTES = 256 * 1024
export const digest = (value: string) => createHash("sha256").update(value).digest("hex")

export function ownerHash(req: Request) {
  const token = req.headers.get("X-Logo-Owner") ?? ""
  if (!/^[a-f0-9]{64}$/.test(token)) throw new LogoError("INVALID_OWNER", "Invalid task owner", 401)
  return digest(token)
}
export function jobID(value: unknown): string {
  if (typeof value !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) throw new LogoError("INVALID_INPUT", "Invalid request ID", 400)
  return value.toLowerCase()
}
export async function readJobInput(req: Request) {
  if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") throw new LogoError("INVALID_INPUT", "JSON required", 415)
  const reader = req.body?.getReader()
  if (!reader) throw new LogoError("INVALID_INPUT", "Body required", 400)
  let size = 0; const chunks: Uint8Array[] = []
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break
      size += value.length
      if (size > MAX_JOB_BYTES) { await reader.cancel(); throw new LogoError("INPUT_TOO_LARGE", "Task input too large", 413) }
      chunks.push(value)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    const id = jobID(body.request_id), input = parseLogoInput(body)
    return { id, inputJSON: JSON.stringify(input) }
  } catch (error) {
    if (error instanceof LogoError) throw error
    throw new LogoError("INVALID_INPUT", "Invalid task input", 400)
  } finally { reader.releaseLock() }
}
async function publicJob(job: { id: string; status: string; errorCode: string | null; expiresAt: Date; objectKey: string; resultSHA: string | null; resultBytes: number | null }) {
  if (job.expiresAt.getTime() <= Date.now()) return { id: job.id, status: "EXPIRED", expires_at: job.expiresAt.toISOString() }
  return { id: job.id, status: job.status, error_code: job.errorCode, expires_at: job.expiresAt.toISOString(),
    ...(job.status === "READY" && job.resultSHA && job.resultBytes ? { result: await signedLogoAsset({ key: job.objectKey, sha256: job.resultSHA, bytes: job.resultBytes }) } : {}) }
}
export async function createJob(owner: string, id: string, inputJSON: string) {
  assertLogoStorageConfigured()
  const inputHash = digest(inputJSON)
  return prisma.$transaction(async tx => {
    // Lock a single gate row before admission or claim; consistent across workers.
    const gate = await tx.aILogoJobGate.update({ where: { id: 1 }, data: { revision: { increment: 1 } } })
    const old = await tx.aILogoJob.findUnique({ where: { id } })
    if (old) {
      if (old.ownerHash !== owner) throw new LogoError("NOT_FOUND", "Task not found", 404)
      if (old.status === "CANCELLED" && old.inputHash === "0".repeat(64)) return publicJob(old)
      if (old.inputHash !== inputHash) throw new LogoError("REQUEST_CONFLICT", "Request ID already used", 409)
      return publicJob(old)
    }
    const now = new Date(), reset = now.getTime() - gate.windowStart.getTime() >= 60000
    if (!reset && gate.count >= 3) throw new LogoError("LOGO_RATE_LIMITED", "Try again later", 429, true, 60)
    if (await tx.aILogoJob.count({ where: { status: { in: ["QUEUED", "RUNNING"] } } }) >= 8)
      throw new LogoError("LOGO_BUSY", "Queue is full", 429, true, 30)
    await tx.aILogoJobGate.update({ where: { id: 1 }, data: { count: reset ? 1 : gate.count + 1, ...(reset ? { windowStart: now } : {}) } })
    const job = await tx.aILogoJob.create({ data: { id, ownerHash: owner, inputHash, inputJSON, objectKey: `timeprint_ai_logo/jobs/${id}.png`, status: "QUEUED", expiresAt: new Date(now.getTime() + RETENTION_MS) } })
    return publicJob(job)
  })
}
export async function getJob(owner: string, id: string) {
  const job = await prisma.aILogoJob.findUnique({ where: { id } })
  if (!job || job.ownerHash !== owner) throw new LogoError("NOT_FOUND", "Task not found", 404)
  return publicJob(job)
}
export async function cancelJob(owner: string, id: string) {
  return prisma.$transaction(async tx => {
    const gate = await tx.aILogoJobGate.update({ where: { id: 1 }, data: { revision: { increment: 1 } } })
    let job = await tx.aILogoJob.findUnique({ where: { id } })
    if (!job) {
      // A cancel can beat an in-flight POST after a mobile timeout. Persist a
      // bounded tombstone so that the delayed POST cannot start a billable job.
      const now = new Date(), reset = now.getTime() - gate.windowStart.getTime() >= 60000
      if (!reset && gate.count >= 3) throw new LogoError("LOGO_RATE_LIMITED", "Try again later", 429, true, 60)
      await tx.aILogoJobGate.update({ where: { id: 1 }, data: { count: reset ? 1 : gate.count + 1, ...(reset ? { windowStart: now } : {}) } })
      job = await tx.aILogoJob.create({ data: { id, ownerHash: owner, inputHash: "0".repeat(64), status: "CANCELLED",
        objectKey: `timeprint_ai_logo/jobs/${id}.png`, expiresAt: new Date(now.getTime() + RETENTION_MS) } })
    }
    if (job.ownerHash !== owner) throw new LogoError("NOT_FOUND", "Task not found", 404)
    await tx.aILogoJob.updateMany({ where: { id, ownerHash: owner, status: { in: ["QUEUED", "RUNNING"] } },
      data: { status: "CANCELLED", inputJSON: null, resultSHA: null, resultBytes: null, leaseToken: null, leaseUntil: null } })
    return publicJob((await tx.aILogoJob.findUnique({ where: { id } }))!)
  })
}
export async function runLogoJobOnce(provider = generateLogo) {
  assertLogoStorageConfigured()
  const now = new Date()
  // Unknown billed outcomes are terminal, never automatically generated again.
  const interrupted = await prisma.aILogoJob.findMany({ where: { status: "RUNNING", leaseUntil: { lt: now } }, take: 8 })
  for (const job of interrupted) {
    // Upload may have succeeded just before a crash. Recover from the known COS
    // object before declaring the result unknown; never call the provider again.
    const asset = await recoverLogoAsset(job.objectKey)
    await prisma.aILogoJob.updateMany({ where: { id: job.id, status: "RUNNING", leaseToken: job.leaseToken, leaseUntil: { lt: now } },
      data: { status: asset ? "READY" : "FAILED", resultSHA: asset?.sha256, resultBytes: asset?.bytes,
        errorCode: asset ? null : "WORKER_INTERRUPTED", inputJSON: null, leaseToken: null, leaseUntil: null } })
  }
  const claimed = await prisma.$transaction(async tx => {
    await tx.aILogoJobGate.update({ where: { id: 1 }, data: { revision: { increment: 1 } } })
    if (await tx.aILogoJob.count({ where: { status: "RUNNING" } })) return null
    const job = await tx.aILogoJob.findFirst({ where: { status: "QUEUED", expiresAt: { gt: now } }, orderBy: { createdAt: "asc" } })
    if (!job) return null
    return tx.aILogoJob.update({ where: { id: job.id }, data: { status: "RUNNING", leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + LEASE_MS) } })
  })
  if (!claimed) return false
  const owned = { id: claimed.id, status: "RUNNING", leaseToken: claimed.leaseToken }
  const abort = new AbortController()
  let checking = false
  const heartbeat = setInterval(async () => {
    if (checking) return; checking = true
    try {
      const result = await prisma.aILogoJob.updateMany({ where: owned, data: { leaseUntil: new Date(Date.now() + LEASE_MS) } })
      if (!result.count) abort.abort()
    } catch { abort.abort() } finally { checking = false }
  }, 5000)
  try {
    const result = await provider(parseLogoInput(JSON.parse(claimed.inputJSON!)), "public-logo", { signal: abort.signal })
    const asset = await uploadLogoAsset(claimed.objectKey, result.image.base64)
    const published = await prisma.aILogoJob.updateMany({ where: owned, data: { status: "READY", resultSHA: asset.sha256,
      resultBytes: asset.bytes, inputJSON: null, leaseToken: null, leaseUntil: null } })
    if (!published.count) await deleteLogoAsset(claimed.objectKey)
  } catch (error) {
    const code = error instanceof LogoError ? error.code : "WORKER_INTERRUPTED"
    const asset = await recoverLogoAsset(claimed.objectKey)
    const finished = await prisma.aILogoJob.updateMany({ where: owned, data: { status: asset ? "READY" : "FAILED",
      resultSHA: asset?.sha256, resultBytes: asset?.bytes, errorCode: asset ? null : code,
      inputJSON: null, leaseToken: null, leaseUntil: null } })
    if (!finished.count && asset) await deleteLogoAsset(claimed.objectKey)
  } finally { clearInterval(heartbeat) }
  return true
}
export async function expireLogoJobs() {
  const expired = await prisma.aILogoJob.findMany({ where: { expiresAt: { lt: new Date() }, status: { not: "EXPIRED" } }, take: 100 })
  for (const job of expired) {
    await deleteLogoAsset(job.objectKey)
    await prisma.aILogoJob.update({ where: { id: job.id }, data: { status: "EXPIRED", inputJSON: null,
      resultSHA: null, resultBytes: null, leaseToken: null, leaseUntil: null } })
  }
  await prisma.aILogoJob.deleteMany({ where: { expiresAt: { lt: new Date(Date.now() - 23 * 86400000) } } })
}
export function jobFailure(error: unknown) {
  const failure = error instanceof LogoError ? error : new LogoError("LOGO_UNAVAILABLE", "Task service unavailable", 503)
  return Response.json({ code: failure.code, retryable: failure.retryable }, { status: failure.status,
    headers: { "Cache-Control": "no-store", ...(failure.retryAfter ? { "Retry-After": String(failure.retryAfter) } : {}) } })
}
