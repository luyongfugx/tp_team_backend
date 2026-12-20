import { bumpFeedGroups, bumpFeedRevision } from "./feedRevision"
import { Prisma } from "@prisma/client"

type Tx = Prisma.TransactionClient
type Link = Prisma.TeamFeedPhotoCreateManyInput

// Serialize competing changes to a feed before acquiring shared FK locks on its links.
export async function lockFeeds(tx: Tx, ids: string[]) {
  if (!ids.length) return
  await tx.$queryRaw`SELECT feedID FROM TeamFeed WHERE feedID IN (${Prisma.join(ids)})
    ORDER BY feedID FOR UPDATE`
}

export async function refreshFeedOrder(tx: Tx, ids: string[], onlyMissing = false) {
  if (!ids.length) return 0
  return tx.$executeRaw`
    UPDATE TeamFeed AS f
    SET f.sortTimeMs = COALESCE(
      CASE WHEN f.feedType = 'PHOTO' THEN (
        SELECT MIN(p.timestamp) FROM TeamFeedPhoto AS fp
        JOIN Photo AS p ON p.photoID = fp.photoID
        WHERE fp.feedID = f.feedID AND p.deletedAt IS NULL AND p.timestamp > 0
      ) END,
      TIMESTAMPDIFF(MICROSECOND, '1970-01-01', f.createdAt) DIV 1000
    )
    WHERE f.feedID IN (${Prisma.join(ids)})
      ${onlyMissing ? Prisma.sql`AND f.sortTimeMs IS NULL` : Prisma.empty}`
}

export async function addFeedLinks(tx: Tx, feedID: string, links: Link[]) {
  await lockFeeds(tx, [feedID])
  if (links.length) {
    await tx.teamFeedPhoto.createMany({ data: links, skipDuplicates: true })
    await tx.teamFeed.update({ where: { feedID }, data: { updatedAt: new Date() }, select: { feedID: true } })
  }
  await refreshFeedOrder(tx, [feedID])
  if (links.length) await bumpFeedRevision(tx, links[0].groupID)
}

export async function createOrderedFeed(tx: Tx, data: Prisma.TeamFeedUncheckedCreateInput, photoIDs: string[]) {
  const feed = await tx.teamFeed.create({ data })
  const links = [...new Set(photoIDs)].map((photoID, sortOrder) => ({
    feedID: feed.feedID, groupID: data.groupID, photoID, sortOrder,
  }))
  await addFeedLinks(tx, feed.feedID, links)
  if (!links.length) await bumpFeedRevision(tx, data.groupID)
  return feed
}

export async function removeFeedLinks(tx: Tx, where: Prisma.TeamFeedPhotoWhereInput) {
  const rows = await tx.teamFeedPhoto.findMany({ where, select: { id: true, feedID: true, groupID: true } })
  const ids = [...new Set(rows.map(row => row.feedID))].sort()
  if (ids.length) {
    await lockFeeds(tx, ids)
    await tx.teamFeedPhoto.deleteMany({ where: { id: { in: rows.map(row => row.id) } } })
    await refreshFeedOrder(tx, ids)
    await bumpFeedGroups(tx, rows.map(row => row.groupID))
  }
  return ids
}
