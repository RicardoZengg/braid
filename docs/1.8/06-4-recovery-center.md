# 06-4 · 恢复中心与证据定位

[阶段 06 总览](06-recovery-steer.md) · 前置：[01](01-session-monitoring.md)、[05](05-workbench.md)、[06-1](06-1-eligibility-receipts.md) · 对应 H03、H05、H06

**审查结论：扩展已有“待处理”，不要另建一套任务状态。** [线程判定](../../src/session-tree.mjs#L187)和[前端分组](../../src/ui/parts/ui-shared.js#L560)主要关注错误和待审，单看 `status` 会漏掉“任务完成但回调失败”。反过来，也不能把所有带 Worktree 或历史失败的任务都算成异常。

## 如何从告警到证据

1. 列表基于[任务摘要](../../src/sidebar-detail.mjs#L185)、[运行与投递状态](../../src/job-store.mjs#L258)、[回调摘要](../../src/board-cache.mjs#L334)筛选。按实际轨迹、任务、执行归并原因，带工作区、父会话、任务名称、最近变化时间。一次执行多种异常保留多条原因，不重复计任务数；同线程旧轮次不得覆盖新轮次。归档历史仍可查，不自动恢复到活动列表。
2. 分别展示执行状态、结果是否生成、验证是否有效、报告是否送达。选择原因才加载[诊断与恢复建议](../../src/job-diagnostics.mjs#L183)、最近活动、产物和 Diff。不要在列表刷新时逐条读完整日志、跑 Git 预检或重新探测所有进程。
3. 列表和 Inspector 共用一份操作资格与禁用原因。写操作由服务端在执行前重新核对权限、任务、轮次和动作条件。过期、缺失或读取失败时保留证据时间，只允许复查。查看告警本身没有写入、取消、重启或审批副作用。

## 恢复决策表

| 现象                         | 证据与首选入口                                                                                                   | 禁止或限制                                                                             |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| worker 身份不明或 PID 已复用 | 最近身份、检查时间、启动和后代证据；进入阶段 01 复查                                                             | 未知不强杀，复用不等待新进程；后代未清不释放 Worktree                                  |
| 已确认启动失败               | 启动原因、执行记录、可用 spec 和产物；确认无遗留后显式重启                                                       | `failure_certainty=definite` 也可能来自只读任务，不证明进程已退出                      |
| 限流或无候选                 | 冷却、预算、排除理由及替代候选；进入[04-C 只读试运行](04-routing.md)                                             | 不重置冷却、不修改策略、不绕过隔离或拒绝规则、不自动派发                               |
| 超时、静默、重复失败         | 最近有效活动、产物、日志与改动；选择等待、[纠偏](06-3-steer-workbench.md)或普通续问                              | 慢思考和重连不等于故障；告警不能自动中断任务                                           |
| 验证失败或失效               | 命令、退出码、`verified_at`、输出摘要和相关改动；按[新鲜度](../../src/verify-runner.mjs#L85)区分当前、过期、未知 | 不把旧通过或无法核验的结果当本轮通过                                                   |
| 已结束但报告未送达           | 分开列出 DSH 回注和各回调通道的本轮回执、尝试时间、补投资格；转 [06-5](06-5-batch-retry.md)                      | 未知先核对接收方；不能把补投变成执行任务                                               |
| Flow 待审                    | 定位父任务、本轮待审阶段及[所有实际依赖](../../src/flow/approval-evidence.mjs#L115)的产物、改动和验证            | 读取 `approvals[].dependencies`，不只看兼容字段 `previous_stage`；旧轮证据不能用于审批 |
| Worktree 未交付              | 查看分支、Diff、未提交文件、验证和[只读预检](../../src/worktree.mjs#L282)                                        | 目录存在不等于未交付；不自动合并、清理或丢弃改动                                       |

## 验收

- H03：同一任务分别从列表和详情进入，禁用原因、可选动作一致。列表打开后变更执行或权限，旧动作不能生效。
- H05：构造 `done` 且验证失败、回调未知的任务，显示一个任务和两条独立原因。补投成功只消除相应原因。多前驱、多待审阶段与有未提交改动的 Worktree 均可定位，查看前后任务数、审批状态、冷却和文件内容不变。
- H06：点击历史告警能到对应工作区和原轮次；证据已失效时说明原因，不落到同名任务。详情跳转由 [06-6](06-6-navigation.md) 统一处理。

## 实施与验证记录

2026-12-27，Windows x64、Node `v26.15.0`，基于 `eba48f5` 的未提交工作区。以下只记录 06-4 覆盖的 H03、H05、H06 路径，不代表批量重试、通用导航或真实宿主验收完成。

- **H03 · 操作资格。** [恢复摘要与详情](../../src/recovery.mjs)将八类异常归并到执行，列表不逐条做 Git 验证。宿主写请求携带轨迹、任务、执行和版本，[控制面](../../src/control-actions.mjs)在执行前重读并核对权限及动作条件。缺字段、权限变化或换轮次返回 `409 stale_snapshot`。已有后继时重启原任务返回 `successor_exists`。停滞告警只提供查看和纠偏入口，不串联取消与旧版本重启。
- **H05 · 查看与执行分开。** 同一已完成任务的验证失败和回调异常只计一个任务。切换原因不触发补投；成功补投仅清除投递异常。审批展示每个待审阶段的全部依赖。缺少新鲜度证据、无效时间、非布尔成功值、超时或非零退出码均不能用作验证通过的依据。路由预览不改预算，Worktree 预检保留任务记录与未提交文件。
- **H06 · 精确定位。** [工作台](../../src/ui/parts/workbench.js)用轨迹和执行身份定位通知与历史告警。两个工作区同名任务中，选中第二个后替换其执行，旧入口不打开同名任务，原证据时间仍可见，只保留复查。增量响应要求 `full_refresh_required` 时再请求一次完整详情。

### 复现与修复

- 旧宿主用例只传 ID，续问和交接返回 `409`。改为从真实列表或详情提取快照，另测缺字段拒绝。Windows 假驱动取消用例等待目标身份登记后重新读取快照，不以连续两次相同版本推断登记完成。
- [Flow 依赖回归](../../tests/flow/staged-workflow.test.mjs)原先将缺少时间及指纹的记录视为可审批；补充有效指纹并分别验证缺证、畸形和矛盾回执。[同名任务回归](../../tests/hosts/workbench-multi-workspace-batch.test.mjs)在换轮后点击旧预检按钮曾发出第 3 次请求；现只保留用户明确发起的两次预览。
- 路由并发夹具在 `FORCE_COLOR=3` 下输出带 ANSI 的布尔量，`JSON.parse` 失败。子进程改为显式写 JSON，默认环境复测通过。

### 定向验证

以下三组分别通过 **26、19、10** 项，合计 **55 项，0 失败、0 跳过**。使用临时仓库、假驱动、受控回调和测试 DOM；宿主接口覆盖本地 HTTP、SSE、DSH 及 Codex MCP，不等同于实际桌面宿主。

```bash
FORCE_COLOR=0 node --test --test-concurrency=2 --test-name-pattern='approval|flow control actions|sidecar flow actions|running source job|worktree delivery summary|recovery|worktrees and quiet|verification and delivery|definite read-only|previous Flow|unverified worker|board and detail' tests/flow/{staged-workflow,staged-parallel-dag}.test.mjs tests/runtime/{recovery-center,fork-and-preflight}.test.mjs
FORCE_COLOR=0 node --test --test-concurrency=2 --test-name-pattern='H03: an execution-bound|H06: recovery|reconnecting, stalled|colorGuard:|i18nParity:|lazyInit:|generated dsh/client.js|live SSE refresh|full_refresh_required|notification click|callback:retry retries|late reinjection|late delivery|steer: changed execution|steer: approval|cross-workspace needs-you|renders session tree, diff, recovery|preview respects attempt order' tests/hosts/{ui-guardrails,ui-keyed-patch-and-throttle,p2-14-a11y-responsive,v13-wave1-telemetry-ui,workbench-multi-workspace-batch,bridge-contract,p1-wave3-inspector-callbacks,braid-board-workbench,routing-panel}.test.mjs
node --test --test-concurrency=2 --test-name-pattern='Codex board isolates|direct continue/restart|P2.1: cross-harness|P2.2: --verify|W2-3 continue|DSH /api/braid/events streams|DSH /api/braid/ctl registers|Antigravity sidecar enforces|dsh client bundle has zero drift|session reservation admits' tests/hosts/{codex-board,v3-p0-p1-upgrades,v3-p2-upgrades,wave2-regressions,dsh-sidebar-http,sidebar-ui}.test.mjs tests/runtime/routing.test.mjs
```

`npm run lint`、`git diff --check` 通过；`npm run sync:ui` 二次同步三份生成物内容不变。`npm run format:check` 仍报告两份 Git 忽略的本机设置及缓存，单独排除它们后 Prettier 通过，未修改本机文件或忽略规则。修复前全量测试失败，之后按要求停止全量运行，只做上述定向回归。真实宿主、浏览器及其他操作系统留待阶段 08 验证。
