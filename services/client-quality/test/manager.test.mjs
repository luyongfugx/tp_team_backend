import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createManager} from '../manager.mjs'
import {problem} from '../access.mjs'
import {assess} from '../pressure.mjs'

const start=Date.parse('2026-12-26T12:02:01+08:00')
function rig(env={},time=start) {
  const t={now:time,overloaded:false,calls:[],reject:false,events:{}}
  const auth={enabled:true,verify:(id,now)=>{
    if (!id || now>=t.expiredAt) throw problem(401,'unauthorized')
    return {subject:id,permissions:id==='basic'?['overview']:['overview','failures']}
  }}
  const route=createManager({env,auth,busy:()=>t.overloaded,clock:()=>t.now,
    record:(k,n=1)=>{t.events[k]=(t.events[k]||0)+n},
    read:async(q,now)=>{
      t.calls.push({q,now})
      await new Promise(resolve=>setImmediate(resolve))
      if (t.reject) throw Error('worker failed')
      if (q.view==='failures') return {rows:[],next_cursor:q.page?null:{id:42}}
      return {generated_at:now,freshness:'fresh'}
    }})
  t.get=(path='overview',id='admin',tag='')=>{
    const [name,query]=path.split('?')
    return route({headers:{authorization:id,'if-none-match':tag},method:'GET'},name,new URLSearchParams(query))
  }
  return t
}
const page='failures?platform=ios&type_id=1202'
test('one shared calculation per 300s including re-entry and manual reloads; no bypass',async()=>{
  const t=rig()
  const home=await Promise.all(Array.from({length:100},(_,i)=>t.get('overview','person'+i)))
  assert.equal(t.calls.length,1)
  assert.equal(t.events.joined,99)
  assert.equal(t.events.built,1)
  assert.equal(new Set(home.map(x=>x.headers.ETag)).size,1)
  const tag=home[0].headers.ETag
  for(let seconds=20;seconds<300;seconds+=20){
    t.now=start+seconds*1000
    const r=await t.get('overview?day=today','admin',tag)
    assert.equal(r.status,304)
    assert.equal(r.headers['X-Check-After'],String(300-seconds))
    assert.equal(r.data,undefined)
  }
  await assert.rejects(t.get('overview','',tag),{status:401})
  for(const args of ['overview?force=1','overview?day=tomorrow','overview?day=today&day=today',
    'versions?platform=ios&version=3','breakdown?view=models','failures?platform=ios&type_id=1004',
    'overview?platform=ios','failures?platform=ios&type_id=1202&offset=20']){
    await assert.rejects(t.get(args),{status:400})
  }
  assert.equal(t.calls.length,1)
  t.now=start+300000
  const next=await t.get('overview','admin',tag)
  assert.notEqual(next.headers.ETag,tag)
  assert.equal(t.calls.length,2)
})
test('cooldown, stale visibility, failure backoff and midnight invalidation',async()=>{
  const t=rig()
  const tag=(await t.get()).headers.ETag
  t.reject=true
  for(const [s,delay] of [[300,300],[600,600],[1200,1200],[2400,1800]]) {
    t.now=start+s*1000
    if(s>=1800) await assert.rejects(t.get(),{status:503,retryAfter:delay})
    else {
      const stale=await t.get('overview','admin',tag)
      assert.equal(stale.status,200)
      assert.equal(stale.data.generated_at,start)
      assert.equal(stale.data.freshness,'stale')
      assert.notEqual(stale.headers.ETag,tag)
      assert.equal(stale.headers['X-Check-After'],String(delay))
    }
  }
  assert.equal(t.events.errors,4)
  t.now+=3000
  await assert.rejects(t.get(),{status:503})
  assert.equal(t.calls.length,5)
  const d=rig({},Date.parse('2026-12-26T23:59:59+08:00'))
  await d.get()
  d.now+=1000
  d.overloaded=true
  await assert.rejects(d.get(),{status:503})
  assert.equal(d.calls.length,1)
})
test('busy read worker never queues more work; a pressure signal prohibits new scans',async()=>{
  const t=rig()
  const first=t.get()
  await assert.rejects(t.get(page),{status:503})
  await first
  t.overloaded=true
  t.now+=300001
  assert.equal((await t.get()).data.freshness,'stale')
  await assert.rejects(t.get('overview?day=yesterday'),{status:503})
  assert.equal(t.calls.length,1)
  const r=rig()
  r.expiredAt=r.now+10
  const wait=r.get()
  r.now+=20
  await assert.rejects(wait,{status:401})
})
test('secondary reports have a shared budget, release selection is server-owned',async()=>{
  const t=rig({QUALITY_ANDROID_CURRENT:'4.4.0:4401'})
  await t.get('versions?platform=android')
  assert.deepEqual(t.calls[0].q.releases,{current:{version:'4.4.0',build:'4401'}})
  await assert.rejects(t.get('breakdown?platform=android&view=reasons'),{status:503,retryAfter:60})
  await t.get()
  t.now+=60000
  await t.get('breakdown?platform=android&view=reasons')
  await t.get('versions?platform=android')
  assert.equal(t.calls.length,3)
  assert.throws(()=>rig({QUALITY_MANAGER_REFRESH_S:'2'}))
  assert.throws(()=>rig({QUALITY_IOS_CURRENT:'invalid'}))
})
test('opaque drill-down handles are scoped, short-lived, rate-limited, no stored body',async()=>{
  const t=rig()
  await assert.rejects(t.get(page,'basic'),{status:403})
  const [a,b]=await Promise.all([t.get(page),t.get(page)])
  assert.equal(t.calls.length,1)
  assert.equal(a.headers['Cache-Control'],'private, no-store')
  const id=a.data.next_cursor
  assert.equal(b.data.next_cursor,id)
  assert.match(id,/^[\w-]{32}$/)
  const next=page+'&cursor='+id
  await assert.rejects(t.get(next,'other'),{status:410})
  await assert.rejects(t.get(next.replace('ios','android')),{status:410})
  assert.equal((await t.get(next)).data.next_cursor,null)
  assert.deepEqual(t.calls.at(-1).q.page,{id:42})
  await t.get(page)
  await assert.rejects(t.get(page),{status:429})
  t.now+=300000
  await assert.rejects(t.get(next),{status:410})
})
test('host pressure pauses reads before ingestion; missing Linux signals do not invent load',()=>{
  const prev={total:100,idle:10}
  const good='MemTotal: 8388608 kB\nMemAvailable: 3200000 kB'
  assert.equal(assess(null,'','','').pauseWrites,false)
  assert.equal(assess(prev,'cpu 90 0 10 100 0',good,'').pauseReads,false)
  const high=assess(prev,'cpu 160 0 10 30 0',good,'')
  assert(high.pauseReads && !high.pauseWrites)
  assert(assess(prev,'cpu 175 0 10 15 0',good,'').pauseWrites)
  assert(assess(null,'',good.replace('3200000','900000'),'').pauseWrites)
  assert(assess(null,'',good,'some avg10=10.55').pauseReads)
})

test('bundle policy precedes authentication, exchange, cache use and database work',async()=>{
  const env={QUALITY_MANAGER_BUNDLE_ID:'net.timeprint.console'}
  assert.throws(()=>rig({QUALITY_MANAGER_BUNDLE_ID:'other'}),/BUNDLE_ID/)
  let calls=0
  const unexpected=()=>{calls++;throw Error('unexpected')}
  const route=createManager({env,auth:{enabled:true,verify:unexpected,exchange:unexpected},read:unexpected,busy:unexpected})
  for(const name of ['session','overview','versions','breakdown','failures']){
    for(const values of [[],['other'],[env.QUALITY_MANAGER_BUNDLE_ID,env.QUALITY_MANAGER_BUNDLE_ID]]) {
      const req={method:name==='session'?'POST':'GET',headers:{'x-tp-bundle-id':values[0]},
        headersDistinct:{'x-tp-bundle-id':values}}
      await assert.rejects(route(req,name,new URLSearchParams()),{status:403})
    }
  }
  assert.equal(calls,0)
})
