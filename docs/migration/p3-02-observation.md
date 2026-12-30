# P3-02 · Rust 路由、观测、诊断与动作资格只读判定引擎

2026-12-30，`p3/observation`，基于 `7f93233`。在 `rust/crates/braid-core/src/observation/`
中以零新增外部 crate 实现了与 JS 基线 100% 逐字段等价的纯只读决策与观测引擎，覆盖策略路由
预览、`observe`（严格 ≤ 8,192 B UTF-8 含末尾 LF）、停滞/循环/待决策、上下文水位、结果有效性
与恢复动作资格判定。

## 模块划分

- `routing.rs`：`off` / `suggest` / `auto_safe` 策略评估、候选过滤、排除原因（含 `cooled_until`）、
  敏感路径/模式、递归深度、隔离要求与会话预算纯只读预览（零扣额、零派发）。
- `observe.rs` & `bound.rs`：`TaskObservation` 快照组装与分级裁剪，严格保证公开 JSON 含末尾
  LF 不超过 8,192 字节且 UTF-8 多字节字符（中文/emoji）不断字。
- `signal.rs` & `decision.rs` & `activity.rs`：传输活性（`last_event_at`）与有效进展
  （`last_progress_at`）分离、长工具检测、咨询型循环提示与待决策结构解析。
- `context.rs`：provider 用量别名、缓存口径（`input_includes_cache`）、上下文窗口与水位计算。
- `status.rs` & `diagnostics.rs` & `recovery.rs` & `redaction.rs` & `time.rs`：基于固定进程身份
  快照的状态判定、失联/PID 复用/等待审批/重跑产物隔离、`failure_certainty`、回调重投资格与
  恢复动作阻止原因。

未修改 `rust/Cargo.toml`、`rust/Cargo.lock`、`rust/crates/braid-node/`、`src/` 或 `package.json`。

## 验证与 530 例 JS/Rust 逐字段对账

环境：Windows 11 Pro `10.0.26300` x64，`rustc 1.101.0`，Node `v26.15.0`。

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
node scripts/migration/p3-02-observation-parity.mjs
```

- `cargo fmt --check`、`cargo clippy -- -D warnings`：全部通过（0 警告）。
- `cargo test --workspace --locked`：**26 项通过**（含新增 10 项 `tests/observation.rs`：
  8,192 B 边界与多字节裁剪、路由守卫与隔离跳过、上下文缓存口径、Flow 终态发布与旧产物隔离、
  PID 复用/未知身份绝不授权发信号、回调幂等与 `outcome_unknown` 拒绝重投、咨询型工具循环等）。
- `node scripts/migration/p3-02-observation-parity.mjs`：**530 组 JS vs Rust 固定事实逐字段
  深比较：0 差异**（`route:29`, `signal:36`, `health:30`, `early:60`, `threshold:12`, `parse:6`,
  `pending:3`, `context:67`, `bound:25`, `view:34`, `result:34`, `status:68`, `diagnostics:34`,
  `observe:34`, `recovery:34`, `activity:8`, `retry:16`），实测最大公开 `observe` 输出含末尾
  LF 为 **8,192 字节**。

**未验证项**：尚未接入 `braid-node`（将随 `P3-01 → P3-02 → P3-03` 集成统一暴露并实测），尚未
在 macOS 与 Linux 验证。
