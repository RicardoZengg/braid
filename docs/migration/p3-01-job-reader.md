# P3-01 · Rust 仓库、配置、能力与任务事实只读引擎

2026-12-30，`p3/job-reader`，基于 `7f93233`。在 `rust/crates/braid-core/src/reader/` 中以
零新增外部 crate 实现了与 JS 基线逐字段等价的纯只读仓库身份、配置分层、目标/宿主策略数据、
模型目录缓存合并以及状态/任务兼容读取引擎，空仓查询严格零写入、零轨迹创建。

## 模块划分

- `workspace.rs` & `hash.rs`：纯 Rust SHA-256 轨迹短哈希、`repoRoot`、`workspaceTrajectoryDir`、
  仓库族兄弟轨迹解析与 `lookupJob` 规则（无 ID 仅查本地，指定 ID 才查兄弟轨迹，钉住轨迹
  绝不回退 cwd），严格区分缺文件、损坏状态与已消失工作区。
- `policy.rs`、`policy/{catalog,draft,drivers}.rs` & `registry.json`：内置 → 旧全局 → 全局 →
  轨迹 → 项目 → 显式配置的 6 层叠加（保留来源、原始层与生效值）、单一权威目标/宿主策略数据，
  以及模型目录能力过滤、稳定排序与 6h/1m 缓存降级。
- `state.rs` & `ordered.rs`：`JobRecord` / `WorkflowCheckpoint` 兼容读取，完整透传未知扩展字段，
  损坏 JSON/截断状态返回 `corrupt_state` 不伪装为空仓；复刻 `inspectJob` 与 `hasCurrentResult`
  （首轮旧产物例外绝不延用到 `execution_seq > 1` 重跑）。

未修改 `rust/Cargo.toml`、`rust/Cargo.lock`、`rust/crates/braid-node/`、`src/` 或 `package.json`。

## 验证与 307 例 JS/Rust 逐字段对账

环境：Windows 11 Pro `10.0.26300` x64，`rustc 1.101.0`，Node `v26.15.0`。

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
node scripts/migration/p3-01-reader-parity.mjs
```

- `cargo fmt --check`、`cargo clippy -- -D warnings`：全部通过（0 警告）。
- `cargo test --workspace --locked`：**25 项通过**（含新增 9 项 `tests/reader.rs`）。
- `node scripts/migration/p3-01-reader-parity.mjs`：**307 组 JS vs Rust 用例 0 差异、0 写入、
  0 空仓轨迹创建**。

**未验证项**：尚未接入 `braid-node`（将随 `P3-01 → P3-02 → P3-03` 集成统一暴露并实测），尚未
在 macOS 与 Linux 验证。
