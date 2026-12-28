# 07-7 · Windows 上的 DSH Shell 策略

[阶段 07 总览](07-windows-dsh-overhead.md) · P1 · 前置 [07-1](07-1-baseline.md) · P04

**先分清是哪一层在选 Shell。** [DSH 驱动](../../src/drivers/dsh.mjs#L275) 以 `--profile headless` 启动并通过 stdin 传入提示。启动时的 `cmd.exe` 由 [07-8](07-8-windows-shims.md) 核查。运行中每条工具命令由哪一个 Shell 执行，必须观察同版 DSH 的实际进程链。Braid 自己为 CIM 启动的 PowerShell 另计。

## 对照实验

固定 Windows、DSH 版本和入口、模型、权限、隔离配置、工作目录及同一条无需 POSIX 的工具命令。记录工具是否实际执行、使用的 Shell、每次启动的父子层级、次数、耗时与退出结果。区分 `powershell.exe`、`pwsh.exe`、`cmd.exe` 和 `bash.exe`。工具未运行或命令不同的样本单列。

| 组别                | 首次委派的 Git Bash 提示 | Braid 自动补充的 Shell 环境 | 用于判断                                           |
| ------------------- | ------------------------ | --------------------------- | -------------------------------------------------- |
| 直接运行同版 DSH    | 无                       | 无                          | DSH 与原环境自身的选择                             |
| 现有 Braid 默认委派 | 有                       | 有                          | 复现实际差异，先确认已检测到 Git Bash              |
| 仅去掉提示          | 无                       | 有                          | 与默认组比较提示影响                               |
| 仅去掉环境注入      | 有                       | 无                          | 与默认组比较环境影响                               |
| 两者均关闭          | 无                       | 无                          | 与仅去提示组比较环境影响，与直接运行组比较剩余差异 |

保留各组一致的继承环境。实验中的“关闭”只影响 Braid 自动添加的字段。不要用 `--raw` 代替单独关闭提示，它会同时移除其他信封内容。只用获准的隔离配置做真实对照，不改用户 `~/.dsh`、不关闭系统防护、不引入进程池。

## 按入口落地

- **首次后台委派。** 在 [构造信封处](../../src/job-worker.mjs#L518) 根据目标驱动 ID 和平台判断，Windows `dsh` 默认不附加 Git Bash 偏好。保留只读、语言、工作区和安全说明，允许用户显式要求 POSIX，不反向强制 `pwsh`。按实际目标判断，不能按调用宿主判断。
- **raw、续接和前台。** [信封](../../src/envelope.mjs#L152) 对 raw 和续接已提前返回。[ask](../../src/commands/dispatch.mjs#L389) 直接传提示。三者仍可能获得自动环境。修改前用模拟 Bash 路径核对，首次、raw、续接的 Shell 提示分别为有、无、无，独立的环境构造均能设置 Bash。
- **环境调整以对照为据。** 若注入会改变工具选择，在 [buildWorkerTargetEnv](../../src/job-worker.mjs#L464) 和 [executeForegroundAsk](../../src/commands/dispatch.mjs#L321) 共用同一判断，跳过 Windows DSH 的自动补充。保留继承环境、显式任务配置、Flow 归属及路由深度的原合并顺序。若没有证据，保留环境行为并记录待核实项。
- **保持作用域。** 不全局改写 [buildDelegationShellEnv](../../src/win-shell.mjs#L157) 与 `resolveShellOption`，不删除用户的 `SHELL`、`Path` / `PATH`、`BRAID_GIT_BASH`、`CLAUDE_CODE_GIT_BASH_PATH`。无 Git Bash、`BRAID_WINDOWS_SHELL=default`、其他目标、非 Windows、`--verify` 与本地回调保持原行为。

## 验收

1. 用[现有 Shell 测试](../../tests/runtime/win-shell.test.mjs)和 [DSH 驱动测试](../../tests/drivers/claude-dsh.test.mjs)覆盖有无 Git Bash、有无 `pwsh`、显式环境、`send`、`--raw`、`continue`、`ask`。加测 DSH 宿主委派其他目标、其他宿主委派 DSH。分别断言信封内容和子进程实际环境，核对 stdin、权限、路由和会话续接。
2. 真实 DSH 按上表保留脱敏链路对照。只有确认 Braid 额外引入的嵌套消失，才能报告这部分改善。若直接运行也嵌套，单列外部原因。缺少同版运行时或授权时，真实链路标为未验证，不能用假驱动通过代替。

## P04 实现与复测

**Windows DSH 首次委派已移除默认 Shell 提示。** 修改前，`codex` 宿主向 `dsh` 发送只读任务时，子进程的 stdin 包含 `Shell (Windows): Default to Git Bash`。新增的 [07-7 用例](../../tests/runtime/win-shell.test.mjs#L188) 在该断言失败。修改后只有 Windows 上的目标驱动 `dsh` 将信封参数 `windowsGitBash` 置空。`dsh` 宿主向 `codex` 委派仍带原提示。未更改启动包装、Shell 探测、环境合并、验证或回调。

### 真实 DSH 与固定工具请求

Windows 10.0.26300 x64，Node v26.15.0，DSH 0.4.0-rc.1，基于 `eba48f5` 的未提交工作区。使用同一个临时工作目录、`DSH_HOME`、`BRAID_HOME` 和 `BRAID_CONFIG_DIR`。固定 `dsh.cmd`、`headless`、`read-only`、`approval-policy=never`。本机回环服务对 `deepseek-flash` 请求返回相同的工具调用。真实 DSH 执行同一个无需 POSIX 的只读 Python 探针。没有调用在线模型或改动用户配置。

五组使用同一个驱动调用和启动参数，分别切换信封提示和自动环境。直接运行组只传任务正文，其余四组保留完整信封。已确认 Git Bash 探测命中，在回环服务核对了提示的有无。每组各 1 次，单位为 ms。

| 组别               | DSH 调用总耗时 | 启动层 cmd.exe | 工具层 pwsh.exe | 探针 python.exe | 工具请求至结果 |
| ------------------ | -------------: | -------------: | --------------: | --------------: | -------------: |
| 直接运行           |           4271 |           4044 |             903 |             236 |           1483 |
| 修改前默认         |           4365 |           4147 |             913 |             246 |           1455 |
| 仅去提示，当前策略 |           4339 |           4117 |             884 |             258 |           1464 |
| 仅去环境注入       |           4504 |           4299 |             881 |             234 |           1454 |
| 两者均关闭         |           4412 |           4198 |             894 |             247 |           1480 |

- 五组都观察到 `cmd.exe → DeepSeek Harness.exe × 3 → pwsh.exe → python.exe`。各层依次为父子关系，每组启动 1 个 `cmd.exe`、1 个 `pwsh.exe`，未观察到 `powershell.exe` 或 `bash.exe`。每组工具执行 1 次，收到探针标记，链上进程退出码均为 0。工具 stderr 均有 2 条 `InvalidOperation` 警告。
- 外部观察器仅跟踪本次启动的进程树，每轮取样后休眠 12 ms。各进程列为首次至末次可见的近似时长，有重叠，极短进程可能漏采。一次在受限工具内读取父进程的尝试失败，已排除。未放宽权限。
- 单独从临时 `PATH` 排除 `pwsh.exe`，直跑和当前策略各 1 次。工具名仍为 `pwsh`，实际均由 1 个 `powershell.exe` 启动探针，分别观察到 1050、1081 ms，未观察到 Bash。两次都收到标记，退出码为 0。

### 完整委派与结论

修改前后分别通过 CLI 执行一次 `send → wait`。DSH 收到的请求都包含信封，只有修改前包含 Git Bash 偏好。两次均收到工具标记并以 `done` 结束。启动层各有 1 个 `cmd.exe`，工具层各有 1 个 `pwsh.exe`，未观察到 `bash.exe`。另在 worker 下观察到 6、7 个直接子进程 `powershell.exe`，其中退出码为 1 的分别有 1、2 个，均不在 DSH 工具链内。

固定请求下，切换环境没有改变工具进程链，因此保留自动环境。该实验固定了模型输出，无法判断模型读到提示后是否会主动拼接 Bash 命令。没有使用获准的在线模型配置重放现场问题，额外嵌套是否消失及性能收益仍待验证。

### 回归

- `node --test tests/runtime/win-shell.test.mjs tests/drivers/claude-dsh.test.mjs tests/runtime/claude-dsh.test.mjs` 共 25 项通过。覆盖首次、raw、续接、前台、跨宿主、显式 POSIX 请求、受限权限、Git Bash 与 pwsh 可用性、环境退出开关、验证和回调。非 Windows 仅运行模拟平台的探测测试。
- 单独用 `launchDetachedJob` 和假 DSH 核对，任务显式传入的三个 Shell 变量生效，Flow 和父任务归属保留。继承深度 3、任务指定深度 1 时，子进程收到深度 4。
- 首次 `npm test` 共 1076 项，1072 项通过、1 项失败、3 项跳过。[Flow 并行取消用例](../../tests/flow/staged-parallel-dag.test.mjs#L662) 报错 `failFast flow must settle`。用 `node --test --test-name-pattern="failFast supervisor cancels a hanging sibling" tests/flow/staged-parallel-dag.test.mjs` 单独连续复跑 3 次均通过。未改动 Flow 或超时断言，首次失败原因未确定。
- `npm test -- --test-concurrency=3` 全量复跑 1073 项通过、0 失败，3 项 POSIX 专用用例跳过。`npm run lint`、本次改动的 Prettier 检查和 `git diff --check` 通过。全仓 `npm run format:check` 仍报告 `.ccpanes/.cache/skills-linked-codex.json` 和 `.claude/settings.local.json`，两个本地文件均未改动。
