import assert from "node:assert/strict"
import { test } from "node:test"
import { retryPhotoTransaction } from "../lib/photoUploadRetry.ts"

const failure = code => Object.assign(new Error(code), { code })

test("retry only rolled-back writes, with bounded jitter", async () => {
  const delays = []
  const result = await retryPhotoTransaction(async retry => {
    if (retry < 3) throw failure("P2034")
    return "saved"
  }, async ms => { delays.push(ms) })
  assert.equal(result, "saved")
  assert.equal(delays.length, 3)
  delays.forEach((ms, i) => assert.ok(ms >= 50 * 2 ** i && ms < 100 * 2 ** i))
})

for (const [code, attempts] of [["P2034", 4], ["P2024", 1], ["P2002", 1], ["P2028", 1]]) {
  test(`${code} stops after ${attempts} attempts`, async () => {
    const error = failure(code)
    let count = 0
    await assert.rejects(retryPhotoTransaction(async () => {
      count++
      throw error
    }, async () => {}), err => err === error)
    assert.equal(count, attempts)
  })
}
