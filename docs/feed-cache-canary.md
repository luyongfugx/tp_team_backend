# 动态首页缓存与性能记录

## 日志

performance.log 与 ERROR_LOG_FILE 同目录，逐行 JSON。6 条 POST 路由记录应用内耗时，单位毫秒，不含网关和响应传输。失败、业务错误或不低于 500 ms 的请求全量记录，其他请求采样 5%。汇总分布时每条权重为 1/sampleRate。parallel 是 group/home 内部并行子项，不能与 photoQueries 累加。feedDetails 包含关联照片、评论、点赞和创建人加载。性能日志保留原始团队和项目 ID，限制为运维可读。禁用可设置 PERFORMANCE_LOG_ENABLED=0。异步队列上限 1 MiB，磁盘或队列异常会丢弃记录并限频报警。

## 开关与范围

仅对通过鉴权的第 1 页、20 条的动态列表生效。读取和授权仍需主库，Redis 只存短期有序 ID 和总数，详情、个人字段实时查询。任何修改列表排序、总数、项目或可见性的写入，都必须在同一事务内调用 bumpFeedRevision。直接 SQL 修复、回滚到不维护版本号的写入端前必须停读，恢复后换 namespace。

从 ERROR_LOG_FILE 同目录原子替换 feed-cache.json。文件缺失、格式错误或 percent 超出 0～10 时使用原查询。删除该文件可立即停止新请求查缓存，无需重启。命中时每个请求读取一次 MySQL 版本，未命中会再查版本再决定是否写回。版本有变化时放弃填充。配置示例：

```json
{"mode":"shadow","percent":0,"namespace":"release1"}
```

shadow 用真实主库结果返回，记录同版本 match、mismatch 和未命中。出现 mismatch 后该进程停读，排查前关闭开关。canary 将 SHA256(groupID) 前 32 位无符号整数对 100 取余，小于 percent 的团队启用，其余 control 直查主库。比例是分桶概率，并非固定请求量。feed-cache.log 每条符合条件的请求有独立事件，与采样性能日志按 requestID 关联。所有数据日志每日轮转，保留 7 份归档。

## 运行环境

独立 Redis Swarm 服务 tp-feed-cache，专用内部网络 tp-feed-private，不发布端口。Redis 只允许指定前缀，凭证由 Swarm Secret tp-feed-cache-password 以同名文件挂载在 /run/secrets 下。上线前后检查应用服务是否仍连接该网络并挂载 secret，尤其是 Dokploy 重建后。禁止把密码放入 Git 或日志。连接失败、命令超时或重启时回源，连续失败后暂时熔断。Redis 故障时观察 unavailable、writeBypass、数据库活跃线程和上传延迟。保留网关并发保护。

上线次序为迁移、发布应用（无配置文件）、确认所有写入实例为新版本、影子比对、小范围灰度。出现差异、写锁争用、上传错误或回源风暴时先移除 feed-cache.json，再视情况回滚应用。不要清空 Redis 或在高峰删除版本表。
