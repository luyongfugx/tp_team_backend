import test from "node:test"
import assert from "node:assert/strict"
import { supportedLocales, t, resolveLocale } from "../lib/i18n"
import publicCopy from "../lib/publicCopy.json"
import { isRTLTeamspaceLocale, loadTeamspaceTranslations } from "../lib/teamspace/translations"
import { shareCopy } from "../lib/web/share-copy"
import { workspaceCopy } from "../lib/workspace/i18n"
import { teamInviteMail, verificationMail } from "../lib/mail"
import { getPhotoShareCopy } from "../lib/photoShareI18n"
import { verificationSummary } from "../lib/verificationSummary"
import { verificationReportFixture } from "../lib/verificationReportFixtures"
import notices from "../lib/verificationShareNotice.json"
import { GET as legacyInvite } from "../app/(site)/invite/route"

const leak = /\uFFFD|_+[^\s_]+__|\{[a-zA-Z]+\}|\(_\w\)/
const isoDate = "2026-12-26 20:21:22 UTC"
const deadline = new Date("2026-12-26T20:21:22Z")
const variables = (value: string) => (value.match(/\{\w+\}/g) || []).sort()

test("regional and legacy locale tags reach the intended language", () => {
  const tags = { "zh-HK": "zh-HK", "zh-TW": "zh-Hant", "es-MX": "es", "pt-PT": "pt-PT", in: "id", iw: "he", ji: "yi", no: "nb", tl: "fil", kk: "kk-KZ", km: "km-KH", lo: "lo-LA" }
  for (const [tag, locale] of Object.entries(tags)) {
    assert.equal(resolveLocale(tag), locale)
    assert.equal(getPhotoShareCopy(tag).locale, locale)
  }
})

test("all public locales have a complete reviewed dictionary with matching variables", () => {
  assert.equal(supportedLocales.length, 112)
  assert.deepEqual(Object.keys(publicCopy).sort(), [...supportedLocales].sort())
  for (const locale of supportedLocales) {
    const dictionary = publicCopy[locale]
    assert.equal(resolveLocale(locale), locale)
    assert.deepEqual(Object.keys(dictionary).sort(), Object.keys(publicCopy.en).sort())
    for (const [key, text] of Object.entries(dictionary)) {
      assert.ok(text.trim(), `${locale} ${key}`)
      assert.deepEqual(variables(text), variables(publicCopy.en[key as keyof typeof publicCopy.en]), `${locale} ${key}`)
    }
    if (locale !== "en") {
      for (const key of ["deleteAccount.title", "deleteAccount.formFootnote", "deleteAccount.retentionBody", "deleteAccount.submitSuccess", "deleteAccount.deletedDataBody", "home.feature.gps.desc", "mail.verification.valid", "gallery.selectionLimit"]) {
        assert.notEqual(t(locale, key), t("en", key), `${locale} ${key}`)
      }
    }
    assert.match(t(locale, "deleteAccount.retentionBody"), /90/)
    assert.doesNotMatch(t(locale, "deleteAccount.submitSuccess"), /90/)
    assert.match(t(locale, "login.qrDescription"), /Timeprint/)
    assert.match(t(locale, "login.descCode", { email: "test@example.invalid" }), /test@example\.invalid/)
    assert.match(t(locale, "login.resendAfter", { seconds: 31 }), /31/)
    assert.match(t(locale, "download.downloadApk"), /APK/)
    assert.equal(t(locale, "download.googlePlay"), "Google Play")
    assert.equal(t(locale, "download.appStore"), "App Store")
    for (const key of ["login.googleLoading", "login.googleFailed", "login.qrTitle", "login.qrButton", "login.qrRefresh", "login.qrExpired", "login.qrConfirmed", "login.qrDescription", "login.emailLogin", "login.sendCode", "download.scanQR", "download.downloadApk", "download.title", "download.subtitle"]) {
      assert.doesNotMatch(t(locale, key), leak, `${locale} ${key}`)
      assert.notEqual(t(locale, key), key)
    }
  }
})

test("plain text and HTML show the original deadline, code, ignore notice and localized legal links", () => {
  for (const locale of supportedLocales) {
    const mail = verificationMail("074935", deadline, locale)
    assert.ok(mail.text.includes(t(locale, "mail.verification.ignore")), locale)
    assert.match(mail.subject, /Timeprint/, locale)
    for (const part of [mail.text, mail.html]) {
      for (const expected of ["074935", isoDate, "Timeprint", `/${locale}/privacy`, `/${locale}/terms`]) assert.ok(part.includes(expected), `${locale} ${expected}`)
      assert.doesNotMatch(part, leak, locale)
    }
    assert.ok(mail.html.includes(`dir="${isRTLTeamspaceLocale(locale) ? "rtl" : "ltr"}"`))
  }
})

test("invitations preserve sender, team, URL, count labels and brand in both mail formats", () => {
  for (const locale of supportedLocales) for (const count of [0, 1, 2, 5, 21]) {
    const mail = teamInviteMail({ email: "test@example.invalid", locale, groupName: "Grove <A>", inviterName: "Avery & Jan", memberCount: count, photoCount: count + 38, inviteCode: "037491" })
    const stats = t(locale, "mail.invite.stats", { memberCount: count, photoCount: count + 38 })
    assert.ok(stats.includes(String(count)) && stats.includes(String(count + 38)), locale)
    for (const part of [mail.subject, mail.text, mail.html]) {
      assert.ok(part.includes("Grove") && part.includes("Avery") && part.includes("Jan"), locale)
      assert.doesNotMatch(part, leak, locale)
    }
    for (const part of [mail.text, mail.html]) {
      assert.ok(part.includes("Timeprint") && part.includes("https://share.timeprint.net/invite?code=037491"), locale)
      assert.ok(part.includes(stats.replaceAll("&", "&amp;").replaceAll("'", "&#39;")) || part.includes(stats), locale)
    }
    assert.ok(mail.html.includes("Grove &lt;A&gt;") && mail.html.includes("Avery &amp; Jan"), locale)
    if (locale === "en") assert.doesNotMatch(mail.text, /\b1 (members|photos)\b/)
    if (locale === "ko") assert.match(mail.subject, /추가/)
  }
})

test("gallery scope, media, print and selection limits are available in every language", async () => {
  for (const locale of supportedLocales) {
    const pack = await loadTeamspaceTranslations(locale)
    const gallery = shareCopy(locale, pack)
    const workspace = workspaceCopy(locale, pack)
    assert.equal(gallery("count"), workspace("items"))
    assert.ok(gallery("exportTitle").includes(workspace("allTypes")))
    assert.ok(gallery("download").includes("ZIP"))
    assert.ok(gallery("selectionLimit").includes("5000"))
    assert.ok(t(locale, "gallery.selectionLimit", { limit: 200 }).includes("200"))
    for (const key of ["shareMemberScope", "shareProjectScope", "shareTeamScope", "shareUnfiltered"] as const) assert.ok(workspace(key).length > 8, `${locale} ${key}`)
  }
})

test("report metadata accurately distinguishes each result and pending or missing reports", () => {
  for (const locale of supportedLocales) {
    const { copy } = getPhotoShareCopy(locale)
    assert.notEqual(copy.partialTitle, copy.unableTitle, locale)
    assert.ok(notices[locale].trim())
    assert.match(copy.invalidPhotoCode, /A[–-]Z/)
    assert.doesNotMatch(JSON.stringify(copy), /\uFFFD/)
    for (const [state, expected] of Object.entries({
      partial: copy.partialTitle, mismatch: copy.warningBody, record: copy.recordOnly, unavailable: copy.unreadable,
      processing: copy.checkingTitle, unsupported: copy.otherCamera, error: copy.serviceError, not_found: copy.recordNotFound,
    })) assert.equal(verificationSummary(verificationReportFixture(state), copy), expected, locale)
    const missing = verificationReportFixture("not_found")
    assert.equal(verificationSummary({ ...missing, mode: "verification" }, copy), copy.reportNotFound)
  }
  assert.equal(getPhotoShareCopy("gu").copy.mismatch, "મેળ નથી")
  assert.doesNotMatch(JSON.stringify(getPhotoShareCopy("sr").copy), /[А-я]/)
})

test("legacy invite URLs preserve only a valid invite code", () => {
  const location = (query: string) => legacyInvite(new Request("https://teamspace.timeprint.net/invite?" + query)).headers.get("location")
  assert.equal(location("code=012345&email=private"), "https://www.timeprint.net/invite?code=012345")
  assert.equal(location("code=invalid&redirect=https://example.com"), "https://www.timeprint.net/invite")
})
