import {createHmac, timingSafeEqual} from 'node:crypto'

export function problem(status, code, retryAfter) {
  return Object.assign(new Error(code), {status, code, retryAfter})
}

export function config(env = process.env) {
  function number(name, fallback, min, max) {
    const n = Number(env[name] ?? fallback)
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('Bad configuration: ' + name)
    return n
  }
  const mode = env.QUALITY_ENV
  if (!['dev','staging','prod'].includes(mode)) throw new Error('Set QUALITY_ENV to dev, staging or prod')
  const sign = env.QUALITY_TICKET_SECRET, admin = env.QUALITY_READ_TOKEN
  if (![sign, admin].every(v => /^[!-~]{32,256}$/.test(v || '')) || sign === admin)
    throw new Error('Use two distinct random secrets of at least 32 characters')
  if (env.QUALITY_PREFIX && !/^([/][A-Za-z0-9_-]+)+$/.test(env.QUALITY_PREFIX))
    throw new Error('Invalid QUALITY_PREFIX')
  const file = env.QUALITY_DB_PATH
  if (!file?.startsWith('/')) throw new Error('Provide absolute QUALITY_DB_PATH on a persistent volume')
  return {
    env: mode, file, sign, admin, host:env.HOST || '127.0.0.1',
    port:number('PORT',8080,0,65535),
    prefix:env.QUALITY_PREFIX || '',
    rate:number('QUALITY_RATE_RPS',100,1,5000), burst:number('QUALITY_BURST',150,1,5000),
    installRate:number('QUALITY_INSTALL_RPS',1,1,500),
    reserveMiB:number('QUALITY_DISK_RESERVE_MIB',mode==='dev'?0:20480,0,1073741824),
    dbMiB:number('QUALITY_DB_MAX_MIB',6144,16,102400),
    eventRate:number('QUALITY_EVENT_EPS',1000,50,50000),
    history:number('QUALITY_HISTORY_EPS',200,1,50000),
    trustProxy:env.QUALITY_TRUST_PROXY === '1',
    maxPending:number('QUALITY_QUEUE_MAX',64,1,256),
    enabled:env.QUALITY_PAUSED !== '1'
  }
}

// This is an anonymous, narrowly scoped upload lease, not user authentication.
const mac = (key,text) => createHmac('sha256',key).update(text).digest('base64url')
const same = (a,b) => {
  const l=Buffer.from(a), r=Buffer.from(b)
  return l.length===r.length && timingSafeEqual(l,r)
}
export function issue(c,installKey,platform,now) {
  const until = now + 3600_000
  const payload = [c.env,platform,installKey,until].join('.')
  return {token:payload+'.'+mac(c.sign,'write:'+payload),expires_at:new Date(until).toISOString()}
}

export function checkWrite(c,auth,now) {
  const parts = auth?.startsWith('Bearer ') ? auth.slice(7).split('.') : []
  const [env,platform,installKey,until,signature]=parts
  if (parts.length!==5 || env!==c.env || !Number.isSafeInteger(Number(until)) || Number(until)<=now ||
      !same(mac(c.sign,'write:'+parts.slice(0,4).join('.')),signature))
    throw problem(401,'invalid_ticket')
  return {env,installKey,platform}
}
export function checkRead(c,auth) {
  if (!same('Bearer '+c.admin,auth || '')) throw problem(401,'read_access_required')
}

export class Buckets {
  #entries=new Map()
  take(key,rate,burst,cost=1,now=performance.now()) {
    const old=this.#entries.get(key)
    let value=old ? Math.min(burst,old.value+(now-old.at)*rate/1000) : burst
    if (value<cost) throw problem(429,'rate_limited',Math.max(1,Math.ceil((cost-value)/rate)))
    if (!old && this.#entries.size>=24000) this.#entries.delete(this.#entries.keys().next().value)
    this.#entries.delete(key)
    this.#entries.set(key,{value:value-cost,at:now})
  }
}
