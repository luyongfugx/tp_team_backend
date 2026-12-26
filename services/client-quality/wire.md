# Timeprint 质量数据上传协议 v2

服务端和双端统一使用 UTF-8 JSON，字段名区分大小写。完整请求样例见 [iOS](examples/ios.json)、[Android](examples/android.json)，响应见 [完整回执](examples/ack.json) 和 [部分回执](examples/partial-ack.json)。样例为固定时间的合成数据，实际发送应替换时间和 UUID。请求只允许下列字段，未填的可选字段省略，禁止使用 null。

## 1　申请短期写票据

向配置的独立 HTTPS 采集域发送 `POST /v2/tickets`，设置 `Content-Type: application/json`。在统计授权有效且有待发批次时申请，后续批次复用有效票据。

```json
{
  "project": "timeprint",
  "env": "staging",
  "platform": "ios",
  "install_key": "157b3cc2-8bc2-4d14-96d3-6403e6ff93dc"
}
```

- `env` 必须匹配当前服务的 `dev`、`staging` 或 `prod`，`platform` 仅 `ios` 或 `android`。
- `install_key` 是本次安装在获准后生成的随机 UUID。禁用备份。撤销授权即清除本地标识、票据及对应队列。
- 200 响应中读取 `token` 和 `expires_at`（UTC）。票据限当前环境、安装和平台写入，不能读取报表。仅用于请求头，禁止写入埋点或日志。

## 2　批量提交

向同一域发送 `POST /v2/batches`。请求头使用 `Authorization: Bearer <token>` 和 `Content-Type: application/json`。可设置 `Content-Encoding: gzip`。按照完整 JSON 解压后 UTF-8 字节数限制 128 KiB，每包 1–50 条，常规满 30 条或最老事件等满 120 秒触发。按事件拆包，原事件内容与 ID 不变。

| 批次必填字段 | 规则 |
|---|---|
| schema_version / project / source | 数字 2、字符串 timeprint、字符串 mobile |
| env | 同票据 |
| batch_id / sent_at | 本次发包的 UUID 和 UTC 时间，重组新包时更新 |
| events | 非空数组，包内 event_id 必须唯一，全部使用相同的安装和平台 |

UUID 采用 8-4-4-4-12 的十六进制文本格式，大小写都可，服务端规范为小写。时间只接受 UTC，如 `2026-12-26T10:00:00Z` 或 `2026-12-26T10:00:00.123Z`。服务端归一到毫秒。客户端按完整毫秒写入，避免秒级截断影响时间窗。

## 3　事件

| 字段 | 规则 |
|---|---|
| event_id | 每条事件的 UUID，重发不变 |
| op_id | 同一次业务操作的 UUID。1102、1103、1105 使用同一次打开的 op_id，自动恢复不变。1003 使用启动操作 ID。每张照片和团队任务各自分配独立操作 ID |
| type_id / rev | 下表数字编号，rev 固定为数字 2 |
| occurred_at | 原始发生时刻 UTC。重试和重启不延长补报时限 |
| context | 完整的事件上下文，在采集时冻结 |
| result | ok 或 fail |
| duration_ms | 非负整型毫秒，最大 259200000。1003、1102 必填，其他可选。缺失时省略 |
| error_code | fail 必填，ok 禁填。枚举见下表 |
| props | 可选对象，按事件和结果限字段 |

| 类型 | 结果及允许错误码 |
|---|---|
| 1003 | 历史首屏可交互记录，仅兼容旧队列。新客户端停止产生，不进入启动大盘 |
| 1004 | ok，系统启动指标。Android 冷启动 TTID 和 iOS MetricKit 首次绘制分平台统计 |
| 1102 | ok，冷启动直达相机至首个有效画面提交。仅 direct，允许晚于超时结果 |
| 1103 | ok 表示按时出帧。fail 仅允许 first_timeout、camera_open_failed、unknown。6 秒没有有效画面用 first_timeout，提前明确失败单列。使用 stage 补充原因 |
| 1105 | fail，正常出帧后持续 6 秒断流，仅记第一次。错误码可用 preview_stall 或下文任一相机阶段码 |
| 1202 | fail，仅拍照最终失败。capture、render、watermark、encode、storage_full、album_permission、album_write、queue_write、timeout、unknown |
| 1503 | fail，仅团队上传最终失败。file_missing、membership、auth、sts、cos、network、timeout、register、reconcile、unknown |

所有事件 `context` 的 7 个必填字段如下。不要传用户、团队、位置、图片、设备唯一号、日志、URL、请求头或错误原文。

- `install_key`、`platform` 与票据一致。
- `os_version`、`version`、`build` 各 1–40 个 ASCII 字母、数字、点、下划线、加号或短横线。传系统版本、App 版本、构建号。
- `manufacturer` 为厂商，1–64 个字符。`model` 是硬件型号代码或 Build.MODEL，1–96 个字符。允许各语种字母与数字、空格及 `._,+()#-`，去除首尾空格。取不到用 unknown。正常打开和异常都必须带型号。

`props` 只开放这些属性。

| 适用范围 | 可选字段 |
|---|---|
| 1003、1102、1103、1105 | scope 为 ready 或 prompt。已有权限且无引导遮挡用 ready，授权弹窗或引导影响样本用 prompt |
| 1102、1103、1105 | entry 为 direct、navigate、resume、switch。path 为 ios_gl、android_gl、android_stream，须与平台一致。opened_at 为同次预览开始的 UTC 时刻，不能迟于 occurred_at |
| 1004 iOS | period_start 和 buckets 必填，Android 1004 不传这两个字段 |
| 失败 | stage 为固定阶段码，raw_code 为平台数值错误码（有符号 32 位整数）。不明原因填 unknown，缺失数值省略。diag 为可选的失败现场 |

相机阶段码为 camera_busy、interrupted、init、bind、session_stopped、no_input、no_present、egl、surface、stream_stalled、unknown。1202 和 1503 的阶段码分别使用对应行的错误码集合。

### 3.1　平台系统启动

上面的两份旧队列样包仍包含 1003，供兼容性回放。新客户端统一使用 1004。以下只展示新增字段，每条记录仍需有自己的事件 ID、操作 ID、发生时间、上下文和 rev。相机首帧继续用 1102，起点和终点均保持原有定义。

- Android 15 / API 35 及以上，取同一前台冷启动 ApplicationStartInfo 的 FIRST_FRAME 与 LAUNCH 两个系统时间戳之差，纳秒转毫秒。duration_ms 必填，props 省略或为空对象。低版本或系统漏报时不使用客户端自定义计时替代。只进入 android_cold_ttid。详见 [Android TTID](https://developer.android.com/topic/performance/issues/launch-time) 和 [ApplicationStartInfo](https://developer.android.com/reference/android/app/ApplicationStartInfo)。
- iOS 使用 [Apple MetricKit 首次绘制直方图](https://developer.apple.com/documentation/metrickit/mxapplaunchmetric/histogrammedtimetofirstdraw)。报告通常延迟到达，按报告结束时刻 occurred_at 归档。仅提交同一构建、授权期完整的区间。首次绘制分布单列 ios_first_draw，不能与 Android 冷启动合并，不能绑定到一次相机打开。Apple [系统交付说明](https://developer.apple.com/documentation/metrickit/mxmetricmanager)。
- iOS 不传 duration_ms。period_start 是 UTC 开始时刻，区间大于 0 且最多 48 小时。每个桶为 [下界毫秒,上界毫秒,启动次数]，只传有样本的桶，按下界递增且不重叠，边界可相同。1–256 桶，每份最多 1,000,000 次，毫秒边界 0–259200000。重复收到同一报告须保持标识与内容不变。

```json
{
  "type_id": 1004, "rev": 2, "result": "ok",
  "occurred_at": "2026-12-26T10:00:00.000Z",
  "props": {
    "period_start": "2026-12-25T10:00:00.000Z",
    "buckets": [[100,200,2],[200,400,4],[400,800,1]]
  }
}
```

### 3.2　诊断现场

仅 1103、1105、1202、1503 的 fail 事件可带 `props.diag`。对象不能为空。原有 stage 是故障所处阶段，error_code 是客户端分类，raw_code 是可核对的数字错误码。steps 为最多 12 个实际观察到的节点，保持顺序。链路较长可只保留最后 12 步。缺失值一律省略，不按默认成功或失败补全。各字段枚举以 [OpenAPI](openapi.json) 中的 Diag1103、Diag1105、Diag1202、Diag1503 为准。

| 适用范围 | 字段 |
|---|---|
| 全部失败 | steps、network、app_state、storage、low_power、thermal、error_domain、elapsed_ms |
| 预览、拍照 | lens、mode、camera_granted |
| 预览 | input_seen、present_seen、last_input_ms、last_present_ms、recoveries |
| 拍照 | target 表示失败的保存目标 |
| 上传 | retries、http_status、file_present |

last_input_ms 和 last_present_ms 是故障时距最近输入或画面提交的毫秒数。elapsed_ms 为当前操作或本次尝试的耗时。retries 为已知重试次数。网络只记连接类型，空间只记区间。没有采集到某一步不能直接推出该步没有执行。环境仅反映故障附近的观测，不能单独证明因果关系。禁止把本地文件路径、位置、照片、团队、用户、网络名称、地址、错误原文或请求内容放入任何字段。

## 4　确认及重试

HTTP 200 时先核对 `batch_id`，再逐项匹配 `results[].event_id`，比较 UUID 时统一小写。每项有 `status`，可有 `code` 和 `retry_after_s`。只有在数据库事务成功提交之后才确认接收。

| 状态 | 手机动作 |
|---|---|
| accepted / duplicate | 删除本批对应记录。相同事件 ID 或同一类型与操作 ID 的相同内容只计 1 次 |
| rejected | 本条永久拒绝，移除正文，仅短存错误码。expired 表示已满 312 小时，clock 表示比接收端快超过 120 秒。内容冲突不能换事件 ID 覆盖旧记录 |
| retry、缺项、同条多次响应、批号不符、未知状态 | 不确认对应记录，保持原内容延迟重发，遵守更长的 retry_after_s |

- 同批过期与正常记录分开处理。13 天以发生时刻计算，达到 312 小时手机清除，服务端拒收。统计和去重保留到发生后 336 小时。
- 无法匹配的批次格式错误、无效或重复 event_id 会使整包返回 400。不要把整包当已确认，应检查封装并隔离错误数据。413 减小包重发。
- 401 在原授权范围内刷新一次票据，仍失败或 403 则暂停到凭据恢复。429/503 遵守 Retry-After。网络错误、超时和服务端暂时失败不删除待发记录。常规退避从 5 秒起逐次翻倍，加 0–20% 抖动，常规上限 900 秒。切后台或网络恢复不能绕过限流。
