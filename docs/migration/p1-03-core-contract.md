# P1-03 · 跨语言核心契约 v1

对照 [迁移计划](../rust-core-migration.md#p1-03--冻结跨语言接口)、
[v1.9.0 规格](../v1.7.3-v1.9.0-dev-spec.md#v190) 与 [P0-01](p0-01-contracts.md)。
基线是 `f3d6f1e` 的 JS 行为，分支起点 `7cf841e`。本次只冻结内部数据和调用约定。
[契约模块](../../src/core-contract.mjs) 没有 I/O、启动或重试能力，也没有接入公开入口。
下表是后续接线的约束，不代表已实现 Rust、绑定、环境开关、分页或任何新命令。
回退只撤回本次三个文件，不改轨迹。提交号用 `git log -1 -- src/core-contract.mjs` 定位。

## 谁提供什么

1. JS 校验请求来源、识别宿主及会话。`TrustedHostScope` 的 `entry` 为 `cli`、`control`
   或 `host`，`host` 是已识别宿主，`sessionId` 和 `workspace` 必须明确给字符串或 `null`。
   `null` 表示未绑定，不是全局授权。业务操作需要工作区时不能猜进程 cwd。CLI/MCP 的续问
   用 `cli`；经工作台控制动作的用 `control`；受限宿主调用的回传用 `host`。
2. `decodeRequest(text, scope, capabilities, current?)` 的 `text` 只接受四字段 JSON：
   `version`、`kind`、`operation`、对象 `payload`。可信范围作为独立参数附入请求，禁止
   从 JSON 合并或覆盖。用户提供的 cwd、路径、会话、权限只是意图。`current` 是核心在
   已授权范围内另读的当前卡片，不是客户端回传的旧卡片。只允许受信调用方注入重放事实。
3. Rust 复核仓库族、固定轨迹、对象归属、权限和身份；选择模型、解释证据、认领、执行、
   发布、脱敏与对账。JS 只做协议转换、宿主调用、展示和错误映射。沿用
   [guardrails](../../src/guardrails.mjs)：授权正文与脱敏摘要分开；错误、日志、回调、
   测试录制都不得回显原始敏感输入。编码本身不脱敏；本模块拒绝时只抛分类和生效状态。

### 握手和信封

先检查平台、架构、绑定可加载性，再读后端声明的 `{version: 1, operations: [...]}`。
`CORE_CONTRACT_VERSION` 是整数 `1`，不等于包版本、磁盘格式或工作流 `version`。
`CORE_CAPABILITIES` 是**本契约认识的全集**，不是实际后端的可用性证明。每次调用要求
请求与后端版本均严格相等、操作为 `CORE_OPERATIONS` 自有键且在对端列表、类别吻合。
同版可减能力；额外能力不自动开放；改变字段含义、效果或预算须升版并重放两端样例。
缺字段、非法 JSON 或模式混用为 `invalid_input`，未知操作、版本不符、缺能力为
`capability_unavailable`，均未生效。后端响应也须核对版本；断开或响应不可信时，
不能把可能已执行的写入当作握手失败。试点默认 JS；强制 Rust 不可用即失败；自动模式
只可在只读能力不可用时丢弃候选缓存、从权威文件重读，不能绕过输入、授权或业务拒绝。

- `QueryRequest`：`kind=query`，传对象 ID 和读取选项；重放可由测试端另附 `fixedFacts`。
  `QueryResponse` 成功为 `{version,ok:true,result,reasons,evidenceVersion}`。纯读或计划，
  不建轨迹、不扣额度、不启动命令、不隐式修复。时间线给已定域的 `eventsFile`，可给
  正整数 `maxItems`（默认 250）与 `byteOffset`（默认 0）；路径格式通过不代表可读。
- `ActionRequest`：`kind=action`，按动作给意图与预期身份、`routing_revision`、
  `recoveryRevision`、`approvalRevision` 或 `operationId`。`ActionResponse` 成功为
  `{version,ok:true,effect:'applied',result,operationId?}`。不传整份任务、函数、锁回调或
  通用写文件指令。`store.*` 仅供核心内部受限事务，不能由外部按名直调。P1 检查信封、
  时间线选项、续问和宿主事实；其他动作接入前仍需各自的字段白名单、授权及原子复核。
- `HostFactRequest`：`kind=hostFact`，`payload` 必含 `requestId,executionId,attemptId,fact`。
  `fact` 仅为 `{kind:'event',sequence,event}`、`{kind:'exit',code,signal}`（二者恰一非空）
  或 `{kind:'delivery',ack}`（`true/false/null` 分别为确认、否认、未知）。事件正文是数据，
  不能提交 `done`、`can_retry` 等裁决。核心对照原请求、会话、执行与尝试，消费或忽略。
  `HostFactResponse` 成功为 `{version,ok:true,requestId,disposition}`，取值
  `accepted/duplicate/stale`。不得跨轮重放；传输中止须释放句柄、队列和计时器。
- 三类失败均为 `{version:1,ok:false,error:{category,effect}}`。`coreError` 要求两个枚举
  独立提供。`decodeRequest` 等纯校验抛出的错误带同名属性，固定 `not_applied`。
  MCP `isError` 仍按各工具映射，stdout 仅协议；CLI 终态 `done/running/error|crashed/`
  `canceled/attention` 仍对应 `0/2/3/4/5`，不把入口错误和任务退出码混用。

## 编码与记录

UTF-8 JSON，保留已有字段拼写、数组顺序和缺省语义。`encodeCoreJson` 拒绝未经编码的
`undefined`、非有限数、不安全整数、函数等非 JSON 值。必须区分字段存在性时使用
`encodeValue/decodeValue`，不要先经过 `||` 或普通 `JSON.stringify`。六个可重放输入顺序为
未提供、`null`、`false`、`0`、空串和显式继承：

```json
[
  { "kind": "absent" },
  { "kind": "null" },
  { "kind": "value", "value": false },
  { "kind": "value", "value": 0 },
  { "kind": "value", "value": "" },
  { "kind": "value", "value": "inherit" }
]
```

- `encodeDuration/decodeDuration`：`0` → `{"kind":"ms","ms":0}`，正 `Infinity` ↔
  `{"kind":"infinite"}`。不接收 `ms:null`、负值、浮点、`NaN`、额外字段或无限分支夹带
  `ms`。这是解析后的时长，不改磁盘的 `timeout` 文本。是否允许 `none`、等待窗口、硬超时
  和收尾宽限由对应业务操作决定，不能共用一个默认值。
- `validateTimestamp`（epoch 毫秒）、`validateByteOffset`（字节，不是字符）为非负安全整数，
  `validatePid`、轮次、尝试次数为正安全整数，上界 `9007199254740991`；父 PID 可为 0。
  Rust 先检查范围再转换，不能经 `f64` 取整。磁盘时间保留 UTC ISO 字符串，校验日期往返，
  不用当前时间填空。`born`、`linux_start` 是平台身份字符串，不转为时间戳或数字。
- 执行按 `id + started_at + spec_file`，Flow 再核 `workflow.execution_seq`；worker 再核
  `pid + worker_started_at + worker_identity`；目标还比对 `target_pid/target_identity`、
  `execution_started_at/hard_deadline_at` 与清理证据。PID 单独不能授权发信号。板上的
  `trajectory_id/execution_id/recovery.revision`、渠道指纹与 `attempt_id` 都是不透明值。

### 六种记录的读法

逐字段类型和可选性以模块同名 JSDoc 为准。`decodeState(text)` 只生成读取投影：缺省
`jobs=[]`、`sessions={}`。外层文件不存在由存储层区分空仓与单任务 `not_found`；截断、
非对象、非法任务或越界身份返回 `corrupt_state`，不能静默当空仓。原始 JSON/NDJSON 始终
权威。保留外层、任务、工作流、阶段、子任务和回执的未知字段；Rust 用扩展字段表透传。
不以补过默认值的视图回写、计算旧摘要或替代原始 `recoveryRevision`。

1. **JobRecord**：必需 `id,target,status`。`cwd`、`readonly/raw/permissions`、模型和继承标记、
   `timeout/stall_timeout`、调用者与 `root_caller`、`conversation_id/thread_id`、父任务和
   `continued_from/restarted_from/handed_off_from/forked_from` 按原记录保留。进程、时间、
   `tree_cleanup`、`spec_file/events_file/progress_file/log_file/result_file`、Worktree、
   `verification/native/usage`、`workflow`、`report_reinject` 可缺；不合成会话或清理成功。
   `callback_receipts` 缺时 `[]`；读视图 `execution_seq=workflow.execution_seq ?? 1`。
   例如 `{"jobs":[{"id":"old","target":"codex","status":"done","cwd":"/ws","x":0}]}`
   保留 `x` 和 `cwd`；P0 精简 MCP 仅投影 `id,target,status,execution_seq`，不同于 CLI。
2. **WorkflowCheckpoint**：`phase` 与 `version,definition_hash,execution_seq,pools,stages,tasks,`
   `waiting_stage,waiting_stages,error`，恢复时另有认领标识与时间。阶段保留 key、依赖、审批、
   `verify_gate` 和隔离；任务槽保留阶段、目标、池、`job_id,result_ref,execution_seq,attempts`。
   缺轮次按 1；终态无待审，否则先取未批准的待审阶段，再取非空列表或旧单值并去重，
   单值为首项或 `null`。不伪造定义哈希、审批或重试默认值。首轮旧产物例外不能延用到重跑。
3. **TaskObservation**：`job_id,target,status` 加轮次、worker 检查与投递摘要。活动时有
   `live_state,phase,turn_seq,active_tool,reconnect_attempt,total_tool_calls,usage,context_window`、
   `recent_activities,touched_files,latest_text,warnings`；`last_event_at` 不等于有效进展
   `last_progress_at`。无进度为 `initializing`、空活动、空时间和提示；终态看本轮
   `result_available,result_file,collection`、`reason,failure_certainty,recovery`。可裁剪到
   最小快照，保留 `truncated` 等标记，公开 JSON 含末尾 LF 不超过 8192 字节。
4. **RoutingDecision**：`mode` 是策略，`decision` 为 `keep_local/suggest/auto_safe`。
   `scenario,caller_host,session_scope,required_isolation,routing_depth,session_budget` 与
   `recommended,candidates,excluded,matched_rules,redaction,summary` 同返。候选记录目标、
   模型、effort、隔离和理由；排除项可带 `cooled_until`。关闭路由时推荐 `null`、两个列表
   为空，未选中不臆造 `fallback/auto_safe_isolation`；预览不占额度。
5. **BoardJob**：`id,trajectory_id,execution_id,target,status,workspace_root` 加执行监视字段、
   会话匹配、父链、线程、模型、费用、进度、Worktree、Flow 与 `has_result`。缺只读标记显示
   `false`，权限缺省显示 `unrestricted`，模型、effort、会话可为 `null`；显示值不能用来授权。
   `recovery` 含 `revision,reasons,blocked,verification,delivery,latest_at`。板上
   `callback_receipts` 为本轮计数、状态和修订摘要或 `null`，不是磁盘回执数组。
6. **CallbackReceipt**：`kind=webhook/command`，`status=pending/delivered/failed/unknown`，
   保留 `event,job_id,execution_seq,parent_job_id,flow_id,flow_stage,waiting_stage,at,attempts,`
   `attempt_id,target_fingerprint,status_code,exit_code,error,outcome_unknown`。旧回执轮次为 1，
   不补尝试标识或指纹；`outcome_unknown` 即使附在 `failed` 上也不授权重投。回执失败不改终态。

## 错误类别 × 生效状态

每列是被请求动作的效果，不是进程退出码。构造器允许完整笛卡尔积；表中后两列也包括跨步骤
失败（例如先提交后读证据失败），不是说预检会产生写入。`not_applied` 也不自动授权重试。

<!-- prettier-ignore -->
| category | not_applied | applied | unknown |
| --- | --- | --- | --- |
| `invalid_input` | 改正输入 | 只修后续输入 | 核对原请求 |
| `unauthorized` | 拒绝越权 | 不重复已提交动作 | 在可信范围查证 |
| `not_found` | 缺对象 | 返回已提交引用 | 不以缺失推断未启动 |
| `corrupt_state` | 隔离坏记录 | 保留已提交证据 | 停写并对账 |
| `stale_evidence` | 刷新快照 | 不覆盖新轮次 | 按旧轮查回执 |
| `capability_unavailable` | 查握手与能力 | 不换实现再做 | 先核验原后端 |
| `execution_failed` | 确认未启动再处理 | 仅处理后续失败 | 不重发、不提前释放资源 |

## `continueJob`：两个入口，一个动作

P0 `dispatch.resume` 只映射到 `continueJob`，不另设可调用别名。以下为合成值。CLI 宿主参数
`{entry:'cli',host:'cli',sessionId:null,workspace:'/ws'}`。CLI 负责唯一提示来源、读取和
输出；原文非空、UTF-8 ≤524288 字节。指定 ID 的请求如下：

```json
{
  "version": 1,
  "kind": "action",
  "operation": "continueJob",
  "payload": { "id": "source", "prompt": " next " }
}
```

`--last --to codex` 改用 `{"last":true,"to":"codex","prompt":" next "}`。`last` 优先于
同时出现的 ID；仅在本地逆序取符合可选目标、已停止且有会话的一项。不能当普通无 ID 查询。
缺二者拒绝，指定 ID 仍按原仓库族查找。CLI 可请求 `raw,stallTimeout,explicitConfigPath`；
共用可选项 `readonly,permissions,model,effort,timeout` 不构成授权。成功启动的 CLI JSON 例：

```json
{
  "job_id": "child",
  "continued_from": "source",
  "conversation_id": "codex-thread-999",
  "target": "codex",
  "status": "running",
  "readonly": true,
  "permissions": "restricted",
  "model": null,
  "effort": null
}
```

工作台由宿主传 `{entry:'control',host:'agy',sessionId:'s1',workspace:'/ws'}`。核心另读的
当前 `BoardJob` 对应 `id=source,trajectory_id=t1,execution_id=e1,recovery.revision=r1`，
父任务只读且 `permissions=restricted`。外部请求不能带 `last` 或指定其他执行器：

```json
{
  "version": 1,
  "kind": "action",
  "operation": "continueJob",
  "payload": {
    "id": "source",
    "trajectoryId": "t1",
    "executionId": "e1",
    "recoveryRevision": "r1",
    "prompt": " next "
  }
}
```

先核身份，提示 `trim()` 得 `next`，非空且 UTF-8 ≤32768 字节。两入口均要复核清理、
会话、权限、cwd、来源身份及运行状态。只有锁内认领成功，才独占创建 spec、启动 worker、
登记新任务。一次启动只作一次投影：CLI JSON、摘要或等待按原入口选择；控制面 HTTP 200 body：

```json
{
  "ok": true,
  "job_id": "child",
  "continued_from": "source",
  "conversation_id": "codex-thread-999",
  "target": "codex",
  "status": "running"
}
```

把 `r1` 换成 `expired`、换轮或省掉快照：
`{"version":1,"ok":false,"error":{"category":"stale_evidence","effect":"not_applied"}}`。
对应控制面 `409/stale_snapshot`，不能回退按 ID 续问。父任务禁止提权对应
`unauthorized/not_applied` → 恢复入口 `409/permission_denied`；提示超限 `400`。
此前的仓库族越界、轨迹不存在仍按原入口 `400/404`。启动后断开为
`execution_failed/unknown`，按任务、执行和认领回执对账，不得切 CLI 或另一实现再次启动。

## P2–P6 操作清单

每行与 `CORE_OPERATIONS` 同名。`sync/query` 只对固定事实同步计算或做有界读取；探测、
用户代码、长 IO 在外部异步完成。`async/action` 包括等待，`async/hostFact` 只回传事实。
`yes` 只表示能用相同输入和固定事实重放；`no` 不允许自动重发，幂等回执不能替代重新授权。
`R` 为上表除 `stale_evidence` 外六类，`A` 为全部七类。取消列：

- `none`：同步调用无中途取消。`before_commit`：仅在首次提交或副作用前取消，之后必须收尾。
- `detach`：停止等待响应，不撤销认领、派发、取消或投递。`stop_wait`：释放监听，不杀目标。
- `stop_tree`：请求停止所属执行和受管后代，核验清理；不确定不能报已停止。

上限是单次结果或一页的 UTF-8 KiB（不含内部信封）。`observe` 含公共 LF，`ask` 为两流合计。
除现有明确限制外是 v1 拟定桥接预算，不得据此静默截断旧入口；大结果须按同一证据版本分块、
背压、释放资源，不能为取下一页再次执行。P2 Windows Job Object 独立实验不开放为业务调用。

<!-- prettier-ignore -->
| 操作 | 阶段 | 模式/类别 | 取消 | KiB | 重放 | 错误 |
| --- | --- | --- | --- | --- | --- | --- |
| `readJobEventTimeline` | P2 | sync/query | none | 4096 | yes | R |
| `query.status` | P3 | sync/query | none | 1024 | yes | R |
| `query.observe` | P3 | sync/query | none | 8 | yes | R |
| `query.result` | P3 | sync/query | none | 1024 | yes | A |
| `query.board` | P3 | sync/query | none | 4096 | yes | R |
| `query.detail` | P3 | sync/query | none | 8192 | yes | A |
| `query.context` | P3 | sync/query | none | 64 | yes | R |
| `query.trajectories` | P3 | sync/query | none | 1024 | yes | R |
| `query.diff` | P3 | sync/query | none | 1024 | yes | A |
| `query.export` | P3 | sync/query | none | 1024 | yes | A |
| `query.handoff` | P3 | sync/query | none | 64 | yes | A |
| `query.usage` | P3 | sync/query | none | 1024 | yes | R |
| `query.worktree` | P3 | sync/query | none | 256 | yes | A |
| `query.trace` | P3 | sync/query | none | 1024 | yes | A |
| `query.flow` | P3 | sync/query | none | 1024 | yes | A |
| `policy.effective` | P3 | sync/query | none | 1024 | yes | R |
| `policy.models` | P3 | sync/query | none | 1024 | yes | R |
| `policy.route` | P3 | sync/query | none | 256 | yes | R |
| `policy.status` | P3 | sync/query | none | 256 | yes | R |
| `policy.cooldown` | P3 | sync/query | none | 256 | yes | R |
| `workspace.plan` | P3 | sync/query | none | 256 | yes | R |
| `workspace.list` | P3 | sync/query | none | 1024 | yes | R |
| `workspace.preflight` | P3 | sync/query | none | 256 | yes | A |
| `recovery.preview` | P3 | sync/query | none | 256 | yes | A |
| `recovery.receipt` | P3 | sync/query | none | 64 | yes | A |
| `dispatch.preflight` | P3 | sync/query | none | 64 | yes | A |
| `admin.diagnose` | P3 | sync/query | none | 1024 | yes | R |
| `store.registerJob` | P4 | async/action | before_commit | 64 | no | A |
| `store.recordWorker` | P4 | async/action | before_commit | 64 | no | A |
| `store.recordTarget` | P4 | async/action | before_commit | 64 | no | A |
| `store.publishResult` | P4 | async/action | before_commit | 64 | no | A |
| `store.claimFollowup` | P4 | async/action | before_commit | 64 | no | A |
| `store.settleFollowup` | P4 | async/action | before_commit | 64 | no | A |
| `store.claimSteer` | P4 | async/action | before_commit | 64 | no | A |
| `store.settleSteer` | P4 | async/action | before_commit | 64 | no | A |
| `store.claimDelivery` | P4 | async/action | before_commit | 64 | no | A |
| `store.settleDelivery` | P4 | async/action | before_commit | 64 | no | A |
| `store.checkpoint` | P4 | async/action | before_commit | 64 | no | A |
| `store.note` | P4 | async/action | before_commit | 64 | no | A |
| `store.archive` | P4 | async/action | before_commit | 256 | no | A |
| `store.delete` | P4 | async/action | before_commit | 256 | no | A |
| `store.prune` | P4 | async/action | before_commit | 256 | no | A |
| `store.retain` | P4 | async/action | before_commit | 256 | no | A |
| `store.reconcileSessions` | P4 | async/action | before_commit | 256 | no | A |
| `workspace.create` | P4 | async/action | before_commit | 64 | no | A |
| `workspace.cleanup` | P4 | async/action | before_commit | 256 | no | A |
| `workspace.delete` | P4 | async/action | before_commit | 256 | no | A |
| `policy.init` | P4 | async/action | before_commit | 64 | no | A |
| `policy.patch` | P4 | async/action | before_commit | 256 | no | A |
| `policy.cacheModels` | P4 | async/action | before_commit | 64 | no | A |
| `policy.reserve` | P4 | async/action | before_commit | 64 | no | A |
| `policy.release` | P4 | async/action | before_commit | 64 | no | A |
| `policy.reset` | P4 | async/action | before_commit | 64 | no | A |
| `policy.recordOutcome` | P4 | async/action | before_commit | 64 | no | A |
| `admin.repair` | P4 | async/action | before_commit | 256 | no | A |
| `runtime.ask` | P5 | async/action | stop_tree | 32768 | no | A |
| `runtime.run` | P5 | async/action | stop_tree | 1024 | no | A |
| `runtime.verify` | P5 | async/action | stop_tree | 256 | no | A |
| `runtime.wait` | P5 | async/action | stop_wait | 1024 | no | A |
| `runtime.cancel` | P5 | async/action | detach | 256 | no | A |
| `runtime.watchDelivery` | P5 | async/action | stop_wait | 64 | no | A |
| `runtime.recoverExit` | P5 | async/action | before_commit | 64 | no | A |
| `dispatch.send` | P5 | async/action | detach | 64 | no | A |
| `continueJob` | P5 | async/action | detach | 64 | no | A |
| `dispatch.restart` | P5 | async/action | detach | 64 | no | A |
| `dispatch.handoff` | P5 | async/action | detach | 64 | no | A |
| `dispatch.fork` | P5 | async/action | detach | 64 | no | A |
| `dispatch.auto` | P5 | async/action | detach | 256 | no | A |
| `recovery.steer` | P5 | async/action | detach | 64 | no | A |
| `delivery.dispatch` | P5 | async/action | detach | 64 | no | A |
| `delivery.enqueue` | P5 | async/action | before_commit | 64 | no | A |
| `delivery.retry` | P5 | async/action | detach | 64 | no | A |
| `delivery.reconcile` | P5 | async/action | detach | 256 | no | A |
| `host.reportFact` | P5 | async/hostFact | before_commit | 64 | no | A |
| `flow.list` | P6 | sync/query | none | 1024 | yes | R |
| `flow.validate` | P6 | sync/query | none | 256 | yes | R |
| `flow.init` | P6 | async/action | before_commit | 64 | no | A |
| `flow.start` | P6 | async/action | detach | 64 | no | A |
| `flow.run` | P6 | async/action | stop_tree | 1024 | no | A |
| `flow.spawn` | P6 | async/action | detach | 64 | no | A |
| `flow.turn` | P6 | async/action | stop_tree | 1024 | no | A |
| `flow.synthesize` | P6 | async/action | stop_tree | 1024 | no | A |
| `flow.orchestrate` | P6 | async/action | stop_tree | 1024 | no | A |
| `flow.refine` | P6 | async/action | stop_tree | 1024 | no | A |
| `flow.repair` | P6 | async/action | before_commit | 256 | no | A |
| `flow.approve` | P6 | async/action | detach | 64 | no | A |
| `flow.resume` | P6 | async/action | detach | 64 | no | A |
| `flow.rerun` | P6 | async/action | detach | 64 | no | A |
| `flow.cancel` | P6 | async/action | detach | 256 | no | A |
| `admin.install` | P6 | async/action | detach | 256 | no | A |
| `admin.uninstall` | P6 | async/action | detach | 256 | no | A |
| `admin.check` | P6 | async/action | before_commit | 64 | no | A |
| `admin.update` | P6 | async/action | detach | 256 | no | A |
| `admin.openConfig` | P6 | async/action | detach | 64 | no | A |

## 复测（2026-12-30）

```sh
node tests/run.mjs runtime/migration-p1-core-contract.test.mjs \
  runtime/migration-p0-contracts.test.mjs
node scripts/migration/p0-contracts.mjs --verify
node --check src/core-contract.mjs
node --check tests/runtime/migration-p1-core-contract.test.mjs
git diff --check
```

本机 Windows x64、Node v26.15.0。`tests/helpers/sidebar.mjs` 在 `os.tmpdir()` 隔离工作区
和用户目录；五个目标均指向 `FAKE_FILES`，禁用更新。用真实 CLI、`dispatchContinue` 与
`executeControlAction`，检查 `state.json`、spec、worker 及假目标的 `exec resume` 计数。
拒绝场景与成功场景共享观测器，成功作为正对照。P0 回放另在两个独立临时根录制比对。

- 定向测试通过 18 项（P1 13、P0 5），0 失败、0 跳过。独立 `--verify` 两轮 10 场景，
  未解释差异 0。上表 94 行与模块逐行核对，另从 P0 表检查业务操作覆盖。
- 三个隔离成功样例（显式 ID 的 `dispatchContinue`、CLI `--last --to codex`、工作台）
  各增加一个续问、一份 spec、一个 worker 和一次假 Codex `resume`，`wait` 均返回 0。
  快照缺失、过期修订和错轮均为 409；拒绝期间派发、任务后代和新增 spec 均为 0，状态不变。
- 两份 `.mjs` 通过 `node --check`，均为 LF、最长行 100 字符。当前工作树未装开发依赖，
  直接运行 npm 静态检查找不到工具。仅在检查进程的 `PATH` 前置主工作树现有的
  `node_modules/.bin`，用 `git hash-object` 确认两边 ESLint 配置相同后，运行
  `npm run lint -- --config <主工作树>/eslint.config.mjs` 与 `npm run format:check`，
  全仓均通过。未安装或升级任何依赖。

本机无 `tsc`，项目也不声明 TypeScript。已有编译器的开发环境可选运行：

```sh
tsc --noEmit --allowJs --checkJs --target ES2022 --module NodeNext src/core-contract.mjs
```

未运行全量测试，未验证 Node 20.6、macOS、Linux、其他架构、真实宿主、在线目标、Rust 库、
Node 绑定或包回滚。P2 起必须分别在库和绑定重放并确认实际命中，不能以 JS 回退代替。
