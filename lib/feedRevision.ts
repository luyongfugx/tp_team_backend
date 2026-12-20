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
