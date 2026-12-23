const statuses = ["NO_SIGNAL", "REVIEW", "STRONG_SIGNAL", "INSUFFICIENT_AREA", "UNAVAILABLE"] as const
export type LocalStatus = typeof statuses[number]

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>
}

function metric(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

// Use the task snapshot. The COS document keyed by photo code may belong to a later verification.
export function localSummary(result: unknown) {
  const local = record(record(record(result)?.content)?.localDetection)
  const status = statuses.find(key => key === local?.status)
  return status ? { status, observing: local?.mode === "observe" } : null
}

export function localDetails(result: unknown) {
  const summary = localSummary(result)
  const task = record(result)
  const content = record(task?.content)
  const local = record(content?.localDetection)
  if (!summary || !local) return null
  const steps = record(task?.timings)?.steps
  const timing = Array.isArray(steps) ? steps.find(step => record(step)?.name === "verify.local_content") : null
  const window = record(local.window)
  const x = metric(window?.x), y = metric(window?.y), size = metric(window?.size)
  const region = x !== null && y !== null && size !== null && size > 0 && x + size <= 400 && y + size <= 400
    ? { x, y, size, valid: metric(window?.validPixels) } : null
  return {
    ...summary, region, duration: metric(record(timing)?.durationMs),
    profile: local.profile === "legacy" || local.profile === "area-jpeg-v2" ? local.profile : null,
    score: metric(content?.score), threshold: metric(content?.threshold),
    windows: metric(local.windows), changed: metric(local.changedRatio), loss: metric(local.ssimLoss),
    added: metric(local.addedEdgeRatio), removed: metric(local.removedEdgeRatio),
    connected: metric(local.largestConnectedArea), noise: metric(local.noiseP90), cutoff: metric(local.pixelThreshold),
  }
}
