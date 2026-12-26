// Explicit read-only endpoint. Do not expose a report token in command-line arguments.
import {parseArgs} from 'node:util'
import {setTimeout as sleep} from 'node:timers/promises'

const day=86400000, zone=8*3600000
function shanghaiDate(ms) {
  return new Date(ms+zone).toISOString().slice(0,10)
}

export function windows(date=shanghaiDate(Date.now()-day),days=1) {
  const start=Date.parse(date+'T00:00:00+08:00')
  if (!Number.isFinite(start) || shanghaiDate(start)!==date || ![1,7].includes(days))
    throw new Error('Use --date YYYY-MM-DD (first day, Shanghai), --days 1 or 7')
  const range=from=>({date:shanghaiDate(from),from,to:from+days*day})
  return {current:range(start),previous:range(start-7*day)}
}

export function baseURL(value) {
  if (!value) throw new Error('Set QUALITY_BASE_URL explicitly')
  const url=new URL(value)
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol==='https:' || (url.protocol==='http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname))))
    throw new Error('Use a trusted HTTPS endpoint or HTTP loopback, with no credentials, query or fragment')
  return url.href.replace(/\/$/,'')
}

export async function readPeriod(get, period, filters) {
  const query={from:period.from,to:period.to,...filters}
  const summary=await get({...query,view:'summary'})
  // The old 1003 "any control enabled" gauge is retained only for old API consumers.
  const {app_ready:legacy,...dashboard}=summary
  const result={...period,summary:dashboard}
  for (const view of ['models','reasons']) {
    const rows=[]
    let total
    do {
      const page=await get({...query,view,limit:500,offset:rows.length})
      if (total!=null && total!==page.total) throw new Error('Report changed during export. Retry this export.')
      total=page.total
      if (page.offset!==rows.length || (!page.rows.length && rows.length<total))
        throw new Error('Incomplete report')
      rows.push(...page.rows)
    } while(rows.length<total)
    result[view]=rows
  }
  return result
}

function delta(a,b) {
  return a==null || b==null ? null : a-b
}
export function compare(current, previous) {
  const a=current.summary, b=previous.summary
  return {
    android_cold_ttid_p90_ms:delta(a.android_cold_ttid?.p90_ms,b.android_cold_ttid?.p90_ms),
    ios_first_draw_p90_ms_range:rangeDelta(a.ios_first_draw?.p90_ms_range,b.ios_first_draw?.p90_ms_range),
    camera_frame_p90_ms:delta(a.camera_frame.p90_ms,b.camera_frame.p90_ms),
    black_rate_percentage_points:a.camera.black_rate==null || b.camera.black_rate==null ? null :
      100*(a.camera.black_rate-b.camera.black_rate),
    photo_fail_count:delta(a.photo_fail.failures,b.photo_fail.failures),
    team_fail_count:delta(a.team_fail.failures,b.team_fail.failures)
  }
}

function rangeDelta(a,b) {
  return a && b ? [a[0]-b[1],a[1]-b[0]] : null
}

async function run() {
  const {values}=parseArgs({options:Object.fromEntries(['date','days','platform','version','build','scope','model']
    .map(key=>[key,{type:'string'}]))})
  const {date,days='1',...filters}=values
  const range=windows(date??shanghaiDate(Date.now()-Number(days)*day),Number(days))
  const token=process.env.QUALITY_READ_TOKEN
  if (!token) throw Error('Set QUALITY_READ_TOKEN using the read-only account')
  const url=baseURL(process.env.QUALITY_BASE_URL)
  async function get(query) {
    for (let tries=0;tries<3;tries++) {
      const response=await fetch(url+'/v1/quality/report?'+new URLSearchParams(query),{
        headers:{authorization:'Bearer '+token},redirect:'error',signal:AbortSignal.timeout(35000)
      })
      if (response.ok) return response.json()
      await response.body?.cancel()
      const wait=Number(response.headers.get('retry-after'))
      if (![429,503].includes(response.status)||!(wait>0 && wait<=30)||tries===2)
        throw Error('Report HTTP '+response.status)
      await sleep(wait*1000)
    }
  }
  const current=await readPeriod(get,range.current,filters)
  const previous=await readPeriod(get,range.previous,filters)
  const complete=!current.summary.truncated && !previous.summary.truncated && current.to<=Date.now()
  console.log(JSON.stringify({timezone:'Asia/Shanghai',days:Number(days),filters,complete_windows:complete,
    delta:complete ? compare(current,previous) : null,current,previous},null,2))
}
if (import.meta.main) run().catch(e=>{console.error(e.message);process.exitCode=1})
