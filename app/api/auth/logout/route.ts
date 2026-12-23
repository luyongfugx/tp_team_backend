import { NextResponse } from "next/server"
import { getTokenFromRequest, revokeSession } from "@/lib/auth"

export async function POST(req: Request) {
  const token = getTokenFromRequest(req)
  if (token) {
    await revokeSession(token).catch(() => {})
  }
  return NextResponse.json({ success: true })
}
