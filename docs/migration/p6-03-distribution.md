# P6-03 · 过渡包分发与回滚验收

2026-12-31，`p6/distribution`，基线 `e852bed`，npm 包 `@ricardozengg/braid@1.8.3`。
**仅验过渡包，未批准发布或退役。** Windows x64 本机已通过以下包级场景；没有把
`BRAID_CORE_BACKEND=rust` 当作写入已迁移的证据。当前绑定公开 v1 只读操作，派发、
写状态、监管、审批、投递和清理仍由 JS 实现。未改生产代码、npm 清单、默认值或原 CI。

## 复现与证据边界

```powershell
$env:BRAID_ROUTING_DEPTH = $null
node scripts/migration/p6-03-e2e-and-package.mjs
node tests/run.mjs runtime/migration-p6-distribution.test.mjs
git diff --check
```

[验收脚本](../../scripts/migration/p6-03-e2e-and-package.mjs) 输出一份 JSON，断言失败即非零。
需要 Node ≥20.6、npm、Git、tar 和已编译的绑定；这些是**验收环境**要求，不是 npm 用户的安装步骤。
优先使用 `BRAID_RUST_NODE_PATH`，否则查本工作树 `rust/target/release/braid_node.node`，再查
Windows 主仓 `D:/CodeApp/workSpace/braid-rust/rust/target/release/braid_node.node`。显式错误路径不改选。
直接运行和分发 CI 必须有可用绑定；[普通回归测试](../../tests/runtime/migration-p6-distribution.test.mjs)
只在没有构建产物且未设置 `BRAID_REQUIRE_RUST_NODE=1` 时允许单独跳过原生回滚，不记作通过。

临时目录限于 `rust/target/tmp/p6-*`，每轮重新建干净消费者、独立 HOME、配置、Git 仓和假目标，
设置 `GIT_CEILING_DIRECTORIES`、禁更新、隔离 npm 缓存。安装目录内单独建立消费者包作用域，
断言模块解析命中安装副本，避免同名包自引用到外层源码。CLI、MCP、控制动作和 worker 均取自
真实 tarball；仓库只提供验收代码、复制到临时目录的假驱动和 P0 清单。预加载观察器只记录
实际目标启动模式、取消命令和 worker 退出，不计版本及帮助探测。退出时清理临时副本。

## 三平台分发矩阵

| 平台 / 架构   | 原生 runner        | Node 20 | Node 22 | 其他本机证据            |
| ------------- | ------------------ | ------- | ------- | ----------------------- |
| Windows x64   | `windows-latest`   | 待 CI   | 待 CI   | `v26.15.0` 本次实测通过 |
| macOS arm64   | `macos-latest`     | 待 CI   | 待 CI   | 无                      |
| macOS x64     | `macos-15-intel`   | 待 CI   | 待 CI   | 无                      |
| Linux x64     | `ubuntu-latest`    | 待 CI   | 待 CI   | 无                      |
| Linux arm64   | `ubuntu-24.04-arm` | 待 CI   | 待 CI   | 无                      |
| Windows arm64 | 未列入本次矩阵     | 未验证  | 未验证  | 不得据此宣称支持        |

[独立 workflow](../../.github/workflows/rust-core-release.yml) 提供手动触发和面向 `migration/**`
的非草稿 PR 检查。使用原生架构而非只交叉编译，检查 Node 架构，核对 `rust-toolchain.toml`
固定 `1.101.0`，执行 fmt、Clippy（警告即错）、锁定依赖的 workspace tests 和 `braid-node`
release 构建。将 DLL、dylib 或 so 复制为 `.node`，非空且不超过 **8 MiB/件**，写出并复核
`SHA256SUMS`，再跑同一包级脚本。手动成功任务只保留 7 天候选绑定及清单供审查，无发布步骤。
8 MiB 是 CI 防膨胀阈值，不是最终体积授权；同一任务生成的哈希不替代来源认证或签名。
终端用户不需安装 Rust，也不允许安装脚本联网补件。

本机复用主仓 release `.node`，大小 **2,084,352 B**，SHA-256
`de2066ab232eaee432de8899ea7e5b3d74b53b8b75039ad50246f9226602cf53`。
仓库规格为 `braid-node 0.1.0` / `napi 3.18.0` / Node-API 8，实测握手版本 1；
未从该文件反推构建提交或工具链证明。本机没有触发远端 CI，未重建三平台产物。

## 真实包审计

Windows x64，Node `v26.15.0`，npm `12.2.3`，Git `2.54.0.windows.1`。
`npm pack --dry-run --json` 与 `npm pack --json --pack-destination <tmp>` 逐文件一致，
另以 `tar -tf` 比对实际归档，离线 `npm install --ignore-scripts --no-save`，核对安装清单与文件。

| 项目             | 实测                                                                                                                |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| 白名单           | `package.json` 加 `files` 声明；273 个文件，压缩 1,632,973 B，解压 5,997,478 B                                      |
| tgz SHA-256      | `adc1081a5dc7371eb98724a45ea727a8a7e0478fa414e8b790480974f6a2aa43`                                                  |
| 禁入项           | `rust/`、`prototypes/`、`scripts/migration/`、原生库、运行时依赖、安装钩子均为 0                                    |
| `js` / `auto`    | CLI 空仓 `status` 退出 0；MCP `initialize`、`tools/list` 仅 JSON-RPC 帧，14 个工具；时间线分别为 `js`、`js/missing` |
| 强制 `rust` 缺件 | 安装包 `readJobEventTimeline` 进程退出 1，`capability_unavailable` / `not_applied`；无轨迹或事件文件创建            |
| 三种模式共同检查 | `--help`、`--version` 均退出 0，版本与清单一致                                                                      |

`status` 仍走 JS，故缺件反例直接调用包内依赖原生能力的时间线入口；这不证明当前过渡包
在缺件时会阻止所有业务写入。最终包必须另做禁用 JS 后的写操作负例。

## 五条贯通场景

下表 `actual_backend` 为本轮安装包 JS 业务路径及实际完成任务的时间线读取命中值；
强制 `js`、指定不存在的绑定，读真实事件后核对后端和字节偏移。不是五条 Rust 写入差分。

| 场景 / 实现 | 输入与入口                                                                                                       | 返回与落盘对账                                                                                                                                  | 外部动作                                                   |
| ----------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 1 · `js`    | A 项目 `off`，控制面全局补丁 `auto_safe`；B `review` 预览，同一 `last` 会话争 1 席                               | A 仍 `off`，B 可自动路由；在途预留挡住第二次请求 `session_budget_exhausted`，明确未启动 `launch_failed` 后重试成功。占用 `0→1→0→1`，B 仅 1 任务 | 预览 0；竞争 1 认领、0 启动；重试 `exec` 1                 |
| 2 · `js`    | CLI `send first`，MCP stdio `braid_wait 1s`，宿主 `detail`，取消并 `restart`，旧 worker 迟到                     | 退出码 2、非协议错误，等待前后完整状态一致；按 ID、启动时间、执行标识核对三处；旧完成对旧 ID 与新运行均被拒，最终 `canceled→done`               | `exec` 2，取消 1                                           |
| 3 · `js`    | 内仓 staged 任务建 `nested` worktree，`git rev-parse HEAD` 验证，改变 HEAD，CLI 审批，目录已移除但分支未删时中断 | 活动期强制清理被拒；验证由 `current` 变 `stale`，`verify_gate_blocked`，仍待审批。重试清掉遗留分支，原仓 HEAD 不变，外仓无任务                  | `exec` 1，审批放行 0，清理重试 1                           |
| 4 · `js`    | 并行 DAG 先发 slow，fast 先完成；CLI 与 MCP `braid_flow` 并发审批 ship，重跑 slow，晚到旧报告、检查点及回调 ACK  | 一方启动、一方 `already_running`；第 3 轮保留 fast，ship 重新待审。第 2 轮回执只留历史；旧写入被拒，历史 trace 3 步不变，只追加新 slow ID       | 假 Codex 3、Claude 1，双审批只启动 1 个父 worker，假回调 1 |
| 5 · `js`    | CLI 目标完成，假 DSH 收到后断开；新进程重扫，探测抛错                                                            | `unknown` 与同一回执键保留，`done`；结果文件与 CLI 返回均逐字节不变（本次正文 162 B）                                                           | `exec` 1，接收 1，补投 0，探测 1，删除 0                   |

场景 1 只注入确定未启动的失败，不拿 JS 的异常释放行为证明“启动结果未知”也能释放；
该差异见 [P5-04](p5-04-dispatch.md)。场景 3 模拟清理两步之间的磁盘状态，不是真机断电。
场景 4 的 trace 保留合法历史，按子任务 ID 检查隔离，不要求删除旧轮次。

## 回滚演练

1. 指向上述 release 绑定，强制 `rust`，发送 `before`，暂停新派发，等原 worker 完成并退出。
   新进程调用时间线和 `query.status`，确认真实 Rust 命中、任务 ID、`done` 及事件字节数（本次 851 B）。
   为独立过期日志落盘一条带文件身份的待清理计划，不把活跃轨迹列入计划。
2. 强制 `js` 且令绑定不可见，重启读取同一 `state.json` 与事件文件，核对完整时间线、身份、
   结果和只读前后状态 SHA-256。原样 `continue after`，必须复用会话、关联上一任务。
3. JS 执行待清理计划，移除过期日志 1 个，再次执行无计划。原任务的 spec、事件、报告和
   终态元数据哈希不变；2 个任务完整保留，实际只启动 `exec` 和 `resume` 各 1 次。
   **重复执行 0、丢失 0、轨迹转换 0、未删除轨迹目录**。未验证独立旧版本回装或 Rust 写入。

## 退役审查与待审批项

- 调用 [P0-01](p0-01-contracts.md) 的 `scanInventory` / `checkMapping` 双向核对：CLI 28、
  extra 30、control 39、MCP 14、Apps 17、fast 7、actions 7、Codex 36、DSH 7、Sidecar 32、
  Flow 4、background 15、implicit 3。入口集合有重叠，不等于已完成 Rust 接管的业务数。
- 脚本按哈希核对 13 个生产模块与安装副本：`config`、`routing`、`job-store`、`job-events-stream`、
  `dispatch-service`、`job-worker`、`worktree`、`flow/checkpoint`、`flow/staged-runner`、
  `job-callbacks`、`dsh-report-reinject`、`host-session-sync`、`native-core`。保留显式 `js`、
  `auto` 和缺件隐式降级；未删除任何生产 JS 核心。矩阵未覆盖组合不能按通过处理。
- **待用户确认，`approved=false`**：完成 P6-01/02 集成复测，逐业务动作补 Rust 调用证据、
  差分与旧判断删除记录；复核动态导入、内部 worker、定时器、UI 源片段和生成包。
  补齐三平台真实 CI、W 门槛、AGY/DSH/Codex Desktop 真机和复制安装路径，再决定支持范围。
- 单独审批预编译绑定来源、签名/校验、体积、平台选择、npm 白名单与工程规则；审批后才考虑
  移除 JS 业务核心、开关及隐式降级。最终包另验独立安装、缺件/损坏/版本不符时副作用前拒绝、
  明确重装提示、回装上一兼容版本后读写与清理。未满足前停留在过渡包，不发布。
