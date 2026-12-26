import { headers } from "next/headers"
import { resolveLocale, t } from "@/lib/i18n"
import { DeletionForm } from "./deletion-form"

type Props = { searchParams: Promise<{ lang?: string | string[] }> }

async function language({ searchParams }: Props) {
  const { lang } = await searchParams
  const explicit = typeof lang === "string" && !!lang
  const initialLocale = resolveLocale(explicit ? lang : (await headers()).get("accept-language") || "en")
  return { initialLocale, explicit }
}

export async function generateMetadata(props: Props) {
  const { initialLocale } = await language(props)
  return { title: `${t(initialLocale, "deleteAccount.title")} | Timeprint` }
}

export default async function DeleteAccountPage(props: Props) {
  return <DeletionForm {...await language(props)} />
}
