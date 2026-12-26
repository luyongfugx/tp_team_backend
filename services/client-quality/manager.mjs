import { randomBytes } from 'node:crypto'
import { Buckets, problem } from './access.mjs'

const minute=60_000, ageLimit=30*minute
const shanghaiDay = t => Math.floor((t+8*3600_000)/86400_000)
const nonce = () => randomBytes(24).toString('base64url')
const invalid = () => problem(400,'invalid_query')
const expired = () => problem(410,'cursor_expired')
const noStore={'Cache-Control':'private, no-store'}
const privateBody = data => ({status:200,headers:noStore,data})

function options(env) {
  const seconds = Number(env.QUALITY_MANAGER_REFRESH_S || 300)
  if (!Number.isInteger(seconds) || seconds<300 || seconds>1800) throw Error('Invalid manager refresh interval')
  const releases={}
  for (const platform of ['ios','android']) {
    const pair=releases[platform]={}
    for (const label of ['current','previous']) {
      const key='QUALITY_'+platform.toUpperCase()+'_'+label.toUpperCase()
      if (!env[key]) continue
      const parts=/^([a-zA-Z0-9._+-]{1,40}):([a-zA-Z0-9._+-]{1,40})$/.exec(env[key])
      if (!parts) throw Error('Invalid version:build in '+key)
      pair[label]={version:parts[1],build:parts[2]}
    }
    if (pair.current && pair.previous && pair.current.version===pair.previous.version &&
      pair.current.build===pair.previous.build) throw Error('Duplicate manager release')
  }
  return {releases,refresh:seconds*1000}
}

function parse(route,params) {
  const fields=['day']
  if (route!=='overview') fields.push('platform')
  if (route==='breakdown') fields.push('view')
  if (route==='failures') fields.push('type_id','cursor')
  const used=new Set()
  for (const [key] of params) {
    if (used.has(key) || !fields.includes(key)) throw invalid()
    used.add(key)
  }
  const q={day:params.get('day')??'today',view:route}
  if (!['today','yesterday'].includes(q.day)) throw invalid()
  if (route!=='overview') {
    q.platform=params.get('platform')
    if (!['ios','android'].includes(q.platform)) throw invalid()
  }
  if (route==='breakdown') {
    q.view=params.get('view')
    if (!['models','reasons'].includes(q.view)) throw invalid()
  }
  if (route==='failures') {
    const type=params.get('type_id')
    if (!['1103','1105','1202','1503'].includes(type)) throw invalid()
    q.type_id=Number(type)
    if (params.has('cursor') && !/^[\w-]{32}$/.test(params.get('cursor'))) throw invalid()
  }
  return q
}

// Only a single global Timeprint scope can be granted. There are 14 fixed aggregate
// combinations. Neither account identifiers nor arbitrary date strings are cache keys.
export function createManager({auth,read,busy,clock=Date.now,env=process.env,record=()=>{}}) {
  const {refresh,releases}=options(env)
  const bundle=env.QUALITY_MANAGER_BUNDLE_ID
  if (bundle!==undefined && bundle!=='net.timeprint.console') throw Error('Invalid QUALITY_MANAGER_BUNDLE_ID')
  const cache=new Map(), cursors=new Map(), pages=new Map()
  const limits=new Buckets()
  let activeDay, running=false, readAfter=0, nextDetail=0
  function rotate(now) {
    const today=shanghaiDay(now)
    if (activeDay!==today) {
      cache.clear()
      cursors.clear()
      activeDay=today
    }
    for(const [id,v] of cursors) if (v.until<=now) cursors.delete(id)
  }
  function blocked(now) {
    return running || busy() || now<readAfter
  }
  function retry(now) {
    return Math.max(15,Math.ceil((readAfter-now)/1000))
  }
  async function query(q,now) {
    running=true
    try {
      const data=await read(q,now)
      if (shanghaiDay(clock())!==shanghaiDay(now)) throw problem(503,'busy',15)
      return data
    } finally {
      running=false
      const ms=clock()-now
      record('read_ms',ms)
      // A slow read causes a quiet period, including for unrelated filters.
      if (ms>=3000) readAfter=clock()+Math.min(300_000,ms*10)
    }
  }
  async function failures(q,cursor,subject,now) {
    const scope=JSON.stringify([subject,q])
    if (cursor!==null) {
      const saved=cursors.get(cursor)
      if (!saved || saved.scope!==scope) throw expired()
      q.page=saved.page
    }
    const key=JSON.stringify([activeDay,scope,cursor])
    if (pages.has(key)) return pages.get(key)
    if (blocked(now)) throw problem(503,'busy',retry(now))
    limits.take('user:'+subject,3/60,3,1,now)
    limits.take('pages',6/60,6,1,now)
    const task=query(q,now).then(data=>{
      const page=data.next_cursor
      if (page) {
        if (cursors.size>=128) cursors.delete(cursors.keys().next().value)
        const id=nonce()
        cursors.set(id,{scope,page,until:now+5*minute})
        return privateBody({...data,next_cursor:id})
      }
      return privateBody(data)
    })
    pages.set(key,task)
    try { return await task } finally { pages.delete(key) }
  }
  function ttl(q) {
    return q.day==='yesterday' ? ageLimit : q.view==='overview' ? refresh : 15*minute
  }
  async function build(s,q,now) {
    try {
      const data=await query(q,now)
      if (JSON.stringify(data).length>64*1024) throw Error('Unexpected report size')
      s.value={data,at:now,expires:now+ttl(q),tag:'"'+nonce()+'"'}
      s.failures=0
      s.next=s.value.expires
      record('built')
    } catch {
      // Only delay this key after an actual failed calculation. A busy worker
      // is handled before calling build, without enqueuing a second scan.
      s.next=clock()+Math.min(ageLimit,refresh*2**Math.min(3,s.failures++))
      record('errors')
    } finally { s.flight=null }
  }
  async function aggregate(q,tag,now) {
    const key=JSON.stringify(q)
    if (!cache.has(key)) cache.set(key,{next:0,failures:0})
    const s=cache.get(key)
    if (s.flight) {
      record('joined')
      await s.flight
    } else if (now>=s.next) {
      const secondary=q.view!=='overview' || q.day!=='today'
      if (blocked(now)) s.next=now+retry(now)*1000
      else if (secondary && nextDetail>now) s.next=nextDetail
      else {
        if (secondary) nextDetail=now+minute
        if (q.view==='versions') q.releases=releases[q.platform]
        s.flight=build(s,q,now)
        await s.flight
      }
    } else record('hits')
    const current=clock()
    const seconds=Math.max(1,Math.ceil((s.next-current)/1000))
    const v=s.value
    if (!v || current<v.at || current-v.at>=ageLimit || shanghaiDay(current)!==shanghaiDay(v.at))
      throw problem(503,'busy',seconds)
    const stale=current>=v.expires
    const headers={'Cache-Control':'private, no-cache',Vary:bundle?'Authorization, X-TP-Bundle-ID':'Authorization',
      ETag:stale?'W/"stale-'+v.tag.slice(1):v.tag,'X-Check-After':String(seconds)}
    if (stale) {
      record('stale')
      return {status:200,headers,data:{...v.data,freshness:'stale'}}
    }
    if (tag===v.tag) return {status:304,headers}
    return {status:200,headers,data:v.data}
  }
  return async function handle(req,route,params) {
    if (bundle && (req.headers['x-tp-bundle-id']!==bundle ||
        (req.headersDistinct && req.headersDistinct['x-tp-bundle-id']?.length!==1)))
      throw problem(403,'forbidden')
    const now=clock()
    if (!auth.enabled) throw problem(403,'forbidden')
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length']??0)!==0) throw invalid()
    const token=req.headers.authorization
    if (route==='session' && req.method==='POST') {
      if (params.size) throw invalid()
      return privateBody(await auth.exchange(token,now))
    }
    if (req.method!=='GET' || !['overview','breakdown','versions','failures'].includes(route)) throw invalid()
    const {subject,permissions}=auth.verify(token,now)
    if (!permissions.includes('overview') || (route==='failures' && !permissions.includes('failures')))
      throw problem(403,'forbidden')
    limits.take('manager',40,128,1,now)
    limits.take('subject:'+subject,10,100,1,now)
    const q=parse(route,params)
    rotate(now)
    const result=route==='failures'
      ? await failures(q,params.get('cursor'),subject,now)
      : await aggregate(q,req.headers['if-none-match'],now)
    auth.verify(token,clock()) // A grant may expire while waiting on the worker.
    return result
  }
}
