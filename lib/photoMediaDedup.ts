import { Prisma } from "@prisma/client"

type Scope = { groupID: string; userID: string; projectID: number | null }

export async function findRecentPhotoByMediaID(
  tx: Prisma.TransactionClient,
  { groupID, userID, projectID }: Scope,
  mediaID: string,
) {
  // Keep the window before the ID check. Non-string/missing IDs also consume a slot.
  // Match in JS so MySQL collation and TRIM do not change string equality.
  const project = projectID === null ? Prisma.sql`IS NULL` : Prisma.sql`= ${projectID}`
  const candidates = await tx.$queryRaw<{ photoID: string; mediaID: string | null }[]>`
    SELECT photoID,
      CASE WHEN JSON_TYPE(mediaInfo->'$.mediaID') = 'STRING'
           THEN mediaInfo->>'$.mediaID' END AS mediaID
    FROM Photo FORCE INDEX (photo_upload_recent)
    WHERE groupID = ${groupID} AND userID = ${userID}
      AND projectID ${project} AND deletedAt IS NULL
    ORDER BY createdAt DESC
    LIMIT 200`
  const match = candidates.find(row => row.mediaID?.trim() === mediaID)
  if (!match) return null
  return tx.photo.findUniqueOrThrow({
    where: { photoID: match.photoID },
    select: { photoID: true, timestamp: true, antiFakeCode: true },
  })
}
