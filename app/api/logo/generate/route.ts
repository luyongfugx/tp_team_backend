import { createLogoLimiter, generateLogo, LogoError, MAX_LOGO_REQUEST_BYTES, parseLogoInput } from "@/lib/logo-generation"

export const runtime = "nodejs"
export const maxDuration = 300
const acquire = createLogoLimiter()

// Bound actual bytes even if Content-Length is missing or inaccurate.
async function readInput(req: Request) {
  const reader = req.body?.getReader()
  if (!reader) throw new LogoError("INVALID_INPUT", "请提供 JSON 请求体", 400)
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_LOGO_REQUEST_BYTES) {
        await reader.cancel()
        throw new LogoError("INPUT_TOO_LARGE", "请求体不能超过 7 MiB", 413)
      }
      chunks.push(value)
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (body?.image == null && size > 32768) throw new LogoError("INPUT_TOO_LARGE", "不含图片的请求体不能超过 32 KiB", 413)
    return parseLogoInput(body)
  } catch (error) {
    if (error instanceof LogoError) throw error
    throw new LogoError("INVALID_INPUT", "请提供有效的 JSON 请求体", 400)
  } finally { reader.releaseLock() }
}

export async function POST(req: Request) {
  let release: (() => void) | undefined
  try {
    if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
      throw new LogoError("INVALID_CONTENT_TYPE", "请使用 application/json", 415)
    }
    const input = await readInput(req)
    // All anonymous requests share a budget; do not trust spoofable client IP headers.
    release = acquire("public-logo")
    const result = await generateLogo(input, "public-logo", { signal: req.signal })
    return Response.json(result, { headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    const failure = error instanceof LogoError ? error : new LogoError("INTERNAL_ERROR", "服务器错误，请稍后再试", 500)
    // Never log upstream bodies, prompts, authorization headers or image bytes.
    console.warn("[logo/generate]", { code: failure.code, status: failure.status })
    return Response.json({ error: failure.message, code: failure.code, retryable: failure.retryable,
      ...(failure.retryAfter ? { retryAfter: failure.retryAfter } : {}),
    }, { status: failure.status, headers: { "Cache-Control": "no-store", ...(failure.retryAfter ? { "Retry-After": String(failure.retryAfter) } : {}) } })
  } finally { release?.() }
}
