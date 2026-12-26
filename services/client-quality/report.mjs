// All times are UTC milliseconds. The caller chooses the reporting timezone.
// Apply both retention and [from,to) even when cleanup has not yet run.
export const KEEP_MS = 14 * 86400_000

function query(db, params, filters, managerPlatform) {
  const profile = []
  const clauses = []
  const args = { ...params }
  for (const key of ['platform', 'version', 'build', 'model', 'os_version']) {
    if (filters[key] == null) continue
    profile.push(`${key}=:${key}`)
    args[key] = filters[key]
  }
  if (profile.length) clauses.push(`q.profile IN (SELECT id FROM profiles WHERE ${profile.join(' AND ')})`)
  if (filters.path != null) {
    clauses.push('q.path=:path')
    args.path = filters.path
  }
  if (filters.scope !== 'all') {
    clauses.push("coalesce(q.scope,'ready')=:scope")
    args.scope = filters.scope ?? 'ready'
  }
  if (filters.view === 'failures' && filters.type_id != null) {
    clauses.push('q.kind=:type_id')
    args.type_id = filters.type_id
  }
  // Failure drill-down uses the instant of failure, even if the camera
  // opened the day before. The black-rate denominator still uses open time.
  const anchor = filters.view === 'failures' ? 'q.occurred' : 'coalesce(q.opened,q.occurred)'
  const window = `
    ${anchor}>=:lo AND ${anchor}<:hi
    AND q.occurred>=:earliest AND q.occurred<=:now
    ${clauses.length ? 'AND ' + clauses.join(' AND ') : ''}`
  const prepare = sql => {
    const statement = db.prepare(sql)
    statement.setAllowUnknownNamedParameters(true)
    return statement
  }
  const all = sql => prepare(sql).all(args)
  const one = sql => ({ ...prepare(sql).get(args) })
  const each = sql => prepare(sql).iterate(args)
  return { window, all, one, each, managerPlatform }
}

// Probe the unique (kind,op) index once per open. A late stall belongs to its
// original open, even across days. Never join different app installations.
// The dashboard is always single-platform and excludes prompted sessions.
// The paired event can carry a different profile after a version change.
const samePlatform = (alias, platform) => platform ? `
  AND (${alias}.profile=q.profile OR EXISTS (
    SELECT 1 FROM profiles p WHERE p.id=${alias}.profile AND p.platform=:platform
  ))` : ''
const cameras = ({ window, managerPlatform }) => `
  camera AS (
    SELECT q.profile,q.path,q.install,
      CASE WHEN q.err='first_timeout' THEN 'first_timeout'
           WHEN q.outcome='fail' THEN 'open_failure'
           WHEN s.op IS NOT NULL THEN 'stall'
           ELSE 'ok' END AS state,
      CASE WHEN q.outcome='fail' THEN q.err ELSE s.err END AS err,
      CASE WHEN q.outcome='fail' THEN q.stage ELSE s.stage END AS stage,
      CASE WHEN q.outcome='fail' THEN q.native_code ELSE s.native_code END AS native_code,
      CASE WHEN q.outcome='fail' THEN q.occurred ELSE s.occurred END AS last_ms
    FROM events q LEFT JOIN events s ON s.kind=1105 AND s.op=q.op AND s.install=q.install
      AND s.occurred>=:earliest AND s.occurred<=:now
      ${managerPlatform ? "AND coalesce(s.scope,'ready')='ready'" : ''}
      ${samePlatform('s', managerPlatform)}
    WHERE q.kind=1103 AND ${window}
    UNION ALL
    SELECT q.profile,q.path,q.install,'unpaired',q.err,q.stage,q.native_code,q.occurred
    FROM events q WHERE q.kind=1105 AND ${window}
      AND NOT EXISTS (
        SELECT 1 FROM events x WHERE x.kind=1103 AND x.op=q.op AND x.install=q.install
        AND x.occurred>=:earliest AND x.occurred<=:now
        ${samePlatform('x', managerPlatform)}
      )
  )`

const cameraCounters = `
  count(*) FILTER (WHERE state IN ('ok','first_timeout','stall')) AS opens,
  count(*) FILTER (WHERE state='first_timeout') AS first_timeout,
  count(*) FILTER (WHERE state='stall') AS stalls,
  count(*) FILTER (WHERE state IN ('first_timeout','stall')) AS affected,
  count(DISTINCT install) FILTER (WHERE state IN ('first_timeout','stall')) AS affected_installs,
  count(*) FILTER (WHERE state='open_failure') AS open_failures,
  count(*) FILTER (WHERE state='unpaired') AS unpaired_stalls`
const ratio = 'affected*1.0/nullif(opens,0) AS black_rate'

// Integer millisecond histogram. Percentiles use nearest rank over the whole
// requested window, including late but successful first frames.
function speed(q) {
  // The dashboard never displays app-ready (1003) or the other OS's launch metric.
  const kinds = q.managerPlatform === 'ios' ? '1102' : q.managerPlatform === 'android' ? '1004,1102' : '1003,1004,1102'
  const bins = q.each(`
    SELECT q.kind,q.duration,count(*) AS n,sum(count(*)) OVER (PARTITION BY q.kind) AS samples
    FROM events q
    WHERE q.kind IN (${kinds}) AND q.outcome='ok' AND q.duration IS NOT NULL AND ${q.window}
    GROUP BY q.kind,q.duration ORDER BY q.kind,q.duration`)
  const empty = () => ({ samples: 0, avg_ms: null, p50_ms: null, p90_ms: null })
  const app_ready = empty(), camera_frame = empty(), android_cold_ttid = empty()
  let sum = 0, rank = 0
  for (const b of bins) {
    const stat = b.kind === 1003 ? app_ready : b.kind === 1004 ? android_cold_ttid : camera_frame
    if (!stat.samples) {
      stat.samples = b.samples
      sum = rank = 0
    }
    sum += b.n * b.duration
    rank += b.n
    if (rank >= Math.ceil(b.samples / 2)) stat.p50_ms ??= b.duration
    if (rank >= Math.ceil(b.samples * 9 / 10)) stat.p90_ms ??= b.duration
    if (rank === b.samples) stat.avg_ms = sum / b.samples
  }
  if (q.managerPlatform === 'android') return { android_cold_ttid, camera_frame }
  if (q.managerPlatform === 'ios') return { ios_first_draw: firstDraw(q), camera_frame }
  return { app_ready, camera_frame, android_cold_ttid, ios_first_draw: firstDraw(q) }
}

// A bucket represents n samples in [lo,hi]. Aggregate counts at each endpoint
// independently, so distributions with different bucket widths remain comparable.
// Do not expand buckets, take their midpoints or combine them with Android TTID.
function firstDraw(q) {
  const stat = { samples:0, avg_ms_range:null, p50_ms_range:null, p90_ms_range:null }
  const bins = q.each(`
    WITH bins AS (
      SELECT endpoint.column1 AS edge, b.value ->> endpoint.column1 AS ms,
        sum(b.value ->> 2) AS n
      FROM events q CROSS JOIN json_each(q.details,'$.buckets') b
        CROSS JOIN (VALUES(0),(1)) endpoint
      WHERE q.kind=1004 AND q.details IS NOT NULL AND ${q.window}
      GROUP BY edge,ms
    )
    SELECT edge,ms,n,sum(n) OVER (PARTITION BY edge) samples FROM bins ORDER BY edge,ms`)
  let edge, rank, sum
  for (const b of bins) {
    if (edge !== b.edge) {
      edge = b.edge
      rank = sum = 0
      stat.samples = b.samples
      stat.avg_ms_range ??= []
      stat.p50_ms_range ??= []
      stat.p90_ms_range ??= []
    }
    rank += b.n
    sum += b.ms * b.n
    if (rank >= Math.ceil(b.samples / 2)) stat.p50_ms_range[edge] ??= b.ms
    if (rank >= Math.ceil(b.samples * 9 / 10)) stat.p90_ms_range[edge] ??= b.ms
    if (rank === b.samples) stat.avg_ms_range[edge] = sum / b.samples
  }
  return stat
}

function failurePage(q, info, limit, offset) {
  if (limit > 100) throw new RangeError('Failure page too large')
  const where = `q.outcome='fail' AND ${q.window}`
  const total = q.one(`SELECT count(*) AS n FROM events q WHERE ${where}`).n
  const rows = offset >= total ? [] : q.all(`
    SELECT q.occurred,p.platform,p.manufacturer,p.model,p.os_version,p.version,p.build,
      q.kind type_id,q.err error_code,q.stage,q.native_code raw_code,q.duration duration_ms,
      q.entry,q.path,q.scope,q.details
    FROM events q JOIN profiles p ON q.profile=p.id
    WHERE ${where}
    ORDER BY q.occurred DESC,q.id DESC LIMIT :limit OFFSET :offset`)
  return { ...info, offset, limit, total, rows:rows.map(({ occurred,details,...r }) => ({
    ...r, occurred_at:new Date(occurred).toISOString(), diag:details == null ? null : JSON.parse(details)
  })) }
}

function summary(q) {
  const camera = q.one(`
    WITH ${cameras(q)}, totals AS (SELECT ${cameraCounters} FROM camera)
    SELECT *,${ratio} FROM totals`)
  const failed = q.all(`
    SELECT q.kind, count(*) AS failures, count(DISTINCT install) AS affected_installs
    FROM events q WHERE q.kind IN (1202,1503) AND q.outcome='fail' AND ${q.window}
    GROUP BY q.kind`)
  function failures(kind) {
    const row = failed.find(r => r.kind === kind)
    return { failures: row?.failures ?? 0, affected_installs: row?.affected_installs ?? 0 }
  }
  return { ...speed(q), camera, photo_fail: failures(1202), team_fail: failures(1503) }
}

function models(q) {
  return `
    WITH ${cameras(q)}, totals AS (
      SELECT profile,coalesce(path,'unknown') AS path,${cameraCounters},
        max(last_ms) FILTER (WHERE state IN ('first_timeout','stall','unpaired')) AS last_seen_ms
      FROM camera GROUP BY profile,coalesce(path,'unknown')
    )
    SELECT p.platform,p.manufacturer,p.model,p.os_version,p.version,p.build,t.path,
      opens,first_timeout,stalls,affected,affected_installs,open_failures,unpaired_stalls,last_seen_ms,${ratio}
    FROM totals t JOIN profiles p ON t.profile=p.id
    WHERE affected>0 OR unpaired_stalls>0`
}

function reasons(q) {
  return `
    WITH ${cameras(q)}, incidents AS (
      SELECT CASE WHEN state IN ('stall','unpaired') THEN 1105 ELSE 1103 END AS kind,
        state,err,stage,native_code,install,last_ms
      FROM camera WHERE state<>'ok'
      UNION ALL
      SELECT q.kind,'failure',q.err,q.stage,q.native_code,q.install,q.occurred FROM events q
      WHERE q.kind IN (1202,1503) AND q.outcome='fail' AND ${q.window}
    )
    SELECT kind AS type_id,state,err AS error_code,stage,native_code AS raw_code,
      count(*) AS failures,count(DISTINCT install) AS affected_installs,max(last_ms) AS last_seen_ms,
      count(*)*1.0 / sum(count(*)) OVER (PARTITION BY kind,state) AS share
    FROM incidents
    GROUP BY kind,state,err,stage,native_code`
}

const modelOrder = 'affected DESC,unpaired_stalls DESC,platform,manufacturer,model,os_version,version,build,path'
const reasonOrder = 'failures DESC,error_code,stage,raw_code'

// The Manager API uses the same metrics as the export, without its page totals.
export function managerAggregate(db, { from, to, platform, version, build, view }, now) {
  const earliest = now - KEEP_MS + 1
  const q = query(db, { lo: Math.max(earliest, from), hi: to, earliest, now },
    { platform, version, build, scope: 'ready' }, platform)
  if (view === 'summary') return summary(q)
  if (view === 'models') {
    const rows = q.all(`${models(q)} ORDER BY ${modelOrder} LIMIT 21`)
    return { more_groups: rows.length > 20, rows: rows.slice(0, 20) }
  }
  if (view !== 'reasons') throw new RangeError('Unknown aggregate')
  // Compute shares BEFORE limiting each (kind, state). A sixth group signals overflow.
  const ranked = q.all(`
    SELECT * FROM (
      SELECT *, row_number() OVER (PARTITION BY type_id,state ORDER BY ${reasonOrder}) AS pos
      FROM (${reasons(q)})
    ) WHERE pos<=6 ORDER BY type_id,state,pos`)
  return {
    more_groups: ranked.some(r => r.pos > 5),
    rows: ranked.filter(r => r.pos <= 5).map(({ pos, ...row }) => row),
  }
}

/**
 * summary.app_ready / .camera_frame are successful 1003 / 1102 durations.
 * camera.opens only includes valid 1103 outcomes. One opening can contribute
 * at most one of first_timeout and stalls to affected. Missing denominators
 * yield null, including models with only unpaired 1105s. Open failures are
 * separate and reasons.error_code distinguishes camera_open_failed and unknown.
 * photo_fail / team_fail count failures only. affected_installs is a distinct
 * installation count within each group, never additive across groups.
 * reasons.share is a fraction of failures of the same type_id and state.
 */
export function buildReport(db, filters, now) {
  const { view = 'summary', scope = 'ready', from, to, limit = 100, offset = 0 } = filters
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) {
    throw new RangeError('Invalid report window')
  }
  const earliest = now - KEEP_MS + 1
  const q = query(db, { lo: Math.max(earliest, from), hi: to, earliest, now, limit, offset }, filters)
  const info = { view, scope, from, to, as_of: now, truncated: from < now - KEEP_MS }
  if (view === 'summary') return { ...info, ...summary(q) }
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new RangeError('Invalid pagination')
  }
  if (view === 'failures') return failurePage(q, info, limit, offset)
  if (view !== 'models' && view !== 'reasons') throw new RangeError('Unknown report view')
  const body = view === 'models' ? models(q) : reasons(q)
  const order = view === 'models' ? modelOrder : 'type_id,state,' + reasonOrder
  // Do not duplicate expensive scans for nonempty pages.
  const rows = q.all(`SELECT *,count(*) OVER () AS page_total FROM (${body}) ORDER BY ${order} LIMIT :limit OFFSET :offset`)
  let total = rows[0]?.page_total ?? 0
  if (!rows.length && offset) total = q.one(`SELECT count(*) AS n FROM (${body})`).n
  return { ...info, offset, limit, total, rows: rows.map(({ page_total, ...row }) => row) }
}
