import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createManagerAuth } from '../manager-auth.mjs'

const source = await readFile(new URL('../../../app/api/_utils/admin.ts',import.meta.url),'utf8')
const emails = JSON.parse(source.match(/SUPER_ADMIN_EMAILS\s*=\s*(\[[^\]]+\])/u)[1])
const [admin,other] = emails
const outsider = 'external-' + admin
const env = {QUALITY_ENV:'dev', QUALITY_MANAGER_ADMINS:' , ' + admin.toUpperCase() + ', ' + outsider}
const now = Date.UTC(2026,11,26)
const iso = t => new Date(t).toISOString()
const bearer = i => 'Bearer ' + i.toString(16).padStart(64,'0')
const me = (email=admin, id='user-1', expiresAt='9999-12-31T23:59:59.999Z') =>
  Response.json({user:{id,email},expiresAt})
const denied = {status:401,code:'unauthorized'}
const forbidden = {status:403,code:'forbidden'}
const unavailable = {status:503,code:'unavailable',retryAfter:15}
const limited = {status:429,code:'rate_limited',retryAfter:1}

test('pinned admin digests exactly match Teams; config may only narrow the set', async () => {
  const module = await readFile(new URL('../manager-auth.mjs',import.meta.url),'utf8')
  const expected = emails.map(s => createHash('sha256').update(s.toLowerCase()).digest('hex'))
  assert.deepEqual(module.match(/[0-9a-f]{64}/g).sort(),expected.sort())
  for (const email of emails) {
    assert.ok(!module.includes(email))
    const auth = createManagerAuth({...env, QUALITY_MANAGER_ADMINS:email},async () => me(email))
    assert.ok(auth.enabled)
    assert.deepEqual((await auth.exchange(bearer(1),now)).permissions,['overview'])
  }
  let calls = 0
  for (const allow of [undefined,'',',  ,',outsider]) {
    const auth = createManagerAuth({...env,QUALITY_MANAGER_ADMINS:allow},async () => { calls++; return me() })
    assert.equal(auth.enabled,false)
    await assert.rejects(auth.exchange(bearer(1),now),unavailable)
    assert.throws(() => auth.verify(bearer(1),now),unavailable)
  }
  assert.equal(calls,0)
  for (const email of [outsider,other,'',admin+' ']) {
    const auth = createManagerAuth(env,async () => me(email))
    await assert.rejects(auth.exchange(bearer(1),now),forbidden)
  }
})

test('only a Teams bearer reaches the fixed GET; repeated exchanges share an immutable grant',async () => {
  const requests = []
  const auth = createManagerAuth({...env,QUALITY_MANAGER_ME_URL:'http://invalid.test/'},async (url,options) => {
    requests.push({url,options})
    return me(admin.toUpperCase())
  })
  for (const header of [undefined,null,[],bearer(1).slice(0,-1),'Basic '+bearer(1),bearer(1)+'\r\n','Bearer dev.ios.a.b.c']) {
    await assert.rejects(auth.exchange(header,now),denied)
    assert.throws(() => auth.verify(header,now),denied)
  }
  const grants = await Promise.all(Array.from({length:50},() => auth.exchange(bearer(1),now)))
  const [grant] = grants
  assert.ok(grants.every(x => x.access_token === grant.access_token))
  assert.match(grant.access_token,/^qm1_[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(grant,{access_token:grant.access_token,token_type:'Bearer',
    expires_at:iso(now+900000),permissions:['overview']})
  assert.deepEqual(await auth.exchange(bearer(1).toLowerCase(),now+899999),grant)
  assert.throws(() => auth.verify(bearer(1),now),denied)
  const header = 'Bearer '+grant.access_token
  await assert.rejects(auth.exchange(header,now),denied)
  assert.equal(requests.length,1)
  const {url,options} = requests[0]
  assert.equal(url,'https://teamspace.timeprint.net/api/me')
  assert.equal(options.method,'GET')
  assert.equal(options.redirect,'error')
  assert.equal(options.cache,'no-store')
  assert.equal(options.credentials,'omit')
  assert.deepEqual(options.headers,{Authorization:bearer(1)})
  assert.ok(options.signal instanceof AbortSignal)
  const identity = auth.verify(header,now+899999)
  assert.match(identity.subject,/^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(Object.keys(identity).sort(),['permissions','subject'])
  assert.throws(() => identity.permissions.push('failures'),TypeError)
  assert.throws(() => auth.verify(header,now+900000),denied)
  const fresh = await auth.exchange(bearer(1),now+900000)
  assert.notEqual(fresh.access_token,grant.access_token)
  assert.equal(auth.verify('Bearer '+fresh.access_token,now+900000).subject,identity.subject)
  assert.equal(requests.length,2)
})

test('short Teams expiry, restart, independent users and diagnostic permissions',async () => {
  const short = createManagerAuth(env,async () => me(admin,'user-1',iso(now+10000)))
  const grant = await short.exchange(bearer(1),now)
  assert.equal(grant.expires_at,iso(now+10000))
  const header = 'Bearer '+grant.access_token
  assert.throws(() => createManagerAuth(env,async () => me()).verify(header,now),denied)
  const diagnostics = createManagerAuth({...env,QUALITY_MANAGER_DIAGNOSTICS:'1',QUALITY_MANAGER_ADMINS:emails.join(',')},
    async (_,opts) => opts.headers.Authorization === bearer(1) ? me() : me(other,'user-2'))
  assert.throws(() => diagnostics.verify(header,now),denied)
  const [a,b] = await Promise.all([1,2].map(i => diagnostics.exchange(bearer(i),now)))
  assert.deepEqual(a.permissions,['overview','failures'])
  assert.deepEqual(short.verify(header,now).permissions,['overview'])
  assert.notEqual(a.access_token,b.access_token)
  assert.notEqual(diagnostics.verify('Bearer '+a.access_token,now).subject,
    diagnostics.verify('Bearer '+b.access_token,now).subject)
  assert.throws(() => short.verify('Bearer '+a.access_token,now),denied)
  assert.throws(() => short.verify(header,now+10000),denied)
  await assert.rejects(short.exchange(bearer(1),now+10000),denied)
  assert.throws(() => createManagerAuth({...env,QUALITY_ENV:'prod'},async () => me()),/dev/)
})

test('local secrets never reach Teams and a session expiring during the call grants no access',async t => {
  t.mock.timers.enable({apis:['Date'],now})
  let calls = 0
  const auth = createManagerAuth({...env,QUALITY_READ_TOKEN:bearer(1).slice(7),
    QUALITY_TICKET_SECRET:bearer(2).slice(7)},async () => {
    calls++
    t.mock.timers.tick(1000)
    return me(admin,'user-1',iso(now+1000))
  })
  for (const i of [1,2,3]) await assert.rejects(auth.exchange(bearer(i)),denied)
  assert.equal(calls,1)
})

test('limit distinct Teams calls to two concurrent, burst three and one per second',async () => {
  const {promise,resolve} = Promise.withResolvers()
  let calls = 0
  const auth = createManagerAuth(env,async () => { calls++; await promise; return me() })
  const inFlight = [1,2,2].map(i => auth.exchange(bearer(i),now))
  await assert.rejects(auth.exchange(bearer(3),now),limited)
  assert.equal(calls,2)
  resolve()
  const [first] = await Promise.all(inFlight)
  await auth.exchange(bearer(3),now)
  await assert.rejects(auth.exchange(bearer(4),now+999),limited)
  assert.equal(await auth.exchange(bearer(1),now+999),first)
  await auth.exchange(bearer(4),now+1000)
  assert.equal(calls,4)
})

test('upstream errors, redirects and malformed responses fail closed without caching or leaking details',async () => {
  for (const [response,expected] of [
    [() => new Response('',{status:401}),denied],
    [() => new Response('',{status:403}),forbidden],
    [() => new Response('',{status:429}),{...limited,retryAfter:5}],
    [() => Response.redirect('https://invalid.test/'),unavailable],
    [() => new Response(bearer(1),{status:500}),unavailable],
    [() => new Response('{'),unavailable],
    [() => me(admin,'a'.repeat(4097)),unavailable],
    [() => me(admin,''),unavailable],
    [() => me(admin,'user-1','later'),unavailable],
    [() => me(admin,'user-1',{toString:null}),unavailable],
    [() => { throw Error(bearer(1)) },unavailable]
  ]) {
    let calls = 0
    const auth = createManagerAuth(env,async () => ++calls === 1 ? response() : me())
    await assert.rejects(auth.exchange(bearer(1),now),{...expected,message:expected.code})
    await auth.exchange(bearer(1),now)
    assert.equal(calls,2)
  }
})

test('stop slow Teams requests at three seconds and free their slots',async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  let calls = 0
  const auth = createManagerAuth(env,async (_, {signal}) => {
    if (++calls > 2) return me()
    return new Promise((_,reject) => signal.addEventListener('abort',() => reject(signal.reason)))
  })
  const waiting = [1,2].map(i => assert.rejects(auth.exchange(bearer(i),now),unavailable))
  t.mock.timers.tick(3000)
  await Promise.all(waiting)
  await auth.exchange(bearer(3),now+3000)
  assert.equal(calls,3)
})

test('cap active grants and remove both lookup keys on eviction',async () => {
  const auth = createManagerAuth(env,async () => me())
  const first = await auth.exchange(bearer(0),now)
  for (let i=1; i<=256; i++) await auth.exchange(bearer(i),now+i*1000)
  assert.throws(() => auth.verify('Bearer '+first.access_token,now+257000),denied)
  assert.notEqual((await auth.exchange(bearer(0),now+257000)).access_token,first.access_token)
})

test('personal read key digest, permissions, revocation and Teams identities stay independent',async()=>{
  const token='qro1_'+randomBytes(32).toString('hex')
  const hash=createHash('sha256').update(token,'utf8').digest('hex')
  const keyEnv={QUALITY_ENV:'dev',QUALITY_MANAGER_KEY_SHA256:hash}
  let calls=0
  const upstream=async()=>{calls++; return me()}
  for(const value of ['',hash+'0',hash.slice(1),'X'+hash.slice(1),token,null]){
    assert.throws(()=>createManagerAuth({...keyEnv,QUALITY_MANAGER_KEY_SHA256:value},upstream),/Invalid QUALITY_MANAGER_KEY/)
  }
  for(const override of [{QUALITY_MANAGER_KEY_DIAGNOSTICS:'true'},
    {QUALITY_MANAGER_KEY_DIAGNOSTICS:'1',QUALITY_MANAGER_KEY_SHA256:undefined},
    {QUALITY_READ_TOKEN:token},{QUALITY_TICKET_SECRET:token}])
    assert.throws(()=>createManagerAuth({...keyEnv,...override},upstream))
  const keyOnly=createManagerAuth({...keyEnv,QUALITY_MANAGER_DIAGNOSTICS:'1'},upstream)
  const header='Bearer '+token
  assert.deepEqual(keyOnly.verify(header).permissions,['overview'])
  for(const bad of [header.toUpperCase(),header.slice(0,-1),header+'0','Bearer '+hash,
    'Bearer qro1_'+randomBytes(32).toString('hex'),undefined]) assert.throws(()=>keyOnly.verify(bad),denied)
  await assert.rejects(keyOnly.exchange(bearer(1)),forbidden)
  await assert.rejects(keyOnly.exchange(header),forbidden)
  const both=createManagerAuth({...env,...keyEnv,QUALITY_MANAGER_KEY_DIAGNOSTICS:'1'},upstream)
  await assert.rejects(both.exchange(header),denied)
  await assert.rejects(both.exchange('Bearer '+hash),denied)
  assert.equal(calls,0)
  const grant=await both.exchange(bearer(1))
  assert.equal(calls,1)
  const team=both.verify('Bearer '+grant.access_token)
  const direct=both.verify(header)
  assert.notEqual(team.subject,direct.subject)
  assert.deepEqual(team.permissions,['overview'])
  assert.deepEqual(direct.permissions,['overview','failures'])
  const replacement=createManagerAuth({...env,QUALITY_MANAGER_KEY_SHA256:randomBytes(32).toString('hex')},upstream)
  assert.throws(()=>replacement.verify(header),denied)
})
