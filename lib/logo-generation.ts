import { createHash } from "node:crypto"

export class LogoError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    public retryable = false,
    public retryAfter?: number,
  ) { super(message) }
}

export function parseLogoInput(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new LogoError("INVALID_INPUT", "请提供 Logo 描述", 400)
  }
  const body = value as Record<string, unknown>
  if (typeof body.prompt !== "string" || !body.prompt.trim() || body.prompt.trim().length > 4000) {
    throw new LogoError("INVALID_INPUT", "prompt 必须为 1–4000 个字符的描述", 400)
  }
  const background = body.background ?? "transparent"
  if (background !== "transparent" && background !== "opaque") {
    throw new LogoError("INVALID_INPUT", "background 仅支持 transparent 或 opaque", 400)
  }
  return { prompt: body.prompt.trim(), background }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function upstreamError(status: number, payload: unknown, retryHeader: string | null) {
  const error = object(object(payload).error)
  const quotaCodes = ["insufficient_quota", "credit_balance_exhausted", "billing_hard_limit_reached", "billing_limit_user_error", "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "organization_usage_limit_exceeded"]
  if (quotaCodes.includes(String(error.code)) || error.type === "insufficient_quota") {
    return new LogoError("OPENAI_QUOTA_EXCEEDED", "图片生成服务额度不足，请联系管理员充值或调整额度", 503)
  }
  if (status === 401) return new LogoError("OPENAI_AUTH_ERROR", "图片生成服务密钥无效，请联系管理员", 503)
  if (status === 403 || status === 404) return new LogoError("OPENAI_ACCESS_DENIED", "图片生成模型不可用或无访问权限，请联系管理员", 503)
  if (["content_policy_violation", "moderation_blocked", "safety_violations"].includes(String(error.code))) {
    return new LogoError("CONTENT_REJECTED", "描述或生成结果未通过安全检查，请修改描述", 400)
  }
  const seconds = retryHeader ? (/^\d+(\.\d+)?$/.test(retryHeader) ? Number(retryHeader) : (Date.parse(retryHeader) - Date.now()) / 1000) : NaN
  const retryAfter = Number.isFinite(seconds) ? Math.max(1, Math.min(3600, Math.ceil(seconds))) : 30
  if (status === 429) return new LogoError("OPENAI_RATE_LIMITED", "图片生成请求过于频繁，请稍后再试", 429, true, retryAfter)
  if (status >= 500) return new LogoError("OPENAI_UNAVAILABLE", "图片生成服务暂时不可用，请稍后再试", 502, true, retryAfter)
  return new LogoError("OPENAI_REQUEST_FAILED", "图片生成请求失败，请联系管理员检查模型配置", 502)
}

export async function generateLogo(input: ReturnType<typeof parseLogoInput>, userID: string, options: {
  env?: NodeJS.ProcessEnv
  fetch?: typeof fetch
  signal?: AbortSignal
} = {}) {
  const env = options.env ?? process.env
  const apiKey = env.OPENAI_API_KEY?.trim()
  if (!apiKey) throw new LogoError("LOGO_NOT_CONFIGURED", "图片生成服务尚未配置，请联系管理员", 503)
  const model = env.OPENAI_LOGO_MODEL?.trim() || "gpt-image-2.6-flare"
  const configuredTimeout = Number(env.OPENAI_LOGO_TIMEOUT_MS ?? 180000)
  const timeout = Number.isInteger(configuredTimeout) && configuredTimeout >= 1000 && configuredTimeout <= 240000 ? configuredTimeout : 180000
  const timeoutSignal = AbortSignal.timeout(timeout)
  const signal = options.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal
  try {
    // No automatic retries: a lost response may already have incurred a charge.
    const response = await (options.fetch ?? fetch)("https://api.openai.com/v1/images/generations", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      signal,
      cache: "no-store",
      body: JSON.stringify({
        model, n: 1, size: "1024x1024", quality: "medium", output_format: "png",
        background: input.background,
        safety_identifier: createHash("sha256").update(`logo:${userID}`).digest("hex"),
        prompt: "Create a professional logo from the following brief. Use a clear, centered composition, crisp shapes and generous padding. Return only the logo, without a presentation mockup. Include text only if requested in the brief.\n\n" + input.prompt,
      }),
    })
    const payload: unknown = await response.json().catch((error: unknown) => {
      if (signal.aborted) throw error
      return null
    })
    if (!response.ok) throw upstreamError(response.status, payload, response.headers.get("retry-after"))
    const data = object(payload).data
    const base64 = Array.isArray(data) ? object(data[0]).b64_json : undefined
    if (typeof base64 !== "string" || !base64 || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) ||
        !Buffer.from(base64.slice(0, 12), "base64").subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
      throw new LogoError("OPENAI_INVALID_RESPONSE", "图片生成服务未返回有效 PNG 图片", 502)
    }
    return { image: { base64, mimeType: "image/png", width: 1024, height: 1024 }, model }
  } catch (error) {
    if (error instanceof LogoError) throw error
    if (timeoutSignal.aborted) throw new LogoError("OPENAI_TIMEOUT", "图片生成超时，结果未知，请勿自动重复提交", 504)
    if (options.signal?.aborted) throw new LogoError("REQUEST_CANCELLED", "请求已取消", 499)
    throw new LogoError("OPENAI_NETWORK_ERROR", "无法连接图片生成服务，结果未知，请稍后手动重试", 502)
  }
}

// Per-process guard. Multi-instance deployments also need a shared gateway limit.
export function createLogoLimiter() {
  const users = new Map<string, { start: number; count: number; active: boolean }>()
  let active = 0
  return (userID: string, now = Date.now()) => {
    for (const [id, entry] of users) if (!entry.active && now - entry.start >= 60000) users.delete(id)
    const entry = users.get(userID) ?? { start: now, count: 0, active: false }
    if (entry.active || active >= 4) throw new LogoError("LOGO_BUSY", "正在生成图片，请稍后再试", 429, true, 10)
    if (entry.count >= 3) throw new LogoError("LOGO_RATE_LIMITED", "每分钟最多生成 3 次，请稍后再试", 429, true, Math.max(1, Math.ceil((entry.start + 60000 - now) / 1000)))
    entry.count++
    entry.active = true
    users.set(userID, entry)
    active++
    let released = false
    return () => { if (!released) { released = true; entry.active = false; active-- } }
  }
}
