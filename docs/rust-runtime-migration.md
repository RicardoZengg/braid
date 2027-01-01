# Braid 后端与运行时全量迁移 Rust 计划

> **状态：规划已定稿，待按阶段启动实施。** 基于已发布的 `v2.0.0`（`braid-core` 26.5k 行已完成 [Rust 核心 + JS 适配迁移](rust-core-migration.md) 的 P0–P6 全部阶段）。本文档定义下一阶段演进：将 **CLI、5 驱动执行器、后台 Worker、stdio MCP（含 Codex Apps）、Antigravity Sidecar（HTTP + SSE + 控制面）、宿主只读探测与 5 宿主安装器** 全部迁入单一原生 `braid` Rust 二进制；**不建设独立原生桌面 App**，继续复用现有零依赖 Web UI（[`src/ui/`](../src/ui)），仅保留极薄的 JS Flow 回调壳、DSH Cordis 桥接壳与 npm 薄包分发包装。

---

## 1. 背景、目标与明确边界

### 1.1 为什么继续把运行时迁到 Rust（而不重写原生 UI）

- **现状痛点**：`v2.0.0` 已把领域判定、状态锁、工作流状态机、进程监管等核心逻辑迁入 [`rust/crates/braid-core`](../rust/crates/braid-core)，但 CLI、MCP、Sidecar、后台 `_worker` / `_flow_worker` 与 5 驱动外层仍运行在 Node 进程中，每次调用都要承担 Node 冷启动（~130–180 ms）、`braid-node` N-API JSON 往返序列化、后台常驻 Node 进程内存，以及安装后的跨目录源码定位复杂度。
- **为什么不做 Rust 原生 UI**：Braid 的三个图形宿主在协议层均绑定 Web/DOM 载体，无法嵌入原生 GUI 窗口——Antigravity Sidecar 通过 `has_web_ui: true` 嵌入 WebView（[`src/installer-templates.mjs`](../src/installer-templates.mjs)），DSH 通过 Cordis 向 Electron DOM 插槽注册组件（[`dsh/client-bridge.js`](../dsh/client-bridge.js)），Codex Desktop 通过 MCP Apps 要求返回 `text/html;profile=mcp-app`（[`src/mcp/codex-app.mjs`](../src/mcp/codex-app.mjs)）。现有 [`src/ui/`](../src/ui)（82 文件 / 45.8k 行）已覆盖 Markdown 排版、行级 Diff 批注、6 套主题、IME 与无障碍交互，继续复用并在 Rust 二进制中内嵌服务是最高 ROI 方案。

### 1.2 目标架构与职责划分

```mermaid
flowchart TB
    subgraph RustBin["单一原生二进制：braid / braid.exe"]
        CLI["CLI 子命令 (28 commands)"]
        MCP["stdio MCP Server + Codex Apps HTML"]
        SIDECAR["HTTP/SSE Sidecar + 39 Control Actions + 内嵌 Web UI"]
        WORKER["后台 _worker / _flow_worker + 5 Drivers + Job Object"]
        PROBES["宿主探测 (AGY SQLite / Codex Rollout / Git / DSH)"]
        INST["5 宿主安装器 & 清单生成"]
        CORE["braid-core (既有纯 Rust 领域核心)"]
        CLI --> CORE
        MCP --> CORE
        SIDECAR --> CORE
        WORKER --> CORE
        CLI --> WORKER
        MCP --> WORKER
        SIDECAR --> WORKER
        SIDECAR --> PROBES
        CLI --> PROBES
        CLI --> INST
    end

    subgraph ThinLayer["保留的极薄 JS / Web 边界"]
        UI["src/ui/ (零依赖 Web UI，开发期读盘 / 发布期二进制内嵌)"]
        FLOW["src/flow/ 极薄 JS SDK (加载用户 .mjs 与 JS evaluator 回调)"]
        DSH["dsh/index.mjs + dsh/client.js (Cordis 薄桥接)"]
        SHIM["bin/braid.mjs (npm 薄包装，透传原生 braid)"]
    end

    SHIM -.->|exec| CLI
    FLOW -.->|协议桥| WORKER
    DSH -.->|HTTP/SSE/IPC| SIDECAR
    SIDECAR -->|静态资源 + SSE| UI
    MCP -->|ui://braid/* HTML| UI
```

### 1.3 明确不做的事（Non-Goals）

- **不新建独立 Rust 原生桌面 App**（不引入 GPUI / Iced / Slint / egui / Tauri）。
- **不重写现有 Web UI**（[`src/ui/`](../src/ui) 继续保持零运行时依赖原生 DOM 与现有四重护栏）。
- **不破坏磁盘数据格式**：`~/.braid/trajectories/` 下的 `state.json`、`events.jsonl`、`.status.json`、`checkpoint.json` 与 `state.lock` 保持与 `v2.0.0` 双向兼容，新旧二进制可安全互读与回滚。
- **不破坏 `@ricardozengg/braid/flow` 用户工作流**：保留极薄 JS Flow SDK，继续支持 `.mjs` 动态工作流（`agent` / `synthesize` / `orchestrate` / `refine` 与 `export const workflow`）。

---

## 2. Cargo Workspace 分层与模块映射

### 2.1 Crate 分层原则

保持 [`rust/crates/braid-core`](../rust/crates/braid-core) 的 `#![deny(unsafe_code)]` 与最小依赖（仅 `serde` / `serde_json`）不变，所有 I/O、OS 进程、HTTP/SSE、SQLite 与 CLI 胶水全部放入外围 crate：

| Crate                            | 类型            | 职责                                                                                                                                                                                                  | 关键依赖约束                                                                                                                                          |
| :------------------------------- | :-------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `braid-core`（既有）             | `lib`           | 领域判定、状态锁、任务/工作流状态机、观测、路由、保留                                                                                                                                                 | 保持零新增依赖（仅 `serde` / `serde_json`）                                                                                                           |
| `braid-runtime`（新增）          | `lib`           | 5 驱动命令构造与流式协议解码、Windows Git Bash 探测、进程树/Job Object 执行器、Git/Verify 执行、Webhook/本地回调、宿主只读探测（AGY SQLite / Codex Rollout / DSH 会话）、5 宿主安装器                 | `rusqlite`（`bundled`，只读打开）、`notify`（跨平台文件监听）、轻量 HTTP 客户端（`ureq` + `rustls`，严禁 `openssl-sys`）、`windows-sys`（仅 `win32`） |
| `braid-server`（新增）           | `lib`           | stdio MCP Server（JSONL + `Content-Length` 双帧、14 标准工具 + 3 Codex Apps 工具 + HTML 拼装）、Sidecar HTTP + SSE Server（Host/Origin/Token 安全校验、ETag/304/gzip、Repo-Family 监听、39 控制动作） | `tokio`（最小 features）+ 轻量 HTTP 服务（`axum`/`hyper` 或 `tiny_http`，在 R4 前结合体积实测选定）、`flate2`（gzip）                                 |
| `braid-cli`（新增）              | `bin` (`braid`) | 顶层单一可执行文件：28 个 CLI 子命令 + `braid mcp` + `braid sidecar` + `braid _worker` + `braid _flow_worker` + `braid _update_check` + `braid _bridge`                                               | 依赖 `braid-core` / `braid-runtime` / `braid-server`；参数解析严格对齐 [`src/cli-args.mjs`](../src/cli-args.mjs) 契约                                 |
| `braid-node`（既有，按阶段收敛） | `cdylib`        | R1–R4 过渡期维持现有 N-API 绑定不变；R5 完成 Flow/DSH 协议对接后评估退役，避免发布包同时携带两份原生二进制                                                                                            | 过渡期内不扩张新接口                                                                                                                                  |

> **体积与构建红线**：全部新增 crate 锁定于 [`rust/Cargo.lock`](../rust/Cargo.lock)，开启 `lto = "thin"` 与 `strip = "symbols"`，单平台 `braid` 发布二进制目标 **≤ 12–18 MiB**；严禁引入需要宿主机预装 C 动态库（如系统 OpenSSL/SQLite）的依赖。

### 2.2 现存 JS 模块迁移归属总表

| 现存 JS 模块                                                                                                                                                                                                                                                                                     | 目标落点                                | 迁移阶段 | JS 最终形态                                                                  |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------- | :------: | :--------------------------------------------------------------------------- |
| [`src/drivers/*.mjs`](../src/drivers/index.mjs)（10 文件）                                                                                                                                                                                                                                       | `braid-runtime::drivers`                |    R1    | 删除                                                                         |
| [`src/win-shell.mjs`](../src/win-shell.mjs)、[`src/job-worker.mjs`](../src/job-worker.mjs)、[`src/stream-worker.mjs`](../src/stream-worker.mjs)、[`src/worker-shared.mjs`](../src/worker-shared.mjs)                                                                                             | `braid-runtime::worker`                 |    R1    | 删除                                                                         |
| [`src/verify-runner.mjs`](../src/verify-runner.mjs)、[`src/job-callbacks.mjs`](../src/job-callbacks.mjs)、[`src/dsh-report-reinject.mjs`](../src/dsh-report-reinject.mjs)                                                                                                                        | `braid-runtime::delivery`               | R1 / R5  | 删除（DSH 侧仅留宿主投递接口回调）                                           |
| [`src/cli.mjs`](../src/cli.mjs)、[`src/cli-args.mjs`](../src/cli-args.mjs)、[`src/commands/*.mjs`](../src/commands/dispatch.mjs)（9 文件）                                                                                                                                                       | `braid-cli`                             |    R2    | [`bin/braid.mjs`](../bin/braid.mjs) 改为薄透传；兼容导出保留极薄 JS 封装     |
| [`src/handoff.mjs`](../src/handoff.mjs)、[`src/fork.mjs`](../src/fork.mjs)、[`src/usage-ledger.mjs`](../src/usage-ledger.mjs)、[`src/doctor-hygiene.mjs`](../src/doctor-hygiene.mjs)、[`src/export-markdown.mjs`](../src/export-markdown.mjs)、[`src/update-check.mjs`](../src/update-check.mjs) | `braid-cli` + `braid-runtime`           |    R2    | 删除                                                                         |
| [`src/agy-session-db.mjs`](../src/agy-session-db.mjs)、[`src/codex-rollout.mjs`](../src/codex-rollout.mjs)、[`src/host-sessions.mjs`](../src/host-sessions.mjs)、[`src/host-session-sync.mjs`](../src/host-session-sync.mjs)                                                                     | `braid-runtime::host_probes`            |    R2    | 删除                                                                         |
| [`src/mcp/*.mjs`](../src/mcp/braid-mcp.mjs)（6 文件）                                                                                                                                                                                                                                            | `braid-server::mcp`                     |    R3    | 删除（`codex-view.mjs` 并入内嵌 UI 资产）                                    |
| [`src/sidecar/*.mjs`](../src/sidecar/server.mjs)、[`src/control-actions.mjs`](../src/control-actions.mjs)、[`src/codex-board.mjs`](../src/codex-board.mjs)、[`src/sidebar-*.mjs`](../src/sidebar-state.mjs)                                                                                      | `braid-server::sidecar`                 |    R4    | 删除（保留 `src/sidecar/sidecar-bridge.js` 前端桥脚本归入 UI 资产）          |
| [`src/installer*.mjs`](../src/installer.mjs)（4 文件）、[`src/contract-check.mjs`](../src/contract-check.mjs)、[`src/dsh-config-drift.mjs`](../src/dsh-config-drift.mjs)                                                                                                                         | `braid-runtime::installer`              |    R5    | 删除                                                                         |
| [`src/flow/*.mjs`](../src/flow/index.mjs)（21 文件）                                                                                                                                                                                                                                             | 核心调度全在 `braid-core` / `braid-cli` |    R5    | 瘦身为 ≤ 4 个文件的极薄 JS SDK（ESM loader + 函数式回调桥）                  |
| [`dsh/index.mjs`](../dsh/index.mjs)、[`dsh/session-resolve.mjs`](../dsh/session-resolve.mjs)                                                                                                                                                                                                     | 控制面与 SSE 复用 `braid-server`        |    R5    | 瘦身为极薄 Cordis 桥接插件（保留 `dsh/client.js` 与 `dsh/cordis.patch.yml`） |
| [`src/ui/**`](../src/ui)（82 文件）                                                                                                                                                                                                                                                              | `braid-server` 静态资源内嵌/热读        |  不迁移  | 完整保留                                                                     |

---

## 3. 六阶段迁移路线（R1–R6）

每一阶段均需在独立分支/Worktree 完成、通过双端契约回归并可独立回退；未通过当前阶段门禁不得进入下一阶段。

```text
R1 (二进制骨架 + Drivers + Worker)
  → R2 (全量 CLI + 宿主只读探测)
    → R3 (原生 stdio MCP + Codex Apps)  ─┐
    → R4 (原生 Sidecar + 控制面 + SSE)   ├─ 可在 R2 合入后并行开发
      → R5 (原生 Installer + 薄化 Flow SDK & DSH 桥接 + 评估退役 braid-node)
        → R6 (清理旧 JS 后端 + 5 平台原生/npm 双轨打包发布)
```

---

### R1 · 单二进制骨架 + 原生 Drivers 与后台 Worker

**目标**：所有后台任务（`_worker`）、声明式 Flow（`_flow_worker`）和前台只读 `ask` 由原生 `braid` 二进制直接执行和监管，消除后台常驻 Node 进程。

- [x] **R1-01 · Workspace 骨架与原生二进制探测**：新增 `braid-runtime` 与 `braid-cli`（实现 `--version`、`_worker`、`_flow_worker`、`ask`）；JS 派发层支持按 `BRAID_BIN_NATIVE` / `native/<platform>-<arch>/braid(.exe)` 自动定位原生二进制，并提供灰度开关 `BRAID_NATIVE_WORKER=1|0`。
- [x] **R1-02 · 5 驱动命令行编码与流式协议解码**：将 `agy` / `codex` / `claude` / `dsh` / `grok` 的命令构造（模型、effort、权限、resume 参数差异）、stdout/stderr NDJSON 解析、重连容错与回合完成标记迁入 `braid-runtime::drivers`，与 `braid-core::events` 共享事件结构。
- [x] **R1-03 · Worker 生命周期、Windows Git Bash 与交付执行**：迁移 `win-shell.mjs`、`job-worker.mjs`、`stream-worker.mjs`、`verify-runner.mjs`、`job-callbacks.mjs`；复用 `braid-core::process`（含 Windows `PROC_THREAD_ATTRIBUTE_JOB_LIST` 原子入 Job）与 `braid-core::worker` 状态发布序列（正文 → `.status.json` → `state.json`）。（Windows x64 release `braid.exe` 实测体积 **5.98 MiB**，纯 Rust TLS 无 OpenSSL/C 依赖。）

**退出门禁**：

- 5 个假驱动与 Windows 进程树用例全部在原生 `_worker` 模式下通过（零差异）。
- `ask`、`timeout=none` + 15s 收尾宽限、无 `final` 崩溃、取消竞态与 Webhook/命令回调回执全部通过。
- 后台任务运行期通过进程表确认 **零 Node worker 子进程**。

---

### R2 · 全量 CLI 与宿主只读探测

**目标**：28 个 CLI 子命令全部在 `braid` 二进制原生运行，`bin/braid.mjs` 退化为薄透传层。

- [x] **R2-01 · 参数解析与 28 子命令迁移**：在 `braid-cli` 实现 100% 兼容 [`src/cli-args.mjs`](../src/cli-args.mjs) 的参数解析、帮助文本、退出码（`done=0` / `running=2` / `error=3` / `canceled=4` / `attention=5`）与 512 KiB 输入限制；迁入 `send` / `ask` / `steer` / `continue` / `wait` / `observe` / `result` / `cancel` / `callback` / `restart` / `handoff` / `fork` / `status` / `flow` / `worktree` / `route` / `models` / `config` / `doctor` / `usage` / `prune` / `ui` / `update` / `_update_check`。
- [x] **R2-02 · 宿主只读探测原生化**：纯 Rust 只读 SQLite3 + WAL/B-tree 解析器（零 C 编译器 / `libsqlite3-sys` 依赖，绝不持锁或写 WAL）迁入 AGY 会话 SQLite protobuf 解析与 Codex state DB 读取；原生实现 Codex rollout JSONL 与 DSH 会话标题探测，消除对 `node:sqlite` 的实验特性依赖。
- [x] **R2-03 · Flow 动态 `.mjs` 桥接路由**：`braid flow` 对纯声明式定义直接原生执行；遇到用户 `.mjs` 文件时按需拉起薄 Node Flow 宿主执行用户代码与回调，不破坏 `braid/flow` 既有使用方式。
- [x] **R2-04 · `bin/braid.mjs` 透传切换**：[`bin/braid.mjs`](../bin/braid.mjs) 在原生二进制存在时直接转发 `argv` / `stdio` / `exitCode`，保留 `BRAID_CLI_BACKEND=js` 作为 R2 阶段临时对照开关。（Windows x64 release `braid.exe` 实测 **9.05 MiB**。）

**退出门禁**：

- 用现有 CLI 与运行期离线测试（含 `contract-check`、`observe <= 8 KiB`、跨工作区清理隔离、批量等待与取消树）直接驱动原生 `braid` 二进制 100% 通过。
- 短命令（`braid --version` / `braid observe` / `braid status`）原生冷启动中位数 **< 15 ms**（较 Node ~180 ms 降幅 > 90%）。

---

### R3 · 原生 stdio MCP Server（含 Codex Apps）

**目标**：`braid mcp` 直接提供完整 stdio MCP 服务，彻底消除“进程内快路径 vs CLI 子进程慢路径”的历史双路径。

- [x] **R3-01 · 双帧 JSON-RPC 传输层**：在 `braid-server::mcp` 实现自动识别换行 JSONL 与 LSP 风格 `Content-Length` 帧、`initialize` 能力协商、后台 `_update_check` 触发与 stdout 纯净保护（严禁向 stdout 打印诊断日志）。
- [x] **R3-02 · 14 标准工具全进程内直调**：迁入 [`src/mcp/tools.mjs`](../src/mcp/tools.mjs) 全部 14 个工具 Schema、精简投影与参数校验，直接调用 `braid-core` / `braid-runtime`，零子进程冷启动。
- [x] **R3-03 · Codex Apps UI 资源服务**：迁入 [`src/mcp/codex-app.mjs`](../src/mcp/codex-app.mjs) 的 `braid_global` / `braid_thread` / `braid_board` 与 `ui://braid/*` 单页 HTML 拼接；支持**开发期优先读盘（`src/ui/`）、发布期自动回退二进制内嵌资产**，并保留内容哈希 `?v=<rev>` 缓存破坏机制。

**退出门禁**：

- `tools/list` 字节预算单测、`mcp-fast-path`、`codex-board`、`mcp-install` 全部通过原生 `braid mcp` 验收。
- 只读 MCP 工具热态中位数 **< 2 ms**，冷启动无 Node 依赖。

---

### R4 · 原生 Antigravity Sidecar（HTTP + SSE + 控制面）

**目标**：`braid sidecar` 接管 Antigravity 面板的全部 HTTP、SSE 与 39 个控制动作，彻底脱离 Node 运行。

- [x] **R4-01 · HTTP 服务与安全防线**：在 `braid-server::sidecar` 实现本地回环绑定、坏端口自动避让、标准启动握手行 `[sidecar] listening on 127.0.0.1:<port>`、Host/Origin 校验、常量时间 Token 比对（对齐 [`src/sidecar/security.mjs`](../src/sidecar/security.mjs)）。
- [x] **R4-02 · 静态资源与开发/发布双模加载**：实现内存缓存、`ETag` / `304`、`gzip` 压缩；检测到源码目录或 `BRAID_UI_DIR` 时实时读盘便于前端开发，缺省时无缝使用编译期内嵌资产。
- [x] **R4-03 · Repo-Family 实时 SSE Hub**：使用 `notify` 实现跨平台文件/目录监听（覆盖 `jobs/`、兄弟 Worktree、`repo-index` 与 `~/.braid/trajectories` 首次建目录），保留防抖、心跳与满池驱逐 `event: evicted`。
- [x] **R4-04 · 39 控制动作与 AGY 会话同步**：迁入 [`src/control-actions.mjs`](../src/control-actions.mjs) 与 [`src/sidecar/routes.mjs`](../src/sidecar/routes.mjs) 全部只读与变更路由（含 32 KiB 续问限制、复合动作前置核验、AGY 会话标题后台刷新与删除联动清理）。（合入 R3 + R4 + 全量 82 份内嵌 UI 资产后 Windows x64 release `braid.exe` 实测 **16.73 MiB**，位于 12–18 MiB 目标区间内。）

**退出门禁**：

- `sidecar-sse`、`sidecar-static-cache`、`sidecar-trajectory-control`、`board-cache-and-incremental`、`workbench-multi-workspace-batch` 全量通过原生 `braid sidecar`。
- Antigravity 桌面端真机实测侧边栏 + 全页工作台（实时时间线、Diff 批注、Flow 审批、批量删除、设置保存与策略路由拖拽）。

---

### R5 · 原生 Installer + 极薄 JS Flow SDK / DSH 桥接 + 退役 `braid-node`

**目标**：5 宿主安装清单全部直指原生 `braid` 二进制，剩余 JS 层收敛到最小薄壳，并完成 `braid-node.node` 退役决策与落地。

- [x] **R5-01 · 原生 5 宿主 Installer**：迁入 `installer*.mjs`、`contract-check.mjs` 与 `dsh-config-drift.mjs`；安装 Antigravity（`sidecar.json` + `.mcp.json`）、Codex（`.codex-plugin` + `.mcp.json`）、Claude Code、Grok Build 时直接写入原生 `braid` 路径（`braid mcp` / `braid sidecar`），不再依赖 `copyMarketplaceMcpFiles` 复制大量 JS 源码。
- [x] **R5-02 · 极薄 JS Flow SDK（`src/flow/`）**：将 [`src/flow/`](../src/flow) 瘦身为仅含 ESM loader、`braid/flow` / `@ricardozengg/braid/flow` 导出与轻量协议桥（通过 `braid _bridge` 本地 JSON-RPC 与 Rust 通信），移除旧 JS 调度器、检查点、重试与审批证据代码。
- [x] **R5-03 · 极薄 DSH Cordis 桥接（`dsh/`）**：[`dsh/index.mjs`](../dsh/index.mjs) 仅保留 Cordis 插件注册、DSH 会话/标题提取、报告回注宿主回调与 `dsh/client.js` 挂载；看板、详情、SSE 与控制动作全部经本地 `braid` 控制面服务代理，切断对 `src/*.mjs` 内部模块的直接依赖。
- [x] **R5-04 · 退役 `braid-node.node`**：在 Flow SDK、DSH 桥接与公开同步导出（`durationToMs` / `parseCliArgs` / `JOB_EXIT_CODES` / `repoRoot` / `workspaceStateDir` 保留极简 JS 实现或薄封装）均脱离 N-API 后，移除 `rust/crates/braid-node` 与 `native/*/*.node` 打包，避免单包携带双份原生二进制。

**退出门禁**：

- `tests/flow/`、`dsh-sidebar-http`、`dsh-sidebar-pinning`、`installer-parity`、`installer-receipts` 全绿。
- DSH 桌面端真机实测右侧栏、全页工作台、SSE 增量更新与任务完成报告回注。

---

### R6 · 清理废弃 JS 后端 + 5 平台原生/npm 双轨发布

**目标**：彻底清理被 Rust 替代的旧 JS 后端，落地 5 平台独立原生二进制 + npm 薄包双轨发布流水线。

- [x] **R6-01 · 退役旧 JS 后端代码**：删除已被 Rust 接管的 `src/commands/`、`src/drivers/`、`src/sidecar/*.mjs`、`src/mcp/*.mjs`、`src/control-actions.mjs`、`src/job-*.mjs`、`src/installer*.mjs`、`src/native-core.mjs` 等约 40k 行旧后端 JS；同步更新 [`AGENTS.md`](../AGENTS.md)、[`CONTRIBUTING.md`](../CONTRIBUTING.md) 与 `docs/`。
- [x] **R6-02 · 5 平台构建与双轨分发**：升级 [`.github/workflows/release.yml`](../.github/workflows/release.yml) 与 [`package.json`](../package.json)：
  - **GitHub Releases**：直接发布 5 平台独立压缩包（`win32-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`）与 `SHA256SUMS`，支持无 Node 环境直接运行。
  - **npm 薄包（`@ricardozengg/braid`）**：根据 5 平台合包实测体积在以下二选一拍板：
    - _方案 A（已采纳）_：退役 `.node` 后 Windows x64 release `braid.exe` 实测 17.39 MiB（gzip 6.54 MiB，单平台 tarball 7.75 MiB，5 平台合包预估 ~33 MiB），沿用现行零 `dependencies` 单包布局（`native/<platform>-<arch>/braid(.exe)`）；
    - _方案 B（超限时启用）_：改为平台可选子包（`@ricardozengg/braid-win32-x64` 等 `optionalDependencies`，无 `postinstall` 联网脚本），单次安装仅拉取当前平台二进制。
- [x] **R6-03 · 干净环境终验**：在移除 `rust/` 源码的干净目录分别验证：（1）纯原生二进制独立运行 CLI + MCP + Sidecar（零 Node 环境，`scripts/verify-clean-room.mjs` 全过）；（2）npm tarball 离线安装后跑通 5 宿主安装清单、`braid/flow` 与 DSH 插件加载。

---

## 4. 关键技术决策与风险控制

| 风险 / 决策点                              | 影响                                                                  | 既定对策                                                                                                                  |
| :----------------------------------------- | :-------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------ |
| **双份原生二进制导致体积翻倍**             | 同时携带 `braid_node.node` 与 `braid(.exe)` 会让 5 平台包体积直接翻倍 | R1–R4 过渡期暂保留 `braid-node`；R5 将 Flow/DSH 切换至 `braid` 协议后退役 `braid-node.node`，发布包只带单份 `braid(.exe)` |
| **前端开发期改 CSS 触发 Rust 重编**        | 若 UI 静态资源强制硬编码进二进制，会严重拖慢前端调试                  | `braid sidecar` / `braid mcp` 优先读磁盘 `BRAID_UI_DIR` 或同级 `src/ui/`，缺失时自动回退编译期内嵌资产                    |
| **SQLite 并发锁冲突（AGY / Codex）**       | 宿主正在写入会话库时，只读探测可能触发 `SQLITE_BUSY` 或阻塞宿主       | Rust 统一用 `SQLITE_OPEN_READ_ONLY` + 短超时，遇锁则跳过或拷贝只读快照兜底，绝不写 WAL/锁死宿主                           |
| **CLI 文案 / 退出码 / JSON 契约漂移**      | 现有 800+ 离线测试与 5 宿主技能模板对字段和退出码有强依赖             | R1–R4 全程复用现有 Node 测试套件作黑盒回归基准，逐命令、逐字段零差异对照后再删旧 JS                                       |
| **npm 零 `dependencies` 约束 vs 包体上限** | 5 平台单包全量打包二进制可能接近或超过理想下载体积                    | R1 产首个 release 二进制后即记录 5 平台实测体积，在 R6 前按数据决定保留单包或切平台 `optionalDependencies`                |

---

## 5. 各阶段验收命令与门禁

每阶段合并前必须全部通过：

```bash
# Rust 工作区门禁（rust/ 目录内）
cargo fmt --all --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked

# 仓库级 JS / UI / 格式门禁
git diff --check
npm run lint
npm run format:check
npm run sync:ui
npm test
```

分阶段定向回归矩阵：

```bash
# R1 · Drivers / Worker / Windows 监管
npm test -- drivers windows runtime/ask.test.mjs runtime/timeout-none-and-grace.test.mjs runtime/job-callbacks.test.mjs

# R2 · 全量 CLI / 宿主探测 / 生命周期
npm test -- runtime core

# R3 · 原生 stdio MCP 与 Codex Apps
npm test -- hosts/mcp-fast-path.test.mjs hosts/mcp-install.test.mjs hosts/codex-board.test.mjs hosts/codex-thread-workspace.test.mjs

# R4 · 原生 Sidecar / SSE / 静态缓存 / 控制面
npm test -- hosts/sidecar-sse.test.mjs hosts/sidecar-static-cache.test.mjs hosts/sidecar-trajectory-control.test.mjs hosts/board-cache-and-incremental.test.mjs hosts/workbench-multi-workspace-batch.test.mjs

# R5 · Flow SDK / DSH 桥接 / Installer
npm test -- flow hosts/dsh-sidebar-http.test.mjs hosts/dsh-sidebar-pinning.test.mjs hosts/installer-parity.test.mjs hosts/installer-receipts.test.mjs

# R6 · 发布门禁与 UI 护栏
npm test -- release hosts/ui-guardrails.test.mjs hosts/ui-keyed-patch-and-throttle.test.mjs
```
