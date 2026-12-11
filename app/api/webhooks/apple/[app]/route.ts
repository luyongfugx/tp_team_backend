import { prisma } from "@/lib/prisma"
import { RELEASE_TARGETS, parseReleaseEvent, processRelease, ReleaseError, releaseConfig, releaseDependencies, verifyAppleSignature } from "@/lib/apple-release"

export const runtime = "nodejs"
export const maxDuration = 120
const MAX_BODY = 64 * 1024

async function readBody(request: Request) {
  const reader = request.body?.getReader()
  if (!reader) throw new ReleaseError("empty_body", 400)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY) {
        await reader.cancel()
        throw new ReleaseError("body_too_large", 413)
      }
      chunks.push(value)
    }
  } finally { reader.releaseLock() }
  return Buffer.concat(chunks)
}

export async function POST(request: Request, context: { params: Promise<{ app: string }> }) {
  let eventId: string | undefined
  try {
    const { app } = await context.params
    if (app !== "stampedit" && app !== "timefix") throw new ReleaseError("unknown_app", 404)
    const target = RELEASE_TARGETS[app]
    const secret = process.env[`${target.prefix}_APPLE_WEBHOOK_SECRET`]
    if (!secret) throw new ReleaseError("webhook_not_configured", 503)
    const body = await readBody(request)
    if (!verifyAppleSignature(body, request.headers.get("x-apple-signature"), secret)) {
      throw new ReleaseError("invalid_signature", 401)
    }
    const event = parseReleaseEvent(body)
    if (!event) return Response.json({ status: "ignored" })
    eventId = event.id
    const config = releaseConfig(target)
    // MySQL named locks are connection-scoped. The interactive transaction pins
    // one connection; finally releases the lock on that same connection.
    const result = await prisma.$transaction(async tx => {
      const lockName = `apple-release:${target.apolloApp}:${config.env}`
      const rows = await tx.$queryRaw<Array<{ acquired: number | bigint | null }>>`SELECT GET_LOCK(${lockName}, 0) AS acquired`
      if (Number(rows[0]?.acquired) !== 1) throw new ReleaseError("release_busy", 503)
      try {
        return await processRelease(event, config.appId, releaseDependencies(config), target)
      } finally {
        await tx.$queryRaw`SELECT RELEASE_LOCK(${lockName})`
      }
    }, { timeout: 110_000, maxWait: 5000 })
    console.info("[apple-release]", { eventId, ...result })
    return Response.json(result)
  } catch (error) {
    const known = error instanceof ReleaseError
    const code = known ? error.code : "release_processing_failed"
    // Avoid credentials, raw bodies, and upstream configuration in logs/responses.
    console.error("[apple-release]", { eventId, code })
    return Response.json({ error: code }, { status: known ? error.status : 502 })
  }
}
