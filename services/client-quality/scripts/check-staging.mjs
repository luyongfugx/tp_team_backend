// Small end-to-end check for a dedicated staging volume only. No prod selector,
// redirects or automatic retries. The isolated version is easy to filter out.
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {gzipSync} from 'node:zlib'
import {baseURL} from './review.mjs'
import assert from 'node:assert/strict'

export async function check(base, readToken) {
  const url=baseURL(base)
  const build=randomUUID().slice(0,12)
  const start=Date.now()
  async function call(path, body, token, gzip=false) {
    const headers={}
    if (token) headers.authorization='Bearer '+token
    if (body) {
      headers['content-type']='application/json'
      body=JSON.stringify(body)
      if (gzip) {
        headers['content-encoding']='gzip'
        body=gzipSync(body)
      }
    }
    const r=await fetch(url+path,{method:body?'POST':'GET',body,headers,redirect:'error',signal:AbortSignal.timeout(15000)})
    if (!r.ok) throw Error(path.split('?')[0]+' HTTP '+r.status)
    return r.json()
  }
  const health=await call('/healthz')
  assert.ok(health.ok && health.enabled)
  const results=[]
  for (const platform of ['ios','android']) {
    const install_key=randomUUID()
    const envelope=JSON.parse(await readFile(new URL('../examples/'+platform+'.json',import.meta.url)))
    const timeshift=Date.now()-Date.parse(envelope.sent_at)
    const shifted=t=>new Date(Date.parse(t)+timeshift).toISOString()
    const ops=new Map()
    for (const row of envelope.events) {
      row.event_id=randomUUID()
      if (!ops.has(row.op_id)) ops.set(row.op_id,randomUUID())
      row.op_id=ops.get(row.op_id)
      Object.assign(row.context,{install_key,version:'quality-check',build,model:'synthetic-'+platform})
      row.occurred_at=shifted(row.occurred_at)
      if (row.props?.opened_at) row.props.opened_at=shifted(row.props.opened_at)
    }
    const newer={...envelope.events[0],event_id:randomUUID(),op_id:randomUUID(),
      occurred_at:new Date(Date.now()-12.5*86400_000).toISOString()}
    const expired={...newer,event_id:randomUUID(),op_id:randomUUID(),
      occurred_at:new Date(Date.now()-13.5*86400_000).toISOString()}
    const launch={...envelope.events[0],type_id:1004,event_id:randomUUID(),op_id:randomUUID()}
    if (platform==='android') {
      delete launch.props
      launch.duration_ms=850
    } else {
      delete launch.duration_ms
      launch.props={period_start:new Date(Date.parse(launch.occurred_at)-86400000).toISOString(),
        buckets:[[400,500,8],[500,600,2]]}
    }
    envelope.events.push(newer,expired,launch)
    const ticket=await call('/v2/tickets',{project:'timeprint',env:'staging',install_key,platform})
    for (const expected of ['accepted','duplicate']) {
      envelope.batch_id=randomUUID()
      envelope.sent_at=new Date().toISOString()
      const ack=await call('/v2/batches',envelope,ticket.token,true)
      assert.equal(ack.batch_id,envelope.batch_id)
      const match=new Map(ack.results.map(row=>[row.event_id,row]))
      assert.equal(match.size,envelope.events.length)
      assert.equal(ack.results.length,match.size)
      for (const row of envelope.events) {
        const outcome=match.get(row.event_id)
        if (row===expired) {
          assert.equal(outcome.status,'rejected')
          assert.equal(outcome.code,'expired')
        } else assert.equal(outcome.status,expected)
      }
    }
    results.push({platform,accepted:envelope.events.length-1,duplicate:envelope.events.length-1,expired:1})
  }
  let reportVerified=false
  if (readToken) {
    const query=new URLSearchParams({build,version:'quality-check',scope:'all',from:String(start-13*86400000)})
    const report=await call('/v1/quality/report?'+query,undefined,readToken)
    assert.equal(report.app_ready.samples,4)
    assert.equal(report.android_cold_ttid.p90_ms,850)
    assert.deepEqual(report.ios_first_draw.p90_ms_range,[500,600])
    assert.equal(report.ios_first_draw.samples,10)
    assert.equal(report.camera_frame.samples,2)
    assert.equal(report.camera.opens,3)
    assert.equal(report.camera.first_timeout,1)
    assert.equal(report.camera.stalls,2)
    assert.equal(report.camera.affected,3)
    const models=await call('/v1/quality/report?view=models&'+query,undefined,readToken)
    assert.deepEqual([...new Set(models.rows.map(row=>row.model))].sort(),['synthetic-android','synthetic-ios'])
    const reasons=await call('/v1/quality/report?view=reasons&'+query,undefined,readToken)
    assert.equal(reasons.rows.reduce((n,row)=>n+row.failures,0),7)
    assert.equal(report.photo_fail.failures,2)
    assert.equal(report.team_fail.failures,2)
    const failures=await call('/v1/quality/report?view=failures&'+query,undefined,readToken)
    assert.equal(failures.total,7)
    assert.ok(failures.rows.every(f=>f.diag?.steps.length>0 && !('install_key' in f)))
    reportVerified=true
  }
  return {version:'quality-check',build,results,reportVerified}
}

if (import.meta.main) {
  if (process.env.QUALITY_ENV!=='staging') throw Error('Dedicated staging environment required')
  check(process.env.QUALITY_BASE_URL,process.env.QUALITY_READ_TOKEN)
    .then(result=>console.log(JSON.stringify(result)))
    .catch(e=>{ console.error(e.message); process.exitCode=1 })
}
