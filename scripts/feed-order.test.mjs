import { addFeedLinks, createOrderedFeed, removeFeedLinks } from "../lib/feedOrder.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { PrismaClient } from "@prisma/client"

test("feed order follows live photos, with stable paging and creation-time fallback", {
  skip: !process.env.FEED_TEST_DATABASE_URL,
}, async () => {
  const db = new PrismaClient({ datasourceUrl: process.env.FEED_TEST_DATABASE_URL })
  const rollback = new Error("rollback fixture")
  try {
    await assert.rejects(db.$transaction(async tx => {
      const { id: userID } = await tx.user.create({ data: {} })
      const { groupID } = await tx.team.create({ data: { groupName: "test", ownerID: userID } })
      const createdAt = new Date("2025-01-01T00:00:00.123Z")
      const { feedID } = await createOrderedFeed(tx, { groupID, feedType: "PHOTO", createdAt }, [])
      const other = await createOrderedFeed(tx, { groupID, createdAt }, [])
      const page = async skip => (await tx.teamFeed.findMany({
        where: { groupID, deletedAt: null }, take: 1, skip,
        orderBy: [{ sortTimeMs: "desc" }, { feedID: "desc" }],
      }))[0]
      const tied = [feedID, other.feedID].sort().reverse()
      assert.equal((await page(0)).feedID, tied[0])
      assert.equal((await page(1)).feedID, tied[1])
      const links = []
      for (const delta of [200, -100, -300, null]) {
        const { photoID } = await tx.photo.create({ data: {
          groupID, userID, timestamp: delta === null ? 0 : createdAt.getTime() + delta,
          deletedAt: delta === -300 ? createdAt : null,
          takePhotoFormatTime: "", takePhotoTimezoneID: "UTC", ossFileName: "test",
        } })
        links.push({ groupID, feedID, photoID })
      }
      await addFeedLinks(tx, feedID, links)
      assert.equal((await page(1)).sortTimeMs, BigInt(createdAt.getTime() - 100))
      await removeFeedLinks(tx, links[1])
      assert.equal((await page(0)).sortTimeMs, BigInt(createdAt.getTime() + 200))
      await removeFeedLinks(tx, { feedID })
      assert.equal((await page(0)).sortTimeMs, BigInt(createdAt.getTime()))
      assert.equal((await page(1)).sortTimeMs, BigInt(createdAt.getTime()))
      throw rollback
    }), err => err === rollback)
  } finally {
    await db.$disconnect()
  }
})

test("20 concurrent uploads, then detach and move photos", {
  skip: !process.env.FEED_TEST_DATABASE_URL,
}, async () => {
  const db = new PrismaClient({ datasourceUrl: process.env.FEED_TEST_DATABASE_URL })
  const { id: userID } = await db.user.create({ data: {} })
  const { groupID } = await db.team.create({ data: { groupName: "order test", ownerID: userID } })
  try {
    const feed = await db.$transaction(tx => createOrderedFeed(tx, { groupID, feedType: "PHOTO" }, []))
    const feedID = feed.feedID
    const links = []
    for (let i = 0; i < 20; i++) {
      const { photoID } = await db.photo.create({ data: {
        groupID, userID, timestamp: 2000 - i, takePhotoFormatTime: "", takePhotoTimezoneID: "UTC", ossFileName: "test",
      } })
      links.push({ photoID, feedID, groupID })
    }
    const writes = await Promise.allSettled(links.map(link =>
      db.$transaction(tx => addFeedLinks(tx, feedID, [link]))))
    assert.deepEqual(writes.filter(r => r.status === "rejected"), [])
    const order = async id => (await db.teamFeed.findUniqueOrThrow({where:{feedID:id}})).sortTimeMs
    assert.equal(await order(feedID), 1981n)
    assert.equal(await db.teamFeedPhoto.count({where:{feedID}}), 20)
    const moved = links.slice(10).map(row => row.photoID)
    await db.$transaction(tx => removeFeedLinks(tx, { groupID, photoID: { in: moved } }))
    const other = await db.$transaction(tx => createOrderedFeed(tx, {groupID,feedType:"PHOTO"}, moved))
    assert.equal(await order(feedID), 1991n)
    assert.equal(await order(other.feedID), 1981n)
  } finally {
    await db.team.delete({where:{groupID}})
    await db.user.delete({where:{id:userID}})
    await db.$disconnect()
  }
})
