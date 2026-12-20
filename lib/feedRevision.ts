import { Prisma } from "@prisma/client"

// The cache contains only feed IDs and count. Advance the generation at
// the end of the transaction that changes order, membership or visibility.
export async function bumpFeedRevision(tx: Prisma.TransactionClient, groupID: string) {
  await tx.$executeRaw`
    INSERT INTO TeamFeedRevision (groupID, revision) VALUES (${groupID}, 1)
    ON DUPLICATE KEY UPDATE revision = revision + 1`
}

export async function bumpFeedGroups(tx: Prisma.TransactionClient, groups: string[]) {
  for (const groupID of [...new Set(groups)].sort()) await bumpFeedRevision(tx, groupID)
}

// Called inside the same transaction as each interaction change.
export async function bumpInteraction(tx: Prisma.TransactionClient, feedID:string, kind:"comments"|"likes") {
  const comments=kind==="comments"?1:0, likes=1-comments
  await tx.$executeRaw`
    INSERT INTO FeedInteractionRevision (feedID, comments, likes) VALUES (${feedID}, ${comments}, ${likes})
    ON DUPLICATE KEY UPDATE comments=comments+${comments}, likes=likes+${likes}`
}

export async function invalidateUserInteractions(tx: Prisma.TransactionClient,userID:string) {
  await tx.$executeRaw`
    INSERT INTO FeedInteractionRevision (feedID, likes)
    SELECT DISTINCT feedID,1 FROM TeamFeedLike WHERE userID=${userID} ORDER BY feedID
    ON DUPLICATE KEY UPDATE likes=likes+1`
  await tx.$executeRaw`
    INSERT INTO FeedInteractionRevision (feedID, comments)
    SELECT DISTINCT feedID,1 FROM TeamFeedComment WHERE userID=${userID} ORDER BY feedID
    ON DUPLICATE KEY UPDATE comments=comments+1`
}
