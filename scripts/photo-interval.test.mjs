import assert from "node:assert/strict"
import { test } from "node:test"
import { memberPhotoInterval, photoIntervalFields } from "../lib/photoInterval.ts"

const now = 1_800_000_000_000
for (const delay of [-100, 0, 1, 2_147_483_647, 2_147_483_648, 30 * 86400000, now]) {
  test(`photo interval ${delay} ms survives a JSON round trip`, () => {
    const fields = photoIntervalFields(now - delay, now)
    const expected = Math.max(0, delay)
    assert.equal(fields.latestPhotoTimeInterval, delay <= 2147483647 ? expected : null)
    assert.equal(fields.latestPhotoIntervalOverflowMs, delay > 2147483647 ? BigInt(expected) : null)
    assert.equal(JSON.parse(JSON.stringify(memberPhotoInterval(fields))), expected)
  })
}

test("old rows and writes from the old app take precedence over stale overflow", () => {
  const fields = { latestPhotoTimeInterval: null, latestPhotoIntervalOverflowMs: null }
  assert.equal(memberPhotoInterval(fields), null)
  assert.equal(memberPhotoInterval({ ...fields, latestPhotoTimeInterval: 12 }), 12)
  assert.equal(memberPhotoInterval({ ...photoIntervalFields(0, now), latestPhotoTimeInterval: 0 }), 0)
})
