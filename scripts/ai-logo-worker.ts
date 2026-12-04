import { runLogoJobOnce, expireLogoJobs } from "../lib/ai-logo-jobs"
import { prisma } from "../lib/prisma"
let stopping = false
process.on("SIGTERM", () => { stopping = true })
process.on("SIGINT", () => { stopping = true })
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function main() {
  let cleanupAt = 0
  while (!stopping) {
    try {
      if (Date.now() >= cleanupAt) { await expireLogoJobs(); cleanupAt = Date.now() + 3600000 }
      if (!await runLogoJobOnce()) await sleep(2000)
    } catch { console.warn("[ai-logo-worker] iteration failed; no automatic provider retry"); await sleep(5000) }
  }
}
main().finally(() => prisma.$disconnect())
