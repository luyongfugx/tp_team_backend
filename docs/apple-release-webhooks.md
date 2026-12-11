# Apple 上线后更新 Apollo

| App | 回调路径 | Apollo App | key |
| --- | --- | --- | --- |
| TimemarkEdit (6774842803) | `/api/webhooks/apple/stampedit` | stampedit | stampedit_own_watermark_min_version |
| TimeFix (6753891513) | `/api/webhooks/apple/timefix` | timeprint | timefix_other_watermark_max_version |

域名：`https://teamspace.timeprint.net`，方法：POST。
两者分别使用 `STAMPEDIT_*` / `TIMEFIX_*` 环境变量，可复用 Apple Key 和有相应授权的 Apollo Token，Webhook Secret 独立。
TimeFix Bundle ID：`com.timemarktimestampcamerafree.timefix.gpsmapcameratimemark.geotagginglocationonphoto`。

只处理 `appStoreVersionAppVersionStateUpdated` 的 `READY_FOR_DISTRIBUTION`。
审核通过但等待发布、TestFlight 和其他事件返回 200 ignored。
签名使用原始请求字节、HMAC-SHA256 和 `x-apple-signature: hmacsha256=<hex>`。
请求体上限 64 KiB；签名错误返回 401；未配置返回 503。

服务端使用 App Store Connect API 再查询版本所属 App、Bundle ID、平台和状态。
仅允许配置的 App ID、iOS，以及
`com.timestampcamerafree.gpsmapcamera.geotagginglocationonphoto.TimestampPhotoEditor.timemark`。
两个 App ID 和 Bundle ID 已通过现有 Apple Key 查询核对。

版本必须是三段数字：`3.1.6 -> 3.1.7`，`3.1.9 -> 3.1.10`。
修改并发布 `stampedit / default / application` 的
`stampedit_own_watermark_min_version`。当前 Portal 显示实际配置在 **DEV**，不要误配成 PRO。

## 环境变量和权限

变量见 `.env.example` 的 `STAMPEDIT_*` 和 `TIMEFIX_*`。私钥用 PEM，支持环境变量中的字面量 `\n`。
Apple API key 只需要能读取目标 App 的版本信息；Webhook 可在网页中单独配置。
Apollo Consumer Token 授予 `stampedit` 的 `application` Namespace、DEV 环境权限，
TimeFix 同理授权 `timeprint/application`。不要授予创建 App 或整个应用的管理权限。Apollo 授权粒度是 Namespace，无法仅授权一个 key。
若启用了编辑/发布分离，`STAMPEDIT_APOLLO_PUBLISHER` 需使用不同的有发布权限的用户。
凭据只存入部署环境或忽略的本地文件，不提交 Git。

## 幂等与异常恢复

MySQL `GET_LOCK` 配合 Prisma interactive transaction 在同一个连接上串行处理，
跨实例有效；其他并发请求返回 503。现有 MySQL 无需数据库迁移。
Apollo 已发布值大于等于目标值时不修改，防止重复回调和乱序通知降级。
如果修改成功但发布失败，重发同一通知可以继续发布已暂存的目标值。
发布后读取发布快照确认成功；确认失败返回非 2xx，重发不会重复降低版本。

发布前若发现其他 key 有未发布新增、修改或删除，或目标 key 有冲突草稿，则返回 409，
由管理员处理待发布变更后，在 Apple Webhook 的投递记录里重新发送。
修改后会再次检查。Apollo Open API 没有原子 compare-and-publish，最终检查与发布之间
仍存在人工编辑竞态，因此不要在自动上线发布期间同时编辑此 Namespace。
日志仅含事件 ID、结果/错误码，不输出 Token、私钥、请求体或完整配置。
不要假设 Apple 对失败请求一定自动重试；在 Connect 查看失败投递并重发。

## 配置与验证

1. 注入环境变量并部署后端。
2. Connect → 用户和访问 → 集成 → Webhook，选择目标 App，事件选 App 版本状态变化，
   URL 使用上方地址，Secret 与 `STAMPEDIT_APPLE_WEBHOOK_SECRET` 一致。
3. 用 Apple 的测试投递确认 2xx；它不应修改 Apollo。
4. 在真实上线后确认日志 `published` 或 `unchanged`、Apollo 发布历史及客户端配置。
   不要用伪造版本号对生产配置执行测试。

自动化测试：`node --import tsx --test scripts/apple-release.test.ts scripts/apple-release-route.test.ts`。

官方协议：
- https://developer.apple.com/documentation/appstoreconnectapi/configuring-webhook-notifications
- https://developer.apple.com/documentation/appstoreconnectapi/webhook-events
- https://github.com/apolloconfig/apollo/blob/master/docs/zh/portal/apollo-open-api-platform.md

目标 key 不存在时，在下一次真实上线事件中创建（`createIfNotExists=true`）并发布；不会为了验证而提前调整线上阈值。

## 2026-12-11 部署准备与 Apollo 修复记录

- 复用开发者账户现有 Apple API Key，已确认可读取两个 App 的版本。
- StampEdit Webhook `34678035-627f-4451-b1fb-7e0031f11957` 与
  TimeFix Webhook `d0d16227-0da9-49b9-b22a-0f067d20985f` 均已启用，并用 Apple API 回读确认。
- 两个线上 POST 回调地址目前均返回 404；用户明确要求不部署后端，因此尚未接通自动更新。
- Apollo Portal 实际版本为 2.5.1，PortalDB 缺少 2.3→2.4 迁移中的 `ConsumerToken.RateLimit`。
  已在 `43.153.203.106` 的 `apollo_portal_db` 使用 INSTANT ADD COLUMN 补齐
  `INT NOT NULL DEFAULT 0` 字段，无需重启服务。
- 修改前完整备份：服务器 `/root/apollo-backups/portal-before-ratelimit-20261211T055759Z.sql`，0600 权限。
- 已通过 Portal 成功创建 Consumer `team-backend-apple-release`，仅具有
  `stampedit/application/DEV`、`timeprint/application/DEV` 的 ModifyNamespace 和 ReleaseNamespace 四个角色。
  通过数据库回读确认角色，并使用新 Token 查询两个 Namespace 及最新发布快照，均为 HTTP 200。
- 私有待部署变量在 `.local/apple-release/server.env`（Git 忽略，0600），Apple 和 Apollo 凭据已备齐。
- StampEdit 目标配置已发布值为 `2.1.7`；TimeFix 的 `timefix_other_watermark_max_version` 在草稿和发布快照中均不存在。
  本次未创建或修改线上配置值；未来部署后，在真实上线事件中按实现自动创建目标 key。
- 后续仅在用户授权部署时，注入变量、部署后端并验证 Apple 投递。

Apollo 字段依据：[官方 2.3→2.4 PortalDB 升级脚本](https://github.com/apolloconfig/apollo/blob/master/scripts/sql/profiles/mysql-default/delta/v230-v240/apolloportaldb-v230-v240.sql)。

## 部署目标（用户指定）

仅部署到 `43.156.199.205:3000` 的 Dokploy `teamspace` 服务（application ID `BwUSQj8rPQ-E-ktGuBl7p`）。
部署分支为 `codex/apple-release-webhooks`。`43.153.203.106` 是 Apollo 数据库所在服务器，不是本次后端部署目标。
`teamspace.timeprint.net` 与 `teamspace1.timeprint.net` 的公共 DNS A 记录均已核实为 `43.156.199.205`。
两个 Apple Webhook 继续使用 `https://teamspace.timeprint.net/api/webhooks/apple/{stampedit|timefix}`。
