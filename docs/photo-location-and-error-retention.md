# 长地址修复与错误日志保留

2026-12-11：`Photo.location` 的 `VARCHAR(191)` 导致 `prisma.photo.create()` 抛出 P2000。
生产 Photo 表约 174 万行、数据与索引约 4.6 GB；原计划改 TEXT 会复制大表。
最终改为 `VARCHAR(4096)`，在同结构空表验证后，通过 Prisma migration 执行
`ALGORITHM=INPLACE, LOCK=NONE`，锁等待超过 5 秒即失败，不降级为 COPY。
保留完整地址，不静默截断。超过 4096 字符仍不支持。

迁移：`20261211140000_expand_photo_location`。不得缩回 191 字符回滚。
数据库备份位于服务器 `/root/team-backend-maintenance-20261211/before-location.sql.gz`，
已验证 gzip 完整性；这不是恢复演练。该目录也保存变更前 Dokploy 应用与 Swarm 配置，含敏感信息，仅 root 可读。

## Dokploy 配置

项目 teamspace 的 Advanced → Volumes 保存两个 bind mount：

| 宿主机目录 | 容器目录 | 用途 |
| --- | --- | --- |
| `/var/log/team-backend` | `/app/logs` | 持久化错误日志 |
| `/opt/team-backend-logging` | `/app/logging` | Node 日志模块 |

宿主机模块 `/opt/team-backend-logging/error-file-logger.mjs` 来自
`scripts/error-file-logger.mjs`。更新模块后需通过 Dokploy Reload 使已运行的进程重新加载。

Environment 增加以下配置，保留其余变量：

```dotenv
ERROR_LOG_FILE=/app/logs/error.log
NODE_OPTIONS=--import=/app/logging/error-file-logger.mjs
```

如以后已有 NODE_OPTIONS，应合并选项，不覆盖已有值。模块通过全局标识避免重复安装。
仓库中的 supervisor 也预加载项目内模块，仍需 ERROR_LOG_FILE 才启用文件输出。
本次线上使用现有镜像加 Dokploy 挂载和 Node 预加载，未重建镜像、未重启 Docker、未引入新服务。
重新部署会沿用 Dokploy 保存的配置。若迁移至其他服务器，必须先建立相同宿主机路径并复制模块和轮转配置。

## 日志范围与限制

- 同时保留控制台输出和 JSON Lines 文件记录；采集 console.error、console.warn，以及带 Error 对象或 error/failed 标记的 console.log。
- 记录时间、PID、级别、错误堆栈及有限的错误元信息；不复制任意对象中的请求体、请求头或 SQL 参数。
- 对配置中的常见密钥、Bearer Token 等做脱敏；业务代码仍不应将敏感信息拼入错误字符串。
- 文件写失败只向控制台告警，不使业务请求失败。队列最多 1 MiB，超过时丢弃文件副本并告警；控制台仍保留。
- 这不是 Docker 全量 stdout/stderr 归档，不包括网关访问日志；硬退出、进程被强杀时未完成的异步文件写入可能丢失。

## 系统轮转

`/etc/logrotate.d/team-backend` 内容：

```conf
/var/log/team-backend/error.log {
    daily
    rotate 7
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
}
```

沿用服务器已启用的 logrotate.timer。保留 7 份每日历史归档和当前文件；无日志时不轮转，
不是严格的过去 168 小时。copytruncate 有短暂复制/清空窗口，不承诺零丢失。
当前文件权限 0640，目录 0750；运行用户变化时必须同步调整目录所有者。

查询示例（在服务器执行）：

```sh
tail -n 100 /var/log/team-backend/error.log
zgrep -h 'P2000' /var/log/team-backend/error.log*.gz
logrotate -d /etc/logrotate.d/team-backend
systemctl status logrotate.timer
```

## 验证

- `node --test scripts/error-file-logger.test.mjs scripts/logo-supervisor.test.mjs`
- `npx prisma validate`
- 线上原 Prisma Client 对 600 字符中文、4096 字符地址读写成功，事务回滚后原记录保持不变。
- 真实文件轮转前后写入验证；临时目录模拟 9 次轮转，确认只留 7 份历史归档。
- 通过 Dokploy 再次 Reload 替换容器后，原日志及归档仍可读，新进程可继续写入。
- 原环境变量逐项一致，镜像保持不变；网站首页 HTTP 200，上传接口无凭证返回预期 HTTP 401。
- 合成验证日志以 `[maintenance/log-retention-test]` 标识，不是业务故障。

日志回退：在 Dokploy 删除本次 ERROR_LOG_FILE 和 NODE_OPTIONS 中的 import 选项，再 Reload。
先移除预加载参数再删除模块挂载，防止 Node 启动找不到模块。保留日志目录以便查询历史。
