import { open, readFile } from "node:fs/promises"
import { nextBatch, loadSample, readCpuTotals } from "../lib/feedBackfillLoad"
import { Prisma, PrismaClient } from "@prisma/client"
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

// Never lock photo rows while holding a feed lock. Live writers set sortTimeMs
// in their link transaction, so a concurrent non-null value must always win.
async function fillMissing(ids: string[]) {
  const values = await db.$queryRaw<Array<{feedID: string; orderMs: bigint}>>`
    SELECT f.feedID, COALESCE(
      CASE WHEN f.feedType = 'PHOTO' THEN (
        SELECT MIN(p.timestamp) FROM TeamFeedPhoto AS fp
        JOIN Photo AS p ON p.photoID = fp.photoID
        WHERE fp.feedID = f.feedID AND p.deletedAt IS NULL AND p.timestamp > 0
      ) END,
      TIMESTAMPDIFF(MICROSECOND, '1970-01-01', f.createdAt) DIV 1000
    ) AS orderMs
    FROM TeamFeed AS f WHERE f.feedID IN (${Prisma.join(ids)}) AND f.sortTimeMs IS NULL`
  if (!values.length) return 0
  const cases = Prisma.join(values.map(v => Prisma.sql`WHEN ${v.feedID} THEN ${v.orderMs}`), " ")
  for (let retry = 0; ; retry++) {
    try {
      return await db.$transaction(async tx => {
        await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = 1`
        return tx.$executeRaw`
          UPDATE TeamFeed FORCE INDEX (PRIMARY)
          SET sortTimeMs = CASE feedID ${cases} ELSE sortTimeMs END
          WHERE feedID IN (${Prisma.join(values.map(v => v.feedID))}) AND sortTimeMs IS NULL`
      }, { timeout: 5000, isolationLevel: "ReadCommitted" })
    } catch (error) {
      const code = error instanceof Prisma.PrismaClientKnownRequestError
        ? String(error.meta?.code ?? error.code) : ""
      if (!["1213", "1205", "P2034"].includes(code) || retry >= 2) throw error
      console.warn("Rolled back backfill chunk", code)
      await delay(2000 * (retry + 1))
    }
  }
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
      updated += await fillMissing(ids)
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
