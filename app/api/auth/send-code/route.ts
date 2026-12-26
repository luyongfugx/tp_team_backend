import { NextResponse } from "next/server"
import { getOrCreateVerificationCode } from "@/lib/auth"
import { localeFromRequest, t } from "@/lib/i18n"
import { sendVerificationEmail } from "@/lib/mail"

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export async function POST(req: Request) {
  try {
    const body = await req.json()
    const { email } = body
    const locale = localeFromRequest(req, body)

    if (!email || typeof email !== "string" || !EMAIL_RE.test(email)) {
      return NextResponse.json({ error: t(locale, "common.invalidEmail") }, { status: 400 })
    }

    const normalizedEmail = email.toLowerCase().trim()
    const { code, expiresAt, reused } = await getOrCreateVerificationCode(normalizedEmail)

    const delivery = await sendVerificationEmail(normalizedEmail, code, locale, expiresAt)
    if (!delivery.ok || expiresAt.getTime() <= Date.now()) return NextResponse.json({ error: t(locale, "common.sendFailed") }, { status: 503 })

    return NextResponse.json({ success: true, message: t(locale, "common.sentCode"), expiresAt, reused })
  } catch {
    console.error("[auth/send-code] Unable to request code")
    return NextResponse.json({ error: t(localeFromRequest(req), "common.serverError") }, { status: 500 })
  }
}
