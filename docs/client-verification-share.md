# 客户端验真结果分享

仅在用户分享本地验真结果时调用 `POST /api/photoCode/verify/share`。服务端验真继续使用原有任务链接。支持游客，登录态沿用现有接口。

## 请求

使用 multipart/form-data，总计最多 1 MiB。字段 image 为 JPEG 文件，最多 800 KiB，建议使用实际参与验真的照片。字段 result 为 UTF-8 单行 JSON 文本，最多 16 KiB。下面展示一个示例，发送时压成单行。

```json
{
  "requestID": "7927f540-6a44-4645-9029-4bc27ad4f184",
  "photoCode": "ABCD12345678",
  "verified": true,
  "checks": {
    "code": true,
    "time": {"expected":"2026-12-22 08:10","recognized":"2026-12-22 08:10","verified":true},
    "address": {"expected":"示例路","recognized":"示例路","verified":true},
    "content": {"verified":true,"score":0.98,"localStatus":"NO_SIGNAL"}
  }
}
```

- 每次本地验真生成一个 UUIDv4 作为 requestID。重试沿用相同的账号状态、requestID、照片字节和结果，返回同一链接。
- photoCode 需为可查到原始拍摄记录的 12 位字母数字码。time、address 的字符串最多 512 个 UTF-16 单元，通过时不能为空。
- content.verified 可为 null，表示未检查内容。其余三项通过时总 verified 填 true，报告显示部分验真。任一项为 false 时总 verified 填 false。
- score 可选，范围 0 到 1。localStatus 可选，取 NO_SIGNAL、REVIEW、STRONG_SIGNAL、INSUFFICIENT_AREA 或 UNAVAILABLE。STRONG_SIGNAL 要求 content.verified 为 false。

## 请求签名

使用当前 Apollo 验真密钥，兼容旧照片。密钥不随请求发送。

1. X-Verification-Kid 填当前密钥编号的十进制字符串，例如 1。
2. 用 HKDF-SHA256 派生 32 字节签名密钥，输入为该编号对应的 Base64 解码后 32 字节密钥，salt 为空字节串，info 为 UTF-8 的 `timeprint/verification-share/v1`。
3. 对实际上传 JPEG 字节计算 SHA-256，转成小写十六进制 digest。
4. 对 `kid + "\n" + digest + "\n" + result` 的 UTF-8 字节计算 HMAC-SHA256。result 与表单中的文本必须逐字相同，末尾不加换行。X-Verification-Signature 填小写十六进制签名。

签名只能校验请求完整性和共享密钥持有情况，不能证明设备执行过验真。服务端只从 tp_ocr 的 /v1/photo-record 读取拍摄资料，不重复执行 OCR，不改写原始或复验 JSON。

## 返回及后台查询

成功返回 HTTP 200，直接分享 shareUrl。链接持有者可以查看报告和照片。400 表示输入、签名、图片或原始记录校验失败，500 表示服务异常，可保留原请求重试。

```json
{"taskID":"653d18c6-748d-4694-b798-501cdac52762","shareUrl":"https://h5.timeprint.net/verify/653d18c6-748d-4694-b798-501cdac52762"}
```

后台列表及详情输出 verificationSource，按服务端分配的内部主键前缀 client-share- 判断为 client，其余为 server。客户端记录详情使用本次结果快照。旧照片码链接只查询服务端任务。公开报告沿用原有样式与字段。

本地隔离测试可运行 `npx tsx --test scripts/client-verification-share.test.ts`，测试密钥、照片及存储均为测试数据。
