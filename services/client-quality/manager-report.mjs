import { KEEP_MS, managerAggregate } from './report.mjs'
import { validDiag } from './protocol.mjs'

const DAY = 86400_000
const SHANGHAI = 8 * 3600_000
const FIVE_MINUTES = 300_000
const iso = ms => new Date(ms).toISOString()
const midnight = ms => Math.floor((ms + SHANGHAI) / DAY) * DAY - SHANGHAI
const windowOf = ({ from, to }) => ({ from: iso(from), to: iso(to) })

function bounds(day, now) {
  const start = midnight(now)
  if (day === 'yesterday') return { from: start - DAY, to: start }
  // Allow a normal 120s batch to arrive and only compare completed intervals.
  const cutoff = Math.floor((now - 120_000) / FIVE_MINUTES) * FIVE_MINUTES
  return { from: start, to: Math.max(start, cutoff) }
}

function invalidQuery() {
  throw Object.assign(new RangeError('Invalid Manager query'), { status: 400, code: 'invalid_query' })
}

function expired() {
  throw Object.assign(new RangeError('Expired Manager page'), { status: 410, code: 'cursor_expired' })
}

function metrics(db, range, now, platform, release) {
  if (range.from < range.to) {
    return managerAggregate(db, { ...range, platform, ...release, view: 'summary' }, now)
  }
  // Before 00:07 local time there is no complete interval to query.
  const speed = () => ({ samples: 0, avg_ms: null, p50_ms: null, p90_ms: null })
  const launch = platform === 'ios'
    ? { ios_first_draw: { samples: 0, avg_ms_range: null, p50_ms_range: null, p90_ms_range: null } }
    : { android_cold_ttid: speed() }
  return {
    ...launch, camera_frame: speed(),
    camera: { opens: 0, first_timeout: 0, stalls: 0, affected: 0, affected_installs: 0,
      open_failures: 0, unpaired_stalls: 0, black_rate: null },
    photo_fail: { failures: 0, affected_installs: 0 },
    team_fail: { failures: 0, affected_installs: 0 },
  }
}

function hasData({ android, ios }) {
  return [android, ios].some(m => (m.android_cold_ttid ?? m.ios_first_draw).samples > 0 ||
    m.camera_frame.samples > 0 || m.camera.opens > 0 || m.camera.open_failures > 0 ||
    m.camera.unpaired_stalls > 0 || m.photo_fail.failures > 0 || m.team_fail.failures > 0)
}

function overview(db, range, now) {
  const slice = times => ({
    window: windowOf(times),
    android: metrics(db, times, now, 'android'),
    ios: metrics(db, times, now, 'ios'),
  })
  const current = slice(range)
  const prior = { from: range.from - 7 * DAY, to: range.to - 7 * DAY }
  let comparison, previous_week = null
  if (range.from === range.to) comparison = 'empty_window'
  else if (prior.from <= now - KEEP_MS) comparison = 'truncated'
  else {
    const baseline = slice(prior)
    if (hasData(baseline)) previous_week = baseline
    // This is window-level availability. A metric can still lack samples on either OS.
    comparison = previous_week && hasData(current) ? 'matched' : 'missing'
  }
  return { current, previous_week, comparison, business: { status: 'not_connected' } }
}

function releaseMetrics(db, range, now, platform, release) {
  if (release == null) return null
  const { version, build } = release
  if (![version, build].every(x => typeof x === 'string' && /^[a-zA-Z0-9._+-]{1,40}$/.test(x))) invalidQuery()
  return { version, build, metrics: metrics(db, range, now, platform, { version, build }) }
}

function failureRow({ occurred, id, details, ...fields }) {
  // Recheck the closed, type-specific diagnostic schema even for historical records.
  const diag = details == null ? null : JSON.parse(details)
  return { ...fields, occurred_at: iso(occurred), diag: validDiag(diag, fields.type_id) ? diag : null }
}

// Only the HTTP layer sees the internal cursor object. It binds a short random
// handle to the authenticated account, permissions and the original filters.
function failures(db, { day, platform, type_id, page }, now) {
  if (![1103, 1105, 1202, 1503].includes(type_id)) invalidQuery()
  if (page != null && (page.day !== day || page.platform !== platform || page.type_id !== type_id ||
      ![page.asOf, page.maxId, page.maxReceived, page.occurred, page.id].every(Number.isSafeInteger) ||
      page.asOf > now || page.asOf <= now - FIVE_MINUTES || midnight(page.asOf) !== midnight(now) ||
      page.id < 1 || page.id > page.maxId)) expired()
  const asOf = page?.asOf ?? now
  const range = bounds(day, asOf)
  const result = { day, window: windowOf(range), platform, type_id, scope: 'ready',
    as_of: iso(asOf), rows: [], next_cursor: null }
  if (page && (page.occurred < range.from || page.occurred >= range.to)) expired()
  if (range.from === range.to) return result

  // Pin the committed high-water row in the same read transaction. The table
  // has no AUTOINCREMENT, so reject a deleted/reused high-water row on resume.
  const high = page
    ? db.prepare('SELECT id,received FROM events WHERE id=?').get(page.maxId)
    : db.prepare('SELECT id,received FROM events ORDER BY id DESC LIMIT 1').get()
  if (page && high?.received !== page.maxReceived) expired()
  if (!high) return result
  const params = { platform, type_id, maxId: high.id, from: range.from }
  const before = page ? '(q.occurred,q.id)<(:occurred,:id)' : 'q.occurred<:to'
  if (page) Object.assign(params, { occurred: page.occurred, id: page.id })
  else params.to = range.to

  // Walk the existing partial (occurred,rowid) index in reverse. Starting from
  // profiles or events_kind_time here would require a separate full-day sort.
  const rows = db.prepare(`
    SELECT q.id,q.occurred,p.platform,p.manufacturer,p.model,p.os_version,p.version,p.build,
      q.kind type_id,q.err error_code,q.stage,q.native_code raw_code,q.duration duration_ms,
      q.entry,q.path,q.scope,q.details
    FROM events q INDEXED BY failures_time CROSS JOIN profiles p ON p.id=q.profile
    WHERE q.outcome='fail' AND q.occurred>=:from AND ${before} AND q.id<=:maxId
      AND q.kind=:type_id AND coalesce(q.scope,'ready')='ready' AND p.platform=:platform
    ORDER BY q.occurred DESC,q.id DESC LIMIT 21`).all(params)
  if (rows.length > 20) {
    rows.pop()
    const { occurred, id } = rows.at(-1)
    result.next_cursor = { day, platform, type_id, asOf, maxId: high.id, maxReceived: high.received, occurred, id }
  }
  result.rows = rows.map(failureRow)
  return result
}

export function buildManagerReport(db, query, now) {
  const { day = 'today', view, platform, releases, type_id, page } = query
  if (!['today', 'yesterday'].includes(day) || !Number.isSafeInteger(now)) invalidQuery()
  if (view !== 'overview' && !['android', 'ios'].includes(platform)) invalidQuery()
  if (view === 'failures') return failures(db, { day, platform, type_id, page }, now)
  const range = bounds(day, now)
  const meta = { day, timezone: 'Asia/Shanghai', scope: 'ready', generated_at: iso(now), freshness: 'fresh' }
  if (view === 'overview') return { ...meta, ...overview(db, range, now) }
  const focus = { ...meta, platform, window: windowOf(range) }
  if (view === 'versions') return {
    ...focus,
    current: releaseMetrics(db, range, now, platform, releases?.current),
    previous: releaseMetrics(db, range, now, platform, releases?.previous),
  }
  if (view !== 'models' && view !== 'reasons') invalidQuery()
  const ranking = range.from === range.to
    ? { rows: [], more_groups: false }
    : managerAggregate(db, { ...range, platform, view }, now)
  return { ...focus, view, ...ranking }
}
