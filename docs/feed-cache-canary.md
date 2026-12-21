# 动态首页缓存与性能记录

## 日志

performance.log 与 ERROR_LOG_FILE 同目录，逐行 JSON。6 条 POST 路由记录应用内耗时，单位毫秒，不含网关和响应传输。失败、业务错误或不低于 500 ms 的请求全量记录，其他请求采样 5%。汇总分布时每条权重为 1/sampleRate。parallel 是 group/home 内部并行子项，不能与 photoQueries 累加。feedDetails 包含关联照片、评论、点赞和创建人加载。性能日志保留原始团队和项目 ID，限制为运维可读。禁用可设置 PERFORMANCE_LOG_ENABLED=0。异步队列上限 1 MiB，磁盘或队列异常会丢弃记录并限频报警。

## 开关与范围

仅对已鉴权的第 1 页生效，20 条和 100 条分别由 percent 和 large 控制。分页保存有序 ID 和总数。详情分层缓存由 layers 单独控制，团队权限、关联关系和版本检查仍需主库。任何修改列表排序、总数、项目或可见性的写入，都必须在同一事务内调用 bumpFeedRevision。直接 SQL 修复、回滚到不维护版本号的写入端前必须停读，恢复后换 namespace。

从 ERROR_LOG_FILE 同目录原子替换 feed-cache.json。文件缺失、格式错误或 percent 超出 0～10 时使用原查询。删除该文件可立即停止新请求查缓存，无需重启。命中时每个请求读取一次 MySQL 版本，未命中会再查版本再决定是否写回。版本有变化时放弃填充。配置示例：

```json
{"mode":"shadow","percent":0,"namespace":"release1"}
```

shadow 用真实主库结果返回，记录同版本 match、mismatch 和未命中。出现 mismatch 后该进程停读，排查前关闭开关。canary 将 SHA256(groupID) 前 32 位无符号整数对 100 取余，小于 percent 的团队启用，其余 control 直查主库。比例是分桶概率，并非固定请求量。feed-cache.log 每条符合条件的请求有独立事件，与采样性能日志按 requestID 关联。所有数据日志每日轮转，保留 7 份归档。

## 运行环境

独立 Redis Swarm 服务 tp-feed-cache，专用内部网络 tp-feed-private，不发布端口。Redis 只允许指定前缀，凭证由 Swarm Secret tp-feed-cache-password 以同名文件挂载在 /run/secrets 下。上线前后检查应用服务是否仍连接该网络并挂载 secret，尤其是 Dokploy 重建后。禁止把密码放入 Git 或日志。连接失败、命令超时或重启时回源，连续失败后暂时熔断。Redis 故障时观察 unavailable、writeBypass、数据库活跃线程和上传延迟。保留网关并发保护。

上线次序为迁移、发布应用（无配置文件）、确认所有写入实例为新版本、影子比对、小范围灰度。出现差异、写锁争用、上传错误或回源风暴时先移除 feed-cache.json，再视情况回滚应用。不要清空 Redis 或在高峰删除版本表。


## 动态过期时间

部署支持 TTL 的版本后，在现有配置中按需增加以下字段，保留其他字段。每次写入按键随机提前最多 5% 过期。单位为秒，示例值也是各层上限。

```json
{"ttl":{"page":60,"base":600,"photo":1800,"comments":300,"likes":300,"user":1800}}
```

仅接受 10 至对应上限的整数。未配置或越界的字段分别回到旧策略，分页 15～25 秒，用户 600 秒，其余 60 秒。更新只影响后续写入，未过期的键保持原 TTL。需要立即停止使用旧键时，恢复原 TTL 配置并切换从未使用过的 namespace。不要清空共享实例。修改分桶时同步检查 percent、large、layers 及 compare。

生产日志按 cohort=canary 统计命中和 bypass。详情按层汇总命中条目和总条目，分页按请求计算。分开观察数据库耗时、接口 P95 及内存。仅当写入路径维护版本时才延长 TTL。

在本地一次性数据库 upload_test 与专用 Redis 测试套接字上，设置 DATABASE_URL 与 FEED_REDIS_TEST_SOCKET 后可独立运行两个场景。回放会缩短随机测试命名空间内键的剩余寿命，勿连接业务 Redis。

```sh
FEED_TTL_REPLAY=1 node --import tsx --test scripts/feed-cache.test.mjs
FEED_LAYER_BENCH=1 node --import tsx --test scripts/feed-cache.test.mjs
```
