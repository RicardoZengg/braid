# 07-3 · 身份登记与终态清理

[阶段 07 总览](07-windows-dsh-overhead.md) · P0 · 前置 [07-2](07-2-windows-probes.md) · P03、P06

**开发已完成，P03、P06 专项验证通过，阶段 07 全量验收仍待。** 异步探测可能晚于取消、目标退出或下一轮启动。原先仅凭任务 ID 回写会让旧结果覆盖新状态。Windows 仍保留 5 秒采样，采样频率调整留给 [07-4](07-4-stream-tracking.md)。

## 启动与回写

1. 区分 worker、本轮直接子进程和更深的后代。目标启动后立即接输出、`error`、`exit`、`close`、取消及硬超时，处理已取消的信号。以实际启动时刻登记 `target_pid`、`execution_started_at` 和 `hard_deadline_at`，保留 `none`。首次采样不延后计时。
2. 首次身份未核实时保留未知。持有本轮子进程且未退出时，异步核对 PID、父 PID 为当前 worker、创建时间可比及启动窗口。将已核实的身份登记到追踪器并补写 `target_identity`。禁止在目标退出后用当前同 PID 的进程重新建立归属。
3. 锁外查询，在 [updateWorkerExecution](../../src/job-worker.mjs#L408) 的轨迹锁内复查 [sameTargetExecution](../../src/job-store.mjs#L156)、运行状态、目标 PID、此次启动记录及结果顺序。停止后、旧轮次或已有冲突身份的结果一律不回写。普通任务不能仅凭 `execution_seq` 判断。
4. [取消等待](../../src/commands/cancel-tree.mjs#L342) 在 worker 先退时仍会检查目标。覆盖首次查询前退出、查询失败后恢复及取消竞争。未知状态只能限时复查，不能凭 PID 存活补认身份，也不能让调用方接管并终止目标。

## 停止与清理

- **统一入口。** [stop 与 cleanup](../../src/stream-worker.mjs#L272)、[自然退出](../../src/stream-worker.mjs#L482) 和异常兜底共用一次 `state.stopping`。在首个异步等待前登记清理任务，停止新采样，合并取消、硬超时、完成宽限和退出竞争。保留原始错误与取消优先级，处理异步拒绝。
- **逐次取证。** [createExecutionTree](../../src/process-tree.mjs#L662) 每轮清理独立取表。普通采样只给候选，不能授权发信号。核实根和已保存的后代身份，根已退出仍要复核已知后代。只沿已核实的父子关系扩展。缺行保留待核验，PID 已复用立即排除新进程及其子树。
- **限制信号范围。** Windows 对 worker 继续走协作取消。worker 停止自身直接子进程时依赖本轮持有的有效句柄。对表中后代逐个核实，升级前重新取证。禁止按名称、裸 PID、进程组或旧列表快照终止。快照与按 PID 发送信号之间仍有竞态，不承诺原子性。
- **共用截止时间。** 在途探测回收、首次取表、回退、等待、升级复核和退出确认共同消耗清理预算。区分默认 15 秒完成宽限、`stopExecution` 默认 500 ms 等待及 Windows [默认 10 秒取消窗口](../../src/cli-args.mjs#L30)。[输出排空](../../src/stream-worker.mjs#L87) 与清理并行，目标退出后最多再等 500 ms，且不超过剩余清理预算。
- **诚实报告。** 目标结果和整树是否清理分别确认。只有清理确认后才提示 `cleaned up process tree`。已知后代仍在、证据不足或超时要保留未确认原因，传给取消等待及 [06-2](06-2-steer-runtime.md)，不得据此开启续问。保留有界输出排空和原生终态错误。

## 验收

- **P03** 复跑 [07-1 的时序](07-1-baseline.md)。加测一次缺行后 L 恢复可见、R 已退出但 L 身份匹配、同 PID 换人及未知父节点。只回收已证实的本轮进程。
- **P06** 注入查询未完成就取消、取消与退出同到、旧执行迟到、升级前身份变化、清理失败和管道被后代继承。断言一次清理、无重复信号路径、无旧身份写入，预算耗尽能返回未确认。
- [前台 ask](../../src/commands/dispatch.mjs#L236) 失败时经 [stopForegroundTree](../../src/commands/dispatch.mjs#L187) 等待清理和每次复核，保留同步替身、stdin 错误、超时和退出语义。复跑 [Windows 进程](../../tests/windows/process.test.mjs)与[完成宽限测试](../../tests/runtime/timeout-none-and-grace.test.mjs#L293)。

## 本轮开发记录

- [启动登记](../../src/stream-worker.mjs#L631) 先接入输出、退出、取消与超时，再开始采样。目标身份核实后补写。会话与终态发布也复查同一份启动记录，拒绝跨轮次写入。
- 取消等待逐轮核对已知身份。新任务从 `cleanup_pending` 推进到清理回执。终态清理未确认时，取消返回原因，普通 `continue` 和 `steer` 均不启动续问。旧任务缺少回执时沿用原有身份核验。
- 本轮第三步测试已完成。缺行恢复、根先退出、升级前 PID 复用、继承管道、取消竞争、旧轮次回写和前台异常路径均有通过样例。Windows 套件与 07-3 专项通过，阶段 07 的全量门禁仍受其他模块失败和 Hosts 测试进程挂起影响。

## 第三步测试阶段结果（2026-12-26）

- **P03、P06 专项** 运行 `node --test --test-name-pattern='07-3|07-1 baseline|M03|M04|M05|stopExecution|late registration|unconfirmed cleanup' tests/runtime/timeout-none-and-grace.test.mjs tests/runtime/state-lock.test.mjs tests/windows/process.test.mjs`，17 项通过，0 项失败。
- **Windows 套件** 运行 `npm test -- windows`，46 项通过，0 项失败。
- **阶段源码 lint** 相关 5 个源码文件定向 `eslint` 通过。当前工作区全仓 `npm run lint` 仍有 46 个长行错误，分布在其他模块。
- **Runtime 套件** 388 项中 384 项通过、1 项失败、3 项跳过。失败为 `tests/runtime/fork-and-preflight.test.mjs:161`，实际错误 `Recovery unavailable: stale_snapshot`，预期 `/still running/`，与 07-3 用例无交集。
- **Flow 套件** 134 项中 129 项通过、5 项失败，失败集中在 staged parallel/UI 控件和验证证据契约，与 07-3 生命周期用例无交集。
- **Hosts 与全量门禁** Hosts 测试输出完最后一项后超过 4 分钟未退出，全量 `npm test` 在同一 Hosts 阶段超过 6 分钟未汇总，两个进程均已停止。`npm run format:check` 仍报告工作区 53 个文件，相关生命周期文件仅 `src/job-worker.mjs` 受 CRLF/LF 行尾差异影响。
- **阶段结论** P03、P06 的误杀、漏回收和旧状态覆盖专项条件已通过。阶段 07 暂不宣布全量通过，也不切换 5 秒采样策略。
