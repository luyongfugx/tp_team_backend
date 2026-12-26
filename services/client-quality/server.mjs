import { statfs } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createServer } from 'node:http'
import { isIP } from 'node:net'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { config, problem, issue, checkWrite, checkRead, Buckets } from './access.mjs'
import { validateBatch, validateTicket } from './protocol.mjs'
import { filters, csv } from './reports-http.mjs'
import { createManagerAuth } from './manager-auth.mjs'
import { createManager } from './manager.mjs'
import { monitorPressure } from './pressure.mjs'

const c=config(), unzip=promisify(gunzip)
const buckets=new Buckets(), global=new Buckets()
let stopping=false, inflight=0, unhealthyUntil=0, slowWriteUntil=0
const pressure=await monitorPressure(c.env!=='dev')
// Bounded 60-second aggregates only. Never log bodies, headers, URLs, IPs or identifiers.
const bands=[5,10,25,50,100,200,500,1000,5000,15000]
function counters() {
  return {accepted:0,duplicate:0,rejected:0,retry:0,conflicts:0,throttled:0,failed:0,
    manager:{built:0,hits:0,joined:0,stale:0,errors:0,read_ms:0},
    peak_inflight:0,http_ms_buckets:Array(bands.length+1).fill(0)}
}
let counts=counters()
function logWindow() {
  const paused=pressure()
  if (!counts.peak_inflight && !counts.failed && !counts.throttled && diskOK &&
      !paused.reads && !Object.values(counts.manager).some(Boolean)) return
  console.log(JSON.stringify({event:'quality_window',disk_ok:diskOK,paused,...counts}))
  counts=counters()
}

async function openChannel(readOnly, capacity) {
  const worker=new Worker(new URL('./worker.mjs',import.meta.url), {
    workerData:{ file:c.file, readOnly, env:c.env, dbMiB:c.dbMiB }, env:{}
  })
  const waiting=new Map()
  let sequence=0, closing=false
  worker.on('error',()=>console.error('quality_worker_failed'))
  worker.on('exit',code=>{
    if (!closing || code!==0) {
      for (const job of waiting.values()) job.reject(problem(503,'unavailable',15))
      console.error('quality_worker_stopped')
      process.exit(1)
    }
  })
  const [message]=await once(worker,'message')
  if (!message.ready) throw Error('Worker unavailable')
  worker.on('message',({ id, failed, result, code })=>{
    const job=waiting.get(id)
    waiting.delete(id)
    clearTimeout(job.timer)
    if (!failed) return job.resolve(result)
    if (readOnly && code==='cursor_expired') return job.reject(problem(410,code))
    if (readOnly && code==='invalid_query') return job.reject(problem(400,code))
    if (!readOnly) unhealthyUntil=Date.now()+10000
    console.error(readOnly?'quality_report_failed':'quality_commit_failed')
    job.reject(problem(503,'unavailable',15))
  })
  return {
    pending() { return waiting.size },
    busy() { return waiting.size>=capacity || closing },
    request(value) {
      if (waiting.size>=capacity || closing) throw problem(503,'busy',5)
      return new Promise((resolve,reject)=>{
        const id=++sequence
        // Keep the slot occupied until SQLite actually completes. A timed-out
        // caller cannot start a second simultaneous scan of the same volume.
        const timer=readOnly ? setTimeout(()=>reject(problem(503,value.manager?'unavailable':'report_timeout',30)),
          value.manager?15000:30000) : null
        waiting.set(id,{resolve,reject,timer})
        worker.postMessage({id,value})
      })
    },
    close() { closing=true; worker.postMessage({stop:true}) }
  }
}

async function readJSON(req, limit) {
  const encoding=(req.headers['content-encoding']||'identity').toLowerCase()
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']||'') ||
      !['identity','gzip'].includes(encoding)) throw problem(415,'unsupported_media')
  if (Number(req.headers['content-length'])>limit) throw problem(413,'too_large')
  let size=0
  const chunks=[]
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size+=chunk.length
    if (size>limit) throw problem(413,'too_large')
    chunks.push(chunk)
  }
  try {
    const bytes=Buffer.concat(chunks)
    const decoded=encoding==='gzip' ? await unzip(bytes,{maxOutputLength:limit}) : bytes
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(decoded))
  } catch (e) {
    if (e.code==='ERR_BUFFER_TOO_LARGE') throw problem(413,'too_large')
    throw problem(400,'invalid_json')
  }
}

let diskOK=false
async function checkDisk() {
  try {
    const stats=await statfs(dirname(c.file))
    diskOK=stats.bavail*stats.bsize >= c.reserveMiB*1048576
  } catch { diskOK=false }
}
await checkDisk()
setInterval(checkDisk,15000).unref()
setInterval(logWindow,60000).unref()
const writer=await openChannel(false,c.maxPending)
const reader=await openChannel(true,1)
const managerPrefix=c.prefix+'/v1/manager/'
const pauseReports=()=>pressure().reads || Date.now()<slowWriteUntil ||
  writer.pending()>=Math.min(4,Math.ceil(c.maxPending/2))
const manager=createManager({
  auth:createManagerAuth({...process.env,QUALITY_TICKET_SECRET:c.sign,QUALITY_READ_TOKEN:c.admin}),
  read:(query,now)=>reader.request({manager:query,now}),
  busy:()=>!diskOK || pauseReports() || reader.busy(),
  record:(name,amount=1)=>{ counts.manager[name]+=amount }
})
function send(res,status,value) {
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
  res.end(JSON.stringify(value))
}

async function handle(req,res) {
  if (!req.url.startsWith('/') || req.url.startsWith('//')) throw problem(400,'invalid_path')
  const {pathname,searchParams}=new URL(req.url,'http://localhost')
  if (pathname.startsWith(managerPrefix)) {
    res.setHeader('Cache-Control','private, no-store')
    if (stopping || Date.now()<unhealthyUntil || (req.method==='POST' && pauseReports()))
      throw problem(503,'unavailable',30)
    const out=await manager(req,pathname.slice(managerPrefix.length),searchParams)
    for (const [key,value] of Object.entries(out.headers)) res.setHeader(key,value)
    if (out.status===304) { res.writeHead(304); return res.end() }
    return send(res,out.status,out.data)
  }
  if (stopping || Date.now()<unhealthyUntil) throw problem(503,'unavailable',10)
  if (req.method==='GET' && (pathname==='/healthz'||pathname===c.prefix+'/healthz'))
    return send(res,200,{ok:true,enabled:c.enabled && diskOK && !pressure().writes})
  const key=req.method+' '+pathname
  const auth=req.headers.authorization
  // Personal read credentials never authorize raw export or anonymous ticket issuance.
  if (/^Bearer +qro1_/i.test(auth || '')) throw problem(401,'unauthorized')
  if (key==='GET '+c.prefix+'/v1/quality/report') {
    checkRead(c,auth)
    if (pauseReports()) throw problem(503,'busy',30)
    res.setHeader('Cache-Control','private, no-store')
    global.take('reports',5,10)
    const report=await reader.request(filters(searchParams,Date.now()))
    if (searchParams.get('format')==='csv') {
      res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8',
        'Content-Disposition':'attachment; filename="quality-'+report.view+'.csv"',
        'X-Total-Count':String(report.total??1)})
      return res.end(csv(report))
    }
    return send(res,200,report)
  }
  const ticket=key==='POST '+c.prefix+'/v2/tickets'
  if (!ticket && key!=='POST '+c.prefix+'/v2/batches') throw problem(404,'not_found')
  if (!diskOK) throw problem(503,'storage_reserve',900)
  if (!c.enabled) throw problem(503,'paused',900)
  if (pressure().writes) throw problem(503,'busy',60)
  if (inflight>=c.maxPending) throw problem(503,'busy',5)
  global.take(ticket?'ticket':'batch',c.rate,c.burst)
  if (c.trustProxy) {
    const ip=req.headers['x-forwarded-for']?.split(',').at(-1).trim()
    if (!isIP(ip)) throw problem(400,'proxy_required')
    buckets.take((ticket?'t:':'b:')+ip,30,60)
  }
  inflight++
  counts.peak_inflight=Math.max(counts.peak_inflight,inflight)
  const started=performance.now()
  try {
    if (ticket) {
      const body=validateTicket(await readJSON(req,2048),c)
      buckets.take('key:'+body.install_key,0.5,4)
      return send(res,200,issue(c,body.install_key,body.platform,Date.now()))
    }
    const binding=checkWrite(c,auth,Date.now())
    buckets.take(binding.installKey,c.installRate,Math.max(4,c.installRate))
    const body=await readJSON(req,128*1024)
    const now=Date.now()
    const {events,rejected}=validateBatch(body,{...binding,nowMs:now})
    if (events.length) global.take('events',c.eventRate,2*c.eventRate,events.length)
    const ready=[]
    for (const e of events) {
      if (Date.parse(e.occurred_at)<now-300000) {
        try { global.take('history',c.history,c.history) }
        catch (error) {
          if (error.status!==429) throw error
          rejected.push({event_id:e.event_id,status:'retry',code:'history_limit',retry_after_s:5})
          continue
        }
      }
      ready.push(e)
    }
    const commitStart=performance.now()
    const saved=ready.length ? await writer.request(ready) : []
    // Count only worker queue and commit time, not a phone's slow uplink.
    if (ready.length && performance.now()-commitStart>=500) slowWriteUntil=Date.now()+30000
    const byId=new Map()
    for (const row of [...saved,...rejected]) {
      byId.set(row.event_id,row)
      counts[row.status]++
      if (row.code==='conflict') counts.conflicts++
    }
    const latency=performance.now()-started
    const band=bands.findIndex(n=>latency<=n)
    counts.http_ms_buckets[band<0?bands.length:band]++
    return send(res,200,{batch_id:body.batch_id.toLowerCase(),
      results:body.events.map(e=>byId.get(e.event_id.toLowerCase()))})
  } finally { inflight-- }
}

const server=createServer({requestTimeout:15000,headersTimeout:10000,connectionsCheckingInterval:2000,
  keepAliveTimeout:5000,maxHeaderSize:8192},(req,res)=>{
  res.setHeader('Cache-Control','no-store')
  res.setHeader('X-Content-Type-Options','nosniff')
  handle(req,res).catch(error=>{
    if (res.destroyed || res.headersSent) return
    if (!req.complete) { res.setHeader('Connection','close'); req.resume() }
    if (error.status===429) counts.throttled++
    if (!error.status || error.status>=500) counts.failed++
    if (error.retryAfter) res.setHeader('Retry-After',String(error.retryAfter))
    if (!error.status) console.error('quality_request_failed')
    if (req.url.startsWith(managerPrefix)) {
      if (!error.status) res.setHeader('Retry-After','30')
      return send(res,error.status||503,{code:error.status?error.code:'unavailable',request_id:randomUUID()})
    }
    send(res,error.status||500,{code:error.status?error.code:'internal_error'})
  })
})
server.maxConnections=512
server.listen(c.port,c.host,()=>{
  console.log(JSON.stringify({event:'listening',port:server.address().port}))
})
function stop() {
  if (stopping) return
  stopping=true
  server.close(()=>{ logWindow(); writer.close(); reader.close() })
  setTimeout(()=>process.exit(1),20000).unref()
}
process.on('SIGTERM',stop)
process.on('SIGINT',stop)
