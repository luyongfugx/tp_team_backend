import { appendFile, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'

// Preloaded in both Node processes. Console output remains available in Dokploy.
export function installErrorFileLogger({ file = process.env.ERROR_LOG_FILE, target = console, env = process.env } = {}) {
  if (!file) return { flush: async () => {} }
  const original = Object.fromEntries(['log', 'warn', 'error'].map(k => [k, target[k].bind(target)]))
  const secrets = Object.entries(env).filter(([k, v]) => /secret|password|token|api.?key|database_url|private.?key/i.test(k) && v?.length >= 8).map(([, v]) => v)
  function redact(value) {
    let text = String(value)
    for (const secret of secrets) text = text.split(secret).join('[REDACTED]')
    return text.replace(/Bearer\s+[^\s"',}]+/gi, 'Bearer [REDACTED]')
      .replace(/([?&](?:token|key|signature|password|secret)[^=\s]*=)[^&\s"']+/gi, '$1[REDACTED]')
      .replace(/((?:password|secret|token|authorization|api[_-]?key)\s*[:=]\s*)[^\s,}]+/gi, '$1[REDACTED]')
  }
  // Do not persist arbitrary request bodies, headers, or Prisma query parameters.
  function safe(value, depth = 0) {
    if (value == null || typeof value !== 'object') return typeof value === 'string' ? redact(value) : String(value)
    if (depth > 4) return '[nested error]'
    const result = {}
    for (const key of ['name', 'message', 'stack', 'code', 'status', 'errno', 'syscall', 'modelName', 'column_name']) {
      if (value[key] != null && typeof value[key] !== 'object') result[key] = redact(value[key])
    }
    if (value.meta) result.meta = safe(value.meta, depth + 1)
    if (value.cause) result.cause = safe(value.cause, depth + 1)
    return result
  }
  let pending = Promise.resolve(), queuedBytes = 0, lastWarning = 0
  function warn() {
    if (Date.now() - lastWarning > 60000) {
      lastWarning = Date.now()
      original.error('[error-file-logger] File logging unavailable; console logging continues')
    }
  }
  for (const level of ['log', 'warn', 'error']) {
    target[level] = (...args) => {
      original[level](...args)
      if (level === 'log' && !args.some(v => v instanceof Error || typeof v === 'string' && /\berror\b|\bfailed\b/i.test(v))) return
      try {
        const record = JSON.stringify({ timestamp: new Date().toISOString(), pid: process.pid, level, args: args.map(v => safe(v)) }) + '\n'
        const bytes = Buffer.byteLength(record)
        if (queuedBytes + bytes > 1024 * 1024) { warn(); return }
        queuedBytes += bytes
        pending = pending.then(async () => {
          try {
            await mkdir(dirname(file), { recursive: true, mode: 0o750 })
            await appendFile(file, record, { mode: 0o640 })
          } catch { warn() }
          finally { queuedBytes -= bytes }
        })
      } catch { warn() }
    }
  }
  return { flush: () => pending }
}

const installed = Symbol.for('team-backend.error-file-logger')
if (!globalThis[installed] && process.env.ERROR_LOG_FILE) {
  installErrorFileLogger()
  globalThis[installed] = true
}
