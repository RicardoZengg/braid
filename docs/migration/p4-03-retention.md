# P4-03 · 工作区变更、保留清理、宿主同步与安全修复引擎

2026-12-30，`p4/retention`，基于 `3c01517`。在 `rust/crates/braid-core/src/retention/`
中以零新增外部 crate、零 `unsafe` 实现了 Worktree 托管生命周期校验、保留与批量归档/删除、
先提交 `pending_artifacts` 再安全清理、整条轨迹删除守卫、宿主已删除会话 fail-closed 同步
以及统一 `prune`/`doctor --fix` 安全修复。

## 模块划分

- `worktree.rs`：托管目录边界校验、分支/基准/相对 cwd 与显式 `mirrorEnv` 白名单校验、
  未启动仅回收新建资源、`--force` 绝不越过托管边界与活动任务保护、以及目录已删但分支删除
  失败的部分失败单列。
- `cleanup.rs` & `artifacts.rs`：复刻 `maxRetainedJobs` / `maxRetainedDays` / 禁用过期 /
  线程关联 / 归档 / 活动 Flow 与子任务保护；清理前逐项核对共享引用、文件身份与轨迹范围，
  先原子提交删除记录与 `pending_artifacts` 再删磁盘文件，提交失败原产物可读，提交后中断
  可由 `doctor --fix` 安全重试，替换或共享文件绝不误删。
- `trajectory.rs`：整条轨迹删除守卫（规范轨迹子目录、状态可读非损坏、非当前工作区、任务
  已清空、无孤立 spec，以及自定义配置/额外文件显式确认）。
- `sync_repair.rs`：宿主已删除会话 fail-closed 同步判定（配置损坏、探测不可用、归属不明
  或活动任务绝不判删）与统一 `prune` / `doctor --fix` 安全执行（`dry_run` 零写入，实际执行
  重查磁盘与最新状态，绝不盲信过期预览）。

未修改 `rust/Cargo.toml`、`rust/Cargo.lock`、`braid-node/`、`src/` 或 `package.json`。

## 验证与 97 项 JS/Rust 对账

环境：Windows 11 Pro `10.0.26300` x64，`rustc 1.101.0`，Node `v26.15.0`。

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
node scripts/migration/p4-03-retention-parity.mjs
```

- `cargo fmt --check`、`cargo clippy -- -D warnings`：全部通过（0 警告）。
- `cargo test --workspace --locked`：**68 项通过**（含新增 14 项 `tests/retention.rs`）。
- `node scripts/migration/p4-03-retention-parity.mjs`：**97 项断言全通过**（覆盖 15 组保留
  策略组合、18 组宿主探测场景、真实目录联接、同名同内容替换、提交失败原产物可读、中断后
  `doctor --fix` 安全重试及过期预览重查）。

**未验证项**：尚未与 `P4-02` 合并联调最终状态提交衔接，尚未在 macOS / Linux 验证。
