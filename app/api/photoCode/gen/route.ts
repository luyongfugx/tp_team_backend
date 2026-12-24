import { checkPhotoCodeConnection, PhotoCodeRequestError, readPhotoCodeBody } from "@/lib/photoCodeRequest"
import { timedRoute } from "@/lib/apiPerformance"
import { randomUUID } from "crypto"
import { generatePhotoCode, parsePhotoCodeLength } from "@/lib/photoCodeGeneration"
import { NextResponse } from "next/server"
import { prisma } from "@/lib/prisma"
import { bad, ok, requireUser } from "@/app/api/_utils/api"

type PhotoCodeCreateInput = {
  code: string
  batchID: string
  userID: string
  deviceID?: string
  expiresAt: Date
}

type PhotoCodePrismaDelegate = {
  photoCode: {
    createMany: (args: { data: PhotoCodeCreateInput[]; skipDuplicates: boolean }) => Promise<{ count: number }>
    findMany: (args: Record<string, unknown>) => Promise<Array<{ code: string }>>
  }
}

// The checked-in Prisma client may lag behind schema changes until postinstall
// runs. Deployment regenerates it; this narrow delegate keeps this route typed.
const photoCodePrisma = prisma as never as PhotoCodePrismaDelegate

function positiveInteger(value: unknown, fallback: number, maximum: number) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback
  return Math.min(parsed, maximum)
}

function configuredBatchSizes() {
  const maximum = positiveInteger(process.env.PHOTO_CODE_MAX_BATCH_SIZE, 100, 1000)
  const defaultCount = positiveInteger(process.env.PHOTO_CODE_DEFAULT_BATCH_SIZE, 10, maximum)
  return { maximum, defaultCount }
}

function configuredValidityMonths() {
  return positiveInteger(process.env.PHOTO_CODE_VALIDITY_MONTHS, 3, 120)
}

function expiresAfterMonths(createdAt: Date, months: number) {
  const expiresAt = new Date(createdAt)
  expiresAt.setUTCMonth(expiresAt.getUTCMonth() + months)
  return expiresAt
}

function requestedDeviceID(body: Record<string, unknown>, req: Request) {
  const value = body.device_id ?? body.deviceId ?? req.headers.get("device_id")
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 191) : undefined
}

export const POST = timedRoute("/api/photoCode/gen", async (req, perf) => {
  try {
    perf.stage("auth")
    checkPhotoCodeConnection(req)
    const user = await requireUser(req)
    checkPhotoCodeConnection(req)
    if (!user) return bad("未授权或登录已过期", 401)

    const query = new URL(req.url).searchParams
    const queryCount = query.get("count")
    const body = await readPhotoCodeBody(req, perf, queryCount !== null || query.has("length"))
    const length = parsePhotoCodeLength(body.length === undefined ? query.get("length") ?? undefined : body.length)
    if (length === null) throw new PhotoCodeRequestError("length_invalid")
    perf.fields.codeLength = length
    const { maximum, defaultCount } = configuredBatchSizes()
    const requested = body.count === undefined ? queryCount ?? undefined : body.count
    if (requested !== undefined && (
      (typeof requested !== "number" && typeof requested !== "string") ||
      !Number.isSafeInteger(Number(requested)) || Number(requested) <= 0
    )) throw new PhotoCodeRequestError("count_invalid")
    const count = positiveInteger(requested, Math.min(defaultCount, maximum), maximum)
    const validityMonths = configuredValidityMonths()
    const createdAt = new Date()
    const expiresAt = expiresAfterMonths(createdAt, validityMonths)
    const batchID = randomUUID()
    const deviceID = requestedDeviceID(body, req)

    // Only a complete first insert proves exactly which candidates belong to us.
    // If MySQL skipped any rows, recover by batch ID after filling the shortfall.
    let insertedCount = 0
    let antiFakeCodes: string[] = []
    for (let attempt = 0; insertedCount < count; attempt++) {
      checkPhotoCodeConnection(req)
      if (attempt >= 5) throw new Error("Photo code insert retry limit reached")
      perf.fields.retryCount = attempt
      perf.stage("generate")
      const candidates = Array.from({ length: count - insertedCount }, () => generatePhotoCode(length))
      perf.stage("insertCodes")
      checkPhotoCodeConnection(req)
      const inserted = await photoCodePrisma.photoCode.createMany({
        data: candidates.map(code => ({ code, batchID, userID: user.id, deviceID, expiresAt })),
        skipDuplicates: true,
      })
      insertedCount += inserted.count
      checkPhotoCodeConnection(req)
      if (attempt === 0 && inserted.count === count) antiFakeCodes = candidates
    }

    if (!antiFakeCodes.length) {
      perf.stage("readCodes")
      const records = await photoCodePrisma.photoCode.findMany({
        where: { batchID, userID: user.id },
        select: { code: true },
        orderBy: { createdAt: "asc" },
        take: count,
      })
      checkPhotoCodeConnection(req)
      antiFakeCodes = records.map(record => record.code)
      if (antiFakeCodes.length !== count) throw new Error("Incomplete photo code batch")
    }
    perf.fields.codeCount = antiFakeCodes.length
    perf.stage("jsonSerialize")
    return ok({
      antiFakeCodes,
      count: antiFakeCodes.length,
      expiresAt: expiresAt.toISOString(),
      validityMonths,
    })
  } catch (err) {
    if (err instanceof PhotoCodeRequestError) {
      perf.fields.failureReason = err.message
      return bad(err.clientMessage, err.status)
    }
    console.log("[app/photoCode/gen] error:", err)
    return NextResponse.json({ error: "服务器错误，请稍后再试" }, { status: 500 })
  }
})
