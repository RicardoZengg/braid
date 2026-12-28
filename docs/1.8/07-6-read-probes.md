# 07-6 · 等待与列表读取

[阶段 07 总览](07-windows-dsh-overhead.md) · P1 · 前置 [01](01-session-monitoring.md)、[07-1](07-1-baseline.md) · P02、P03

**先测每次读取触发的系统命令数。** 当前 [createWorkerProbe](../../src/process-tree.mjs#L274) 已惰性取一次身份表，[refreshJobs](../../src/job-store.mjs#L283) 已把同一个 probe 传给整批记录。优先查重复创建和跨批过期。已有路径达标时保留实现与回归证据。

审查时向同一个 probe 注入假表，连续判定同一条 PID 复用记录 500 次，只调用一次取表函数。该结果只覆盖函数内复用。列表、等待和侧栏是否在遍历中重复创建 probe，要从各自入口另测。

## 各入口的复用范围

| 入口                                                                                           | 同批共享                                                                                             | 必须重新核验                                                                                            |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [单任务等待](../../src/commands/lifecycle.mjs#L130)、[批量等待](../../src/batch-wait.mjs#L285) | [createWaitProbe](../../src/watch-wait.mjs#L32) 用微任务清空本批快照。保留订阅前、订阅后两次状态读取 | 后续文件事件和无事件回退唤醒时重新取证，不能复用上次的存活结论                                          |
| [CLI 状态](../../src/job-status.mjs#L67)、[MCP 进程内读取](../../src/mcp/in-process.mjs#L119)  | 同一批按任务读身份，纯终态列表无需启动探测                                                           | 新请求或新执行重新判断。CLI、MCP 快慢路径保持同一语义                                                   |
| [工作台列表](../../src/sidebar-state.mjs#L101)、[详情](../../src/sidebar-detail.mjs#L413)      | 一次授权范围内的读取按批取表，隔离各轨迹、任务和轮次的业务结论                                       | 可见视图按 [05](05-workbench.md) 复查。ETag 或忙碌缓存不能遮蔽静默退出，隐藏视图不新增定时器            |
| [取消与收尾等待](../../src/commands/cancel-tree.mjs#L294)                                      | 同轮遍历可批量核对 worker 与目标进程                                                                 | 取消前重新读取最新执行。清理发信号由 [07-3](07-3-lifecycle.md) 独立核验，禁止使用列表或上一轮等待的缓存 |

## 实施与验收

1. **区分频率和批量。** 同一批对每行做轻量 PID 存活检查，不代表每行都要启动外部命令。记录每次读取的任务数、实际身份表启动数、唤醒原因和耗时。同步只读接口维持返回契约，系统查询在状态锁外完成，读取不修改轨迹。
2. **保留四态。** 匹配、已退出、已复用、未知沿用 01。缺行或权限失败不能误判退出。等待、删除和纠偏各自在执行前重新核验当前轮次。不要把同步的 `check()` 直接改为返回 Promise，[watchWait](../../src/watch-wait.mjs#L84) 当前按真值判断。
3. **P02。** 使用 1、50、200、500 条终态列表，再混入运行中、缺身份和 PID 复用任务。默认身份查询路径下，纯终态批次取表 0 次，有需要的同批最多 1 次。逐项加单任务等待、批量等待、可见侧栏和详情，分别计数，再与 07-4、07-5 并发运行。空闲时无新增后台轮询。
4. **P03。** 第一次读取身份 A，随后不写文件，把表改为同 PID 的 B。下一次有效回退复查应发现复用，不能等 B 退出或耗尽取消窗口。另测订阅间隙写入、无关文件事件、拒绝访问、旧执行迟到和 `--fail-fast`。退出后检查监听器与计时器已释放。

复用 [M06 等待测试](../../tests/runtime/watch-wait.test.mjs#L277)、[跨 Worktree 的 M01–M03](../../tests/runtime/repo-family.test.mjs#L413)、[工作台缓存](../../tests/hosts/board-cache-and-incremental.test.mjs)和 [MCP 快路径](../../tests/hosts/mcp-fast-path.test.mjs)。将规模与成本曲线交给 [08-B](08-performance-validation.md)。

## 本轮实现与验证

- [x] `createWaitProbe` 继续按一次同步读取批次复用身份表。列表、批量等待和单任务等待都沿用同一批 probe。等待的审批收尾与提前退出输出复用已经取得的状态，不再无条件追加一次进程查询。
- [x] 工作台详情支持注入批次 probe。线程轮次、血缘来源和审批证据共用该 probe，详情页的一次授权读取不会因遍历同一 PID 的多个业务字段而重复取表。
- [x] 在 `tests/windows/process.test.mjs:1158` 增加 500 次同一 PID 复用判定，身份表只读取 1 次。在 `tests/hosts/board-cache-and-incremental.test.mjs:297` 增加详情线程与血缘读取的批次复用回归。
- Windows、Node `v26.15.0` 当前工作区运行 `npm test -- tests/windows/process.test.mjs tests/runtime/watch-wait.test.mjs tests/hosts/board-cache-and-incremental.test.mjs`，67 项通过，0 项失败。
- `npm test -- tests/runtime/wait-early-exit.test.mjs tests/runtime/wait-inline.test.mjs tests/hosts/mcp-fast-path.test.mjs`，23 项通过，1 项跳过，0 项失败。跳过项是 POSIX 专用信号场景。
- 修改文件的定向 ESLint 检查通过。全量 `npm run lint` 仍有工作区既有的 `src/ui/parts/workbench-navigation.js`、`src/ui/parts/workbench-sidebar.js` 报错。`npm run format:check` 仍有既有的 `.ccpanes/.cache/skills-linked-codex.json`、`.claude/settings.local.json` 和 `src/ui/parts/workbench-navigation.js` 未通过。

## 追加验证 · 入口计数与静默复查

Windows、Node `v26.15.0`，基于 `eba48f5` 的未提交工作区。使用临时 Git 仓库和独立轨迹，统计默认进程查询实际启动的系统命令。每种规模单次采样，耗时包含读取、解析与投影，不作为性能阈值。完整成本曲线仍交给 [08-B](08-performance-validation.md)。

### P02 列表和详情

每格为纯终态 / 再加入 3 条任务的墙钟毫秒数。新增任务分别为身份匹配、缺身份和 PID 复用。CLI 调用 `jobStatusOutcome`，MCP 调用 `runInProcess`，工作台调用列表和详情读取函数，不计客户端冷启动和渲染时间。

| 终态条数 |     CLI |     MCP | 工作台列表 |  单条详情 |
| -------: | ------: | ------: | ---------: | --------: |
|        1 | 2 / 421 | 3 / 368 |   13 / 381 | 425 / 380 |
|       50 | 1 / 362 | 1 / 364 |   49 / 420 | 391 / 383 |
|      200 | 1 / 375 | 1 / 381 |  167 / 494 | 410 / 416 |
|      500 | 1 / 365 | 2 / 338 |  420 / 605 | 378 / 361 |

- 四档规模的三个列表入口均为纯终态 0 次、混合批次 1 次。CLI 和 MCP 列表文本一致。详情选择带存活 PID 和身份的终态记录或运行记录，均为 1 次。前者由 `recoveryEvidence` 核验退出，保留这次安全检查。未观察到锁内取表，各次读取前后 `state.json` 字节相同。
- [入口回归](../../tests/hosts/mcp-fast-path.test.mjs)只替换系统命令返回值，复用默认 PID 检查和解析逻辑。覆盖同 PID 不同身份、缺行、携带旧 ETag 再读和只读约束。

### P03 等待

| 入口及唤醒原因                  | 任务数 | 修改前取表次数 | 修改后取表次数 | 退出码 |
| ------------------------------- | -----: | -------------: | -------------: | -----: |
| 单任务，等待窗口为 0            |      1 |              2 |              1 |      2 |
| 单任务，首次读取发现 PID 已复用 |      1 |              2 |              1 |      3 |
| 批量，首次判定 `--fail-fast`    |      2 |              2 |              1 |      3 |
| 批量，初读及一次 200 ms 回退    |      2 |              3 |              2 |      2 |

- 订阅前后仍同步读取两次。等待期间保留订阅，每次有效事件或回退重新取表。输出前重读任务，只对 `sameWorker` 成立的记录复用本次证据。订阅间隙切换执行轮次会重新取表，避免误报新 worker 的 PID 被复用。取消和清理仍独立核验。
- [等待回归](../../tests/runtime/watch-wait.test.mjs)覆盖连续两次无写入回退，第二次将同一 PID 的身份从 A 换为 B。单任务和批量均在第三次取表时发现复用并退出。另测订阅间隙换轮次、无关通知、事件触发后不重复检查及监听释放。

### 07-4、07-5 和 07-6 并发样本

两个独立 Node worker 使用 `runStreaming`、DSH 驱动和 `wireWorkerCancelSignal`。受控 Node 目标每 100 ms 发送工具开始、文本和工具结果，未调用真实 DSH 服务。批量等待回退设为 2 秒，每 4.2 秒读取工作台列表和详情。Windows 会将进度写入上报为 `change/jobs`。10 秒定位样本收到 309 次此类通知，批量等待取表 16 次。过滤后只接受 `state.json` 或缺少文件名的通知，10 秒复测收到 367 次 `change/jobs`，取表 4 次。

- 30 秒样本给第二个 worker 的首次树探测额外注入 5511 ms 延迟。共收到 1176 次 `change/jobs`。单任务初读取表 1 次，批量等待初读和 9 次回退共取表 10 次，列表和详情各读 7 次、各取表 7 次。四项累计取表耗时依次为 555、6727、4526、4957 ms。
- 两个 worker 各核验 owner 身份 7 次，树探测分别为 9、8 次，并发峰值各为 1。两者的系统命令启动数分别为 17、16 次，峰值常驻内存分别为 82736、83112 KiB。批量等待退出码为 0，结束时在途探测和文件监听器均为 0。
- 初版夹具在子进程退出后才由父进程写终态，等待可能先观察到 PID 消失并返回 3。以上通过样本按 worker 发布顺序，在退出前写结果和终态元数据。样本验证读取和并发行为，未覆盖真实宿主渲染及阶段 07 的全部基线对照。

### 最终回归

- `npm test` 共 1075 项，1072 项通过、3 项跳过、0 项失败。手动删除和指定轨迹删除的 4 个故障用例已按批量接口断言 `failed` 和 `results`，仍检查状态与原始文件未被破坏。
- 12 个专项测试文件复跑共 191 项，190 项通过、1 项跳过。与全仓同时运行时，`braid_result` 有一次预热中位耗时 17.8 ms，超过 15 ms 门槛。保留原门槛，单独连续 3 次和专项复跑均通过。
- `npm run lint`、本次修改文件的 Prettier 和 `git diff --check` 通过。`npm run format:check` 仍报告两个本地文件 `.ccpanes/.cache/skills-linked-codex.json` 和 `.claude/settings.local.json`，本次未修改。

## 2026-12-28 缺陷收口（等待与 Flow 高频 PowerShell 扫表治理）

实机复现（`Windows_NT 10.0.26300`，Node `v26.15.0`）：单任务/批量 `wait` 每 200 ms 回退检查 `progress.json` 时，`createWaitProbe()` 每次清空快照并同步拉起 `powershell GetProcesses()`，30.5 秒离线 DSH `send --wait` 仅等待端就启动 64 次 PowerShell（总计 73 次，15.5 秒样本累计 PowerShell CPU 20.70 s、峰值工作集 159.4 MiB）。同时 `src/flow/runtime.mjs`（80 ms 轮询）、`src/flow/staged-runner.mjs`（250 ms 回退）与 `src/flow/staged-retry.mjs`（80 ms 轮询）均在等待子任务时无缓存调用 `liveJobStatus` / `createWorkerProbe`，10.5 秒离线 Flow 启动 67 次 PowerShell（外层 29 + 内层 29 + worker 9）。

### 改动要点

- [src/watch-wait.mjs](../../src/watch-wait.mjs)：导出 `DEFAULT_WAIT_IDENTITY_RECHECK_MS = 5_000`（与 07-5 owner 复查周期一致）；`createWaitProbe` 增加可选 `identityRecheckMs`（默认 `0` 保持直调兼容）。窗口内每次回退仅做零子进程 `kill(pid, 0)`：`ESRCH` 立即返回 `exited`，存活时复用带真实 `checked_at` 的上次实测结果；`!sameWorker` 或 `matched -> EPERM` 立即失效重查；同批次已有任一任务触发真实取表时其余任务免费对齐，防止错峰放大。
- [src/commands/lifecycle.mjs](../../src/commands/lifecycle.mjs) 与 [src/batch-wait.mjs](../../src/batch-wait.mjs)：默认接入 `DEFAULT_WAIT_IDENTITY_RECHECK_MS`，保留取消/清理独立核验。
- [src/flow/runtime.mjs](../../src/flow/runtime.mjs)、[src/flow/checkpoint.mjs](../../src/flow/checkpoint.mjs)、[src/flow/staged-runner.mjs](../../src/flow/staged-runner.mjs)、[src/flow/staged-retry.mjs](../../src/flow/staged-retry.mjs)：统一切换为事件驱动 `watchWait({ watchFile: 'state.json' })` 与节流 `createWaitProbe`，取消宽限期保持未缓存实时核验。

### Windows 实机前后对照（离线 mock DSH，非在线模型）

| 场景                                      | 修复前 PowerShell 次数             | 修复后 PowerShell 次数                             | 同步阻塞 / 资源变化                        |
| ----------------------------------------- | ---------------------------------- | -------------------------------------------------- | ------------------------------------------ |
| 30.5 秒离线 DSH `send --wait`             | 73（等待端 64 + worker 9）         | **15**（等待端 **6** + worker 9）                  | 等待端 **-90.6%**，同步等待阻塞仅 `1.78 s` |
| 15.5 秒离线 DSH `send --wait`（CPU / WS） | CPU `20.70 s` · 峰值 `159.4 MiB`   | **10** 次 · CPU **`5.22 s`** · 峰值 **`99.8 MiB`** | CPU **-74.8%**，峰值 WS **-37.4%**         |
| 10.5 秒离线普通 Flow `flow --wait`        | 67（外层 29 + 内层 29 + worker 9） | **15**（外层 **3** + Flow 内层 **4** + worker 8）  | 外层+内层等待 `58 → 6`（**-89.7%**）       |
| 10.5 秒离线 Staged Flow `flow --wait`     | 未测（原每 250 ms 无缓存扫表）     | **15**（外层 **3** + Flow 内层 **4** + worker 8）  | 与普通 Flow 一致，同步等待阻塞仅 `1.85 s`  |

- 回归覆盖：[tests/runtime/watch-wait.test.mjs](../../tests/runtime/watch-wait.test.mjs) 新增默认参数 200 ms 回退取表次数上限、零取表 `ESRCH`、worker 变更重查、错峰批量对齐、`EPERM` 失效与 `identityRecheckMs` 边界 PID 复用捕获；[tests/flow/lifecycle.test.mjs](../../tests/flow/lifecycle.test.mjs) 新增 `awaitDetachedJob` 与 `runStagedWorkflow` 取表次数受限回归。
- 后台 worker 的 5 秒异步进程树扫描仍按 07-4 / P03 保留（Windows Job Objects 留至 v1.9.0）。

### 2026-12-28 剩余项收口（批量 PID 复用、普通并行 Flow 合并与 P02 / 可见窗口实测）

- **批量等待 PID 复用缓存**：[src/watch-wait.mjs](../../src/watch-wait.mjs) 新增 `workerSnapshot` 冻结 `sameWorker` 字段，`createWaitProbe` 缓存已确认的 `reused` 身份证据（保留原 `checked_at`，不缓存业务 `crashed` 状态，迟到终态报告仍由 `inspectJob` 覆盖；换轮次或身份字段变更立即失效重查；`identityRecheckMs: 0` 维持无缓存）。Windows 实机 2700 ms 批量等待对照（2 个真实存活进程、默认 200 ms 回退）：双匹配对照组、异常组（`[live, reused]`）与反序异常组（`[reused, live]`）实际启动 PowerShell 均为 **1 次**（修复前异常组为 7 次），退出码均为 `2`。
- **普通并行 Flow 共享查表**：[src/flow/runtime.mjs](../../src/flow/runtime.mjs) 在同一 Flow 上下文复用 `ctx.childWaitProbe`（启用 `refreshPeers: true`，退出时 `forget(jobId)`，取消宽限期保持未缓存 `liveJobStatus` 独立核验）；[src/watch-wait.mjs](../../src/watch-wait.mjs) 在 `refreshPeers` 分支趁同批进程表有效顺带复核其余等待中 peer 并对齐 5 秒到期时间（兼顾缺省 `jobs` 回退）。实机 3 并发 `awaitDetachedJob` 运行 6.2 秒（跨 5 秒边界）仅触发 **2 次**真实 PowerShell。
- **共享调度器收口**：`createWaitProbe` 现维护显式 `waiters` 注册表，以每个 waiter 的 `nextDueAt` 计算唯一身份复核 timer；到期时集合化取出 due waiter，并在同一轮复用进程表，文件监听仍由各 waiter 独立持有。`awaitDetachedJob` 注册可重新读取当前 job 的 getter；完成、取消、执行轮次变化和 `reused` 证据都会释放或停止对应调度，避免旧执行沿用身份结论或 timer 空转。
- **调度器回归**：[tests/runtime/watch-wait.test.mjs](../../tests/runtime/watch-wait.test.mjs) 覆盖 waiter 注册、`nextDueAt` 对齐、唯一 timer、到期集合、teardown 与 `reused` 不空转；[tests/flow/lifecycle.test.mjs](../../tests/flow/lifecycle.test.mjs) 覆盖 3 个并行 `awaitDetachedJob` 跨 5 秒边界的共享取表、执行轮次变化和 Flow 隔离。

#### P02 并发 Flow 与峰值工作集实机样本（离线 mock DSH，50 ms Win32 采样器）

| 场景                                                     |      总 PS 次数 | 拆分（外层 / 内层 / 身份+owner / 树 / 侧栏） | PS 累计 CPU | 平均 WS（全样本 / 活跃） | 峰值组合 WS（并发 PS） |                               单 worker 树并发峰值 / 残留 |
| -------------------------------------------------------- | --------------: | -------------------------------------------- | ----------: | -----------------------: | ---------------------: | --------------------------------------------------------: |
| 3 并发 10.5 s 普通 Flow（同口径对照）                    | **32**（前 37） | 3 / **5**（前 9） / 12 / 12 / 0              |     17.16 s |       67.99 / 139.09 MiB |        312.50 MiB（4） |                                                     1 / 0 |
| 1 worker · 30 s 普通 Flow                                |              30 | 7 / 7 / 8 / 8 / 0                            |     13.67 s |        19.83 / 60.52 MiB |        168.66 MiB（2） |                                                     1 / 0 |
| 2 workers · 30 s + 每 4 s 侧栏读                         |              63 | 7 / **8** / 16 / 16 / 16                     |     26.34 s |        43.10 / 91.90 MiB |        258.44 MiB（4） |                                                     1 / 0 |
| 3 workers · 30 s + 侧栏 + 150 ms 密集工具 + 5.5 s 慢查询 |              79 | 7 / **8** / 24 / 24 / 16                     |     37.56 s |       72.37 / 115.54 MiB |        362.03 MiB（5） |                                                 **1** / 0 |
| 3 workers · 密集工具 5 s 中途取消                        |              25 | 外层+取消 6 / 内层 7 / 6 / 6 / 0             |     12.70 s |       87.26 / 152.00 MiB |        451.37 MiB（6） | 1 / 0（`cancel` 2.10 s，exit 4，3/3 `cleanup_confirmed`） |

- 结论：`refreshPeers` 将 30 秒 2–3 并发普通 Flow 的内层查表稳定压缩在 **8 次**（不再随并发数线性增长），密集工具事件与 5.5 秒慢查询未突破单 worker 树探测并发上限 `1`；组合峰值工作集（312–362 MiB）主要来自多子 worker 并行期各自的 5 秒异步树扫描与 owner 核验重叠（按 P03 约束保留，留至 v1.9.0 Job Objects 治理）。

#### 四组可见窗口归因对照（12 ms Win32 `EnumWindows` / `IsWindowVisible` 采样）

| 组别                                                       | 追踪后台进程数（按名称）                                                                       | 追踪树内可见窗口数 | 退出残留 | 说明                                        |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | -----------------: | -------: | ------------------------------------------- |
| 1. 宿主空闲（5 s）                                         | 0                                                                                              |              **0** |        0 | 基线                                        |
| 2. 离线 DSH 后台 `send`（4 s）                             | 9（`git` 3、`conhost` 6；追踪 PS 3）                                                           |              **0** |        0 | `status=done`                               |
| 3. 离线 DSH `send --wait`（4 s）                           | 11（`git` 3、`powershell` 1、`conhost` 7；追踪 PS 5）                                          |              **0** |        0 | exit 0                                      |
| 4a. 真实 DSH 0.4.0-rc.1 直调（隔离回环 + `pwsh` 只读工具） | 6（`cmd` 1、`DeepSeek Harness` 2、`pwsh` 1、`conhost` 2）                                      |              **0** |        0 | 实测执行 `pwsh` 并返回 `BRAID_P04_PROBE_OK` |
| 4b. 真实 DSH 0.4.0-rc.1 经 Braid `send --wait`（同回环）   | 12（`cmd` 1、`DeepSeek Harness` 2、`pwsh` 1、`powershell` 1、`git` 1、`conhost` 6；追踪 PS 4） |              **0** |        0 | exit 0，返回 `BRAID_P04_PROBE_OK`           |

- 全仓审计确认 `src/` 下所有 `spawn`/`spawnSync`/`fork` 均已传递 `windowsHide: true`。工作区代码在四组受控对照下均未复现可见终端窗口（极短 <12 ms 闪窗与在线模型自主命令仍按未复现记录）。此前核查发现本机 `D:/CodeApp/npm-global`（全局 CLI 及 DSH Desktop `link:` 来源）与 Claude 插件缓存仍停留在 `2026-12-25` 旧副本，已同步更新全局包并重跑 `braid install`（未强杀已运行的宿主进程）。
