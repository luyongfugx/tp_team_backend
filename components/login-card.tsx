"use client"

import { useRef, useState, useEffect } from "react"
import QRCode from "qrcode"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import {
  InputOTP,
  InputOTPGroup,
  InputOTPSlot,
} from "@/components/ui/input-otp"
import { ArrowLeft, Loader2, Mail, QrCode, RefreshCw } from "lucide-react"
import styles from "@/app/login.module.css"
import { clientLocale, localeDateCode, LOCALE_CHANGE_EVENT, resolveLocale, t } from "@/lib/i18n"

type Step = "email" | "code" | "qrCode"

declare global {
  interface Window {
    google?: {
      accounts?: {
        id?: {
          initialize: (options: {
            client_id: string
            callback: (response: { credential?: string }) => void
            ux_mode?: "popup" | "redirect"
          }) => void
          renderButton: (
            parent: HTMLElement,
            options: {
              theme?: "outline" | "filled_blue" | "filled_black"
              size?: "large" | "medium" | "small"
              type?: "standard" | "icon"
              shape?: "rectangular" | "pill" | "circle" | "square"
              text?: "signin_with" | "signup_with" | "continue_with" | "signin"
              width?: number
              locale?: string
            },
          ) => void
        }
      }
    }
  }
}

interface LoginCardProps {
  onSuccess: (data: {
    token: string
    expiresAt: string
    user: { id: string; email: string; userName?: string | null; shortName?: string | null }
  }) => void
  className?: string
}

export function LoginCard({ onSuccess, className = "" }: LoginCardProps) {
  const [locale, setLocale] = useState("zh-Hans")
  const [step, setStep] = useState<Step>("qrCode")
  const [email, setEmail] = useState("")
  const [code, setCode] = useState("")
  const [qrLogin, setQrLogin] = useState<{ scanToken: string; browserSecret: string; scanURL: string; expiresAt: string } | null>(null)
  const [qrImage, setQrImage] = useState("")
  const [qrRefreshKey, setQrRefreshKey] = useState(0)
  const [qrConfirmed, setQrConfirmed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [googleLoading, setGoogleLoading] = useState(false)
  const [googleClientID, setGoogleClientID] = useState("")
  const [googleScriptReady, setGoogleScriptReady] = useState(false)
  const [error, setError] = useState("")
  const [expiresAt, setExpiresAt] = useState<Date | null>(null)
  const [sending, setSending] = useState(false)
  const [countdown, setCountdown] = useState(0)
  const googleButtonRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setLocale(clientLocale())
    function handleLocaleChange(event: Event) {
      setLocale(resolveLocale((event as CustomEvent).detail))
    }
    window.addEventListener(LOCALE_CHANGE_EVENT, handleLocaleChange)
    return () => window.removeEventListener(LOCALE_CHANGE_EVENT, handleLocaleChange)
  }, [])

  useEffect(() => {
    if (countdown <= 0) return
    const t = setTimeout(() => setCountdown((c) => c - 1), 1000)
    return () => clearTimeout(t)
  }, [countdown])

  useEffect(() => {
    fetch("/api/auth/google-client")
      .then((res) => res.json())
      .then((data) => {
        if (typeof data.clientID === "string") setGoogleClientID(data.clientID)
      })
      .catch(() => {})
  }, [])

  useEffect(() => {
    if (window.google?.accounts?.id) {
      setGoogleScriptReady(true)
      return
    }
    const existing = document.querySelector<HTMLScriptElement>('script[src="https://accounts.google.com/gsi/client"]')
    if (existing) {
      existing.addEventListener("load", () => setGoogleScriptReady(true), { once: true })
      return
    }
    const script = document.createElement("script")
    script.src = "https://accounts.google.com/gsi/client"
    script.async = true
    script.defer = true
    script.onload = () => setGoogleScriptReady(true)
    document.head.appendChild(script)
  }, [])

  useEffect(() => {
    if (!googleClientID || !googleScriptReady || !googleButtonRef.current || !window.google?.accounts?.id) return
    googleButtonRef.current.innerHTML = ""
    window.google.accounts.id.initialize({
      client_id: googleClientID,
      callback: handleGoogleCredential,
      ux_mode: "popup",
    })
    window.google.accounts.id.renderButton(googleButtonRef.current, {
      theme: "outline",
      size: "large",
      type: "standard",
      shape: "rectangular",
      text: "signin_with",
      width: googleButtonRef.current.clientWidth || 320,
      locale: localeDateCode(resolveLocale(locale)),
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [googleClientID, googleScriptReady, locale, step])

  useEffect(() => {
    if (step !== "qrCode") return
    let cancelled = false
    setError("")
    setQrLogin(null)
    setQrImage("")
    setQrConfirmed(false)
    fetch("/api/auth/qr-login/create", { method: "POST" })
      .then(async (res) => {
        const data = await res.json()
        if (!res.ok) throw new Error()
        const image = await QRCode.toDataURL(data.scanURL, {
          width: 240,
          margin: 1,
          errorCorrectionLevel: "M",
          color: { dark: "#0f172a", light: "#ffffff" },
        })
        if (!cancelled) {
          setQrLogin(data)
          setQrImage(image)
        }
      })
      .catch(() => {
        if (!cancelled) setError(t(locale, "common.networkError"))
      })
    return () => { cancelled = true }
  }, [step, qrRefreshKey, locale])

  useEffect(() => {
    if (step !== "qrCode" || !qrLogin) return
    let cancelled = false
    let requesting = false
    async function poll() {
      if (requesting || cancelled) return
      requesting = true
      try {
        const res = await fetch("/api/auth/qr-login/status", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-locale": locale },
          body: JSON.stringify({ scanToken: qrLogin?.scanToken, browserSecret: qrLogin?.browserSecret, locale }),
        })
        const data = await res.json()
        if (cancelled) return
        if (res.status === 404 || res.status === 410) {
          setError(t(locale, "login.qrExpired"))
          return
        }
        if (!res.ok) throw new Error()
        setError("")
        if (data.status === "authenticated") {
          setQrConfirmed(true)
          onSuccess({
            token: data.token,
            expiresAt: data.expiresAt,
            user: data.user || {
              id: data.userID,
              email: data.email || "",
              userName: data.userName,
              shortName: data.shortName,
            },
          })
        } else if (data.status === "expired" || data.status === "consumed") {
          setError(t(locale, "login.qrExpired"))
        } else if (data.status === "confirmed") {
          setQrConfirmed(true)
        }
      } catch {
        if (!cancelled) setError(t(locale, "common.networkError"))
      } finally {
        requesting = false
      }
    }
    poll()
    const timer = window.setInterval(poll, 2000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [step, qrLogin, locale, onSuccess])

  async function sendCode() {
    if (loading) return
    setSending(true)
    setExpiresAt(null)
    setError("")
    setLoading(true)
    try {
      const res = await fetch("/api/auth/send-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, locale }),
      })
      const data = await res.json()
      if (!res.ok || data.success !== true || !Number.isFinite(Date.parse(data.expiresAt))) {
        setError(t(locale, res.status === 400 ? "common.invalidEmail" : "common.sendFailed"))
        return
      }
      const deadline = new Date(data.expiresAt)
      setExpiresAt(deadline)
      setCode("")
      setStep("code")
      setCountdown(Math.max(0, Math.min(60, Math.ceil((deadline.getTime() - Date.now()) / 1000))))
    } catch {
      setError(t(locale, "common.networkError"))
    } finally {
      setLoading(false)
      setSending(false)
    }
  }

  async function verifyCode(submitCode: string) {
    setError("")
    setLoading(true)
    try {
      const res = await fetch("/api/auth/verify-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, code: submitCode, locale }),
      })
      const data = await res.json()
      if (!res.ok) {
        setError(t(locale, res.status === 400 ? "common.verifyFailed" : "common.serverError"))
        setCode("")
        return
      }
      onSuccess(data)
    } catch {
      setError(t(locale, "common.networkError"))
    } finally {
      setLoading(false)
    }
  }

  async function handleGoogleCredential(response: { credential?: string }) {
    const identityToken = response.credential
    if (!identityToken) {
      setError(t(locale, "login.googleFailed"))
      return
    }
    setError("")
    setGoogleLoading(true)
    try {
      const res = await fetch("/api/user/login/google", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-locale": locale },
        body: JSON.stringify({ identityToken, locale }),
      })
      const data = await res.json()
      if (!res.ok) {
        setError(t(locale, "login.googleFailed"))
        return
      }
      onSuccess({
        token: data.token,
        expiresAt: data.expiresAt,
        user: data.user || {
          id: data.userID,
          email: data.email,
          userName: data.userName,
          shortName: data.shortName,
        },
      })
    } catch {
      setError(t(locale, "common.networkError"))
    } finally {
      setGoogleLoading(false)
    }
  }

  return (
    <Card className={`${styles.card} ${className}`}>
      <CardHeader className="space-y-3 px-0">
        <CardTitle role="heading" aria-level={2} className="text-3xl font-semibold leading-tight tracking-tight text-slate-950">
          {t(locale, step === "code" ? "login.titleCode" : "login.freeStart")}
        </CardTitle>
        {step === "code" && expiresAt && <CardDescription className="text-slate-500">
          {t(locale, "login.descCode", { email: `\u2066${email}\u2069` })}{" "}
          {t(locale, "mail.verification.valid", { expiresAt: `\u2068${expiresAt.toLocaleTimeString(localeDateCode(resolveLocale(locale)))}\u2069` })}
        </CardDescription>}
        {step === "qrCode" && <CardDescription className="text-slate-500">{t(locale, "login.qrDescription")}</CardDescription>}
      </CardHeader>

      {step !== "code" && (
        <div className={styles.methods} role="group" aria-label={t(locale, "login.titleEmail")}>
          <button type="button" aria-pressed={step === "qrCode"} disabled={loading} onClick={() => { if (step !== "qrCode") { setStep("qrCode"); setError("") } }}>
            <QrCode size={17} aria-hidden="true" /> {t(locale, "login.qrButton")}
          </button>
          <button type="button" aria-pressed={step === "email"} onClick={() => { if (step !== "email") { setStep("email"); setQrLogin(null); setQrImage(""); setError("") } }}>
            <Mail size={17} aria-hidden="true" /> {t(locale, "login.emailLogin")}
          </button>
        </div>
      )}

      <CardContent className="space-y-6 px-0">
        {step === "email" && (
          <div className="space-y-4">
            <div className="relative min-h-11">
              <div ref={googleButtonRef} className="w-full [&>div]:mx-auto" />
              {(!googleClientID || !googleScriptReady || googleLoading) && (
                <div className="absolute inset-0 flex h-11 items-center justify-center rounded-lg border bg-white text-sm font-medium text-slate-600">
                  {googleLoading ? (
                    <>
                      <Loader2 className="mr-2 size-4 animate-spin" />
                      {t(locale, "login.googleLoading")}
                    </>
                  ) : (
                    t(locale, googleClientID ? "common.loading" : "login.googleUnavailable")
                  )}
                </div>
              )}
            </div>

            <div className="flex items-center gap-4 text-sm text-slate-500">
              <div className="h-px flex-1 bg-slate-200" />
              <span>{t(locale, "login.or")}</span>
              <div className="h-px flex-1 bg-slate-200" />
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault()
                sendCode()
              }}
              className="space-y-4"
            >
              <div className="space-y-2">
                <Label htmlFor="email" className="text-slate-700">{t(locale, "login.emailLabel")}</Label>
                <Input
                  id="email"
                  type="email"
                  dir="ltr"
                  disabled={loading}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="email"
                  required
                  className="h-11 border-slate-200 bg-white px-3 text-slate-950 placeholder:text-slate-400 focus-visible:border-blue-500 focus-visible:ring-blue-100"
                />
              </div>
              {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-2 text-sm text-red-600">{error}</p>}
              <Button type="submit" className="min-h-12 h-auto w-full whitespace-normal bg-[#006eff] py-3 text-white shadow-none hover:bg-[#005ddd]" disabled={loading || !email}>
                {loading && <Loader2 className="size-4 animate-spin" />}
                {loading ? t(locale, "login.sendingEmailCode") : t(locale, "login.sendCode")}
              </Button>
            </form>
          </div>
        )}

        {step === "qrCode" && (
          <div className="space-y-4">
            <div className="mx-auto flex aspect-square w-[240px] max-w-full items-center justify-center overflow-hidden rounded-lg border border-slate-200 bg-white p-2">
              {qrImage ? (
                <img src={qrImage} alt={t(locale, "login.qrTitle")} className="size-full" />
              ) : (
                <Loader2 className="size-7 animate-spin text-[#006eff]" />
              )}
            </div>
            {qrConfirmed && (
              <p className="flex items-center justify-center gap-2 text-sm text-slate-500">
                <Loader2 className="size-4 animate-spin" /> {t(locale, "login.qrConfirmed")}
              </p>
            )}
            {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-2 text-sm text-red-600">{error}</p>}
            <Button type="button" variant="ghost" className="mx-auto flex min-h-10 h-auto max-w-full whitespace-normal text-slate-500 hover:bg-slate-50 hover:text-[#006eff]" onClick={() => setQrRefreshKey((value) => value + 1)}>
              <RefreshCw className="size-4" /> {t(locale, "login.qrRefresh")}
            </Button>
          </div>
        )}

        {step === "code" && (
          <div className="space-y-4">
            <div className="flex flex-col items-center gap-3">
              <InputOTP
                aria-label={t(locale, "login.titleCode")}
                dir="ltr"
                maxLength={6}
                value={code}
                onChange={(v) => {
                  setCode(v)
                  if (v.length === 6) verifyCode(v)
                }}
                disabled={loading}
              >
                <InputOTPGroup dir="ltr" className="gap-1 sm:gap-2">
                  <InputOTPSlot index={0} className="rounded-lg border border-slate-200 bg-white text-slate-950 data-[active=true]:border-blue-500 data-[active=true]:ring-blue-100" />
                  <InputOTPSlot index={1} className="rounded-lg border border-slate-200 bg-white text-slate-950 data-[active=true]:border-blue-500 data-[active=true]:ring-blue-100" />
                  <InputOTPSlot index={2} className="rounded-lg border border-slate-200 bg-white text-slate-950 data-[active=true]:border-blue-500 data-[active=true]:ring-blue-100" />
                  <InputOTPSlot index={3} className="rounded-lg border border-slate-200 bg-white text-slate-950 data-[active=true]:border-blue-500 data-[active=true]:ring-blue-100" />
                  <InputOTPSlot index={4} className="rounded-lg border border-slate-200 bg-white text-slate-950 data-[active=true]:border-blue-500 data-[active=true]:ring-blue-100" />
                  <InputOTPSlot index={5} className="rounded-lg border border-slate-200 bg-white text-slate-950 data-[active=true]:border-blue-500 data-[active=true]:ring-blue-100" />
                </InputOTPGroup>
              </InputOTP>
              {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-2 text-sm text-red-600">{error}</p>}
              {loading && (
                <p className="flex items-center gap-2 text-sm text-slate-500">
                  <Loader2 className="size-4 animate-spin" /> {t(locale, sending ? "login.sendingEmailCode" : "login.verifying")}
                </p>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 text-sm">
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  setStep("email")
                  setCode("")
                  setError("")
                }}
                className="flex items-center gap-1 text-slate-500 hover:text-slate-950"
              >
                <ArrowLeft className="size-4" /> {t(locale, "web.back")}
              </button>
              <button
                type="button"
                onClick={sendCode}
                disabled={countdown > 0 || loading}
                className="text-[#006eff] disabled:cursor-not-allowed disabled:text-slate-400"
              >
                {countdown > 0 ? t(locale, "login.resendAfter", { seconds: countdown }) : t(locale, "login.resend")}
              </button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  )
}
