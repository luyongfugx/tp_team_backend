import { auditRequestID } from "./authAudit"
import { randomUUID } from "node:crypto"
import { appendFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { performance } from "node:perf_hooks"

type Fields = {
  layers?: Record<string, string>, cache?: string, bucket?: number, cohort?: string,
  groupID?: string, projectID?: number | null, pageSize?: number, pageIndex?: number,
  feedCount?: number, photoCount?: number, commentCount?: number, likeCount?: number,
  projectCount?: number, groupCount?: number, codeCount?: number, codeLength?: number, retryCount?: number,
  bodyBytes?: number, failureReason?: string,
  duplicated?: boolean, businessCode?: number, scope?: string,
}
let queued = 0, warned = 0
let writes = Promise.resolve()
function warn() {
  if (Date.now() - warned > 60000) {
    warned = Date.now()
    console.warn("[performance] log unavailable or full queue, dropping measurements")
  }
}
export function flushPerformance() { return writes }
function enqueue(file: string, line: string) {
  const bytes = Buffer.byteLength(line)
  if (queued + bytes > 1048576) return warn()
  queued += bytes
  writes = writes.then(async () => {
    try { await appendFile(file, line, { mode: 0o600 }) }
    catch { warn() }
    finally { queued -= bytes }
  })
}

export function samplingRate(status: number, total: number, businessCode = 0) {
  return status >= 400 || businessCode >= 400 || total >= 500 ? 1 : 0.05
}

export class RequestTiming {
  constructor(readonly requestID: string = randomUUID()) {}
  readonly fields: Fields = {}
  private start = performance.now()
  private last = this.start
  private current = "setup"
  private timings: Record<string, number> = {}
  private parallel: Record<string, number> = {}

  stage(name: string) {
    const now = performance.now()
    this.timings[this.current] = (this.timings[this.current] ?? 0) + (now - this.last)
    this.current = name
    this.last = now
  }

  // Nested timings are a breakdown of the current stage, not additional latency.
  async measure<T>(name: string, task: PromiseLike<T>): Promise<T> {
    const from = performance.now()
    try { return await task }
    finally { this.timings[name] = (this.timings[name] ?? 0) + (performance.now() - from) }
  }

  async concurrent<T>(name: string, task: PromiseLike<T>): Promise<T> {
    const from = performance.now()
    try { return await task }
    finally { this.parallel[name] = Math.round((performance.now() - from) * 100) / 100 }
  }

  finish(api: string, status: number) {
    const file = process.env.PERFORMANCE_LOG_FILE ??
      (process.env.ERROR_LOG_FILE ? join(dirname(process.env.ERROR_LOG_FILE), "performance.log") : "")
    if (!file || process.env.PERFORMANCE_LOG_ENABLED === "0") return
    const lastStage = this.current
    this.stage("done")
    const total = this.last - this.start
    const sampleRate = samplingRate(status, total, this.fields.businessCode)
    if (this.fields.cohort) {
      enqueue(join(dirname(file), "feed-cache.log"), JSON.stringify({
        timestamp: new Date().toISOString(), requestID: this.requestID, status,
        cohort: this.fields.cohort, bucket: this.fields.bucket, cache: this.fields.cache ?? "error",
        pageSize: this.fields.pageSize, layers: this.fields.layers, totalMs: Math.round(total), scope: this.fields.scope,
      }) + "\n")
    }
    if (sampleRate < 1 && Math.random() >= sampleRate) return
    const timing = Object.fromEntries(Object.entries({...this.timings, total}).map(([k,v]) => [k, Math.round(v * 100) / 100]))
    enqueue(file, JSON.stringify({
      timestamp: new Date().toISOString(), api, requestID: this.requestID, status,
      ...this.fields, lastStage, timing, parallel: this.parallel, sampleRate,
    }) + "\n")
  }
}

export function timedRoute(api: string, handler: (req: Request, perf: RequestTiming) => Promise<Response>) {
  return async (req: Request) => {
    const perf = new RequestTiming(auditRequestID(req))
    let status = 500
    try {
      const response = await handler(req, perf)
      status = response.status
      return response
    } finally {
      try { perf.finish(api, status) } catch { warn() }
    }
  }
}
