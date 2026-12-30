# P5-02 · 前台 `ask`、后台流式执行、超时宽限、验证与终态收集

2026-12-30，`p5/stream-worker`，基于 `c5fcad8`。在 `rust/crates/braid-core/src/worker/`
中基于 `braid_core::{process, events, store}` 以零新增外部 crate、零 `unsafe` 实现了
前台 `ask` 执行器、后台流式执行引擎、五驱动实时协议归一化、超时/停滞/收尾宽限判定、
`--verify` 验证执行与三步终态发布。

## 模块划分

- `ask.rs` & `pipes.rs`：只读前台 `ask`（默认 2m、拒绝 `none`、并发排空 stdout/stderr 且
  两流合计严格 32 MiB 上限、断管处理、硬超时与后代进程树清理确认，不创建后台任务轨迹）。
- `stream.rs` & `protocol.rs`：通过 `ManagedProcess::spawn_gated` 启动并执行登记门闩，
  实时并发消费流、写 `events.jsonl`/`progress.json` 并复用 `braid_core::events` 归一化
  状态机；覆盖五驱动重连去重、无 `final` 崩溃保留部分文本、收到 `final` 后挂起收尾宽限、
  有会话硬超时进 `attention`、取消与完成竞态、以及追加旧日志仅累计本轮交付耗用。
- `finalize.rs` & `git.rs`：记录前后 Git 基线与本轮 delta、按需执行受管 `--verify` 并记
  录验证后 HEAD/指纹/退出码（普通任务验证失败不篡改目标结论），最后经 `braid_core::store`
  按预期 worker 身份分步发布结果与终态。

未修改 `rust/Cargo.toml`、`rust/Cargo.lock`、`braid-node/`、`src/` 或 `package.json`。

## 验证与 65 组五驱动对账

环境：Windows 11 Pro `10.0.26300` x64，`rustc 1.101.0`，Node `v26.15.0`。

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
node scripts/migration/p5-02-worker-parity.mjs
```

- `cargo fmt --check`、`cargo clippy -- -D warnings`：全部通过（0 警告）。
- `cargo test --workspace --locked`：**107 项通过**（含新增 11 项 `tests/stream_worker.rs`）。
- `node scripts/migration/p5-02-worker-parity.mjs`：**65 组五驱动场景全通过**，实时流产物与
  P2 离线 `read_job_event_timeline` 共同字段 **0 差异**；`ask`（32 MiB / 32 MiB+1、断管、
  硬超时、后代回收）与 `--verify`（pass / fail / timeout）全部通过。

**未验证项**：尚未与 `P5-03`/`P5-04` 合入并接入 `braid-node`，尚未在 macOS / Linux 验证。
