# Logo 生成 API

`POST /api/logo/generate`，公开匿名接口，无需登录，也无需 Authorization 请求头。OpenAI Key 仅保存在服务端。服务端直接调用 OpenAI Images API，不需要新增 npm 依赖或数据库迁移。

线上接口：`POST https://teamspace.timeprint.net/api/logo/generate`。

本地调试地址：`POST http://localhost:3000/api/logo/generate`。

不传 `image` 时按文字生成；传 `image` 时结合参考图片和文字生成新 Logo，服务端自动调用 OpenAI `/v1/images/edits`。返回结构保持一致。

## 服务端配置

在 `.env` 或部署平台配置以下变量，重启服务后生效：

```dotenv
OPENAI_API_KEY=<服务端 OpenAI API Key>
OPENAI_LOGO_MODEL=gpt-image-2.6-flare
OPENAI_LOGO_TIMEOUT_MS=180000
```

Key 不能放入客户端、`NEXT_PUBLIC_*`、日志或版本库。模型可通过环境变量调整，但必须支持当前 PNG、透明背景和 low quality 参数。超时允许 1000–240000 毫秒，非法配置回退到 180000。部署平台、反向代理及客户端需允许至少 300 秒的请求时长；路由 `maxDuration=300` 不能覆盖代理自身的超时设置。

## 请求参数

使用 `POST`，请求头为 `Content-Type: application/json`，无需登录 token。

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `prompt` | string | 是 | 生成或修改要求，去除首尾空白后 1–4000 个字符 |
| `background` | string | 否 | `transparent`（默认，透明背景）或 `opaque`（不透明背景） |
| `size` | string | 否 | 默认 `1024x1024`（兼容老版本）；显式传 `512x512` 返回小图 |
| `image` | string / null | 否 | 单张参考图片的 HTTP/HTTPS URL 或 Base64 Data URL；省略或 `null` 表示纯文字生成 |

`image` 是一个字符串，不是对象或数组；不需要另传 `image_url` 字段。每次返回 1 张 low 质量 PNG，默认 1024×1024。只有显式传 `size: "512x512"` 时，上游生成 816×816，后端保留不透明/透明性质缩为 512×512 后返回或上传 COS。同步与异步接口均支持该参数。

## 调用示例

### 方式一：仅描述，不传图片

```bash
curl --max-time 300 https://teamspace.timeprint.net/api/logo/generate \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"为一家名叫山间咖啡的咖啡店设计简约绿色 Logo，包含山峰和咖啡杯","background":"transparent"}'
```

### 方式二：图片 URL + 描述

```bash
curl --max-time 300 https://teamspace.timeprint.net/api/logo/generate \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"保留主体结构，改为蓝金配色","background":"transparent","image":"https://example.com/reference-logo.png"}'
```

将示例 URL 换为实际可访问的图片直链，例如腾讯 COS 对象地址，而不是相册分享页或 HTML 网页。

本服务将 `image` 原样放入 OpenAI 请求的 `images[0].image_url`，由 OpenAI 下载参考图。签名 URL 的查询参数会一并保留，因此不要去掉 `?` 后面的签名和有效期参数。

### 方式三：Base64 图片 + 描述

```json
{
  "prompt": "保留参考图的山峰和咖啡杯结构，改为蓝金配色，简化线条",
  "background": "transparent",
  "image": "data:image/png;base64,<图片的完整 Base64>"
}
```

从本地 PNG 文件构造请求（将 `reference.png` 换成实际文件；JPEG/WebP 需对应修改 MIME 类型）：

```bash
python3 - <<'PYIMAGE' > /tmp/logo-edit-request.json
import base64, json
from pathlib import Path
print(json.dumps({
    "prompt": "保留参考图的主体结构，改为蓝金配色，简化线条",
    "background": "transparent",
    "image": "data:image/png;base64," + base64.b64encode(Path("reference.png").read_bytes()).decode()
}))
PYIMAGE
curl --max-time 300 https://teamspace.timeprint.net/api/logo/generate \
  -H 'Content-Type: application/json' \
  --data-binary @/tmp/logo-edit-request.json
```

## 输入限制

- `image` 省略或传 `null` 时不使用图片；空字符串报错。参考图片应为 PNG、JPEG 或 WebP。Base64 输入在本地拒绝 SVG、动画和图片数组；远程图片由 OpenAI 检查。
- Base64 图片解码后最多 5 MiB、1600 万像素，服务端检查真实格式与解码有效性。
- 图片 URL 最长 8192 个字符，不能含用户名/密码、空白或 `#` 片段。URL（含签名查询参数）原样提交给 OpenAI，由 OpenAI 下载；本后端不下载远程图片，也不向图片地址发送 API Key。链接必须可从公网直接获取图片，无需 Cookie 或额外鉴权头；可使用有效期足够长的签名链接。远程图片的大小、格式及可读性由 OpenAI 校验，Base64 的本地大小/像素校验不适用于 URL。
- 请求体必须为 JSON 对象：带图片时最多 7 MiB，不带图片时最多 32 KiB。部署网关/反向代理的请求体限制应至少为 7 MiB。
- 图片编辑还会产生图片输入 token 费用。

## 成功响应

成功返回 HTTP 200：

```json
{
  "image": {
    "base64": "iVBORw0KGgo...",
    "mimeType": "image/png",
    "width": 1024,
    "height": 1024
  },
  "model": "gpt-image-2.6-flare"
}
```

网页可将 `data:image/png;base64,` 与 `image.base64` 拼接作为图片 src；移动端可解码 Base64 保存为 PNG。接口不存储图片，也不返回永久 URL。Base64 响应可能较大，需检查部署平台响应大小限制。

### JavaScript 调用与图片展示

以下示例适用于同源网页；Node.js 客户端可将请求地址换为完整的线上 URL。跨域网页需通过自己的后端转发，当前接口未配置跨域 CORS。

```javascript
async function generateLogo(prompt, image) {
  const response = await fetch("/api/logo/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt,
      background: "transparent",
      ...(image ? { image } : {}),
    }),
  });
  const result = await response.json();
  if (!response.ok) {
    throw new Error(`${result.code}: ${result.error}`);
  }
  return `data:${result.image.mimeType};base64,${result.image.base64}`;
}

// 不传第二个参数：纯文字生成
// const src = await generateLogo("绿色咖啡店 Logo");
// 传图片直链：参考图片生成
const src = await generateLogo("保留主体结构，改为蓝金配色", "https://example.com/logo.png");
document.querySelector("#logo-preview").src = src;
```

`#logo-preview` 应为页面中已有的 `<img>` 元素。Base64 图片同样可作为第二个参数传入。

## 错误

兼容现有接口的字符串 `error`，增加稳定的 `code` 和 `retryable`；客户端应按 code 判断，不依赖中文提示。

```json
{
  "error": "图片生成服务额度不足，请联系管理员充值或调整额度",
  "code": "OPENAI_QUOTA_EXCEEDED",
  "retryable": false
}
```

| HTTP | code | 处理方式 |
| --- | --- | --- |
| 400 | INVALID_INPUT | 修改 JSON、描述或背景参数 |
| 413 | INPUT_TOO_LARGE | 缩小请求体 |
| 400 | INVALID_IMAGE | 检查图片 URL 格式、可访问性和有效期，或 Base64 图片格式、动画和像素上限 |
| 413 | IMAGE_TOO_LARGE | 将图片压缩到 5 MiB 以内 |
| 415 | INVALID_CONTENT_TYPE | 使用 application/json |
| 429 | LOGO_BUSY / LOGO_RATE_LIMITED | 等待 Retry-After 指定秒数 |
| 503 | LOGO_NOT_CONFIGURED | 管理员配置服务端 Key |
| 503 | OPENAI_QUOTA_EXCEEDED | 管理员充值或调整项目/组织额度，不应自动重试 |
| 503 | OPENAI_AUTH_ERROR | 管理员更换失效 Key |
| 503 | OPENAI_ACCESS_DENIED | 检查模型名称、权限、组织验证或区域访问限制 |
| 400 | CONTENT_REJECTED | 修改生成描述 |
| 429 | OPENAI_RATE_LIMITED | 等待 Retry-After 指定秒数 |
| 502 | OPENAI_UNAVAILABLE | 上游服务异常，可稍后重试 |
| 502 | OPENAI_REQUEST_FAILED | 管理员检查模型及参数配置 |
| 502 | OPENAI_INVALID_RESPONSE | 上游未返回有效 PNG，请人工检查 |
| 502 | OPENAI_NETWORK_ERROR | 网络失败，生成结果未知，手动决定是否重试 |
| 504 | OPENAI_TIMEOUT | 超时，生成结果未知，手动决定是否重试 |
| 499 | REQUEST_CANCELLED | 客户端取消请求 |
| 500 | INTERNAL_ERROR | 本服务内部错误 |

限流和临时上游故障还包含 `retryAfter` 秒数及 `Retry-After` 响应头。服务端不自动重试付费请求。超时、断连或取消不保证上游停止计费，客户端不要对所有失败无条件重试。本接口没有持久化任务和幂等重放，客户端应禁用重复点击。

所有匿名请求共用公共预算：单进程每分钟最多 3 次，最多 1 个进行中请求；通过请求体解析并进入生成流程的失败请求也计入窗口。不使用客户端可伪造的 IP 请求头作为限流身份。进程重启后清空，多实例部署需要网关或共享存储的全局限流/预算控制。这不是每日消费额度机制。

所有响应 `Cache-Control: no-store`。日志仅输出内部错误码和 HTTP 状态，不输出描述、图片、Key 或 OpenAI 原始错误。

## 验证

```bash
npm run test:logo
```

使用模拟 OpenAI 响应验证真实服务和匿名路由代码，无需数据库连接或 API 额度。真实生成还需部署环境具备网络连接、有效额度和模型权限。

2026-11-30 本地 HTTP 实测：纯文字、Base64 参考图和 HTTP/HTTPS URL 传参流程均已覆盖测试；其中 COS HTTPS 图片直链实测返回 HTTP 200，约 12.6 秒生成 1024×1024 PNG。本地调用 OpenAI 使用美国代理。耗时为单次记录，不代表服务时延保证；HTTP 明文 URL 的传参通过模拟测试，真实远程下载验证使用的是 HTTPS。

2026-12-11 本地修改后实测（未部署）：`gpt-image-2.6-flare` 直接请求 512×512 返回 HTTP 400，提示低于最小像素限制。改为 `quality=low`、上游 816×816，再由后端缩为 512×512；本地 HTTP 路由真实调用返回 200，耗时约 6.6 秒，透明 PNG 为 108,014 字节。同步与异步路径共享生成逻辑，COS 新结果保存尺寸元数据，历史无尺寸元数据的结果仍按 1024×1024 返回。

参考：[OpenAI 图片生成文档](https://developers.openai.com/api/docs/guides/image-generation)、[OpenAI 错误码](https://developers.openai.com/api/docs/guides/error-codes)。

图片编辑参数参考：[OpenAI Images Edit API](https://developers.openai.com/api/reference/resources/images/methods/edit)。

## Durable Logo tasks

The synchronous `/api/logo/generate` endpoint is unchanged. New clients use:

- `POST /api/logo/jobs`: the same prompt/background/image fields plus a UUID `request_id`.
- `GET /api/logo/jobs/{id}`: retrieve state; a `READY` result includes a signed COS URL,
  SHA-256, byte length, PNG MIME type and 1024×1024 dimensions by default (512×512 with explicit `size="512x512"`). Previously generated
  1024×1024 results retain their original dimensions, read from COS metadata
  (legacy objects without dimension metadata default to 1024×1024).
- `DELETE /api/logo/jobs/{id}`: cancel pending work. Cancelling an unknown ID leaves
  a bounded tombstone, so a delayed submission cannot start generating afterward.

All three routes require `X-Logo-Owner`, a randomly generated 64-character lowercase
hex token, durably saved by the installation before submission. Only its hash is
stored on the server. A different owner gets 404. IDs and normalized input hashes
provide idempotent submission: repeat the same ID/body after a lost response;
never automatically create a new ID because a response timed out.

States: `QUEUED`, `RUNNING`, `READY`, `FAILED`, `CANCELLED`, `EXPIRED`. Submitting the
job returns immediately. A separate worker generates the image even after the app
exits, writes a private PNG to `timeprint_ai_logo/jobs/{id}.png`, then publishes
its object key/hash/length. The database does **not** store generated image bytes.
Temporary GET URLs expire after 15 minutes; query the task again to refresh one.
The client downloads with a separate request (without the owner header), verifies
hash/size/dimensions, then atomically saves the result and indexes local history.

Results remain in COS for 7 days. The worker deletes only objects under this job
prefix and clears expired input/result metadata. Tombstones remain for a total
of 30 days. Already-downloaded client history is independent of cloud expiry.
Input prompts/reference images are removed from the server record after completion
or cancellation. On restart, stale worker leases recover an already-uploaded COS
object. If no result can be recovered, the task fails with `WORKER_INTERRUPTED`;
there is no automatic paid retry for an unknown provider outcome.

A database gate serializes admission and claims across replicas: 3 new tasks per
minute globally, at most 8 queued/running tasks, and one active async generation.
Legacy synchronous requests retain their existing independent limiter.

### Deployment checklist

1. Apply `20261204090000_ai_logo_jobs` using the normal Prisma migration deployment.
2. Configure `AI_LOGO_COS_BUCKET` and `AI_LOGO_COS_REGION` for a private bucket.
   Use `AI_LOGO_COS_SECRET_ID` / `AI_LOGO_COS_SECRET_KEY`, or existing
   `TENCENT_COS_SECRET_ID` / `TENCENT_COS_SECRET_KEY`. Credentials need read, write
   and delete access only to `timeprint_ai_logo/jobs/`. Do not alter bucket-wide
   permissions or unrelated objects. `OPENAI_API_KEY` and existing Logo model
   settings remain server-side.
3. Deploy the web routes. The Nixpacks start command runs
   `scripts/start-with-logo-worker.mjs`, supervising Next.js and a separate Logo
   worker process with the same database and COS configuration. A crashed worker
   restarts automatically; database leases prevent automatic paid retries.
   Alternatively, supervise `npm run worker:logos` independently.
   Allow active generation to finish during graceful shutdown (up to 300 seconds).
4. Deploy `tp_ocr`'s `logo-jobs-v1` conversation capability, then distribute the
   new iOS build. Older clients continue using the synchronous endpoint.
5. After deployment, verify one real reference-image task, app force-quit
   and reopen, renewed COS URLs, candidate confirmation, undo and cancellation.

Local checks: `npm run test:logo`, `npm run test:logo-jobs`, Prisma schema validation,
and TypeScript checking. Tests use fake database/COS/provider dependencies; they
never connect to the production database, create COS objects or bill image requests.
