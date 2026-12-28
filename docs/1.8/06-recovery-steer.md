# 06 · 恢复中心、运行中纠偏与任务导航

[返回 1.8 开发顺序](README.md) · [原始开发规格](../v1.7.3-v1.9.0-dev-spec.md#v180)

**状态：阶段 06 的全部 19 项离线审查缺陷（12 项阻塞 + 7 项应修复）及 2 项精简建议已完成修复与自动化回归验证；真实宿主联测与跨平台 CI 待人工/CI 补齐。**

[06-1 资格与回执](06-1-eligibility-receipts.md#实施与验证记录)、[06-2 执行服务](06-2-steer-runtime.md#实施与验证记录)、[06-3 工作台纠偏](06-3-steer-workbench.md#实施与验证记录)、[06-4 恢复中心](06-4-recovery-center.md#实施与验证记录)、[06-5 批量结果与失败重试](06-5-batch-retry.md#实施与验证记录)与 [06-6 命令面板与精确定位](06-6-navigation.md#实施与验证记录)均有定向测试通过记录，不代表 H01–H06 已联合通过。

五个驱动均未开启原生注入；CLI 支持受控取消后续问和只读查证。目标是从告警定位证据，能判断下一步是否安全；用户补充指令后知道原任务是否中断、产物是否保留，以及续问去了哪里。

## 六个独立模块

原 06-A 拆为 06-4、06-5；原 06-B 拆为 06-1 至 06-3；原 06-C 对应 06-6。保留原验收编号，便于阶段 08 复测。每份子文档包含现状依据、审查结论、实现边界和验收样例。

| 模块                                                    | 设计约束与交付边界                                                             | 前置条件                      | 验收          |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------- | ------------- |
| [06-1 纠偏资格与操作回执](06-1-eligibility-receipts.md) | 先统一执行身份、驱动能力、禁用原因和幂等键。续问能力不等于原生注入。           | 01                            | H01、H03、H04 |
| [06-2 安全取消、续问与中断恢复](06-2-steer-runtime.md)  | CLI 和控制面共用服务。验证整棵执行树安全结束，再续问；启动结果未知时停止重发。 | 01、06-1                      | H01–H04       |
| [06-3 工作台纠偏与宿主桥接](06-3-steer-workbench.md)    | 复用草稿区，明确中断方式。只提交一次业务请求，断线后查回执。                   | 05、06-1、06-2                | H02–H04       |
| [06-4 恢复中心与证据定位](06-4-recovery-center.md)      | 扩展“待处理”，分开执行、产物、验证和投递。八类异常各有入口与保护条件。         | 01、05、06-1；路由入口依赖 04 | H03、H05、H06 |
| [06-5 批量结果与失败重试](06-5-batch-retry.md)          | 按项区分成功、跳过、失败、待核验。只重试安全失败项；补投不是重跑。             | 02、05、06-4                  | H05           |
| [06-6 命令面板与精确定位](06-6-navigation.md)           | 先保证跨轨迹定位正确，再接 `Ctrl+K`、固定、最近访问与状态跳转。                | 05；联测 06-3、06-4、06-5     | H06           |

## 开发顺序与冲突边界

1. **先定契约**：完成 06-1 的只读判定、操作身份和样例。冻结轨迹、任务、执行、操作四个标识的含义。预览不是执行授权，回执不是任务终态。
2. **再分线实现**：06-2 → 06-3 是纠偏主线；06-4 → 06-5 是恢复主线。06-6 可在 05 的快照与定位接口稳定后独立开发。先用固定样例验证各模块，不为等待另一模块而复制其逻辑。
3. **最后集成**：06-3 提供纠偏入口，06-4 引用而不重写；06-5 提供逐项结果，06-6 负责所有链接的最终定位。确认遇到旧宿主、过期快照或权限变化时能安全停止，再执行 H01–H06。

| 共享区域                                            | 修改归属与约束                                                                                                                                  |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `job-store`、`commands/cancel-tree`、`process-tree` | 身份与退出语义归 01，Windows 探测归 07。06-2 复用已有判定，不创建第二个进程追踪器，不改变普通取消语义。                                         |
| `dispatch-service`、`job-worker`、`control-actions` | 06-2 负责纠偏业务与原子关联。06-3 仅接宿主传输；06-5 沿用回调服务，不能通过纠偏派发任务。共享入口按动作分块合入。                               |
| `inspector-*`、`workbench*`                         | 05 保留快照、详情和阅读位置职责。06-3 管输入与回执，06-4 管原因与动作，06-5 管批量结果，06-6 管导航。共享挂载点集中接线，避免并行重写同一函数。 |
| UI 资源与生成物                                     | 模块分别提供双语文案、样式和测试；统一登记加载顺序。只改源文件，最后由一个集成步骤运行 `npm run sync:ui`，不手改生成包。                        |

## 与 1.8 各阶段的衔接审查

以下审查的是阶段间的设计依赖，不代表其他阶段已验收。

| 阶段                                            | 判断与需要守住的边界                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| [01 会话监控](01-session-monitoring.md)         | 作为安全前置合理。PID 复用和身份未知必须分开；父任务终态不能代替后代退出证据。                    |
| [02 会话删除](02-session-deletion.md)           | 按回执更新、后台核对合理。06-5 应复用逐项语义，不能按请求数量推断成功。                           |
| [03 设置排序](03-settings-order.md)             | 与纠偏无直接依赖。固定工作区不能改变 Agent、模型或路由优先级。                                    |
| [04 策略路由](04-routing.md)                    | 恢复中心只连接试运行。预览不得派发、消耗预算、重置冷却或保存配置。                                |
| [05 工作台](05-workbench.md)                    | 是界面前置，不应阻塞后端。读取过期可保留内容，但不能据此执行写操作。                              |
| 06 恢复与纠偏                                   | 原范围合理，但单一模块同时承担身份、派发和 UI，难以独立验证；按上表拆分。                         |
| [07 Windows 与 DSH](07-windows-dsh-overhead.md) | 可与 06 并行，不能依赖固定轮询周期。联合复测慢探测、无事件后代与 PID 复用。                       |
| [08 性能与验收](08-performance-validation.md)   | 集中跨平台验收合理，但故障样例和计数应从各模块开发时保留。真实宿主另测 H04，不用假 DOM 结果替代。 |

## 验收与证据

| 编号 | 输入或故障                                                     | 必须核对                                                                 |
| ---- | -------------------------------------------------------------- | ------------------------------------------------------------------------ |
| H01  | 假驱动原生确认、拒绝、超时、迟到确认                           | 记录实际方式与注入次数；原生路径不自动取消或续问。                       |
| H02  | 不支持注入，正常取消并续问                                     | 退出确认早于唯一续问；保留会话、隔离、工作区、未提交文件和权限边界。     |
| H03  | 空输入、无会话、身份未知、取消失败、PID 复用、旧轮次、自然完成 | 无误杀、无隐式重启；自然完成按真实终态重新判断。                         |
| H04  | 双击、跨入口竞争、重连、派生进程后中断、创建后丢回执、进程重启 | 每个被接受的操作至多一次续问。关联可查，旧回执不能覆盖新轮次。           |
| H05  | 成功、跳过、失败、未知混合，重复点击重试                       | 只重试安全失败项。回调不创建任务，查看待审及预检不触发审批、合并或清理。 |
| H06  | 固定、最近访问、跨工作区同名、状态变化、删除或失权后跳转       | 只定位授权目标，准确恢复轮次、焦点、阅读位置和草稿。                     |

实施时使用临时 `BRAID_HOME`、`BRAID_CONFIG_DIR`、假驱动和受控进程表。不得对历史任务、真实无关进程或用户工作目录注入故障。保持零运行时依赖、既有 CLI 退出码、MCP 兼容及 `observe` 8 KiB 上限。

优先扩展[任务回调](../../tests/runtime/job-callbacks.test.mjs)、[Fork 与预检](../../tests/runtime/fork-and-preflight.test.mjs)、[详情和回调](../../tests/hosts/p1-wave3-inspector-callbacks.test.mjs)、[多工作区批量操作](../../tests/hosts/workbench-multi-workspace-batch.test.mjs)和[桥接契约](../../tests/hosts/bridge-contract.test.mjs)测试。以下为建议检查命令，实际执行结果见文末：

```bash
node bin/braid.mjs --help
npm test -- runtime
npm test -- drivers
npm test -- hosts
npm test -- flow
npm test -- windows
```

各模块交付时在对应子文档追加失败样例、实际改动、验证结果及未测原因。总览按 H01–H06 汇总驱动能力依据、注入/取消/续问次数、任务关联、产物保留、宿主截图或时序记录，不把设计目标写成实测结果。

## 实现审查

2026-12-28，以 `eba48f5` 为基线，核对 06-1 至 06-6 的规格、工作区实现和测试。以下沿用原审查编号：S 为仓库规范，P 为阶段规格。**各项均待复验**，按建议修复顺序列出。每项先记审查时的现象，再给出通过条件。

### 1. 批量操作与复查（06-5 · H05）

- **S1 · 阻塞：重试扩大删除范围。** 仅确认删除 `old`，首次返回 `disk_busy`，新增续问 `later` 后重试，两轮均被删除。列表只有 `thread_size`，缺少 `thread_ids` 时用原集合与自身比较。复验时从最新 `session_tree` 的 `turn_ids` 取成员，服务端写入前核对执行和确认范围；范围改变须重新确认，不能删除 `later`。见 [workbench-workspaces.js:822](../../src/ui/parts/workbench-workspaces.js#L822)。
- **S2 · 阻塞：旧批次覆盖新会话。** A 提交删除后切到 B，A 的迟到失败响应在 B 显示原任务标题、路径和重试按钮。切换工作区或会话后，旧响应不得更新当前结果、触发刷新或提供重试、复查入口。见 [workbench-workspaces.js:715](../../src/ui/parts/workbench-workspaces.js#L715)、[workbench.js:1304](../../src/ui/parts/workbench.js#L1304)。
- **P8 · 阻塞：指定轨迹仍跨仓库展开线程。** 主仓库和嵌套仓库各显示一轮，父会话、目标和下游会话相同。只归档 `first`，实际连同另一轨迹的 `second` 一起归档。归档和删除共用范围展开逻辑，复验两种动作都须限定在已授权、已确认的轨迹和成员内。见 [control-actions.mjs:185](../../src/control-actions.mjs#L185)、[job-manage.mjs:219](../../src/job-manage.mjs#L219)、[session-tree.mjs:355](../../src/session-tree.mjs#L355)。
- **P12 · 应修复：未知结果被判为成功或可重试。** 函数级夹具中，两轨迹同 ID 时复查 B 却读取 A；列表返回 `{ok:false}` 被判为 `confirmed_deleted`；写请求失败且无逐项明细被判为 `failed / retry`。复查须按轨迹和任务匹配，保留已确认项；缺少证据时维持 `pending / recheck`，写请求重发 0 次。见 [workbench-workspaces.js:591](../../src/ui/parts/workbench-workspaces.js#L591)、[同文件:885](../../src/ui/parts/workbench-workspaces.js#L885)。
- **S3 · 应修复：复查按钮未接入。** 假 DOM 断线后显示两项待核验，却没有复查按钮。与 P12 一起修复，挂载完整侧栏后点击“复查”，只补读原轨迹，不重放写请求。见 [workbench.js:687](../../src/ui/parts/workbench.js#L687)、[workbench-sidebar.js:652](../../src/ui/parts/workbench-sidebar.js#L652)。

### 2. 纠偏预览、取消与续问（06-1 至 06-3 · H01–H04）

- **P1 · 阻塞：预览变成实际续问。** `braid steer <job-id> --prompt --dry-run --json` 把 `--dry-run` 当作正文，退出码为 `0`，回执为 `continued`，任务数从 1 变成 2。缺值应明确报错；非法输入和合法预览的注入、取消、续问次数都应为 0。见 [cli-args.mjs:283](../../src/cli-args.mjs#L283)、[steer.mjs:44](../../src/commands/steer.mjs#L44)。
- **P2 · 阻塞：路径别名导致预览与派发不一致。** Windows Junction 指向同一目录，预览为 `continue`，执行却返回 `unknown / operation_unverified`。取消前和派发时须按相同规则判断目录身份，不能先中断再因路径拼写不同拒绝续问。见 [steer.mjs:179](../../src/steer.mjs#L179)、[job-worker.mjs:202](../../src/job-worker.mjs#L202)。
- **P3 · 阻塞：DSH 未绑定原会话存储。** 原任务使用隔离存储，切换 `BRAID_DSH_ISOLATE_SESSIONS=0` 后存储补丁消失，资格仍为 `continue`。续问须沿用原存储；仅有相同 `conversation_id` 而无法确认存储一致时，应在取消前拒绝。见 [steer.mjs:142](../../src/steer.mjs#L142)、[dsh-protocol.mjs:238](../../src/drivers/dsh-protocol.mjs#L238)。
- **P4 · 阻塞：取消未生效仍占用原执行。** 最后一次身份探测变为 `unknown`，回执为 `stopped / cancel_failed`，未写取消标记。原任务自然完成后再纠偏仍报 `operation_busy`，普通续问也退出 `1`。仅在确认未写标记、未发信号且无后继预留或创建时释放占位；结果未知仍禁止重发。见 [steer-runtime.mjs:181](../../src/steer-runtime.mjs#L181)、[steer.mjs:423](../../src/steer.mjs#L423)、[同文件:871](../../src/steer.mjs#L871)。

### 3. 回调补投（06-5 · H05）

- **P9 · 阻塞：命令非零退出后重复产生副作用。** 测试命令追加 `X` 后退出 `1`，两次手动补投使文件从 `X` 变成 `XX`、`XXX`。区分启动前失败与启动后结果未知；不能证明无副作用时只允许核验，不再执行命令。见 [job-callbacks.mjs:113](../../src/job-callbacks.mjs#L113)、[同文件:289](../../src/job-callbacks.mjs#L289)。
- **P10 · 阻塞：Webhook 补投丢失幂等键。** 模拟接收方返回 `503`，前两次请求带相同键，关闭 `webhookIdempotent` 后手动补投发出了无键请求。重试前须核对原幂等配置，配置变化时拒绝补投；允许重试时沿用原键。见 [job-callbacks.mjs:107](../../src/job-callbacks.mjs#L107)、[同文件:187](../../src/job-callbacks.mjs#L187)。
- **P11 · 阻塞：旧失败快照可再次占用通道。** 第二次投递失败后，共享服务仍接受基于第一次失败快照的第三次尝试。须在状态锁内核对预期与当前 `attempt_id`；从 CLI 或工作台提交旧快照都不得新增发送。见 [job-callbacks.mjs:343](../../src/job-callbacks.mjs#L343)。

### 4. Flow 审批证据（06-4 · H05、H06）

- **P13 · 阻塞：合法跳过的前驱阻断审批。** `build` 完成、`fallback` 因 `when_unmet` 跳过、`ship` 待审批时，检查点允许审批，工作台却返回 `409 approval_changed`。恢复中心须与 Flow 使用相同的验证来源规则，区分合法跳过、已处理的回退与真正未满足的依赖。见 [recovery.mjs:203](../../src/recovery.mjs#L203)、[staged.mjs:886](../../src/flow/staged.mjs#L886)、[control-actions.mjs:1461](../../src/control-actions.mjs#L1461)。
- **P14 · 阻塞：跨 Worktree 的依赖证据不一致。** Codex 全局详情缺少子任务产物并标为 `stale`，控制面却读到 `built`，审批版本不同而返回 `approval_changed`。详情与审批须对同一 Flow 得到一致的产物、阻断阶段和审批版本，只补读明确归属且获授权的子任务。见 [codex-board.mjs:485](../../src/codex-board.mjs#L485)、[sidebar-detail.mjs:437](../../src/sidebar-detail.mjs#L437)、[control-actions.mjs:1421](../../src/control-actions.mjs#L1421)。

### 5. 轮次导航、驱动与历史查证（06-1、06-3、06-6 · H03、H04、H06）

- **S4 · 应修复：高亮停留在上一轮。** 同线程从 `a1` 切至 `a2`，详情已请求 `a2`，侧栏仍高亮 `a1`。卡片更新须识别具体轮次，高亮与详情一致。见 [workbench-threads.js:470](../../src/ui/parts/workbench-threads.js#L470)。
- **S5 · 应修复：历史轮次下键盘导航失效。** 选中 `a2` 后连续按两次 `j` 仍停留在原线程。方向键、`j/k` 和待审跳转应先解析当前线程头，再定位相邻目标。见 [workbench.js:1228](../../src/ui/parts/workbench.js#L1228)、[同文件:1242](../../src/ui/parts/workbench.js#L1242)。
- **P5 · 应修复：PID 复用与身份未知未区分。** 静态核对发现两者均返回 `worker_unverified`。有终态证据时应衔接阶段 01 恢复后重判；身份未知时停止，不能向复用 PID 发信号。见 [steer.mjs:342](../../src/steer.mjs#L342)。
- **P6 · 应修复：Grok 强度校验不一致。** 驱动接受 `max`，纠偏却返回 `invalid_model`。对同一模型和强度，资格判定与驱动解析应一致。见 [steer.mjs:158](../../src/steer.mjs#L158)。
- **P7 · 应修复：目录消失后无法查历史回执。** 底层可读取回执，Codex 线程却报 `Invalid cwd: directory does not exist`。保留线程授权，允许只读查证，不把旧请求转成新派发。见 [codex-board.mjs:232](../../src/codex-board.mjs#L232)。

**非阻塞建议（不计入上述 19 项）：** [命令面板](../../src/ui/parts/workbench-navigation.js#L271)与[详情弹窗](../../src/ui/parts/inspector-modal.js#L85)可共用焦点恢复条件；[恢复动作](../../src/ui/parts/recovery.js#L145)与[恢复中心渲染](../../src/ui/parts/recovery.js#L204)可共用快照身份校验，后者少核对任务 ID。

### 审查时的验证记录

使用临时仓库和状态目录、假驱动、受控进程探针、假 DOM 或模拟 Webhook。未对真实历史任务注入故障。以下是审查时的结果，不是修复后的回归记录。

- 纠偏、恢复、回调、桥接及工作台等 9 组定向测试通过 129/129。Flow、Codex、预检、驱动及 UI 补充测试首轮 32 项通过、1 项超时。
- [Codex 工作区恢复与归档用例](../../tests/hosts/codex-board.test.mjs#L26)首次报 `test timed out after 45000ms`。单独执行 `node --test --test-concurrency=1 --test-timeout=180000 --test-name-pattern='Codex board isolates threads' tests/hosts/codex-board.test.mjs`，1/1 通过，耗时约 60.5 秒。合计 162 项分别通过，并非一次全绿。
- `npm run lint`、`git diff --check` 通过，`syncDshClient({ write: false })` 返回 `changed: false`。该次审查未运行全量 `npm test`，未做真实 AGY、DSH、Codex Desktop 或其他操作系统联测。

**复验要求：** 每项修复后按原编号记录回归用例和实际结果。最后联合执行 H01–H06，核对注入、取消、续问和回调次数，保存操作前后的轨迹与任务集合、审批证据和宿主时序。真实宿主与跨平台结果在阶段 08 补齐，不能用离线定向测试替代。

### 2026-12-28 缺陷修复与回归复验记录

在 Windows 10.0.26300（x64）、Node `v26.15.0` 上针对上表全部 19 项问题与 2 项精简建议完成逐项修复，并补齐自动化回归用例：

- **批量操作与复查（S1、S2、S3、P8、P12）**：
  - **P8**：[src/control-actions.mjs](../../src/control-actions.mjs) `shouldIsolateTrajectory` 对显式 `trajectoryId` 的 `delete` / `archive` 严格隔离至单轨迹目录，并在 `handleDelete`/`handleArchive` 兜底锁定，阻止跨仓 `conversation_id` 扩展。回归见 [tests/runtime/recovery-center.test.mjs](../../tests/runtime/recovery-center.test.mjs)。
  - **S1 / S2 / S3 / P12**：[src/ui/parts/workbench-workspaces.js](../../src/ui/parts/workbench-workspaces.js) 引入 `scopeGen` 切仓代数守卫丢弃迟到响应、`retryBatchResult` 通过 `resolveSessionTree` 计算最新线程成员检测 `scope_changed`、无明细 `{ ok: false }` 归类为 `pending / recheck`、`recheckBatchResult` 按复合键匹配并阻止 `{ ok: false }` 误判 `confirmed_deleted`；[src/ui/parts/workbench.js](../../src/ui/parts/workbench.js) 接入 `recheckBatchResult`。回归见 [tests/hosts/workbench-multi-workspace-batch.test.mjs](../../tests/hosts/workbench-multi-workspace-batch.test.mjs)。
- **纠偏预览、取消与续问（P1、P2、P3、P4、P5、P6、P7）**：
  - **P1**：[src/cli-args.mjs](../../src/cli-args.mjs) 拒绝 `VALUE_FLAGS` 吞入已知 flag（如 `--prompt --dry-run`）。
  - **P2**：[src/job-worker.mjs](../../src/job-worker.mjs) 改用 `isSameDirPath` 校验 `root` 与 `steer.ctx.root`。
  - **P3**：[src/drivers/dsh-protocol.mjs](../../src/drivers/dsh-protocol.mjs)、[src/drivers/dsh.mjs](../../src/drivers/dsh.mjs)、[src/job-worker.mjs](../../src/job-worker.mjs)、[src/dispatch-service.mjs](../../src/dispatch-service.mjs) 与 [src/steer.mjs](../../src/steer.mjs) 持久化并钉死 `dsh_session_isolated`，续接不再受全局配置或环境变量漂移影响。
  - **P4**：[src/commands/cancel-tree.mjs](../../src/commands/cancel-tree.mjs) 为无副作用取消失败返回 `noEffect: true`，[src/steer-runtime.mjs](../../src/steer-runtime.mjs) 仅在 `noEffect === true` 时释放占位（`can_retry: true`），已写标记或发信号仍锁定核验。
  - **P5 / P6 / P7**：[src/steer.mjs](../../src/steer.mjs) 区分 `pid_reused` / `stale_execution` / `worker_unverified`；[src/agent-registry.mjs](../../src/agent-registry.mjs) 为 Grok `efforts` 补齐 `'max'`；[src/codex-board.mjs](../../src/codex-board.mjs)、[src/sidecar/routes.mjs](../../src/sidecar/routes.mjs) 与 [src/control-actions.mjs](../../src/control-actions.mjs) 放行已删 `cwd` 目录下的只读 `steer:receipt` 查证。回归见 [tests/runtime/steer.test.mjs](../../tests/runtime/steer.test.mjs)、[tests/hosts/codex-board.test.mjs](../../tests/hosts/codex-board.test.mjs)。
- **回调补投（P9、P10、P11）**：
  - [src/job-callbacks.mjs](../../src/job-callbacks.mjs) 将已启动并非零退出的本地命令标记 `outcome_unknown: true`（落盘 `status: 'unknown'` 禁止盲目重投）、将 `webhookIdempotent` 纳入 `callbackTargetFingerprint`、在锁内校验 `expectedAttemptId`；[src/control-actions.mjs](../../src/control-actions.mjs)、[src/codex-board.mjs](../../src/codex-board.mjs)、[src/ui/parts/inspector-actions.js](../../src/ui/parts/inspector-actions.js) 与 [src/ui/parts/ui-bridge-contract.js](../../src/ui/parts/ui-bridge-contract.js) 全链路透传并核对 `attemptId`。回归见 [tests/runtime/job-callbacks.test.mjs](../../tests/runtime/job-callbacks.test.mjs) 与 [tests/hosts/p1-wave3-inspector-callbacks.test.mjs](../../tests/hosts/p1-wave3-inspector-callbacks.test.mjs)。
- **Flow 审批证据（P13、P14）**：
  - [src/flow/approval-evidence.mjs](../../src/flow/approval-evidence.mjs) 透传 `fallback_routed`，[src/recovery.mjs](../../src/recovery.mjs) 对齐 `verificationSourceStages` 放行 `skipped` 与 `failed + fallback_routed` 前驱；[src/sidebar-detail.mjs](../../src/sidebar-detail.mjs) 在单轨迹查看 Flow 详情时聚合工作区家族子任务，消除 Codex 全局视图与 `authorizeRecovery` 的 `409 approval_changed`。回归见 [tests/runtime/recovery-center.test.mjs](../../tests/runtime/recovery-center.test.mjs)。
- **轮次导航与精简（S4、S5、非阻塞建议）**：
  - [src/ui/parts/workbench-threads.js](../../src/ui/parts/workbench-threads.js) 将当前选中 turn ID 纳入 `threadCardSig`；[src/ui/parts/workbench.js](../../src/ui/parts/workbench.js) 键盘导航先解析当前线程头；提取共享 `restoreFocusSafely`（[ui-shared.js](../../src/ui/parts/ui-shared.js)）与 `matchesRecoveryDetail`（[recovery.js](../../src/ui/parts/recovery.js)）。回归见 [tests/hosts/workbench-multi-workspace-batch.test.mjs](../../tests/hosts/workbench-multi-workspace-batch.test.mjs)。
