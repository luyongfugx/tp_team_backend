import { timedRoute } from "@/lib/apiPerformance"
import { checkPhotoCodeConnection, PhotoCodeRequestError, readPhotoCodeBody } from "@/lib/photoCodeRequest"
import { NextResponse } from "next/server"
import { bad, ok } from "@/app/api/_utils/api"
import { prisma } from "@/lib/prisma"
import { publicVerificationTask } from "@/lib/photoVerification"

const verificationTasks = (prisma as unknown as { photoVerificationTask: any }).photoVerificationTask

export const POST = timedRoute("/api/photoCode/verify/task/status", async (req, perf) => {
  try {
    const body = await readPhotoCodeBody(req, perf)
    const taskID = typeof body.taskID === "string" ? body.taskID.trim() : ""
    if (!taskID || taskID.length > 100) throw new PhotoCodeRequestError("task_invalid")
    checkPhotoCodeConnection(req)
    perf.stage("readTask")
    const task = await verificationTasks.findFirst({ where: { taskID } })
    checkPhotoCodeConnection(req)
    if (!task) return bad("任务不存在", 404)
    perf.stage("jsonSerialize")
    return ok(publicVerificationTask(task))
  } catch (error) {
    if (error instanceof PhotoCodeRequestError) {
      perf.fields.failureReason = error.message
      return bad(error.clientMessage, error.status)
    }
    console.log("[photoCode/verify/task/status] error:", error)
    return NextResponse.json({ error: "服务器错误，请稍后再试" }, { status: 500 })
  }
})
