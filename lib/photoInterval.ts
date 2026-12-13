const MAX_INT32 = 2_147_483_647

// Preserve the old field for rolling deployments. A normal upload clears any previous overflow.
export function photoIntervalFields(timestamp: number, now = Date.now()) {
  const delay = Math.max(now - timestamp, 0)
  return {
    latestPhotoTimeInterval: delay <= MAX_INT32 ? delay : null,
    latestPhotoIntervalOverflowMs: delay > MAX_INT32 ? BigInt(delay) : null,
  }
}

export function memberPhotoInterval(member: {
  latestPhotoTimeInterval: number | null
  latestPhotoIntervalOverflowMs: bigint | null
}) {
  // A previous server version can write a new short interval without clearing the overflow.
  return member.latestPhotoTimeInterval ??
    (member.latestPhotoIntervalOverflowMs == null ? null : Number(member.latestPhotoIntervalOverflowMs))
}
