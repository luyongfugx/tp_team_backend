import { setTimeout as delay } from "node:timers/promises"

// Only retry a transaction that the database has rolled back. Never replay
// an ambiguous commit, a connection timeout, or post-commit feed operations.
export async function retryPhotoTransaction<T>(
  attempt: (retry: number) => Promise<T>,
  sleep: (ms: number) => Promise<void> = delay,
): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await attempt(retry)
    } catch (error) {
      if (retry >= 3 || !(error instanceof Error && "code" in error && error.code === "P2034")) throw error
      const base = 50 * 2 ** retry
      await sleep(base + Math.floor(Math.random() * base))
    }
  }
}
