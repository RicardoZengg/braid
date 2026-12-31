# P5-04 · 统一派发决策、路由执行、纠偏恢复与幂等投递引擎验收记录

## 交付清单

- `rust/crates/braid-core/src/lib.rs`：新增 `pub mod dispatch;` 导出（保持 `#![deny(unsafe_code)]`、零新增外部 crate、零 `unsafe`）。
- `rust/crates/braid-core/src/dispatch/mod.rs`：定义统一受信任作用域 `Scope`、`Entry`（`Cli` / `Control` / `Flow`）、`recovery_selection` 恢复快照与权限/归属校验。
- `rust/crates/braid-core/src/dispatch/envelope.rs`：复刻 `src/envelope.mjs` 与 `src/handoff.mjs`/`src/fork.mjs` 提示封装、`raw` 透传、响应语言、脱敏裁剪与关联上下文构建。
- `rust/crates/braid-core/src/dispatch/plan.rs`：统一实现 `dispatch_send`、`continue_job`、`dispatch_restart`、`dispatch_handoff`、`dispatch_fork`：
  - 严格执行 P1-03 冻结 `continueJob` 契约：CLI 512 KiB vs 控制面 32 KiB UTF-8 上限、CLI `--last` 本地逆序匹配、控制面缺失快照/旧修订返回 `stale_evidence`、只读/受限禁提权返回 `unauthorized`、原目录消失或跨仓库拒绝；
  - 复刻 `executionExited` 退出核验：对非 `done`（`error`/`crashed`/`canceled`/`attention`）且缺 PID/未确认清理的任务拒绝恢复（`StaleEvidence`），杜绝绕过 `exit_unverified`；
  - 保留 `continued_from`/`restarted_from`/`handed_off_from`/`forked_from`/`thread_id`/`root_caller` 全部关联字段与拒绝分支。
- `rust/crates/braid-core/src/dispatch/launch.rs`：统一执行边界 `launch` 与 `dispatch_auto`（`route --execute` 显式路径）：白名单/深度/敏感信息/冷却/隔离/预算预留，仅在**已证实未启动**时释放预留，启动结果不明时保留预留等待核实（较 JS `catch` 全部回滚修正了 P0 安全缺口）。
- `rust/crates/braid-core/src/dispatch/steer.rs`：复刻 `src/steer.mjs` 与 `src/steer-runtime.mjs`：`preview_steer`（零认领）、`execute_steer`（`native`/`continue`/`cancel_continue` 与拒绝分支）及 `batch_retry`（逐项即时复核、逐项返回）：
  - 原生 ACK 必须绑定且匹配，`unknown` 绝不自动降级为 `cancel_continue`；
  - `cancel_continue` 必须在取消确认退出且 `CleanupEvidence.confirmed == true` 后才允许续问；
  - 同一 `operation_id` 重复认领查询原回执、至多续问一次，竞争不可抢占，迟到回执不触发新任务。
- `rust/crates/braid-core/src/dispatch/delivery.rs`：复刻 `src/job-callbacks.mjs` 与 `src/dsh-report-reinject.mjs`：
  - 校验本轮事件、渠道、目标指纹与 `attempt_id`；手动重投仅允许 `status == "failed" && !outcome_unknown` 且目标指纹未变；
  - 仅接收端显式开启幂等（`webhookIdempotent`）的 Webhook 才按原状态码集合（`408/429/500/502/503/504`）携带同一幂等键额外重试一次；命令回调绝不套用自动重试；
  - DSH 回注按任务、轮次、审批阶段/完成版本及目标会话去重，宿主已收但 ACK 丢失时绝不重复投递。
- `rust/crates/braid-core/tests/dispatch.rs`：16 项 Rust 集成测试（另含 1 项 `--ignored` 对账驱动 `dispatch_parity`），全部临时目录使用 `CARGO_TARGET_TMPDIR`。
- `scripts/migration/p5-04-dispatch-parity.mjs`：JS vs Rust 逐字段对账脚本（临时目录置于 `rust/target/tmp`，设置 `GIT_CEILING_DIRECTORIES` 隔离外层工作树）。

## 验证结果

1. `cargo fmt --manifest-path rust/Cargo.toml --all -- --check`：通过（exit 0）。
2. `cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings`：0 warning，通过（exit 0）。
3. `cargo test --manifest-path rust/Cargo.toml --workspace --locked`：142 passed / 0 failed（含 `dispatch.rs` 16/16 passed）。
4. `node scripts/migration/p5-04-dispatch-parity.mjs`：
   - `P5-04: 314 fields equal; route.unknown.after: JS=0 Rust=1 (P0 safety delta)`
   - `dispatch=26 steer=7 batch=true,false,true,false,false webhook=12`
   - `manual refusals=14 DSH receipts=6`
   - 特别覆盖：控制面缺 PID `error` 任务在 JS（`exit_unverified`）与 Rust（`StaleEvidence`）双端均拒绝恢复。
5. ESLint & Prettier：`scripts/migration/p5-04-dispatch-parity.mjs` 0 错误、格式一致。
