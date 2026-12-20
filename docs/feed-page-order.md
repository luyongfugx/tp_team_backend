# 动态排序分阶段上线

本次迁移不安装触发器。后端在事务内维护 TeamFeed.sortTimeMs（UTC 毫秒）。照片动态取未删除照片中最早的正时间戳，否则使用动态创建时间。相同时间按 feedID 降序。关联变更前先锁定动态，避免并发插入后升级外键共享锁导致的死锁。

## 上线顺序

1. 在独立 MySQL 8 库用业务库级权限执行迁移。设置测试专用 FEED_TEST_DATABASE_URL 后运行 `node --import tsx --test scripts/feed-order.test.mjs scripts/feed-load.test.mjs`。上传测试仅在本地 upload_test 运行。确认备份、迁移历史和可用空间。保持网关限流。
2. 在低峰窗口检查 `npm run db:migrate:status`，确认唯一待执行项为 20261220194000_feed_page_order。用一次性任务执行 `npm run db:migrate:deploy`。5 秒元数据锁超时，添加列要求 INSTANT，索引要求 INPLACE、LOCK=NONE。DDL 不能整体回滚，失败时检查实际列和索引及迁移记录，不盲目重跑。
3. 先发布写入变更，仍保留旧列表读取。确认旧进程全部退出、新增动态及关联增删均正确维护排序值。禁止在旧写入实例仍在线时开始回填。构建需执行 prisma generate。
4. 在与 MySQL 同宿主机的 Linux 环境运行 `node --import tsx scripts/backfill-feed-order.ts` 检查待回填量。确认 DATABASE_URL 和 FEED_DB_HOSTNAME（与 SELECT @@hostname 核对）后增加 `--apply`。确保 ERROR_LOG_FILE 指向可读的实时后端错误日志。脚本从每批 100 条起，每连续 20 批平稳后增加 100 条，上限 600，每个事务最多 100 条。批间至少等待 500 ms，采样包含前一批执行期间。I/O 等待达到 8%、Threads_running 达到 10 或单个事务超过 250 ms 时降到 100。I/O 等待达到 20%、Threads_running 达到 20、有行锁等待或最近 30 秒日志尾部出现上传告警或 P2024 时暂停，10 秒后重试。负载指标无效时退出。持续监控上传错误、磁盘等待及请求耗时，异常时停止脚本。可重跑，仅更新空值。
5. 确认 remaining 为 0，抽查新旧排序（同时间按新规则），检查团队、项目和仅团队查询的 EXPLAIN。再发布 app/api/feed/list/route.ts 读取变更。观察慢查询、上传延迟和连接池错误，健康后逐步放宽限流。

## 回退和边界

读取异常时回退到保留写入维护的版本，保留新增列、索引及限流。若回退到完全不维护排序值的旧写入版本，须核对并重算期间变更过的动态，已有非空值不会被回填脚本覆盖。直接修改照片时间、绕过关联维护函数或在照片软删除后未完成解除关联，都可能需要定向重算排序值。大批量移图和账号删除需关注事务时长。
