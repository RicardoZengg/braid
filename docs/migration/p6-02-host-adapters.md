# P6-02 · 宿主/MCP/控制面/管理适配层收口与旧 UI 旁路清理验收记录

## 交付清单

1. **`braid-node` N-API 动作与管理策略桥接 (`rust/crates/braid-node/src/{lib,actions,admin}.rs` & `src/native-core.mjs`)**：
   - 在既有 18 项只读同步查询基础上，新增 `getActionHandshakeJson` 与 `invokeCoreActionJson` 桥接：
     - 统一派发/恢复前置决策（`dispatch_plan` / `recovery_selection` / `steer_preview` / `callback_retry_policy` 直接委托 `braid_core::dispatch`）；
     - 管理策略判定（`install_plan` / `registration_receipt` / `uninstall_scope` / `cache_policy` / `cli_contract` / `dsh_drift` / `update_policy` / `update_mode` / `compare_version`）；
   - 新增 4 项 `braid-node` Rust 单元测试覆盖动作握手、非法请求、安装回执、版本比较与更新策略；
   - `src/native-core.mjs` 保持 `js`/`auto`/`rust` 语义，业务拒绝/损坏/鉴权失败绝不静默回退，MCP stdout 保持 0 字节污染。

2. **安装后 MCP 与子进程回退收口 (`src/mcp-adapter.mjs`, `src/mcp/{in-process,exec}.mjs`, `src/installer.mjs`)**：
   - 引入统一包内适配器定位入口 `src/mcp-adapter.mjs`；`in-process.mjs` 不再以 `job-store.mjs` 是否存在猜测路径，而是依据 `braid-runtime.json` 指向的 `braidBin` 并校验版本匹配；
   - 分别在包内源码树、复制到临时插件目录的 MCP 副本、以及模拟升级后版本/路径失效三种场景下验证快路径命中与清晰诊断；已执行写请求绝不重复执行。

3. **控制面与 5 处重点旧 UI 旁路清理 (`src/control-actions.mjs`, `src/ui/parts/*`, `dsh/client.js`, `src/ui/braid-board.js`)**：
   - `inspector-banners.js` & `telemetry-strip.js`：移除浏览器端串联“先取消再重启”复合旁路（`cancelAndRetryStalled` / `stalled-cancel-retry` / `stalled-handoff`），停滞提示仅作只读建议，缺恢复证据时禁用重启；
   - `board-data.js` & `board-cards.js` & `recovery.js`：快捷重试仅按后端返回的 `recovery` 证据与 `restartJob` 能力启用，移除本地 CLI 命令回退与客户端按会话树推测归档范围的旁路，加入并发防重入与作用域代数校验；
   - `session-tree-ui.js` & `workbench-workspaces.js`：移除客户端按 lineage 推测 `turn_ids` 合并线程与删除后提升新 head 的旁路（`singleJobRow` 仅表达单条记录，线程范围以服务端 `session_tree` 为准）；
   - `inspector-aside.js` & `inspector-conversation.js` & `eslint.config.mjs`：删除前端重复的本地 Markdown 导出脱敏实现（`buildJobMarkdownExport` / `redactExportMarkdown`），导出严格走后端 `adapter.exportMarkdown` 并校验 `job_id` 与 `redacted_count`；
   - `settings-data.js` & `settings-sessions.js` & `job-manage.mjs` & `job-store.mjs`：设置页批量删除逐项绑定 `trajectoryId`、`executionId`、`recoveryRevision` 证据，缺证据禁用操作，忽略越界/迟到回执；
   - 运行 `node src/ui/sync-dsh-client.mjs` 保持 `dsh/client.js` 与 `src/ui/braid-board.js` 零漂移，`ui-guardrails` 与 `ui-keyed-patch-and-throttle` 全绿。

4. **管理命令规则收敛 (`src/installer-hosts.mjs`, `src/installer-codex-cache.mjs`, `src/contract-check.mjs`, `src/dsh-config-drift.mjs`, `src/update-check.mjs`)**：
   - 安装目标/部分失败/手动提示、Codex 缓存恢复、CLI 契约核对、DSH 配置漂移与更新策略（含 `_update_check` 尊重禁用设置）收敛到统一原生桥接，JS 仅执行宿主格式生成与副作用调用。

5. **P0-01 全量入口集合差审计 (`scripts/migration/p6-02-entry-audit.mjs`)**：
   - 覆盖全部 13 个入口面共 239 项：`unassigned=0`（`Rust bridge=23`, `adapter=125`, `JS transition=91`），UI 58 个片段 + 2 个生成包 `drift=0`。

## 验证结果

1. `cargo fmt --manifest-path rust/Cargo.toml --all -- --check`：通过（exit 0）。
2. `cargo clippy --manifest-path rust/Cargo.toml --workspace --all-targets -- -D warnings`：0 warning（exit 0）。
3. `cargo test --manifest-path rust/Cargo.toml --locked -p braid-node`：4 passed / 0 failed。
4. `cargo build --manifest-path rust/Cargo.toml --release --locked -p braid-node`：产出 `braid_node.dll` / `braid_node.node` 并通过全部原生桥接测试。
5. `node src/ui/sync-dsh-client.mjs`：`Up-to-date: dsh\client.js`（exit 0）。
6. `node scripts/migration/p6-02-entry-audit.mjs`：`P0-01: 13 surfaces, 239 entries, unassigned=0`（exit 0）。
7. 14 组宿主/UI/MCP/管理回归测试（含 `migration-p6-host-adapters`、`migration-p3-readonly-bridge`、`ui-guardrails`、`ui-keyed-patch-and-throttle`、`braid-board-workbench`、`v13-wave1-telemetry-ui`、`wave1-wave2-ui`、`workbench-multi-workspace-batch`、`mcp-fast-path`、`mcp-install`、`sidecar-trajectory-control`、`installer-parity`、`installer-receipts`、`update-check`）：全部通过。
