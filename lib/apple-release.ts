import { createHmac, sign, timingSafeEqual } from "node:crypto"

export const CONFIG_KEY = "stampedit_own_watermark_min_version"
export const BUNDLE_ID = "com.timestampcamerafree.gpsmapcamera.geotagginglocationonphoto.TimestampPhotoEditor.timemark"
export const RELEASE_TARGETS = {
  stampedit: { prefix: "STAMPEDIT", apolloApp: "stampedit", key: CONFIG_KEY, bundleId: BUNDLE_ID },
  timefix: { prefix: "TIMEFIX", apolloApp: "timeprint", key: "timefix_other_watermark_max_version",
    bundleId: "com.timemarktimestampcamerafree.timefix.gpsmapcameratimemark.geotagginglocationonphoto" },
} as const
export type ReleaseTarget = typeof RELEASE_TARGETS[keyof typeof RELEASE_TARGETS]
export const LIVE_STATE = "READY_FOR_DISTRIBUTION"

export class ReleaseError extends Error {
  constructor(public code: string, public status = 502) { super(code) }
}

export function verifyAppleSignature(body: Buffer, signature: string | null, secret: string) {
  if (!signature || !/^hmacsha256=[a-fA-F0-9]{64}$/.test(signature)) return false
  const expected = createHmac("sha256", secret).update(body).digest()
  return timingSafeEqual(expected, Buffer.from(signature.slice(11), "hex"))
}

function versionParts(value: string): number[] {
  if (!/^\d+\.\d+\.\d+$/.test(value)) throw new ReleaseError("invalid_version", 409)
  const parts = value.split(".").map(Number)
  if (parts.some(n => !Number.isSafeInteger(n))) throw new ReleaseError("invalid_version", 409)
  return parts
}

export function nextPatchVersion(value: string) {
  const parts = versionParts(value)
  if (!Number.isSafeInteger(parts[2] + 1)) throw new ReleaseError("invalid_version", 409)
  parts[2]++
  return parts.join(".")
}

export function compareVersions(a: string, b: string) {
  const left = versionParts(a), right = versionParts(b)
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1
  return 0
}

export type ReleaseEvent = { id: string; versionId: string }
export function parseReleaseEvent(body: Buffer): ReleaseEvent | null {
  let payload
  try { payload = JSON.parse(body.toString("utf8")) } catch { throw new ReleaseError("invalid_json", 400) }
  const data = payload?.data
  if (!data || typeof data.type !== "string") throw new ReleaseError("invalid_event", 400)
  // Pings and review/TestFlight states must never change configuration.
  if (data.type !== "appStoreVersionAppVersionStateUpdated" || data.attributes?.newValue !== LIVE_STATE) return null
  const instance = data.relationships?.instance?.data
  if (typeof data.id !== "string" || !data.id || instance?.type !== "appStoreVersions" ||
      typeof instance.id !== "string" || !/^[a-zA-Z0-9-]{1,128}$/.test(instance.id)) {
    throw new ReleaseError("invalid_event", 400)
  }
  return { id: data.id, versionId: instance.id }
}

export type ReleaseConfig = {
  target: ReleaseTarget; appId: string; keyId: string; issuerId: string; privateKey: string
  portal: string; token: string; env: string; operator: string; publisher: string
}

export function releaseConfig(target: ReleaseTarget): ReleaseConfig {
  const required = (name: string) => {
    const variable = name.replace("STAMPEDIT", target.prefix)
    const value = process.env[variable]?.trim()
    if (!value) throw new ReleaseError("missing_" + variable, 503)
    return value
  }
  const portal = required("STAMPEDIT_APOLLO_PORTAL")
  const url = new URL(portal)
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new ReleaseError("invalid_apollo_portal", 503)
  }
  return {
    target, appId: required("STAMPEDIT_ASC_APP_ID"), keyId: required("STAMPEDIT_ASC_KEY_ID"),
    issuerId: required("STAMPEDIT_ASC_ISSUER_ID"),
    privateKey: required("STAMPEDIT_ASC_PRIVATE_KEY").replace(/\\n/g, "\n"),
    portal: portal.replace(/\/$/, ""), token: required("STAMPEDIT_APOLLO_TOKEN"),
    env: required("STAMPEDIT_APOLLO_ENV"), operator: required("STAMPEDIT_APOLLO_OPERATOR"),
    publisher: required("STAMPEDIT_APOLLO_PUBLISHER"),
  }
}

function appleToken(config: ReleaseConfig) {
  const now = Math.floor(Date.now() / 1000)
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  const input = encode({ alg: "ES256", kid: config.keyId, typ: "JWT" }) + "." +
    encode({ iss: config.issuerId, iat: now, exp: now + 300, aud: "appstoreconnect-v1" })
  return input + "." + sign("sha256", Buffer.from(input), {
    key: config.privateKey, dsaEncoding: "ieee-p1363",
  }).toString("base64url")
}

type Item = { key: string; value: string; comment?: string }
type Snapshot = { items: Item[]; published: Record<string, string> }
export type ReleaseDependencies = {
  version(id: string): Promise<{ appId: string; bundleId: string; platform: string; state: string; version: string }>
  snapshot(): Promise<Snapshot>
  update(value: string, comment?: string): Promise<void>
  publish(version: string): Promise<void>
}

export function releaseDependencies(config: ReleaseConfig, fetcher: typeof fetch = fetch): ReleaseDependencies {
  async function request(url: string, token: string, method = "GET", body?: object): Promise<any> {
    const response = await fetcher(url, {
      method, headers: { Authorization: token, "Content-Type": "application/json;charset=UTF-8" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000), cache: "no-store", redirect: "error",
    })
    // Never log response bodies: namespace responses may contain unrelated secrets.
    if (!response.ok) throw new ReleaseError(`upstream_${new URL(url).hostname}_${response.status}`)
    const text = await response.text()
    return text ? JSON.parse(text) : undefined
  }
  const namespace = `${config.portal}/openapi/v1/envs/${encodeURIComponent(config.env)}/apps/${config.target.apolloApp}/clusters/default/namespaces/application`
  return {
    async version(id) {
      const result = await request(`https://api.appstoreconnect.apple.com/v1/appStoreVersions/${encodeURIComponent(id)}?include=app`, `Bearer ${appleToken(config)}`)
      const data = result.data
      const appId = data.relationships?.app?.data?.id
      const app = result.included?.find((entry: any) => entry.type === "apps" && entry.id === appId)
      return { appId, bundleId: app?.attributes?.bundleId, platform: data.attributes?.platform,
        state: data.attributes?.appVersionState, version: data.attributes?.versionString }
    },
    async snapshot() {
      const [draft, release] = await Promise.all([
        request(namespace, config.token), request(namespace + "/releases/latest", config.token),
      ])
      if (!Array.isArray(draft?.items) || !release?.configurations || typeof release.configurations !== "object") {
        throw new ReleaseError("invalid_apollo_response")
      }
      return { items: draft.items, published: release.configurations }
    },
    async update(value, comment) {
      await request(namespace + "/items/" + config.target.key + "?createIfNotExists=true", config.token, "PUT", {
        key: config.target.key, value, comment: comment ?? "", dataChangeLastModifiedBy: config.operator,
        dataChangeCreatedBy: config.operator,
      })
    },
    async publish(version) {
      await request(namespace + "/releases", config.token, "POST", {
        releaseTitle: `${config.target.apolloApp} iOS ${version}`, releaseComment: `Apple live: ${version}; update ${config.target.key}`,
        releasedBy: config.publisher,
      })
    },
  }
}

function inspect(snapshot: Snapshot, desired: string, keyName: string) {
  const draft = Object.fromEntries(snapshot.items.filter(i => i.key).map(i => [i.key, i.value]))
  const current = snapshot.published[keyName]
  if (current !== undefined && compareVersions(current, desired) >= 0) return { done: true, draft }
  const keys = new Set([...Object.keys(draft), ...Object.keys(snapshot.published)])
  for (const key of keys) {
    if (key !== keyName && draft[key] !== snapshot.published[key]) {
      throw new ReleaseError("apollo_unpublished_changes", 409)
    }
  }
  if (draft[keyName] !== current && draft[keyName] !== desired) {
    throw new ReleaseError("apollo_target_has_pending_edit", 409)
  }
  return { done: false, draft }
}

// Caller must hold the shared DB lock through the complete read/update/publish sequence.
export async function processRelease(event: ReleaseEvent, appId: string, deps: ReleaseDependencies, target: ReleaseTarget = RELEASE_TARGETS.stampedit) {
  const keyName = target.key
  const version = await deps.version(event.versionId)
  if (version.appId !== appId || version.bundleId !== target.bundleId || version.platform !== "IOS") {
    return { status: "ignored", reason: "other_app_or_platform" }
  }
  if (version.state !== LIVE_STATE) return { status: "ignored", reason: "not_live" }
  const desired = nextPatchVersion(version.version)
  const snapshot = await deps.snapshot()
  const before = inspect(snapshot, desired, keyName)
  if (before.done) return { status: "unchanged", value: snapshot.published[keyName] }
  if (before.draft[keyName] !== desired) {
    await deps.update(desired, snapshot.items.find(i => i.key === keyName)?.comment)
  }
  // Recheck for edits made in Portal while the update was in flight.
  const updated = await deps.snapshot()
  const checked = inspect(updated, desired, keyName)
  if (checked.done) return { status: "unchanged", value: updated.published[keyName] }
  if (checked.draft[keyName] !== desired) throw new ReleaseError("apollo_concurrent_edit", 409)
  await deps.publish(version.version)
  const verified = await deps.snapshot()
  if (verified.published[keyName] !== desired) throw new ReleaseError("apollo_publish_not_verified")
  return { status: "published", version: version.version, value: desired }
}
