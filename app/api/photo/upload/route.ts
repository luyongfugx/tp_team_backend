import { photoIntervalFields } from "@/lib/photoInterval"
import { NextResponse } from "next/server"
import type { Prisma } from "@prisma/client"
import { prisma } from "@/lib/prisma"
import { bad, jsonSafe, ok, readBody, requireTeamMember, requireUser } from "@/app/api/_utils/api"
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

async function attachPhotoToRecentFeed({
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
  const targetFeed = feed ?? await delegate.teamFeed.create({
    data: {
      groupID,
      projectID: projectID ?? null,
      photoID,
      createdByUserID: userID,
      feedType: "PHOTO",
    },
  })
  await delegate.teamFeedPhoto.createMany({
    data: [{ feedID: targetFeed.feedID, groupID, photoID }],
    skipDuplicates: true,
  })
  if (feed) {
    await delegate.teamFeed.update({
      where: { feedID: targetFeed.feedID },
      data: { updatedAt: new Date() },
    })
  }
  return String(targetFeed.feedID)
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

export async function POST(req: Request) {
  try {
    const user = await requireUser(req)
    if (!user) return bad("未授权或登录已过期", 401)
    const body = await readBody(req)
    const groupID = typeof body.groupID === "string" ? body.groupID : ""
    const projectID = body.projectID == null ? undefined : Number(body.projectID)
    const timestamp = Number(body.takePhotoTimestamp)
    if (!groupID || !Number.isSafeInteger(timestamp) || timestamp < 0) return bad()
    if (typeof body.ossFileName !== "string" || !body.ossFileName) return bad()
    if (typeof body.takePhotoFormatTime !== "string" || typeof body.takePhotoTimezoneID !== "string") return bad()
    if (!(await requireTeamMember(groupID, user.id))) return bad("无团队访问权限", 403)

    const hasProject = projectID != null && Number.isFinite(projectID) && projectID > 0
    const project = hasProject
      ? await prisma.project.findFirst({ where: { groupID, projectID, deletedAt: null } })
      : null
    if (hasProject && !project) return bad("项目不存在")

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
    const existingPhotoByOss = await prisma.photo.findFirst({
      where: {
        groupID,
        userID: user.id,
        projectID: project?.projectID ?? null,
        ossFileName: body.ossFileName,
        deletedAt: null,
      },
      select: { photoID: true, timestamp: true, antiFakeCode: true },
      orderBy: { createdAt: "desc" },
    })
    const existingPhotoByMediaID = existingPhotoByOss || !mediaID
      ? null
      : (await prisma.photo.findMany({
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
        await prisma.$transaction([
          prisma.photo.update({
            where: { photoID: existingPhoto.photoID },
            data: {
              antiFakeCode: photoCode,
              searchText: [body.location, photoCode, body.localPhotoName, project?.projectName, user.userName].filter(Boolean).join(" "),
            },
          }),
          prisma.photoCode.updateMany({
            where: { code: photoCode, userID: user.id, usedAt: null },
            data: { usedAt: new Date() },
          }),
        ])
      }
      const existingFeedID = await findExistingPhotoFeedID(groupID, existingPhoto.photoID)
      const feedID = existingFeedID ?? await attachPhotoToRecentFeed({
        groupID,
        projectID: project?.projectID,
        userID: user.id,
        photoID: existingPhoto.photoID,
        photoTimestamp: Number(existingPhoto.timestamp),
      })
      return ok({ photoID: existingPhoto.photoID, feedID, duplicated: true })
    }

    const createPhoto = prisma.photo.create({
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
        ossFileName: body.ossFileName,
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

    const updates = [
      prisma.teamMember.update({
        where: { groupID_userID: { groupID, userID: user.id } },
        data: {
          photoCount: { increment: 1 },
          latestPhotoTimestamp: BigInt(timestamp),
          latestPhotoSmallURL: largeURL,
          ...photoIntervalFields(timestamp),
        },
      }),
      ...(project
        ? [
            prisma.project.update({
              where: { projectID: project.projectID },
              data: {
                photoCount: { increment: 1 },
                latestPhotoTimestamp: BigInt(timestamp),
                latestPhotoSmallURL: largeURL,
              },
            }),
          ]
        : []),
      ...(photoCode
        ? [
            prisma.photoCode.updateMany({
              where: { code: photoCode, userID: user.id, usedAt: null },
              data: { usedAt: new Date() },
            }),
          ]
        : []),
    ]
    // A retry must not find a committed photo with missing member/project updates.
    const [photo] = await prisma.$transaction([createPhoto, ...updates])
    const feedID = await attachPhotoToRecentFeed({
      groupID,
      projectID: project?.projectID,
      userID: user.id,
      photoID: photo.photoID,
      photoTimestamp: timestamp,
    })

    return ok({ photoID: photo.photoID, feedID })
  } catch (err) {
    console.log("[app/photo/upload] error:", err)
    return NextResponse.json({ error: "服务器错误，请稍后再试" }, { status: 500 })
  }
}
