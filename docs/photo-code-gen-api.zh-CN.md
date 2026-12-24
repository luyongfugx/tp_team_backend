# 照片码批量领取接口

`POST https://teamspace.timeprint.net/api/photoCode/gen`

每次成功请求都会签发一批新照片码。用于拍照前批量预取，客户端可在本地库存不足时异步补充。

**现有 iOS、Android、照片上传和验真流程请继续使用 12 位。** 本次只扩展发码接口。申请 13 或 14 位前，调用方需要确认后续存储、上传、显示、识别和验真流程均支持对应长度。不要截断长码或自行补位。

## 快速调用

请求头使用 `Authorization: Bearer <登录令牌>`。提交 JSON 时使用 `Content-Type: application/json`。以下示例假设环境变量 `TOKEN` 中已有登录令牌。

**现有客户端**可以发送 `{}`，按当前配置领取 10 个 12 位码。也可以自行选择数量。

```bash
curl -X POST 'https://teamspace.timeprint.net/api/photoCode/gen' \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"count":10,"device_id":"example-device"}'
```

**指定长度**时，以下两种写法均领取 2 个 13 位码。二选一即可，分别执行会发放两批码。

```bash
curl -X POST 'https://teamspace.timeprint.net/api/photoCode/gen' \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"count":2,"length":13,"device_id":"example-device"}'
```

```bash
curl -X POST 'https://teamspace.timeprint.net/api/photoCode/gen?count=2&length=13' \
  -H "Authorization: Bearer $TOKEN" \
  -H 'device_id: example-device'
```

## 入参

| 字段 | 位置 | 规则 |
|---|---|---|
| `count` | JSON 或 URL 查询参数 | 每批数量。正整数，当前默认 10，超过配置上限时按上限发放，当前上限 100。 |
| `length` | JSON 或 URL 查询参数 | 每个照片码的字符数。仅支持 12、13、14，默认 12。也接受字符串，如 `"13"`。 |
| `device_id` | JSON 或同名请求头 | 可选设备标识。兼容 JSON 中的 `deviceId`，去除首尾空白后最多取 191 个字符。 |

`count` 和 `length` 分别以 JSON 中的同名字段优先。仅传 `length` 时使用默认批量。请求体应为 UTF-8 JSON 对象。只有在 URL 带有有效的 `count` 或 `length` 时才可以省略整个请求体。损坏的 JSON 不会回退到查询参数或默认批量。

## 成功响应

HTTP 200，以下为模拟数据。示例码未实际签发。

```json
{
  "antiFakeCodes": ["ABFIKMNOPRSTU", "9XYZABFIKMNOP"],
  "count": 2,
  "expiresAt": "2027-03-24T10:30:00.000Z",
  "validityMonths": 3
}
```

| 字段 | 含义 |
|---|---|
| `antiFakeCodes` | 实际签发的照片码数组，字符集为 `9ABFIKMNOPRSTUWXYZ`，每个码都使用本次指定的长度。 |
| `count` | 实际签发数量，等于数组长度。 |
| `expiresAt` | 整批过期时间，ISO 8601 UTC。客户端以此字段判断过期。 |
| `validityMonths` | 服务端配置的有效月数，当前默认 3。 |

服务端不额外返回 `length` 字段。照片码按字符串原样保存。建议按账号隔离库存，按需分开存储不同长度的码，避免并发重复补货。

## 异常与重试

错误响应示例（HTTP 400）为 `{"error":"照片码长度仅支持 12、13 或 14 位"}`。

| HTTP 状态 | 原因和处理 |
|---|---|
| 400 | 长度不支持、数量无效、缺少必要输入、JSON 损坏或请求体不完整。修正参数后再发起请求。 |
| 401 | 登录令牌缺失或会话无效。恢复登录后再试，避免使用失效令牌循环重试。 |
| 408 | 服务端读取请求体超时。检查网络和请求体是否完整发送。 |
| 413 | 请求体超过 16 KiB。此接口只接收发码参数，不接收图片。 |
| 499 | 服务端观测到连接断开，通常仅在日志中可见。 |
| 500 | 服务端异常或无法补齐整批照片码。可按需有限次退避重试。 |

接口不提供幂等保证。若数据库已提交后连接断开，重新请求可能发放另一批新码。客户端只使用收到的完整成功响应。

## 服务端排查

生成接口按 `requestID` 在 `performance.log` 中关联 `bodyBytes`、`codeLength`、`codeCount`、`retryCount`、`lastStage` 和 `timing`。正常批次插入成功后直接返回。只有数据库跳过重复码时，才补齐并按当前用户和批次回查，最多尝试写入 5 次。

`POST /api/photoCode/verify/task/status` 也使用相同的请求体读取保护。该接口仍传 `{"taskID":"已有的任务 ID"}`，不接受照片码代替任务 ID。无效 ID 返回 400，查无任务返回 404。详见[公开验真接口](photo-verification-public-api.md)。

`PHOTO_CODE_BODY_TIMEOUT_MS` 默认 5000 毫秒，可配置为 100～30000 毫秒。计时从应用开始读取请求体算起，不覆盖网关缓冲、鉴权和数据库执行。应结合网关日志区分应用读取超时、客户端断开和网关 502。
