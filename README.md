# tp_team_backend

Apple 上线回调：`POST /api/webhooks/apple/stampedit` 与 `POST /api/webhooks/apple/timefix`，
将对应 Apollo 版本阈值更新为上线版本的补丁号加一。鉴权、配置和部署状态见
[Apple 上线回调文档](docs/apple-release-webhooks.md)。

登录会话不再按时间过期，`TOKEN_TTL_MS` 不再生效。为兼容现有数据库和客户端，
新会话的 `expiresAt` 返回 `9999-12-31T23:59:59.999Z`；现存旧会话在鉴权时更新为该值，
即使原到期时间已过也可继续使用，无需数据库迁移。

`/api/user/token/refresh` 校验会话后返回原 token，不创建新会话或撤销旧 token；重复或并发刷新不会改变凭证。
退出登录、删除账号以及手动删除会话仍会使凭证失效。
已被旧过期逻辑删除的会话、客户端已清除的 token 无法恢复，需要重新登录。
App 客户端如果自行检查旧 `expiresAt`，也应改为以服务端鉴权结果为准。
长期 token 具有持续访问权限，应妥善保存；泄露时需删除对应 Session 撤销。

鉴权回归测试：`node --test scripts/auth.test.cjs`。

## Logo 生成接口

`POST /api/logo/generate`：通过描述生成 PNG Logo，也支持可选 `image`（HTTP/HTTPS 图片 URL 或 PNG/JPEG/WebP Base64 Data URL）结合 `prompt` 和 `background` 生成新图；无需登录，具有公共限流。配置及调用方式见 [接口文档](docs/logo-generation-api.md)。

线上接口：`POST https://teamspace.timeprint.net/api/logo/generate`。

异步 Logo 任务：`/api/logo/jobs` 提交/查询/取消，独立 `npm run worker:logos` Worker 生成并存入私有 COS，支持 App 退出后领取；需新增数据库迁移和 COS 配置，详见 [Logo 接口文档](docs/logo-generation-api.md#durable-logo-tasks)。
