export function readCpuTotals(line: string) {
  // Linux guest ticks are already included in user/nice.
  const [label, ...values] = line.trim().split(/\s+/)
  const ticks = values.slice(0, 8).map(Number)
  if (label !== "cpu" || ticks.length !== 8 || !ticks.every(Number.isSafeInteger)) {
    throw new Error("Invalid /proc/stat CPU counters")
  }
  return { total: ticks.reduce((a, b) => a + b), wait: ticks[4] }
}

export function loadSample(before: ReturnType<typeof readCpuTotals>, after: ReturnType<typeof readCpuTotals>, threads: number) {
  const elapsed = after.total - before.total
  const wait = after.wait - before.wait
  if (elapsed <= 0 || wait < 0 || wait > elapsed || !Number.isSafeInteger(threads) || threads < 1) {
    throw new Error("Cannot verify database host load")
  }
  const ioWait = 100 * wait / elapsed
  return { ioWait, threads, pause: ioWait >= 20 || threads >= 20 }
}

export function nextBatch(size: number, stable: number, sample: {ioWait: number; threads: number}, slow: boolean) {
  if (slow || sample.ioWait >= 8 || sample.threads >= 10) {
    return { size: 100, stable: 0 }
  }
  if (stable >= 19) return { size: Math.min(600, size + 100), stable: 0 }
  return { size, stable: stable + 1 }
}
