# 团队鉴权排查

应用仅在设置 AUTH_AUDIT_KEY_FILE 或 ERROR_LOG_FILE=/app/logs/error.log 时启用。
在宿主机 /opt/team-backend-logging/auth-audit.key 保存 32 个随机字节，权限 0600，映射为 /app/logging/auth-audit.key。
密钥与日志分开保存。换密钥后无法关联旧指纹。应用使用 HMAC-SHA256 前 128 位作为 tokenHash。

宿主机 /var/log/team-backend 目录仅限运维读取。IP、用户 ID、应用实例 ID 为原值，勿转发原始文件。
auth-401.log 记录会话鉴权失败，auth-session.log 记录 LOGIN、OBSERVED、LOGOUT、ACCOUNT_DELETED。
OBSERVED 在每个进程首次见到会话时记录，按北京时间每天重新采集。队列最多 2048 条，溢出或写入失败时检查容器的 [auth-audit] 告警。
代理提供的 IP、平台推测及客户端声明的设备信息只能作为线索。匿名可选鉴权和独立 webhook 签名不计入此报表。

将 scripts/auth-audit-report.py 安装到 /opt/team-auth-audit/report.py，宿主机每五分钟用 flock 防重入执行。
auth-report.json 汇总滚动 24 小时，时间为 UTC，按最近七天会话事件关联。只有失败前观察到撤销证据才归为 SESSION_REVOKED。
按 tokenHash 关联刷新请求、上传与动态列表，空指纹不能当作同一设备。无历史映射时 userID 为空。
auth-401.log 和 auth-session.log 每天轮转，保留七份归档。停用时移除专用定时任务并关闭日志配置或回滚应用。不要移除共享日志挂载。

401 事件优先读取 X-Platform、X-App-Version、X-App-Instance-ID 和 X-Request-Source。
旧版本回退到 User-Agent 和刷新请求体的 appInstanceID。来源只接受约定值，缺失时汇总为 unknown。
客户端字段仅用于诊断，不能参与鉴权或覆盖会话归属。按 byRequestSource 区分 home_feed、upload_reconcile、auto_retry 和 manual_retry。
