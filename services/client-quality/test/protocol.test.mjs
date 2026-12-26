import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { validateBatch, validateTicket } from '../protocol.mjs'

function fixture(name = 'ios') {
  return JSON.parse(readFileSync(new URL('../examples/' + name + '.json', import.meta.url), 'utf8'))
}
function binding(batch = fixture()) {
  const { install_key, platform } = batch.events[0].context
  return { env: batch.env, installKey: install_key, platform, nowMs: Date.parse(batch.sent_at) }
}

for (const platform of ['ios', 'android']) {
  test(platform + ' sample passes without mutation and exercises all six types', () => {
    const batch = fixture(platform)
    const original = structuredClone(batch)
    const { events, rejected } = validateBatch(batch, binding(batch))
    assert.deepEqual(rejected, [])
    assert.deepEqual(events, original.events)
    assert.deepEqual(batch, original)
    assert.deepEqual(new Set(events.map(e => e.type_id)), new Set([1003, 1102, 1103, 1105, 1202, 1503]))
    assert.ok(events.some(e => e.type_id === 1103 && e.op_id === events.find(o => o.type_id === 1102).op_id))
  })
}

test('response fixtures bind to the iOS batch including shuffled and missing partial results', () => {
  const { batch_id, events } = fixture()
  const ids = events.map(e => e.event_id)
  assert.deepEqual(fixture('ack'), { batch_id, results: ids.map(event_id => ({ event_id, status: 'accepted' })) })
  const partial = fixture('partial-ack')
  assert.equal(partial.batch_id, batch_id)
  assert.deepEqual(partial.results.map(r => r.event_id), ids.slice(0, -1).reverse())
  assert.deepEqual(new Set(partial.results.map(r => r.status)), new Set(['accepted', 'duplicate', 'rejected', 'retry']))
})

test('ticket is installation-, platform- and environment-specific, with no extra fields', () => {
  const { env, installKey, platform } = binding()
  const ticket = { project: 'timeprint', env, platform, install_key: installKey.toUpperCase() }
  assert.deepEqual(validateTicket(ticket, { env }), { ...ticket, install_key: installKey })
  for (const bad of [null, [], {env:'prod'}, {platform:'iOS'}, {install_key:null}, {project:'other'}, {user_id:1}]) {
    const arg = bad === null || Array.isArray(bad) ? bad : { ...ticket, ...bad }
    assert.throws(() => validateTicket(arg, { env }), { status: 400, code: 'invalid_ticket_request' })
  }
})

test('batch faults and ambiguous IDs fail before the transaction', () => {
  const batch = fixture(), opts = binding(batch), first = batch.events[0]
  const fault = (body, code) => assert.throws(() => validateBatch(body, opts), { status: 400, code })
  for (const patch of [{schema_version:1}, {batch_id:'bad'}, {project:'unknown'}, {source:'server'},
    {env:'prod'}, {foo:1}, {events:[]}, {events:Array(51).fill(first)}, {sent_at:'2026-02-30T00:00:00Z'}]) {
    fault({ ...batch, ...patch }, 'invalid_batch')
  }
  for (const row of [null, {}, { event_id: 123 }, { event_id: 'not-uuid' }]) {
    fault({ ...batch, events: [first, row] }, 'invalid_event_id')
  }
  fault({ ...batch, events: [first, { event_id:first.event_id.toUpperCase() }] }, 'duplicate_event_id')
  const events = Array.from({length:50}, () => ({...first, event_id:randomUUID(), op_id:randomUUID()}))
  assert.equal(validateBatch({...batch, events}, opts).events.length, 50)
})

test('normalize case and seconds even if several fields are shared', () => {
  const batch = fixture(), opts = binding(batch)
  const row = batch.events[1]
  batch.batch_id = batch.batch_id.toUpperCase()
  row.event_id = row.event_id.toUpperCase()
  row.op_id = row.op_id.toUpperCase()
  row.context.install_key = opts.installKey.toUpperCase()
  row.occurred_at = '2026-12-26T10:00:01Z'
  row.props.opened_at = '2026-12-26T10:00:00Z'
  const original = structuredClone(batch)
  const { events, rejected } = validateBatch(batch, {...opts, installKey:opts.installKey.toUpperCase()})
  assert.deepEqual(rejected, [])
  assert.deepEqual(original, batch)
  assert.equal(events[1].event_id, row.event_id.toLowerCase())
  assert.equal(events[1].op_id, row.op_id.toLowerCase())
  assert.equal(events[1].context.install_key, opts.installKey)
  assert.equal(events[1].occurred_at, '2026-12-26T10:00:01.000Z')
  assert.equal(events[1].props.opened_at, '2026-12-26T10:00:00.000Z')
})

test('server time determines expiry and future skew independently of sent_at', () => {
  const batch = fixture(), opts = binding(batch), limit = 312 * 3600_000
  batch.sent_at = '2025-01-01T00:00:00Z'
  batch.events = [-limit, -limit+1, 120000, 120001].map(delta => ({
    ...batch.events[0], event_id:randomUUID(), op_id:randomUUID(), occurred_at:new Date(opts.nowMs + delta).toISOString()
  }))
  const { events, rejected } = validateBatch(batch, opts)
  assert.deepEqual(events, batch.events.slice(1, 3))
  assert.deepEqual(rejected.map(r => r.code), ['expired', 'clock'])
})

test('row validation confines malformed data to the addressed event', () => {
  const batch = fixture(), opts = binding(batch)
  const [start, frame, open, stall, photo, upload] = batch.events
  function reject(row, patch, code) {
    const events = [ { ...row, ...patch }, upload.event_id === row.event_id ? photo : upload ]
    assert.deepEqual(validateBatch({ ...batch, events }, opts), {
      events: [events[1]], rejected: [{ event_id: row.event_id, status: 'rejected', code }]
    })
  }
  for (const patch of [{rev:1}, {op_id:'bad'}, {type_id:'1003'}, {type_id:1201}, {message:'unfiltered'},
    {occurred_at:'2026-12-26T10:00:00+00:00'}, {occurred_at:'2026-02-30T00:00:00Z'}]) reject(start, patch, 'invalid_event')
  for (const patch of [{model:'bad\ntext'}, {model:'x'.repeat(97)}, {user_id:1}, {team_id:1}, {build:1}, {manufacturer:''}]) {
    reject(start, {context:{...start.context, ...patch}}, 'invalid_context')
  }
  for (const patch of [{platform:'android'}, {install_key:randomUUID()}]) {
    reject(start, {context:{...start.context, ...patch}}, 'identity_mismatch')
  }
  for (const duration_ms of [null, -1, 1.1, '10', 259200001]) reject(frame, {duration_ms}, 'invalid_duration')
  const noTime = {...start}
  delete noTime.duration_ms
  reject(noTime, {}, 'invalid_duration')
  for (const row of [stall, photo, upload]) {
    const ok = {...row, result:'ok'}
    delete ok.error_code
    reject(ok, {}, 'invalid_result')
    reject(row, { error_code:'free text' }, 'invalid_result')
  }
  reject(start, {result:'fail', error_code:'unknown'}, 'invalid_result')
  reject(frame, {error_code:'unknown'}, 'invalid_result')
  reject(open, {result:'fail'}, 'invalid_result')
  reject(photo, {error_code:'network'}, 'invalid_result')
  reject(upload, {error_code:'capture'}, 'invalid_result')
  for (const props of [null, [], {entry:'resume'}, {path:'android_gl'}, {opened_at:batch.sent_at},
    {stage:'no_input'}, {scope:'no'}, {raw_code:1}, {message:'no'}]) reject(frame, {props}, 'invalid_props')
  for (const props of [{entry:'direct'}, {stage:'init'}, {raw_code:2147483648}, {raw_code:-2147483649}, {raw_code:'404'}]) {
    reject(upload, {props}, 'invalid_props')
  }
})

test('distinct first-frame outcomes allow unknown stage, without requiring an OS error', () => {
  const batch = fixture()
  const open = batch.events[2]
  for (const error_code of ['first_timeout', 'camera_open_failed', 'unknown']) {
    const events = [{ ...open, result:'fail', error_code, props:{ stage:'unknown' } }]
    assert.deepEqual(validateBatch({...batch, events}, binding(batch)), { events, rejected:[] })
  }
})
