# P3-03 · Rust 看板索引、会话投影、Diff、统计与导出引擎

2026-12-30，`p3/board-index`，基于 `7f93233`。在 `rust/crates/braid-core/src/board/`
中以零新增外部 crate 实现了可删除重建的看板列表/详情索引、宿主可见性与线程归属、ETag
版本摘要与精确失效、变更/验证新鲜度摘要、脱敏导出/交接证据选取、用量账本/估价汇总与
只读诊断建议。

## 模块划分

- `index.rs` & `digest.rs`：纯 Rust SHA-256 摘要、按 `(workspace, trajectory, caller,
session, view, execution, stamp)` 严格隔离的可重建派生索引与 ETag 失效判定（跨工作区
  绝不复用，删除索引重建 100% 一致）。
- `projection.rs` & `threads.rs` & `preview.rs`：宿主可见性过滤、父会话与线程树归属、
  归档过滤、稳定排序与 `BoardJob` 冻结投影（含 `recovery` 卡片与本轮 `callback_receipts`
  摘要）。
- `delivery.rs`：`workspace` / `branch` / `turn` Diff 归因边界、验证新鲜度、以及
  `export-markdown` / `handoff` 的脱敏证据选取与裁剪。
- `usage.rs`：默认 30 天 / `days=0` / 跨工作区 / 按目标的用量账本与费用估价汇总
  （区分原生、估算与未知费用，按 `input_includes_cache` 核算缓存），以及只读 `doctor`/
  worktree/更新建议。

未修改 `rust/Cargo.toml`、`rust/Cargo.lock`、`rust/crates/braid-node/`、`src/` 或 `package.json`。

## 验证与 47,881 字段 JS/Rust 对账

环境：Windows 11 Pro `10.0.26300` x64，`rustc 1.101.0`，Node `v26.15.0`。

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
node scripts/migration/p3-03-board-parity.mjs
```

- `cargo fmt --check`、`cargo clippy -- -D warnings`：全部通过（0 警告）。
- `cargo test --workspace --locked`：**24 项通过**（含新增 8 项 `tests/board.rs`，覆盖
  500 项重建一致性、跨工作区零串读、归档/删除/重跑/等长改写失效、Diff/验证新鲜度、
  脱敏导出与 30 天/`days=0` 费用统计）。
- `node scripts/migration/p3-03-board-parity.mjs`：**46 组、47,881 个字段（含列表 ETag
  与 500 项索引删除重建）JS vs Rust 逐字段比较：0 差异**。
- 纯 Rust release 500 项列表实测（15 对采样）：
  - `rebuild`：`p50 = 34.14 ms`（`p90 = 37.38 ms`）
  - `hot`：`p50 = 0.24 ms`（`p90 = 0.33 ms`）

**未验证项**：尚未接入 `braid-node`（将随 `P3-01 → P3-02 → P3-03` 集成统一暴露并实测），尚未
在 macOS 与 Linux 验证。
