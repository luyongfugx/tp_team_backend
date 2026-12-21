// Configured values are upper bounds in seconds. Invalid fields keep the
// previous behavior independently of the rest of the live rollout policy.
const caps = { page: 180, base: 600, photo: 1800, comments: 300, likes: 300, user: 3600 }
export type FeedTTL = Partial<typeof caps>

export function feedTTL(layer: keyof FeedTTL, ttl?: FeedTTL): number {
  const value = ttl?.[layer]
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 10 || value > caps[layer]) {
    if (layer === "page") return 15 + Math.floor(Math.random() * 11)
    return layer === "user" ? 600 : 60
  }
  // Spread expiry across individual keys without exceeding the requested TTL.
  return value - Math.floor(Math.random() * (Math.floor(value / 20) + 1))
}
