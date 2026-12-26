import { NextResponse } from "next/server"

// Preserve historical Android links. Only forward the invitation identifier.
export function GET(req: Request) {
  const params = new URL(req.url).searchParams
  const code = params.get("code") || params.get("inviteCode")
  const destination = new URL("https://www.timeprint.net/invite")
  if (code && /^\d{6}$/.test(code)) destination.searchParams.set("code", code)
  return NextResponse.redirect(destination, { status: 307, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } })
}
