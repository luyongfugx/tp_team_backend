import { test } from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { POST } from "../app/api/webhooks/apple/[app]/route"

test("HTTP ingress isolates secrets and rejects invalid requests before touching the database", async () => {
  const previous = [process.env.STAMPEDIT_APPLE_WEBHOOK_SECRET, process.env.TIMEFIX_APPLE_WEBHOOK_SECRET]
  const body = '{"data":{"type":"appStoreVersionAppVersionStateUpdated","attributes":{"newValue":"IN_REVIEW"}}}'
  const send = (app: string, raw: string, secret?: string) => POST(new Request("https://example.test/api/webhooks/apple/" + app, {
    method: "POST", body: raw, headers: secret ? { "x-apple-signature": "hmacsha256=" + createHmac("sha256", secret).update(raw).digest("hex") } : {},
  }), { params: Promise.resolve({ app }) })
  try {
    delete process.env.STAMPEDIT_APPLE_WEBHOOK_SECRET
    assert.equal((await send("stampedit", body)).status, 503)
    process.env.STAMPEDIT_APPLE_WEBHOOK_SECRET = "stampedit-test"
    process.env.TIMEFIX_APPLE_WEBHOOK_SECRET = "timefix-test"
    assert.equal((await send("unknown", body)).status, 404)
    assert.equal((await send("stampedit", body)).status, 401)
    assert.equal((await send("timefix", body, "stampedit-test")).status, 401)
    assert.equal((await send("stampedit", "{", "stampedit-test")).status, 400)
    assert.equal((await send("stampedit", "x".repeat(65537), "stampedit-test")).status, 413)
    for (const app of ["stampedit", "timefix"]) {
      const response = await send(app, body, app + "-test")
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), { status: "ignored" })
    }
  } finally {
    for (const [i, prefix] of ["STAMPEDIT", "TIMEFIX"].entries()) {
      const name = prefix + "_APPLE_WEBHOOK_SECRET"
      if (previous[i] === undefined) delete process.env[name]
      else process.env[name] = previous[i]
    }
  }
})
