# 07-8 · Windows 启动包装与脚本保真

[阶段 07 总览](07-windows-dsh-overhead.md) · P1 必测脚本保真，P2 按证据优化 · 前置 [07-1](07-1-baseline.md) · P05

**先防止误拆用户脚本，再判断能否少启动一层。** [resolveTargetBinary](../../src/targets.mjs#L106) 负责选入口，[buildSpawnCommand](../../src/targets.mjs#L233) 负责如何执行。它们也被其他驱动、模型探测和安装流程使用。不要为了 DSH 改变所有调用方的入口顺序。

## 审查复现

修改前，[unwrapNodeCmdShim](../../src/targets.mjs#L178) 读取前 4,096 字节，检查 Node 相关文本、脚本路径和 `%*`，并确认脚本存在。匹配到转发语句仍可能遗漏前后的自定义逻辑。

1. 在临时目录用 [writeNpmCmdShim](../../tests/helpers/windows.mjs#L48) 创建指向 `probe.mjs` 的标准 `dsh.cmd`。脚本输出测试标记 `BRAID_07_MARKER`，父环境不带该变量。
2. 在同一包装开头加入 `@set "BRAID_07_MARKER=1"`。用 `buildSpawnCommand` 分别解析标准版和修改版，核对所选解释器，并用其返回值启动临时脚本。
3. **本次审查结果。** 两版均选择 `process.execPath` 直启脚本。修改版进程退出码为 0，读到的标记为 `unset`。这说明现有识别会跳过该自定义设置。夹具没有运行真实 DSH，也不能证明实际安装存在多余的 `cmd.exe`。

## P1 必须保留的行为

| 入口                                   | 决策与断言                                                                                                        |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 用户配置、PATH、固定路径、后备路径     | 保留原查找优先级。显式入口不得被另一个安装或同名二进制替换                                                        |
| `.exe`、`.mjs` / `.cjs` / `.js`        | 沿用既有直启方式，核对命令、参数顺序及解释器                                                                      |
| 可完整识别的标准 Node shim             | 核对同目录 `node.exe`、PATH 上的 Node 与 `process.execPath`。只有解释器、环境和参数等价才保留直启                 |
| 自定义或无法完整判断的 `.cmd` / `.bat` | 保留原脚本，经 `ComSpec` 或 `cmd.exe /d /s /c` 和既有参数转义执行。确认标记为 `1`、附加操作只发生一次、退出码透传 |

扩展[现有 Windows 包装用例](../../tests/windows/cmd-shims.test.mjs#L110)。用受控入口比较原脚本执行与 Braid 调用，捕获实际解释器、工作目录、argv、stdin、必要环境差异、退出码和进程层级。覆盖空格路径、空参数、引号、尾部反斜杠、`&`、`|`、`%OS%`、多行输入和非零退出。增加头部设置、尾部动作、读取截断、脚本缺失和不同解释器夹具。提示正文走 stdin，不能只比较生成的命令字符串。

## P2 何时实施

仅当同版 DSH 实机确认存在未识别的标准 shim、确有额外启动层且完整夹具证明等价时，才扩展识别。只匹配已验证模板，不为未知脚本放宽正则。若实际入口已经直启，或额外一层承担必要逻辑，记录理由并保留原路径。P2 可以不实施，P05 的保真回归仍需通过。

用五个假目标复测发现、`doctor --check --offline`、`ask` 和 `send` + `wait`，保留 Windows 下的 `windowsHide` 和 `windowsVerbatimArguments` 语义。给 [07-7](07-7-dsh-shell.md) 提供固定入口的启动链，避免把每次启动节省的进程数乘以工具调用次数。

## P05 实现与复测

Windows 10.0.26300、Node v26.15.0，基于 `eba48f5` 的未提交工作区。修改前 `src/targets.mjs` 的 Git 文件对象为 `e6bfb0d`。复现了头部标记丢失、尾部动作被跳过和本地 Node 被替换。另用批处理转发一组含单个双引号、`&` 和 `|` 的参数，旧转义使后续字符被解释为命令，退出码为 255。

- 入口顺序仍为显式配置、PATH、固定路径、后备路径。只在完整文件不超过 4,096 字节、匹配已验证模板且目标是普通文件时考虑直启。模板里的 `PATHEXT` 设置随 `endLocal` 撤销，在其后改写环境的脚本仍由原包装执行。
- [解释器检查](../../src/targets.mjs#L146)先核对同目录的 `node.exe`，再按实际子进程的工作目录、`Path` 和 `PATHEXT` 判断。只有解析到当前 Node 才直启。前台、后台和 `doctor --ping` 分别传入实际启动上下文。其他批处理沿用 `ComSpec` 或 `cmd.exe /d /s /c`，使用成对双引号，并处理引号、百分号前的反斜杠。
- [受控对照](../../tests/windows/cmd-shims.test.mjs#L68)分别用原批处理和 Braid 启动同一探针。按父进程核对直启和经 `cmd.exe` 两条链。两边的解释器、工作目录、参数、stdin、PATH、PATHEXT 和退出码 37 一致。自定义头部标记为 `1`，尾部写入每次恰好一行。另覆盖超长文件、脚本缺失、同目录及 PATH 中的其他 Node、工作目录覆盖和禁用当前目录查找。

### 固定 DSH 入口与 P2 决策

在临时 `DSH_HOME`、`BRAID_HOME`、`BRAID_CONFIG_DIR` 下，改动前后各用一次 `resolveTargetBinary('dsh')` 和 `buildSpawnCommand` 执行 `--version`。两次均返回 `0.4.0-rc.1`，退出码 0。外部观察器只采样本次进程树，每次采样后休眠 12 ms。从调用方 Node 到目标均观察到 `node.exe → cmd.exe → DeepSeek Harness.exe`，启动层各 1 个 `cmd.exe`。

外层 `.local/bin/dsh.cmd` 根据 `DSH_INSTALL_DIR` 或安装目录定位入口，按条件处理 `NODE_OPTIONS`，再用 `call` 执行内层脚本。内层设置 `ELECTRON_RUN_AS_NODE=1` 并传递 `--expose-internals`。两份脚本共用一个 `cmd.exe`，本机没有可直接移除的标准 Node 包装，因此保留原链。该对照只测启动，不含工具调用或在线推理。[07-7 的固定工具请求](07-7-dsh-shell.md#真实-dsh-与固定工具请求)单独统计工具层。

### 回归结果

- `npm test -- windows runtime/state-lock.test.mjs runtime/core.test.mjs runtime/win-shell.test.mjs` 通过 78 项，跳过 1 项 POSIX 测试。随后补充的当前目录开关和包装调用计数断言在两次全量运行中都通过。另用临时探针实际启动 `.exe`、`.js`、`.cjs`、`.mjs`，四种入口均直接启动，参数、stdin、工作目录和退出码 37 符合预期。
- 五个假目标均通过发现、`doctor --check --offline`、`ask --stdin` 和 `send --raw --stdin` 后的 `wait`。AGY 前台返回输入长度，其余四个前台和五个后台均核对多行正文。假 DSH 的自定义包装共执行两次。
- `npm test` 与 `npm test -- --test-concurrency=3` 均为 1,076 项通过、1 项失败、3 项 POSIX 专用测试跳过。唯一失败是 [Flow 状态查询中位耗时](../../tests/flow/staged-parallel-dag.test.mjs#L1071)，分别为 16.0 ms、20.2 ms，要求低于 15 ms。单独运行 `node --test --test-name-pattern="braid_flow stays within schema budget" tests/flow/staged-parallel-dag.test.mjs` 两次均通过，其中一次 V8 覆盖率记录 `flowOutcome` 7 次、`buildSpawnCommand` 0 次。全量运行超出阈值的原因未确定，未改动 Flow 或阈值。
- `npm run lint`、改动文件的 Prettier 检查和 `git diff --check` 通过。全仓 `npm run format:check` 报告 `.ccpanes/.cache/skills-linked-codex.json` 和 `.claude/settings.local.json`，两份本地配置均保留原样。未在其他操作系统或远程 CI 上复测。
