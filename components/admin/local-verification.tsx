import { localDetails, type LocalStatus } from "@/lib/photo-verification-local"

const labels: Record<LocalStatus, [string, string]> = {
  NO_SIGNAL: ["无异常信号", "No signal"],
  REVIEW: ["建议复核", "Review"],
  STRONG_SIGNAL: ["强异常信号", "Strong signal"],
  INSUFFICIENT_AREA: ["有效区域不足", "Insufficient area"],
  UNAVAILABLE: ["检测不可用", "Unavailable"],
}

export function LocalBadge({ status, chinese }: { status: LocalStatus; chinese: boolean }) {
  const highlight = status === "STRONG_SIGNAL" || status === "REVIEW"
  return <span className={`inline-flex whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium ${highlight
    ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200"
    : "bg-muted text-muted-foreground"}`}>{labels[status][chinese ? 0 : 1]}</span>
}

const percent = (n: number | null) => n === null ? "—" : (n * 100).toFixed(2) + "%"

export function LocalVerification({ result, chinese, url }: { result: unknown; chinese: boolean; url: string | null }) {
  const data = localDetails(result)
  const t = (zh: string, en: string) => chinese ? zh : en
  if (!data) return <p className="p-4 text-sm text-muted-foreground">{t("此任务没有局部检测记录，无法判断是否存在局部异常。", "No local detection data was recorded for this task.")}</p>
  const box = data.region
  const highlight = box && (data.status === "STRONG_SIGNAL" || data.status === "REVIEW")
  const rows = [
    [t("全局相似度", "Global similarity"), percent(data.score)],
    [t("全局阈值", "Global threshold"), percent(data.threshold)],
    [t("参考图版本", "Reference profile"), data.profile === "legacy" ? t("旧版", "Legacy") : data.profile],
    [t("局部检测耗时", "Local duration"), data.duration === null ? null : data.duration.toFixed(2) + " ms"],
    [t("有效窗口数", "Valid windows"), data.windows],
    [t("窗口有效像素", "Valid pixels in window"), box?.valid],
    [t("变化像素占比", "Changed pixels"), percent(data.changed)],
    [t("结构损失", "SSIM loss"), percent(data.loss)],
    [t("新增边缘占比", "Added edges"), percent(data.added)],
    [t("消失边缘占比", "Removed edges"), percent(data.removed)],
    [t("最大连通面积", "Largest connected area"), data.connected === null ? null : data.connected + " px²"],
    [t("噪声 P90 / 像素阈值", "Noise P90 / pixel threshold"), `${data.noise ?? "—"} / ${data.cutoff ?? "—"}`],
  ]
  return <section className="space-y-4">
    <div className="flex flex-wrap items-center gap-3">
      <LocalBadge status={data.status} chinese={chinese} />
      <span className="text-sm">{data.observing
        ? t("观察模式 · 局部信号不参与本次验真判定", "Observation only · Local signals did not affect this verdict")
        : t("请以任务最终判定为准", "See the final task verdict")}</span>
    </div>
    <div className={highlight && url ? "grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]" : ""}>
      {highlight && url && <figure className="text-center">
        <div className="relative inline-block max-w-full overflow-hidden rounded-lg">
          <img src={url} alt={t("验真图片及局部异常参考位置", "Approximate local signal on submitted photo")} className="block max-h-[46vh] max-w-full" />
          <div aria-hidden className="absolute border-2 border-amber-400 bg-amber-400/15 ring-1 ring-black/75"
            style={{ left: box.x / 4 + "%", top: box.y / 4 + "%", width: box.size / 4 + "%", height: box.size / 4 + "%" }} />
        </div>
        <figcaption className="text-xs text-muted-foreground">{t("橙框为近似位置，图像对齐可能产生偏移。", "Approximate position. Image registration may shift the box.")}</figcaption>
      </figure>}
      <div>
        {box && <p className="mb-3 text-sm">{t("最强信号窗口（400 × 400 比对图）", "Peak window on the 400 × 400 grid")} · ({box.x}, {box.y}) · {box.size} × {box.size}</p>}
        <dl className="grid grid-cols-2 gap-3 md:grid-cols-3">{rows.map(([key, value]) =>
          <div key={key} className="rounded-lg border p-3"><dt className="text-xs text-muted-foreground">{key}</dt>
            <dd className="mt-1 break-words text-sm font-medium tabular-nums">{value ?? "—"}</dd></div>)}</dl>
      </div>
    </div>
  </section>
}
