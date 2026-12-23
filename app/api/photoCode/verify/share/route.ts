import { badFor, ok, requireUser, serverError } from "@/app/api/_utils/api"
import { readShareRequest, saveClientShare, ShareInputError } from "@/lib/clientVerificationShare"
import { uploadVerificationImage } from "@/lib/cosSignedUrl"
import { fetchTrustedPhotoRecord } from "@/lib/photoRecord"
import { prisma } from "@/lib/prisma"
import sharp from "sharp"

export const runtime = "nodejs"

export async function POST(req: Request) {
  try {
    const input = await readShareRequest(req)
    const user = await requireUser(req)
    const select = { taskID: true }
    const { taskID } = await saveClientShare(input, user?.id ?? null, {
      lookup: fetchTrustedPhotoRecord,
      upload: async (key, jpeg) => {
        // Publish a decoded preview without EXIF, GPS or trailing data.
        const image = sharp(jpeg, { limitInputPixels: 32_000_000, failOn: "warning" })
        const preview = await image.metadata().then(meta => {
          if (meta.format !== "jpeg") throw new ShareInputError()
          return image.rotate().resize({ width: 2048, height: 2048, fit: "inside", withoutEnlargement: true })
            .jpeg({ quality: 88 }).toBuffer()
        }).catch(() => { throw new ShareInputError() })
        return uploadVerificationImage(key, preview)
      },
      find: id => prisma.photoVerificationTask.findUnique({ where: { id }, select }),
      insert: data => prisma.photoVerificationTask.create({ data, select }),
    })
    return ok({ taskID, shareUrl: `https://h5.timeprint.net/verify/${taskID}` })
  } catch (error) {
    if (error instanceof ShareInputError) return badFor(req)
    return serverError(req)
  }
}
