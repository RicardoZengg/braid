# P2-04 · Windows x64 Job Object 三路实测

**裁决：P5-01 在支持该创建方式的 Windows x64 上采用 Rust Job Object。现在不切换
worker。** 相对默认 JS Job，候选在 20 对正式样本中每次都更早登记、更早执行 R，
`ready_ms` p50 减少 38.80 ms（30.3%），`identity_ms` p50 减少 31.94 ms（42.7%）。
两者拒登均零启动，回收均为 10/10；收益不是比 JS Job 多回收了进程。Rust 消除了
中间 Node 门闩和对实验性 FFI 的依赖。禁用 FFI 的 JS tree 虽比 Rust 早 16.72 ms
执行 R（p50），却在拒登时已启动一次，且两次遗留 detached L，不能作为等价替代。

代价是维护 Win32 ABI、参数编码、句柄继承、管道与平台构建。本机 release exe 为
290,304 字节，不代表绑定体积。P5 应把同一所有权机制放进长寿命 worker，不是为每条
事件启动 exe。上线前需在实际绑定中重放矩阵，验证取消竞态、受限 Job 和驱动参数；
不可用时在启动前选择现有 JS 路径，已创建进程或清理证据不足时禁止自动重启目标。
若集成后出现漏收、误杀、误等或拒登放行，撤销采用决定，保留原监管。

## 范围与复测

- [迁移计划 W](../rust-core-migration.md#W--Windows-进程监管独立验收)，
  [P0-04 基线](p0-04-windows-bench.md) `7fcaf14`。本轮从 `e55c966` 起，
  `p2/windows-prototype` 的原型、脚本和报告同一提交。没改 `src/`、P0 或主 Cargo 工作区。
- Windows 11 Pro `10.0.26300` x64，AMD Ryzen 7 7840H，16 个逻辑处理器，31.19 GiB，
  Node `v26.15.0`，Rust/Cargo `1.101.0`，`x86_64-pc-windows-msvc`、`rust-lld` 与
  本机 xwin CRT/SDK 库。可用提供 `kernel32.lib` 的 MSVC 工具链；本次未测其他配置。
- 在仓库根目录运行。独立 [Cargo 包](../../rust/prototypes/win-job-proto/Cargo.toml)
  自带空 `[workspace]` 与锁文件，无外部 crate、不需 npm 运行时依赖。

```powershell
$m = 'rust/prototypes/win-job-proto/Cargo.toml'
cargo fmt --manifest-path $m --all -- --check
cargo clippy --manifest-path $m --all-targets -- -D warnings
cargo test --manifest-path $m
cargo build --manifest-path $m --release
node scripts/migration/p2-windows-proto-bench.mjs --quick
node scripts/migration/p2-windows-proto-bench.mjs
node scripts/migration/p2-windows-proto-bench.mjs --json
```

[脚本](../../scripts/migration/p2-windows-proto-bench.mjs)要求外层能使用默认 `node:ffi`
作独立观察者。缺平台、FFI 或 release 产物退出 2；路径错配、无效启动样本、缺窗口样本、
候选漏回收等断言失败非零退出。不剔除坏值补测。`--quick` 仅缩为各 1+2 次启动并省去
30 秒并发组。`--json` 可组合，仅读 stdout；FFI 实验警告和 JS `linger` 告警走 stderr。
退出 0 不表示 tree 等价，须看 `findings`、`blind`、身份缺失和实际幸存者。

Rust 四项检查、快速和完整轮均通过。仓库额外检查有两个环境前提：

- 当前 worktree 未安装开发依赖，lint 使用同提交主工作树的工具和逐字一致的配置。
  根 Prettier 会扫描独立 `target/` 的 Cargo 指纹 JSON；在构建前或清理该包的产物后
  运行 `npm run format:check`，不要改写生成文件。
- 委派环境的 `BRAID_ROUTING_DEPTH=1` 导致 6 项路由测试触发嵌套限制。只在离线测试
  子进程去掉该变量后，两份路由测试 50/50 通过；`npm test` 1170 通过、0 失败，
  跳过 3 项 POSIX 和 1 项未构建的主工作区 `.node`，不含本次实测的 Windows 路径。

## 协议与测量边界

- A 默认 Node、B `--no-experimental-ffi` 均 fork 未改动的
  [P0 owner](../../scripts/migration/p0-windows-bench.mjs#L190)，实际走 `runStreaming`
  和 `dshDriver`；首次 `update` 带身份才算 Job。另测显式 `--experimental-ffi`。
  环境白名单隔离 Braid 目录、五个假驱动和 `NODE_OPTIONS`。三路共享 P0 的序列化
  R/M/L/S 夹具与信号邮箱，不向监管算法提供夹具名单。
- C 是独立 Rust exe。[Win32 层](../../rust/prototypes/win-job-proto/src/job.rs)
  创建匿名、不可继承的 `KILL_ON_JOB_CLOSE` Job。`CreateProcessW` 使用
  `CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT`，
  `PROC_THREAD_ATTRIBUTE_JOB_LIST` 在创建时分配，避免先创建后分配的崩溃窗口；
  `HANDLE_LIST` 只传三个标准句柄。失败不回退直启。包装脚本登记的是 `cmd.exe`，
  直接启动登记 R；A 登记中间 Node launcher，B 后补 R 身份。
- [行协议](../../rust/prototypes/win-job-proto/src/main.rs)：`ready PID FILETIME`；
  外层以只读句柄独立核对映像和 `GetProcessTimes` 的 100 ns 整数，不转浮点。
  仅 `allow PID FILETIME N` 加 N 字节输入可放行；`reject`、错误身份或登记 EOF
  不恢复主线程。`out N` 后接 N 个原始字节，不把目标输出当回执；stderr 直接继承。
  `cancel`、`timeout`、`exit` 或目标退出触发一次 `TerminateJobObject`。以 20 ms 间隔、
  2 s 预算查询 `JobObjectBasicProcessIdList`，成功且分配数与列出数均零才确认。
  `done 原因 退出码 状态 查询次数 查询错误码` 后，正常清理保留 Job 至观察者关 stdin
  或最多 2 s；查询失败直接关 Job，不能据此把未确认升级为成功。
- `ready_ms` 到 R 进入夹具，`identity_ms` 到首次身份登记。A/B 从 `runStreaming` 前算，
  不含 JS 监管者自身载入；C 从发起 Rust exe 前算，含进程冷启动、创建目标和握手，
  `ready` 还含外层复核。不是同一身份对象或整条 CLI 耗时，两列不能相加。C 的计时器、
  `final` 解释和结果映射在测试父控，不是移植后的 `stream-worker`。

## 启动与命中路径

数据取自同一次完整命令（本机时间 2026-12-31 00:02:59–00:06:15，退出 0）。
4 个 200 ms 探针、3 × (3 次预热 + 20 次正式)、3 × 13 个场景和 4 个 C 附加用例，
共 116 次持有者启动。启动组按 ABC、CBA 交替，只有该组让 R 等到登记才退出。
分位数采用升序第 `ceil(p × n)` 项。下文时间均为 ms，`—` 表示没有观测值，不是零。

| 探针                      | 命中 |  ready | identity | 查询/峰值 |
| ------------------------- | ---- | -----: | -------: | --------: |
| A 默认                    | job  | 124.70 |    73.12 |       0/0 |
| `--experimental-ffi`      | job  | 123.20 |    73.45 |       0/0 |
| B `--no-experimental-ffi` | tree |  70.18 |        — |       2/1 |
| C `win-job-proto`         | rust |  90.65 |    45.14 |       0/0 |

四个探针均启动一次，`completed` 且清理确认。三路各 23/23 启动、13/13 场景命中指定
路径，C 附加 4/4 命中。没有强制 tree 或跳过 Job 的样本。正式启动每路 n=20：

| 路径 | 指标          |    p50 |    p90 |    max |
| ---- | ------------- | -----: | -----: | -----: |
| A    | `ready_ms`    | 127.86 | 140.57 | 152.23 |
| B    | `ready_ms`    |  72.34 |  81.05 |  86.86 |
| C    | `ready_ms`    |  89.06 |  92.44 | 101.81 |
| A    | `identity_ms` |  74.82 |  79.73 |  87.37 |
| B    | `identity_ms` | 522.47 | 580.96 | 639.97 |
| C    | `identity_ms` |  42.88 |  44.01 |  46.35 |

```text
预热 [ready, identity]
A [[126.83,74.97],[126.76,74.84],[123.3,72.13]]
B [[69.48,513.51],[73.61,511.24],[70.43,507.9]]
C [[91.96,43.2],[97.4,45.85],[90.79,43.06]]

正式值按轮次顺序，每行 10 个，同下标配对
A.ready    126.18 125.62 127.61 128.43 137.07 148.62 138.35 152.23 125.40 128.90
           127.93 127.86 124.76 128.28 125.75 130.00 127.62 123.72 126.34 140.57
A.identity  74.90  73.55  74.17  75.00  78.43  87.37  83.80  79.73  72.87  75.45
            75.35  74.05  73.37  73.30  72.95  76.66  74.82  73.23  74.23  76.77
B.ready     71.82  72.34  70.55  69.55  71.74  86.04  81.05  86.86  70.18  73.50
            68.88  70.44  72.96  72.82  71.10  73.04  71.90  73.10  73.02  78.54
B.identity 580.43 535.17 517.10 514.15 528.98 576.63 639.97 552.37 518.91 529.63
           502.89 506.16 540.44 513.54 518.63 519.44 516.84 580.96 522.47 628.54
C.ready     92.24  88.93  88.26  88.93  92.44  88.56 101.81  89.04  88.30  88.18
            89.06  91.46  91.24  90.96  90.53  90.27  93.45  87.82  88.51  91.10
C.identity  42.88  42.95  42.47  43.35  43.93  41.87  46.35  42.56  42.88  41.87
            43.55  42.95  42.86  42.68  43.73  44.53  43.89  42.36  42.45  44.01
```

## 六种清理时序

R → M → detached L，M/L 忽略 stdio；S 是独立 detached Node，C 由外层在启动原型前创建。
首登后约 950 ms 取前态；1200 ms 取消、硬截止或让持有者 `exit(91)`。`linger` 在 R
启动后 800 ms 发 `final`，含 300 ms 完成宽限。两种孤儿均无工具事件或 `final`，
R 在 2 s 派生 M，M 在 5 s / 500 ms 后退出；R 在 7.5 s / 3 s 核实 M 死 L 活后退出 7，
绝不等采样命中。后代分母仅计届时应活的 M/L 或 L，不含 R、门闩或 S。

`cleanup_ms` 从取消、硬截止、R 的退出标记或 `final` 标记到清理回执，后态在持有者
退出前核验。`crash` 不执行清理，从指令到持有者退出并看见 R/M/L 消失；退出后最多
再等 750 ms，仍存活记空，没有清理回执。存活和确认分开记，未采到完整链的 B 样本
保留实点计数但不报回收率。夹具只在计量后发 `release`，核实登记过的进程退出再删目录。

```text
路径/场景   ready  identity 前→后    回收   比率 确认 cleanup_ms 兜底 查询
A/cancel   123.71    71.62 RMLS→S    2/2   100%  是       6.35   —    0
B/cancel   102.33   772.17 RMLS→S    2/2   100%  是     767.83   —    2
C/cancel   141.75    66.68 RMLS→S    2/2   100%  是       8.56   —    0
A/timeout  148.59    89.64 RMLS→S    2/2   100%  是       9.49   —    0
B/timeout  103.62   985.37 RMLS→S    2/2   100%  是     880.16   —    2
C/timeout  141.54    70.73 RMLS→S    2/2   100%  是      18.41   —    0
A/orphan   155.60    85.11 RS→S      1/1   100%  是      25.77   —    0
B/orphan   108.82   905.20 RS→S      1/1   100%  是     834.55   —    3
C/orphan   122.72    55.35 RS→S      1/1   100%  是      12.82   —    0
A/short    173.79   111.60 RS→S      1/1   100%  是      17.23   —    0
B/short    112.77   791.72 RS→LS     0/1   null  是     697.75   L    2
C/short    130.32    61.51 RS→S      1/1   100%  是      11.14   —    0
A/linger   183.20   104.56 RMLS→S    2/2   100%  是     322.25   —    0
B/linger   108.02   927.63 RMLS→S    2/2   100%  是    1244.22   —    2
C/linger   152.97    78.63 RMLS→S    2/2   100%  是     320.22   —    0
A/crash    178.56   107.30 RMLS→S    2/2   100%   —      11.05   —    0
B/crash     95.34   791.49 RMLS→LS   1/2    50%   —          —   L    1
C/crash    144.65    69.33 RMLS→S    2/2   100%   —       7.32   —    0

相对 R 启动     M 启动   L 启动   M 退出   R 退出
A/orphan       2077.12  2130.06  7107.56  7515.77
B/orphan       2124.22  2202.82  7169.21  7515.68
C/orphan       2112.30  2189.39  7162.53  7510.83
A/short        2117.88  2193.51  2663.87  3011.48
B/short        2117.91  2199.96  2657.63  3015.95
C/short        2117.05  2203.47  2676.81  3020.79
```

每次 R 启动一次。三路六种 outcome 依次是 `canceled`、`hard_timeout`、`target_error`、
`target_error`、`completed`、`owner_exit_91`。C 前五次退出码为 1/1/7/7/1，成员查询
各 1 次；最后一例持有者直接 `exit(91)`，没有用户态清理。三路 S 均存活 6/6，
误杀/误等 0/0。夹具点名后代实际退出数 A/B/C 为 10/8/10，分母各 10。B/short
`no_complete_chain_before_parents_exited`，697.75 只到已知范围回执而非全清。
回收场景各仅一次，且按路径分组、主机负载可变。C 本轮取消和超时反而比 A 慢，
不据此声称清理加速。完整轮后独立复查相关 node/cmd/原型进程及临时目录均为 0。

B 的树快照（相对 `runStreaming`）与动作列全如下。A/C 无树快照或数字 PID 信号。

```text
cancel   772.13:RMLS                L、M SIGTERM，另拦截 2 次
timeout  985.33:RMLS                L、M SIGTERM，另拦截 2 次
orphan   905.16:RS  5829.83:RMLS    L SIGTERM
short    791.68:RS                  无
linger   927.59:RMLS                L、M SIGTERM，另拦截 2 次
crash    791.45:RMLS                无
```

## 拒登、身份与故障

```text
路径/场景  R 启动   ready  identity outcome   确认 查询 原因
A/reject       0       —    120.22 canceled    是   0  —
B/reject       1   95.59         — completed   是   2  —
C/reject       0       —     70.24 canceled    是   0  —
C/stale        0       —     65.27 canceled    是   0  —
A/fault        1  188.55    113.57 completed   否   1  job_exit_unconfirmed
B/fault        1  102.96         — completed   否   1  fixture_probe_failure
C/fault        1  137.48     69.97 completed   否   0  job_exit_unconfirmed
```

C 两次拒绝均退出 1。A/C 各注入一次 Job 查询失败；A 补查树，C 给 Win32 零长度
缓冲得到错误 24，目标退出 0。两者都保留 `confirmed=false`。B 只注入清理探测失败。
`completed` 是目标结果，不是清理成功，也不允许续问。A/B 假复用均为 `reused`、
确认是、信号/等待 0/0。六条 `findings` 全在 B：三例各拦截 2 次其他 PID 请求、
两例各剩 L、拒登启动一次。

`wrong_signals` / `waits` 不含独立夹具复核。A/B 用 P0 原有计数器拦截对 S 的非零
信号和存活复查；其他数字 PID 只有 M/L 可通过各自邮箱自发同名信号（10 ms 轮询）。
拦截请求不能计作已误杀。A/B 的 `cancel` 另以同一 S、新旧出生时间差一天的假表验证
公共 JS 复用判定；C 不从 PID 重开进程，唯一等待对象是创建时返回的目标句柄，核对
其 PID 不等于 S。C 的零数字信号来自没有该操作的接口，不是系统级跟踪；另用同一
挂起 PID、相差 1 个 FILETIME tick 的放行回执验证过期登记不能启动目标。

PowerShell/WMIC 数是监管者发起的查询进程，不是 Job API 调用数。A/B 由 P0 拦截
`spawn`；C 只有一次 `CreateProcessW`，逐次以 `QueryFullProcessImageNameW` 核对实际
映像为 `node.exe` 或 `cmd.exe`。不计夹具本身及外层观察者。Node 实验警告在本机真实
存在，P0 的隔离子进程设 `NODE_NO_WARNINGS=1`；整场基准的外层仍使用实验 FFI，
不能把终端警告行数当成生产 worker 警告频率。C 自身不加载 Node 或 `node:ffi`。

## Windows IO 与并发

`.cmd` / `.bat` 都经过含空格的目录和 `custom tool` 脚本，原文 stdin 为
`one & %OS% | 空格\r\ntwo\r\n`。核验包装环境值、`two words` 单参数、CRLF final、
返回 37、`once\r\n` 尾标只写一次和 `windowsHide`；外层约每 30 ms 取 user32 顶层窗口。
C 另对 exe 和两种包装传递 `two "words" & 空格\`（末尾单反斜杠），精确比对参数和
stderr 的 `once\r\n`。原始 stdout 用字节帧解码，不能伪造监管协议行。

```text
路径/场景      ready  identity 退出 窗口采样/可见 查询
A/cmd         222.86    118.45   37        11/0    0
A/bat         220.30    108.36   37        12/0    0
B/cmd         111.13         —   37        12/0    2
B/bat         151.17         —   37        12/0    2
C/cmd         167.06     44.18   37        12/0    0
C/bat         153.85     38.95   37        12/0    0
C/quote-exe   115.14     50.48    0           —    0
C/quote-cmd   143.94     33.13   37        12/0    0
C/quote-bat   143.38     38.25   37        12/0    0
```

并发组每路同时启动三个监管者，分别静默、每 250 ms 输出 `thinking` 或 `text`，
持续 30 s。`scans` 是 JS 运行期 `observeOwner` 快照；不是启动及清理查询数。

```text
路径/场景      ready  identity 查询/峰值 scans
A/silent      193.58    114.21      0/0     0
A/thinking    202.55    113.00      0/0     0
A/text        208.84    120.62      0/0     0
B/silent      118.99    966.12      8/1     6
B/thinking    118.97    967.48      8/1     6
B/text        115.31    961.04      8/1     6
C/silent      161.62     84.57      0/0     0
C/thinking    158.02     85.11      0/0     0
C/text        152.53     75.95      0/0     0

B 每次仅见 R，按上表三场顺序的全部快照时刻
966.08  5943.82  11079.74  15937.66  21263.02  26242.86
967.44  6011.93  11060.74  16002.47  21358.42  26204.98
961.00  6001.87  11055.95  15970.89  21292.39  26275.26
```

IO 与并发组均一次启动、`completed`、清理确认。八个包装样本共 95 帧，0 可见；
未给直接 exe 附加组计帧。C 并发三例退出 0，收到 0/116/116 个对应进度事件。
C 上述各例（含故障、拒登）成员查询均 1 次，唯崩溃无回执。每路 13 个共同场景的
查询进程共 A 1（仅故障）、B 43（其中并发 24）、C 0；单个监管者峰值 0 或 1。

## 适用边界与回退

- 仅 Windows x64。本轮覆盖 W 对应的 P0 固定子集，不代表阶段 07 或 P5 全量验收。
  没有强制 OS 真实复用 PID、受限嵌套 Job、完整慢查询/迟到结果、Flow、侧栏、
  真实 DSH、其他架构或长时负载数据。窗口采样不能排除帧间闪现和外部控制台宿主。
- 原型接受可信绝对路径、UTF-8 参数、最多 1 MiB 一次性 stdin。批处理走系统目录的
  `cmd.exe /d /s /v:off /c`，遇 `%` 或换行参数拒绝，不能据本轮推断任意 shell 文本
  等价。成员缓冲容纳 256 个 PID；不足、API 失败或超预算均不报确认。
- 本次没有切换 worker 或加入发包清单。回退只需撤下本任务的独立包、评测脚本和报告。
