import { test } from "node:test"
import assert from "node:assert/strict"
import COS from "cos-nodejs-sdk-v5"
import { readPhotoJSON } from "../lib/adminPhotoVerification"
import { signedVerificationImageURL, uploadVerificationImage } from "../lib/cosSignedUrl"
import { validateVerificationImageURL } from "../lib/photoVerification"

const oldJSON = "photocode-json-1330977225"
const newJSON = "photocode-json-local-1330977225"
const oldImages = "photocode-verify-images-1330977225"
const newImages = "photocode-verify-images-local-1330977225"
const region = "ap-singapore"
const key = "verify/client-share/example.jpg"
const url = (bucket: string) => `https://${bucket}.cos.${region}.myqcloud.com/${key}`
process.env.TENCENT_COS_BUCKETS_JSON = JSON.stringify({
  photo_json: { bucket: oldJSON, region }, verify_images: { bucket: oldImages, region },
})
process.env.TENCENT_COS_SECRET_ID = "test-id"
process.env.TENCENT_COS_SECRET_KEY = "test-key"

test("old and new tasks sign their original image, new uploads only use the new bucket", async t => {
  for (const bucket of [newImages, oldImages]) {
    const source = url(bucket)
    assert.equal(validateVerificationImageURL(source)?.objectKey, key)
    assert.equal(new URL(signedVerificationImageURL(key, source)).hostname, new URL(source).hostname)
  }
  for (const bad of [url("unknown"), url(oldImages) + "?x=1", url(newImages).replace(region, "other")]) {
    assert.equal(validateVerificationImageURL(bad), null)
    assert.throws(() => signedVerificationImageURL(key, bad))
  }
  const writes: string[] = []
  t.mock.method(COS.prototype, "putObject", ({Bucket}: {Bucket: string}, done: Function) => {
    writes.push(Bucket)
    done(null)
  })
  assert.equal(await uploadVerificationImage(key, Buffer.from("example")), url(newImages))
  assert.deepEqual(writes, [newImages])
})

test("admin reads both capture and result JSON, falling back only on missing keys", async t => {
  const reads: string[] = []
  let status = 404
  t.mock.method(COS.prototype, "getObject", ({Bucket}: {Bucket: string}, done: Function) => {
    reads.push(Bucket)
    if (Bucket === newJSON && status) return done({statusCode: status})
    done(null, {Body: Buffer.from(JSON.stringify({bucket: Bucket}))})
  })
  for (const name of ["JWRAKEZAW9KF.json", "JWRAKEZAW9KF_verified.json"]) {
    status = 404
    assert.equal((await readPhotoJSON(name)).document.bucket, oldJSON)
    assert.deepEqual(reads.splice(0), [newJSON, oldJSON])
    status = 0
    assert.equal((await readPhotoJSON(name)).document.bucket, newJSON)
    assert.deepEqual(reads.splice(0), [newJSON])
    status = 403
    await assert.rejects(readPhotoJSON(name))
    assert.deepEqual(reads.splice(0), [newJSON])
  }
})
