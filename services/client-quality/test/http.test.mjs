import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomBytes, randomUUID} from 'node:crypto'
import {mkdtemp, readFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {gzipSync} from 'node:zlib'
import {DatabaseSync} from 'node:sqlite'
import {config, issue, checkWrite, Buckets} from '../access.mjs'
import {csv} from '../reports-http.mjs'

const random = () => randomBytes(32).toString('hex')
const iso = ms => new Date(ms).toISOString()
const fixture = JSON.parse(await readFile(new URL('../examples/ios.json',import.meta.url),'utf8'))
function batch() {
  const body=structuredClone(fixture)
  const dt=Date.now()-Date.parse(body.sent_at)
  body.sent_at=iso(Date.now())
  for (const e of body.events) {
    e.occurred_at=iso(Date.parse(e.occurred_at)+dt)
    if (e.props?.opened_at) e.props.opened_at=iso(Date.parse(e.props.opened_at)+dt)
  }
  return body
}
async function harness(t, options={}) {
  const dir=await mkdtemp(join(tmpdir(),'quality-http-'))
  const file=join(dir,'data.sqlite')
  const read=random(), write=random()
  const env={QUALITY_DB_PATH:file,QUALITY_ENV:'staging',QUALITY_DISK_RESERVE_MIB:'0',QUALITY_PREFIX:'/client-quality',
    QUALITY_TICKET_SECRET:write,QUALITY_READ_TOKEN:read,PORT:'0',HOST:'127.0.0.1',...options}
  let child, ended, base
  async function stop(signal='SIGTERM') {
    if (!child) return
    child.kill(signal)
    const status=await ended
    child=null
    if (signal==='SIGTERM') assert.equal(status,0)
  }
  t.after(async()=>{ try { await stop() } finally { await rm(dir,{recursive:true,force:true}) } })
  async function start() {
    child=spawn(process.execPath,['server.mjs'],{cwd:new URL('../',import.meta.url),env,stdio:['ignore','pipe','ignore']})
    ended=new Promise(resolve=>child.once('exit',resolve))
    const lines=createInterface({input:child.stdout})
    const first=await Promise.race([new Promise(resolve=>lines.once('line',resolve)),ended])
    const {port}=JSON.parse(first)
    assert.ok(port)
    base='http://127.0.0.1:'+port
  }
  await start()
  const call=(path,{token,body,headers={},prefix=true}={})=>fetch(base+(prefix?env.QUALITY_PREFIX:'')+path,{
    method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',
      ...(token?{authorization:'Bearer '+token}:{}),...headers},
    body:body===undefined||Buffer.isBuffer(body)?body:JSON.stringify(body),signal:AbortSignal.timeout(5000)
  })
  async function ticket() {
    const response=await call('/v2/tickets',{body:{project:'timeprint',env:env.QUALITY_ENV,
      platform:'ios',install_key:fixture.events[0].context.install_key}})
    assert.equal(response.status,200)
    return (await response.json()).token
  }
  return {file,read,write,call,ticket,stop,start,endpointURL:base+env.QUALITY_PREFIX}
}
const endpoint='/v2/batches', report='/v1/quality/report'
test('the write lease is scoped and expires, limits recover, weak configuration fails closed',()=>{
  const c={env:'staging',sign:random()}, now=Date.now()
  const {token}=issue(c,randomUUID(),'ios',now)
  assert.equal(checkWrite(c,'Bearer '+token,now).platform,'ios')
  for (const args of [[{...c,env:'dev'},token,now],[c,token,now+3600000],[c,token.replace('ios','android'),now]])
    assert.throws(()=>checkWrite(args[0],'Bearer '+args[1],args[2]),{status:401})
  const limits=new Buckets()
  limits.take('test',1,1,1,0)
  assert.throws(()=>limits.take('test',1,1,1,999),{status:429,retryAfter:1})
  limits.take('test',1,1,1,1000)
  assert.throws(()=>config({QUALITY_ENV:'staging'}))
  assert.throws(()=>config({QUALITY_ENV:'dev',QUALITY_READ_TOKEN:c.sign,QUALITY_TICKET_SECRET:c.sign,QUALITY_DB_PATH:'/tmp/no'}))
  assert.match(csv({rows:[{model:'-SUM(1)',raw_code:-1}]}),/"'-SUM\(1\)",-1/)
})

test('HTTP ingest on a subpath, no read/write crossover, SIGKILL and replay, CSV and filters',async t=>{
  const {file,read,call,ticket,stop,start}=await harness(t,{QUALITY_INSTALL_RPS:'50'})
  const token=await ticket()
  const body=batch()
  assert.equal((await call('/healthz',{prefix:false})).status,200)
  assert.equal((await call(endpoint,{prefix:false,token,body})).status,404)
  assert.equal((await call(endpoint,{token:read,body})).status,401)
  assert.equal((await call(report,{token})).status,401)
  assert.equal((await call(report)).status,401)
  const post=async data=>{
    const response=await call(endpoint,{token,body:gzipSync(JSON.stringify(data)),headers:{'content-encoding':'gzip'}})
    assert.equal(response.status,200)
    return response.json()
  }
  const first=await post(body)
  assert.deepEqual(first.results,body.events.map(({event_id})=>({event_id,status:'accepted'})))
  await stop('SIGKILL')
  await start()
  const repeat=await post({...body,batch_id:randomUUID()})
  assert.deepEqual(repeat.results,body.events.map(({event_id})=>({event_id,status:'duplicate'})))
  const changed=structuredClone(body)
  changed.events[0].duration_ms+=1
  changed.events[1].event_id=randomUUID()
  assert.deepEqual((await post(changed)).results.map(r=>r.code??r.status),
    ['conflict','duplicate','duplicate','duplicate','duplicate','duplicate'])
  const get=query=>call(report+query,{token:read})
  const summary=await (await get('?platform=ios')).json()
  assert.equal(summary.camera.opens,1)
  assert.equal(summary.camera.stalls,1)
  assert.equal(summary.team_fail.failures,1)
  assert.equal(summary.photo_fail.failures,1)
  assert.equal((await (await get('?platform=android')).json()).camera.opens,0)
  const csv=await get('?view=models&format=csv')
  assert.equal(csv.headers.get('x-total-count'),'1')
  assert.match(await csv.text(),/"iPhone18,3"/)
  const page=await (await get('?view=reasons&limit=1&offset=1')).json()
  assert.equal(page.total,3)
  assert.equal(page.rows.length,1)
  for (const query of ['?from=5&to=5','?view=raw','?limit=501','?platform=ios&platform=android','?source=mobile'])
    assert.equal((await get(query)).status,400)
  await stop()
  const db=new DatabaseSync(file)
  try {
    const row=db.prepare('select count(*) as n,hex(install) as alias from events').get()
    assert.equal(row.n,6)
    assert.notEqual(row.alias.toLowerCase(),body.events[0].context.install_key.replaceAll('-',''))
  } finally { db.close() }
})

test('13-day boundary and old-event budgets never prevent a fresh event in the same request',async t=>{
  const {call,ticket}=await harness(t,{QUALITY_HISTORY_EPS:'1'})
  const token=await ticket(),body=batch()
  const base=body.events[0]
  body.events=[312,311,310,0].map(age=>({...base,event_id:randomUUID(),op_id:randomUUID(),
    occurred_at:iso(Date.now()-age*3600000)}))
  body.events.push({...base,context:{...base.context,gps:'forbidden'}})
  const receipt=await (await call(endpoint,{token,body})).json()
  assert.deepEqual(receipt.results.map(r=>r.code??r.status),['expired','accepted','history_limit','accepted','invalid_context'])
  assert.equal(receipt.results[2].status,'retry')
  assert.ok(receipt.results[2].retry_after_s>0)
})

test('body limits before and after gzip, broken payloads and unsupported encodings',async t=>{
  const {call,ticket}=await harness(t,{QUALITY_INSTALL_RPS:'50'})
  const token=await ticket()
  const large=Buffer.alloc(131073,32)
  for (const [body,encoding,status] of [[large,'identity',413],[gzipSync(large),'gzip',413],
      [Buffer.from('broken'),'gzip',400],[Buffer.from('{}'),'br',415],[Buffer.from([255]),'identity',400]]) {
    const response=await call(endpoint,{token,body,headers:{'content-encoding':encoding}})
    assert.equal(response.status,status)
  }
})

test('paused deployment remains healthy and returns explicit backoff without accepting data',async t=>{
  const {call}=await harness(t,{QUALITY_PAUSED:'1'})
  assert.deepEqual(await (await call('/healthz')).json(),{ok:true,enabled:false})
  const res=await call(endpoint,{body:batch()})
  assert.equal(res.status,503)
  assert.equal(res.headers.get('retry-after'),'900')
})

test('overlapping retransmissions commit once and rate limiting returns a retry delay',async t=>{
  const {call,ticket}=await harness(t)
  const token=await ticket(), body=batch()
  const send=()=>call(endpoint,{body,token})
  const responses=await Promise.all(Array.from({length:4},send))
  const statuses=await Promise.all(responses.map(async r=>(await r.json()).results[0].status))
  assert.deepEqual(statuses.sort(),['accepted','duplicate','duplicate','duplicate'])
  const limited=await send()
  assert.equal(limited.status,429)
  assert.ok(Number(limited.headers.get('retry-after'))>0)
})

test('the disk reserve suspends writes without disabling authorized reporting',async t=>{
  const {call,read}=await harness(t,{QUALITY_DISK_RESERVE_MIB:'1073741824'})
  const response=await call(endpoint,{body:batch()})
  assert.equal(response.status,503)
  assert.equal((await response.json()).code,'storage_reserve')
  assert.equal((await call(report,{token:read})).status,200)
})

test('nightly check uses a private staging file, both platform schemas, replay and readback',async t=>{
  const {endpointURL,read}=await harness(t)
  const {check}=await import('../scripts/check-staging.mjs')
  const result=await check(endpointURL,read)
  assert.equal(result.results.length,2)
  assert.ok(result.reportVerified)
})

test('failure drill-down survives a restart and screens out unapproved fields per event', async t=>{
  const {read,call,ticket,stop,start}=await harness(t)
  const token=await ticket()
  const body=batch()
  const post=async data=>{
    const response=await call(endpoint,{token,body:gzipSync(JSON.stringify(data)),headers:{'content-encoding':'gzip'}})
    assert.equal(response.status,200)
    return response.json()
  }
  await post(body)
  await stop()
  await start()
  const get=query=>call(report+query,{token:read})
  assert.equal((await call(report+'?view=failures',{token})).status,401)
  const detail=await get('?view=failures&type_id=1503')
  assert.equal(detail.headers.get('cache-control'),'private, no-store')
  const incidents=await detail.json()
  assert.equal(incidents.total,1)
  assert.deepEqual(incidents.rows[0].diag,body.events[5].props.diag)
  assert.ok(!JSON.stringify(incidents).includes(body.events[5].op_id))
  const detailsCsv=await get('?view=failures&format=csv')
  assert.equal(detailsCsv.headers.get('x-total-count'),'3')
  assert.match(await detailsCsv.text(),/""steps"":/)
  const invalid=structuredClone(body.events[4])
  invalid.event_id=randomUUID()
  invalid.props.diag.steps.push('unapproved_path')
  const mixed=await post({...body,batch_id:randomUUID(),events:[invalid,body.events[5]]})
  assert.deepEqual(mixed.results.map(x=>x.code??x.status),['invalid_props','duplicate'])
})
