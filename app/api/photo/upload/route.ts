import { timedRoute, type RequestTiming } from "@/lib/apiPerformance"
import { addFeedLinks, createOrderedFeed } from "@/lib/feedOrder"
import { createHash } from "node:crypto"
import { retryPhotoTransaction } from "@/lib/photoUploadRetry"
import { photoIntervalFields } from "@/lib/photoInterval"
import { NextResponse } from "next/server"
import type { Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { bad, jsonSafe, ok, readBody, requireUser } from "@/app/api/_utils/api"
import { feedAggregationWindowMs } from "@/app/api/_utils/feed"

type FeedPhotoDelegate = {
  teamFeed: {
    findFirst: (args: Record<string, unknown>) => Promise<Record<string, unknown> | null>
    findMany: (args: Record<string, unknown>) => Promise<Record<string, unknown>[]>
    create: (args: Record<string, unknown>) => Promise<Record<string, unknown>>
    update: (args: Record<string, unknown>) => Promise<Record<string, unknown>>
  }
  teamFeedPhoto: {
    findFirst: (args: Record<string, unknown>) => Promise<Record<string, unknown> | null>
    createMany: (args: Record<string, unknown>) => Promise<Record<string, unknown>>
  }
}

function maybeJson(value: unknown): Prisma.InputJsonValue | undefined {
  if (value == null) return undefined
  if (typeof value !== "string") return value
  try {
    return JSON.parse(value) as Prisma.InputJsonValue
  } catch {
    return value
  }
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function mediaIDFromInfo(value: unknown) {
  const mediaInfo = jsonObject(value)
  return typeof mediaInfo?.mediaID === "string" && mediaInfo.mediaID.trim() ? mediaInfo.mediaID.trim() : null
}

function normalizedPhotoCode(body: Record<string, unknown>) {
  const value = body.antiFakeCode ?? body.photoCode
  if (typeof value !== "string") return null
  const code = value.trim().toUpperCase()
  return /^[A-Z0-9]{12}$/.test(code) ? code : null
}

async function attachPhotoToRecentFeed(perf: RequestTiming, {
  groupID,
  projectID,
  userID,
  photoID,
  photoTimestamp,
}: {
  groupID: string
  projectID?: number
  userID: string
  photoID: string
  photoTimestamp: number
}) {
  const delegate = prisma as never as FeedPhotoDelegate
  const windowMs = feedAggregationWindowMs()
  const windowStart = BigInt(Math.trunc(photoTimestamp - windowMs))
  const windowEnd = BigInt(Math.trunc(photoTimestamp + windowMs))
  perf.stage("feedCandidates")
  const candidateFeeds = await delegate.teamFeed.findMany({
    where: {
      groupID,
      projectID: projectID ?? null,
      createdByUserID: userID,
      feedType: "PHOTO",
      deletedAt: null,
      feedPhotos: {
        some: {
          photo: {
            deletedAt: null,
            timestamp: { gte: windowStart, lte: windowEnd },
          },
        },
      },
    },
    select: {
      feedID: true,
      feedPhotos: {
        where: { photo: { deletedAt: null } },
        select: { photo: { select: { timestamp: true } } },
      },
    },
  })
  perf.stage("feedMatch")
  const feed = candidateFeeds
    .map((candidate) => {
      const feedPhotos = Array.isArray(candidate.feedPhotos) ? candidate.feedPhotos : []
      const timestamps = feedPhotos
        .map((item) => item && typeof item === "object" ? (item as Record<string, unknown>).photo : null)
        .map((photo) => photo && typeof photo === "object" ? Number((photo as Record<string, unknown>).timestamp) : Number.NaN)
        .filter((value) => Number.isFinite(value))
      if (timestamps.length === 0) return null
      const earliest = Math.min(...timestamps, photoTimestamp)
      const latest = Math.max(...timestamps, photoTimestamp)
      if (latest - earliest > windowMs) return null
      const distance = Math.min(...timestamps.map((value) => Math.abs(value - photoTimestamp)))
      return { candidate, distance }
    })
    .filter((item): item is { candidate: Record<string, unknown>; distance: number } => Boolean(item))
    .sort((a, b) => a.distance - b.distance)[0]?.candidate ?? null
  perf.stage("feedWrite")
  return prisma.$transaction(async tx => {
    // Concurrent retries can all miss the fast path before the first link commits.
    // Lock the same photo and recheck in this transaction before creating a feed.
    const locked = await tx.$queryRaw<Array<{ photoID: string }>>`
      SELECT photoID FROM Photo WHERE photoID = ${photoID} AND groupID = ${groupID}
      AND deletedAt IS NULL FOR UPDATE`
    if (!locked.length) throw new Error("Photo unavailable during feed attachment")
    const existing = await tx.teamFeedPhoto.findFirst({
      where: { groupID, photoID, feed: { deletedAt: null } },
      select: { feedID: true },
    })
    if (existing) return existing.feedID
    if (feed) {
      const feedID = String(feed.feedID)
      await addFeedLinks(tx, feedID, [{ feedID, groupID, photoID }])
      return feedID
    }
    const created = await createOrderedFeed(tx, {
      groupID, projectID: projectID ?? null, photoID, createdByUserID: userID, feedType: "PHOTO",
    }, [photoID])
    return created.feedID
  })
}

async function findExistingPhotoFeedID(groupID: string, photoID: string) {
  const delegate = prisma as never as FeedPhotoDelegate
  const feedPhoto = await delegate.teamFeedPhoto.findFirst({
    where: { groupID, photoID, feed: { deletedAt: null } },
    orderBy: { createdAt: "desc" },
    select: { feedID: true },
  })
  return feedPhoto ? String(feedPhoto.feedID) : null
}

export const POST = timedRoute("/api/photo/upload", async (req, perf) => {
  const started = Date.now()
  const requestID = perf.requestID
  let stage = "authenticate"
  let retryCount = 0
  let context = {}
  try {
    perf.stage("auth")
    const user = await requireUser(req)
    if (!user) return bad("未授权或登录已过期", 401)
    perf.stage("body")
    const body = await readBody(req)
    const groupID = typeof body.groupID === "string" ? body.groupID : ""
    const projectID = body.projectID == null ? undefined : Number(body.projectID)
    const timestamp = Number(body.takePhotoTimestamp)
    if (!groupID || !Number.isSafeInteger(timestamp) || timestamp < 0) return bad()
    if (typeof body.ossFileName !== "string" || !body.ossFileName) return bad()
    if (typeof body.takePhotoFormatTime !== "string" || typeof body.takePhotoTimezoneID !== "string") return bad()
    const ossFileName = body.ossFileName
    const hasProject = projectID != null && Number.isFinite(projectID) && projectID > 0
    const mediaInfo = maybeJson(body.mediaInfo)
    const mediaObject = jsonObject(mediaInfo) ?? undefined
    const mediaID = mediaIDFromInfo(mediaInfo)
    const photoCode = normalizedPhotoCode(body)
    const baseURL = process.env.COS_PUBLIC_BASE_URL || ""
    const fallbackURL = baseURL ? `${baseURL.replace(/\/$/, "")}/${body.ossFileName}` : undefined
    const largeURL = typeof mediaObject?.imageUrl === "string"
      ? mediaObject.imageUrl
      : typeof mediaObject?.videoUrl === "string"
        ? mediaObject.videoUrl
        : fallbackURL
    const duration = mediaObject?.duration == null ? undefined : Number(mediaObject.duration)
    const hash = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16)
    context = { member: hash(user.id), group: hash(groupID), projectID, media: hash(mediaID ?? ossFileName) }
    const writeStarted = Date.now()
    perf.stage("prepare")
    const result = await retryPhotoTransaction((retry) => {
      retryCount = retry
      perf.fields.retryCount = retry
      stage = "begin"
      perf.stage(stage)
      return prisma.$transaction(async (tx) => {
        // Lock parents before Photo's FK checks can take shared locks on Project.
        // The member lock also serializes duplicate checks across app instances.
        stage = "member_lock"
        perf.stage(stage)
        const members = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM TeamMember WHERE groupID = ${groupID} AND userID = ${user.id} FOR UPDATE`
        if (!members.length) return { error: bad("无团队访问权限", 403) }
        perf.fields.groupID = groupID
        perf.fields.projectID = projectID
        stage = "project_lock"
        perf.stage(stage)
        const project = hasProject ? (await tx.$queryRaw<{ projectID: number; projectName: string }[]>`
          SELECT projectID, projectName FROM Project
          WHERE projectID = ${projectID} AND groupID = ${groupID} AND deletedAt IS NULL FOR UPDATE`)[0] : null
        if (hasProject && !project) return { error: bad("项目不存在") }

        stage = "deduplicate"
        perf.stage(stage)
        const existingPhotoByOss = await tx.photo.findFirst({
          where: {
            groupID,
            userID: user.id,
            projectID: project?.projectID ?? null,
            ossFileName,
            deletedAt: null,
          },
          select: { photoID: true, timestamp: true, antiFakeCode: true },
          orderBy: { createdAt: "desc" },
        })
        const existingPhotoByMediaID = existingPhotoByOss || !mediaID
          ? null
          : (await tx.photo.findMany({
              where: {
                groupID,
                userID: user.id,
                projectID: project?.projectID ?? null,
                deletedAt: null,
              },
              select: { photoID: true, timestamp: true, antiFakeCode: true, mediaInfo: true },
              orderBy: { createdAt: "desc" },
              take: 200,
            })).find((item) => mediaIDFromInfo(item.mediaInfo) === mediaID) ?? null
        const existingPhoto = existingPhotoByOss ?? existingPhotoByMediaID
        if (existingPhoto) {
          if (photoCode && !existingPhoto.antiFakeCode) {
            await tx.photo.update({
              where: { photoID: existingPhoto.photoID },
              data: {
                antiFakeCode: photoCode,
                searchText: [body.location, photoCode, body.localPhotoName, project?.projectName, user.userName].filter(Boolean).join(" "),
              },
            })
            await tx.photoCode.updateMany({
              where: { code: photoCode, userID: user.id, usedAt: null },
              data: { usedAt: new Date() },
            })
          }
          return { photo: existingPhoto, duplicated: true }
        }

        stage = "create_photo"
        perf.stage(stage)
        const photo = await tx.photo.create({
          data: {
            groupID,
            projectID: project?.projectID,
            userID: user.id,
            mediaType: body.mediaType == null ? 0 : Number(body.mediaType),
            timestamp: BigInt(timestamp),
            takePhotoFormatTime: body.takePhotoFormatTime,
            takePhotoTimezoneID: body.takePhotoTimezoneID,
            duration: Number.isFinite(duration) ? duration : undefined,
            largeURL,
            smallURL: largeURL,
            userName: user.userName,
            userShortName: user.shortName,
            userAvatar: user.avatar,
            projectName: project?.projectName,
            antiFakeCode: photoCode ?? "",
            ossFileName,
            localPhotoName: typeof body.localPhotoName === "string" ? body.localPhotoName : undefined,
            location: typeof body.location === "string" ? body.location : undefined,
            lat: body.lat == null ? undefined : String(body.lat),
            lng: body.lng == null ? undefined : String(body.lng),
            watermarkID: typeof body.watermarkID === "string" ? body.watermarkID : undefined,
            watermarkBaseID: typeof body.watermarkBaseID === "string" ? body.watermarkBaseID : undefined,
            saveToDevice: body.saveToDevice == null ? undefined : Number(body.saveToDevice),
            timeInfo: maybeJson(body.timeInfo),
            addressInfo: maybeJson(body.addressInfo),
            watermarkInfo: maybeJson(body.watermarkInfo),
            systemInfo: maybeJson(body.systemInfo),
            mediaInfo,
            attendanceInfo: maybeJson(body.attendanceInfo),
            searchText: [body.location, photoCode, body.localPhotoName, project?.projectName, user.userName].filter(Boolean).join(" "),
          } as never,
        })

        stage = "counters"
        perf.stage(stage)
        const stats = {
          photoCount: { increment: 1 },
          latestPhotoTimestamp: BigInt(timestamp),
          latestPhotoSmallURL: largeURL,
        }
        await tx.teamMember.update({
          where: { id: members[0].id },
          data: { ...stats, ...photoIntervalFields(timestamp) },
        })
        if (project) {
          await tx.project.update({ where: { projectID: project.projectID }, data: stats })
        }
        if (photoCode) {
          await tx.photoCode.updateMany({
            where: { code: photoCode, userID: user.id, usedAt: null },
            data: { usedAt: new Date() },
          })
        }
        stage = "commit"
        perf.stage(stage)
        return { photo, duplicated: false }
      })
    })
    if (result.error) return result.error
    const { photo, duplicated } = result
    perf.fields.duplicated = duplicated
    const writeMs = Date.now() - writeStarted
    if (retryCount || writeMs >= 2000) {
      console.warn("[app/photo/upload] transaction completed", { requestID, ...context, retryCount, writeMs, duplicated })
    }
    stage = "feed"
    perf.stage(stage)
    const existingFeedID = duplicated ? await findExistingPhotoFeedID(groupID, photo.photoID) : null
    const feedID = existingFeedID ?? await attachPhotoToRecentFeed(perf, {
      groupID,
      projectID: hasProject ? projectID : undefined,
      userID: user.id,
      photoID: photo.photoID,
      photoTimestamp: Number(photo.timestamp),
    })
    perf.stage("jsonSerialize")
    return ok({ photoID: photo.photoID, feedID, ...(duplicated ? { duplicated: true } : {}) })
  } catch (err) {
    console.log("[app/photo/upload] error:", { requestID, ...context, stage, retryCount, elapsedMs: Date.now() - started }, err)
    return NextResponse.json({ error: "服务器错误，请稍后再试" }, { status: 500 })
  }
})
