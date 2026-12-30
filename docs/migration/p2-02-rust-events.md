# P2-02 · Rust 事件流解析与五驱动归一化引擎

2026-12-30，`p2/rust-events`，基于 `e55c966`。在 `rust/crates/braid-core` 内以零新增
外部 crate 实现了与 P1 优化后 JS 等价的分块 NDJSON 事件读取、LRU 缓存、五驱动归一化、
重连状态识别、闭合工具回收、重叠区间计时并集与遥测汇总。

## 模块划分

- `rust/crates/braid-core/src/events/reader.rs`：64 KiB 复用分块读取、原始字节 LF 偏移、
  跨块 UTF-8/CRLF/残行处理、坏行跳过且推进偏移、8 槽 LRU 全量缓存与失效（轮转、缩小、
  等长改写及中途读错回滚），以及非零 `byteOffset` 无缓存增量读。
- `rust/crates/braid-core/src/events/json.rs`：行内借用零拷贝轻量 JSON 扫描，保留字段
  插入顺序并避免构造整棵 `serde_json::Value` 树。
- `rust/crates/braid-core/src/events/drivers.rs`：AGY、Codex、Claude、DSH 与 Generic 五
  驱动归一化、UTF-16 码元截断、乱序闭合、重连重放去重与闭合工具对象回收。
- `rust/crates/braid-core/src/events/preview.rs`：输入/输出活动摘要生成与脱敏规则对齐。
- `rust/crates/braid-core/src/events/reconnect.rs`：瞬时重连事件识别与重试次数递增。
- `rust/crates/braid-core/src/events/telemetry.rs`：provider 用量字段别名归一化、缓存口径、
  ISO 时间解析与重叠区间工具计时并集汇总。
- `rust/crates/braid-core/src/events/mod.rs`：对外导出 `read_job_event_timeline`、
  `TimelineCache`、`TimelineState`、`TimelineOutput` 与 `TimelineItem`。

未修改 `rust/Cargo.toml`、`rust/Cargo.lock`、`rust/crates/braid-node/`、`src/` 或
`package.json`。

## 验证与 JS 逐字段对账

环境：Windows 11 Pro `10.0.26300` x64，AMD Ryzen 7 7840H（16 逻辑核），`rustc 1.101.0`
（`x86_64-pc-windows-msvc` + `rust-lld`），Node `v26.15.0`。

```sh
cargo fmt --manifest-path rust/Cargo.toml --all -- --check
cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings
cargo test --manifest-path rust/Cargo.toml --workspace --locked
cargo build --manifest-path rust/Cargo.toml --workspace --release --locked
node scripts/migration/p2-events-parity.mjs --bench
```

- `cargo fmt --check`、`cargo clippy -- -D warnings`：通过。
- `cargo test --workspace --locked`：**16 项通过**（7 单元测试 + 9 集成测试，覆盖 UTF-8
  每字节切分、CRLF 跨块、超多块残行、坏行、轮转/截断/等长改写、多窗口隔离、非零偏移、
  乱序闭合、重连重放、`toolIndex` 驻留上界、UTF-16 代理对截断与五驱动遥测）。
- `node scripts/migration/p2-events-parity.mjs`：同一份覆盖五驱动、混合流、全边界与多
  轮追加/截断/轮转的操作序列，**531 组完整 JS/Rust 快照深比较：0 差异**。

## 纯 `braid-core` Release 性能摸底（独立 Rust 进程，3 预热 + 20 正式）

以下为 `node scripts/migration/p2-events-parity.mjs --bench` 实测（五驱动混合样本，独立
Rust release 探针进程，不含 Node 启动与 N-API 转换；正式 P2 硬门槛将以合入 `braid-node`
后的 JS vs Rust release 交替端到端基准为准）：

<!-- prettier-ignore -->
| 样本大小 | firstMs p50 / p90 (ms) | 吞吐 p50 / p90 (MiB/s) | 进程峰值 RSS p50 (MiB) | 解析增量 deltaMiB p50 | hit / offset / refresh p90 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 60 KiB | 0.67 / 0.80 | 87.56 / 104.73 | 12.04 | 0.37 | 0.0868 / 0.1596 / 0.1824 |
| 50 MiB | 130.05 / 167.49 | 384.52 / 422.57 | 16.86 | 5.20 | 0.1143 / 0.0903 / 0.1374 |
| 100 MiB | 271.47 / 304.89 | 368.39 / 429.45 | 21.09 | 9.43 | 0.1442 / 0.1255 / 0.1783 |

对比合并后 P1 优化 JS 的安静串行基线（50 MiB `139.30 MiB/s` / 峰值 `106.27 MiB`；100 MiB
`145.08 MiB/s` / 峰值 `142.58 MiB`），纯 Rust 核心在 50/100 MiB 上分别达到 **2.76× / 2.54×**
吞吐，解析内存增量仅 **5.20 / 9.43 MiB**。

**说明与未验证项**：本提交尚未接入 `braid-node` 导出（待 P2-02 与 P2-03 合并后统一接线并
在安静环境下交替复测 JS vs Rust 端到端含 N-API 转换与 Node 进程 RSS 的硬门槛）；尚未在
macOS 与 Linux 验证。
