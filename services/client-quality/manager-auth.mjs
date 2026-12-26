import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { Buckets, problem } from './access.mjs'

const teamsMe = 'https://teamspace.timeprint.net/api/me'
const lifetime = 15 * 60_000
const maxSessions = 256
const digest = text => createHash('sha256').update(text).digest('hex')
// This service ships separately. Keep the ceiling in sync with app/api/_utils/admin.ts.
const superAdmins = new Set([
  '471e1eb1f0e85a7c79139cfd478169c136fd043131bc6887455063de231752f7',
  '8e4974360d9dbc1322ce09bb43d5188150a9fee73e7cb8806d54669edc442148'
])
const unauthorized = () => problem(401,'unauthorized')
const unavailable = () => problem(503,'unavailable',15)

async function identity(fetcher, auth) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  let status, profile
  try {
    const response = await fetcher(teamsMe, {
      method:'GET', headers:{Authorization:auth}, credentials:'omit', cache:'no-store',
      redirect:'error', signal:controller.signal
    })
    status = response.status
    if (status === 200 && !response.redirected) {
      // /me contains only user.id, user.email and expiresAt. Bound even decoded bytes.
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > 4096) throw unavailable()
        chunks.push(chunk)
      }
      profile = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } else await response.body?.cancel()
  } catch {
    // Do not surface exception details, response bodies or credentials.
    throw unavailable()
  } finally { clearTimeout(timer) }
  if (status === 401) throw unauthorized()
  if (status === 403) throw problem(403,'forbidden')
  if (status === 429) throw problem(429,'rate_limited',5)
  const {user,expiresAt} = profile ?? {}
  const until = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN
  if (typeof user?.id !== 'string' || !user.id || typeof user.email !== 'string' ||
      !Number.isFinite(until) || new Date(until).toISOString() !== expiresAt) throw unavailable()
  return {user,until}
}

export function createManagerAuth(env=process.env, fetcher=globalThis.fetch) {
  if (env.QUALITY_ENV !== 'dev' && fetcher !== globalThis.fetch)
    throw Error('Custom manager fetch is restricted to dev')
  const admins = new Set((env.QUALITY_MANAGER_ADMINS ?? '').split(',')
    .map(value => digest(value.trim().toLowerCase())).filter(hash => superAdmins.has(hash)))
  const keyHash = env.QUALITY_MANAGER_KEY_SHA256
  if (keyHash !== undefined && (typeof keyHash !== 'string' || !/^[a-f0-9]{64}$/.test(keyHash)))
    throw Error('Invalid QUALITY_MANAGER_KEY_SHA256')
  if (![undefined,'0','1'].includes(env.QUALITY_MANAGER_KEY_DIAGNOSTICS) ||
      (!keyHash && env.QUALITY_MANAGER_KEY_DIAGNOSTICS==='1'))
    throw Error('Invalid QUALITY_MANAGER_KEY_DIAGNOSTICS')
  const personal = keyHash ? Buffer.from(keyHash,'hex') : null
  const keyPermissions = Object.freeze(env.QUALITY_MANAGER_KEY_DIAGNOSTICS==='1'
    ? ['overview','failures'] : ['overview'])
  const enabled = admins.size > 0 || !!personal
  // A service secret may also look like a Teams token. Never pass it upstream.
  const localSecrets = new Set([env.QUALITY_READ_TOKEN,env.QUALITY_TICKET_SECRET].filter(Boolean).map(digest))
  if (localSecrets.has(keyHash)) throw Error('Manager key must be independent')
  const permissions = Object.freeze(env.QUALITY_MANAGER_DIAGNOSTICS === '1'
    ? ['overview','failures'] : ['overview'])
  const secret = randomBytes(32)
  const sessions = new Map(), grants = new Map(), pending = new Map()
  const rate = new Buckets()

  function drop(session) {
    sessions.delete(session.key)
    grants.delete(session.grant.access_token)
  }

  async function issue(auth, key, now) {
    const started = Date.now()
    const {user,until} = await identity(fetcher, auth)
    const expires = Math.min(until, now + lifetime)
    if (expires <= now + Math.max(0, Date.now() - started)) throw unauthorized()
    if (!admins.has(digest(user.email.toLowerCase()))) throw problem(403,'forbidden')
    for (const session of sessions.values()) if (session.expires <= now) drop(session)
    if (sessions.size >= maxSessions) drop(sessions.values().next().value)
    const subject = createHmac('sha256',secret).update(user.id).digest('base64url')
    const grant = Object.freeze({
      access_token:'qm1_' + randomBytes(32).toString('base64url'),
      token_type:'Bearer', expires_at:new Date(expires).toISOString(), permissions
    })
    const session = {key,subject,expires,grant}
    sessions.set(key,session)
    grants.set(grant.access_token,session)
    return grant
  }

  async function exchange(auth, now=Date.now()) {
    if (!enabled) throw unavailable()
    if (!admins.size) throw problem(403,'forbidden')
    // Match Teams lib/auth.ts generateToken(). Never forward grants or upload tickets.
    if (typeof auth !== 'string' || !/^Bearer [0-9a-f]{64}$/i.test(auth)) throw unauthorized()
    const key = digest(auth.slice(7))
    if (localSecrets.has(key) || auth.slice(7).toLowerCase()===keyHash) throw unauthorized()
    const session = sessions.get(key)
    if (session?.expires > now) return session.grant
    if (session) drop(session)
    if (pending.has(key)) return pending.get(key)
    if (pending.size >= 2) throw problem(429,'rate_limited',1)
    rate.take('teams',1,3,1,now)
    const request = issue(auth,key,now).finally(() => pending.delete(key))
    pending.set(key,request)
    return request
  }

  function verify(auth, now=Date.now()) {
    if (!enabled) throw unavailable()
    if (typeof auth !== 'string' || !/^Bearer /i.test(auth)) throw unauthorized()
    const token = auth.slice(7)
    if (/^qro1_[a-f0-9]{64}$/.test(token)) {
      if (!personal || !timingSafeEqual(createHash('sha256').update(token,'utf8').digest(),personal))
        throw unauthorized()
      // Teams subjects are base64url strings. Reserve a separate quota/cursor namespace.
      return {subject:'key:personal',permissions:keyPermissions}
    }
    const session = grants.get(token)
    if (!session) throw unauthorized()
    if (session.expires <= now) {
      drop(session)
      throw unauthorized()
    }
    return {subject:session.subject,permissions}
  }

  return {enabled,exchange,verify}
}
