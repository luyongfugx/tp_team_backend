import { cancelJob, getJob, jobFailure, jobID, ownerHash } from "@/lib/ai-logo-jobs"
export const runtime = "nodejs"
type Context = { params: Promise<{ id: string }> }
export async function GET(req: Request, context: Context) {
  try { return Response.json(await getJob(ownerHash(req), jobID((await context.params).id)), { headers: { "Cache-Control": "no-store" } }) }
  catch (error) { return jobFailure(error) }
}
export async function DELETE(req: Request, context: Context) {
  try { return Response.json(await cancelJob(ownerHash(req), jobID((await context.params).id)), { headers: { "Cache-Control": "no-store" } }) }
  catch (error) { return jobFailure(error) }
}
