import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes,randomUUID } from 'node:crypto'
import { request } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'

const getText=p=>readFile(new URL(p,import.meta.url),'utf8')
const secret=()=>randomBytes(32).toString('hex')

// A private subprocess and synthetic /me response. No external identity service,
// wall clock dependency, production database or test authentication endpoint.
test('HTTP: batches, duplicate ACK, restart, admin session, both operating systems, cache and drill-down',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tp-manager-http-'))
  const [admin]=JSON.parse((await getText('../../../app/api/_utils/admin.ts')).match(/SUPER_ADMIN_EMAILS\s*=\s*(\[[^\]]+\])/u)[1])
  const env={QUALITY_DB_PATH:join(dir,'client.sqlite'),QUALITY_ENV:'dev',QUALITY_PREFIX:'/client-quality',
    QUALITY_READ_TOKEN:secret(),QUALITY_TICKET_SECRET:secret(),QUALITY_MANAGER_ADMINS:admin,QUALITY_MANAGER_DIAGNOSTICS:'1',
    QUALITY_ANDROID_CURRENT:'4.4.0:4400',PORT:'0',HOST:'127.0.0.1'}
  const preload='data:text/javascript,'+encodeURIComponent(
    "Date.now=()=>Date.parse('2026-12-26T10:15:00Z');"+
    "globalThis.fetch=async(url,init)=>{if(url!=='https://teamspace.timeprint.net/api/me'||init.redirect!=='error') throw Error();"+
    "return Response.json({user:{id:'mock',email:process.env.QUALITY_MANAGER_ADMINS},expiresAt:'2026-12-27T10:00:00.000Z'})}")
  let server,closed,base
  async function start(){
    server=spawn(process.execPath,['--import',preload,'server.mjs'],{env,stdio:['ignore','pipe','inherit'],cwd:new URL('../',import.meta.url)})
    closed=once(server,'exit')
    const lines=createInterface({input:server.stdout})
    const [line]=await Promise.race([once(lines,'line'),closed])
    base='http://127.0.0.1:'+JSON.parse(line).port+env.QUALITY_PREFIX
  }
  async function stop(){
    if(!server) return
    server.kill('SIGTERM')
    const [code]=await closed
    server=null
    assert.equal(code,0)
  }
  t.after(async()=>{try{await stop()}finally{await rm(dir,{recursive:true,force:true})}})
  const post=(path,token,obj)=>fetch(base+path,{method:'POST',headers:{
    ...(token?{authorization:'Bearer '+token}:{}),...(obj?{'content-type':'application/json','content-encoding':'gzip'}:{})},
    body:obj?gzipSync(JSON.stringify(obj)):undefined,signal:AbortSignal.timeout(5000)})
  const root='/v1/manager/'
  const get=(path,token,tag)=>fetch(base+root+path,{headers:{authorization:'Bearer '+token,...(tag?{'if-none-match':tag}:{})},signal:AbortSignal.timeout(5000)})
  const login=async()=>{const r=await post(root+'session',secret());assert.equal(r.status,200);return (await r.json()).access_token}
  await start()
  const old=await login()
  for(const platform of ['ios','android']){
    const batch=JSON.parse(await getText('../examples/'+platform+'.json'))
    batch.env='dev'
    const {install_key}=batch.events[0].context
    const ticket=await post('/v2/tickets',null,{project:'timeprint',env:'dev',platform,install_key})
    assert.equal(ticket.status,200)
    const {token}=await ticket.json()
    assert.equal((await get('overview',token)).status,401)
    const launch={...batch.events[0],type_id:1004,event_id:randomUUID(),op_id:randomUUID()}
    if(platform==='android') delete launch.props
    else {
      delete launch.duration_ms
      launch.props={period_start:'2026-12-25T10:00:00.000Z',buckets:[[400,500,10]]}
    }
    batch.events.push(launch)
    for(const status of ['accepted','duplicate']){
      batch.batch_id=randomUUID()
      const r=await post('/v2/batches',token,batch)
      assert.equal(r.status,200)
      for(const ack of (await r.json()).results) assert.equal(ack.status,status,ack.code)
    }
  }
  await stop()
  await start()
  assert.equal((await get('overview',old)).status,401)
  assert.equal((await get('overview',env.QUALITY_READ_TOKEN)).status,401)
  const token=await login()
  const home=await get('overview',token)
  assert.equal(home.status,200)
  const {current,previous_week}=await home.json()
  assert.equal(previous_week,null)
  assert.equal(current.ios.ios_first_draw.samples,10)
  assert.equal(current.android.android_cold_ttid.samples,1)
  assert.equal(current.ios.camera.opens,1)
  assert.equal(current.android.camera.opens,2)
  assert.equal(current.android.photo_fail.failures,1)
  assert.equal(current.ios.team_fail.failures,1)
  assert.equal(home.headers.get('x-check-after'),'300')
  const tag=home.headers.get('etag')
  assert(tag)
  const again=await get('overview?day=today',token,tag)
  assert.equal(again.status,304)
  assert.equal(await again.text(),'')
  const ranks=await get('breakdown?platform=android&view=models',token)
  assert.equal(ranks.status,200)
  assert.deepEqual((await ranks.json()).rows.map(r=>[r.path,r.affected]),[['android_gl',1],['android_stream',1]])
  const budget=await get('versions?platform=android',token)
  assert.equal(budget.status,503)
  assert.equal(budget.headers.get('retry-after'),'60')
  const detail=await get('failures?platform=ios&type_id=1503',token)
  assert.equal(detail.status,200)
  const {rows}=await detail.json()
  assert.equal(rows.length,1)
  assert.equal(rows[0].error_code,'network')
  assert(!Object.hasOwn(rows[0],'install'))
  assert.equal((await get('overview?force=1',token)).status,400)
  assert.equal((await post(root+'session',token)).status,401)
})

test('HTTP: key-only and dual Manager modes enforce bundle, scopes and upload isolation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'tp-manager-key-'))
  const [admin]=JSON.parse((await getText('../../../app/api/_utils/admin.ts')).match(/SUPER_ADMIN_EMAILS\s*=\s*(\[[^\]]+\])/u)[1])
  const key='qro1_'+secret(), bundle='net.timeprint.console'
  const env={QUALITY_DB_PATH:join(dir,'key.sqlite'),QUALITY_ENV:'dev',QUALITY_PREFIX:'/client-quality',
    QUALITY_VOLUME_SECRETS:'1',QUALITY_MANAGER_BUNDLE_ID:bundle,HOST:'127.0.0.1',PORT:'0',
    QUALITY_MANAGER_KEY_SHA256:createHash('sha256').update(key).digest('hex')}
  const preload='data:text/javascript,'+encodeURIComponent(
    "globalThis.fetch=async(url,init)=>{if(!process.env.QUALITY_MANAGER_ADMINS||!/^Bearer [a-f0-9]{64}$/.test(init.headers.Authorization))process.exit(2);"+
    "return Response.json({user:{id:'demo',email:process.env.QUALITY_MANAGER_ADMINS},expiresAt:'9999-12-31T23:59:59.999Z'})}")
  let server,closed,base
  async function start(){
    server=spawn(process.execPath,['--import',preload,'server.mjs'],{env,stdio:['ignore','pipe','inherit'],cwd:new URL('../',import.meta.url)})
    closed=once(server,'exit')
    const [line]=await Promise.race([once(createInterface({input:server.stdout}),'line'),closed])
    base='http://127.0.0.1:'+JSON.parse(line).port+env.QUALITY_PREFIX
  }
  async function stop(){
    if(!server) return
    server.kill('SIGTERM')
    const [code]=await closed
    server=null
    assert.equal(code,0)
  }
  t.after(async()=>{try{await stop()}finally{await rm(dir,{recursive:true,force:true})}})
  const root='/v1/manager/', home=root+'overview', session=root+'session'
  const details=root+'failures?platform=ios&type_id=1103'
  const call=(path,token=key,app=bundle,etag)=>fetch(base+path,{
    method:path===session || path.startsWith('/v2/')?'POST':'GET',
    headers:{...(token?{Authorization:'Bearer '+token}:{}),...(app?{'X-TP-Bundle-ID':app}:{}),...(etag?{'If-None-Match':etag}:{})},
    signal:AbortSignal.timeout(5000)})
  await start()
  for(const app of [null,'other','NET.TIMEPRINT.CONSOLE']) {
    assert.equal((await call(home,key,app)).status,403)
    assert.equal((await call(session,secret(),app)).status,403)
  }
  const duplicate=await new Promise((resolve,reject)=>{
    request(base+home,{headers:{'X-TP-Bundle-ID':[bundle,bundle],Authorization:'Bearer '+key}},res=>{
      res.resume();resolve(res.statusCode)
    }).on('error',reject).end()
  })
  assert.equal(duplicate,403)
  assert.equal((await call(session,secret())).status,403)
  assert.equal((await call(session)).status,403)
  assert.equal((await call(home,null)).status,401)
  assert.equal((await call(home,'qro1_'+secret())).status,401)
  assert.equal((await call(details)).status,403)
  assert.equal((await call(root+'versions?platform=ios')).status,200)
  const page=await call(home)
  assert.equal(page.status,200)
  const etag=page.headers.get('etag')
  assert.equal((await call(home,key,bundle,etag)).status,304)
  assert.equal((await call(home,key,null,etag)).status,403)
  for(const path of ['/v1/quality/report','/v2/tickets','/v2/batches']) assert.equal((await call(path)).status,401)
  await stop()
  env.QUALITY_MANAGER_ADMINS=admin
  env.QUALITY_MANAGER_KEY_DIAGNOSTICS='1'
  await start()
  assert.equal((await call(session)).status,401)
  assert.equal((await call(session,secret(),null)).status,403)
  const exchange=await call(session,secret())
  assert.equal(exchange.status,200)
  const team=(await exchange.json()).access_token
  const direct=await call(home)
  assert.equal(direct.status,200)
  assert.equal((await call(home,team,bundle,direct.headers.get('etag'))).status,304)
  assert.equal((await call(home,team,null)).status,403)
  assert.equal((await call(root+'breakdown?platform=ios&view=models')).status,200)
  assert.equal((await call(details)).status,200)
  assert.equal((await call(details,team)).status,403)
})

test('Manager query contract offers personal GET access and requires the production bundle header',async()=>{
  const {paths}=JSON.parse(await getText('../manager-openapi.json'))
  assert.equal(Object.keys(paths).length,5)
  for(const {post,get} of Object.values(paths)){
    const op=post??get
    const headers=op.parameters.filter(p=>p.in==='header' && p.name==='X-TP-Bundle-ID')
    assert.equal(headers.length,1)
    assert.equal(headers[0].required,true)
    assert.deepEqual(headers[0].schema.enum,['net.timeprint.console'])
    assert.deepEqual(op.security,post?[{teamSession:[]}]:[{personalReadKey:[]},{managerGrant:[]}])
  }
})
