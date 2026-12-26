import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { buildReport, KEEP_MS } from './report.mjs'
import { buildManagerReport } from './manager-report.mjs'

const ADMIT_MS = 13 * 86400_000
const FUTURE_MS = 120_000
const SCHEMA = 2
const profilesDDL = `
  CREATE TABLE profiles (
    id INTEGER PRIMARY KEY,
    platform TEXT NOT NULL,
    manufacturer TEXT NOT NULL,
    model TEXT NOT NULL,
    os_version TEXT NOT NULL,
    version TEXT NOT NULL,
    build TEXT NOT NULL,
    UNIQUE(platform,manufacturer,model,os_version,version,build)
  ) STRICT;
`
const eventsDDL = `
  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    eid BLOB NOT NULL UNIQUE CHECK(length(eid)=16),
    op BLOB NOT NULL CHECK(length(op)=16),
    kind INTEGER NOT NULL CHECK(kind IN (1003,1004,1102,1103,1105,1202,1503)),
    rev INTEGER NOT NULL CHECK(rev=2),
    occurred INTEGER NOT NULL,
    received INTEGER NOT NULL,
    opened INTEGER,
    install BLOB NOT NULL CHECK(length(install)=16),
    profile INTEGER NOT NULL REFERENCES profiles(id),
    outcome TEXT NOT NULL CHECK(outcome IN ('ok','fail')),
    duration INTEGER CHECK(duration>=0),
    err TEXT,
    entry TEXT,
    path TEXT,
    stage TEXT,
    native_code INTEGER,
    scope TEXT,
    details TEXT,
    UNIQUE(kind,op)
  ) STRICT;
  CREATE INDEX events_time ON events(occurred);
  CREATE INDEX events_profile ON events(profile);
  CREATE INDEX events_kind_time ON events(kind,coalesce(opened,occurred));
  CREATE INDEX failures_time ON events(occurred) WHERE outcome='fail';
  PRAGMA user_version = ${SCHEMA};
`

function transaction(db, begin, fn) {
  db.exec(begin)
  try {
    const value = fn()
    db.exec('COMMIT')
    return value
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

// UUID shape, field allowlists and service identity are validated by the HTTP boundary.
// One file belongs exclusively to one project, source and environment.
function uuidBytes(value) {
  return Buffer.from(value.replaceAll('-', ''), 'hex')
}

function sameContent(existing, row) {
  // Ignore transport identity and receive time. Every other normalized field must match.
  return existing.every((v, i) => i === 0 || i === 5 ||
    (v instanceof Uint8Array ? Buffer.from(v).equals(row[i]) : v === row[i]))
}

const oldFields = 'eid,op,kind,rev,occurred,received,opened,install,profile,outcome,duration,err,entry,path,stage,native_code,scope'
const fields = oldFields + ',details'
function details(e) {
  if (e.type_id === 1004 && e.context.platform === 'ios') {
    return JSON.stringify({ period_start:e.props.period_start, buckets:e.props.buckets })
  }
  if (e.props?.diag == null) return null
  // Payload key order is not significant. The sequence of observed steps is.
  return JSON.stringify(e.props.diag, Object.keys(e.props.diag).sort())
}

// v1's CHECK constraint cannot admit 1004. Rebuild only the isolated event table,
// atomically, leaving profiles, row ids, delivery times and both unique keys intact.
function migrateV1(db) {
  db.exec(`
    ALTER TABLE events RENAME TO events_v1;
    DROP INDEX events_time;
    DROP INDEX events_profile;
    DROP INDEX events_kind_time;
    ${eventsDDL}
    INSERT INTO events(id,${oldFields}) SELECT id,${oldFields} FROM events_v1;
    DROP TABLE events_v1;
  `)
}
function makeWriter(db) {
  const findProfile = db.prepare(`
    SELECT id FROM profiles WHERE platform=? AND manufacturer=? AND model=? AND os_version=? AND version=? AND build=?
  `)
  const newProfile = db.prepare(`
    INSERT INTO profiles(platform,manufacturer,model,os_version,version,build) VALUES (?,?,?,?,?,?)
  `)
  const put = db.prepare(`
    INSERT INTO events(${fields}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT DO NOTHING
  `)
  const find = db.prepare(`SELECT ${fields} FROM events WHERE eid=? OR (kind=? AND op=?)`)
  find.setReturnArrays(true)
  const discardProfile = db.prepare(`
    DELETE FROM profiles WHERE id=? AND NOT EXISTS(SELECT 1 FROM events WHERE profile=?)
  `)
  const removeOld = db.prepare(`
    DELETE FROM events WHERE id IN (
      SELECT id FROM events WHERE occurred<=? ORDER BY occurred LIMIT ?
    ) RETURNING profile
  `)

  function insert(e, now) {
    const ack = { event_id: e.event_id }
    const occurred = Date.parse(e.occurred_at)
    if (!Number.isFinite(occurred) || occurred > now + FUTURE_MS) {
      return { ...ack, status: 'rejected', code: 'clock' }
    }
    if (occurred <= now - ADMIT_MS) {
      return { ...ack, status: 'rejected', code: 'expired' }
    }
    const c = e.context
    const props = e.props ?? {}
    const key = [c.platform, c.manufacturer, c.model, c.os_version, c.version, c.build]
    const oldProfile = findProfile.get(...key)
    const profile = oldProfile?.id ?? newProfile.run(...key).lastInsertRowid
    const install = createHash('sha256').update('timeprint-quality/v2:').update(uuidBytes(c.install_key)).digest().subarray(0, 16)
    const row = [
      uuidBytes(e.event_id), uuidBytes(e.op_id), e.type_id, e.rev, occurred, now,
      props.opened_at == null ? null : Date.parse(props.opened_at), install, profile,
      e.result, e.duration_ms ?? null, e.error_code ?? null, props.entry ?? null, props.path ?? null,
      props.stage ?? null, props.raw_code ?? null, props.scope ?? null, details(e),
    ]
    if (put.run(...row).changes === 1) return { ...ack, status: 'accepted' }
    if (!oldProfile) discardProfile.run(profile, profile)
    const matches = find.all(row[0], row[2], row[1])
    if (matches.length === 1 && sameContent(matches[0], row)) {
      return { ...ack, status: 'duplicate' }
    }
    return { ...ack, status: 'rejected', code: 'conflict' }
  }

  return {
    ingest(events, now = Date.now()) {
      return transaction(db, 'BEGIN IMMEDIATE', () => events.map(e => insert(e, now)))
    },
    prune(now = Date.now(), limit = 1000) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid cleanup limit')
      return transaction(db, 'BEGIN IMMEDIATE', () => {
        const rows = removeOld.all(now - KEEP_MS, Math.min(limit, 5000))
        for (const id of new Set(rows.map(r => r.profile))) discardProfile.run(id, id)
        return rows.length
      })
    },
  }
}

function requireSafeWal(db) {
  // Fail closed on builds before the WAL-reset fix. The runtime image ships SQLite.
  const version = db.prepare('SELECT sqlite_version() AS version').get().version
  const [major, minor, patch] = version.split('.').map(Number)
  if (!(major > 3 || (major === 3 && (minor > 51 || (minor === 51 && patch >= 3))))) {
    throw new Error('SQLite >= 3.51.3 is required for quality WAL')
  }
}

function checkVersion(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version
  if (version !== SCHEMA) throw new Error('Unsupported quality database schema')
}

// A volume must never silently merge testing and production traffic.
const appIds = { dev:0x54505101, staging:0x54505102, prod:0x54505103 }
export function openStore(file, { readOnly = false, env = 'dev', dbMiB = 6144 } = {}) {
  if (!Object.hasOwn(appIds, env) || !Number.isInteger(dbMiB) || dbMiB < 16 || dbMiB > 102400)
    throw new Error('Invalid database configuration')
  const db = new DatabaseSync(file, { readOnly, timeout: 2000 })
  try {
    requireSafeWal(db)
    const version = db.prepare('PRAGMA user_version').get().user_version
    const fresh = version === 0
    const appId = db.prepare('PRAGMA application_id').get().application_id
    if (appId !== appIds[env] && (!fresh || readOnly || appId !== 0 ||
        db.prepare('SELECT count(*) AS n FROM sqlite_schema').get().n !== 0))
      throw new Error('Wrong environment or unrelated database')
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA temp_store=FILE; PRAGMA mmap_size=0')
    if (readOnly) {
      db.exec('PRAGMA query_only=ON; PRAGMA cache_size=-32768')
    } else {
      const mode = db.prepare('PRAGMA journal_mode=WAL').get().journal_mode
      if (file !== ':memory:' && mode !== 'wal') throw new Error('SQLite WAL is required')
      db.exec('PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=1000; PRAGMA cache_size=-65536')
      if (process.platform === 'darwin') db.exec('PRAGMA fullfsync=ON')
      const pageSize = db.prepare('PRAGMA page_size').get().page_size
      db.exec('PRAGMA max_page_count=' + Math.floor(dbMiB * 1048576 / pageSize))
      if (fresh) {
        transaction(db, 'BEGIN IMMEDIATE', () => {
          db.exec(profilesDDL + eventsDDL)
          db.exec('PRAGMA application_id=' + appIds[env])
        })
      } else if (version === 1) {
        transaction(db, 'BEGIN IMMEDIATE', () => migrateV1(db))
      }
    }
    checkVersion(db)
    const unavailable = () => { throw new Error('Read-only quality store') }
    const writer = readOnly ? { ingest: unavailable, prune: unavailable } : makeWriter(db)
    return {
      ...writer,
      // The pagination count, rows and summary must all reflect the same data snapshot.
      report(filters, now = Date.now()) {
        return transaction(db, 'BEGIN', () => buildReport(db, filters, now))
      },
      // Both platforms, periods and release comparisons see one WAL snapshot.
      managerReport(query, now = Date.now()) {
        return transaction(db, 'BEGIN', () => buildManagerReport(db, query, now))
      },
      close() { db.close() },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
