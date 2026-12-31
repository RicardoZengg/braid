# P6-01 · 两种 Flow 统一执行核心、检查点审批与双向恢复验收记录

## 交付清单

- `rust/crates/braid-core/src/lib.rs`：新增 `pub mod flow;` 导出（保持 `#![deny(unsafe_code)]`、零新增外部 crate、零 `unsafe`）。
- `rust/crates/braid-core/src/flow/`（12 个内聚模块）：
  - `mod.rs`：统一错误与核心类型导出；
  - `loader.rs`：显式路径解析、项目覆盖全局、`list` 遮蔽关系、`init` 写入范围与零副作用 `validate` 边界；
  - `schema.rs` & `functional.rs`：函数式原语统一执行核心（仅接收可序列化选项与回调标识，返回宿主动作指令并在取消/超时/父关闭后拒绝新任务与迟到结果），覆盖 `agent`/`runAgentTurn`（至多 1 次 schema 自修复且需有会话）、`synthesize`（并发上限/只读/保持成员顺序/`allowPartial` 不把全失败当成功）、`orchestrate`/`flow spawn`（roster 绑定所有者身份/仓库族/权限/白名单，越权/退出/取消/越界启动 0 次）与 `refine`（`maxRounds=0` 仍初评一次，`pass`/`blocked` 不再派修订）；
  - `staged.rs` & `scheduler.rs`：声明式 Staged DAG 校验与调度（`when`、输入引用、并行写隔离、资源池、`failFast`/`settleAll`、菱形依赖、跳过分支、乱序完成、并发池耗尽），**保留字段顺序、缺省字段省略规则与 `definitionHash` 字节兼容**（未配置 `retry` 的旧定义零漂移）；
  - `retry.rs`：有界重试（`retry.maxRounds` 严格 1–5，>1 必须设置有限任务超时；按可信上下文水位、会话可用性和策略选择继续或交接；明确区分 1 次 schema 修复、任务重试、人工 `rerun` 与产物 `repair`）；
  - `checkpoint.rs`、`runner.rs` & `approval.rs`：意图先提交再派发与中断对账、基于锁的并发单认领者恢复（启动失败仅释放自己的认领）、`approve`/`resume`/`rerun`/`cancel` 共用执行身份校验、按 `approval-evidence.mjs` 重算依赖与 `verify_gate` 新鲜度、`rerun` 只重置受影响子图并阻断旧轮次/旧回调串台；
  - `status.rs` & `trace.rs`：状态快照、trace 与任务图数据生成（JS 仅负责文本/Mermaid/界面渲染）。
- `rust/crates/braid-core/tests/flow.rs`：9 项 Rust 集成测试（覆盖 8 线程并发单认领、旧定义哈希、菱形 DAG、意图对账、审批新鲜度、子图重跑防串台及全部函数式反例），临时目录全部位于 `CARGO_TARGET_TMPDIR`。
- `scripts/migration/p6-01-flow-parity.mjs`：91 组 JS vs Rust 逐项对账与双向中断恢复脚本（临时目录位于 `rust/target/tmp`）。

## 验证结果

1. `cargo fmt --manifest-path rust/Cargo.toml --all -- --check`：通过（exit 0）。
2. `cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings`：0 warning，通过（exit 0）。
3. `cargo test --manifest-path rust/Cargo.toml --locked -p braid-core --test flow`：9 passed / 0 failed（0.22s）。
4. `node scripts/migration/p6-01-flow-parity.mjs`：
   - `{"cases":91,"hash":"08c3c6e4017f835b","claimants":"1/6","jsToRust":2,"rustToJs":2,"traceSteps":2,"artifactsEqual":true}`
   - 旧定义 `definitionHash` 与 JS 逐字节一致，并发恢复严格 `1/6` 单认领，JS→Rust 与 Rust→JS 双向中断恢复的实际子任务次数、产物内容与 trace 结构完全一致。
5. Prettier & ESLint：`scripts/migration/p6-01-flow-parity.mjs` 0 错误、格式一致。
