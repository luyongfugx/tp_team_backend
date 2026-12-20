import { readFile } from "node:fs/promises"
import { createClient } from "redis"

function makeClient(password: string) {
  const socket = process.env.FEED_REDIS_TEST_SOCKET
  return createClient({
    ...(socket ? {} : { username: "teamfeed", password }),
    socket: {
      ...(socket ? { path: socket } : { host: "tp-feed-cache", port: 6379 }),
      connectTimeout: 500,
      reconnectStrategy: retries => Math.min(30000, 500 * 2 ** Math.min(retries, 6)) + Math.random() * 250,
    },
    disableOfflineQueue: true,
    commandsQueueMaxLength: 4096,
  })
}

let client: ReturnType<typeof makeClient> | undefined
let connecting: Promise<void> | undefined
let failures = 0, openUntil = 0

async function connect() {
  const password = process.env.FEED_REDIS_TEST_SOCKET ? "" :
    (await readFile("/run/secrets/tp-feed-cache-password", "utf8")
      .catch(() => readFile("/run/tp-feed-private/tp-feed-cache-password", "utf8"))).trim()
  const c = makeClient(password)
  c.on("error", () => { /* monitored via bypass counters */ })
  client = c
  await c.connect()
}

export async function cacheCommand<T>(run: (c: ReturnType<typeof makeClient>) => Promise<T>, timeoutMs=10) {
  if (Date.now() < openUntil) return undefined
  if (!client?.isOpen && !connecting) {
    connecting = connect().catch(() => { openUntil = Date.now() + 30000 })
      .finally(() => { connecting = undefined })
  }
  if (!client?.isReady) return undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const value = await Promise.race([
      run(client),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error("cache timeout")), timeoutMs) }),
    ])
    failures = 0
    return value
  } catch {
    if (++failures >= 5) openUntil = Date.now() + 30000
    return undefined
  } finally { clearTimeout(timeout) }
}

export function closeFeedRedis() {
  if (client?.isOpen) client.destroy()
  client = undefined
}
