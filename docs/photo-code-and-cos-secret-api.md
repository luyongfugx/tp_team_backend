# Photo code and COS JSON encryption APIs

## Prefetch photo codes

[中文版发码接口说明](photo-code-gen-api.zh-CN.md)

`POST /api/photoCode/gen`

This endpoint requires the normal app login token. The requested count can be
provided in the JSON body or query string. The JSON body takes precedence.
The optional `length` parameter sets the number of characters in each code.
Use `{"count":10,"length":13}` or `?count=10&length=13` to request ten
13-character codes. Each JSON field overrides its matching query parameter.
Omit `length` for 12 characters. Only 12, 13 and 14 are accepted, including
their decimal string forms. Other lengths return HTTP 400 before any insert.
Existing mobile, upload and verification flows expect 12 characters. Only
request longer codes for consumers that explicitly support them.

Send `{}` for the default batch or supply `count` or `length` in the query without a body. Explicit counts
must be positive integers and are capped at the configured maximum. An empty
request without either parameter, malformed JSON or an incomplete body returns HTTP 400.
A successful insert returns the generated batch directly. If the database skips
a duplicate, the service fills the shortfall and reads back only that user's
batch. Issuance stops after five insert attempts or an observed disconnect.
A disconnect cannot undo an insert already committed by MySQL.

```json
{
  "count": 10,
  "device_id": "device-unique-id"
}
```

Response:

```json
{
  "antiFakeCodes": ["UEIAYC9PZWE9"],
  "count": 1,
  "expiresAt": "2026-11-27T08:00:00.000Z",
  "validityMonths": 3
}
```

Configuration:

- `PHOTO_CODE_DEFAULT_BATCH_SIZE`: default `10`.
- `PHOTO_CODE_MAX_BATCH_SIZE`: default `100`, hard-capped at `1000`.
- `PHOTO_CODE_VALIDITY_MONTHS`: default `3`, hard-capped at `120`.
- `PHOTO_CODE_BODY_TIMEOUT_MS`: defaults to 5000 ms and accepts 100–30000 ms.
  Both this endpoint and `POST /api/photoCode/verify/task/status` cap JSON at
  16 KiB (413) and apply one deadline to the entire body read (408).
  The deadline starts when the handler reads the body. It does not cover
  gateway buffering, authentication or database execution. A detected disconnect
  is logged as 499 even if the client can no longer receive a response.

The performance log includes `requestID`, `bodyBytes`, `lastStage`, per-stage
timings, and `failureReason` on request errors. Check `body_timeout`,
`body_incomplete`, `body_invalid` and `disconnected` separately. Generation logs
`retryCount` and only reports `readCodes` after a partial insert. Status queries
report `readTask`. Correlate gateway failures separately when no handler ran.

New codes use the requested length and draw characters from `9ABFIKMNOPRSTUWXYZ`.
OCR canonical groups are `0/Q/C/D→O`, `1/L→I`, `2/7→Z`, `5/3→S`,
`8→B`, `6/G→9`, `H/4→A`, and `V→Y`. New codes also exclude `J` because OCR can confuse it with `I`, `3`, `D` or `O`. Existing
issued codes and their stored identifiers are not rewritten. Codes use this uppercase-letter/digit alphabet and are persisted with a
unique database constraint, owner, optional device ID, batch ID, and expiry.

## Get the COS JSON AES secret

`POST /api/workgroup/v4/oss/secret`

Request:

```json
{
  "device_id": "device-unique-id",
  "sign": "md5(device_id + embedded sign key), lowercase hex"
}
```

`deviceId` is also accepted for compatibility with older Android clients.

Response:

```json
{
  "StatusCode": 200,
  "Secret": "configured AES secret"
}
```

Configuration:

- `COS_JSON_SIGN_KEY`: the sign key embedded in the clients.
- `COS_JSON_AES_SECRET`: an independent AES key used only to encrypt JSON; its
  UTF-8 representation must be exactly 16, 24, or 32 bytes.

The endpoint does not return a Tencent Cloud `SecretId` or `SecretKey` and does
not grant COS upload permission. Direct COS upload should use restricted,
short-lived STS credentials or another existing scoped upload mechanism.

## Get a short-lived COS upload credential

`POST /api/workgroup/v4/oss/sts`

This endpoint requires the normal app login token. The client submits the
already-generated Team Space object key:

```json
{
  "bucketKey": "team",
  "objectKey": "teamspace/US/group-id/team/2026/08/27/ios_uuid.jpg",
  "access": "write"
}
```

`access` accepts `read`, `write`, or `readwrite`. The backend resolves
`bucketKey`, verifies the configured permission and path policy, and returns an
STS credential restricted to the requested operations on that exact object.
For the `team` validator it additionally checks team membership, project, or
avatar ownership. The permanent CAM key is never returned to a client.

Configuration:

- `COS_STS_DURATION_SECONDS`: defaults to `900`, clamped to `300...129600`
  seconds (5 minutes to 36 hours). Set `COS_STS_DURATION_SECONDS=129600` for
  36-hour credentials. Tencent Cloud requires a CAM sub-account key for this
  duration; a root-account key supports at most `7200` seconds (2 hours).
- `TENCENT_COS_SECRET_ID` / `TENCENT_COS_SECRET_KEY`: server-only CAM key.
- `TENCENT_COS_BUCKETS_JSON`: map of client bucket aliases to bucket name,
  region, read/write flags, path prefixes, and optional validator.
- `TENCENT_COS_TEAM_BUCKET` / `TENCENT_COS_REGION`: backward-compatible
  single-team-bucket fallback when the JSON map is absent.

Each bucket entry may set `secretIdEnv` and `secretKeyEnv` to the names of env
variables containing a bucket/account-specific CAM key. If omitted, the global
CAM key is used.

Client rollout is controlled in Apollo's `application` namespace with
`cos_sts_enable`. Values `1` and `true` enable STS; a missing key or any other
value keeps the legacy upload credential path. Both clients temporarily accept
the older `team_space_cos_sts_enable` key as a fallback.
