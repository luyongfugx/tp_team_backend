import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { POST } from "../app/api/photo/upload/route"
import { createOrderedFeed } from "../lib/feedOrder"
import { prisma } from "../lib/prisma"

test("upload keeps the original deduplication and aggregation boundaries", {
  skip: process.env.RUN_UPLOAD_DB_TEST !== "1",
}, async t => {
  const url = new URL(process.env.DATABASE_URL!)
  assert.equal(url.hostname, "127.0.0.1")
  assert.equal(url.pathname, "/upload_test")
  assert.ok(url.searchParams.get("socket"))
  const oldWindow = process.env.TEAM_FEED_AGGREGATION_MS
  const windowMs = 300000
  process.env.TEAM_FEED_AGGREGATION_MS = String(windowMs)
  const { id: userID } = await prisma.user.create({ data: {} })
  const { groupID } = await prisma.team.create({ data: { groupName: "upload boundaries", ownerID: userID } })
  const token = randomUUID()
  t.after(async () => {
    if (oldWindow == null) delete process.env.TEAM_FEED_AGGREGATION_MS
    else process.env.TEAM_FEED_AGGREGATION_MS = oldWindow
    // Remove feeds first to avoid overlapping cascade paths via Project and Photo.
    await prisma.teamFeed.deleteMany({ where: { groupID } })
    await prisma.team.delete({ where: { groupID } })
    await prisma.teamFeedRevision.deleteMany({ where: { groupID } })
    await prisma.session.deleteMany({ where: { token } })
    await prisma.user.delete({ where: { id: userID } })
    await prisma.$disconnect()
  })
  await prisma.teamMember.create({ data: { groupID, userID } })
  await prisma.session.create({ data: { token, userId: userID, expiresAt: new Date(Date.now() + 60000) } })
  const { projectID } = await prisma.project.create({ data: { groupID, projectName: "isolated" } })
  const common = { groupID, takePhotoFormatTime: "", takePhotoTimezoneID: "UTC" }
  async function upload(timestamp: number, extra: Record<string, unknown> = {}) {
    const res = await POST(new Request("http://localhost/api/photo/upload", {
      method: "POST", headers: { authorization: "Bearer " + token },
      body: JSON.stringify({ ...common, takePhotoTimestamp: timestamp, ossFileName: randomUUID(), ...extra }),
    }))
    assert.equal(res.status, 200)
    const result = await res.json()
    assert.ok(result.photoID && result.feedID)
    return result
  }

  const start = 1700000000000
  const first = await upload(start)
  assert.equal((await upload(start + windowMs)).feedID, first.feedID)
  // Close to the newest photo, but the combined span exceeds five minutes.
  assert.notEqual((await upload(start + windowMs + 1)).feedID, first.feedID)
  assert.notEqual((await upload(start, { projectID })).feedID, first.feedID)
  const later = await upload(start + 10 * windowMs)
  assert.equal((await upload(start + 9 * windowMs)).feedID, later.feedID)
  const legacy = await upload(start + 20 * windowMs)
  await prisma.teamFeed.update({ where: { feedID: legacy.feedID }, data: { sortTimeMs: null } })
  assert.equal((await upload(start + 20 * windowMs + 1)).feedID, legacy.feedID)
  const zero = await upload(0)
  assert.equal((await upload(windowMs)).feedID, zero.feedID)

  // Simulate two distinct historical feeds close enough to be candidates.
  const seed = async (timestamp: number) => {
    const photo = await prisma.photo.create({ data: { ...common, userID, timestamp, ossFileName: randomUUID() } })
    return prisma.$transaction(tx => createOrderedFeed(tx, {
      groupID, createdByUserID: userID, feedType: "PHOTO",
    }, [photo.photoID]))
  }
  const target = start + 30 * windowMs
  await seed(target - 120000)
  const nearest = await seed(target + 30000)
  assert.equal((await upload(target)).feedID, nearest.feedID)

  const middle = start + 40 * windowMs
  await seed(middle - 1)
  await seed(middle + 1)
  // Compare with the pre-optimization candidate order for equal distances.
  const original = await prisma.teamFeed.findMany({
    where: {
      groupID, projectID: null, createdByUserID: userID, feedType: "PHOTO", deletedAt: null,
      feedPhotos: { some: { photo: {
        deletedAt: null, timestamp: { gte: middle - windowMs, lte: middle + windowMs },
      } } },
    },
    select: { feedID: true },
  })
  assert.equal(original.length, 2)
  assert.equal((await upload(middle)).feedID, original[0].feedID)
  const removed = await upload(start + 50 * windowMs, { ossFileName: "removed" })
  await prisma.photo.update({ where: { photoID: removed.photoID }, data: { deletedAt: new Date() } })
  const replacement = await upload(start + 50 * windowMs, { ossFileName: "removed" })
  assert.notEqual(replacement.photoID, removed.photoID)
  assert.notEqual(replacement.feedID, removed.feedID)

  const specialID = '图📷"\\X'
  const special = await upload(start, { mediaInfo: { mediaID: "\t" + specialID + "\u00a0" } })
  const retry = await upload(start, { mediaInfo: JSON.stringify({ mediaID: specialID }) })
  assert.equal(retry.photoID, special.photoID)
  assert.equal(retry.duplicated, true)
  assert.notEqual((await upload(start, { mediaInfo: { mediaID: specialID.toLowerCase() } })).photoID, special.photoID)
  assert.notEqual((await upload(start, { projectID, mediaInfo: { mediaID: specialID } })).photoID, special.photoID)
  for (const value of [123, true, null]) {
    const other = await upload(start, { mediaInfo: { mediaID: value } })
    const stringID = await upload(start, { mediaInfo: { mediaID: String(value) } })
    assert.notEqual(other.photoID, stringID.photoID)
  }
  await prisma.photo.update({ where: { photoID: special.photoID }, data: { deletedAt: new Date() } })
  assert.notEqual((await upload(start, { mediaInfo: { mediaID: specialID } })).photoID, special.photoID)

  const photos = Array.from({ length: 201 }, (_, i) => ({
    ...common, userID, projectID, photoID: randomUUID(), timestamp: start + i,
    ossFileName: randomUUID(), mediaInfo: i === 100 ? {} : { mediaID: "media-" + i },
    createdAt: new Date(Date.now() + 10000 + i),
  }))
  await prisma.photo.createMany({ data: photos })
  const boundary = await upload(start, { projectID, mediaInfo: { mediaID: " media-1 " } })
  assert.equal(boundary.photoID, photos[1].photoID)
  assert.equal(boundary.duplicated, true)
  const outside = await upload(start, { projectID, mediaInfo: { mediaID: "media-0" } })
  assert.notEqual(outside.photoID, photos[0].photoID)
  // The filename has precedence and is not limited to the last 200.
  const byName = await upload(start, {
    projectID, ossFileName: photos[0].ossFileName, mediaInfo: { mediaID: "media-200" },
  })
  assert.equal(byName.photoID, photos[0].photoID)
})
