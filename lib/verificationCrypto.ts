// Server only. No key material in browser bundles or API errors.
import { createDecipheriv } from "node:crypto"

function bytes(value: unknown, size?: number) {
  if (typeof value !== "string") throw new Error("Missing field")
  const raw = Buffer.from(value, "base64")
  if ((size !== undefined && raw.length !== size) || raw.toString("base64") !== value) throw new Error("Invalid encoding")
  return raw
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid verification document")
  return value as Record<string, unknown>
}

export function decodePhotoJSON(buffer: Buffer, objectKey: string) {
  const limit = 5 * 1024 * 1024
  if (buffer.length > Math.ceil(limit / 3) * 4 + 256) throw new Error("COS JSON exceeds size limit")
  try {
    const envelope = object(JSON.parse(buffer.toString("utf8").replace(/^\uFEFF/, "")))
    if (!["iv", "kid", "tag", "ciphertext"].some(key => key in envelope) &&
        (envelope.version === undefined || envelope.version === 1)) {
      if (buffer.length > limit) throw new Error("Oversize document")
      return { document: envelope, encryption: { version: 1, kid: null } }
    }
    const match = /(?:^|\/)([A-Z0-9]{12})(_verified)?\.json$/.exec(objectKey)
    const { version, kid } = envelope
    if (!match || version !== 2 || Object.keys(envelope).length !== 5 ||
        typeof kid !== "number" || !Number.isInteger(kid) || kid < 1 || kid > 999999999) throw new Error("Invalid envelope")
    const key = bytes(process.env[`VERIFICATION_AES_KEY_${kid}`], 32)
    const decipher = createDecipheriv("aes-256-gcm", key, bytes(envelope.iv, 12), { authTagLength: 16 })
    const purpose = match[2] ? "verified" : "capture"
    decipher.setAAD(Buffer.from(`timeprint|2|${purpose}|${match[1]}|${kid}`))
    decipher.setAuthTag(bytes(envelope.tag, 16))
    const plain = Buffer.concat([decipher.update(bytes(envelope.data)), decipher.final()])
    if (plain.length > limit) throw new Error("Oversize document")
    return { document: object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain))), encryption: { version, kid } }
  } catch {
    throw new Error("验真文件无效或无法解密，请检查密钥配置")
  }
}
