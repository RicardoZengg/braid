# Braid 迁移计划：Rust 核心 + JS 适配

**状态：P0 基线已完成（Windows x64 全量测试/lint/format 全绿，待补 macOS/Linux），P1 进行中。** 以 `f3d6f1e`（基于 JS 1.8.3 的迁移前快照，不等同于发布标签）为行为基线。先迁只读计算，再迁状态提交和进程所有权，最后收口 Flow、宿主和发布包。**终点是 Rust 承担全部 Braid 核心业务逻辑，JS 只保留宿主适配、协议转换和界面交互。** 同一批任务要能被新旧版本正确读取、执行、取消和恢复；移除旧 JS 核心后仍须成立。

[v1.9.0 规格](v1.7.3-v1.9.0-dev-spec.md#v190)对应 P0–P2 和 Windows 独立对照。**原型通过不等于批准发布**。P3 以后是后续迁移顺序，不是本版交付承诺。每阶段单独提交和回退；未过关就保留上一阶段，不把失败项带入下一次切换。

## 谁负责什么

- **Rust 核心**决定“能不能做、对谁做、下一步做什么、结果是否有效”，持有 Braid 的业务状态、锁、进程监管和副作用回执。配置、路由、工作区、派发、观测、交付、恢复、Flow 和管理命令都适用。先让规则能用固定输入重放，再交接写入和执行权。
- **JS 适配层**保留 [CLI](../src/cli.mjs) 参数与输出格式、[stdio MCP](../src/mcp/braid-mcp.mjs) 工具和错误映射、宿主鉴权与会话识别、Sidecar HTTP/SSE、界面交互、目标 CLI 参数编码与事件解码、Flow ESM 加载及用户函数调用。JS 可以拒绝非法协议输入，不能扩大授权范围、选模型、推断终态、补做重试或直接改业务记录。宿主需要 JS 才能执行的动作由 Rust 指定对象和范围，JS 只回报事实。
- **接入方式**：先做独立 Rust 库，实验用薄 Node-API 绑定，保留同步读取接口和 MCP 进程内快路径。不为每条事件或每次查询启动子进程，不引入常驻守护进程。首个接口沿用 `readJobEventTimeline(eventsFile, { maxItems, byteOffset })`，传已校验的轨迹路径和读取选项，返回有界结果，不跨语言传整份日志。后续按业务操作扩展，不暴露任意文件写入、命令执行或跨语言锁回调。
- **选择实现**：迁移期拟由一个 `.mjs` 适配模块按接口版本、平台、架构和能力选择实现。拟设 `BRAID_CORE=js|rust|auto`：`js` 沿用现有实现，不加载 Rust；`rust` 强制使用待测能力，不可用即失败；`auto` 只启用已验收能力。试点默认 `js`。这些开关和绑定目前不存在；双实现只用于对照和过渡，不能作为最终架构。

### 从现有入口找迁移单元

下表按**业务动作**分工，不按文件后缀分工。链接指向基线实现，Rust 模块名和交接点是设计目标。阶段号表示该项最迟在哪一阶段完成，不能只替换第一个调用方。

| 基线入口与容易遗漏的旁路                                                                                                                                                                              | Rust 模块及交付点                                                                         | JS 最后保留什么                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| [配置](../src/config.mjs)、[配置补丁](../src/config-patch.mjs)、[模型发现](../src/model-catalog.mjs)、[路由](../src/routing.mjs)与[限额](../src/routing-state.mjs)                                    | `policy`：P3 生效值、权限、候选与拒绝原因；P4 设置提交、缓存与额度；P5 显式派发和结果反馈 | 读取宿主探测数据、解析外部格式、转发用户选择                |
| [任务查询](../src/job-store.mjs)、[MCP 快路径](../src/mcp/in-process.mjs)、[列表](../src/sidebar-state.mjs)、[详情](../src/sidebar-detail.mjs)、[会话树](../src/session-tree.mjs)                     | `query`：P3 状态、证据、可用动作、排序分组、用量与导出；P4 摘要失效及维护                 | 协议字段投影、ETag/SSE 传输、视图筛选和渲染                 |
| [仓库族](../src/repo-family.mjs)、[Worktree](../src/worktree.mjs)、[任务管理](../src/job-manage.mjs)、[轨迹管理](../src/trajectory-manage.mjs)                                                        | `workspace` / `store`：P3 身份与预检；P4 锁、写入、归档、清理和补偿                       | 获取宿主给定的 cwd、传递确认、打开目录                      |
| [CLI 派发与前台 ask](../src/commands/dispatch.mjs)、[共享派发](../src/dispatch-service.mjs)、[控制面续问与重启](../src/sidecar/exec-actions.mjs)、[交接](../src/handoff.mjs)、[分叉](../src/fork.mjs) | `dispatch` / `runtime`：P3 参数策略；P4 登记；P5 所有启动、流、等待、取消、验证与收尾     | stdin/文件输入、目标协议编码解码、终端交互                  |
| [纠偏](../src/steer-runtime.mjs)、[恢复中心](../src/recovery.mjs)、[回调](../src/job-callbacks.mjs)、[DSH 回注](../src/dsh-report-reinject.mjs)                                                       | `recovery` / `delivery`：P3 资格与证据；P4 认领与回执；P5 执行、冲突与对账；P6 宿主接线   | 调用宿主原生接口，传回 ACK、错误或断开事实                  |
| [Flow 命令](../src/commands/flow.mjs)、[子命令与 spawn](../src/commands/flow-inspect.mjs)、[函数式原语](../src/flow/primitives.mjs)、[声明式调度](../src/flow/staged-runner.mjs)                      | `flow`：复用 P3–P5 的查询、存储和执行；P6 接管两种工作流的 Braid 编排、证据和恢复         | 解析导入、调用用户代码、包装 Promise 与 Session、展示 trace |
| [管理命令](../src/commands/admin.mjs)、[安装](../src/installer.mjs)、[诊断修复](../src/doctor-hygiene.mjs)、[更新](../src/update-check.mjs)                                                           | `admin`：P3 诊断与计划；P4 安全变更；P6 安装、卸载和升级决策及回执                        | 宿主清单和模板格式、宿主 CLI/包管理器对接、输出提示         |

**判断例**：把 Codex 的事件字段翻译成“本回合收到完成事件”属于协议转换；判断断线前的文本能否交付、是否进入宽限期属于 Rust。工作台可以禁用一个正在提交的按钮，但重试资格必须来自 Rust，直接调用控制面也必须得到相同拒绝。用户在自己的 Flow 中写的分支仍由用户代码执行；Braid 提供的并发、重试、审批和预算规则不属于用户代码。

**依赖方向**：所有入口经绑定调用 Rust 业务操作。`flow` 和 `recovery` 复用 `dispatch`，`dispatch` 消费 `policy` 决策并调用 `runtime`；`query` 从相同的事实和判定构造只读投影。`store` 只接受受限的提交操作，不能反向调用 JS 或启动任务。`runtime` 报告执行事实，由上层提交终态、安排 `delivery`；回执失败不能反向改写任务结果。这样 CLI、MCP 和工作台无需知道锁、进程和回调的先后次序。

## 并行开发与分支安排

共 **7 个阶段、24 个任务**。首批只安排 P0 的 4 项基线工作，不改运行时。下方复选框表示验收状态，分支名是建议，不代表已创建。Windows 专项 W 使用 P0-04 和 P2-04 的交付物，不另计任务。每项是一个验收单元，可拆成多个小提交；下文标有该编号的交付内容全部通过才能勾选。

### 分工与合并规则

- **A · Rust 数据核心**：事件样本、解析、任务与配置读取、状态和策略提交。
- **B · JS 适配与契约**：跨入口对照、数据契约、Node-API 绑定、策略与诊断判定、宿主和管理入口。
- **C · 进程与执行**：Windows 对照、进程监管、前台与流式执行、验证和收尾。
- **D · 状态与恢复**：列表与统计、工作区和清理、等待取消、Flow 编排与恢复。
- **集成线**：维护公共接口、Cargo Workspace 和依赖锁文件，负责事务协议、派发接线、最终合并与发布验收。各开发线如需修改公共文件，先由集成线单独落地，再同步到相关分支。

`main` 保留稳定基线，`migration/rust-core` 用于集成。每个任务从包含其前置成果的已验收集成提交创建一个功能分支和独立 Git Worktree。并行分支不同时修改同一文件；若必须共改，先合入提供接口的一方，再由调用方接入。任务分支只合入集成线，不直接合入 `main`。

每项交付附基线与候选提交号、复测命令、结果或原始样本、未验证环境和回退方式。集成线复核差异并在合并后重跑受影响的用例，确认通过才勾选。任务独立提交、独立回退；完成任务不等于允许切换默认实现。

### 依赖与并行批次

同一对括号内可并行，箭头表示前置成果已验收。各阶段还要满足下文的通过条件。独立实验可提前准备，但不能跳过阶段验收接入生产路径。

```text
P0  (P0-01, P0-02, P0-03, P0-04)  → 冻结 JS 基线
P1  (P1-01, P1-02, P1-03)         → 固定优化后的 JS 对照与接口
P2  P2-01 → (P2-02, P2-03)        → 解析器与绑定联测 → 采用决策
W   P0-04 + P2-01 → P2-04         → 独立结论，供 P5-01 使用
P3  (P3-01, P3-02, P3-03)         → 按事实读取、策略判定、查询投影顺序接入
P4  P4-01 → (P4-02, P4-03)        → 状态、配置、工作区与回执交替读写验收
P5  P5-01 → (P5-02, P5-03) → P5-04 → 前后台、路由、恢复、交付联测
P6  (P6-01, P6-02, P6-03)         → Flow 与宿主联测 → 过渡包回滚 → 退役 JS 核心
```

P2-04 可与 P2-02、P2-03 同时开发。W 未通过时保留现有 Windows 监管路径，不阻塞只读模块验收。P5 的并行峰值是 **2**：流式执行与等待取消可并行，派发必须等两者合入。

## 迁移顺序与过关条件

主线：P0 基线 → P1 优化 JS → P2 Rust 时间线 → P3 读取与决策 → P4 事务写入 → P5 执行与取消 → P6 编排、适配与发布。Windows 专项 W 从 P0 分出，在 P5 切换 Windows 监管者前验收。

### P0 · 冻结可重放的 JS 基线

- [x] **P0-01** · B · `p0/contracts`（`8e5b111`，[记录](migration/p0-01-contracts.md)）：录制 CLI、MCP 快慢路径和宿主契约；同一场景可重放输出、退出码、错误和副作用。
- [x] **P0-02** · A · `p0/events-bench`（`b8e561a`，[记录](migration/p0-02-events-bench.md)）：生成五驱动事件样本，覆盖 ≤64 KiB、50 MiB、100 MiB；分别记录首读、命中、追加耗时与峰值 RSS。
- [x] **P0-03** · D · `p0/state-bench`（`909e3e9`，[记录](migration/p0-03-state-bench.md)）：采集空仓查询和 1/50/200/500 项列表的冷读、热读与单项变更数据，记录文件访问次数和响应大小。
- [x] **P0-04** · C · `p0/windows-bench`（`7fcaf14`，[记录](migration/p0-04-windows-bench.md)）：分开记录 Job Object 与采样回退的启动开销、后代回收、误杀和误等次数，标记不可观测样本。

四项使用相同的隔离与回放规则：

1. 用[现有假驱动和临时工作区](../tests/README.md#3-shared-helpers--deterministic-fakes)隔离 `BRAID_HOME`、`BRAID_CONFIG_DIR` 和五个目标。固定时钟、探测结果和事件顺序，保存脱敏输入、预期输出、退出码、写入前后目录差异与实际派发次数。先覆盖旧记录缺字段、非法 JSON、缺文件、取消、重跑和待审批。
2. 分别录制 CLI、MCP 进程内与 CLI 回退、工作台列表与详情。只归一化明确列出的动态 ID、时间和临时路径，保留它们的引用关系。按入口比较，不能把 [CLI 完整记录和 MCP 精简投影](../src/job-status.mjs)当成相同字节串。
3. **P0-01 建立入口清单**：从 [CLI 命令表](../src/cli.mjs)、[MCP 工具](../src/mcp/tools.mjs)、[控制动作](../src/control-actions.mjs)、[Codex Board](../src/codex-board.mjs)、[DSH](../dsh/index.mjs)、[Sidecar](../src/sidecar/routes.mjs) 和 [Flow 导出](../src/flow/index.mjs)枚举动作，补上 `_worker`、`_flow_worker`、`_update_check`、投递监视器与宿主定时同步。每行记录「入口/动作 → 现有判定与写入点 → Rust 操作 → 保留的适配 → 正反例 → 退役检查」。按实际支持的组合测，不给只读入口补派发能力。
4. **把隐式写入单列**：模型查询可能[更新缓存](../src/model-catalog.mjs)，宿主刷新可能触发[已删除会话同步](../src/host-session-sync.mjs)，[状态提交](../src/job-store.mjs)会连带执行保留策略。分别录制纯查询和维护动作。影子回放只给两端相同的文件、时钟和探测快照，不对同一工作区各跑一次有副作用的命令。

**清单起点（`f3d6f1e`）**：`SUBCOMMAND_HANDLERS` 有 28 个键（含 3 个内部入口），`CONTROL_ACTION_HANDLERS` 有 39 个键，标准 MCP `TOOLS` 有 14 项，[Apps 模式](../src/mcp/codex-app.mjs)共 17 项（额外 `braid_global`、`braid_thread`、`braid_board`），Flow 包入口导出 4 个原语。它们是不同入口的计数，不能相加当作业务操作总数。`flow`、`worktree`、`callback` 等还要展开子命令，`help`、`--version` 和宿主后台触发器另列。新增入口须更新清单，不能仅以总数相等过关。

**通过**：干净快照连续两次回放无未解释差异；记录各平台测试的通过、失败和跳过项。首批基准包括空仓查询、1/50/200/500 项列表、五驱动事件及下述大小文件。旧实现若有缺陷，先独立修复、补测试并注明基线变化，不能让新实现自行生成预期值。

### P1 · 先优化 JS，固定公平对照

- [x] **P1-01** · A · `p1/js-stream`（依赖 P0-02）：优化事件分块读取与缓存，回放结果和字节偏移不变，提交内存曲线。（已合入 `migration/rust-core`，原分支提交 `4d496df`，详见 [p1-01-js-stream.md](migration/p1-01-js-stream.md)）
- [x] **P1-02** · D · `p1/js-query`（依赖 P0-03）：收拢 JS 查询与列表摘要逻辑；对照无变化、单项变化和跨工作区刷新，确认缓存失效正确。（已合入 `migration/rust-core`，原分支提交 `ddf70b8`，详见 [p1-02-js-query.md](migration/p1-02-js-query.md)）
- [x] **P1-03** · B · `p1/core-contract`（依赖 P0-01）：定义跨语言字段、缺省值、错误和版本兼容规则；用旧记录与非法输入验证契约，不改变公开入口。（已合入 `migration/rust-core`，原分支提交 `4002eb3`，详见 [p1-03-core-contract.md](migration/p1-03-core-contract.md)）

在 [事件读取](../src/job-events-stream.mjs)和[归一化](../src/job-events-normalizers.mjs)中把整段分配、解码和拆行改为分块消费。限制窗口外已结束工具对象的驻留，保留未闭合工具、累计计数和去重依据。让[列表增量读取](../src/board-cache.mjs)和[详情](../src/sidebar-detail.mjs)继续共用同一接口。

#### P1-03 · 冻结跨语言接口

沿用[开发规格](v1.7.3-v1.9.0-dev-spec.md#v190)的 `JobRecord`、`WorkflowCheckpoint`、`TaskObservation`、`RoutingDecision`、`BoardJob`、`CallbackReceipt`，为 JS 调用端补 JSDoc 与开发期 `tsc --noEmit` 检查；绑定两侧共享序列化样例。以下是拟定的内部接口，不改变 CLI 参数、MCP schema 或旧磁盘格式。

| 接口类别     | 传入                                                                                              | 返回与约束                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 查询或预检   | 已鉴权的宿主、会话和工作区范围，动作、对象 ID、原始选项；重放时另给固定事实                       | 有界快照或计划、原因、证据版本。不得创建轨迹、占额度、执行命令或隐式修复                                                            |
| 执行业务动作 | 同一范围和意图；按动作携带预期执行身份、`routing_revision`、`recoveryRevision`、审批版本或操作 ID | Rust 重读并校验后返回已提交结果、冲突或待核验回执。调用方不能直接提交 `JobRecord`、补丁函数或自行组合“先检查再写”                   |
| 回传宿主事实 | Rust 本轮发出的受限请求标识、宿主返回的事件、退出信息或投递结果                                   | Rust 核对所属会话、执行与尝试，推进或忽略重复/过期事实。JS 不提交 `done`、`can_retry` 等结论，也不接收通用 shell 或任意路径写入指令 |

- **类型与身份**：未提供、显式 `null`、`false`、`0`、空串、`inherit` 分开编码。时长用毫秒和显式“无限”分支，不把 JS `Infinity` 经 JSON 变成 `null`；时间戳、字节偏移和 PID 按各自字段校验，超出 JS 安全整数范围不得取整。保留旧记录未知字段，缺字段按基线解释；未知写入动作或不支持的版本拒绝执行。
- **信任范围**：宿主先校验请求来源并提供可信身份；Rust 在该范围内重新解析仓库、轨迹、任务及允许动作。外部 payload 的 `cwd`、路径、会话和权限只是请求值，不能替代宿主授权。脱敏规则归 [Rust 核心迁移范围](../src/guardrails.mjs)，按原入口区分授权正文与脱敏摘要，错误、日志、回调和测试夹具不得泄露原始敏感值。
- **错误与重试**：区分输入无效、越权、缺失、记录损坏、证据过期、能力不可用、执行失败；与“未生效 / 已生效 / 结果未知”分开。例：续问时来源已换轮，返回冲突，控制面映射为 `409`，不创建子任务；启动后连接断开，先按原任务查证，不能当成绑定缺失重新启动。MCP 改走 CLI 只换传输路径，不能绕过业务拒绝。

**以续问为例**，`continueJob` 是拟定的 Rust 操作名，不新增外部命令。先用它验证接口能覆盖不同入口，而不是为每个入口复制一次流程：

1. CLI 传 `id` 或 `--last` 与可选目标；后者只在本地逆序查找匹配目标、已停止且有会话的任务，不等同于无 ID 的普通查询。工作台提交 `id`、`trajectoryId`、`executionId`、`recoveryRevision` 及提示；可信工作区与会话另由宿主传入。保留 CLI 提示 512 KiB 和[控制面续问 32 KiB](../src/sidecar/exec-actions.mjs)各自的 UTF-8 上限。
2. Rust 合并[来源选择](../src/dispatch-service.mjs)、[恢复授权](../src/control-actions.mjs)与启动判定，核对执行、清理、会话、父任务权限和 cwd。控制面缺少恢复快照或证据过期不能退回只按 ID 查找。认领成功才启动；源任务变化时返回冲突，断言新 spec、后代进程和续问记录均为零。
3. 成功时返回本次任务与关联关系。控制面投影 `job_id`、`continued_from`、`conversation_id`、`target`、`status`；CLI 沿用现有 JSON、摘要或等待方式。不得为拿到摘要再次派发。重试前区分“已确认未启动”和“已启动但响应丢失”，后者只能查询和对账。

**接口验收**：P1 交付合法、缺字段、越界和旧版本样例及 JS 预期；从 P2 起，每个 Rust 操作接入时通过库和绑定分别重放，核对类型、拒绝原因、输出投影和副作用。每个操作列明是同步查询还是异步执行、取消含义、返回上限和可否重放；未定义的写操作不得接入。

**通过**：P0 回放一致。逐块切开 UTF-8、CRLF 和半行；坏行跳过但偏移推进，残行不推进。覆盖轮转、截断、等长改写、乱序结束、重连重放和连续追加。默认只返最近 250 项，累计计数不随裁剪丢失；不同 `maxItems` 互不污染，显式非零偏移只返增量且不污染全量缓存，增量 `timing_ms` 维持零值。持续追加已闭合工具时，窗口外完整工具对象不随历史条数线性增长。记录优化后 JS 的提交号和内存曲线，作为 P2 对照。

### P2 · Rust 只读时间线试点

- [x] **P2-01** · 集成线 · `p2/rust-workspace`（依赖 P1-03）：建立独立 Cargo Workspace 和构建检查；Rust 库可单独构建、测试，现有 npm 包不携带原型。（已合入 `migration/rust-core`，原分支提交 `e9d7f02`，详见 [p2-01-rust-workspace.md](migration/p2-01-rust-workspace.md)）
- [x] **P2-02** · A · `p2/rust-events`（依赖 P2-01、P1-01）：实现 NDJSON 解析与五驱动事件归一化，逐字段对照优化后的 JS。（已合入 `migration/rust-core`，原分支提交 `d23883d`，531 组快照 0 差异，详见 [p2-02-rust-events.md](migration/p2-02-rust-events.md)）
- [x] **P2-03** · B · `p2/node-binding`（依赖 P2-01）：实现薄绑定、版本检测和加载失败回退；用固定输入独立验证，再与 P2-02 联测，确认实际调用 Rust。（已合入 `migration/rust-core`，原分支提交 `8005e92`，16/16 端到端硬门槛通过，详见 [p2-03-node-binding.md](migration/p2-03-node-binding.md) 与 [p2-gate-report.md](migration/p2-gate-report.md)）
- [x] **P2-04** · C · `p2/windows-prototype`（依赖 P2-01、P0-04）：独立验证 Rust Job Object 原型，按 W 提交采用或保留 JS 的结论，不切换 worker。（已合入 `migration/rust-core`，原分支提交 `1d6ec54`，Track W 裁决 P5-01 采用 Rust Job Object，详见 [p2-04-windows-prototype.md](migration/p2-04-windows-prototype.md)）

**工程落点（拟建）**：在 `rust/` 下用一个 Cargo Workspace 管理 `braid-core` 与 `braid-node`。前者按上表逐步增加模块，不依赖 Node、宿主 SDK 或 UI；后者只负责版本与能力查询、类型转换、异步调度、资源释放和错误映射。P2 只建时间线所需代码，不预建空模块。构建工具链、最低 Rust 版本、目标平台、依赖和锁文件随 P2-01 固定，不能靠开发机全局环境才能复测。

**接线约束**：`.mjs` 入口按需加载绑定，先核对接口版本和操作能力，再调用；测试记录实际后端，不把诊断写入 MCP stdout。同步导出保持同步；长等待、进程 IO、批量探测和宿主回调不能阻塞 Node 事件循环。流式通道按字节限制队列并施加背压，关闭时释放句柄、订阅和计时器；JS 异常、Rust 错误与中途取消都要有明确的结束结果。P2 先测加载与查询，P5 再测长操作和断开。

先用同一份事件样本的两个副本，按相同顺序追加、读取、截断和轮转。逐步比较 JS 与 Rust 返回的 `items`、`byte_offset`、`truncated`、工具与思考计数、文本、活动工具、重连、时间与 `telemetry` 等全部字段。再从工作台详情和增量刷新入口实测，不替换 worker 的实时输出管道。

**通过**：三平台契约差异为零；下列性能条件全部通过；缺少、损坏或版本不符的绑定不会影响 JS 查询。任一项失败，提交差异样例和不采用结论，保留 P1，不扩大原生范围。

#### 性能判定

- 同机、同 Node、同文件与缓存条件，Rust 用 release 构建。沿用[阶段 08 采样方法](1.8/08-performance-validation.md#08-b--列表状态进程追踪与事件性能)：每组预热 3 次、正式至少 20 次，交替运行，保留原始值、p50、p90 和最大值。新进程首读与同进程热读分开；记录启动、加载、跨语言转换及调用方拿到结果的总耗时。
- **原规格硬门槛**：50 MiB、100 MiB 各自的首读吞吐中位数至少为优化 JS 的 **2 倍**，峰值内存至少降低 **40%**。吞吐用输入字节数除以读取到返回结果的耗时；内存比较各次独立进程峰值 RSS 的中位数，计入原生分配，不能用 GC 后 JS 堆代替。分平台、分大小判定，不用平均值抵消失败。
- **本计划补充的退化上限**：小文件（≤64 KiB）、缓存命中、单条追加分别要求端到端 p90 不高于 JS 的 `p90 + max(10% × p90, 0.1 ms)`。大文件含启动的总耗时 p90 不高于 JS。后续迁移也复测受影响的查询与列表，同样执行小请求上限，并保留 [MCP 热调用中位数 <15 ms](../tests/hosts/mcp-fast-path.test.mjs) 的现有断言。

### P3 · 先统一读取和判定，不接管写入

- [x] **P3-01** · A · `p3/job-reader`（依赖 P2 只读试点通过）：读取仓库、配置、能力与任务事实，兼容旧记录，缺失与损坏分开处理，不创建轨迹。（已合入 `migration/rust-core`，原分支提交 `b7a0188`，307 例 0 差异/0 写入，详见 [p3-01-job-reader.md](migration/p3-01-job-reader.md)）
- [x] **P3-02** · B · `p3/observation`（同一前置）：实现策略、路由、诊断、结果有效性和动作资格判定；`observe` 不超过 8192 字节。（已合入 `migration/rust-core`，原分支提交 `a0a3a07`，530 例 0 差异/最大 8,192 B，详见 [p3-02-observation.md](migration/p3-02-observation.md)）
- [x] **P3-03** · D · `p3/board-index`（同一前置）：用固定任务快照实现列表、会话、Diff、统计、导出与失效规则；删掉索引后重建结果一致，不跨工作区复用。（已合入 `migration/rust-core`，原分支提交 `84048a0`，46 组 47,881 字段 0 差异，500 项热读 0.24 ms，详见 [p3-03-board-index.md](migration/p3-03-board-index.md)）

三项按 P1-03 冻结的数据契约并行开发，集成时先合 P3-01，再接 P3-02，最后接 P3-03。

按 [inspectJob / hasCurrentResult](../src/job-store.mjs) → [status](../src/job-status.mjs) → [observe / result](../src/job-diagnostics.mjs) → 列表摘要的顺序迁移。JS 提供同一份进程身份与产物证据，Rust 返回状态、原因和本轮产物是否有效。影子对比只读快照，禁止触发过期清理、注册工作区或回填。摘要可删除重建，不引入第二个权威数据库。

#### P3-01 / P3-02 · 从事实到决策

1. **工作区与身份**：对照 `repoRoot`、[workspaceTrajectoryDir](../src/config.mjs)、[仓库族解析](../src/repo-family.mjs)和 `lookupJob`，固定规范路径、目录名及哈希、Git common-dir、嵌套仓库和环境覆盖样例。无 ID 取本地最近任务，指定 ID 才查兄弟轨迹；钉住的轨迹不能回退到宿主进程 cwd。区分缺文件、损坏、权限不足和已消失工作区，索引不能单独证明仓库归属。
2. **策略输入**：按内置 → 适用时的旧全局 → 全局 → 轨迹 → 项目 → 显式配置重放 `loadEffectiveConfig`，保留覆盖来源、原始层与生效值。将[目标注册表](../src/agent-registry.mjs)、[宿主能力](../src/host-registry.mjs)、[默认值](../src/config-defaults.mjs)中参与决策的字段收为一份可校验的数据，JS 仅消费其投影，不另维护默认策略。对照显式权限、目标与全局默认、只读、模型别名、`inherit`、仅改 effort、AGY 续问特例和 DSH 会话隔离。
3. **模型与路由**：JS 从宿主文件和 CLI 解出探测事实；Rust 负责[目标选择](../src/targets.mjs)、能力过滤、探测合并、稳定顺序、部分失败、缓存命中和降级（模型目录正常 6 小时、带 warning 1 分钟）。[路由预览](../src/routing.mjs)区分策略模式 `off` / `suggest` / `auto_safe` 与实际决策，返回候选、排除理由、隔离要求、会话预算与冷却；覆盖目标禁用、递归深度、敏感输入、无 Git 和额度为零。MCP `braid_route`、设置草稿预览均不得扣额度或启动。
4. **观测与恢复**：合并[实时进度](../src/observation.mjs)、[停滞信号与待决策](../src/pending-decision.mjs)、[循环提示](../src/stuck-detector.mjs)、[上下文水位](../src/context-window.mjs)与失败诊断。区分传输活性、有效进展和长工具；输出 `live_state`、`failure_certainty`、证据版本及可执行/阻止原因。普通任务与 Flow 分开验证 `result_file`、本轮 `.status.json`、取消标记和 worker 身份；首轮旧记录的兼容例外不能延用到重跑。提示不等于终态，预览不等于执行授权。

#### P3-03 · 各入口共用同一份查询结果

- **列表与详情**：Rust 负责宿主可见性、父会话与线程归属、归档过滤、排序、详情增量和恢复卡片证据。[缓存](../src/board-cache.mjs)按工作区、轨迹、宿主会话、视图、执行身份和产物版本隔离；删除、重跑、改写、配置变化及 SSE 丢事件后须重新取证。传输层只根据版本回应 `304`，不能用上一工作区快照代答。
- **变更与交付**：复用 [Git 基线与增量](../src/flow/git-delta.mjs)、[Diff](../src/job-diff.mjs) 和[验证新鲜度](../src/verify-runner.mjs)。区分 `workspace`、`branch`、`turn`，保留未跟踪文件、截断、基线缺失、共享目录归因限制；工作区已有修改不能全部记到本轮。Rust 选取[脱敏导出](../src/export-markdown.mjs)和交接摘要的证据、去重并裁剪，JS 只排版。
- **统计与诊断**：从 [AGY 会话库](../src/agy-session-db.mjs)和 [Codex rollout](../src/codex-rollout.mjs)拆出宿主记录解码；样本选择、用量合并、速率、缓存命中与上下文计算归 Rust。对照[用量账本](../src/usage-ledger.mjs)和[估价](../src/pricing.mjs)，区分原生费用、估算和未知，按 `input_includes_cache` 处理缓存，验证默认 30 天、`days=0`、跨工作区及按目标汇总。用固定版本、文件与探测结果生成 `doctor`、Worktree 预检和更新建议，不能执行修复或升级。

**通过**：空仓查询不创建轨迹；旧记录可读，损坏状态不伪装为空仓。失联、PID 复用、等待审批、重跑复用文件名及旧回执迟到时，CLI、MCP 两路径和工作台对任务状态与本轮结果的判断一致。核对配置来源、路由排除理由、费用口径、导出脱敏和重建前后摘要；预览零派发，归档、删除和跨工作区切换无串读。`auto` 下原生读取能力不可用时丢弃其缓存，用 JS 从权威文件重读；权限、输入和数据错误直接返回，不换实现绕过校验。

### P4 · 按事务迁移写入和清理

- [x] **P4-01** · 集成线 · `p4/state-lock`（依赖 P3）：实现与 JS 互认的锁、原子替换和异常恢复；验证竞争、陈旧锁与写入故障。（已合入 `migration/rust-core`，原分支提交 `6f7559c` + `405edc8` OpenProcess 修复，2 JS + 2 Rust 并发 100/100 零丢更新，详见 [p4-01-state-lock.md](migration/p4-01-state-lock.md)）
- [x] **P4-02** · A · `p4/job-store`（依赖 P4-01）：迁移登记、条件更新、结果发布、配置与路由状态、认领和回执提交；旧轮次不能覆盖新执行。（已合入 `migration/rust-core`，原分支提交 `56c41fb`，16 项单测 + JS↔Rust 互操作/三步中断/并发预算抢占全过，详见 [p4-02-job-store.md](migration/p4-02-job-store.md)）
- [x] **P4-03** · D · `p4/retention`（依赖 P4-01）：迁移工作区变更、归档、删除、过期清理、宿主同步与修复；提交失败保留原产物，中断后可恢复。（已合入 `migration/rust-core`，原分支提交 `72bbd74`，14 项单测 + 97 项对账全过，详见 [p4-03-retention.md](migration/p4-03-retention.md)）

P4-02 独占状态提交入口，P4-03 负责工作区变更、同步与清理计划及执行，需改任务记录时使用 P4-02 的操作。两者先用 P4-01 固定的接口并行开发，合并后再验证提交与清理的先后顺序。

先把 [updateState](../src/job-store.mjs) 的 JS `mutator` 收敛为明确操作，再按登记任务 → 条件更新 → 发布结果与终态 → 删除和过期清理逐项切换。每次操作只有一个提交者，新旧进程共用 [state.lock](../src/state-lock.mjs) 协议。锁外探测，锁内重读并核对任务、worker 和启动身份；Flow 额外校验 `execution_seq`。不持锁等待外部进程。

#### P4-01 / P4-02 · 按写入对象交接

- **互认锁**：保留 `owner-<pid>-<uuid>` 标记、候选目录原子改名、空锁和死亡持有者回收、只释放自己的标记、Windows 共享冲突的有界重试。旧进程看不到的新锁不能保护旧文件。`updateTrajectoryState` 直写历史轨迹与正常工作区更新都要覆盖，不能因缺 `workspace_root` 换到当前目录。
- **任务与产物**：按 [sameExecution / sameWorker / sameTargetExecution](../src/job-store.mjs) 分层比对。普通任务以 `id + started_at + spec_file` 识别执行，Flow 再加 `workflow.execution_seq`（旧记录默认 1）；进程操作再比对 PID、启动时间和平台身份。按[已有产物布局](../src/worker-shared.mjs)保留 spec、events、progress、日志和结果路径。正文替换 → `.status.json` → `state.json` 分步发布，分别注入中断；不能把三个文件的替换视作一次原子提交。恢复时重新判定本轮有效性，不允许旧报告提前唤醒 `wait`。
- **设置与路由**：`config set`、`settings:patch` 按基线只改全局配置，后者拒绝非 `global` 范围。只写明确变更，区分删除和禁用；持配置锁复核传入的 `routing_revision`，拒绝过期草稿，不把项目生效值回写全局。`routing-state.json` 独立锁内预留、释放、记录渠道结果、衰减和重置。两个请求争最后一个名额，只能有一个成功；不能在锁内等待派发。全局配置、目标固定值、模型缓存、仓库索引、会话备注各沿用自己的路径和锁，不塞进任务状态。
- **认领与回执**：为 `pending_followups`、纠偏、回调、回注和 Flow 检查点提供按动作校验的提交操作。先认领再对外执行，回来只结算同一执行、同一尝试。P4 用假事实测竞争，P5/P6 才接实际执行者；不能把通用 `updateJob(fields)` 或整份状态写回接口暴露给 JS。跨文件操作记录可查证的关联身份与补偿条件，不靠嵌套持锁模拟全局事务。

#### P4-03 · 工作区变更与清理

1. **Worktree 生命周期**：由 Rust 校验托管目录、分支、基准提交、嵌套项目相对 cwd 及显式 `mirrorEnv`，执行创建、预检、交付摘要和清理。创建成功而派发确定未启动时只回收本次新建资源。`--force` 不得越过托管目录或活动任务保护；目录已移除但分支删除失败要单列结果。
2. **保留与删除**：按[保留策略](../src/job-store.mjs)分别测条数、天数、禁用过期、线程关联、归档、活动 Flow 与子任务。批量归档/删除核对每项结果；[清理计划](../src/job-artifacts.mjs)复核引用、文件身份与范围。整条轨迹删除要求规范子目录、状态可读、非当前工作区、任务已清空且无孤立 spec；配置和额外文件须有明确确认。
3. **同步与修复**：宿主仅报告 AGY 查询结果、DSH 会话及持久化可用性、Codex 数据库与 rollout 事实；Rust 按[同步规则](../src/host-session-sync.mjs)判定删除。配置损坏、探测不可用、归属不明或仍有活动任务不得当作已删除。`prune`、`doctor --fix`、失效索引及残余产物复用同一安全检查；`dry-run` 只报计划，实际执行重查，不信任旧预览。

**通过**：在隔离副本上交替运行 JS 写/Rust 读、Rust 写/JS 读及并发竞争。注入 `EBUSY`、`EPERM`、持锁进程退出和原子替换失败，要求零丢更新、零旧轮次覆盖、未知字段保留。结果可读后才发布终态；先原子提交删除记录和 `pending_artifacts`，再清理。提交失败原结果仍可读，提交后中断可由 `doctor` 安全重试，替换或共享的文件不误删。

### P5 · 接管执行、等待与取消

- [x] **P5-01** · C · `p5/process-runtime`（依赖 P4、P2-04 结论）：统一进程启动、身份登记和后代监管；Windows 仅在 W 通过后切换。（已合入 `migration/rust-core`，原分支提交 `ad2c614`，`PROC_THREAD_ATTRIBUTE_JOB_LIST` 原子入 Job，96 项 Rust 单测 + 12/12 对账通过，详见 [p5-01-process-runtime.md](migration/p5-01-process-runtime.md)）
- [x] **P5-02** · C · `p5/stream-worker`（依赖 P5-01）：接管前台 `ask`、后台流式输出、进度、超时、验证与终态收集，覆盖无 `final` 崩溃和完成后挂起。（已合入 `migration/rust-core`，原分支提交 `8da7f00`，65 组五驱动场景 0 差异，详见 [p5-02-stream-worker.md](migration/p5-02-stream-worker.md)）
- [x] **P5-03** · D · `p5/wait-cancel`（依赖 P5-01）：实现单项与批量等待、取消和信号处理；到期不误杀，清理未确认不报成功。（已合入 `migration/rust-core`，45 组预算 + 57 组批量与取消树对账全过，详见 [p5-03-wait-cancel.md](migration/p5-03-wait-cancel.md)）
- [x] **P5-04** · 集成线 · `p5/dispatch`（依赖 P5-02、P5-03）：接入所有派发来源、纠偏、回调与回注；重复认领、迟到回执不引发重复执行。（已合入 `migration/rust-core`，原分支提交 `81ed0b4`，合并提交 `0b8a957`，314 字段 0 差异 + P0 预留安全修复，详见 [p5-04-dispatch.md](migration/p5-04-dispatch.md)）

从[派发](../src/dispatch-service.mjs)和 [worker 登记](../src/job-worker.mjs)切入，按启动与身份登记 → [流式执行](../src/stream-worker.mjs) → `wait` / `cancel` → `continue` / `restart` / `steer` 切换。每轮启动前固定唯一监管者，存量 worker 由原实现收尾。驱动仍负责目标参数与协议，不让两个实现同时启动、发信号或投递回调。

#### P5-01 / P5-02 · 谁持有进程，谁决定完成

保留现有 `_worker` / `_flow_worker` 独立进程入口作为 Node 宿主。派发端 Rust 生成启动计划并启动该宿主；宿主加载匹配的 Rust 实现，后者持有目标子进程、管道、计时器和后代追踪。不能让短命 CLI 中的绑定在 CLI 退出后继续承担监管，也不为每个事件另起进程。前台 `ask` 则由当前进程里的 Rust 监管，不创建后台任务。

1. **启动**：按 `launchDetachedJob` 的顺序验证来源并按需预留续问 → 独占创建 spec → 启动 worker → 提交初始记录 → worker 等待记录、发布身份并复核取消 → 放行目标。分别模拟写 spec 失败、spawn 失败、已 spawn 但登记失败和启动时取消。未登记不得启动目标；可能已启动时保留身份供对账，不能直接删 spec、回收 Worktree 或重发。
2. **协议与状态**：逐个拆开[五驱动](../src/drivers/index.mjs)的 `resolveConfig`、`buildInvocation`、`createStreamSession` 和 `finalize`。JS 只把已决定的模型、权限和会话编码为目标支持的参数，将输出解成带顺序的原生事实；模型继承、会话绑定、重连去重、工具配对、耗用累计、完成判定和异常优先级进 Rust。实时流与 P2 离线时间线共用归一化规则；用同一日志验证共同字段。覆盖 Codex resume 参数差异、DSH 重试后恢复、无终态的部分文本、取消撞上完成事件与宽限期耗尽。
3. **交付**：按 [finalizeCompletedWorkerJob](../src/job-worker.mjs) 对比前后 Git 基线、采集本轮 delta，再执行显式 `--verify`，记录验证后的 HEAD、指纹、结果和警告。普通任务验证失败不能擅自改写目标执行结论，Flow 的强制验证门禁另判。释放 cwd、按预期 worker 提交本轮结果，成功后才记渠道结果并触发投递。失败和崩溃也走同一身份校验；[投递监视器](../src/worker-delivery-watch.mjs)断开仅触发对账，不是再次发送的授权。

#### P5-03 · 执行、等待与取消分开计时

以[预算函数](../src/cli-args.mjs)、[独立等待](../src/commands/lifecycle.mjs)、[组合等待](../src/commands/dispatch.mjs)和 [MCP 工具](../src/mcp/tools.mjs)的实际调用为准，不能把所有 `none` 映射成同一个超时值。

| 场景                                                           | 基线与必须重放的边界                                                                                                                                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ask` / 外层 Flow                                              | 默认分别为 `2m` / `120m`，有限正时长，拒绝 `none`。`ask` 只读，stdout 与 stderr 合计上限 32 MiB；覆盖输入管道提前关闭、超时和进程树清理                                                |
| 后台执行                                                       | `send` 默认 `none`，有限值上限 `120m`；继续区分硬超时、停滞提示与收到最终事件后的收尾宽限。已记录会话的超时可进入 `attention`，不能一律归为 `error`                                    |
| `wait` / `braid_wait`                                          | 默认分别 `100s` / `20m`，独立 `wait` 拒绝 `none`，`0s` 只轮询一次。窗口耗尽仍在运行返回 2，不取消 worker                                                                               |
| `send`、`continue`、`restart`、`handoff`、`fork` 后的 `--wait` | `resolveCompositeWaitBudgetMs`：显式 `--wait-timeout` 优先，`none` 表示无限等；未指定时无限 worker 等到结束，有限 worker 加 30 秒。不要替换成 `resolveWaitBudgetMs` 的 20 分钟收集窗口 |

[批量等待](../src/batch-wait.mjs)保持 ID 去重、顺序、退出码优先级与摘要字节上限。`pending_decision`、停滞提前返回或 `--fail-fast` 不等于取消其他任务。区分等待到期和 `cancelOnSignal`；[取消树](../src/commands/cancel-tree.mjs)先核对目标并登记取消，再对已确认的同一进程发信号，覆盖 Flow 后代、身份未知和 PID 复用。监听事件只负责唤醒，丢事件时仍能重新读状态。

#### P5-04 · 收口派发与投递旁路

- **一次派发决策**：Rust 对照[提示封装](../src/envelope.mjs)处理原始输入、`raw`、常驻指令、父子与线程归属，核实禁用目标、权限、模型、cwd 和隔离。CLI、控制面、`flow spawn`、任务修复和重试都走同一启动操作；保留各入口输入限制。`continue` 要求可续会话，`restart` 从原 spec 重建，`handoff` 生成受限上下文，`fork` 独立核对来源与基准。分别断言关联字段、原目录消失、跨仓库和只读降级被拒的场景，不能都简化成一次新 `send`。
- **路由执行**：只在显式 `route --execute` 路径重新评估 `auto_safe`，通过白名单、深度、敏感信息、冷却、隔离和预算检查后预留名额，再派发并验证实际隔离。已证实未启动才释放本次预留；若启动结果不明先核实任务。对照[当前异常释放分支](../src/routing.mjs)，若需改变行为按 P0 单列修复，不把差异藏进迁移。
- **纠偏与恢复**：以[计划](../src/steer.mjs)和[执行](../src/steer-runtime.mjs)覆盖 `native`、`continue`、`cancel_continue` 与拒绝分支。预览不认领；执行复核来源、会话、权限、取消标记和操作 ID。原生 ACK 不明不能自动转取消续问；取消后须确认退出及清理。相同操作查询原回执，竞争请求不能抢占。批量重试逐项复核、逐项返回。
- **交付渠道**：按[回调](../src/job-callbacks.mjs)校验本轮事件、渠道、目标指纹和 `attempt_id`。手动重投只允许结果已知的失败渠道；`pending`、`unknown`、已送达或配置改变均不得重投。仅接收端明确支持幂等的 Webhook 可按原状态码集合用同一键额外尝试一次，命令回调不套用此规则。[DSH 回注](../src/dsh-report-reinject.mjs)按任务、轮次、审批阶段或完成版本及目标会话去重；模拟宿主收到但 ACK 丢失，核对实际投递次数，不以本地报错推断未送达。

**通过**：五个假驱动逐一覆盖正常、启动失败、无 `final` 崩溃、完成后挂起、静默、硬超时和取消竞态。`--wait` 到期不误杀无墙钟限制的任务，`--fail-fast` 不篡改其他任务状态。同一纠偏操作至多续问一次，迟到回执不触发新任务；已确认渠道不重投，Webhook 自动重试须有接收端去重约定。清理未确认不得报告成功或启动续问。Windows 切换还必须通过 W。

### W · Windows 进程监管独立验收

P0 后即可单独做，不以解析提速作为采用理由。快照已有 [Windows x64 的可选 `node:ffi` Job Object 路径](../src/win-job.mjs)、[启动门闩](../src/win-job-launcher.mjs)和[进程树采样回退](../src/process-tree.mjs)。分别比较这两条 JS 路径与 Rust 候选，记录实际命中路径；不能把跳过 FFI 用例当作实机成功。

**通过**：按 [P01–P03 与 P06](1.8/07-windows-dsh-overhead.md#验收与交付)固定时序重放。登记被拒时目标启动 0 次；父进程先退、worker 崩溃、取消及超时后，基线能回收的后代全部回收，复用 PID 和无关进程零误杀、零误等。Job 成员未确认清零时保留 `job_exit_unconfirmed`。验证 `.cmd` / `.bat`、空格路径、stdin、CRLF、无可见窗口和无 FFI 降级；缺证据保留原监管实现。

### P6 · 恢复与 Flow，最后切默认值

- [x] **P6-01** · D · `p6/flow-recovery`（依赖 P5）：接管函数式原语、声明式调度、检查点、审批和恢复；并发恢复只有一个认领者，新旧版本可双向恢复。（已合入 `migration/rust-core`，原分支提交 `1182b5f`，合并提交 `76a6131`，91 组对账 0 差异、旧定义哈希字节兼容、1/6 单认领者与双向恢复全过，详见 [p6-01-flow-recovery.md](migration/p6-01-flow-recovery.md)）
- [x] **P6-02** · B · `p6/host-adapters`（依赖 P5）：收口 CLI、MCP、宿主、工作台和管理命令；重放 P0-01，核对契约、工作区隔离与 JS 职责。（已合入 `migration/rust-core`，原分支提交 `940ba6a`，合并提交 `d652d32`，P0-01 全部 13 面 239 项 `unassigned=0`、5 处旧 UI 旁路已清理且 `drift=0`，详见 [p6-02-host-adapters.md](migration/p6-02-host-adapters.md)）
- [x] **P6-03** · 集成线 · `p6/distribution` → `retire/js-core`：过渡包验证（`200c589`、`0906aad`）后退役 JS 核心。离线安装的 tarball 配合真实 `braid_node.node` 验收 CLI、14 个 MCP 工具和 5 条 Rust 贯通场景；强制 JS 或缺件时拒绝核心操作，不再静默降级。入口审计 `Rust bridge=114 adapter=125 JS transition=0`，`unassigned=0`。轨迹保持 JSON/NDJSON；发布审批、跨平台实测和独立旧版回装不计入本次退役结论，详见 [p6-03-distribution.md](migration/p6-03-distribution.md)。

#### P6-01 · 两种 Flow 共用一个执行核心

以 [loader](../src/flow/loader.mjs) 的两种返回形态为分界。Rust 决定显式路径、项目覆盖全局、`list` 遮蔽关系和 `init` 写入范围；JS 保留 ESM 导入钩子、文本导入和用户导出适配。`export const workflow` 是声明式输入，默认导出函数是用户代码；不要把 staged 当作 [Flow 包入口](../src/flow/index.mjs)已有的第五个具名导出。`validate` 不启动目标、不写任务状态；导入模块仍会执行其顶层 JS，不能描述为沙箱。

**函数式**：保留可调用的 `agent` preset、`.run`、Session `.continue()`、惰性 diff 和用户回调的 JS 调用约定。JS 用执行上下文关联本次调用；传递可序列化的选项和回调标识，不把函数、Promise、闭包或 `AbortSignal` 当 JSON。Rust 为每次调用返回结果或本轮需要的宿主动作，回调完成后按调用标识继续；取消、超时或父执行关闭后拒绝新任务，丢弃迟到结果。不承诺把任意用户函数的调用栈持久化或自动重放。

| 原语                                                     | Rust 必须接管的行为                                                                        | 反例                                                            |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| [agent / runAgentTurn](../src/flow/runtime.mjs)          | 目标与选项合并、父子归属、派发等待、[结构化输出校验](../src/flow/schema.mjs)、结果和 trace | 首次不合格且有会话才允许一次修复；无会话或再次不合格不得循环    |
| [synthesize](../src/flow/synthesize.mjs)                 | 并发上限、只读分析、顺序、缺席成员、失败取消与合成条件                                     | `allowPartial` 不能把全失败当成功，也不能按完成先后改写成员顺序 |
| [orchestrate](../src/flow/primitives.mjs) / `flow spawn` | roster 创建和回收、lead 上下文、worker 白名单、所有者身份、仓库族和权限                    | 所有者已退出、被取消、越出仓库族或未知 worker 时实际启动 0 次   |
| `refine`                                                 | 评估结果归一化、轮次、修订提示、会话延续和停止条件；JS 只调用用户 evaluator                | `maxRounds=0` 仍初评一次；`pass` / `blocked` 不得再派修订       |

**声明式**：按[定义与状态归约](../src/flow/staged.mjs) → [阶段执行](../src/flow/staged-runner.mjs) → [有界重试](../src/flow/staged-retry.mjs) → [检查点](../src/flow/checkpoint.mjs)迁移。每次用冻结定义、当前检查点和本轮子任务观测算出下一状态与动作；先提交任务意图，再用 P5 派发并登记子任务。进程在两步之间退出时先按意图与已有子任务对账，不能把“尚未写回 running”当作“从未启动”。

1. 验证 DAG 依赖、`when`、输入引用、并行写隔离、资源池、`failFast` / `settleAll`。保留字段顺序、缺省字段省略规则与 `definitionHash` 字节兼容；未配置 retry 的旧定义不能因新增默认值漂移。用菱形依赖、跳过分支、乱序完成和并发池耗尽验证下一批可执行任务。
2. `retry.maxRounds` 为 1–5，大于 1 必须显式设置有限任务超时，区别于 `refine`。取消、卡住、重复错误签名或轮次用尽时停止；按可信上下文水位、会话可用性和策略选择继续或交接。区分一次 schema 自修复、任务重试、人工 `rerun` 和产物 `repair`，后者复核路径、基准校验值及修复后的实际内容。
3. `approve`、`resume`、`rerun`、`cancel` 共用执行身份校验。按[审批证据](../src/flow/approval-evidence.mjs)重算依赖及 `verify_gate` 新鲜度；批准时复核版本，恢复时核对认领者、认领有效期与轮次，启动失败仅释放自己的认领。重跑只重置受影响子图，旧 worker、回调和旧结果不得结算新轮次。
4. Rust 生成[状态快照](../src/flow/status.mjs)、[trace 与任务图](../src/flow/trace.mjs)，JS 只渲染文本、Mermaid 与界面。分别测前台、后台、父进程中断、预算耗尽、后代未清完、待审批和多次恢复。旧版创建中断的 staged 任务，由候选恢复；反向再做一次，校验实际子任务次数、产物和 trace，而非只看父任务退出码。

#### P6-02 · 删除适配层中的第二套规则

- **CLI / MCP**：保留 [CLI 入口](../src/cli.mjs)的延迟加载和同步公开导出。[MCP 快路径](../src/mcp/in-process.mjs)与 [CLI 子进程路径](../src/mcp/exec.mjs)共享 Rust 操作，不再分别判定结果是否可读。运行环境不同可按原条件回退到 CLI；已执行的写请求不能再走一遍。核对工具 schema、stdio 帧、`isError`、退出码、cwd 与 [Codex Apps](../src/mcp/codex-app.mjs)投影。
- **安装后的 MCP**：[copyMarketplaceMcpFiles](../src/installer.mjs) 会把 MCP 模块和 UI 复制到插件目录，通过 `braid-runtime.json` 指向 `braidBin`。现有 `resolveSrcDir` 用 `job-store.mjs` 是否存在判断快路径能否使用，`loadCore` 还动态导入多个旧模块。删除旧实现前改为从已安装包定位版本匹配的适配入口，不能假设插件目录有完整源码或另装一套 Rust。分别从包内、复制后的插件和升级后仍在运行的宿主发起查询，断言快路径实际命中，旧路径失效时给出可诊断结果。
- **宿主 / 工作台**：[控制动作](../src/control-actions.mjs)仅绑定可信宿主、会话与工作区，转发请求并投影返回值。保留 [Sidecar 安全检查](../src/sidecar/security.mjs)、[DSH 会话解析](../dsh/session-resolve.mjs)、宿主 DB/CLI 数据读取、SSE 重连和本地化。Rust 返回可用动作、禁用原因、证据版本及逐项结果；前端只处理选择、确认、忙碌、过期视图、键盘和焦点。缺证据就刷新或禁用，不能按按钮、提示语或本地时间推断允许执行。
- **重点排查旧 UI 旁路**：[先取消再重启](../src/ui/parts/inspector-banners.js)、[快捷重试](../src/ui/parts/board-data.js)、[会话树回退](../src/ui/parts/session-tree-ui.js)、[本地导出脱敏](../src/ui/parts/inspector-aside.js)及[设置页批量删除](../src/ui/parts/settings-data.js)。复合动作交由 Rust 核对每步前置条件，不能让浏览器串联两次成功响应当作一次安全提交。关闭页面、重复点击、跨工作区切换或旧快照迟到都不得改变实际业务结论。生成包从源片段同步，不直接改生成物。
- **管理操作**：Rust 读取[安装清单与注册回执](../src/installer-hosts.mjs)，决定目标启用、安装/卸载范围、固定目标、[Codex 缓存恢复](../src/installer-codex-cache.mjs)、部分失败与手动处理提示。JS 只生成宿主格式、调用指定宿主操作并交回结果。Rust 对照 [CLI 契约](../src/contract-check.mjs)、[DSH 配置漂移](../src/dsh-config-drift.mjs)和[更新策略](../src/update-check.mjs)判断版本、缓存、离线、安装方式及可否自动更新；后台 `_update_check` 同样尊重禁用设置。用临时宿主目录与假命令覆盖 dry-run、只读安装目录、注册失败、重复安装及卸载不误删无关配置。

#### P6-03 · Rust 单后端与分发验收

1. **后端**：过渡包只作历史对照。当前版本不需要设置 `BRAID_CORE_BACKEND`；`auto` 与 `rust` 均要求 Rust，`js` 明确报错。绑定缺失、损坏或握手不兼容时，依赖它的操作在写入前返回 `capability_unavailable` / `not_applied`，提示重装或回装旧版；帮助和版本查询仍可用。
2. **分发**：本次离线验收用 `BRAID_RUST_NODE_PATH` 指向单独暂存的绑定，tarball 本身尚不含 `.node`。发布前仍须批准平台覆盖、绑定来源、校验与体积，不用安装脚本联网补件。退役代码不等于批准发布，也不代表未通过 W 的平台完成验收。
3. **退役审查**：将 P0-01 清单与实际 CLI、MCP、控制面、后台入口和 SDK 导出做集合差。每个业务动作都要有 Rust 调用证据、对应差分样例和旧 JS 判定删除记录；纯适配动作注明理由。检查动态导入、内部 worker、定时器、UI 源片段及生成包，不能仅扫描 `src/cli.mjs`。在干净目录只安装最终 tarball，移除源码树和旧 JS 核心的可达路径后重跑关键链路；再拿掉绑定，确认没有第二套逻辑继续派发、清理、审批或投递。

**通过**：上述 P6 三项均有证据；入口清单中未归属动作、生产包内可调用的旧 JS 业务分支、绕过 Rust 的业务写入与未解释差异均为零。两种 Flow 导入方式、staged 工作流和工作台审批入口均可用。仅有 Rust 默认启用率或 P2 性能数据不能证明完成迁移。

## 每次切换都要验证

1. **外部契约**：保持 [Node ≥20.6、纯 ESM 入口与零 npm 运行时依赖](../AGENTS.md)、现有 CLI 参数、`durationToMs`、`repoRoot`、`workspaceStateDir`、`parseCliArgs`、`JOB_EXIT_CODES`、`main` 及 `braid/flow` 与 `@ricardozengg/braid/flow`。`workspaceStateDir` 显式调用会创建目录，不能用于纯查询。任务退出码 `done=0`、`running=2`、`error/crashed=3`、`canceled=4`、`attention=5`，参数或查找错误仍按原入口处理。`observe` 序列化后 UTF-8 ≤8192 字节。MCP stdout 只写协议消息，保留工具 schema、错误语义、脱敏和工作区隔离。
2. **复测入口**：每阶段运行 `git diff --check`、`npm run lint`、`npm run format:check`、`npm test` 及[变更面附加检查](../CONTRIBUTING.md#3-verification-matrix-for-agents--humans)。Rust 工程落地后在 `rust/` 内运行 `cargo fmt --all --check`、`cargo clippy --workspace --all-targets --locked -- -D warnings`、`cargo test --workspace --locked`。同一组离线用例分别跑 JS 基线、强制候选、模拟原生不可用，断言实际命中实现；最终包与独立旧版对照，不能靠静默回退通过。
3. **发布证据**：在[现有 CI](../.github/workflows/ci.yml)之外，列出 Windows、macOS、Linux 各自的 x64/arm64、Node 版本、绑定版本与实测结果。用 `npm pack --dry-run --json` 核对[发布白名单](../package.json)、大小和原生文件，再验证实际 tarball；原型不进发布包。正式分发前单独批准原生产物来源、校验、体积及工程规则变更；不要求用户安装 Rust，不在安装时联网下载代码。用干净安装包验证 CLI、MCP，并分别记录 AGY、DSH、Codex Desktop 真机结果。未验证组合不得切换或默认为通过。
4. **回滚演练**：`~/.braid/trajectories/` 下的 JSON 和 NDJSON 始终是权威数据。写入或启动一旦可能生效，禁止由另一实现自动重试。暂停新派发，让原监管者收尾，按任务身份、轮次、回执和清理计划对账；不确定的操作保留待核验状态。当前脚本验证缺件时数据不变、恢复绑定后可以续问和清理。实际版本回滚需回装上一已验证兼容版本并重启入口，不能切换环境变量；用旧版确认零重复执行、零丢失、无需转换或删除轨迹，才算回滚成功。

每阶段把以下场景的**实际命中实现、输入、返回、落盘差异、外部动作次数和未验证项**附在任务验收记录中。使用隔离副本和假驱动；现有测试是基线入口，不代表 Rust 差分、故障注入或最终包验收已实现。

| 贯通场景                                                                      | 必须看到的结果                                                              |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| A 有项目覆盖时保存全局补丁 → B 预览 → 同一会话两次竞争最后一个名额 → 启动失败 | B 不继承 A 的局部值，预览零派发，只有一个认领者，确定未生效时额度可用       |
| CLI 发起 → MCP 等待超时 → 宿主查看 → 取消或续问 → 迟到的旧完成事件            | 等待不改任务，三处身份一致，旧事件不覆盖新执行，实际启动/取消次数与计划一致 |
| 嵌套仓库建 Worktree → 验证后 HEAD 改变 → 审批 → 清理中断                      | 过期证据不能过门禁，活动目录不删，未完成清理可安全重试                      |
| Flow 乱序完成 → 两个入口同时审批 → 重跑 → 旧回调迟到                          | 只放行一次，未受影响分支保留，旧报告、回调和 trace 不串轮                   |
| 目标完成 → 宿主已接收但断开 → 重启入口 → 会话探测不可用                       | 未知投递不自动补发，未知会话不触发删除，任务结果仍可读取                    |

```bash
# P1–P2：时间线与查询对照
npm test -- hosts/job-events-stream.test.mjs hosts/board-cache-and-incremental.test.mjs
# P3：查询、策略与投影
npm test -- hosts/mcp-fast-path.test.mjs runtime/state-dir-readonly.test.mjs
npm test -- runtime/routing.test.mjs runtime/models.test.mjs hosts/routing-panel.test.mjs
npm test -- runtime/job-diff-accuracy.test.mjs runtime/usage-ledger-and-timing.test.mjs flow/export-markdown.test.mjs
# P4：事务、工作区与清理
npm test -- runtime/state-lock.test.mjs runtime/retention.test.mjs runtime/dispatch-service.test.mjs
npm test -- runtime/host-session-sync.test.mjs runtime/doctor-fix.test.mjs runtime/worktree-cleanup.test.mjs
# P5 / W：执行、等待、恢复与交付
npm test -- drivers windows runtime/steer.test.mjs runtime/watch-wait.test.mjs
npm test -- runtime/ask.test.mjs runtime/timeout-none-and-grace.test.mjs runtime/wait-inline.test.mjs runtime/batch-wait.test.mjs
npm test -- runtime/fork-and-preflight.test.mjs runtime/parent-decision-handoff.test.mjs runtime/dsh-report-reinject.test.mjs
# P6：Flow、宿主与分发
npm test -- flow runtime/recovery-center.test.mjs runtime/job-callbacks.test.mjs
npm test -- hosts/sidecar-trajectory-control.test.mjs hosts/workbench-multi-workspace-batch.test.mjs
npm test -- hosts/mcp-install.test.mjs hosts/codex-board.test.mjs hosts/dsh-sidebar-pinning.test.mjs
npm test -- hosts/installer-parity.test.mjs hosts/installer-receipts.test.mjs hosts/update-check.test.mjs release
```
