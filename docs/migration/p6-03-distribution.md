# P6-03 · Rust 单后端安装包验收

`retire/js-core` 完成的是**退役 JS 核心**，不是 npm 发布审批。`@ricardozengg/braid` 的 CLI、MCP、宿主、驱动和 Flow 接口仍是 JS 适配器；它们不再选择另一套 JS 核心。旧的过渡包演练记录在 `200c589` / `0906aad`，不再是当前版本的回滚步骤。

## 复现

在仓库根目录使用 Node ≥20.6、npm、Git、tar 和已编译的本机 `braid_node.node`：

```powershell
$env:BRAID_ROUTING_DEPTH = $null
$env:ANTIGRAVITY_CONVERSATION_ID = $null
$env:BRAID_CORE_BACKEND = $null
node scripts/migration/p6-02-entry-audit.mjs
node scripts/migration/p6-03-e2e-and-package.mjs
node tests/run.mjs runtime/migration-p6-distribution.test.mjs
```

[分发脚本](../../scripts/migration/p6-03-e2e-and-package.mjs) 优先使用 `BRAID_RUST_NODE_PATH`，否则只用当前工作树的 `rust/target/release/braid_node.node`。缺件不能跳过或改用其他仓库的产物。脚本输出 JSON，任何断言失败均非零退出。

`npm pack --dry-run --json`、实际 `npm pack` 和 `tar -tf` 三者的清单必须一致。检查 `files` 白名单、零运行时依赖、无安装钩子；不打包 Rust 源码、原型、迁移脚本或原生库。脚本在 `rust/target/tmp/p6-*` 下用 `npm install --offline --ignore-scripts --no-save` 安装真实 tarball，并核验模块解析指向安装副本而不是仓库源码。`pack` 报告版本、文件数、压缩/解压大小和 SHA-256；`compatibility` 另报绑定大小、SHA-256 和协议版本。

**当前 tarball 不含 `.node`**。本次验收把独立暂存的绑定路径传给安装副本和子进程，不能推断只装 tarball 即可执行核心操作。运行时未指定路径时会优先查包内 `native/<platform>-<arch>/braid_node.node`，再查包根下的 `rust/target/release/braid_node.node`。不在安装时下载或编译代码。

## 缺件与开关

每个场景使用独立的 HOME、`.braid`、Git 仓和假驱动；禁用更新检查，隔离 npm 缓存。观察器记录目标实际启动、取消、父 worker 和退出次数。负例比较操作前后的目录项、修改时间和文件内容哈希，包括轨迹、仓库与动作日志。

| 条件                      | 必须观察到的结果                                                                                                                                                                                                  |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 真实绑定，未设后端开关    | CLI `status` 可用，实际后端 `rust`；MCP stdio `initialize`、`tools/list` 和 14 个 `tools/call` 均成功，调用集合与清单一致，stdout 只有 JSON-RPC 帧。                                                              |
| 无绑定或显式路径不存在    | `--help`、`-h`、`--version`、`-v` 仍退出 0。`status`、`observe`、`send`、`result`、`prune` 退出 1，stderr 提示重装或回装旧版；安装包对应接口抛出 `capability_unavailable` / `not_applied`。空仓也不新建轨迹目录。 |
| `BRAID_CORE_BACKEND=auto` | 仍要求 Rust，缺件不降级。损坏、版本不匹配及修复后重试另见 [P2 绑定测试](../../tests/runtime/migration-p2-node-binding.test.mjs) 和 [P3 桥接测试](../../tests/runtime/migration-p3-readonly-bridge.test.mjs)。     |
| `BRAID_CORE_BACKEND=js`   | 即使绑定存在，也在调用前拒绝并提示 JS 已退役。取消该变量才能使用当前版本。                                                                                                                                        |

## 五条贯通场景

各行输出 `input`、`output`、`disk`、`actions`，读取完成任务的真实事件文件，核对 `actual_backend === 'rust'`、非空时间线和字节偏移；不以设置环境变量代替命中证据。

1. **routing**：A 的项目覆盖不影响 B。预览零派发，同一会话竞争最后一席只认领一次；明确未启动的失败释放额度，重试后预算 `0→1→0→1`，只启动一个目标。
2. **lifecycle**：CLI 发起，MCP 等待超时返回 `exit_code=2` 且不改状态；控制面核对执行身份。取消时仅容忍 `cleanup_timeout`，仍要求 `wait` 退出 4 且原 worker 确认退出，再重启。迟到结果不能覆盖任一执行。
3. **nested**：内仓创建工作树，运行中拒绝清理。改变 HEAD 使验证过期，审批被 `verify_gate_blocked` 拦截。取消流程后模拟目录已移除但分支尚在：Rust 拒绝凭名字删除未登记分支；核对原 HEAD、恢复同一工作树登记后再清理，外仓和主分支不变。
4. **flow**：并行 DAG 乱序完成，缺件时不能批准待审阶段。恢复后 CLI 与 MCP 并发审批，只有一个父 worker 启动；另一方看到 `already_running` 或明确的快照冲突。重跑只重置受影响阶段，旧报告、检查点及迟到回调不能覆盖新轮次。
5. **delivery**：真实待投递回执在缺件时不变，宿主调用为零。恢复后模拟 DSH 收到消息但 ACK 丢失；重启重扫不补投，`unknown` 回执和结果保留，探测失败不导致删除。

## 数据兼容与退役审查

- 直接解析 `~/.braid/trajectories/<workspace>/state.json`、任务 spec、终态元数据和逐行 NDJSON 事件。独立进程读取同一任务的 Rust 时间线及 `query.status`，核对身份、终态和字节数。
- 在磁盘上预留一项可清理的过期文件。移除绑定访问后，续问、`prune` 和清理重试不得启动目标、改写状态或删除文件。恢复绑定后读取同一轨迹，续问沿用会话，仅删除计划内文件一次；保留两条任务和首轮文件哈希，实际启动为 `exec`、`resume` 各一次。
- [入口审计](../../scripts/migration/p6-02-entry-audit.mjs) 核对 P0 的 13 面 239 项、SDK、触发器和 UI 同步；要求 `Rust bridge=114 adapter=125 JS transition=0`、`unassigned=0`。另比对 13 个关键模块与安装副本哈希。`retirement` 的 `retired`、`forced_js_blocked`、`missing_binding_fail_closed` 均须为 `true`。静态归属不替代运行验证。
- **回滚是版本操作**：暂停派发，等原监管者收尾，核对执行身份、轮次、回执和清理计划；不自动重试未知结果。需要回滚时，回装上一已验证兼容的版本并重启入口，不转换或删除轨迹。本次验证的是缺件保护与恢复绑定后的数据兼容，未实测独立旧版回装。

## 发布边界

[发布验证工作流](../../.github/workflows/rust-core-release.yml) 配置 Node 20/22 × Windows x64、macOS arm64/x64、Linux x64/arm64，共 10 个组合。每个原生 runner 核对架构、Rust 工具链 `1.101.0`、格式、Clippy、测试和锁定依赖的 release 构建，校验绑定 SHA-256 与 8 MiB 上限后运行同一分发脚本。手动任务只保留候选件 7 天，不发布。

本次本机环境为 Windows x64、Node `v26.15.0`，复用已有绑定。`pending_elsewhere` 是本次运行未覆盖的矩阵项，不代表远端 CI 结果。`approved: false` 保留发布审批边界；产物来源与签名、随包分发方式、跨平台 CI 和 AGY、DSH、Codex Desktop 真机验证须另行确认。
