# 照片验真后端部署

本文说明 `team_backend` 如何部署照片 JSON 上传授权、验真图片上传授权和验真任务编排。

## 1. 数据库

部署版本前执行：

```bash
npx prisma generate
npx prisma migrate deploy
```

迁移会创建 `PhotoVerificationTask`，并通过后续迁移增加 `verificationProgress` JSON 字段。每张照片对应一条任务，保存提交用户 `userID`、图片 URL/对象键、任务状态、识别照片码、验真结果、错误信息和阶段进度。

阶段固定按 `PHOTO_CODE → TIME → ADDRESS → PHOTO_INFO` 执行。每个阶段状态为 `PENDING`、`RUNNING`、`COMPLETED` 或 `FAILED`。任务查询接口通过 `progress.currentStage` 和 `progress.stages[]` 返回最新快照，供 iOS/Android 轮询刷新进度页。

## 2. COS 桶

生产环境在 `ap-singapore` 使用两组桶。原有 COS 配置中的 `photo_json`、`verify_images` 和旧桶名保留，旧 App 继续使用原地址。仅以下已知桶对启用迁移，其他自定义桶保持单桶读写。

| 数据 | 新写入 | 兼容读取 |
| --- | --- | --- |
| 拍摄记录和服务端复验结果 | `photocode-json-local-1330977225` | `photocode-json-1330977225` |
| 待验真图片和分享预览图 | `photocode-verify-images-local-1330977225` | `photocode-verify-images-1330977225` |

新版 App 上传加密的 `<照片码>.json`。OCR 新写入的 `<照片码>_verified.json` 与源记录使用相同的加密状态。JSON 先读新桶，仅对象不存在才查旧桶。后台和分享页按任务保存的 `imageUrl` 选择图片桶，再为 `imageObjectKey` 签名。客户端分享结果仍存数据库，不额外跑 OCR。AI Logo 和训练图片保持原路径。

### 上线顺序

1. 核实两组桶地域、授权和生命周期。新版客户端使用现有匿名上传和下载链路，OCR 匿名读取，后台使用原别名对应的凭据读取两组桶并写入新图片桶的 `verify/*`。确认 OCR 能在新 JSON 桶写入结果。不要开放全桶公共写、覆盖或删除权限。若现有权限不能满足，先解决授权再发布。不要替换整份 `TENCENT_COS_BUCKETS_JSON`。
2. 先部署支持双读的 `tp_ocr`，再部署 `team_backend`。验证旧图复验、历史分享页和管理后台。再用新版双端试拍，检查新源记录、本地跨设备验真、服务端验真、分享预览。确认均通过后再发布 App。
3. 不迁移或删除旧对象。监控两组桶的 403、404 和验真耗时。新数据产生后回滚必须保留双读能力。此次桶切换无需新增数据库迁移。

后台“验真记录”页面还会由服务端读取验真图片、原始 `<照片码>.json` 和
`<照片码>_verified.json`。因此 `team_backend` 使用的 CAM 账号需要拥有验真图片桶
`verify/*` 和照片 JSON 桶对应前缀的 `cos:GetObject` 权限。浏览器只会收到有效期
15 分钟的验真图片签名 URL；两个 JSON 由后台接口读取，不会暴露永久密钥。若 OCR
配置了 `COS_SOURCE_PREFIX` / `COS_VERIFIED_PREFIX`，`team_backend` 应配置相同值。

## 3. 环境变量

```dotenv
TENCENT_COS_SECRET_ID=后端STS签发账号SecretId
TENCENT_COS_SECRET_KEY=后端STS签发账号SecretKey
TENCENT_COS_REGION=ap-singapore
TENCENT_COS_VERIFY_IMAGE_BUCKET=photocode-verify-images-1330977225
TENCENT_COS_BUCKETS_JSON={"photo_json":{"bucket":"photocode-json-1330977225","region":"ap-singapore","allowRead":false,"allowWrite":true,"validator":"photoJson"},"verify_images":{"bucket":"photocode-verify-images-1330977225","region":"ap-singapore","allowRead":false,"allowWrite":true,"validator":"verifyImage"}}

TP_OCR_BASE_URL=http://tp-ocr:8000
TP_OCR_API_KEY=与OCR_API_KEY相同的强随机值
TP_OCR_CALLBACK_SECRET=与OCR_TASK_CALLBACK_SECRET相同的另一强随机值
```

生产环境的 `TENCENT_COS_BUCKETS_JSON` 可以同时保留已有团队图片桶配置。`photo_json` 和 `verify_images` 是客户端请求 STS 时使用的固定 alias，不要改名。

阿波罗配置 `cos_sts_enable=1` 后，新版客户端使用短期 STS；灰度期间设为 `0` 可暂时保留旧上传路径。正式发布前应确认两个新桶均已授权给 STS 账号。

## 4. 网络与接口

`team_backend` 必须能访问 `TP_OCR_BASE_URL`。OCR 必须能回调公网或内网可达的：

```text
POST /api/photoCode/verify/task/callback
X-Callback-Secret: <TP_OCR_CALLBACK_SECRET>
```

处理中回调除 `taskId`、`status=PROCESSING` 外，还包含 `stage` 和 `stageStatus`；最终成功会将四个阶段全部置为 `COMPLETED`，执行异常会将当前阶段置为 `FAILED`。

客户端接口：

- `POST /api/workgroup/cos/sts`：以 `bucketAlias=photo_json` 或 `verify_images` 获取对应短期凭证。
- `POST /api/photoCode/verify/task`：登录后提交 `{ "imageUrl": "..." }`，创建当前账户名下的任务。
- `POST /api/photoCode/verify/task/status`：登录后提交 `{ "taskID": "..." }`，仅可读取本人任务。
- `POST /api/photoCode/record`：登录后提交 `{ "photoCode": "12位照片码" }`，只读取可信 JSON 中登记的拍摄记录，不执行图片 OCR；团队和项目会结合当前账户的照片记录补全。
- `GET /s/<12位照片码>`：持链接访问的验真分享页。页面使用后端临时签名读取私有验真图片，不会把永久 COS 密钥下发到浏览器；页面带 `noindex`，不会主动进入搜索引擎索引。

验真图片 URL 必须属于配置的验真桶，且对象键必须为当前用户自己的 `verify/<userID>/...jpg`，后端会拒绝跨账户对象。

## 5. 发布检查

1. 执行 Prisma migration，并确认 `PhotoVerificationTask` 表已创建。
2. 确认两个桶的 CORS 允许 App SDK 上传，桶无需匿名读。
3. 确认 STS 返回的 `bucket/region/keyPrefix` 与请求 alias 一致。
4. 从一个登录账户提交两张照片，确认生成两条任务；一条失败不应改变另一条状态。
5. 确认成功任务保存 `resultObjectKey`，对应 COS 中存在 `code_verify.json`。
6. 确认其他账户查询该 `taskID` 返回任务不存在或无权限。
7. 打开 `/s/<照片码>`，确认私有桶图片、位置地图和元数据可见，导航按钮能打开对应坐标的 Google 地图。
