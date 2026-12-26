# Timeprint 客户端质量采集

首版只统计启动耗时、相机首帧、黑屏、最终拍照失败和最终团队上传失败。使用 Node.js 24、内置 SQLite 和本机持久卷。运行时没有第三方 npm 依赖，采集不需要 Teams 的数据库、登录、密钥或构建产物。TP Manager 可用个人只读密钥直接查询，无需登录 Teams。可选的管理员换票流程通过 HTTPS 验证 Teams 身份。生产可加验唯一的 `X-TP-Bundle-ID` 请求头。

[管理端接入、权限与保护策略](manager.md) · [TP Manager 查询契约](manager-openapi.json)

## 1　接口约定

[双端接入说明](wire.md) 和 [OpenAPI 3.1](openapi.json) 定义了 6 类当前事件和 1 类旧版兼容事件、票据、批次、逐条确认、报表和字段枚举。修改枚举后执行 `node scripts/openapi.mjs > openapi.json`，同步修改样包与客户端。

| 方法和相对路径 | 用途 | 权限 |
|---|---|---|
| GET /healthz | 就绪检查。`ok` 表示服务可响应，`enabled` 表示允许采集 | 无敏感信息 |
| POST /v2/tickets | 申请 1 小时写入票据 | 仅限项目、环境、平台和随机安装键 |
| POST /v2/batches | 1 至 50 条，压缩前后各不超过 128 KiB，支持 gzip | 写入票据 |
| GET /v1/quality/report | 汇总、机型、原因、故障明细，JSON 或 CSV | 独立的只读 Bearer 令牌 |

接口统一加上 `QUALITY_PREFIX`。容器内 `/healthz` 始终可用。写票据只证明服务器发过这个限时票据，任何客户端均可请求，不证明设备真实或用户已登录。受控测试和正式环境必须使用不同的卷和凭据。禁止将报表令牌或票据签名密钥放进 App。入口只接受 HTTPS。日志不得记录请求正文、令牌、安装键、原始 URL 或原始异常。仅在用户允许的测试构建收集。

## 2　开发与验证

在服务目录运行。使用 Node 24 且其内置 SQLite 至少 3.51.3，版本不符启动会失败。脚本只使用临时目录和回环地址。容量演练使用真实 SQLite 文件，至少预留 24 GiB 可用磁盘。

```sh
node -p 'process.versions.sqlite'
npm test
node scripts/simulate.mjs --rps 100 --seconds 30 --size 3
node scripts/simulate.mjs --rps 20 --seconds 10 --size 30
node scripts/simulate.mjs --rps 10 --seconds 10 --size 50
node scripts/profile-volume.mjs 40000
```

`simulate` 启动独立子进程，对 2 个合成安装放宽请求限流，按发包计划发 gzip，边写边查，重放换批号的事件，结束后重新打开 SQLite 校验总数。`--seconds 1800` 用于 30 分钟测试。`profile-volume` 可选 400、4000、40000、100000 个合成安装，14 天按每天 2.5 次打开、每次 2 个相机事件，Android 每次冷启动 1 条 TTID，iOS 每安装每天 1 份直方图，另加少量带诊断故障，按天、周、14 天统计，再滚动删除 1 天数据。该步骤用于测体积和查询，跳过 HTTP，仅应用在本机临时库。

本地启动空库示例，两个密钥仅保留在当前 shell，退出后另行清理临时目录。

```sh
umask 077
export QUALITY_DB_PATH="$(mktemp -d)/quality.sqlite"
export QUALITY_ENV=dev HOST=127.0.0.1 PORT=18741
export QUALITY_TICKET_SECRET="$(openssl rand -hex 32)"
export QUALITY_READ_TOKEN="$(openssl rand -hex 32)"
node server.mjs
```

## 3　采集和保留

本机 SQLite schema 2 新增 1004 和可选诊断列，只对失败行建立时间索引。空卷直接建表。旧 schema 1 只有相同环境的写进程会在启动时事务迁移，重建事件表及索引，预留旧库、临时副本和 WAL 空间。升级已有卷前先做一致性备份。旧版本服务不认识 schema 2，回退时使用旧卷快照。

1. HTTP 线程检查限流、票据、压缩大小、字段白名单和环境。每批 1 个写事务，串行写线程开启 WAL、外键、FULL 同步和小批清理，提交后才返回各条结果。写失败返回 503，整批留在手机。报表在另一个只读线程运行，同时最多 1 条查询。等待 30 秒仍未完成就返回 503，后台查询结束前不接新查询。
2. `event_id` 唯一，`(type_id,op_id)` 另设唯一约束。原始内容完全相同的重复记为 duplicate，冲突记为 rejected/conflict，保留首次记录。批号只用来匹配回执。跨进程重启或 ACK 丢失均可重放。
3. 存储型号与版本字典、毫秒时间、二进制 UUID 和固定枚举。安装键按项目域散列后保留 16 字节，读接口不返回安装键或逐条明细。需要统计正常相机打开作为分母，照片和团队上传成功不逐张采集。
4. 事件时间超过服务端时钟 120 秒拒收。发生后满 312 小时即拒收，晚到只修正原日期。发生后满 336 小时从查询隐藏，写线程每 30 秒清理 1000 条，积压时每 250 毫秒继续，下次重启继续清。过期去重键同删。空闲 SQLite 页会复用，文件不会立即变小。WAL 按检查点滚动。导出文件、临时拷贝和备份也按原始事件时间管控；还原前清过期。
5. 每 60 秒有流量时输出脱敏计数 `quality_window`。`http_ms_buckets` 的各桶上界依次为 5、10、25、50、100、200、500、1000、5000、15000 毫秒，末桶为更慢的批次，统计成功响应前的进程内耗时。关注 conflicts、retry、throttled、failed、disk_ok 和 peak_inflight。没有对接外部通知渠道。

## 4　查数与复盘

服务端只接收 UTC 毫秒区间 `[from,to)`，默认过去 24 小时。支持 `platform`、`version`、`build`、`model`、`os_version`、`path` 精确筛选。`scope` 缺省为 ready，授权、引导遮挡样本用 prompt，查全量用 all。`path` 只适合预览事件，查启动、拍照、上传时不传。分页 `limit` 默认 100、最大 500，`offset` 从 0 开始，每次请求用同一个 SQLite 快照。`format=csv` 返回当页和 `X-Total-Count`。

| view | 关键口径 |
|---|---|
| summary.android_cold_ttid | Android 15 及以上系统冷启动首次显示，报告样本数、均值、P50、P90，单位为毫秒。旧系统未覆盖 |
| summary.ios_first_draw | Apple 系统首次绘制，按报告结束时间归档，samples 为桶内启动次数之和。avg_ms_range、p50_ms_range、p90_ms_range 各用上下界计算。无数据为 null。每日分布有交付延迟 |
| summary.camera_frame | 原 1102 口径不变，按单次有效首帧耗时聚合。与操作系统启动数据独立 |
| failures | 按失败发生时间倒序，每页最多 100 条。可用 type_id 限定 1103、1105、1202、1503。仅此视图允许该筛选。diag 为空表示旧记录或缺少现场。不返回安装键、事件或操作 ID |
| summary.camera | opens 为按时出帧和首帧超时。affected 为首帧超时或随后断流的去重打开次数。black_rate 为 affected / opens，范围 0 至 1。无分母返回 null。提前明确打开失败单列 open_failures。未配对断流单列 unpaired_stalls |
| models | 所有受影响机型及未配对断流，细到系统、构建、渲染路径、分母、次数、受影响安装数、最后时间。不能跨行相加安装数 |
| reasons | type_id、state、error_code、stage、raw_code、次数和安装数。share 是同类事件同状态内部的原因占比。拍照和上传仅有失败次数，缺少计算整体失败率的分母 |

启动趋势按平台、系统、版本和构建分别比较。iOS 区间仅表示原始直方图允许的数值范围。新版复盘脚本分别输出 Android P90 差值和 iOS P90 差值区间。两平台不混排。app_ready 只为旧查询保留，复盘脚本不再输出该旧口径。系统启动覆盖的安装和相机直达启动样本并不完全相同。

排查单次失败和相似故障见 [诊断导出](diagnose.md)。使用 `node scripts/diagnose.mjs --limit 100` 生成供 Copilot 读取的脱敏故障分组和步骤证据。报表按故障时刻过滤。黑屏率按相机打开时刻归属，跨日时明细和汇总可落在不同日期。写票据无权读取明细。

先在可信环境提供 `QUALITY_BASE_URL` 和只读 `QUALITY_READ_TOKEN`。下列命令输出 JSON，默认北京时间昨天和上周同日，支持指定日期及连续 7 天。时间窗因滚动保留或当天未结束而不完整时，`complete_windows=false` 且省略差值计算。按需查询，不创建常驻任务。

```sh
node scripts/review.mjs
node scripts/review.mjs --date 2026-12-25 --days 1 --platform android --scope all
node scripts/review.mjs --days 7 --platform ios
```

## 5　独立部署

使用独立应用和单独的本地卷。原 Teams 应用、仓库根启动器、Prisma、MySQL、域名根路径和 Logo Worker 都保持现状。优先用仅含当前目录运行文件的 ZIP 作为独立应用来源，关闭代码推送触发。核实实际面板版本、目标节点和挂载后再操作。参考 [Dokploy 源码提供方式](https://docs.dokploy.com/docs/core/providers)、[Dockerfile 构建](https://docs.dokploy.com/docs/core/applications/build-type) 和 [资源与卷](https://docs.dokploy.com/docs/core/applications/advanced)。

1. 最小包的构建根为 `/`，Dockerfile 为 `Dockerfile`，上下文为 `.`。整库构建时只取 `services/client-quality` 上下文。容器内部端口 8080，单副本，更新时先停旧统计副本。限制 1 vCPU、512 MiB。使用本机非网络卷，挂到 `/data`，UID 1000 可写，确认重建后仍指向同一节点同一持久卷。不要暴露宿主机端口。
2. 全新独立卷可设 `QUALITY_VOLUME_SECRETS=1`，完全移除 `QUALITY_TICKET_SECRET` 和 `QUALITY_READ_TOKEN` 两个环境变量。首次启动在 SQLite 同目录独占创建 `.client-quality-secrets-v1`，内含 2 个独立的 32 字节随机密钥，权限为 0600。目录仅允许所有者写入，容器内以同一 UID 启动。文件绑定环境和数据库文件名，重启复用。已有数据库缺少此文件、混用环境、链接、内容异常或权限不符会拒绝启动。备份和恢复时请连同密钥文件一起保护，切勿打印文件或将其打入镜像。容器内受控报表脚本可从 `/app/access.mjs` 导入 `volumeReadToken()`，只在进程内构造本机请求头，禁止输出、转发或写入环境变量。原有显式配置方式保持可用，关闭卷模式后单独提供 2 个不同的高熵密钥，各至少 32 个可打印 ASCII 字符。不要复用业务凭证。测试卷设置 `QUALITY_ENV=staging`，`QUALITY_DB_PATH=/data/quality.sqlite`。正式环境须使用独立卷。
3. 测试包预期 HTTPS 基址为 `https://teamspace.timeprint.net/client-quality`。新增路由只匹配此主机的 `/client-quality/` 子路径并保留前缀，设置 `QUALITY_PREFIX=/client-quality`。若网关已剥离前缀，变量留空。不得抢占根路由。若能单独配置访问范围，将报表限制在内部可信来源。只在反代覆盖或正确追加客户端 IP 且容器无法被直接访问时开启 `QUALITY_TRUST_PROXY=1`。
4. 先看 `/healthz` 与 `/client-quality/healthz`，确认 `ok` 和 `enabled` 均为 true。在隔离 staging 运行 `node scripts/check-staging.mjs`。该命令要求设置 `QUALITY_ENV=staging`、`QUALITY_BASE_URL`。在可信环境另提供 `QUALITY_READ_TOKEN` 才能核对 4 项报表。合成数据按 `version=quality-check` 和随机 build 隔离。检查回执和报表，重启新服务后用相同 build 复查持久性，再用两台 QA 设备测试。禁止在现网执行容量脚本或故障注入。
5. 初始默认每秒 100 个批次、突发 150，每安装每秒 1 包、突发 4 包，整机每秒 1000 个事件，超过 5 分钟的补报另限 200 条/秒。可配置 `QUALITY_RATE_RPS`、`QUALITY_BURST`、`QUALITY_INSTALL_RPS`、`QUALITY_EVENT_EPS`、`QUALITY_HISTORY_EPS`、`QUALITY_QUEUE_MAX`（默认 64）。队列满、限流及容量保护返回 429 或 503 与 Retry-After，历史超额单条返回 retry。
6. 默认单库主文件上限 6144 MiB，`QUALITY_DB_MAX_MIB` 可调。dev 以外默认预留 20480 MiB，`QUALITY_DISK_RESERVE_MIB` 可调，15 秒检查一次。低于预留只停采集，保留报表。`QUALITY_PAUSED=1` 可在新统计进程启动时暂停采集。主文件上限不包括 WAL、临时文件、导出和日志。
7. 若 Teams 上传 P95 持续 10 分钟高出对照 10%、可用内存不足 2 GiB、空间跌破预留或发现写入重复、确认后丢数，立即停止扩大范围，先关闭新服务入口，必要时只停止新应用，保留持久卷。核对原服务健康、路由和部署记录。测试结束不自动开放正式流量。

单机卷不提供容灾。未配置备份时卷损坏会丢失已确认事件。SQLite 复制应采用一致性备份，不直接热拷贝单个数据库文件。
