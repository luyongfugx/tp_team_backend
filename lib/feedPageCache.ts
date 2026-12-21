import { feedTTL, type FeedTTL } from "./feedTTL"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { cacheCommand } from "./feedRedis"
import { prisma } from "./prisma"
import type { RequestTiming } from "./apiPerformance"

type Page = { totalCount: number; page: Array<{feedID:string}> }
type Options = { groupID:string; projectID:number|null; teamOnly:boolean; pageIndex:number; pageSize:number }
type Policy = { mode:"shadow"|"canary"; percent:number; namespace:string; large?:number; compare?:boolean; layers?:Record<string,number>; ttl?:FeedTTL }
export const MAX_FEED_PERCENT = 30
let stopped = false

export function teamBucket(groupID: string) {
  return createHash("sha256").update(groupID).digest().readUInt32BE(0) % 100
}

export async function policy(): Promise<Policy | null> {
  if (stopped || !process.env.ERROR_LOG_FILE) return null
  try {
    const input = await readFile(join(dirname(process.env.ERROR_LOG_FILE), "feed-cache.json"), "utf8")
    const p = JSON.parse(input)
    if (!["shadow", "canary"].includes(p.mode) || !Number.isInteger(p.percent) ||
      p.percent < 0 || p.percent > MAX_FEED_PERCENT || typeof p.namespace !== "string" ||
      !/^[a-zA-Z0-9_-]{1,32}$/.test(p.namespace)) return null
    return p
  } catch { return null }
}

export async function revision(groupID: string) {
  const row = await prisma.teamFeedRevision.findUnique({ where: { groupID }, select: { revision: true } })
  return String(row?.revision ?? 0)
}

export function pageKey(o: Options, namespace: string, version: string) {
  const scope = o.projectID !== null ? "project-" + o.projectID : o.teamOnly ? "team-only" : "all"
  return ["tp", "feed", namespace, Buffer.from(o.groupID).toString("base64url"), version, scope, o.pageIndex, o.pageSize].join(":")
}

function decode(raw: string, size: number): Page | null {
  try {
    const { totalCount, ids } = JSON.parse(raw)
    if (!Number.isSafeInteger(totalCount) || totalCount < 0 || !Array.isArray(ids) ||
      ids.length !== Math.min(totalCount, size) || new Set(ids).size !== ids.length ||
      !ids.every(id => typeof id === "string" && id.length > 0 && id.length <= 191)) return null
    return { totalCount, page: ids.map(feedID => ({ feedID })) }
  } catch { return null }
}

function encode(result: Page) {
  return JSON.stringify({ totalCount: result.totalCount, ids: result.page.map(row => row.feedID) })
}

const running = new Map<string, Promise<Page>>()
export async function loadFeedPage(o: Options, perf: RequestTiming, origin: () => Promise<Page>): Promise<Page> {
  if (o.pageIndex !== 1 || ![20,100].includes(o.pageSize)) return origin()
  perf.stage("cachePolicy")
  const p = await policy()
  if (!p) return origin()
  const bucket = teamBucket(o.groupID)
  const limit = o.pageSize === 100 ? p.large : p.percent
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0 || limit > MAX_FEED_PERCENT) return origin()
  const shadow = p.mode === "shadow" || (o.pageSize === 100 && p.compare === true && bucket < limit)
  const serve = !shadow && bucket < limit
  Object.assign(perf.fields, { bucket, cohort: serve ? "canary" : shadow ? "shadow" : "control" })
  if (!shadow && !serve) {
    perf.fields.cache = "control"
    return origin()
  }
  perf.stage("version")
  const v = await revision(o.groupID).catch(() => null)
  if (v === null) { perf.fields.cache = "versionBypass"; return origin() }
  const key = pageKey(o, p.namespace, v)
  perf.stage("redisRead")
  const raw = await cacheCommand(c => c.get(key))
  if (raw === undefined) { perf.fields.cache = "unavailable"; return origin() }
  const cached = raw === null ? null : decode(raw, o.pageSize)
  if (cached && serve) {
    perf.fields.cache = "hit"
    return cached
  }
  const pending = running.get(key)
  if (pending && serve) {
    perf.fields.cache = "coalesced"
    perf.stage("waitForPage")
    return pending
  }
  const load = async () => {
    const result = await origin()
    perf.stage("versionCheck")
    const after = await revision(o.groupID).catch(() => null)
    if (v !== after) {
      perf.fields.cache = "versionChanged"
      return result
    }
    if (cached) {
      const match = encode(cached) === encode(result)
      perf.fields.cache = match ? "match" : "mismatch"
      if (!match) stopped = true
      return result
    }
    perf.stage("redisWrite")
    const saved = await cacheCommand(c => c.set(key, encode(result), { EX: feedTTL("page", p.ttl) }))
    perf.fields.cache = saved ? "miss" : "writeBypass"
    return result
  }
  if (!serve) return load()
  const promise = load()
  running.set(key, promise)
  try { return await promise } finally { running.delete(key) }
}
