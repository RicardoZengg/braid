# 07-1 · 基线与后代回收对照

[阶段 07 总览](07-windows-dsh-overhead.md) · P0 · 前置 [01 身份与取消](01-session-monitoring.md) · 主验 P03，提供 P01–P06 的对照数据

**先复现一次旧策略能回收、新策略可能漏掉的进程链。** 若中间进程已经退出，最后一张表无法仅靠父 PID 还原归属。父进程的退出时刻必须独立于候选策略的采样结果。

## 证据分级

- **源码确认。** `v1.7.3`（`eba48f5`）所有走 [runStreaming](../../src/stream-worker.mjs#L656) 的目标都在 Windows 上按 5 秒间隔同步取表，每个 worker 独立运行。[windowsProcessTable](../../src/process-tree.mjs#L70) 启动 `powershell.exe` 调用 CIM，失败尝试 `wmic`。前台 `ask` 没有该定时器。调整 Git Bash 偏好不会关掉扫描。
- **历史单次样本。** Windows、Node `v26.15.0`、有未提交改动。真实 `runStreaming` 和 `dshDriver` 接一个等待 12.2 秒后输出 `final` 的 Node 子进程。4 次同步查询分别用时 6,570、5,760、2,380、3,886 ms，总墙钟约 23.8 秒。查询和目标执行可重叠，不能相加当作 CPU 时间。没有启动真实 DSH。
- **现场反馈待复核。** 约 431 个进程时单次 CIM 约 1.38 秒，PowerShell 约 80–110 MB。另有 Shell 嵌套、60+ 插件、105–245 次工具调用、6–10 并发的报告。单列 DSH 版本、插件、工具并发及 `mvn`、`node --test`、`eslint` 等负载，不能据此归因于 Braid。

## P03 怎样重放

本次用假进程表核对了 [verifiedDescendants](../../src/process-tree.mjs#L366)。根 R、中间进程 M、后代 L 同时可见时能识别 2 个后代。只剩 R、L 或只剩 L 时，从 R 都找不到后代。若此前已保存 L 的身份，仍可在只含 L 的新表中核对它。这个结果只验证归属判断，实机回收仍需按下列步骤验证。

1. 用临时 `BRAID_HOME`、`BRAID_CONFIG_DIR`、假驱动和测试创建的进程。先跑 [M01–M05](01-session-monitoring.md) 与[现有真实进程测试](../../tests/windows/process.test.mjs#L306)。该用例在根仍存活时调用 `stopExecution`，分别检查根和真实子进程退出、更早出生的无关进程存活。阶段 01 记录的 `root must be stopped` 需在独立基线复测，不能直接归因于降频。
2. 新建目标根 R → 中间进程 M → 长寿命后代 L。让 M、L 在首次采样后启动，L 使用独立输出管道或忽略 stdio。校准旧策略能观察到 R、M、L 同时存活的窗口，记录相对启动时刻、M 退出、R 退出和清理时刻。让 M 先退、R 随后退出，L 仍存活。
3. 固定上述创建和退出时序，分别在干净 `eba48f5`、阶段 01 后、候选上重放。用假时钟与注入表固定顺序，再用实机复测。若实机基线本轮未取到完整链，单列无效对照并保留样本。禁止等待候选采到才退出，禁止用夹具掌握的 PID 清单替运行时补证。
4. 分别覆盖有工具事件、无事件、有终态后挂起、无 `final` 崩溃、取消与硬超时。增加中途快照缺行后恢复、根或后代 PID 复用、两次采样间整条短链消失。复用和无关程序用假表及信号记录器模拟。夹具在断言后用自有句柄兜底清理，单记兜底次数。

| 观察结果                                     | 决策                                                                     |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| 任一安全基线能回收 L，候选漏掉或仅由夹具回收 | P03 失败，阻止 [07-4](07-4-stream-tracking.md) 切换                      |
| 两边都未观察到短链                           | 列明证据盲区，不能充当回收通过样本                                       |
| PID 已复用、归属不明或新进程被误等           | 已复用不得发信号或等待新进程。未知仅限时复查，误杀、误等或虚报成功均失败 |

## 测量与交接

- 先测单独 `runStreaming`，再逐项加入完整 worker、Flow owner、`wait`、可见侧栏。分启动、稳态、收尾统计树快照、单 PID、批量身份、回退、DSH 启动和工具命令。记录逻辑请求数、实际启动数、合并数、并发峰值、超时与残留。按触发原因归类，不能把整个慢查询期间都剔出稳态。
- 用单调时钟记录事件循环延迟、取消标记到被读取、读取到清理结束、端到端耗时。分别报告 worker、探测进程、DSH 及工具的 CPU 时间、峰值内存，注明内存口径。`WmiPrvSE.exe` 为共享进程，只报相对同机空闲背景的变化。观察手段本身不得反复启动 PowerShell。
- 沿用[阶段 08](08-performance-validation.md)的同机冷热口径，建议预热 3 次后每组至少 20 次，记录系统、硬件、Node、版本或快照、样本、次数、p50、p90、最大值和异常样本。少量实机结果逐次列出。仅保留匿名数值与必要的链路摘要，未采样标“待测”，不存命令正文、凭据、真实 PID 清单或全机进程表。

```bash
node --test --test-name-pattern="real orphan behind a reused ParentProcessId" tests/windows/process.test.mjs
node --test --test-name-pattern="07-1 baseline" tests/windows/process.test.mjs
npm test -- runtime/repo-family.test.mjs
```

本次审查在 Windows、Node `v26.15.0` 的当前工作区单独运行第一条命令，1 项通过，未复现 `root must be stopped`。工作区包含进程管理改动，仍需独立基线及根先于后代退出的对照。交付时附时序、实际收到的信号、退出确认和兜底回收记录。

## 本轮实现与验证

- [x] 在 `tests/windows/process.test.mjs:430` 增加假进程表基线。完整快照能识别 R → M → L，R、M 消失后的新表无法从父 PID 还原 L；此前保存的 L 身份仍能使 `stopExecution` 只发送一次 `SIGTERM`。
- [x] 在 `tests/windows/process.test.mjs:482` 增加真实受控进程链。临时目录中启动 R → M → L，先保存包含三者的快照，再让 M 退出、R 退出，最后由 `stopExecution` 回收仍存活的 L。L 使用独立 detached 进程和忽略输出管道，夹具在断言后清理自有句柄。
- Windows、Node `v26.15.0` 当前工作区运行 `node --test tests/windows/process.test.mjs`，12 项通过，0 项失败。历史 `root must be stopped` 用例本轮通过。
- `git diff --check -- tests/windows/process.test.mjs` 通过。未修改版本号、发布配置或运行时依赖。
- `npm run lint` 通过。`npm run format:check` 仍报告工作区既有的 `.ccpanes/.cache/skills-linked-codex.json`、`.claude/settings.local.json` 与 `tests/runtime/steer.test.mjs`。
- `npm test` 共 968 项，960 项通过、5 项失败、3 项跳过。失败集中在 `tests/drivers/dsh-error.test.mjs`、`tests/flow/core.test.mjs`、`tests/flow/lifecycle.test.mjs`、`tests/flow/staged-dag-and-rerun.test.mjs` 和 `tests/flow/trace.test.mjs`，与本轮 Windows 基线夹具没有改动交集。

本轮尚未在干净 `eba48f5`、阶段 01 后快照和候选版本之间完成同一时序的三方重放，也没有完成 5 秒采样策略的开销测量、工具事件和无 `final` 场景。上述项目继续标记为待测，不能据本轮结果宣布 P03 或阶段 07 通过。
