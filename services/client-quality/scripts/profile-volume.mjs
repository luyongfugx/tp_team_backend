// Standalone capacity rehearsal. This tool only uses a new private temporary directory.
import {mkdtemp, rm, statfs, stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {openStore} from '../store.mjs'

const day=86400000
const iso=t=>new Date(t).toISOString()
const now=Date.now()
const users=Number(process.argv[2]||40000)
if (![400,4000,40000,100000].includes(users)) throw Error('Use 400, 4000, 40000 or 100000 synthetic installations')
const volume=await statfs(tmpdir())
if (volume.bavail*volume.bsize<24*1024**3) throw Error('Skip capacity test when free disk is below 24 GiB')
const dir=await mkdtemp(join(tmpdir(),'tp-volume-'))
const file=join(dir,'quality.sqlite')
const db=openStore(file)
let reader
const started=performance.now()
const contexts=Array.from({length:users},(_,i)=>({
  install_key:randomUUID(),platform:i%2?'ios':'android',os_version:String(12+i%6),model:'sim-'+i%200,
  manufacturer:i%2?'Apple':'OPPO',version:'synthetic',build:String(4400+i%3)
}))
const info={installations:users,rows:0,days:14,queries:[]}
const batch=[]
let interrupted=false
process.once('SIGTERM',()=>{interrupted=true})
process.once('SIGINT',()=>{interrupted=true})
function flush(at) {
  if (!batch.length) return
  const ack=db.ingest(batch,at)
  assert.ok(ack.every(a=>a.status==='accepted'))
  info.rows+=batch.length
  batch.length=0
}
function emit(index,time,op_id,type_id,extra) {
  batch.push({event_id:randomUUID(),op_id,type_id,rev:2,context:contexts[index%users],
    occurred_at:iso(time),result:'ok',...extra})
  if (batch.length===50) flush(time)
}
try {
  const opens=users*2.5
  for (let d=14;d>0;d--) {
    const start=now-d*day
    for (let i=0;i<opens;i++) {
      const t=start+Math.floor((i+0.5)*(day-30000)/opens)+1
      const op=randomUUID(), timeout=i%500===0, stall=i%500===1
      const props={entry:'direct',path:i%2?'ios_gl':'android_gl',opened_at:iso(t)}
      if (i%2===0) emit(i,t,randomUUID(),1004,{duration_ms:200+i%900})
      // One daily system histogram per iOS installation, even across multiple opens.
      else if (i<users) emit(i,t,randomUUID(),1004,{props:{
        period_start:iso(t-day),buckets:[[200,500,1],[500,800,i<users/2?2:1]]
      }})
      emit(i,t+(timeout?6100:300),op,1102,{props,duration_ms:timeout?7000:600+i%1300})
      emit(i,t+(timeout?6000:300),op,1103,timeout?
        {props:{...props,stage:'no_input',diag:{steps:['open','bind','timeout'],input_seen:false,present_seen:false,
          camera_granted:true,mode:'photo',lens:'back',network:'wifi'}},result:'fail',error_code:'first_timeout'}:{props})
      if (stall) emit(i,t+6500,op,1105,{props:{...props,stage:'no_present',diag:{steps:['open','first_frame','stall'],
        last_present_ms:6000,last_input_ms:12,present_seen:true}},result:'fail',error_code:'preview_stall'})
      if (i%50===0) emit(i,t+7500,randomUUID(),1202,{result:'fail',error_code:'album_write',
        props:{stage:'album_write',diag:{steps:['shutter','captured','encode','album_write','failed'],
          target:'album',storage:'lt100mb',error_domain:'file',low_power:false}}})
      if (i%250<3) emit(i,t+8000,randomUUID(),1503,{result:'fail',error_code:'network',
        props:{stage:'cos',diag:{steps:['queued','read_file','cos','failed'],network:'offline',retries:3,file_present:true}}})
      if (i%10000===0) {
        await new Promise(resolve=>setImmediate(resolve))
        if (interrupted) throw Error('Interrupted')
        const space=await statfs(dir)
        if (space.bavail*space.bsize<20*1024**3) throw Error('Insufficient disk headroom')
      }
    }
    flush(start+day)
    console.error('completed day',15-d,info.rows)
  }
  info.loadSeconds=Math.round((performance.now()-started)/1000)
  info.mainBytes=(await stat(file)).size
  info.walBytes=(await stat(file+'-wal')).size
  reader=openStore(file,{readOnly:true})
  for (const days of [1,7,14]) {
    for (const view of ['summary','models','reasons','failures']) {
      const before=performance.now()
      const data=reader.report({from:now-days*day,to:now,view,limit:100},now)
      const ms=Math.round(performance.now()-before)
      info.queries.push({days,view,ms,opens:data.camera?.opens,rate:data.camera?.black_rate,groups:data.total})
      if (view==='summary') {
        assert.equal(data.camera.opens,days*opens)
        assert.equal(data.camera.black_rate,0.004)
        assert.equal(data.android_cold_ttid.samples,days*opens/2)
        assert.equal(data.ios_first_draw.samples,days*opens/2)
        assert.equal(data.camera_frame.samples,days*opens)
      }
    }
  }
  const before=performance.now()
  let deleted=0,n=1000
  while (n===1000) {
    n=db.prune(now+day,1000)
    deleted+=n
    if (deleted%10000===0) await new Promise(resolve=>setImmediate(resolve))
    if (interrupted) throw Error('Interrupted')
  }
  assert.equal(deleted,info.rows/14)
  info.prunedRows=deleted
  info.pruneMs=Math.round(performance.now()-before)
  info.rssPeakKiB=process.resourceUsage().maxRSS
  console.log(JSON.stringify(info,null,2))
} finally {
  reader?.close()
  db.close()
  await rm(dir,{recursive:true,force:true})
}
