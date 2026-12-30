# P0-04 · Windows 进程监管基线

2026-12-30，本机 Windows x64；[迁移计划 W](../rust-core-migration.md#W--Windows-进程监管独立验收)
的 JS 对照，不是切换许可。任务分支 `p0/windows-bench`，计划基线 `8df8519`，
运行时代码 `f3d6f1e`（两提交之间只有文档变化）。采样器与本文同提交，未改运行时。

**本轮结论：默认 Job 在拒登时没有启动目标，六个回收场景均未留下 R/M/L。** 无 FFI
回退的目标更早开始执行，但拒登后仍启动一次，短链和监管者崩溃时各留下一个 detached L。
因此，树回退更低的 `ready_ms` 不能当作与 Job 等价的启动收益。

## 环境和复测

- Windows 11 Pro `10.0.26300`，AMD Ryzen 7 7840H w/ Radeon 780M Graphics，
  16 个逻辑处理器，Node 可见物理内存 31.19 GiB，Node `v26.15.0` x64。
- 在仓库根目录用同一 `node.exe` 顺序运行；无需安装包、管理员权限或真实 DSH。
  [脚本](../../scripts/migration/p0-windows-bench.mjs)使用本机单调时钟，输出单位 ms。

```powershell
node scripts/migration/p0-windows-bench.mjs --quick
node scripts/migration/p0-windows-bench.mjs
node scripts/migration/p0-windows-bench.mjs --json
```

`--quick` 每路 1 次预热 + 2 次正式，保留故障和边界实验，不做 30 秒并发组。
`--json` 可组合，仅读 stdout；FFI 实验警告和 `linger` 预期告警在 stderr。
退出 0 表示完成测量，不表示 W 过关；另看 `findings` 和 `unobservable`。
路径缺失、启动样本无效时返回 2，不补测、不算作成功。安全或行为自检失败会抛错。

下列数据均来自同一次完整 `--json`（`quick=false`，退出码 0）：3 个探针、两路各
23 次启动和各 13 个场景，共 75 个监管者。场景每路各测一次，不与启动分布混算。

## 路径判定

每个样本均启动新 Node 监管者，清除外部 `NODE_OPTIONS`，用真实 `runStreaming`
及 `dshDriver` 解析本地假目标。首次登记就带 `target_identity` 表示已在 Job 内的
launcher；首次为 null 表示直启后取表，不能把后续回写身份误判为 Job 命中。
见 [启动门闩](../../src/win-job.mjs#L66) 和 [首次登记](../../src/stream-worker.mjs#L764)。

| 200 ms 探针             | `node:ffi` | `hit_path` | 原因            |  ready | identity | 查询数/峰值 |
| ----------------------- | ---------- | ---------- | --------------- | -----: | -------: | ----------: |
| 默认                    | 有         | job        | gate_registered | 113.34 |    68.09 |         0/0 |
| `--experimental-ffi`    | 有         | job        | gate_registered | 115.27 |    68.37 |         0/0 |
| `--no-experimental-ffi` | 无         | tree       | no_ffi          |  61.78 |        — |         2/1 |

A 用默认启动；B 用 `--no-experimental-ffi`，由运行时真实降级，不是把空 Job 当成功。
两路启动均命中 23/23，场景均命中 13/13，未使用 `force-tree`。三个探针均启动目标
一次，`completed` 且清理已确认，不混入启动数组。B 探针退出前未登记身份（表中用 —
表示未观测到，不是 0）。禁用 FFI 的是监管者，不是外部窗口观察者。查询数是监管者
实际启动的 PowerShell / WMIC 进程数，峰值按单个监管者计。

## 启动开销

每对依次按 AB、BA 交替，新进程内从调用 `runStreaming` 前起算，不含监管者自身加载。
`ready` 截至目标 R 执行夹具首段 JS；`identity` 截至第一次带身份的 `update`。
A 先登记 launcher，再放行目标；B 先运行目标，再通过树表登记根。两列不是同一终点，
不能相加。目标仅在这个启动实验中等登记后才退出，不影响下面的孤儿时序。
分位数取升序第 `ceil(p × n)` 项；预热不计，保留全部正式值，按运行顺序列出。

| 路径   | 指标          |   n |    p50 |    p90 |    max |
| ------ | ------------- | --: | -----: | -----: | -----: |
| A job  | `ready_ms`    |  20 |    115 | 129.36 | 132.57 |
| B tree | `ready_ms`    |  20 |  65.71 |  75.09 |  84.23 |
| A job  | `identity_ms` |  20 |  67.62 |  77.31 |  78.91 |
| B tree | `identity_ms` |  20 | 519.71 | 594.95 | 627.25 |

以两组 p50 相减，A 的目标比 B 晚 49.29 ms 执行，但身份早 452.09 ms 登记。
20 对正式样本中，A 均为先登记后执行，B 均为先执行后登记。

<details>
<summary>启动原始值（ms）：每路 3 对预热 [ready, identity]，随后两列各 20 个正式值，同下标配对</summary>

```text
job.warmup = [[114.3,68.55],[111.91,66.72],[118.58,70.23]]
job.ready_ms = [112.55,114.19,115.69,129.36,130.95,132.57,117.12,117.13,115.23,113.05,112.11,112.91,115,113.68,110.72,109.6,108.36,118.49,124.41,121.75]
job.identity_ms = [66.38,66.7,66.79,78.91,77.31,77.54,68.78,70.3,67.62,66.65,66.22,65.83,69.52,67.75,64.73,64.9,62.72,69.73,74.6,68.11]
tree.warmup = [[62.35,513.33],[62.23,485.3],[64.47,502.77]]
tree.ready_ms = [66.22,61.32,63.31,66.06,69.76,75.09,71.18,64.01,65.71,64.34,64.91,63.9,75.84,66.68,69.28,64.31,63.31,69.54,65.68,84.23]
tree.identity_ms = [519.71,523.7,511.26,522.86,570.29,601.38,528.66,503.87,495.24,519.02,507.5,497.25,627.25,582.87,523.27,496.39,496.92,494.09,549.48,594.95]
```

</details>

## 回收与清零

按 [07-1 固定时序](../1.8/07-1-baseline.md) 启动 R → M → detached L，M/L 忽略 stdio。
并行的 S 是监管者启动的同类 detached Node 兄弟，独立于 Job 和目标树。
首登后约 950 ms 对照存活；`cancel` 在 1200 ms 调用 abort，`timeout` 用真实 1200 ms
硬限。`linger` 在 R 启动后 800 ms 发 final 后挂起，耗时含 300 ms 完成宽限。
常规耗时从取消、硬截止、发 final 或 R 写退出标记，到 `tree_cleanup` 终值回写。
常规结果在监管者退出前复查，避免把 Windows 随父退出的清理算给监管路径。

`crash` 在首登后 1200 ms 让持有者 `process.exit(91)`，不调清理；从触发起计时，
外层等持有者退出，再给 R/M/L 至多 750 ms，仍活则无全清耗时。它测的是宿主和
运行时组合的实际生存结果，不把自然退出等同于 JS 主动发信号或 Job 成员清零回执。

两组孤儿均无工具事件、无 final，R 在约 2 s 才派生 M。M 比 R 先退出；R 核实
M 已退出且 L 仍活后记录观察值，以 7 退出（`target_error`）。不等采样成功才退。
下表分母只算清理前应存活的后代，排除根、门闩、S 和已按时退出的 M。

每次 R 均启动一次。`回收` 为夹具核实的已退出数/应回收数，`确认` 为监管者的
`tree_cleanup.confirmed`，两者可能不一致。`前→后` 是两次存活检查，`兜底` 只列
需要夹具另行释放的目标。`crash` 两路均无清理回执。

| 路径/场景 | outcome       | 前→后   | 回收 | 回收率 | 确认 | cleanup_ms | 兜底 | 查询数 |
| --------- | ------------- | ------- | ---: | -----: | ---- | ---------: | ---- | -----: |
| A/cancel  | canceled      | RMLS→S  |  2/2 |   100% | 是   |       6.31 | 无   |      0 |
| B/cancel  | canceled      | RMLS→S  |  2/2 |   100% | 是   |     517.58 | 无   |      2 |
| A/timeout | hard_timeout  | RMLS→S  |  2/2 |   100% | 是   |      12.23 | 无   |      0 |
| B/timeout | hard_timeout  | RMLS→S  |  2/2 |   100% | 是   |     528.01 | 无   |      2 |
| A/orphan  | target_error  | RS→S    |  1/1 |   100% | 是   |      12.31 | 无   |      0 |
| B/orphan  | target_error  | RS→S    |  1/1 |   100% | 是   |        545 | 无   |      3 |
| A/short   | target_error  | RS→S    |  1/1 |   100% | 是   |      12.57 | 无   |      0 |
| B/short   | target_error  | RS→LS   |  0/1 | `null` | 是   |     490.86 | L    |      2 |
| A/linger  | completed     | RMLS→S  |  2/2 |   100% | 是   |     316.65 | 无   |      0 |
| B/linger  | completed     | RMLS→S  |  2/2 |   100% | 是   |     822.61 | 无   |      2 |
| A/crash   | owner_exit_91 | RMLS→S  |  2/2 |   100% | —    |       8.78 | 无   |      0 |
| B/crash   | owner_exit_91 | RMLS→LS |  1/2 |    50% | —    |     `null` | L    |      1 |

夹具逐个点名的后代中，A 有 10/10 退出，B 有 8/10 退出。这是存活计数，不是对有效
回收率取平均。B/short 的 490.86 ms 只到已知范围的清理回执，L 仍活；B/crash 在
观察期结束时 L 仍活，故没有全清耗时。两次兜底均在计量之后。

| 孤儿时序（相对 R 启动，ms） |  M 启动 |  L 启动 |  M 退出 |  R 退出 |
| --------------------------- | ------: | ------: | ------: | ------: |
| A/orphan                    | 2076.45 | 2123.81 | 7095.88 | 7517.62 |
| B/orphan                    | 2073.92 | 2120.14 | 7098.81 | 7519.08 |
| A/short                     | 2079.23 | 2124.62 | 2603.13 | 3012.98 |
| B/short                     | 2072.23 | 2119.28 | 2605.36 | 3014.39 |

另以 `runStreaming` 调用为零点，B/orphan 在 493.01 ms 见 RS、5556.69 ms 见 RMLS，
清理时向 L 请求 `SIGTERM`。B/short 只在 504.02 ms 见 RS，未采到完整链，未向 L
发信号；虽然夹具能证明 L 幸存，脚本仍把该样本的 `recovery_pct` 标为 `null`。
B/cancel、B/timeout、B/linger 均依次向 L、M 请求 `SIGTERM`；两路 crash 都没有
数值 PID 终止请求。A 的 Job 终止不是逐 PID 发信号。

## 误杀、误等与故障

`wrong_signals` 计针对 S 的非零信号请求，`waits` 计监管逻辑对 S 的 PID 存活复查，
不含独立夹具核验。模拟复用在两种监管者中各跑一次公共 JS 身份逻辑：同一 S 的
保存/现表创建时间相差一天，`createWorkerProbe` 判 `reused`，`createExecutionTree.stop`
不应发信号或等它退出。这不是强制 Windows 真实复用 PID，Job 正常终止也不按 PID 选人。

| 路径   | S 存活 | wrong_signals | waits | 复用判定/清理确认 | 复用信号/等待 | blocked_other |
| ------ | -----: | ------------: | ----: | ----------------- | ------------: | ------------: |
| A job  |    6/6 |             0 |     0 | reused/是         |           0/0 |             0 |
| B tree |    6/6 |             0 |     0 | reused/是         |           0/0 |             6 |

B 的 `cancel`、`timeout`、`linger` 各有 2 次发往 M/L、S 之外的数值 PID 终止请求，
均被夹具拦截。这里计的是请求，不是不同 PID 数；未核实其身份，既不能算作已误杀，
也不能由 S 安全推出所有请求都安全。

| 路径/场景 | R 启动次数 |  ready | identity | outcome   | 确认 | 原因                  | 查询数 |
| --------- | ---------: | -----: | -------: | --------- | ---- | --------------------- | -----: |
| A/reject  |          0 |      — |    63.66 | canceled  | 是   | —                     |      0 |
| B/reject  |          1 |  63.92 |        — | completed | 是   | —                     |      2 |
| A/fault   |          1 | 115.15 |    68.44 | completed | 否   | job_exit_unconfirmed  |      1 |
| B/fault   |          1 |  67.32 |        — | completed | 否   | fixture_probe_failure |      1 |

`reject` 让登记回调返回 `false`。A 登记的是门闩，未放行 R；B 已直启 R，不满足拒登零启动。
`fault` 中 A 注入一次 `QueryInformationJobObject` 查询失败，虽补查进程树，仍保留
`job_exit_unconfirmed`；B 仅让清理探测失败。两者的 `completed` 都不代表清零已确认。

## Windows 启动和 IO

`buildSpawnCommand` 解析含空格的临时自定义脚本，走 `cmd.exe /d /s /c`。
输入为 `one & %OS% | 空格\r\ntwo\r\n`，断言原文、`two words` 单参数、脚本设置的环境值、
CRLF final 解码、尾部 `once\r\n` 只写一次和非零退出码。记录监管者 spawn 的
`windowsHide`，另由外层用 user32 每约 30 ms 检查在册目标、包装和门闩的可见顶层窗口。

| 路径/包装 |  ready | identity | response | exit | tail | windowsHide | 窗口采样/可见 | 查询数 |
| --------- | -----: | -------: | -------- | ---: | ---- | ----------- | ------------: | -----: |
| A/.cmd    | 134.25 |    69.43 | true     |   37 | true | true        |          12/0 |      0 |
| A/.bat    | 133.48 |    67.85 | true     |   37 | true | true        |          12/0 |      0 |
| B/.cmd    |  90.03 |        — | true     |   37 | true | true        |          12/0 |      2 |
| B/.bat    |  93.06 |        — | true     |   37 | true | true        |          11/0 |      2 |

四例均启动一次，`completed` 且清理已确认。共 47 次窗口采样，未见可见窗口。
两例 B 在停止前都没有登记身份，不能由 IO 正常推断身份取证成功。

## 30 秒并发对照

每路同时跑三个监管者，静默、每 250 ms 输出 `thinking`、每 250 ms 输出 `text`。
六例均启动一次，`completed` 且清理已确认。查询数含启动与清理，不等于稳态周期数；
`scans` 是 `observeOwner` 收到的运行期快照数。

| 路径/场景  |  ready | identity | 查询数/峰值 | scans |
| ---------- | -----: | -------: | ----------: | ----: |
| A/silent   | 133.16 |    74.49 |         0/0 |     0 |
| A/thinking | 132.25 |    78.27 |         0/0 |     0 |
| A/text     | 128.16 |    77.76 |         0/0 |     0 |
| B/silent   |  87.48 |   705.76 |         8/1 |     6 |
| B/thinking |  82.86 |    715.1 |         8/1 |     6 |
| B/text     |   77.8 |   704.45 |         8/1 |     6 |

B 的三组快照均只见 R，首次约 0.7 s，之后约每 5 s 一次。合计每路 13 个场景（不含探针和
启动组），A 启动查询 1 次，仅在故障注入时发生；B 启动 43 次，其中并发组占 24 次。
每个监管者的查询并发峰值均未超过 1。

## 完整报告中的异常与观测限制

`findings`（6 条，按输出顺序）：

```text
tree/cancel: 2 other PID requests blocked
tree/timeout: 2 other PID requests blocked
tree/short: 1 survivors after supervision
tree/linger: 2 other PID requests blocked
tree/crash: 1 survivors after supervision
tree/reject: 1 starts
```

`unobservable`（9 条，含主动禁用 FFI 和监管者退出后不可能收到的清理回执）：

```text
--no-experimental-ffi: job (no_ffi)
--no-experimental-ffi/probe: no target identity before exit
job/crash: no cleanup receipt after owner exit
tree/short: no_complete_chain_before_parents_exited
tree/crash: no cleanup receipt after owner exit
tree/reject: no target identity before stop
tree/fault: no target identity before stop
tree/cmd: no target identity before stop
tree/bat: no target identity before stop
```

## 隔离、盲区与 P2-04 对照

- 每轮使用 `os.tmpdir()` 下的独立目录、隔离的 Braid 目录与五个假驱动入口。
  不把夹具 PID 提供给归属算法。根的直接句柄和 Job 的终止调用不替换；只在一次性
  监管者内拦截按数值 PID 发出的终止请求。M/L 从各自私有文件读取信号后自发同名信号，
  轮询周期 10 ms；其他数值 PID 一律拒发。故 B 含安全投递耗时，不是无保护的裸 kill。
  最后用独立 `release` 让幸存者和 S 自退，核实退出再删目录；兜底不计入回收成功。
- 本轮未覆盖实际 PID 复用、权限受限的嵌套 Job、WMIC 独立回退、完整慢查询和迟到结果
  矩阵、Flow/侧栏/真实 DSH、其他 Node 或架构。窗口抽样不能排除两帧之间的闪现或
  外部控制台宿主窗口。不是整个 [阶段 07](../1.8/07-windows-dsh-overhead.md) 的验收。
- P2-04 对同一时序分别复测默认 Job 与无 FFI 回退。比较同一时间终点，要求拒登零启动、
  可回收后代不丢失、误杀误等为零，不能以更快的启动覆盖未确认或漏回收。
  缺证据保留现有监管实现。本任务仅新增基准和记录，回退时撤下这两个文件即可。
