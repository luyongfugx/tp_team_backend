"use client"

import { useCallback, useEffect, useState } from "react"
import { LocalBadge, LocalVerification } from "./local-verification"
import type { localSummary } from "@/lib/photo-verification-local"
import { ScanSearch, AlertTriangle, CheckCircle2, Clock3, Cloud, Cpu, FileJson, Image as ImageIcon, Loader2, Route, ShieldCheck, XCircle, X } from "lucide-react"
import { authenticatedFetch } from "@/lib/client-auth"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"

import { recognitionTotalMs, formatRecognitionTime } from "@/lib/photo-verification-timing"

function sourceLabel(source: "client" | "server", chinese: boolean) {
  if (source === "client") return chinese ? "客户端验真" : "Client verification"
  return chinese ? "服务端验真" : "Server verification"
}

type Outcome = "all" | "success" | "failure"

type Task = {
  verificationSource: "client" | "server"
  taskID: string
  userID: string | null
  status: "PENDING" | "PROCESSING" | "SUCCEEDED" | "FAILED"
  photoCode: string | null
  verified: boolean | null
  errorCode: string | null
  errorMessage: string | null
  verificationProgress: unknown
  createdAt: string
  localDetection?: ReturnType<typeof localSummary>
  recognitionTotalMs?: number | null
  completedAt: string | null
  user: { id: string; email: string; userName: string | null; shortName: string | null } | null
}

type JSONDocument = { encryption?: { version: number; kid: number | null }; objectKey: string | null; document: Record<string, unknown> | null; error: string | null }
type Detail = {
  task: Task & { result: Record<string, unknown> | null; imageObjectKey: string; resultObjectKey: string | null }
  image: { objectKey: string; url: string | null; error: string | null }
  sourceJSON: JSONDocument
  verifyJSON: JSONDocument
  analysis: {
    passed: boolean
    summary: string
    errorCode: string | null
    errorMessage: string | null
    failedStages: string[]
    mismatches: Array<{ field: string; reason: string; detail?: unknown }>
    recognitionTraces: Array<{
      field: "photoCode" | "time" | "address"
      label: string
      priority: string | null
      finalProvider: string | null
      finalModel: string | null
      fallbackUsed: boolean
      attempts: Array<{
        provider: "local" | "deepseek" | "unknown"
        model: string | null
        scope: string | null
        recognized: string | null
        verified: boolean | null
        usable: boolean | null
        similarity: number | null
        error: string | null
        errorMessage: string | null
        retryCount: number | null
        requestErrors: Array<{ type: string; message: string }>
        http: { status: number | null; contentType: string | null; requestId: string | null; mode: string | null } | null
      }>
    }>
  }
}

type Payload = {
  tasks: Task[]
  pagination: { page: number; pageSize: number; totalCount: number; totalPages: number }
}

function isChinese(locale: string) {
  return locale.toLowerCase().startsWith("zh")
}

function statusLabel(task: Task, chinese: boolean) {
  if (task.verified === true) return chinese ? "通过" : "Passed"
  if (task.status === "FAILED" || task.verified === false) return chinese ? "失败" : "Failed"
  if (task.status === "PROCESSING") return chinese ? "处理中" : "Processing"
  return chinese ? "等待中" : "Pending"
}

function JSONViewer({ value, error }: { value: Record<string, unknown> | null; error: string | null }) {
  if (error) return <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">{error}</div>
  if (!value) return <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground">No JSON document</div>
  return <pre className="max-h-[62vh] overflow-auto rounded-lg bg-slate-950 p-4 text-xs leading-5 text-slate-100">{JSON.stringify(value, null, 2)}</pre>
}

function TimingBreakdown({ value, chinese }: { value: unknown; chinese: boolean }) {
  const timing = value && typeof value === "object" ? value as Record<string, unknown> : null
  const steps = Array.isArray(timing?.steps) ? timing.steps.filter((v): v is Record<string, unknown> => !!v && typeof v === "object") : []
  const labels: Record<string, string> = {
    "image.download": "下载验真图片", "cos.image_download": "COS 图片下载", "cos.json_download": "COS 原始 JSON 下载",
    "cos.result_upload": "COS 结果 JSON 上传", "verify.total": "验真处理总计", "ocr.photo_code": "照片码识别",
    "ocr.photo_code_region": "照片码区域识别", "ocr.region": "局部文字识别", "ocr.clock": "时钟识别",
    "verify.clock_recovery": "本地大号时钟补识别", "verify.digital_recovery": "本地数码时钟补识别",
    "verify.meridiem_recovery": "本地上午/下午标记补识别",
    "ocr.model_load": "加载识别模型", "verify.section": "字段核验", "verify.local_region": "本地优先识别与兜底",
    "verify.vision_region": "视觉模型识别比对", "vision.recognize": "视觉模型请求", "vision.request": "DeepSeek 视觉 HTTP 请求", "text.normalize_time": "DeepSeek 文字时间解析（含重试）",
    "text.normalize_time.attempt": "DeepSeek 文字调用", "text.normalize_time.http": "DeepSeek 文字 HTTP 请求",
    "verify.local_content": "局部异常检测", "verify.content": "照片内容比对", "verify.blind_watermark": "盲水印检查", "callback.progress": "进度回调等待",
  }
  const ms = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? `${(v / 1000).toFixed(3)} s` : "—"
  return <section className="rounded-xl border p-4">
    <h3 className="font-semibold">{chinese ? "步骤耗时" : "Step timings"}</h3>
    {!steps.length ? <p className="mt-2 text-sm text-muted-foreground">{chinese ? "该记录暂无耗时数据，部署后新任务会自动记录。" : "No timing data. New tasks will record timings after deployment."}</p> : <>
      <p className="my-2 text-sm text-muted-foreground">{chinese ? "服务端总耗时（最终结果回调前）" : "Server elapsed time before final callback"}: {ms(timing?.totalMs)} · {chinese ? "父步骤包含子步骤，请勿重复相加。" : "Parent timings include child steps; do not sum overlapping rows."}</p>
      <div className="overflow-x-auto"><table className="w-full text-left text-xs"><thead><tr className="border-b"><th className="p-2">{chinese ? "步骤 / 文件 / 区域" : "Step / file / region"}</th><th className="p-2">{chinese ? "开始" : "Start"}</th><th className="p-2">{chinese ? "耗时" : "Duration"}</th><th className="p-2">{chinese ? "大小" : "Size"}</th><th className="p-2">{chinese ? "状态" : "Status"}</th></tr></thead><tbody>{steps.map((step, index) => <tr key={index} className="border-b align-top">
        <td className="p-2"><div>{step.parentId != null ? "↳ " : ""}{chinese ? labels[String(step.name)] || String(step.name) : String(step.name)}</div><div className="mt-1 break-all text-muted-foreground">{[step.section_name, step.scope, step.bucket, step.object_path, step.provider, step.model,
          step.imageSource === "url" ? (chinese ? "公开图片 URL" : "Public image URL") : step.imageSource === "base64" ? "Base64" : null,
          typeof step.attempt === "number" ? (chinese ? `第 ${step.attempt} 次调用` : `Attempt ${step.attempt}`) : null,
          typeof step.httpStatus === "number" ? `HTTP ${step.httpStatus}` : null].filter(v => typeof v === "string").join(" · ")}</div><div className="text-muted-foreground">#{String(step.id ?? index + 1)}{step.parentId != null ? ` ← #${String(step.parentId)}` : ""}</div></td>
        <td className="whitespace-nowrap p-2">{ms(step.startMs)}</td><td className="whitespace-nowrap p-2 font-semibold">{ms(step.durationMs)}</td><td className="whitespace-nowrap p-2">{typeof step.bytes === "number" ? `${(step.bytes / 1024).toFixed(1)} KiB` : "—"}</td><td className={`p-2 ${(step.status === "error" || step.outcome === "failed") ? "text-red-600" : "text-emerald-600"}`}>{(step.status === "error" || step.outcome === "failed") ? (chinese ? "执行失败" : "Error") : (chinese ? "已执行" : "Executed")} {typeof step.errorType === "string" ? step.errorType : ""}</td>
      </tr>)}</tbody></table></div>
      {typeof timing?.droppedSteps === "number" && timing.droppedSteps > 0 && <p className="mt-2 text-xs text-muted-foreground">{chinese ? "达到记录上限，部分步骤未展示：" : "Trace limit reached; omitted steps: "}{timing.droppedSteps}</p>}
    </>}
  </section>
}

export function PhotoVerificationRecords({ token, locale, refreshKey = 0 }: { token: string; locale: string; refreshKey?: number }) {
  const chinese = isChinese(locale)
  const [outcome, setOutcome] = useState<Outcome>("all")
  const [page, setPage] = useState(1)
  const [payload, setPayload] = useState<Payload | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [detail, setDetail] = useState<Detail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [tab, setTab] = useState<"local" | "analysis" | "trace" | "timings" | "image" | "source" | "verify">("trace")

  const load = useCallback(async () => {
    setLoading(true)
    setError("")
    try {
      const url = new URL("/api/admin/photo-verifications", window.location.origin)
      url.searchParams.set("outcome", outcome)
      url.searchParams.set("page", String(page))
      url.searchParams.set("pageSize", "30")
      const response = await authenticatedFetch(url.toString(), token, { headers: { "x-locale": locale } })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || "Request failed")
      setPayload(data)
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Request failed")
    } finally {
      setLoading(false)
    }
  }, [locale, outcome, page, refreshKey, token])

  useEffect(() => { load() }, [load])

  async function openDetail(taskID: string, initialTab: "trace" | "local" = "trace") {
    setDetailLoading(true)
    setError("")
    setTab(initialTab)
    try {
      const response = await authenticatedFetch(`/api/admin/photo-verifications/${encodeURIComponent(taskID)}`, token, {
        headers: { "x-locale": locale },
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || "Request failed")
      setDetail(data)
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Request failed")
    } finally {
      setDetailLoading(false)
    }
  }

  const filters: Array<{ value: Outcome; label: string }> = [
    { value: "all", label: chinese ? "全部" : "All" },
    { value: "success", label: chinese ? "验真成功" : "Passed" },
    { value: "failure", label: chinese ? "验真失败" : "Failed" },
  ]

  return (
    <div className="space-y-4">
      <Card className="rounded-lg">
        <CardHeader className="gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <CardTitle className="flex items-center gap-2 text-lg"><ShieldCheck className="size-5" />{chinese ? "用户验真记录" : "Photo verification records"}</CardTitle>
            <CardDescription>{chinese ? "查看全部用户的验真结果和 COS 原始文件，分析失败原因。" : "Review user verification results, COS artifacts, and failure diagnostics."}</CardDescription>
          </div>
          <Button variant="outline" onClick={load} disabled={loading}>{loading && <Loader2 className="size-4 animate-spin" />}{chinese ? "刷新" : "Refresh"}</Button>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap gap-2">
            {filters.map((filter) => (
              <Button
                key={filter.value}
                variant={outcome === filter.value ? "default" : "outline"}
                onClick={() => { setOutcome(filter.value); setPage(1) }}
              >
                {filter.label}
              </Button>
            ))}
          </div>
          {error && <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{error}</div>}
          {loading && !payload ? <div className="p-8 text-center text-muted-foreground"><Loader2 className="mx-auto size-6 animate-spin" /></div> : (
            <div className="overflow-hidden rounded-lg border">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[1020px] text-left text-sm">
                  <thead className="border-b bg-muted/50 text-xs text-muted-foreground"><tr>
                    <th className="px-4 py-3">{chinese ? "提交时间" : "Submitted"}</th>
                    <th className="px-4 py-3">{chinese ? "用户" : "User"}</th>
                    <th className="px-4 py-3">PhotoCode</th>
                    <th className="px-4 py-3">{chinese ? "状态" : "Status"}</th>
                    <th className="px-4 py-3">{chinese ? "局部检测" : "Local detection"}</th>
                    <th className="px-4 py-3" title={chinese ? "服务端识别总耗时（最终结果回调前，不含客户端上传与轮询）" : "Server elapsed time before final callback; excludes client upload and polling"}>{chinese ? "识别总耗时" : "Recognition total"}</th>
                    <th className="px-4 py-3">{chinese ? "错误" : "Error"}</th>
                    <th className="px-4 py-3">{chinese ? "操作" : "Action"}</th>
                  </tr></thead>
                  <tbody className="divide-y">
                    {(payload?.tasks || []).map((task) => {
                      const passed = task.verified === true
                      const failed = task.status === "FAILED" || task.verified === false
                      return <tr key={task.taskID} className="hover:bg-muted/40">
                        <td className="px-4 py-3 text-muted-foreground">{new Date(task.createdAt).toLocaleString()}</td>
                        <td className="px-4 py-3"><div className="font-medium">{task.user?.userName || task.user?.shortName || task.user?.email || (chinese ? "游客" : "Guest")}</div><div className="text-xs text-muted-foreground">{task.user?.email || ""}</div></td>
                        <td className="px-4 py-3 font-mono">{task.photoCode || "-"}
                          <div className="mt-1 font-sans text-xs text-muted-foreground">{sourceLabel(task.verificationSource, chinese)}</div>
                        </td>
                        <td className="px-4 py-3"><span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium ${passed ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300" : failed ? "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300" : "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300"}`}>{passed ? <CheckCircle2 className="size-3.5" /> : failed ? <XCircle className="size-3.5" /> : <Loader2 className="size-3.5 animate-spin" />}{statusLabel(task, chinese)}</span></td>
                        <td className="px-4 py-3">{task.localDetection ? (
                          <button type="button" className="rounded-lg text-left hover:underline focus-visible:ring-2" disabled={detailLoading}
                            onClick={() => openDetail(task.taskID, "local")}>
                            <LocalBadge status={task.localDetection.status} chinese={chinese} />
                            {task.localDetection.observing && <span className="block text-center text-xs text-muted-foreground">{chinese ? "仅观察" : "Observe only"}</span>}
                          </button>
                        ) : <span className="text-muted-foreground">—</span>}</td>
                        <td className="whitespace-nowrap px-4 py-3 tabular-nums">{formatRecognitionTime(task.recognitionTotalMs)}</td>
                        <td className="max-w-[280px] truncate px-4 py-3 text-muted-foreground">{[task.errorCode, task.errorMessage].filter(Boolean).join(" · ") || "-"}</td>
                        <td className="px-4 py-3"><Button size="sm" variant="outline" disabled={detailLoading} onClick={() => openDetail(task.taskID)}>{chinese ? "查看详情" : "Details"}</Button></td>
                      </tr>
                    })}
                  </tbody>
                </table>
              </div>
              {!loading && !payload?.tasks.length && <div className="p-8 text-center text-sm text-muted-foreground">{chinese ? "暂无验真记录" : "No verification records"}</div>}
            </div>
          )}
          {payload && <div className="flex items-center justify-between text-sm text-muted-foreground"><span>{chinese ? `共 ${payload.pagination.totalCount} 条` : `${payload.pagination.totalCount} records`}</span><div className="flex items-center gap-2"><Button size="sm" variant="outline" disabled={page <= 1 || loading} onClick={() => setPage((value) => value - 1)}>{chinese ? "上一页" : "Previous"}</Button><span>{page} / {payload.pagination.totalPages}</span><Button size="sm" variant="outline" disabled={page >= payload.pagination.totalPages || loading} onClick={() => setPage((value) => value + 1)}>{chinese ? "下一页" : "Next"}</Button></div></div>}
        </CardContent>
      </Card>

      {(detail || detailLoading) && <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-3 md:p-8" onMouseDown={(event) => { if (event.target === event.currentTarget && !detailLoading) setDetail(null) }}>
        <div className="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border bg-background shadow-2xl">
          <div className="flex items-start justify-between gap-4 border-b p-4 md:p-5"><div><h2 className="text-lg font-semibold">{chinese ? "验真记录详情" : "Verification detail"}</h2><p className="mt-1 font-mono text-xs text-muted-foreground">{detail?.task.taskID} {detail && sourceLabel(detail.task.verificationSource, chinese)}</p></div><Button size="icon" variant="ghost" onClick={() => setDetail(null)} disabled={detailLoading}><X className="size-5" /></Button></div>
          {detailLoading ? <div className="flex min-h-80 items-center justify-center"><Loader2 className="size-8 animate-spin text-muted-foreground" /></div> : detail && <>
            <div className="border-b px-4 py-3 text-sm" title={chinese ? "最终结果回调前的服务端总耗时，不含客户端上传与轮询；并行步骤不累加。" : "Server wall time before final callback, excluding client upload and polling."}>
              {chinese ? "识别总耗时" : "Recognition total"}: <strong className="tabular-nums">{formatRecognitionTime(recognitionTotalMs(detail.task.result))}</strong>
            </div>
            <div className="flex flex-wrap gap-2 border-b p-3">
              {([
                ["analysis", chinese ? "失败分析" : "Analysis", AlertTriangle],
                ["trace", chinese ? "识别过程" : "Recognition trace", Route],
                ["local", chinese ? "局部检测" : "Local detection", ScanSearch],
                ["timings", chinese ? "步骤耗时" : "Step timings", Clock3],
                ["image", chinese ? "验真图片" : "Image", ImageIcon],
                ["source", "photocode.json", FileJson],
                ["verify", "verify.json", FileJson],
              ] as const).map(([value, label, Icon]) => <Button key={value} size="sm" variant={tab === value ? "default" : "outline"} onClick={() => setTab(value)}><Icon className="size-4" />{label}</Button>)}
            </div>
            <div className="overflow-auto p-4 md:p-6">
              {tab === "analysis" && <div className="space-y-4">
                <div className={`rounded-xl border p-4 ${detail.analysis.passed ? "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-200" : "border-red-300 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200"}`}><div className="flex items-center gap-2 font-semibold">{detail.analysis.passed ? <CheckCircle2 className="size-5" /> : <AlertTriangle className="size-5" />}{detail.analysis.summary}</div>{detail.analysis.errorCode && <div className="mt-2 text-sm">{detail.analysis.errorCode} · {detail.analysis.errorMessage}</div>}</div>
                <div className="grid gap-3 md:grid-cols-3"><div className="rounded-lg border p-3"><div className="text-xs text-muted-foreground">PhotoCode</div><div className="mt-1 font-mono">{detail.task.photoCode || "-"}</div></div><div className="rounded-lg border p-3"><div className="text-xs text-muted-foreground">{chinese ? "用户" : "User"}</div><div className="mt-1">{detail.task.user?.email || (chinese ? "游客" : "Guest")}</div></div><div className="rounded-lg border p-3"><div className="text-xs text-muted-foreground">{chinese ? "失败阶段" : "Failed stages"}</div><div className="mt-1">{detail.analysis.failedStages.join(", ") || "-"}</div></div></div>
                {detail.analysis.mismatches.map((item) => <div key={item.field} className="rounded-lg border border-red-200 p-4 dark:border-red-900"><div className="font-medium text-red-700 dark:text-red-300">{item.field}</div><div className="mt-1 text-sm text-muted-foreground">{item.reason}</div>{item.detail != null && <details className="mt-3"><summary className="cursor-pointer text-sm">{chinese ? "查看诊断数据" : "Diagnostic data"}</summary><pre className="mt-2 max-h-72 overflow-auto rounded bg-slate-950 p-3 text-xs text-slate-100">{JSON.stringify(item.detail, null, 2)}</pre></details>}</div>)}
              </div>}
              {tab === "local" && <LocalVerification result={detail.task.result} chinese={chinese} url={detail.image.url} />}
              {tab === "timings" && <TimingBreakdown value={detail.task.result?.timings} chinese={chinese} />}
              {tab === "trace" && <div className="space-y-4">
                {detail.analysis.recognitionTraces.map((trace) => <div key={trace.field} className="rounded-xl border p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="font-semibold">{chinese ? trace.label : trace.field === "photoCode" ? "Photo code" : trace.field === "time" ? "Capture time" : "Capture location"}</div>
                    <div className="flex flex-wrap gap-2 text-xs">
                      {trace.priority && <span className="rounded-full bg-muted px-2.5 py-1">{chinese ? "优先级" : "Priority"}: {trace.priority}</span>}
                      <span className="rounded-full bg-muted px-2.5 py-1">{chinese ? "最终" : "Final"}: {trace.finalProvider === "deepseek" ? "DeepSeek" : trace.finalProvider === "local" ? (chinese ? "本地 OCR" : "Local OCR") : "-"}</span>
                      {trace.finalModel && <span className="rounded-full bg-muted px-2.5 py-1 font-mono">{trace.finalModel}</span>}
                      {trace.fallbackUsed && <span className="rounded-full bg-amber-100 px-2.5 py-1 text-amber-800 dark:bg-amber-950 dark:text-amber-200">{chinese ? "发生兜底" : "Fallback used"}</span>}
                    </div>
                  </div>
                  <div className="mt-4 space-y-3">
                    {trace.attempts.map((attempt, index) => {
                      const failed = Boolean(attempt.error || attempt.errorMessage) || attempt.verified === false || attempt.usable === false
                      return <div key={`${trace.field}-${index}`} className={`rounded-lg border p-3 ${failed ? "border-red-200 bg-red-50/50 dark:border-red-900 dark:bg-red-950/20" : "border-emerald-200 bg-emerald-50/40 dark:border-emerald-900 dark:bg-emerald-950/20"}`}>
                        <div className="flex flex-wrap items-center gap-2 text-sm">
                          <span className="font-mono text-xs text-muted-foreground">#{index + 1}</span>
                          {attempt.provider === "deepseek" ? <Cloud className="size-4 text-blue-500" /> : <Cpu className="size-4 text-violet-500" />}
                          <span className="font-medium">{attempt.provider === "deepseek" ? "DeepSeek" : attempt.provider === "local" ? (chinese ? "本地 OCR" : "Local OCR") : (chinese ? "未知" : "Unknown")}</span>
                          {attempt.scope && <span className="rounded bg-muted px-2 py-0.5 text-xs">{attempt.scope}</span>}
                          {attempt.model && <span className="font-mono text-xs text-muted-foreground">{attempt.model}</span>}
                          {attempt.retryCount != null && attempt.retryCount > 0 && <span className="rounded bg-amber-100 px-2 py-0.5 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-200">{chinese ? `重试 ${attempt.retryCount} 次` : `${attempt.retryCount} retries`}</span>}
                          {attempt.http?.status != null && <span className="rounded bg-muted px-2 py-0.5 font-mono text-xs">HTTP {attempt.http.status}</span>}
                          {attempt.http?.mode && <span className="rounded bg-muted px-2 py-0.5 font-mono text-xs">{attempt.http.mode.toUpperCase()}</span>}
                          <span className={`ml-auto text-xs font-medium ${failed ? "text-red-600" : "text-emerald-600"}`}>{attempt.verified === true ? (chinese ? "通过" : "Passed") : attempt.verified === false ? (chinese ? "未通过" : "Failed") : attempt.usable === false ? (chinese ? "不可用" : "Unavailable") : (chinese ? "已执行" : "Executed")}</span>
                        </div>
                        {attempt.recognized && <div className="mt-2 whitespace-pre-wrap rounded bg-background/80 p-2 text-sm"><span className="text-xs text-muted-foreground">{chinese ? "识别结果" : "Recognized"}: </span>{attempt.recognized}</div>}
                        {(attempt.error || attempt.errorMessage) && <div className="mt-2 text-xs text-red-600">{[attempt.error, attempt.errorMessage].filter(Boolean).join(" · ")}</div>}
                        {attempt.requestErrors.map((error, errorIndex) => <div key={errorIndex} className="mt-1 text-xs text-amber-700 dark:text-amber-300">{chinese ? "重试前错误" : "Pre-retry error"}: {error.type} · {error.message}</div>)}
                        {attempt.http && (attempt.http.contentType || attempt.http.requestId) && <div className="mt-2 break-all font-mono text-xs text-muted-foreground">{[attempt.http.contentType, attempt.http.requestId && `request-id=${attempt.http.requestId}`].filter(Boolean).join(" · ")}</div>}
                        {attempt.similarity != null && <div className="mt-2 text-xs text-muted-foreground">Similarity: {attempt.similarity}</div>}
                      </div>
                    })}
                    {!trace.attempts.length && <div className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">{chinese ? "该历史记录没有识别过程数据" : "No recognition trace in this historical record"}</div>}
                  </div>
                </div>)}
              </div>}
              {tab === "image" && (detail.image.url ? <div className="flex min-h-[50vh] items-center justify-center rounded-lg bg-black/95 p-3"><img src={detail.image.url} alt="Verification upload" className="max-h-[68vh] max-w-full object-contain" /></div> : <div className="rounded-lg border border-destructive/30 bg-destructive/10 p-4 text-destructive">{detail.image.error || "Image unavailable"}</div>)}
              {(tab === "source" || tab === "verify") && (() => {
                const record = tab === "source" ? detail.sourceJSON : detail.verifyJSON
                const fallback = tab === "verify" && !record.document ? detail.task.result : null
                return <>
                  <div className="mb-2 break-all font-mono text-xs text-muted-foreground">{record.objectKey}</div>
                  {record.encryption && <div className="mb-3 text-xs">{record.encryption.version === 2
                    ? <>{chinese ? "已解密" : "Decrypted"} · AES-256-GCM · kid {record.encryption.kid}</>
                    : chinese ? "历史明文" : "Legacy plaintext"}</div>}
                  {fallback && <p className="mb-3 text-sm text-amber-600">{record.error} · {chinese ? "以下为任务回调快照" : "Showing the task callback snapshot"}</p>}
                  <JSONViewer value={record.document || fallback} error={fallback ? null : record.error} />
                </>
              })()}
            </div>
          </>}
        </div>
      </div>}
    </div>
  )
}
