# P2 · Rust 只读时间线端到端硬门槛与 Track W 验收总报告

2026-12-30，`migration/rust-core`（Windows 11 Pro `10.0.26300` x64，AMD Ryzen 7 7840H，
Node `v26.15.0`，`rustc 1.101.0` / `napi 3.18.0` release 构建）。

## 1. 端到端架构与增量传输

- `braid-core::events`（`P2-02`）经 `braid-node`（`P2-03`）暴露 `readJobEventTimelineJson`
  与全量缓存增量传输 `readJobEventTimelineDeltaJson`，由 [src/native-core.mjs](../../src/native-core.mjs)
  惰性加载并执行 v1 握手与能力校验。
- 文件缓存命中与失效仍 100% 由 Rust 权威判定；热读未变时返回 `unchanged`（~65 B），
  追加新事件时仅传输变动槽位与标量头的 `patch`（未变 `telemetry` 省略），重置/轮转/截断
  或版本失配时自动返回 `full`。
- 默认模式仍保持 `js`（零启动开销）；`auto` 在绑定缺失/损坏/版本不符时安全回退 JS 且
  MCP `stdout` 零污染；`rust` 强制模式不可用时显式抛出 `capability_unavailable`。

## 2. JS vs Rust Release 交替硬门槛实测（3 预热 + 20 正式）

复测命令：`node scripts/migration/p2-events-gate-bench.mjs`（与 `P0-02` 同生成器与校验，
每轮交替启动独立 Node 进程执行 `mode: 'js'` 与 `mode: 'rust'`，每样本校验
`getNativeCoreStatus().backend`）。

<!-- prettier-ignore -->
| 样本（mix） | 首读 p50 (ms) JS→Rust | 吞吐 p50 (MiB/s) JS→Rust | 吞吐倍率 | 峰值 RSS p50 (MiB) JS→Rust | RSS 占比 | 含启动总耗时 p90 (ms) JS→Rust |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `60KiB/mix` | 3.51 → 2.90 | 16.71 → 20.19 | 1.21× | 46.06 → 46.52 | 101.0% | 79.05 → 70.45 |
| `50MiB/mix` | 351.06 → 99.58 | 142.43 → 502.09 | **3.53×** | 105.66 → 52.28 | **49.5%** | 426.77 → 170.08 |
| `100MiB/mix` | 671.72 → 198.31 | 148.87 → 504.27 | **3.39×** | 141.71 → 56.16 | **39.6%** | 747.83 → 274.12 |

热读与小文件退化上限（`Rust p90 <= JS p90 + max(10% * JS p90, 0.1 ms)`）：

<!-- prettier-ignore -->
| 样本（mix） | `firstMs` p90 (小文件) | `hitMs` p90 JS→Rust (上限) | `offsetMs` p90 JS→Rust (上限) | `refreshMs` p90 JS→Rust (上限) |
| --- | ---: | ---: | ---: | ---: |
| `60KiB/mix` | 3.069 ≤ 4.612 (**PASS**) | 0.0823 → 0.1125 ≤ 0.1823 (**PASS**) | 0.1370 → 0.1460 ≤ 0.2370 (**PASS**) | 0.1493 → 0.1635 ≤ 0.2493 (**PASS**) |
| `50MiB/mix` | — | 0.1011 → 0.1045 ≤ 0.2011 (**PASS**) | 0.1368 → 0.1565 ≤ 0.2368 (**PASS**) | 0.1491 → 0.1885 ≤ 0.2491 (**PASS**) |
| `100MiB/mix` | — | 0.1347 → 0.1300 ≤ 0.2347 (**PASS**) | 0.1264 → 0.1804 ≤ 0.2264 (**PASS**) | 0.1346 → 0.1885 ≤ 0.2346 (**PASS**) |

**结果：16/16 项硬门槛全部通过（`allPass=true`）**：

- `50MiB/mix` 与 `100MiB/mix` 首读吞吐分别达到优化后 JS 的 **3.53× / 3.39×**（门槛 ≥ 2.00×）；
- 独立进程峰值 RSS 分别降低 **50.5% / 60.4%**（门槛 ≥ 40%）；
- 含启动总耗时 p90 分别降低 **60.1% / 63.3%**；
- 60 KiB 小文件、不变命中、显式单条追加与全量刷新全部满足 p90 上限；
- 531 组 JS/Rust 快照对账 **0 差异**；强制 `BRAID_CORE_BACKEND=rust` 下工作台缓存/增量/MCP（< 15 ms）43/43 全部通过。

## 3. Track W 结论摘要

详见 [p2-04-windows-prototype.md](p2-04-windows-prototype.md)：Rust Win32 Job Object 原型
对比 JS `node:ffi` Job 启动 `ready_ms` p50 降 30.3%、`identity_ms` p50 降 42.7%，拒登 0 启动，
后代回收 10/10，系统查询 0 次，故障注入正确保留 `job_exit_unconfirmed`。**裁决：P5-01 在
Windows x64 采用 Rust Job Object（当前不切换现有 worker）。**

## 4. 平台范围说明

当前实测与通过证据均在 Windows x64（Node `v26.15.0`）取得；macOS 与 Linux 的三平台复测将
随 P6-03 跨平台构建一并补齐。
