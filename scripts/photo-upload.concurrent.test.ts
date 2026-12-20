import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { POST } from "../app/api/photo/upload/route"
import { prisma } from "../lib/prisma"

// Run only on a disposable local schema. Fixtures are retained for inspection.
test("parallel uploads count each photo once", { skip: process.env.RUN_UPLOAD_DB_TEST !== "1" }, async (t) => {
  const url = new URL(process.env.DATABASE_URL!)
  assert.equal(url.hostname, "127.0.0.1")
  assert.equal(url.pathname, "/upload_test")
  t.after(() => prisma.$disconnect())
  const users = await Promise.all(Array.from({ length: 5 }, () => prisma.user.create({ data: {} })))
  const { groupID } = await prisma.team.create({ data: { groupName: "test", ownerID: users[0].id } })
  const tokens = users.map(() => randomUUID())
  for (const [i, user] of users.entries()) {
    await prisma.teamMember.create({ data: { groupID, userID: user.id } })
    await prisma.session.create({ data: { token: tokens[i], userId: user.id, expiresAt: new Date(Date.now() + 60000) } })
  }
  const { projectID } = await prisma.project.create({ data: { groupID, projectName: "test" } })
  async function upload(i: number, key: string, project: number | null = projectID, mediaID = key) {
    const res = await POST(new Request("http://localhost/api/photo/upload", {
      method: "POST", headers: { authorization: "Bearer " + tokens[i] },
      body: JSON.stringify({ groupID, projectID: project, ossFileName: key, mediaInfo: { mediaID },
        takePhotoTimestamp: Date.now(), takePhotoFormatTime: "12:00", takePhotoTimezoneID: "UTC" }),
    }))
    return { status: res.status, ...await res.json() }
  }
  assert.equal((await upload(0, "missing-project", 2147483647)).status, 400)
  const outsider = await prisma.user.create({ data: {} })
  tokens.push(randomUUID())
  await prisma.session.create({ data: { token: tokens[5], userId: outsider.id, expiresAt: new Date(Date.now() + 60000) } })
  assert.equal((await upload(5, "forbidden")).status, 403)
  for (const mode of ["single", "shared", "duplicate", "media"] as const) {
    const responses = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      upload(mode === "shared" ? i % 5 : 0, mode === "duplicate" ? mode : mode + i,
        mode === "media" ? null : projectID, mode === "media" ? "same-media" : undefined)))
    const ids = new Set(responses.map(r => r.photoID))
    const failures = responses.filter(r => r.status !== 200 || !r.photoID).length
    t.diagnostic(JSON.stringify({ mode, failures, ids: ids.size }))
    assert.equal(failures, 0)
    assert.equal(ids.size, mode === "duplicate" || mode === "media" ? 1 : 50)
  }
  assert.equal(await prisma.photo.count({ where: { groupID } }), 102)
  const links = await prisma.teamFeedPhoto.findMany({ where: { groupID }, select: { photoID: true } })
  assert.equal(links.length, 102)
  assert.equal(new Set(links.map(link => link.photoID)).size, 102)
  assert.equal(await prisma.teamFeed.count({ where: { groupID, sortTimeMs: null } }), 0)
  assert.equal((await prisma.project.findUniqueOrThrow({ where: { projectID } })).photoCount, 101)
  for (const member of await prisma.teamMember.findMany({ where: { groupID } })) {
    assert.equal(member.photoCount, member.userID === users[0].id ? 62 : 10)
  }
})
