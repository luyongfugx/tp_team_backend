import { createHmac, randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { appendFile } from "node:fs/promises"
import { isIP } from "node:net"
import { join } from "node:path"

type Session = { token: string; userId: string; appInstanceID?: string | null }
type Reason = "TOKEN_MISSING" | "TOKEN_MALFORMED" | "SESSION_NOT_FOUND" | "USER_DELETED" | "SESSION_REMOVED_DURING_AUTH"
const ids = new WeakMap<Request, string>()
export function auditRequestID(req: Request) {
  const id = ids.get(req) ?? randomUUID()
  ids.set(req, id)
  return id
}

const dir = process.env.AUTH_AUDIT_DIR ?? "/app/logs"
const keyFile = process.env.AUTH_AUDIT_KEY_FILE ?? "/app/logging/auth-audit.key"
let key: Buffer | undefined
let queue = Promise.resolve(), pending = 0, warned = 0, dropped = 0
const observed = new Map<string, number>()
function warn() {
  dropped++
  if (Date.now() - warned < 60000) return
  warned = Date.now()
  console.warn("[auth-audit] unavailable or queue full, dropped", dropped)
}
function guard(fn: () => void) {
  if (!process.env.AUTH_AUDIT_KEY_FILE && process.env.ERROR_LOG_FILE !== "/app/logs/error.log") return
  try {
    if (!key) {
      const bytes = readFileSync(keyFile)
      if (bytes.length !== 32) throw new Error("invalid audit key")
      key = bytes
    }
    fn()
  } catch { warn() }
}
function fingerprint(token: string) {
  return createHmac("sha256", key!).update(token).digest("hex").slice(0, 32)
}
function put(file: string, fields: object) {
  if (pending >= 2048) { warn(); return false }
  const line = JSON.stringify({ timestamp: new Date().toISOString(), ...fields }) + "\n"
  pending++
  queue = queue.then(async () => {
    try { await appendFile(join(dir, file), line, { mode: 0o600 }) }
    catch { warn() }
    finally { pending-- }
  })
  return true
}
export function flushAudit() { return queue }
export function sessionAudit(event: "LOGIN" | "OBSERVED" | "LOGOUT", session: Session) {
  guard(() => {
    const tokenHash = fingerprint(session.token)
    const day = Math.floor((Date.now() + 8 * 3600000) / 86400000)
    if (event === "OBSERVED" && observed.get(tokenHash) === day) return
    if (!put("auth-session.log", { event, tokenHash, userID: session.userId,
      appInstanceID: session.appInstanceID?.slice(0, 128) || null })) return
    if (observed.size >= 20000) observed.clear()
    observed.set(tokenHash, day)
  })
}
export function deletedAccount(userID: string) {
  guard(() => { put("auth-session.log", { event: "ACCOUNT_DELETED", userID }) })
}
// Client hints are diagnostic only. Never use these fields to identify the session.
const sources = new Set(["team_api", "home_feed", "upload_reconcile", "camera_upload",
  "auto_retry", "manual_retry", "background_worker", "photo_move", "token_refresh"])

function clientHints(req: Request, instance?: unknown) {
  const ua = (req.headers.get("user-agent") ?? "").slice(0, 512)
  const os = req.headers.get("x-platform")?.toLowerCase()
  const platform = os === "android" ? "Android" : os === "ios" ? "iOS"
    : /android|okhttp/i.test(ua) ? "Android" : /iphone|ipad|ios|CFNetwork/i.test(ua) ? "iOS" : null
  const version = req.headers.get("x-app-version") ?? ""
  const appVersion = /^[0-9][0-9A-Za-z.+_-]{0,39}$/.test(version)
    ? version : ua.match(/^Timeprint[^/]*\/([\d.]{1,24})\b/i)?.[1] ?? null
  const source = req.headers.get("x-request-source") ?? ""
  const requestSource = sources.has(source) ? source : null
  const appInstanceID = [req.headers.get("x-app-instance-id"), instance].find(value =>
    typeof value === "string" && value !== "android-teamspace" && /^[A-Za-z0-9._:-]{1,128}$/.test(value)
  ) ?? null
  return { platform, appVersion, appInstanceID, requestSource }
}

export function denied(req: Request, reason: Reason, token?: string, instance?: unknown) {
  guard(() => {
    const api = new URL(req.url).pathname.replace(/\/+$/, "")
    // These routes intentionally allow anonymous requests.
    if (["/api/group/user/join", "/api/photoCode/record", "/api/photoCode/verify/task"].includes(api)) return
    const ip = req.headers.get("x-real-ip") || req.headers.get("x-forwarded-for")?.split(",").pop()?.trim() || ""
    put("auth-401.log", { requestID: auditRequestID(req), api: api.slice(0, 160), status: 401, reason,
      tokenHash: token ? fingerprint(token) : null, ip: isIP(ip) ? ip : null,
      ...clientHints(req, instance) })
  })
}
