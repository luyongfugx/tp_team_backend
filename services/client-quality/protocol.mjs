// Quality v2. JSON is an untrusted boundary: only declared keys cross into storage.
const PROJECT = 'timeprint'
const ENVS = ['dev', 'staging', 'prod']
const PLATFORMS = ['ios', 'android']
const TYPES = [1003, 1102, 1103, 1105, 1202, 1503]
const ADMIT = 312 * 3600_000
const FUTURE = 120_000
const MAX_DURATION = 259_200_000

const CAMERA = ['camera_busy', 'interrupted', 'init', 'bind', 'session_stopped', 'no_input',
  'no_present', 'egl', 'surface', 'stream_stalled', 'unknown']
const PHOTO = ['capture', 'render', 'watermark', 'encode', 'storage_full', 'album_permission',
  'album_write', 'queue_write', 'timeout', 'unknown']
const UPLOAD = ['file_missing', 'membership', 'auth', 'sts', 'cos', 'network', 'timeout',
  'register', 'reconcile', 'unknown']
export const ERRORS = {
  1103: ['first_timeout', 'camera_open_failed', 'unknown'],
  1105: ['preview_stall', ...CAMERA],
  1202: PHOTO,
  1503: UPLOAD,
}
export const STAGES = { 1103: CAMERA, 1105: CAMERA, 1202: PHOTO, 1503: UPLOAD }
const TICKET = ['project', 'env', 'platform', 'install_key']
const BATCH = ['project', 'env', 'source', 'schema_version', 'batch_id', 'sent_at', 'events']
const EVENT = ['event_id', 'op_id', 'type_id', 'rev', 'occurred_at', 'context', 'result']
const OPTIONAL = ['duration_ms', 'error_code', 'props']
const CONTEXT = ['install_key', 'platform', 'version', 'build', 'os_version', 'manufacturer', 'model']

function shape(x, required, optional = []) {
  return x !== null && typeof x === 'object' && !Array.isArray(x)
    && required.every(k => Object.hasOwn(x, k))
    && Object.keys(x).every(k => required.includes(k) || optional.includes(k))
}

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i
export function isUUID(x) {
  return typeof x === 'string' && UUID.test(x)
}

function iso(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(text)) return null
  const canonical = text.length === 20 ? text.slice(0, -1) + '.000Z' : text
  const ms = Date.parse(canonical)
  // Date.parse can normalize impossible calendar dates such as February 30.
  return Number.isFinite(ms) && new Date(ms).toISOString() === canonical ? canonical : null
}

function abort(code) {
  throw Object.assign(new Error(code), { status: 400, code })
}

export function validateTicket(body, { env }) {
  if (!shape(body, TICKET) || body.project !== PROJECT || !ENVS.includes(env) || env !== body.env
    || !PLATFORMS.includes(body.platform) || !isUUID(body.install_key)) abort('invalid_ticket_request')
  return { ...body, install_key: body.install_key.toLowerCase() }
}

function deviceField(s, max) {
  return typeof s === 'string' && s.length > 0 && s.length <= max && s === s.trim()
    && /^[\p{L}\p{N}._,+()# -]+$/u.test(s)
}

function validContext(c) {
  return shape(c, CONTEXT) && isUUID(c.install_key) && PLATFORMS.includes(c.platform)
    && ['version', 'build', 'os_version'].every(k => typeof c[k] === 'string' && /^[a-zA-Z0-9._+-]{1,40}$/.test(c[k]))
    && deviceField(c.manufacturer, 64) && deviceField(c.model, 96)
}

function validProps(e, occurred) {
  const p = e.props
  const k = e.type_id
  const keys = []
  if (k === 1003 || k === 1102 || k === 1103 || k === 1105) keys.push('scope')
  if (k === 1102 || k === 1103 || k === 1105) keys.push('entry', 'path', 'opened_at')
  if (e.result === 'fail') keys.push('stage', 'raw_code')
  if (!shape(p, [], keys)) return false
  if ('scope' in p && !['ready', 'prompt'].includes(p.scope)) return false
  if ('entry' in p && !(k === 1102 ? ['direct'] : ['direct', 'navigate', 'resume', 'switch']).includes(p.entry)) return false
  if ('path' in p && !(e.context.platform === 'ios' ? ['ios_gl'] : ['android_gl', 'android_stream']).includes(p.path)) return false
  if ('opened_at' in p) {
    const opened = iso(p.opened_at)
    if (!opened || opened > occurred) return false
  }
  if ('stage' in p && !STAGES[k]?.includes(p.stage)) return false
  if ('raw_code' in p && (!Number.isInteger(p.raw_code) || p.raw_code < -2147483648 || p.raw_code > 2147483647)) return false
  return true
}

function invalidRow(e, occurred, install, platform, now) {
  if (!shape(e, EVENT, OPTIONAL) || e.rev !== 2 || !TYPES.includes(e.type_id)
      || !isUUID(e.op_id) || !occurred) return 'invalid_event'
  if (!validContext(e.context)) return 'invalid_context'
  if (e.context.install_key.toLowerCase() !== install || e.context.platform !== platform) return 'identity_mismatch'
  const age = now - Date.parse(occurred)
  if (age >= ADMIT) return 'expired'
  if (age < -FUTURE) return 'clock'

  const timed = e.type_id === 1003 || e.type_id === 1102
  if (e.result === 'ok') {
    if ((!timed && e.type_id !== 1103) || 'error_code' in e) return 'invalid_result'
  } else if (e.result !== 'fail' || !ERRORS[e.type_id]?.includes(e.error_code)) return 'invalid_result'
  if ((timed || 'duration_ms' in e)
      && (!Number.isInteger(e.duration_ms) || e.duration_ms < 0 || e.duration_ms > MAX_DURATION)) return 'invalid_duration'
  if ('props' in e && !validProps(e, occurred)) return 'invalid_props'
  return null
}

/**
 * A broken envelope or unaddressable ACK fails the entire request. Once IDs
 * are unique, reject individual bad rows without starving their neighbours.
 * No edits to caller-owned objects, even if several share the same context.
 */
export function validateBatch(body, { env, installKey, platform, nowMs = Date.now() }) {
  if (!shape(body, BATCH) || body.schema_version !== 2 || body.project !== PROJECT || body.source !== 'mobile'
      || !ENVS.includes(env) || body.env !== env || !isUUID(body.batch_id) || !iso(body.sent_at)
      || !Array.isArray(body.events) || !body.events.length || body.events.length > 50) abort('invalid_batch')
  if (!isUUID(installKey) || !PLATFORMS.includes(platform) || !Number.isSafeInteger(nowMs)) abort('invalid_binding')

  const install = installKey.toLowerCase()
  const events = [], rejected = [], ids = new Set()
  for (const e of body.events) {
    if (!isUUID(e?.event_id)) abort('invalid_event_id')
    const event_id = e.event_id.toLowerCase()
    if (ids.has(event_id)) abort('duplicate_event_id')
    ids.add(event_id)
    const occurred_at = iso(e.occurred_at)
    const code = invalidRow(e, occurred_at, install, platform, nowMs)
    if (code) {
      rejected.push({ event_id, status: 'rejected', code })
      continue
    }
    const record = { ...e, event_id, op_id: e.op_id.toLowerCase(), occurred_at,
      context: { ...e.context, install_key: install } }
    if (record.props) {
      record.props = { ...record.props }
      if (record.props.opened_at) record.props.opened_at = iso(record.props.opened_at)
    }
    events.push(record)
  }
  return { events, rejected }
}
