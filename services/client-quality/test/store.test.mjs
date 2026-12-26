import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openStore } from '../store.mjs'

const day = 86400_000
const now = Date.UTC(2026, 11, 26, 10)
const iso = x => new Date(x).toISOString()
const context = {
  platform: 'ios', model: 'iPhone18,3', manufacturer: 'Apple', version: '4.4.0',
  build: '514', os_version: '26.2', install_key: randomUUID(),
}
const alt = {
  ...context, platform: 'android', manufacturer: 'OPPO', model: 'CPH2000', os_version: '15',
  install_key: randomUUID(),
}
function event(type_id, extra = {}) {
  return { type_id, event_id: randomUUID(), op_id: randomUUID(), rev: 2, context, result: 'ok',
    occurred_at: iso(now - 1000), ...extra }
}
const fail = (kind, error_code, extra = {}) => event(kind, { result: 'fail', error_code, ...extra })
const report = (db, opts = {}, at = now) => db.report({ from: now - day, to: now, ...opts }, at)
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-quality-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'events.db')
}
function store(t, file = ':memory:', options) {
  const db = openStore(file, options)
  t.after(() => db.close())
  return db
}

test('WAL commit survives restart and both identity keys reject changes', t => {
  const file = temp(t)
  const writer = openStore(file)
  const a = event(1003, { duration_ms: 500 })
  const b = event(1003, { duration_ms: 600 })
  try {
    assert.deepEqual(writer.ingest([a, b], now), [a, b].map(e => ({ event_id: e.event_id, status: 'accepted' })))
  } finally {
    writer.close()
  }
  const w = store(t, file)
  const r = store(t, file, { readOnly: true })
  assert.throws(() => r.ingest([a], now), /Read-only/)
  assert.throws(() => r.prune(now), /Read-only/)
  const res = w.ingest([
    a, { ...a, event_id: randomUUID() }, { ...a, duration_ms: 400 },
    { ...a, event_id: b.event_id }, { ...a, op_id: randomUUID() },
    { ...a, context: alt }, { ...a, props: { scope: 'prompt' } },
  ], now + 10)
  assert.deepEqual(res.map(r => r.code ?? r.status),
    ['duplicate', 'duplicate', 'conflict', 'conflict', 'conflict', 'conflict', 'conflict'])
  assert.equal(report(r).app_ready.samples, 2)
  assert.equal(report(r).app_ready.avg_ms, 550)
  w.ingest([event(1003, { duration_ms: 0 })], now)
  assert.equal(report(r).app_ready.samples, 3)
})

test('unexpected constraint error rolls back the entire batch and releases the lock', t => {
  const db = store(t)
  const a = event(1003, { duration_ms: 50 })
  assert.throws(() => db.ingest([a, event(1003, { duration_ms: -1 })], now), /CHECK/)
  assert.equal(report(db).app_ready.samples, 0)
  assert.equal(db.ingest([a], now)[0].status, 'accepted')
})

test('admission is based on occurrence, reads enforce retention before bounded cleanup', t => {
  const file = temp(t)
  const db = store(t, file)
  const times = [-13 * day, -13 * day + 1, -13 * day + 2, -13 * day + 3, 120_000, 120_001]
  const rows = times.map((ms, i) => event(1003, {
    occurred_at: iso(now + ms), duration_ms: i, context: i >= 4 ? alt : context,
  }))
  const acks = db.ingest(rows, now)
  assert.deepEqual(acks.map(r => r.code ?? r.status),
    ['expired', 'accepted', 'accepted', 'accepted', 'accepted', 'clock'])
  const opts = { from: now - 14 * day, to: now + day }
  assert.equal(report(db, opts).app_ready.samples, 3)
  assert.equal(report(db, opts, now + day + 1).app_ready.samples, 3)
  assert.equal(report(db, opts, now + day + 3).app_ready.samples, 1)
  assert.equal(db.prune(now + day + 3, 2), 2)
  assert.equal(db.prune(now + day + 3, 2), 1)
  assert.equal(db.prune(now + day + 3, 2), 0)
  const inspect = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(inspect.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
    assert.equal(inspect.prepare('SELECT count(*) AS n FROM profiles').get().n, 1)
  } finally { inspect.close() }
})

test('nearest-rank latencies, end-exclusive windows and prompted starts', t => {
  const db = store(t)
  const samples = [200, 100, 400, 100]
  db.ingest([
    ...samples.map(duration_ms => event(1003, { duration_ms, occurred_at: iso(now - day) })),
    event(1003, { duration_ms: 500, occurred_at: iso(now) }),
    event(1003, { duration_ms: 999, props: { scope: 'prompt' } }),
  ], now)
  assert.deepEqual(report(db).app_ready, { samples: 4, avg_ms: 200, p50_ms: 100, p90_ms: 400 })
  assert.equal(report(db, { scope: 'all' }).app_ready.samples, 5)
  assert.equal(report(db, { scope: 'prompt' }).app_ready.p90_ms, 999)
  assert.equal(report(db).camera.black_rate, null)
  assert.equal(report(db).camera_frame.p50_ms, null)
})

test('late frame does not erase a timeout, stalls join only their installation and day of opening', t => {
  const db = store(t)
  const props = { opened_at: iso(now - day - 1000), path: 'ios_gl', scope: 'ready' }
  const first = fail(1103, 'first_timeout', { props: { ...props, stage: 'no_input' } })
  const opened = event(1103, { props })
  const different = event(1103, { props })
  const unpaired = fail(1105, 'preview_stall', {
    op_id: different.op_id, context: alt, props: { ...props, path: 'android_gl' },
  })
  const opts = { from: now - 2 * day, to: now - day }
  db.ingest([unpaired, fail(1105, 'stream_stalled', { op_id: opened.op_id, props })], now)
  assert.equal(report(db, opts).camera.unpaired_stalls, 2)
  db.ingest([
    first, opened, different, event(1102, { op_id: first.op_id, duration_ms: 6700, props }),
    fail(1103, 'camera_open_failed', { props }),
    fail(1105, 'preview_stall', { op_id: first.op_id, props }),
  ], now)
  assert.equal(report(db).camera.opens, 0)
  const result = report(db, opts)
  assert.equal(result.camera_frame.avg_ms, 6700)
  assert.deepEqual(result.camera, {
    opens: 3, first_timeout: 1, stalls: 1, affected: 2, affected_installs: 1,
    open_failures: 1, unpaired_stalls: 1, black_rate: 2 / 3,
  })
  const models = { ...opts, view: 'models', limit: 1 }
  assert.equal(report(db, models).total, 2)
  assert.equal(report(db, models).rows[0].black_rate, 2 / 3)
  const other = report(db, { ...models, offset: 1 }).rows[0]
  assert.equal(other.model, alt.model)
  assert.equal(other.unpaired_stalls, 1)
  assert.equal(other.black_rate, null)
  assert.equal(report(db, { ...models, offset: 2 }).total, 2)
  assert.equal(report(db, { ...models, path: 'ios_gl', build: '514', model: context.model }).total, 1)
  assert.equal(report(db, { ...opts, platform: 'android', os_version: '15' }).camera.affected, 0)
  const failures = report(db, { ...opts, view: 'reasons' }).rows
  assert.equal(failures.find(f => f.state === 'first_timeout').stage, 'no_input')
  assert.equal(failures.find(f => f.state === 'open_failure').error_code, 'camera_open_failed')
})

test('only final failure counts and per-kind shares are reported for capture and upload', t => {
  const db = store(t)
  const capture = fail(1202, 'capture', { props: { raw_code: -501 } })
  db.ingest([capture, capture, fail(1202, 'storage_full'), fail(1202, 'storage_full', { context: alt }),
    fail(1503, 'cos')], now)
  assert.deepEqual(report(db).photo_fail, { failures: 3, affected_installs: 2 })
  assert.deepEqual(report(db).team_fail, { failures: 1, affected_installs: 1 })
  const { rows, total } = report(db, { view: 'reasons' })
  assert.equal(total, 3)
  assert.equal(rows[0].share, 2 / 3)
  assert.equal(rows[1].raw_code, -501)
  assert.equal(rows[2].share, 1)
  assert.equal(report(db, { view: 'reasons', version: 'absent' }).total, 0)
  assert.ok(!JSON.stringify(rows).includes(context.install_key))
})

test('two complete weeks use occurrence windows and exclude expired rows even before cleanup', t => {
  const db = store(t)
  const current = now - 7 * day, previous = now - 14 * day
  for (let n = 0; n <= 14; n++) {
    const at = previous + n * day
    db.ingest([
      event(1003, { occurred_at: iso(at), duration_ms: n }),
      event(1103, { occurred_at: iso(at), props: { scope: n % 2 ? 'ready' : 'prompt' } }),
      fail(1503, 'network', { occurred_at: iso(at) }),
    ], at)
  }
  const before = report(db, { from: previous, to: current, scope: 'all' })
  assert.equal(before.truncated, false)
  assert.equal(before.app_ready.samples, 6)
  assert.equal(before.camera.opens, 6)
  const after = report(db, { from: current, to: now })
  assert.equal(after.camera.opens, 4)
  assert.equal(after.app_ready.samples, 7)
  assert.equal(after.team_fail.failures, 7)
  const both = report(db, { from: previous - day, to: now, scope: 'all' })
  assert.equal(both.truncated, true)
  assert.equal(both.camera.opens, 13)
  assert.equal(db.prune(now), 3)
  assert.deepEqual(report(db, { from: current, to: now }), after)
})

test('a volume belongs to exactly one environment and cannot adopt another application database',t=>{
  const file=temp(t)
  const db=openStore(file,{env:'staging'})
  db.ingest([event(1003,{duration_ms:180})],now)
  db.close()
  for (const readOnly of [false,true]) {
    assert.throws(()=>openStore(file,{env:'prod',readOnly}),/Wrong environment/)
  }
  assert.equal(report(store(t,file,{env:'staging',readOnly:true})).app_ready.samples,1)
  const unrelated=temp(t)
  const business=new DatabaseSync(unrelated)
  business.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)')
  business.close()
  assert.throws(()=>openStore(unrelated),/unrelated database/)
})
