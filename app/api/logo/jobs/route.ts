import { createJob, jobFailure, ownerHash, readJobInput } from "@/lib/ai-logo-jobs"
export const runtime = "nodejs"
export async function POST(req: Request) {
  try {
    const owner = ownerHash(req), { id, inputJSON } = await readJobInput(req)
    return Response.json(await createJob(owner, id, inputJSON), { status: 202, headers: { "Cache-Control": "no-store" } })
  } catch (error) { return jobFailure(error) }
}
