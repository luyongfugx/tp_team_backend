import type { RequestTiming } from "./apiPerformance"

const MAX_BYTES = 16 * 1024

function readTimeout() {
  const ms = Number(process.env.PHOTO_CODE_BODY_TIMEOUT_MS)
  return Number.isInteger(ms) && ms >= 100 && ms <= 30000 ? ms : 5000
}

const statuses = {
  disconnected: 499, body_timeout: 408, body_too_large: 413,
  body_incomplete: 400, body_invalid: 400, count_invalid: 400, length_invalid: 400, task_invalid: 400,
} as const

export class PhotoCodeRequestError extends Error {
  readonly status: number

  get clientMessage() {
    if (this.message === "length_invalid") return "照片码长度仅支持 12、13 或 14 位"
    switch (this.status) {
      case 408: return "请求体读取超时"
      case 413: return "请求体过大"
      case 499: return "客户端已断开"
      default: return "参数不正确"
    }
  }

  constructor(reason: keyof typeof statuses) {
    super(reason)
    this.status = statuses[reason]
  }
}

export function checkPhotoCodeConnection(req: Request) {
  if (req.signal.aborted) throw new PhotoCodeRequestError("disconnected")
}

// Only these two small JSON endpoints use this reader. In particular, never
// turn a truncated or timed-out body into a default batch of new codes.
export async function readPhotoCodeBody(req: Request, perf: RequestTiming, allowEmpty = false): Promise<Record<string, unknown>> {
  perf.stage("body")
  perf.fields.bodyBytes = 0
  checkPhotoCodeConnection(req)
  const header = req.headers.get("content-length")
  const declared = header === null ? null : Number(header)
  if (header !== null && !/^\d+$/.test(header)) throw new PhotoCodeRequestError("body_invalid")
  if (declared !== null && declared > MAX_BYTES) throw new PhotoCodeRequestError("body_too_large")

  const reader = req.body?.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  if (reader) {
    let stopped: PhotoCodeRequestError | undefined
    const stop = (error: PhotoCodeRequestError) => {
      if (stopped) return
      stopped = error
      // cancel resolves a pending read. Do not wait for the transport to close.
      void reader.cancel().catch(() => {})
    }
    const abort = () => stop(new PhotoCodeRequestError("disconnected"))
    const timer = setTimeout(() => stop(new PhotoCodeRequestError("body_timeout")), readTimeout())
    req.signal.addEventListener("abort", abort, { once: true })
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (stopped) throw stopped
        if (done) break
        bytes += value.byteLength
        perf.fields.bodyBytes = bytes
        if (bytes > MAX_BYTES) {
          const error = new PhotoCodeRequestError("body_too_large")
          stop(error)
          throw error
        }
        if (value.byteLength) chunks.push(value)
      }
    } catch (err) {
      if (stopped) throw stopped
      const code = (err as NodeJS.ErrnoException)?.code
      if (req.signal.aborted || code === "ECONNRESET" || (err as Error)?.name === "AbortError") {
        throw new PhotoCodeRequestError("disconnected")
      }
      throw new PhotoCodeRequestError("body_incomplete")
    } finally {
      clearTimeout(timer)
      req.signal.removeEventListener("abort", abort)
      reader.releaseLock()
    }
  }
  checkPhotoCodeConnection(req)
  if (declared !== null && bytes !== declared) throw new PhotoCodeRequestError("body_incomplete")
  if (!bytes && allowEmpty) return {}
  try {
    const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)))
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>
  } catch {
    // Do not log body contents or JSON parser messages.
  }
  throw new PhotoCodeRequestError("body_invalid")
}
