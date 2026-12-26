import test from "node:test"
import assert from "node:assert/strict"
import nodemailer from "nodemailer"
import { t } from "../lib/i18n"

// Load both real route handlers against a fake Prisma delegate and transport.
// The stub has no account lookup. No connections or real credentials are used.
test("only accepted, unexpired delivery starts the code step, including resends", async (context) => {
  const email = "worker@example.invalid"
  const code = "017382"
  const deadline = new Date(Date.now() + 38_000)
  const originalEnv = process.env
  const globalTest = globalThis as unknown as { prisma?: unknown }
  const previous = globalTest.prisma
  type CodeRow = { email: string; code: string; expiresAt: Date }
  const records: CodeRow[] = []
  let newCode = false
  globalTest.prisma = {
    verificationCode: {
      findFirst: async () => newCode ? null : ({ code, expiresAt: deadline }),
      updateMany: async () => ({ count: 0 }),
      create: async ({ data }: { data: CodeRow }) => { records.push(data); return data },
    },
  }
  process.env = { NODE_ENV: "test", SMTP_USER: "fixture", SMTP_PASS: "fixture" }
  const attempts: string[] = []
  let result = "reject"
  context.mock.method(nodemailer, "createTransport", () => ({
    sendMail: async ({ text }: { text: string }) => {
      attempts.push(text)
      if (result === "exception") throw new Error("private SMTP error")
      return result === "accept"
        ? { accepted: [email], rejected: [] }
        : { accepted: [], rejected: [email] }
    },
  }))
  const logs: unknown[] = []
  for (const logger of ["log", "error", "warn"] as const) context.mock.method(console, logger, (...args: unknown[]) => logs.push(args))
  try {
    const web = await import("../app/api/auth/send-code/route")
    const app = await import("../app/api/user/vericode/send/route")
    for (const route of [web, app]) {
      const send = () => route.POST(new Request("http://localhost/api/mock", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, locale: "sr" }),
      }))
      if (route === app) {
        process.env.EMAIL_SIGN_KEY = "fixture"
        const unauthorized = await send()
        assert.equal(unauthorized.status, 403)
        assert.deepEqual(await unauthorized.json(), { error: t("sr", "common.sendFailed") })
        delete process.env.EMAIL_SIGN_KEY
      }
      newCode = true
      result = "accept"
      process.env.SMTP_HOST = "smtp.invalid"
      const startTime = Date.now()
      const first = await send()
      assert.equal(first.status, 200)
      const firstData = await first.json()
      const record = records.at(-1)!
      assert.equal(record.email, email)
      assert.match(record.code, /^\d{6}$/)
      assert.ok(record.expiresAt.getTime() >= startTime + 300_000)
      assert.ok(attempts.pop()?.includes(record.code))
      assert.equal(firstData.expiresAt, record.expiresAt.toISOString())
      assert.equal(firstData.reused, false)
      for (const field of ["code", "email", "user", "userId"]) assert.equal(field in firstData, false)

      newCode = false
      for (result of ["unconfigured", "reject", "exception", "accept"]) {
        process.env.SMTP_HOST = result === "unconfigured" ? "" : "smtp.invalid"
        const response = await send()
        const data = await response.json()
        assert.doesNotMatch(JSON.stringify(data), /017382|worker@|SMTP|account|userId/i)
        if (result === "accept") {
          assert.equal(response.status, 200)
          assert.equal(data.expiresAt, deadline.toISOString())
          assert.equal(data.reused, true)
        } else {
          assert.equal(response.status, 503)
          assert.deepEqual(data, { error: t("sr", "common.sendFailed") })
        }
      }
      const originalTime = deadline.getTime()
      deadline.setTime(0)
      const expired = await send()
      assert.equal(expired.status, 503)
      assert.deepEqual(await expired.json(), { error: t("sr", "common.sendFailed") })
      attempts.pop()
      deadline.setTime(originalTime)
    }
    assert.equal(records.length, 2)
    assert.doesNotMatch(JSON.stringify(logs), /017382|worker@|private SMTP error/)
    assert.equal(attempts.length, 6)
    for (const attempt of attempts) {
      assert.ok(attempt.includes(code))
      assert.ok(attempt.includes(deadline.toISOString().slice(11, 19)))
    }
  } finally {
    process.env = originalEnv
    globalTest.prisma = previous
  }
})
