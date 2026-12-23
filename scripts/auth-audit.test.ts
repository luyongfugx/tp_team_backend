import assert from "node:assert/strict"
import test from "node:test"
import { mkdtempSync, readFileSync, writeFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"

test("audit joins auth failures without leaking bearer credentials or changing session semantics", async t => {
  const dir = mkdtempSync(join(tmpdir(), "tp-auth-"))
  t.after(() => rmSync(dir, {recursive:true, force:true}))
  process.env.AUTH_AUDIT_KEY_FILE = join(dir,"key")
  process.env.AUTH_AUDIT_DIR = dir
  writeFileSync(process.env.AUTH_AUDIT_KEY_FILE, randomBytes(32))
  const { prisma } = await import("../lib/prisma")
  const { authenticate, createSession, revokeSession } = await import("../lib/auth")
  const { flushAudit, auditRequestID, deletedAccount } = await import("../lib/authAudit")
  let exists = true, deleted = false, upgraded = false
  Object.assign(prisma.session, {
    create: async () => ({}),
    findUnique: async () => exists ? { token, userId:"u1", appInstanceID:"device", user:{deletedAt: deleted ? new Date() : null}, expiresAt:new Date(0) } : null,
    updateMany: async () => { upgraded = true; return { count:1 } },
    deleteMany: async () => { exists = false; return { count:1 } },
  })
  const {token} = await createSession("u1","device")
  const req = (authorization?:string, path = "feed/list") => new Request("https://team.test/api/"+path+"?private=payload", {
    headers:{ ...(authorization ? {authorization} : {}), "x-real-ip":"192.0.2.4", "user-agent":"Timeprint/4.36.1 (iPhone)" }
  })
  const current = req("Bearer "+token)
  assert.ok(await authenticate(current))
  assert.ok(upgraded)
  deleted = true
  assert.equal(await authenticate(current),null)
  await revokeSession(token)
  assert.equal(await authenticate(current),null)
  await authenticate(req())
  await authenticate(req("Basic private"))
  await authenticate(req(undefined,"photoCode/record"))
  const mobile = req("Bearer "+token)
  mobile.headers.set("X-Platform", "android")
  mobile.headers.set("X-App-Version", "4.3.9-beta.1")
  mobile.headers.set("X-App-Instance-ID", "a123")
  mobile.headers.set("X-Request-Source", "upload_reconcile")
  assert.equal(await authenticate(mobile, "body-id"), null)
  const fallback = req()
  fallback.headers.set("X-Platform", "untrusted")
  fallback.headers.set("X-App-Version", "bad version")
  fallback.headers.set("X-App-Instance-ID", "x".repeat(129))
  fallback.headers.set("X-Request-Source", "unknown-value")
  await authenticate(fallback, "legacy-id")
  deletedAccount("u1")
  await flushAudit()
  function rows(name: string) {
    const file = join(dir,"auth-"+name+".log")
    assert.equal(statSync(file).mode & 0o777,0o600)
    const text = readFileSync(file,"utf8")
    assert.ok(!text.includes(token) && !text.includes("private"))
    return text.trim().split("\n").map(l=>JSON.parse(l))
  }
  const failures=rows("401"), sessions=rows("session")
  assert.deepEqual(failures.slice(0,4).map(x=>x.reason),["USER_DELETED","SESSION_NOT_FOUND","TOKEN_MISSING","TOKEN_MALFORMED"])
  assert.deepEqual(sessions.map(x=>x.event),["LOGIN","LOGOUT","ACCOUNT_DELETED"])
  assert.equal(failures.length, 6)
  assert.deepEqual(failures.slice(4).map(x=>[x.platform,x.appVersion,x.appInstanceID,x.requestSource]), [
    ["Android","4.3.9-beta.1","a123","upload_reconcile"],
    ["iOS","4.36.1","legacy-id",null]
  ])
  assert.equal(failures[1].requestID,auditRequestID(current))
  assert.equal(failures[1].ip,"192.0.2.4")
  assert.equal(failures[1].appVersion,"4.36.1")
  assert.equal(failures[1].tokenHash,sessions[0].tokenHash)
  assert.equal(sessions[1].tokenHash,sessions[0].tokenHash)
})
