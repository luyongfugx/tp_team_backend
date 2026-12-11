import COS from "cos-nodejs-sdk-v5"
import { createHash } from "node:crypto"
import sharp from "sharp"
import { LogoError } from "./logo-generation"

export const MAX_LOGO_RESULT = 6 * 1024 * 1024
export type LogoAsset = { key: string; sha256: string; bytes: number; width?: number; height?: number }
function storage() {
  // Explicit task bucket configuration: never change bucket-wide permissions.
  const Bucket = process.env.AI_LOGO_COS_BUCKET?.trim(), Region = process.env.AI_LOGO_COS_REGION?.trim()
  const SecretId = process.env.AI_LOGO_COS_SECRET_ID?.trim() || process.env.TENCENT_COS_SECRET_ID?.trim()
  const SecretKey = process.env.AI_LOGO_COS_SECRET_KEY?.trim() || process.env.TENCENT_COS_SECRET_KEY?.trim()
  if (!Bucket || !Region || !SecretId || !SecretKey) throw new LogoError("LOGO_STORAGE_UNAVAILABLE", "Logo storage not configured", 503)
  return { cos: new COS({ SecretId, SecretKey, Protocol: "https:" }), Bucket, Region }
}
export function assertLogoStorageConfigured() { storage() }
function checkedKey(key: string) {
  if (!/^timeprint_ai_logo\/jobs\/[a-f0-9-]{36}\.png$/.test(key)) throw new Error("Invalid logo task asset")
  return key
}
export async function uploadLogoAsset(key: string, base64: string): Promise<LogoAsset> {
  checkedKey(key)
  const bytes = Buffer.from(base64, "base64")
  if (bytes.length === 0 || bytes.length > MAX_LOGO_RESULT) throw new LogoError("INVALID_RESULT", "Invalid logo result", 502)
  const image = sharp(bytes, { limitInputPixels: 1048576, failOn: "warning" }), info = await image.metadata()
  if (info.format !== "png" || ![512, 1024].includes(info.width ?? 0) || info.height !== info.width || (info.pages ?? 1) !== 1) throw new LogoError("INVALID_RESULT", "Invalid logo result", 502)
  await image.stats()
  const sha256 = createHash("sha256").update(bytes).digest("hex"), { cos, Bucket, Region } = storage()
  await new Promise<void>((resolve, reject) => cos.putObject({ Bucket, Region, Key: key, Body: bytes,
    ContentLength: bytes.length, ContentType: "image/png", ACL: "private",
    Headers: { "x-cos-meta-sha256": sha256, "x-cos-meta-width": String(info.width), "x-cos-meta-height": String(info.height) },
  }, error => error ? reject(error) : resolve()))
  return { key, sha256, bytes: bytes.length, width: info.width, height: info.height }
}
export async function recoverLogoAsset(key: string): Promise<LogoAsset | null> {
  checkedKey(key); const { cos, Bucket, Region } = storage()
  return new Promise((resolve, reject) => cos.headObject({ Bucket, Region, Key: key }, (error, data) => {
    if (error) { if (error.statusCode === 404) resolve(null); else reject(error); return }
    const headers = data.headers as Record<string, string>
    const sha256 = headers["x-cos-meta-sha256"], bytes = Number(headers["content-length"])
    if (!/^[a-f0-9]{64}$/.test(sha256 ?? "") || !Number.isInteger(bytes) || bytes < 1 || bytes > MAX_LOGO_RESULT) { reject(new Error("Invalid stored logo")); return }
    // Objects uploaded before the 512px change have no dimension metadata.
    const width = Number(headers["x-cos-meta-width"] ?? 1024), height = Number(headers["x-cos-meta-height"] ?? 1024)
    if (![512, 1024].includes(width) || height !== width) { reject(new Error("Invalid stored logo dimensions")); return }
    resolve({ key, sha256, bytes, width, height })
  }))
}
export async function signedLogoAsset(asset: LogoAsset) {
  const stored = await recoverLogoAsset(asset.key)
  if (!stored || stored.sha256 !== asset.sha256 || stored.bytes !== asset.bytes) throw new Error("Invalid stored logo")
  checkedKey(asset.key); const { cos, Bucket, Region } = storage()
  return { url: cos.getObjectUrl({ Bucket, Region, Key: asset.key, Sign: true, Method: "GET", Expires: 900, Protocol: "https:" }),
    sha256: asset.sha256, byte_length: asset.bytes, mime_type: "image/png", width: stored.width, height: stored.height,
    expires_at: new Date(Date.now() + 900000).toISOString() }
}
export async function deleteLogoAsset(key: string) {
  checkedKey(key); const { cos, Bucket, Region } = storage()
  await new Promise<void>((resolve, reject) => cos.deleteObject({ Bucket, Region, Key: key }, error => error && error.statusCode !== 404 ? reject(error) : resolve()))
}
