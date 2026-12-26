import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { validateBatch } from '../protocol.mjs'
import { openStore } from '../store.mjs'
import { filters, csv } from '../reports-http.mjs'
import { compare } from '../scripts/review.mjs'

const now=Date.UTC(2026,11,26,11), day=86400000
const iso=t=>new Date(t).toISOString()
const ios={install_key:randomUUID(),platform:'ios',model:'iPhone12,1',manufacturer:'Apple',version:'4.4.0',build:'4401',os_version:'18.1'}
const android={...ios,install_key:randomUUID(),platform:'android',model:'CPH2529',manufacturer:'OPPO',os_version:'15'}
function launch(context, data) {
  return { context,type_id:1004,result:'ok',rev:2,op_id:randomUUID(),event_id:randomUUID(),
    occurred_at:iso(now-1), ...data }
}
function metric(buckets) {
  return launch(ios,{props:{period_start:iso(now-day),buckets}})
}
function check(events) {
  const c=events[0].context
  return validateBatch({schema_version:2,env:'dev',project:'timeprint',source:'mobile',sent_at:iso(now),
    batch_id:randomUUID(),events},{env:'dev',platform:c.platform,installKey:c.install_key,nowMs:now})
}
function dbFor(t,file=':memory:') {
  const db=openStore(file)
  t.after(()=>db.close())
  return db
}
const query=(db,opts={},at=now)=>db.report({from:now-day,to:now,scope:'all',...opts},at)
const incident=(diag)=>launch(ios,{type_id:1105,result:'fail',error_code:'preview_stall',
  props:{scope:'ready',entry:'direct',path:'ios_gl',stage:'no_present',opened_at:iso(now-day-500),diag}})
const detail={input_seen:true,last_present_ms:6000,steps:['open','first_frame','stall'],low_power:false,network:'wifi'}

test('failure context is a closed, bounded allowlist and invalid neighbours do not poison a batch',()=>{
  const good=incident(detail)
  const bad=[{},null,[],{message:'url'},{steps:[]},{steps:['read_file']},{steps:['/tmp/image.jpg']},
    {steps:Array(13).fill('input')},{last_input_ms:-1},{http_status:200},{network:'OfficeSSID'},
    {input_seen:0},{storage:123},{os_version:'1'},{low_power:'false'},{elapsed_ms:259200001},
    {steps:[{}]},JSON.parse('{"__proto__":{"x":1}}')].map(incident)
  bad.push(launch(ios,{type_id:1103,props:{diag:detail}}),
    launch(ios,{type_id:1202,result:'fail',error_code:'album_write',props:{diag:{http_status:404}}}),
    launch(ios,{type_id:1503,result:'fail',error_code:'network',props:{diag:{retries:-1}}}))
  const result=check([good,...bad])
  assert.deepEqual(result.events,[good])
  assert.equal(result.rejected.length,bad.length)
  assert.ok(result.rejected.every(r=>r.code==='invalid_props'))
})

test('failure pages filter by occurrence, with canonical duplicate detection, CSV and no IDs',t=>{
  const db=dbFor(t), a=incident(detail), b=incident({...detail,thermal:'nominal'})
  assert.deepEqual(db.ingest(check([a,b]).events,now).map(r=>r.status),['accepted','accepted'])
  const reordered={...a,props:{...a.props,diag:Object.fromEntries(Object.entries(detail).reverse())}}
  assert.equal(db.ingest([reordered],now)[0].status,'duplicate')
  const changed={...a,props:{...a.props,diag:{...detail,steps:['open','stall']}}}
  assert.equal(db.ingest([changed],now)[0].code,'conflict')
  const options={view:'failures',platform:'ios',type_id:1105,model:ios.model,limit:1}
  const page=query(db,options)
  assert.equal(page.total,2)
  assert.equal(page.rows[0].diag.thermal,'nominal')
  assert.equal(query(db,{...options,offset:1}).rows[0].diag.low_power,false)
  assert.equal(query(db,{...options,offset:2}).rows.length,0)
  assert.equal(query(db,{...options,type_id:1503}).total,0)
  assert.equal(query(db,{...options,scope:'prompt'}).total,0)
  assert.match(csv(page),/""last_present_ms"":6000/)
  for (const key of [ios.install_key,a.op_id,a.event_id,b.event_id,'install_key','op_id','event_id'])
    assert.ok(!JSON.stringify(page).includes(key))
  assert.equal(query(db,options,now+14*day).total,0)
  assert.equal(db.prune(now+14*day),2)
  for(const params of ['view=failures&limit=101','view=failures&type_id=1004','view=summary&type_id=1105'])
    assert.throws(()=>filters(new URLSearchParams(params),now),{status:400})
})

test('OS launch event separates cold TTID and daily MetricKit reporting and rejects fake point estimates',()=>{
  const ttid=launch(android,{duration_ms:301})
  const good=metric([[200,300,4],[300,400,1]])
  assert.deepEqual(check([good]).events,[good])
  assert.deepEqual(check([ttid]).events,[ttid])
  for(const e of [launch(android,{}),launch(android,{duration_ms:301,props:{scope:'ready'}}),
    launch(ios,{duration_ms:300}),{...good,duration_ms:340},{...good,result:'fail'},
    {...good,props:{...good.props,period_start:iso(now)}}, {...good,props:{...good.props,period_start:iso(now-3*day)}},
    {...good,props:{...good.props,raw:'untrusted'}},
    ...[[],[[0,1,1,1]],[[3,1,4]],[[2,4,1],[3,8,1]],[[2,3,0]],[[-1,2,5]],[[1,2.5,5]],[[0,3,1e6],[3,4,1]],
      Array.from({length:257},(_,i)=>[i,i+1,1])].map(metric)]) {
    assert.equal(check([e]).rejected.length,1)
  }
})

test('compute weighted first draw ranges even when devices use different bucket edges',t=>{
  const db=dbFor(t)
  const a=metric([[10,30,7],[80,100,1]])
  const b=metric([[25,50,2]])
  b.context={...ios,install_key:randomUUID()}
  const rows=[a,b,launch(android,{duration_ms:456}),launch(android,{duration_ms:100}),
    launch(ios,{type_id:1003,duration_ms:12000}),launch(ios,{type_id:1102,duration_ms:800})]
  db.ingest(rows,now)
  assert.equal(db.ingest([{...a,event_id:randomUUID()}],now)[0].status,'duplicate')
  const result=query(db)
  assert.deepEqual(result.ios_first_draw,{samples:10,avg_ms_range:[20,41],p50_ms_range:[10,30],p90_ms_range:[25,50]})
  assert.deepEqual(result.android_cold_ttid,{samples:2,avg_ms:278,p50_ms:100,p90_ms:456})
  assert.equal(result.camera_frame.p50_ms,800)
  assert.equal(result.app_ready.p90_ms,12000)
  assert.equal(query(db,{platform:'android'}).ios_first_draw.samples,0)
  assert.equal(query(db,{platform:'ios'}).android_cold_ttid.samples,0)
  assert.equal(query(db,{to:now-1}).ios_first_draw.p50_ms_range,null)
  const delta=compare({summary:result},{summary:result})
  assert.deepEqual(delta.ios_first_draw_p90_ms_range,[-25,25])
  assert.equal(delta.android_cold_ttid_p90_ms,0)
})

test('a v1 file is upgraded only by its own writer, preserving accepted events, then reopened read-only',t=>{
  const dir=mkdtempSync(join(tmpdir(),'quality-v1-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const file=join(dir,'old.db')
  const db=openStore(file)
  const legacy=launch(ios,{type_id:1003,duration_ms:700})
  db.ingest([legacy],now)
  db.close()
  const old=new DatabaseSync(file)
  old.exec('DROP INDEX failures_time; ALTER TABLE events DROP COLUMN details; PRAGMA user_version=1')
  old.close()
  assert.throws(()=>openStore(file,{readOnly:true}),/schema/)
  assert.throws(()=>openStore(file,{env:'prod'}),/environment/)
  const writer=dbFor(t,file)
  assert.equal(writer.ingest([legacy],now)[0].status,'duplicate')
  assert.equal(writer.ingest([metric([[0,100,3]])],now)[0].status,'accepted')
  const reader=openStore(file,{readOnly:true})
  try{
    assert.equal(query(reader).app_ready.samples,1)
    assert.equal(query(reader).ios_first_draw.samples,3)
  } finally {reader.close()}
})
