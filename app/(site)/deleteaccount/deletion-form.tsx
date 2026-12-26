"use client"

import { FormEvent, useEffect, useState } from "react"
import { ArrowRight, Mail, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { isRTLTeamspaceLocale } from "@/lib/teamspace/translations"
import { LanguageSwitcher } from "@/components/language-switcher"
import { clientLocale, t, type AppLocale } from "@/lib/i18n"

export function DeletionForm({ initialLocale, explicit }: { initialLocale: AppLocale; explicit: boolean }) {
  const [locale, setLocale] = useState(initialLocale)
  const [email, setEmail] = useState("")
  const [loading, setLoading] = useState(false)
  const [received, setReceived] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    if (!explicit) setLocale(clientLocale())
  }, [explicit])

  useEffect(() => {
    document.documentElement.lang = locale
    document.documentElement.dir = isRTLTeamspaceLocale(locale) ? "rtl" : "ltr"
    document.title = `${t(locale, "deleteAccount.title")} | Timeprint`
    setError("")
  }, [locale])

  async function submitRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setLoading(true)
    setReceived(false)
    setError("")
    try {
      const res = await fetch("/api/account-deletion/request", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-locale": locale },
        body: JSON.stringify({ email, locale }),
      })
      const data = await res.json()
      if (!res.ok || data.request?.status !== "PENDING") {
        setError(t(locale, res.status === 400 ? "deleteAccount.invalidEmail" : "deleteAccount.submitError"))
        return
      }
      setReceived(true)
      setEmail("")
    } catch {
      setError(t(locale, "common.networkError"))
    } finally {
      setLoading(false)
    }
  }

  return (
    <main lang={locale} dir={isRTLTeamspaceLocale(locale) ? "rtl" : "ltr"} className="min-h-svh [overflow-wrap:anywhere] bg-[linear-gradient(145deg,#fff7ed_0%,#ffffff_48%,#f8fafc_100%)] text-slate-950">
      <div className="mx-auto flex min-h-svh w-full max-w-6xl flex-col px-5 py-6 md:px-8">
        <header className="flex items-center justify-between gap-4">
          <a href="/" className="flex items-center gap-3 text-sm font-semibold text-slate-900">
            <img src="/logo.png" alt="Timeprint" className="size-9 rounded-lg" />
            <span>Timeprint</span>
          </a>
          <LanguageSwitcher locale={locale} onLocaleChange={(next) => {
            const url = new URL(window.location.href)
            url.searchParams.set("lang", next)
            window.history.replaceState(window.history.state, "", url)
            setLocale(next)
          }} />
        </header>

        <section className="grid flex-1 items-center gap-10 py-12 lg:grid-cols-[1.05fr_0.95fr]">
          <div className="min-w-0 space-y-6">
            <h1 className="text-3xl font-semibold leading-tight sm:text-4xl lg:text-5xl">{t(locale, "deleteAccount.title")}</h1>
            <div className="space-y-3 rounded-xl border border-orange-200 bg-white p-5">
              <Trash2 className="size-5 text-orange-700" aria-hidden="true" />
              <p className="leading-7">{t(locale, "deleteAccount.deletedDataBody")}</p>
              <p className="text-sm leading-6 text-slate-600">{t(locale, "deleteAccount.retentionBody")}</p>
            </div>
            <p className="text-sm text-slate-600">{t(locale, "deleteAccount.inAppPathBody")}</p>
            <p className="flex flex-wrap gap-4 text-sm text-orange-800 underline underline-offset-4">
              <a href={`https://www.timeprint.net/${locale}/privacy`}>{t(locale, "legal.privacy")}</a>
              <a href="mailto:support@timeprint.net" dir="ltr">support@timeprint.net</a>
            </p>
          </div>
          <form onSubmit={submitRequest} className="min-w-0 space-y-4 rounded-xl border border-orange-100 bg-white p-5 shadow-xl shadow-orange-200/20 md:p-7">
            <label className="block text-base font-semibold" htmlFor="delete-email">
              Timeprint · {t(locale, "login.emailLabel")}
            </label>
            <div className="relative min-w-0" dir="ltr">
              <Mail aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-slate-400" />
              <Input id="delete-email" type="email" autoComplete="email" value={email}
                onChange={(event) => { setEmail(event.target.value); setReceived(false); setError("") }}
                placeholder="you@example.com" className="h-11 pl-9" disabled={loading} required aria-describedby="review" />
            </div>
            <p id="review" className="text-sm leading-6 text-slate-600">{t(locale, "deleteAccount.formFootnote")}</p>
            <Button type="submit" disabled={loading || !email.trim()} className="h-auto min-h-11 w-full whitespace-normal px-4">
              {loading ? t(locale, "deleteAccount.submitting") : t(locale, "deleteAccount.title")}
              <ArrowRight aria-hidden="true" className="size-4 rtl:rotate-180" />
            </Button>
            {received && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">{t(locale, "deleteAccount.submitSuccess")}</div>}
            {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</div>}
          </form>
        </section>
      </div>
    </main>
  )
}
