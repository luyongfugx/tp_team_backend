import { headers } from "next/headers"
import { verifiedShareAttribution } from "@/lib/web/share-attribution"
import { loadTeamspaceTranslations } from "@/lib/teamspace/translations"
import { notFound } from "next/navigation"
import { WebPhotoGallery } from "@/components/web/photo-gallery"
import { getProjectGallery } from "@/app/web/photos-data"
import { resolveLocale, supportedLocaleOptions, t } from "@/lib/i18n"

function firstParam(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value
}

export default async function ProjectPhotosPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectID: string }>
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const { projectID: rawProjectID } = await params
  const query = await searchParams
  const locale = resolveLocale(firstParam(query.lang) || firstParam(query.locale) || firstParam(query.language) || (await headers()).get("accept-language") || "en")
  const projectID = Number(rawProjectID)
  if (!/^[1-9]\d*$/.test(rawProjectID) || !Number.isSafeInteger(projectID) || projectID > 2147483647) notFound()

  const { project, days, photoCount, memberCount, snapshot } = await getProjectGallery(projectID, locale)
  if (!project) notFound()
  const subtitleLines = [
    `${t(locale, "web.teamLabel")}: ${project.team.groupName}`,
    project.address,
  ].filter((line): line is string => Boolean(line))

  return (
    <WebPhotoGallery
      key={String(projectID)}
      scope={{ kind: "project", id: String(projectID) }}
      header={{
        sharedBy: await verifiedShareAttribution(firstParam(query.shareKey), { kind: "project", id: String(projectID) }),
        title: `${project.team.groupName} · ${project.projectName}`,
        subtitle: subtitleLines[0] || t(locale, "web.noLocation"),
        subtitleLines,
        meta: `${t(locale, "web.photoCount", { count: photoCount })} · ${t(locale, "web.memberCount", { count: memberCount })}`,
      }}
      days={days}
      initialTotal={photoCount}
      initialSnapshot={snapshot}
      currentLocale={locale}
      initialTranslations={await loadTeamspaceTranslations(locale)}
      languageOptions={supportedLocaleOptions}
      labels={{
        back: t(locale, "web.back"),
        noPhotos: t(locale, "web.noPhotos"),
        noPhotosHint: t(locale, "web.noPhotosHint"),
        viewLarge: t(locale, "web.viewLarge"),
        teamPhoto: t(locale, "web.teamPhoto"),
        downloadImage: t(locale, "web.downloadImage"),
        close: t(locale, "web.close"),
        download: t(locale, "web.download"),
        largeImage: t(locale, "web.largeImage"),
        open: t(locale, "web.bannerOpen"),
        bannerTitle: t(locale, "web.bannerTitle"),
        bannerSubtitle: t(locale, "web.bannerSubtitle"),
      }}
    />
  )
}
