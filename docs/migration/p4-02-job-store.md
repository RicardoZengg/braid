# P4-02 · 按操作提交任务、策略和回执

基于 `3c01517` 的 `p4/job-store`。入口在 [`braid_core::store`](../../rust/crates/braid-core/src/store/mod.rs)，
复用 [P4-01 单文件事务](p4-01-state-lock.md) 与 [P1-03 错误契约](p1-03-core-contract.md)。
仅供 Rust 核心内部调用，不新增 JS 写入口、依赖、环境开关或 `unsafe`。未切换生产写入者。

## 任务和清理交接

- 传受信任的**绝对轨迹目录**，调用方准备目录及 `jobs/`。传入的预期记录是比较证据，
  不是待覆盖的新记录。锁内重读原始 JSON，以 `decode_state` 的临时副本验证，绝不持久化
  查询投影的默认字段。冲突返回 `stale_evidence / not_applied`，不重写文件。损坏记录拒写。
- `jobs::register_job(dir, root, job)` 只登记新 `running` 任务，校验或生成与
  `buildJobArtifactPaths` 一致的五条路径。已解析工作区传 `Some(root)`，历史轨迹传 `None`，
  不猜当前目录。`record_worker` 核对执行、原 worker 及恢复认领；`record_target` 按启动、
  身份补写、清理回执推进，后两者仅可从 `cleanup_pending` 进入。派发、进程探测在锁外。
- `same_execution` 比较 `id / started_at / spec_file` 和 `workflow.execution_seq ?? 1`；
  `same_worker` 加 PID、启动时间、身份的 PID、`born`、`linux_start`；`same_target_execution`
  再加目标 PID、身份（含父 PID）、启动时间、硬期限和清理的确认、后代、原因。
- `publish_result` 和 JS `finishJob` 共用 `state.lock`。先核对当前执行与目标，避免旧 worker
  覆盖复用路径，然后依次原子替换正文、`.status.json`，再核对身份、递增 `completed_seq`
  并提交 `state.json`。三次替换不是一次原子提交。正文未替换返回 `not_applied`，正文已发布
  而整体未完成返回 `unknown`，不可据此重新派发。Flow 的 `running` 记录不暴露正文；
  活 worker 不能仅凭报告唤醒等待者。退出后仍须按当前轮次走恢复判定。
- P4-03 提供计划和**原始任务快照**。`archive_jobs(dir, expected, Some(utc))` 归档，
  `None` 取消归档，返回实际更新的 ID；批次中有冲突整批不提交。
  `mark_deleted_with_pending_artifacts(dir, expected, plan)` 在锁内核对每条终态快照，移除
  任务、关联会话及轨迹级回执，同时追加 `{id, name, identity}`。本操作不删文件。只有提交
  成功后，清理方才可重查文件范围、引用和身份，执行清理；`settle_artifacts(dir, completed)`
  仅核销已处理的原计划项，保留失败项及并发追加项。崩溃后从 `pending_artifacts` 重试，
  不依赖内存队列。留存策略、工作区生命周期、宿主同步与实际清理由 P4-03 负责。

## 全局设置与独立锁

`policy_store::patch_global_config(home, "global", patch, expected_revision)` 只读写
`<home>/config.json`，不接收项目生效配置。配置锁内按 JS 原键序和规范化后的 UI 顺序重算
`routingRevision`，包括数组内对象的键序；只取 P3 路由草稿的原始全局层。稀疏变更区分
删除、`false`、`0` 和缺省。成功返回所存文件的新修订号，旧草稿不触碰配置或 `.bak`。

`reserve_session_slot` / `release_reservation` / `record_target_outcome` / `reset_routing_state`
使用 `routing-state.json.lock`。额度按 JS 会话计数，预留成功返回后才可派发；只有确认没有
启动时才补偿一次，结果不明时不得释放。会话保留 24 小时、最多 256 条，冷却最多 128 条、
每渠道最多 16 次失败，按窗口衰减，成功清零。损坏 JSON 不按空额度覆盖。

`cache_models`、`pin_target`、`register_repo_trajectory` 分别使用 `models-cache.json`、
`targets.json`、`repo-index/<commonDir 摘要前 16 位>.json` 及各自追加 `.lock` 的锁。
`jobs::note_session` 使用轨迹内 `session-notes.json` 与 **`session-notes.lock`**。不嵌套任务锁。

## 认领与对账

- 只有 `Claim.claimed == true` 才授权本次动作；重复请求返回已有回执，`claimed == false`
  且不写盘。调用者须在认领前完成可信范围、权限、配置和进程事实预检。时间戳、操作 ID、
  尝试 ID 和渠道指纹由核心执行者提供。落盘前复核当前执行和动作前置条件。
- `claim_followup` 写 `pending_followups`，与 `claim_steer` 互斥。`settle_followup` 把预留的
  child 和结算一次提交，明确未启动时传 `None`。`followup_receipts` 保留幂等记录。
  `settle_steer` 校验轨迹、执行、worker、所有者、操作和进度；原生 ACK 不明不得抢占，
  继续执行必须先验证和预留子任务。只有明确未生效的停止回执可以放行新操作。
- `claim_delivery` 以渠道、执行和 `attempt_id` 占位。仅已知失败、指纹相同且指定前次尝试
  才可补投；`settle_delivery` 只结算当前 pending 尝试，不改任务终态。DSH 经 `queue_reinject`
  写入 `pending`，`claim_reinject` 在宿主调用前改为 `unknown`，`settle_reinject` 按同一会话、
  幂等键和尝试结算。中断后不再次调用宿主。
- `claim_checkpoint` 将执行、操作与工作流快照摘要写入 `checkpoint_receipts`；
  `store_checkpoint` 核对同一快照，按阶段 key 和任务槽合并，保留扩展字段，拒绝改写审批、
  定义哈希、恢复认领或轮次。真实执行者、审批和恢复调度留给 P5/P6。

## 验证（Windows x64，Node v26.15.0，Rust 1.101.0）

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
node scripts/migration/p4-02-store-parity.mjs
```

`tests/job_store.rs` 的 16 项集成测试含 Windows 只读 `state.json` 的真实替换失败：发布失败
原状态逐字节不变，删除事务失败保留原结果且不新增清理计划。另有一个 `#[ignore]` 的
`parity_worker`，脚本通过 Cargo 返回的可执行文件调用，不走 JS 回退。隔离根在
`rust/target/tmp`，仅使用合成事实和本地文件，无外部投递。

1. JS 创建原始轨迹，Rust 读取、登记、发布，JS 再读。顶层、任务、工作流及回执扩展值保留；
   旧启动、旧报告和旧投递均被拒绝，当前尝试正常结算。
2. 正文、元数据、状态替换前依次中断，三次原 `state.json` 均不变。JS `inspectJob` 与
   `settledInState` 对存活的本轮 worker 均未提前完成，正常发布后才可读本轮结果。
3. JS 先预留 1/2 并持有路由锁，观察到两个独立 Rust 进程的候选目录后放锁；恰好一成功、
   一拒绝，JS 复读 2/2。JS 计算的全局修订号可以提交，结果与 JS 稀疏补丁相同；过期草稿
   被拒绝且原配置逐字节不变。

未验证 macOS、Linux、网络文件系统或真实宿主；不宣称多文件断电原子性。
