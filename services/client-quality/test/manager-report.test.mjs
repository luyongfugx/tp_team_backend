import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openStore } from '../store.mjs'

const day = 86400_000
const start = Date.parse('2026-12-26T00:00:00+08:00')
const noon = start + day / 2
const now = noon + 120_000
const iso = t => new Date(t).toISOString()
const android = { platform: 'android', manufacturer: 'OPPO', model: 'CPH2000', os_version: '15',
  version: '4.4.0', build: '4401', install_key: randomUUID() }
const ios = { ...android, platform: 'ios', manufacturer: 'Apple', model: 'iPhone18,3',
  os_version: '26.2', install_key: randomUUID() }
const overview = { day: 'today', view: 'overview' }
const failures = { day: 'today', view: 'failures', platform: 'android', type_id: 1503 }
function event(type_id, time = noon - 1, extra = {}) {
  return { type_id, occurred_at: iso(time), result: 'ok', context: android,
    op_id: randomUUID(), event_id: randomUUID(), rev: 2, ...extra }
}
const fail = (type, error_code, extra = {}, time) => event(type, time, { result: 'fail', error_code, ...extra })

function store(t, separate = false) {
  let file = ':memory:'
  if (separate) {
    const dir = mkdtempSync(join(tmpdir(), 'quality-manager-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    file = join(dir, 'quality.db')
  }
  const writer = openStore(file)
  const reader = separate ? openStore(file, { readOnly: true }) : writer
  t.after(() => {
    if (separate) reader.close()
    writer.close()
  })
  return { read: (query, at = now) => reader.managerReport(query, at),
    put: (rows, at = now) => assert.ok(writer.ingest(rows, at).every(r => r.status === 'accepted')),
    writer }
}

test('Shanghai midnight waits for the first closed interval, then compares equal local windows', t => {
  const { read, put } = store(t)
  put([event(1103, start), event(1103, start + 300_000), event(1103, start - 1)], start + 300_000)
  const empty = read(overview, start + 420_000 - 1)
  assert.equal(empty.comparison, 'empty_window')
  assert.equal(empty.previous_week, null)
  assert.equal(empty.current.android.camera.black_rate, null)
  assert.equal(empty.current.ios.ios_first_draw.p90_ms_range, null)
  assert.deepEqual(empty.current.window, { from: iso(start), to: iso(start) })
  for (const view of ['models', 'reasons', 'failures']) {
    assert.deepEqual(read({ ...failures, view }, start).rows, [])
  }
  const first = read(overview, start + 420_000)
  assert.equal(first.comparison, 'missing')
  assert.equal(first.previous_week, null)
  assert.deepEqual(first.current.window, { from: iso(start), to: iso(start + 300_000) })
  assert.equal(first.current.android.camera.opens, 1)
  assert.equal(first.current.android.camera.black_rate, 0)
  assert.equal(first.timezone, 'Asia/Shanghai')
  assert.equal(first.scope, 'ready')
  assert.equal(first.freshness, 'fresh')
  assert.deepEqual(first.business, { status: 'not_connected' })
  put([event(1103, start - 7 * day), event(1103, noon - 7 * day), event(1103, start - 8 * day)])
  const latest = read(overview, now + 299_999)
  assert.equal(latest.comparison, 'matched')
  assert.equal(latest.current.android.camera.opens, 2)
  assert.deepEqual(latest.previous_week.window, { from: iso(start - 7 * day), to: iso(noon - 7 * day) })
  assert.equal(latest.previous_week.android.camera.opens, 1)
  const yesterday = read({ ...overview, day: 'yesterday' })
  assert.deepEqual(yesterday.current.window, { from: iso(start - day), to: iso(start) })
  assert.equal(yesterday.current.android.camera.opens, 1)
  assert.equal(yesterday.previous_week.android.camera.opens, 1)
})

test('one read-only transaction freezes both platforms and last week across a concurrent WAL commit', t => {
  const { read, put } = store(t, true)
  put([event(1103)])
  const prepare = DatabaseSync.prototype.prepare
  let statements = 0
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (++statements === 2) put([event(1103, start, { context: ios }), event(1103, start - 7 * day)])
    return prepare.call(this, sql)
  })
  const first = read(overview)
  assert.ok(statements > 1)
  assert.equal(first.current.android.camera.opens, 1)
  assert.equal(first.current.ios.camera.opens, 0)
  assert.equal(first.comparison, 'missing')
  const next = read(overview)
  assert.equal(next.current.ios.camera.opens, 1)
  assert.equal(next.previous_week.android.camera.opens, 1)
})

test('launch TTID, weighted MetricKit intervals and first-frame percentiles stay separate', t => {
  const { read, put } = store(t)
  const bucket = (buckets, time = start) => event(1004, time, { context: ios,
    props: { period_start: iso(time - day), buckets } })
  put([
    ...[10, 1, 4, 5, 6, 2, 3, 9, 7, 8].map(duration_ms => event(1004, start, { duration_ms })),
    bucket([[10, 30, 7], [80, 100, 1]]), bucket([[25, 50, 2]]), bucket([[1, 2, 99]], noon),
    event(1003, start, { duration_ms: 99999 }),
    ...[100, 400, 300, 200].map(duration_ms => event(1102, start, { duration_ms })),
    event(1102, start, { duration_ms: 9000, props: { scope: 'prompt' } }),
    event(1102, start, { context: ios, duration_ms: 800 }),
  ])
  const { current } = read(overview)
  assert.deepEqual(current.android.android_cold_ttid, { samples: 10, avg_ms: 5.5, p50_ms: 5, p90_ms: 9 })
  assert.deepEqual(current.ios.ios_first_draw, {
    samples: 10, avg_ms_range: [20, 41], p50_ms_range: [10, 30], p90_ms_range: [25, 50],
  })
  assert.deepEqual(current.android.camera_frame, { samples: 4, avg_ms: 250, p50_ms: 200, p90_ms: 400 })
  assert.equal(current.ios.camera_frame.p90_ms, 800)
  assert.ok(!('app_ready' in current.android || 'ios_first_draw' in current.android || 'android_cold_ttid' in current.ios))
})

test('late stalls update the day of opening once, details use failure time and prompts stay excluded', t => {
  const { read, put } = store(t)
  const opened = event(1103, start - 1)
  const timeout = fail(1103, 'first_timeout')
  const other = event(1103)
  const ok = event(1103)
  const prompt = { scope: 'prompt' }
  put([opened, timeout, other, ok, fail(1103, 'camera_open_failed'), fail(1103, 'first_timeout', { props: prompt }),
    fail(1105, 'preview_stall', { op_id: timeout.op_id }),
    fail(1105, 'preview_stall', { op_id: other.op_id, context: { ...android, install_key: randomUUID() } }),
    fail(1105, 'preview_stall', { op_id: ok.op_id, props: prompt }),
    fail(1202, 'capture'), fail(1202, 'capture'), fail(1503, 'network')])
  const yesterday = { ...overview, day: 'yesterday' }
  assert.equal(read(yesterday).current.android.camera.black_rate, 0)
  put([fail(1105, 'preview_stall', { op_id: opened.op_id })])
  assert.equal(read(yesterday).current.android.camera.black_rate, 1)
  const current = read(overview).current.android
  assert.deepEqual(current.camera, { opens: 3, first_timeout: 1, stalls: 0, affected: 1, affected_installs: 1,
    open_failures: 1, unpaired_stalls: 1, black_rate: 1 / 3 })
  assert.deepEqual(current.photo_fail, { failures: 2, affected_installs: 1 })
  assert.deepEqual(current.team_fail, { failures: 1, affected_installs: 1 })
  assert.equal(read({ ...failures, type_id: 1105 }).rows.length, 3)
  assert.equal(read({ ...failures, type_id: 1105, day: 'yesterday' }).rows.length, 0)
  assert.equal(read({ ...failures, type_id: 1103 }).rows.length, 2)
})

test('release labels come exclusively from exact platform, version and build configuration', t => {
  const { read, put } = store(t)
  const query = { day: 'today', view: 'versions', platform: 'android' }
  const current = { version: '4.4.0', build: '4401' }, previous = { version: '4.4.0', build: '4400' }
  put([event(1103), event(1103, start, { context: ios }),
    event(1103, start, { context: { ...android, version: '4.3.9' } }),
    fail(1103, 'first_timeout', { context: { ...android, ...previous } })])
  assert.equal(read(query).current, null)
  assert.equal(read(query).previous, null)
  const data = read({ ...query, releases: { current, previous } })
  assert.equal(data.current.version, current.version)
  assert.equal(data.current.metrics.camera.opens, 1)
  assert.equal(data.current.metrics.camera.black_rate, 0)
  assert.equal(data.previous.metrics.camera.black_rate, 1)
  assert.equal(data.previous.build, previous.build)
  const empty = read({ ...query, releases: { current: { ...current, build: '4409' } } })
  assert.equal(empty.current.metrics.camera.black_rate, null)
  assert.equal(empty.current.metrics.camera_frame.samples, 0)
})

test('top 20 models and top 5 reasons per state keep the full denominator and stable ties', t => {
  const { read, put } = store(t)
  const models = { day: 'today', view: 'models', platform: 'android' }
  const reasons = { ...models, view: 'reasons' }
  put(Array.from({ length: 20 }, (_, i) => fail(1103, 'first_timeout',
    { context: { ...android, model: 'model-' + i }, props: { path: 'android_gl' } })))
  assert.equal(read(models).more_groups, false)
  put([fail(1103, 'first_timeout'), fail(1103, 'first_timeout'), fail(1103, 'camera_open_failed'),
    fail(1105, 'preview_stall'), fail(1503, 'cos'),
    ...Array.from({ length: 6 }, (_, raw_code) => fail(1202, 'capture', { props: { raw_code } })),
    fail(1202, 'capture', { props: { raw_code: 5 } })])
  const top = read(models)
  assert.equal(top.rows.length, 20)
  assert.equal(top.rows[0].affected, 2)
  assert.equal(top.rows[0].affected_installs, 1)
  assert.equal(top.rows[0].unpaired_stalls, 1)
  assert.equal(top.more_groups, true)
  const groups = read(reasons)
  assert.equal(groups.more_groups, true)
  const capture = groups.rows.filter(r => r.type_id === 1202)
  assert.deepEqual(capture.map(r => r.raw_code), [5, 0, 1, 2, 3])
  assert.equal(capture[0].share, 2 / 7)
  assert.equal(capture[4].share, 1 / 7)
  assert.equal(groups.rows.filter(r => r.type_id !== 1202).length, 4)
  assert.ok(groups.rows.filter(r => r.type_id !== 1202).every(r => r.share === 1))
  assert.deepEqual(read({ ...reasons, platform: 'ios' }).rows, [])
})

test('failure pages seek by time and id, pin the snapshot, hide internal fields and bound diagnostics', t => {
  const { read, put } = store(t, true)
  const diag = { network: 'offline', retries: 3, steps: ['queued', 'cos', 'failed'] }
  const upload = (raw_code, time = noon - 1) => fail(1503, 'network', { props: { raw_code, diag } }, time)
  put([fail(1503, 'network', { props: { diag: { url: 'https://invalid.example/private' } } }, start),
    ...Array.from({ length: 40 }, (_, raw) => upload(raw)),
    upload(40, noon), fail(1202, 'capture'), fail(1503, 'network', { context: ios })])
  const prepare = DatabaseSync.prototype.prepare, plans = []
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    assert.doesNotMatch(sql, /\b(?:offset|count)\b/i)
    if (sql.includes('LIMIT 21')) {
      const plan = prepare.call(this, 'EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail)
      plans.push(plan.join(' '))
    }
    return prepare.call(this, sql)
  })
  const first = read(failures, now + 290_000)
  assert.equal(first.rows.length, 20)
  assert.deepEqual(first.rows[0].diag, diag)
  assert.ok(!/install|event_id|op_id|\bid\b|details/.test(JSON.stringify(first.rows)))
  assert.ok(!('total' in first || 'offset' in first))
  put([upload(41, start + 1), upload(42)], now + 300_000)
  const second = read({ ...failures, page: first.next_cursor }, now + 300_000)
  const last = read({ ...failures, page: second.next_cursor }, now + 310_000)
  assert.deepEqual(second.window, first.window)
  assert.equal(last.as_of, first.as_of)
  assert.equal(last.rows.length, 1)
  assert.equal(last.rows[0].diag, null)
  assert.equal(last.next_cursor, null)
  assert.deepEqual([...first.rows, ...second.rows].map(r => r.raw_code),
    Array.from({ length: 40 }, (_, i) => 39 - i))
  assert.equal(read(failures, now + 310_000).rows[0].raw_code, 40)
  assert.equal(plans.length, 4)
  for (const plan of plans) {
    assert.match(plan, /SEARCH q USING INDEX failures_time/)
    assert.doesNotMatch(plan, /TEMP B-TREE/)
  }
})

test('expired, mismatched, pruned and cross-midnight cursors fail closed', t => {
  const { read, put, writer } = store(t)
  const late = start + day - 1000
  put(Array.from({ length: 21 }, () => fail(1503, 'network')))
  const page = read(failures).next_cursor
  const gone = { status: 410, code: 'cursor_expired' }
  for (const other of [{ day: 'yesterday' }, { platform: 'ios' }, { type_id: 1202 }]) {
    assert.throws(() => read({ ...failures, ...other, page }), gone)
  }
  assert.throws(() => read({ ...failures, page }, now + 300_000), gone)
  const beforeMidnight = read(failures, late)
  assert.throws(() => read({ ...failures, page: beforeMidnight.next_cursor }, late + 1000), gone)
  writer.prune(now + 15 * day)
  assert.throws(() => read({ ...failures, page }), gone)
})

test('invalid queries roll back the read transaction and release the connection', t => {
  const { read } = store(t)
  for (const query of [{ ...overview, day: 'custom' }, { view: 'summary' }, { ...failures, type_id: 1003 },
    { ...failures, platform: 'all' }, { view: 'versions', platform: 'ios', releases: { current: { version: '4' } } }]) {
    assert.throws(() => read(query), { status: 400, code: 'invalid_query' })
  }
  assert.equal(read(overview).comparison, 'missing')
})
