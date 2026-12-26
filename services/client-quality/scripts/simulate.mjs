// Synthetic clients, a private loopback server and a disposable SQLite database only.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'

const secret = () => randomBytes(32).toString('hex')
const clock = () => performance.now()
const iso = ms => new Date(ms).toISOString()
const round = x => Math.round(100 * x) / 100

function latency(xs) {
  if (!xs.length) return null
  xs.sort((a, b) => a - b)
  const pct = p => round(xs[Math.ceil(p * xs.length) - 1])
  return { p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), max: pct(1) }
}

function makeBatch(context, size) {
  const events = []
  const now = Date.now()
  function event(type_id, op_id, t, fields) {
    events.push({ type_id, event_id: randomUUID(), op_id, rev: 2, context, occurred_at: iso(t), ...fields })
  }
  // Exercise both official wire formats. A single-count iOS bucket is a test payload,
  // not the cadence at which MetricKit reports arrive on real devices.
  while (events.length + 3 <= size) {
    const camera = randomUUID()
    const t = now - 2000 - (size - events.length) * 200
    const props = {
      entry: 'direct', path: context.platform === 'ios' ? 'ios_gl' : 'android_gl',
      scope: 'ready', opened_at: iso(t + 300)
    }
    event(1004, randomUUID(), t + 700, context.platform === 'android'
      ? { result:'ok', duration_ms:700 }
      : { result:'ok', props:{period_start:iso(t + 700 - 86400000),buckets:[[600,800,1]]} })
    event(1102, camera, t + 1050, { result: 'ok', duration_ms: 1050, props })
    event(1103, camera, t + 1050, { result: 'ok', duration_ms: 750, props })
  }
  if (events.length < size) event(1202, randomUUID(), now - 900, { result: 'fail', error_code: 'render',
    props:{stage:'render',diag:{steps:['shutter','captured','render','failed'],target:'album'}} })
  if (events.length < size) event(1503, randomUUID(), now - 500, { result: 'fail', error_code: 'network',
    props:{stage:'cos',diag:{steps:['queued','cos','failed'],network:'offline',retries:3}} })
  return { schema_version: 2, project: 'timeprint', env: 'dev', source: 'mobile', batch_id: randomUUID(),
    sent_at: iso(now), events }
}

async function drive(call, readToken, { rps, seconds, size }, signal) {
  await call('/healthz')
  const clients = []
  const from = Date.now() - 60_000
  for (const platform of ['ios', 'android']) {
    const install_key = randomUUID()
    const ticket = await call('/v2/tickets', null, { install_key, platform, project: 'timeprint', env: 'dev' })
    assert.ok(ticket.token, 'missing write ticket')
    clients.push({
      token: ticket.token,
      context: { platform, install_key, version: '4.4.1', build: '4410', os_version: platform === 'ios' ? '18.6' : '15',
        manufacturer: platform === 'ios' ? 'Apple' : 'OPPO', model: platform === 'ios' ? 'iPhone12,1' : 'CPH2529' }
    })
  }
  const summary = () => call('/v1/quality/report?view=summary&from=' + from + '&to=' + Date.now(), readToken)
  const send = async (client, batch, expected) => {
    const ack = await call('/v2/batches', client.token, batch, true)
    const ids = new Set(batch.events.map(e => e.event_id))
    if (ack.batch_id !== batch.batch_id || !Array.isArray(ack.results)) throw Error('invalid ACK')
    for (const row of ack.results) {
      if (!ids.delete(row.event_id)) throw Error('foreign or repeated ACK')
      if (row.status !== expected) throw Error('unexpected status ' + row.status + ' ' + (row.code ?? ''))
    }
    if (ids.size) throw Error('missing ACK')
  }

  const count = rps * seconds
  const times = [], scheduled = [], reads = [], pending = new Set()
  const errors = new Map()
  let peak = 0, failed = 0, readFailed = 0, duplicates = 0, reportPending = null
  function record(e) {
    const code = e.message.slice(0, 90)
    errors.set(code, (errors.get(code) || 0) + 1)
  }
  function read() {
    const t = clock()
    reportPending = summary().then(() => reads.push(clock() - t)).catch(e => {
      readFailed++
      record(e)
    }).finally(() => { reportPending = null })
  }
  const start = clock()
  let nextRead = start
  for (let i = 0; i < count; i++) {
    signal.throwIfAborted()
    if (pending.size >= 64) await Promise.race(pending)
    const due = start + i * 1000 / rps
    if (due > clock()) await sleep(due - clock())
    const client = clients[i % clients.length]
    const batch = makeBatch(client.context, size)
    const t = clock()
    const request = send(client, batch, 'accepted').then(() => {
      const end = clock()
      client.replay ??= batch
      times.push(end - t)
      scheduled.push(end - due)
    }).catch(e => { failed++; record(e) }).finally(() => pending.delete(request))
    pending.add(request)
    peak = Math.max(peak, pending.size)
    if (!reportPending && clock() >= nextRead) { read(); nextRead = clock() + 1000 }
    if (failed >= 50 && times.length === 0) break
  }
  await Promise.all(pending)
  const elapsed = Math.max(seconds, (clock() - start) / 1000)
  await reportPending
  for (const c of clients) {
    if (!c.replay) continue
    // The retry changes the envelope but preserves each event ID and the entire event body.
    await send(c, { ...c.replay, batch_id: randomUUID(), sent_at: iso(Date.now()) }, 'duplicate')
    duplicates += size
  }
  const result = {
    rps, seconds, size, targetBatches: count, acceptedBatches: times.length, acceptedEvents: times.length * size,
    failedBatches: failed, unsentBatches: count - times.length - failed, replayDuplicates: duplicates,
    batchesPerSecond: round(times.length / elapsed), eventsPerSecond: round(times.length * size / elapsed),
    peakInFlight: peak, httpMs: latency(times), scheduleToAckMs: latency(scheduled),
    reports: reads.length, reportMs: latency(reads), failedReports: readFailed, errors: Object.fromEntries(errors)
  }
  if (failed || readFailed || times.length !== count) throw Error(JSON.stringify(result))
  const final = await summary()
  const launches = Math.floor(size / 3) * count
  assert.equal(final.android_cold_ttid.samples + final.ios_first_draw.samples, launches, 'system launch samples after replay')
  assert.equal(final.camera_frame.samples, launches, 'camera frame count after replay')
  assert.equal(final.camera.opens, launches, 'camera opens after replay')
  assert.equal(final.photo_fail.failures, size % 3 >= 1 ? count : 0, 'photo failures after replay')
  assert.equal(final.team_fail.failures, size % 3 >= 2 ? count : 0, 'team failures after replay')
  return { ...result, verifiedCounts: true }
}

async function verifyStorage(file, expected) {
  // WAL can survive shutdown if the reader is the last connection. SQLite includes
  // committed WAL pages in its logical size even if they haven't been checkpointed.
  const dbBytesAfterClose = (await stat(file)).size
  let walBytesAfterClose = 0
  try { walBytesAfterClose = (await stat(file + '-wal')).size }
  catch (e) { if (e.code !== 'ENOENT') throw e }
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const { page_size } = db.prepare('PRAGMA page_size').get()
    const { page_count } = db.prepare('PRAGMA page_count').get()
    const { storedEvents } = db.prepare('SELECT count(*) AS storedEvents FROM events').get()
    assert.equal(storedEvents, expected, 'stored count after reopening the database')
    return { dbBytesAfterClose, walBytesAfterClose, dbLogicalBytes: page_count * page_size, storedEvents }
  } finally {
    db.close()
  }
}

export async function simulate({ rps = 100, seconds = 10, size = 3 } = {}) {
  for (const [name, n, max] of [['rps', rps, 500], ['seconds', seconds, 1800], ['size', size, 50]]) {
    if (!Number.isInteger(n) || n < 1 || n > max) throw Error(name + ' must be an integer in 1..' + max)
  }
  if (rps * seconds * size > 2_000_000) throw Error('Limit one simulation to 2,000,000 synthetic events')
  const dir = await mkdtemp(join(tmpdir(), 'tp-quality-sim-'))
  const file = join(dir, 'test.sqlite')
  const readToken = secret()
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: new URL('../', import.meta.url),
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      HOST: '127.0.0.1', PORT: '0', QUALITY_ENV: 'dev', QUALITY_DB_PATH: file,
      QUALITY_TICKET_SECRET: secret(), QUALITY_READ_TOKEN: readToken,
      QUALITY_RATE_RPS: '500', QUALITY_BURST: '500', QUALITY_INSTALL_RPS: '500', QUALITY_HISTORY_EPS: '50000'
    }
  })
  const finished = new Promise(resolve => child.once('close', () => resolve(true)))
  const controller = new AbortController()
  const stop = () => controller.abort(new Error('Local simulation interrupted'))
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  const deadline = setTimeout(stop, (seconds + 40) * 1000)
  const lines = createInterface({ input: child.stdout })
  let result
  try {
    const port = await Promise.race([
      new Promise((resolve, reject) => {
        child.once('error', reject)
        lines.on('line', line => {
          let msg
          try { msg = JSON.parse(line) } catch { return }
          if (msg.event === 'listening' && Number.isInteger(msg.port) && msg.port > 0 && msg.port <= 65535)
            resolve(msg.port)
        })
      }),
      finished.then(() => { throw Error('Local server exited during startup') }),
      sleep(12_000, null, { ref: false, signal: controller.signal }).then(() => { throw Error('Startup timeout') })
    ])
    const call = async (route, bearer, data, compressed) => {
      controller.signal.throwIfAborted()
      const headers = {}
      if (bearer) headers.authorization = 'Bearer ' + bearer
      let body
      if (data) {
        headers['content-type'] = 'application/json'
        body = JSON.stringify(data)
        if (compressed) {
          headers['content-encoding'] = 'gzip'
          body = gzipSync(body)
        }
      }
      const res = await fetch('http://127.0.0.1:' + port + route, {
        method: data ? 'POST' : 'GET', redirect: 'error', headers, body,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])
      })
      if (!res.ok) {
        await res.body?.cancel()
        throw Error('HTTP ' + res.status + ' ' + route.split('?')[0])
      }
      return res.json()
    }
    result = await drive(call, readToken, { rps, seconds, size }, controller.signal)
  } finally {
    clearTimeout(deadline)
    controller.abort()
    lines.close()
    if (child.exitCode === null) child.kill('SIGTERM')
    if (!await Promise.race([finished, sleep(5000, false, { ref: false })])) {
      child.kill('SIGKILL')
      await finished
    }
    process.removeListener('SIGTERM', stop)
    process.removeListener('SIGINT', stop)
    try {
      if (result) Object.assign(result, await verifyStorage(file, result.acceptedEvents))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
  return result
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { rps: { type: 'string' }, seconds: { type: 'string' }, size: { type: 'string' } } })
    const args = Object.fromEntries(Object.entries(values).map(([name, n]) => [name, Number(n)]))
    console.log(JSON.stringify(await simulate(args), null, 2))
  } catch (e) {
    console.error(e.message)
    process.exitCode = 1
  }
}
