import { NextResponse } from "next/server"
import { authenticate, getTokenFromRequest } from "@/lib/auth"
import { bad, ok, readBody } from "@/app/api/_utils/api"
import { fillMissingUserRegistrationMetadata } from "@/lib/user-registration-metadata"

export async function POST(req: Request) {
  try {
    const token = getTokenFromRequest(req)
    // Collect only a bounded refresh payload before authentication.
    const length = Number(req.headers.get("content-length"))
    const early = length > 0 && length <= 4096
    const body = early ? await readBody(req) : undefined
    const user = (await authenticate(req, body?.appInstanceID))?.user
    if (!user || !token) return bad("未授权或登录已过期", 401)
    await fillMissingUserRegistrationMetadata(user, early ? body! : await readBody(req))
    // Persistent sessions do not need rotation. Keep retries and lost responses from
    // revoking the credential that the client still has saved.
    return ok({ token })
  } catch (err) {
    console.log("[app/user/token/refresh] error:", err)
    return NextResponse.json({ error: "服务器错误，请稍后再试" }, { status: 500 })
  }
}
