import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto'
import {closeSync, constants as fs, fstatSync, fsyncSync, lstatSync, openSync, readSync, writeFileSync} from 'node:fs'
import {basename, dirname, join, normalize} from 'node:path'

export function problem(status, code, retryAfter) {
  return Object.assign(new Error(code), {status, code, retryAfter})
}

// Keep both keys together so a partial write cannot mix two generations.
// Only bootstrap an empty volume. Never rotate a missing or malformed file.
function volumeKeys(env, create) {
  const {QUALITY_DB_PATH:file, QUALITY_ENV:mode} = env
  if (env.QUALITY_VOLUME_SECRETS !== '1' || !['dev','staging','prod'].includes(mode) ||
      !file?.startsWith('/') || normalize(file)!==file || file.endsWith('/') ||
      env.QUALITY_TICKET_SECRET !== undefined || env.QUALITY_READ_TOKEN !== undefined)
    throw Error('Invalid or mixed quality volume configuration')
  const dir = dirname(file), path = join(dir,'.client-quality-secrets-v1')
  const prefix = Buffer.from(JSON.stringify(['timeprint-quality-v1',mode,basename(file)])+'\n')
  const fail = () => { throw Error('Invalid quality secrets volume') }
  const folder = lstatSync(dir), db = lstatSync(file,{throwIfNoEntry:false})
  if (!folder.isDirectory() || (folder.mode & 0o022) || path===file ||
      (db && (!db.isFile() || db.nlink!==1 || db.dev!==folder.dev))) fail()
  const check = fd => {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.nlink!==1 || stat.uid!==process.geteuid() ||
        stat.dev!==folder.dev || (stat.mode & 0o7777)!==0o600) fail()
    return stat
  }
  if (create && !db && !lstatSync(path,{throwIfNoEntry:false})) {
    const fd = openSync(path,fs.O_WRONLY|fs.O_CREAT|fs.O_EXCL|fs.O_NOFOLLOW,0o600)
    try {
      check(fd)
      const key = () => randomBytes(32).toString('hex')
      writeFileSync(fd,Buffer.concat([prefix,Buffer.from(key()+'\n'+key()+'\n')]))
      fsyncSync(fd)
    } finally { closeSync(fd) }
    const parent = openSync(dir,fs.O_DIRECTORY|fs.O_RDONLY|fs.O_NOFOLLOW)
    try { fsyncSync(parent) } finally { closeSync(parent) }
  }
  const fd = openSync(path,fs.O_RDONLY|fs.O_NOFOLLOW|fs.O_NONBLOCK)
  try {
    const bytes = Buffer.alloc(prefix.length+130)
    if (check(fd).size!==bytes.length || readSync(fd,bytes)!==bytes.length ||
        !bytes.subarray(0,prefix.length).equals(prefix)) fail()
    const pair = /^([a-f0-9]{64})\n([a-f0-9]{64})\n$/.exec(bytes.toString('latin1',prefix.length))
    if (!pair || pair[1]===pair[2]) fail()
    return {sign:pair[1],admin:pair[2]}
  } finally { closeSync(fd) }
}

// For trusted in-container use only. This accessor cannot create or rotate keys.
export function volumeReadToken(env = process.env) {
  return volumeKeys(env,false).admin
}

export function config(env = process.env) {
  function number(name, fallback, min, max) {
    const n = Number(env[name] ?? fallback)
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error('Bad configuration: ' + name)
    return n
  }
  const mode = env.QUALITY_ENV
  if (!['dev','staging','prod'].includes(mode)) throw new Error('Set QUALITY_ENV to dev, staging or prod')
  if (env.QUALITY_PREFIX && !/^([/][A-Za-z0-9_-]+)+$/.test(env.QUALITY_PREFIX))
    throw new Error('Invalid QUALITY_PREFIX')
  const file = env.QUALITY_DB_PATH
  if (!file?.startsWith('/')) throw new Error('Provide absolute QUALITY_DB_PATH on a persistent volume')
  if (![undefined,'0','1'].includes(env.QUALITY_VOLUME_SECRETS)) throw Error('Invalid QUALITY_VOLUME_SECRETS')
  const {sign,admin} = env.QUALITY_VOLUME_SECRETS==='1' ? volumeKeys(env,true)
    : {sign:env.QUALITY_TICKET_SECRET,admin:env.QUALITY_READ_TOKEN}
  if (![sign, admin].every(v => /^[!-~]{32,256}$/.test(v || '')) || sign === admin)
    throw new Error('Use two distinct random secrets of at least 32 characters')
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
