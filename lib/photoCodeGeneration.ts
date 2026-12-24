import { randomInt } from "crypto"

// Emit one canonical glyph per OCR-confusable group. The OCR service uses
// the same mapping: 0/Q/C/D->O, 1/L->I, 2/7->Z, 5/3->S, 8->B,
// 6/G->9, H/4->A, V->Y. J is excluded only from new codes due to OCR ambiguity.
const PHOTO_CODE_ALPHABET = "9ABFIKMNOPRSTUWXYZ"
// Keep the existing minimum and stay within PhotoCode.code VARCHAR(14).
export type PhotoCodeLength = 12 | 13 | 14
export const DEFAULT_PHOTO_CODE_LENGTH: PhotoCodeLength = 12

export function parsePhotoCodeLength(value: unknown): PhotoCodeLength | null {
  if (value === undefined) return DEFAULT_PHOTO_CODE_LENGTH
  if (typeof value === "string" && /^\d{2}$/.test(value)) value = Number(value)
  return value === 12 || value === 13 || value === 14 ? value : null
}

export function generatePhotoCode(length: PhotoCodeLength = DEFAULT_PHOTO_CODE_LENGTH) {
  let code = ""
  for (let index = 0; index < length; index += 1) {
    code += PHOTO_CODE_ALPHABET[randomInt(PHOTO_CODE_ALPHABET.length)]
  }
  return code
}

