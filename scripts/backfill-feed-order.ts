import { open, readFile } from "node:fs/promises"
import { refreshFeedOrder } from "../lib/feedOrder"
import { nextBatch, loadSample, readCpuTotals } from "../lib/feedBackfillLoad"
import { PrismaClient } from "@prisma/client"
import { setTimeout as delay } from "node:timers/promises"

const db = new PrismaClient()

async function cpu() {
  return readCpuTotals((await readFile("/proc/stat", "utf8")).split("\n")[0])
}

// The backend logs upload errors and slow writes. Read only the end of its
// local log and avoid printing any request data.
async function recentUploadAlert() {
  const path = process.env.ERROR_LOG_FILE
  if (!path) throw new Error("ERROR_LOG_FILE is required for upload monitoring")
  const file = await open(path, "r")
  try {
    const { size } = await file.stat()
    const buf = Buffer.alloc(Math.min(size, 65536))
    await file.read(buf, 0, buf.length, size - buf.length)
    return buf.toString().split("\n").some(line => {
      if (!line.includes("[app/photo/upload]") && !line.includes("P2024")) return false
      const timestamp = line.match(/"timestamp":"([^"]+)"/)?.[1]
      return timestamp && Date.now() - Date.parse(timestamp) < 30000
    })
  } finally {
    await file.close()
  }
}

async function pressure(before: Awaited<ReturnType<typeof cpu>>) {
  await delay(500)
  const after = await cpu()
  const rows = await db.$queryRaw<Array<{Variable_name: string; Value: string}>>`
    SHOW GLOBAL STATUS WHERE Variable_name IN ('Threads_running','Innodb_row_lock_current_waits')`
  const counters = new Map(rows.map(row => [row.Variable_name, Number(row.Value)]))
  const sample = loadSample(before, after, Number(counters.get("Threads_running")))
  const locks = counters.get("Innodb_row_lock_current_waits")
  const alert = await recentUploadAlert()
  return { ...sample, locks, alert, pause: sample.pause || locks !== 0 || alert }
}

async function main() {
  const pending = await db.teamFeed.count({ where: { sortTimeMs: null } })
  console.log({ pending })
  if (!process.argv.includes("--apply")) return
  // /proc/stat must describe the database host, not a remote developer machine.
  const [host] = await db.$queryRaw<Array<{name: string}>>`SELECT @@hostname AS name`
  if (!process.env.FEED_DB_HOSTNAME || process.env.FEED_DB_HOSTNAME !== host.name) {
    throw new Error("Run on the MySQL host with FEED_DB_HOSTNAME set to its hostname")
  }
  let cursor = ""
  let updated = 0
  let state = { size: 100, stable: 0 }
  let before = await cpu()
  let slow = false
  let batches = 0
  while (true) {
    const sample = await pressure(before)
    if (sample.pause) {
      console.warn("Paused", sample)
      state = { size: 100, stable: 0 }
      await delay(10000)
      before = await cpu()
      continue
    }
    if (batches) state = nextBatch(state.size, state.stable, sample, slow)
    before = await cpu()
    slow = false
    const rows = await db.teamFeed.findMany({
      where: { sortTimeMs: null, ...(cursor ? { feedID: { gt: cursor } } : {}) },
      orderBy: { feedID: "asc" },
      select: { feedID: true },
      take: state.size,
    })
    if (!rows.length) break
    for (let start = 0; start < rows.length; start += 100) {
      const ids = rows.slice(start, start + 100).map(row => row.feedID)
      const started = Date.now()
      updated += await db.$transaction(async tx => {
        await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = 2`
        return refreshFeedOrder(tx, ids, true)
      }, { timeout: 5000 })
      cursor = ids[ids.length - 1]
      if (Date.now() - started > 250) {
        slow = true
        break
      }
    }
    if (++batches % 20 === 1) console.log({ updated, pending, size: state.size, ...sample })
  }
  const remaining = await db.teamFeed.count({ where: { sortTimeMs: null } })
  console.log({ updated, remaining })
  if (remaining) process.exitCode = 1
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => db.$disconnect())
