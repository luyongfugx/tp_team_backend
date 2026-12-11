import { test } from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { CONFIG_KEY, LIVE_STATE, RELEASE_TARGETS, nextPatchVersion, parseReleaseEvent, processRelease, releaseDependencies, verifyAppleSignature, type ReleaseDependencies, type ReleaseTarget } from "../lib/apple-release"

const event = { id: "event-1", versionId: "version-1" }
function fixture(target: ReleaseTarget = RELEASE_TARGETS.stampedit) {
  let draft = "3.1.6", published = "3.1.6", updates = 0, releases = 0
  let otherDraft = "same", otherPublished = "same"
  const version = { appId: "target", bundleId: target.bundleId as string, platform: "IOS", state: LIVE_STATE, version: "3.1.6" }
  const deps: ReleaseDependencies = {
    async version() { return version },
    async snapshot() { return { items: [{ key: target.key, value: draft }, { key: "other", value: otherDraft }], published: { [target.key]: published, other: otherPublished } } },
    async update(value) { updates++; draft = value },
    async publish() { releases++; published = draft; otherPublished = otherDraft },
  }
  return { deps, version, counts: () => ({ updates, releases }), draft: (v: string) => { draft = v },
    published: (v: string) => { published = draft = v }, other: () => { otherDraft = "pending" } }
}

test("signature verifies exact bytes and rejects forgery/malformed headers", () => {
  const body = Buffer.from('{"data":1}')
  const signature = "hmacsha256=" + createHmac("sha256", "secret").update(body).digest("hex")
  assert.equal(verifyAppleSignature(body, signature, "secret"), true)
  for (const header of [null, "x", signature.replace("hmacsha256", "sha256")]) assert.equal(verifyAppleSignature(body, header, "secret"), false)
  assert.equal(verifyAppleSignature(Buffer.from('{ "data":1}'), signature, "secret"), false)
  assert.equal(verifyAppleSignature(body, signature, "wrong"), false)
})
test("patch increment handles multi-digit versions without decimal arithmetic", () => {
  for (const [input, expected] of [["3.1.6", "3.1.7"], ["3.1.9", "3.1.10"], ["2.1.6", "2.1.7"]]) assert.equal(nextPatchVersion(input), expected)
  for (const v of ["3.1", "3.1.6-beta", "", "3.1.-1", "3.1.9007199254740991"]) assert.throws(() => nextPatchVersion(v))
})
test("only official live events are processed; review and ping ignored", () => {
  const data = { type: "appStoreVersionAppVersionStateUpdated", id: "e", attributes: { newValue: LIVE_STATE }, relationships: { instance: { data: { type: "appStoreVersions", id: "v" } } } }
  const parse = () => parseReleaseEvent(Buffer.from(JSON.stringify({ data })))
  assert.deepEqual(parse(), { id: "e", versionId: "v" })
  data.attributes.newValue = "PENDING_DEVELOPER_RELEASE"
  assert.equal(parse(), null)
  assert.equal(parseReleaseEvent(Buffer.from('{"data":{"type":"webhookPing"}}')), null)
  assert.throws(() => parseReleaseEvent(Buffer.from('{')))
})
test("live release updates, publishes and duplicate delivery is a no-op", async () => {
  const f = fixture()
  assert.deepEqual(await processRelease(event, "target", f.deps), { status: "published", version: "3.1.6", value: "3.1.7" })
  assert.equal((await processRelease(event, "target", f.deps)).status, "unchanged")
  assert.deepEqual(f.counts(), { updates: 1, releases: 1 })
})
test("wrong app, bundle, platform or non-live API state cannot write", async () => {
  for (const change of [{ appId: "other" }, { bundleId: "other" }, { platform: "MAC_OS" }, { state: "PENDING_DEVELOPER_RELEASE" }]) {
    const f = fixture(); Object.assign(f.version, change)
    assert.equal((await processRelease(event, "target", f.deps)).status, "ignored")
    assert.deepEqual(f.counts(), { updates: 0, releases: 0 })
  }
})
test("old event never lowers an already published version", async () => {
  const f = fixture(); f.published("3.2.1")
  assert.equal((await processRelease(event, "target", f.deps)).status, "unchanged")
  assert.deepEqual(f.counts(), { updates: 0, releases: 0 })
})
test("unrelated unpublished changes and conflicting target edits block publishing", async () => {
  for (const modify of [(f: ReturnType<typeof fixture>) => f.other(), (f: ReturnType<typeof fixture>) => f.draft("3.9.9")]) {
    const f = fixture(); modify(f)
    await assert.rejects(processRelease(event, "target", f.deps), /apollo_.*(changes|edit)/)
    assert.deepEqual(f.counts(), { updates: 0, releases: 0 })
  }
})
test("retry after failed publish resumes matching draft without rewriting", async () => {
  const f = fixture(), publish = f.deps.publish
  f.deps.publish = async () => { throw new Error("unavailable") }
  await assert.rejects(processRelease(event, "target", f.deps))
  f.deps.publish = publish
  await processRelease(event, "target", f.deps)
  assert.deepEqual(f.counts(), { updates: 1, releases: 1 })
})
test("Portal edit during update stops release", async () => {
  const f = fixture(), update = f.deps.update
  f.deps.update = async value => { await update(value); f.other() }
  await assert.rejects(processRelease(event, "target", f.deps), /apollo_unpublished_changes/)
  assert.deepEqual(f.counts(), { updates: 1, releases: 0 })
})
test("TimeFix updates its own key and cannot be processed as StampEdit", async () => {
  const f = fixture(RELEASE_TARGETS.timefix)
  assert.equal((await processRelease(event, "target", f.deps)).status, "ignored")
  assert.deepEqual(f.counts(), { updates: 0, releases: 0 })
  assert.deepEqual(await processRelease(event, "target", f.deps, RELEASE_TARGETS.timefix), {
    status: "published", version: "3.1.6", value: "3.1.7",
  })
  assert.equal((await f.deps.snapshot()).published.timefix_other_watermark_max_version, "3.1.7")
  assert.equal((await f.deps.snapshot()).published[CONFIG_KEY], undefined)
})
test("missing target key is created on live release and then published", async () => {
  const f = fixture(RELEASE_TARGETS.timefix), snapshot = f.deps.snapshot
  f.deps.snapshot = async () => {
    const result = await snapshot()
    if (!f.counts().updates) result.items = result.items.filter(i => i.key !== RELEASE_TARGETS.timefix.key)
    if (!f.counts().releases) delete result.published[RELEASE_TARGETS.timefix.key]
    return result
  }
  assert.equal((await processRelease(event, "target", f.deps, RELEASE_TARGETS.timefix)).status, "published")
  assert.deepEqual(f.counts(), { updates: 1, releases: 1 })
})
test("Apollo HTTP adapter scopes TimeFix to timeprint and publishes the incremented value", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const deps = releaseDependencies({ target: RELEASE_TARGETS.timefix, appId: "6753891513", keyId: "", issuerId: "", privateKey: "",
    portal: "https://apollo.example", token: "test-token", env: "DEV", operator: "editor", publisher: "publisher" },
    (async (url, init) => { calls.push({ url: String(url), init }); return new Response(null, { status: 204 }) }) as typeof fetch)
  await deps.update("3.3.9")
  await deps.publish("3.3.8")
  assert.equal(calls[0].url, "https://apollo.example/openapi/v1/envs/DEV/apps/timeprint/clusters/default/namespaces/application/items/timefix_other_watermark_max_version?createIfNotExists=true")
  const update = JSON.parse(calls[0].init?.body as string)
  assert.equal(update.key, "timefix_other_watermark_max_version")
  assert.equal(update.value, "3.3.9")
  assert.equal(update.dataChangeCreatedBy, "editor")
  assert.equal(calls[1].init?.method, "POST")
  assert.equal(JSON.parse(calls[1].init?.body as string).releasedBy, "publisher")
})
