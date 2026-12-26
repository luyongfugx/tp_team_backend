import { readFile } from 'node:fs/promises'

// Passive Linux host signals only. No calls to Teams, MySQL, Docker or a monitoring API.
// The container CPU/memory limits remain the hard stop even without /proc/pressure.
export function assess(previous, stat, memory, io) {
  const fields = /^cpu\s+(.+)$/m.exec(stat)?.[1].trim().split(/\s+/).slice(0,8).map(Number)
  const sample = fields?.length >= 5 && fields.every(Number.isFinite)
    ? {total:fields.reduce((x,y)=>x+y,0),idle:fields[3]+fields[4]} : null
  const ticks = sample && previous ? sample.total-previous.total : 0
  const cpu = ticks>0 ? 1-(sample.idle-previous.idle)/ticks : 0
  const available = Number(/^MemAvailable:\s*(\d+)/m.exec(memory)?.[1])
  const total = Number(/^MemTotal:\s*(\d+)/m.exec(memory)?.[1])
  const ioWait = Number(/^some avg10=([\d.]+)/m.exec(io)?.[1])
  const low = available < Math.min(2*1024*1024,total*0.45)
  const critical = available < Math.min(1024*1024,total*0.225)
  return {sample, pauseReads:low || cpu>=0.8 || ioWait>=10,
    pauseWrites:critical || cpu>=0.93 || ioWait>=25}
}

export async function monitorPressure(enabled) {
  let sample, readsUntil=0, writesUntil=0
  const active = () => ({reads:Date.now()<readsUntil, writes:Date.now()<writesUntil})
  if (!enabled || process.platform!=='linux') return active
  const get = file => readFile(file,'utf8').catch(()=>'')
  async function watch() {
    const signal=assess(sample,...await Promise.all(['/proc/stat','/proc/meminfo','/proc/pressure/io'].map(get)))
    sample=signal.sample
    if (signal.pauseReads) readsUntil=Date.now()+45000
    if (signal.pauseWrites) writesUntil=Date.now()+30000
    setTimeout(watch,15000).unref()
  }
  await watch()
  return active
}
