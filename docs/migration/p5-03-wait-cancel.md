# P5-03 · 超时预算矩阵、单项与批量等待、取消树与信号处理

2026-12-30，`p5/wait-cancel`，基于 `c5fcad8`。在 `rust/crates/braid-core/src/lifecycle/`
中以零新增外部 crate、零 `unsafe` 实现了全部超时/等待预算策略、事件驱动单项等待与
批量等待（去重/顺序/退出码 0/2/3/4/5/早退不杀他任务）以及经身份核验的安全取消树。

## 模块划分

- `budget.rs`：精确对齐 `src/cli-args.mjs` 全部预算函数与 `DurationSpec`（`ask` 2m、
  Flow 120m、后台 `send` 默认 `none`/上限 120m、独立 `wait` 100s/`0s` 单次轮询、
  MCP `braid_wait` 20m、以及 `resolveCompositeWaitBudgetMs` 显式优先/无限等到底/有限
  +30s）。
- `wait.rs` & `batch.rs`：退出码 `0/2/3/4/5` 优先级与摘要字节上限，窗口到期不杀活
  worker，丢事件后重读权威 `state.json` 收敛，ID 去重与顺序保持，`--fail-fast` 与
  `pending_decision` 早退不篡改其他任务，区分窗口到期与 `cancel_on_signal`。
- `cancel.rs`：先核对执行轮次并登记取消（支持 Flow 后代树展开），竞态撞上同轮已提交
  终态时不重复登记；按 `braid_core::process::ProcessIdentity` 核对身份后才终止，身份
  未知/复用绝不发信号，且仅 `CleanupEvidence.confirmed == true` 才报告清理成功。

未修改 `rust/Cargo.toml`、`rust/Cargo.lock`、`braid-node/`、`src/` 或 `package.json`。

## 验证与 JS/Rust 对账

环境：Windows 11 Pro `10.0.26300` x64，`rustc 1.101.0`，Node `v26.15.0`。

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
node scripts/migration/p5-03-lifecycle-parity.mjs
```

- `cargo fmt --check`、`cargo clippy -- -D warnings`：全部通过（0 警告）。
- `cargo test --workspace --locked`：**115 项通过**（含新增 19 项 `tests/wait_cancel.rs`）。
- `node scripts/migration/p5-03-lifecycle-parity.mjs`：**45 组预算、57 组批量等待与取消树
  对账全部通过（0 差异）**。

**未验证项**：尚未与 `P5-02`/`P5-04` 合并联调及接入 `braid-node`，尚未在 macOS / Linux 验证。
