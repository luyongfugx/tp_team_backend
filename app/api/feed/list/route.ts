import { loadDetails } from "@/lib/feedDetails"
import { loadFeedPage } from "@/lib/feedPageCache"
import { timedRoute } from "@/lib/apiPerformance"
import { Prisma } from "@prisma/client"
import { NextResponse } from "next/server"
import { bad, jsonSafe, ok, readBody, requireTeamMember, requireUser } from "@/app/api/_utils/api"
import { feedInclude, feedPrisma, mapFeed, pageFeedArgs, parseProjectID, validateProjectScope } from "@/app/api/_utils/feed"
import { prisma } from "@/lib/prisma"

export const POST = timedRoute("/api/feed/list", async (req, perf) => {
  try {
    perf.stage("auth")
    const user = await requireUser(req)
    if (!user) return bad("未授权或登录已过期", 401)
    perf.stage("body")
    const body = await readBody(req)
    const projectID = parseProjectID(body.projectID)
    if (Number.isNaN(projectID)) return bad("项目不正确")
    const requestedGroupID = typeof body.groupID === "string" ? body.groupID : ""
    perf.stage("projectLookup")
    const project = projectID == null
      ? null
      : await prisma.project.findFirst({
          where: {
            projectID,
            deletedAt: null,
            ...(requestedGroupID ? { groupID: requestedGroupID } : {}),
          },
          select: { groupID: true },
        })
    if (projectID != null && !project) return bad("项目不存在")
    const groupID = requestedGroupID || project?.groupID || ""
    perf.stage("teamMember")
    if (!(await requireTeamMember(groupID, user.id))) return bad("无团队访问权限", 403)
    perf.fields.groupID = groupID
    perf.stage("projectCheck")
    if (!(await validateProjectScope(groupID, projectID))) return bad("项目不存在")

    const { pageIndex, pageSize, skip, take } = pageFeedArgs(body)
    const teamOnly = body.scope === "teamOnly"
    const where = {
      groupID,
      deletedAt: null,
      ...(projectID == null ? (teamOnly ? { projectID: null } : {}) : { projectID }),
    }
    // Only hydrate relations for the requested page. feedID breaks timestamp ties.
    Object.assign(perf.fields, { projectID, pageIndex, pageSize, scope: projectID != null ? "project" : teamOnly ? "teamOnly" : "all" })
    const origin = async () => {
      perf.stage("totalCount")
      const totalCount = await feedPrisma.teamFeed.count({ where })
      // MySQL sometimes chooses the project index for an unscoped team and sorts all IDs.
      perf.stage("feedIDs")
      const index = projectID == null && !teamOnly
        ? Prisma.sql`FORCE INDEX (feed_group_page)`
        : Prisma.sql`FORCE INDEX (feed_project_page)`
      const scope = projectID != null
        ? Prisma.sql`AND projectID = ${projectID}`
        : teamOnly ? Prisma.sql`AND projectID IS NULL` : Prisma.empty
      const page = skip >= totalCount ? [] : await prisma.$queryRaw<Array<{ feedID: string }>>`
        SELECT feedID FROM TeamFeed ${index}
        WHERE groupID = ${groupID} AND deletedAt IS NULL ${scope}
        ORDER BY sortTimeMs DESC, feedID DESC
        LIMIT ${take} OFFSET ${skip}`
      return { totalCount, page }
    }
    let { totalCount, page } = await loadFeedPage(
      { groupID, projectID, teamOnly, pageIndex, pageSize }, perf, origin,
    )
    perf.stage("feedDetails")
    const getDetails = () => {
      if (!page.length) return []
      const filter = { ...where, feedID: { in: page.map(row => row.feedID) } }
      return loadDetails(filter, user.id, perf, async () =>
        feedPrisma.teamFeed.findMany({ where: filter, include: feedInclude }))
    }
    let details = await getDetails()
    if (details.length !== page.length && perf.fields.cache === "hit") {
      perf.fields.cache = "staleBypass"
      const fresh = await origin()
      totalCount = fresh.totalCount
      page = fresh.page
      perf.stage("feedDetails")
      details = await getDetails()
    }
    perf.stage("dataMapping")
    const byID = new Map(details.map(row => [String(row.feedID), row]))
    const feeds = page.flatMap(({ feedID }) => {
      const row = byID.get(feedID)
      return row ? [row] : []
    })

    const list = feeds.map((feed) => mapFeed(feed, user.id))
    perf.fields.feedCount = list.length
    for (const key of ["feedPhotos", "comments", "likes"] as const) {
      const count = feeds.reduce((n, row) => n + (Array.isArray(row[key]) ? row[key].length : 0), 0)
      perf.fields[key === "feedPhotos" ? "photoCount" : key === "comments" ? "commentCount" : "likeCount"] = count
    }
    perf.stage("jsonSerialize")
    return ok(jsonSafe({
      totalCount,
      pageIndex,
      pageSize,
      hasMore: skip + page.length < totalCount,
      list,
    }))
  } catch (err) {
    console.log("[app/feed/list] error:", err)
    return NextResponse.json({ error: "服务器错误，请稍后再试" }, { status: 500 })
  }
})
