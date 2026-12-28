# 07-5 · Flow 所有者与取消

[阶段 07 总览](07-windows-dsh-overhead.md) · P1 · 前置 [07-2](07-2-windows-probes.md)，联测 [07-3](07-3-lifecycle.md) · P02、P06

**取消标记和 owner 身份复核有不同的时限。** [wireWorkerCancelSignal](../../src/worker-shared.mjs#L279) 默认每 100 ms 检查取消标记，首次及每 10 个 tick 可能复核 owner 的创建时间。只有带有效 owner PID 和身份的路径才有这项周期成本。`eba48f5` 用 `processIdentity` 查全表，当前工作区改用 `workerIdentity` 查单 PID，仍可能每秒同步启动 PowerShell。

## 拆开三处成本

| 位置                                                                                                                                               | 审查与实施边界                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [派发登记](../../src/worker-shared.mjs#L33) 和 [worker 自报](../../src/worker-shared.mjs#L255)                                                     | 启动阶段单列计数。优先复用本轮已核实的 worker 身份。保留启动前检查取消及登记时的轮次保护。                                                                      |
| [Flow 上下文](../../src/commands/flow.mjs#L150)、[临时上下文](../../src/flow/runtime.mjs#L63) 与 [orchestrate](../../src/flow/primitives.mjs#L249) | 正常 Flow 传入 owner 身份，缺失时生成 roster 仍可能触发全表查询。只需创建时间时使用身份查询。保留 [flow spawn 校验](../../src/commands/flow-inspect.mjs#L104)。 |
| [执行期监护](../../src/worker-shared.mjs#L292)                                                                                                     | 保持本地取消检查独立。合并在途身份复核，禁止按每个 tick 排队，不能把每秒全表换成每秒冷启动单 PID 查询。                                                         |

## 判定与退出

1. 启动前已有本轮取消标记时先中止。运行中标记出现时在下一次本地检查触发 `AbortController`，不等外部命令。重复事件只触发一次，继续支持信号处理和 `dispose()`。
2. 优先验证有本轮归属的 owner 生命周期通知是否可用。[脱离运行的 worker](../../src/worker-shared.mjs#L36) 没有默认的父子 IPC 通道。[投递监护](../../src/worker-shared.mjs#L211) 只服务已启用的投递通道，不能当作通用 owner 通知。
3. 无可靠通知时保留轻量存活检查，按现有失联时限异步复核单一身份。可靠退出或确认 PID 复用才据此中止本轮子任务。权限不足、时间不可比或证据缺失返回未知并限时复查，不向 owner 或复用该 PID 的程序发信号。
4. 每次结果核对 owner、执行轮次和监护是否已释放。超时或取消后回收探测；迟到结果不能中止下一轮。若候选只靠延长间隔降低启动次数，却推迟失联发现，则不通过。

## 验收

- **P02** 以无 owner、正常 Flow、缺身份的临时上下文和 roster 启动分别对照。2–3 个 worker 运行 30 秒，分开记录启动登记、生成 roster、运行期复核的外部命令次数与耗时。比较 owner 退出到子任务发现的延迟，不让稳态启动数随秒数逐秒增加。
- **P06** 在慢查询超过 5 秒时写入取消标记，记录写入、首次读取、触发中止、清理结束。另测 owner 退出、PID 复用、缺证据、复查恢复、取消与结果同时到达及释放后回包。验证中止次数和遗留监听器、定时器、探测进程数量。
- 扩展 [Flow 生命周期用例](../../tests/flow/lifecycle.test.mjs#L143)。现有替身注入同步身份结果，保留其立即判定能力。异步测试用受控完成信号验证先后关系，禁止靠固定休眠放宽原断言。

## 本轮实现与验证（2026-12-27）

- `wireWorkerCancelSignal` 将取消标记、owner PID 存活和创建时间复核分开。取消标记与 PID 存活仍在每个本地 tick 检查，owner 身份首检后默认每 5 秒复核，同一时刻只允许一个异步探测。取消或 `dispose()` 会中止在途探测，迟到结果经过代次校验后不能影响已结束的监护。
- `isProcessIdentityAliveAsync` 将取消信号传入单 PID 探测。`orchestrate()` 在临时 Flow 上下文中缓存一次 owner 身份查询结果，并复用并发生成 roster 的在途查询。已有 Flow owner 身份直接沿用，不重复取证。
- 新增 [Flow 生命周期用例](../../tests/flow/lifecycle.test.mjs#L233)，覆盖取消标记独立生效、在途探测合并、稳态不按秒重启身份查询、释放后的迟到 PID 复用结果和 5 秒后的受控复查。
- `node --test tests/flow/lifecycle.test.mjs`：7 项通过。
- `node --test tests/windows/process.test.mjs`：38 项通过。
- `node --test tests/runtime/timeout-none-and-grace.test.mjs`：46 项通过。
- 定向 `eslint`（5 个源码文件和 Flow 生命周期测试）：通过。`node_modules/.bin/prettier --check docs/1.8/07-5-flow-owner.md` 与 `git diff --check` 通过。全局 `npm run lint` 仍有 `src/job-manage.mjs:117` 的长行错误，全局 `npm run format:check` 仍报告 `.ccpanes/.cache/skills-linked-codex.json`、`.claude/settings.local.json` 和 `src/job-manage.mjs`，这些不在本轮 Flow owner 变更范围内。

P02/P06 的 2–3 worker、30 秒并发以及 Windows 实机 PowerShell 启动次数和延迟记录仍待阶段整体验收，当前不据专项单测宣布阶段 07 通过。

## 追加复测（2026-12-27）

- `node --test tests/flow/lifecycle.test.mjs`：7 项通过。
- `node --test tests/windows/process.test.mjs`：38 项通过。
- `node --test tests/runtime/timeout-none-and-grace.test.mjs`：46 项通过。
- `npm test -- windows`：46 项通过。
- `npm test -- flow`：135 项通过。
- 3 个并发 owner 监护在 Windows 实机运行 30,004 ms，`poll_ms=100`、`identity_recheck_ms=5000`。本地 PID 存活检查 846 次，身份探测 18 次，低于 3 个 worker 各 7 次的上限。监护释放后脚本正常退出，未观察到测试创建的探测进程残留。

这次并发样本只覆盖 owner 监护本身，身份探测通过真实 `workerIdentityAsync` 执行。尚未把 Flow、`wait`、侧栏、密集工具和超过 5 秒的慢查询放进同一组 30 秒实机样本，也没有完成基线版本与候选版本的 PowerShell 启动次数、延迟、CPU 和内存对照。因此 P02/P06 及阶段 07 仍保持待整体验收状态。
