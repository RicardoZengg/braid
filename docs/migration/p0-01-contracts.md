# P0-01 · JS 入口与回放契约

行为基线 `f3d6f1e`（JS 1.8.3 快照），分支起点 `8df8519` 仅增加迁移计划和路线图差异。
本目录不参与运行时。候选提交用 `git log -1 -- scripts/migration/p0-contracts.mjs` 定位；
回退只需撤回本任务的三个文件，不回滚任何用户状态。

```sh
node scripts/migration/p0-contracts.mjs --verify
node scripts/migration/p0-contracts.mjs --verify --json
node tests/run.mjs runtime/migration-p0-contracts.test.mjs
git diff --check
```

不带 `--verify` 只录一次。`--json` 返回分组清单和脱敏的首份 JS 录制；保留原始文本中的换行、
错误通道、MCP `isError`、控制面 HTTP 状态、输入、目录变动和实际启动模式。后续对照应保存
本提交的 JSON 输出，用相同平台与 Node 版本按 `records[场景][入口]` 比对，不用候选实现重录预期。
两次相同只能证明可重复；测试还独立断言基线字段、退出码、拒绝原因、派发数和引用关系。

## 录制边界与预期

- 每轮单独启动 Node，白名单继承系统路径；临时工作区、用户目录、配置和五个目标完全隔离。
  用仓库 `bin/braid.mjs` 驱动 JS；五个 `*_BIN` 来自 `tests/helpers/paths.mjs` 的 `FAKE_FILES`。
  禁止更新探测。所有样本均为合成数据，不读取调用者的会话、提示词或配置。
- `cli` 是完整 CLI，`fast` 是 `runInProcess` 的退出码、流和成功命中时独立的 `callTool` 包装。
  `fallback` 给同一 `BRAID_CONFIG_DIR` 加尾分隔符，触发环境分歧，走真正的 `callTool` → CLI。
  退出码取自子进程，不从 `isError` 推测。`list`、`detail` 调用 `executeControlAction`，
  后者带上前者提供的轨迹和执行标识。不启动宿主 UI、HTTP 服务或真实目标。
- `empty`：没有轨迹目录，status 0，列表为空。`missing`：查 absent，CLI/MCP 1，详情 404。
  两者均不创建轨迹。`invalid` 写入截断的 `{"jobs":`，`corrupt` 写入 `[]`；CLI 1，快路径返回
  `null` 请求回退，慢路径报错，列表抛错。`null` 不是成功空值。上述查询和以下快照读取不写盘。
- `legacy`：仅含 `id=old,target=codex,status=done,cwd`，无 sessions、执行轮次或产物。
  CLI 保留 cwd；MCP 两路只投影 id、target、status、execution_seq=1。列表和详情指向同一任务。
- `approval`：已暂停的 Staged Flow 检查点 `flow-review`，唯一关卡 ship，`waiting_approval`。
  status 5 不算 MCP 错误；列表计数 1、详情给出审批证据。提交过期修订应返回 409，零派发。
  本例不执行用户 ESM，也不批准真实任务。清单中的其他正反例是迁移验收向量，不代表都已实跑。
- `maintenance`：固定模型探测和时点，刷新写 models-cache.json，命中不写；DSH 探测明确判删
  deleted-session，只删除 gone；在状态提交时加入 keep，淘汰 2001 年已终结的 expired。
- `cancel`：发送只读 raw 提示 first，等假 Codex 就绪后取消，取消命令 0，随后完整 status 4。
  `restart` 从原 spec 重跑，`followup` 经 MCP 以 next 续问；均先 running，wait 0 后 done。
  三步实际启动依次为 exec、exec、resume，最后两步复用假会话 codex-thread-999。
  观测脚本只记录假目标执行和 Braid 子进程退出，排除探测；等待 worker 收尾后再取目录差异。
  `+` 新增、`~` 内容或修改时间变化、`-` 删除，末尾 `/` 表示目录；比较整个临时树，排除观测日志。
  每步含有意触发的完整生命周期，不将中间锁文件当作最终副作用。

只替换临时根（含 Windows 规范路径及 JSON 转义）、该工作区轨迹名、生成的 Codex 任务 ID、
进程身份 pid/target_pid/parent、工作台 etag、execution_id、revision、approval_revision，
以及 updated_at、checked_at、started_at、worker_started_at、execution_started_at、
cancel_requested_at、finished_at、born。相同动态值在整轮复用同一个编号，包括嵌入命令及路径的
`<JOB_1>`、`<TRAJ_1>`、`<TMP_ROOT>`。不抹掉任意数字、业务哈希、错误、阶段名、状态或用量。

## 清单约定

按 `###` 分组，首列为实际键；共用行同时计入两个集合。扫描器读取表、导出、分支及调用点，
与下方六列契约做双向集合检查。扫描器针对本快照的 ESM 写法，不是通用解析器；新增动态注册、
跨文件触发器或更改表语法时也要更新扫描规则。28 个 CLI 键、39 个控制动作、14/17 个 MCP 工具
和 4 个 SDK 原语不能相加当作业务操作数。`+` 写入，`读` 不应改业务状态，正反例以 `/` 分隔。
Rust 列是拟议操作，不是已有绑定。`适配` 表示没有独立业务操作；最后一列是删除旧判定前的检查，
业务项还须有 Rust 调用证据、差分记录，且移除绑定后 JS 不得自行重试、派发、审批、清理或投递。

### cli

`src/cli.mjs` → `src/commands/*`、dispatch-service、job-store 和对应管理模块。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `send` | dispatch-service 校验+登记 | dispatch.send | stdin/参数 | 合法/禁用目标 | 只启动一次 |
| `ask` | dispatch 前台只读执行 | runtime.ask | 终端流 | 正常/超时 | 无遗留子进程 |
| `steer` | steer-runtime 认领+回执 | recovery.steer | 确认输入 | 匹配/换轮 | 幂等回执 |
| `continue` | 校验会话+新记录 | dispatch.resume | 提示输入 | 有会话/缺失 | 父链与 resume |
| `wait` | lifecycle、batch-wait 等待 | runtime.wait | 信号/输出 | 完成/超时 | 退出码及早退 |
| `observe` | diagnostics 读证据 | query.observe | JSON | 终态/缺记录 | 不超 8 KiB |
| `result` | 检查本轮产物 | query.result | Markdown | 已存/仍运行 | 不读旧轮 |
| `cancel` | cancel-tree 核身份+标记 | runtime.cancel | 命令消息 | 活动/换 PID | 无误杀，终态 4 |
| `callback` | lifecycle 检查通道 | delivery.retry | 用法提示 | retry/非法动作 | 不再选重试目标 |
| `restart` | 读 spec+新任务 | dispatch.restart | 参数/JSON | 已停/仍在跑 | 新 ID 只派一次 |
| `handoff` | handoff 取上下文+登记 | dispatch.handoff | 目标编码 | 可交接/缺目标 | 保留来源 |
| `fork` | fork 分支+任务登记 | dispatch.fork | 分支参数 | 合法/脏冲突 | 不留孤立目录 |
| `status` | job-status 读完整记录 | query.status | 表格/JSON | 旧记录/坏文件 | 不建空目录 |
| `flow` | 解析定义+登记父任务 | flow.start | ESM/用户函数 | 路径/缺定义 | 两类 Flow 同核心 |
| `worktree` | worktree 分派管理动作 | workspace.plan | 参数 | 默认列举/未知 | 不越仓操作 |
| `route` | routing 评估候选 | policy.route | 输入/建议文本 | 命中/拒绝 | 默认不派发 |
| `models` | model-catalog 探测+缓存 | policy.models | 外部格式解析 | 命中/失联 | 探测与写分开 |
| `config` | config 合并来源 | policy.effective | 文件参数 | 多层/无效值 | 保留来源顺序 |
| `doctor` | hygiene 检查、ping、修复 | admin.diagnose | 探测协议 | dry-run/拒修 | 修复计划对账 |
| `usage` | usage-ledger 汇总 | query.usage | 表格 | 当前/空区间 | 同窗口同总量 |
| `prune` | hygiene 过滤+清理 | store.prune | 确认/报告 | 过期/活动 | 保护运行线程 |
| `install` | installer 计划+写注册 | admin.install | 清单/宿主 CLI | 支持/未知宿主 | 干跑无写入 |
| `uninstall` | installer 识别+移除 | admin.uninstall | 宿主 CLI | 已装/无归属 | 不删用户文件 |
| `ui` | admin 启动 sidecar | 适配 | 端口/浏览器 | 0/超范围 | 仅转发业务 |
| `update` | 更新检查+应用 | admin.update | 包管理器 | 新版/离线 | check 不安装 |
| `_update_check` | 读开关+更新缓存 | admin.check | 网络协议 | 允许/禁用 | 禁用无请求 |
| `_worker` | job-worker 认领+收尾 | runtime.run | 驱动编解码 | 本轮/复用 PID | 单次终态提交 |
| `_flow_worker` | Flow 检查点+后代 | flow.run | ESM 调用 | 正常/取消 | 后代回收 |

### extra

`cli-args.mjs` 和命令体中的额外入口。无子命令等价于 help；裸 Flow 路径走 `flow`。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `help` | main 打印帮助 | 适配 | 文案 | 无参/未知命令 | 不加载执行器 |
| `--help` | 参数短路 | 适配 | 文案 | 已知/未知旗标 | 不执行命令 |
| `-h` | 帮助别名 | 适配 | 短旗标 | -h/非法旗标 | 与长项同义 |
| `--version` | 读包版本 | 适配 | 输出 | 版本/缺包信息 | 无更新探测 |
| `-v` | 版本别名 | 适配 | 短旗标 | -v/非法旗标 | 与长项同义 |
| `callback retry` | 查失败回执+重投 | delivery.retry | webhook/command | 失败/已送达 | 对齐尝试号 |
| `config set` | 按赋值写全局设置 | policy.patch | 键值语法 | 有效/空赋值 | 逐项回执 |
| `config --init` | 选层+写模板 | policy.init | 模板格式 | 新文件/已存在 | 不静默覆盖 |
| `route cooldown` | 读冷却/额度 | policy.cooldown | 表格 | 生效/过期 | 同时点一致 |
| `route reset` | 清冷却或额度 | policy.reset | 选择参数 | 指定/未命中 | 只清选中项 |
| `route --execute` | auto_safe 才登记 | dispatch.auto | 显式旗标 | 允许/限额 | 拒绝零派发 |
| `flow run` | flow 校验+登记 | flow.start | 解析路径 | 有定义/缺参 | 同裸路径 |
| `flow start` | run 别名 | flow.start | 参数 | 路径/冲突旗标 | 不重复注册 |
| `flow init` | templates 写模板 | flow.init | 文本模板 | 新建/已存在 | 覆盖需授权 |
| `flow list` | 搜索定义 | flow.list | ESM 路径 | 有定义/空目录 | 不运行任务 |
| `flow validate` | 读定义校验 | flow.validate | 加载用户模块 | 合法/循环依赖 | 拒绝原因相同 |
| `flow trace` | 读 trace | query.trace | 渲染 | 已存/缺失 | 步序一致 |
| `flow status` | 读 staged 投影 | query.flow | JSON | 暂停/非 Flow | 不推进阶段 |
| `flow spawn` | roster 授权+派发 | flow.spawn | 名称/提示 | 在册/越界 | 检查 owner |
| `flow repair` | 读工件重验 | flow.repair | 路径参数 | 一致/基线失配 | 对齐校验结果 |
| `flow approve` | 确认证据+恢复 | flow.approve | 关卡名 | 待审/错阶段 | 不重跑前序 |
| `flow resume` | 申领恢复+启动 | flow.resume | 输出 | 可恢复/被占用 | 单一认领 |
| `flow cancel` | 取消树+检查点 | flow.cancel | 信号/输出 | 活动/缺 ID | 父子同收尾 |
| `flow rerun` | 重置阶段+递增轮次 | flow.rerun | from 参数 | 正确/未知阶段 | 旧证据失效 |
| `worktree list` | 读受管目录 | workspace.list | 表格 | 存在/空 | 不建目录 |
| `worktree cleanup` | 校验归属+移除 | workspace.cleanup | 确认 | 空闲/活动 | 锁内复核 |
| `worktree remove` | cleanup 别名 | workspace.cleanup | 别名 | 空闲/越界 | 不绕预检 |
| `worktree rm` | cleanup 别名 | workspace.cleanup | 别名 | 受管/非受管 | 不绕预检 |
| `worktree preflight` | 校验目标引用 | workspace.preflight | 选择目标 | 可合/冲突 | 不执行合并 |
| `worktree summary` | 取交付摘要 | query.worktree | 文案 | 有目录/缺参 | 只读证据 |

### control

`src/control-actions.mjs` 的 `CONTROL_ACTION_HANDLERS`。恢复写入还检查仓库族、轨迹、执行轮次、
recoveryRevision 和权限；宿主参数不是授权结论。下表的回执、审核与工作区检查也适用于转发入口。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `list` | sidebar-state 分组 | query.board | ETag | 首读/未变 | 版本失效一致 |
| `trajectory:jobs` | 固定目录读列表 | query.board | 轨迹参数 | 已知/失效 | 不跨轨迹 |
| `detail` | sidebar-detail 读证据 | query.detail | 增量字段 | 同轮/换轮 | 时间线偏移一致 |
| `diff` | job-diff 查基线 | query.diff | mode | 有基线/失效 | 路径受限 |
| `export-markdown` | 导出器脱敏 | query.export | Markdown | 有任务/缺失 | 无敏感正文泄露 |
| `handoff-summary` | 读交接摘要 | query.handoff | 文案 | 完成/缺 ID | 不派发 |
| `session:note` | 检查归属+写备注 | store.note | 文本输入 | 同会话/越权 | 锁内更新 |
| `steer:preview` | 计算目标和资格 | recovery.preview | 展示 | 可用/越仓 | 无认领 |
| `steer:receipt` | 读操作回执 | recovery.receipt | 操作号 | 已有/错轮 | 不补发 |
| `steer` | 校验预览+执行 | recovery.steer | 明确确认 | 同预览/失效 | 幂等一次 |
| `cancel` | 核快照+取消树 | runtime.cancel | 确认 | 匹配/复用 | 不杀错进程 |
| `delete` | job-manage 删记录和产物 | store.delete | 选择集 | 已停/仍活跃 | 残余可恢复 |
| `archive` | job-manage 改归档 | store.archive | 用户选择 | 已知/缺失 | 线程范围一致 |
| `send` | 构造派发+登记 | dispatch.send | 宿主身份 | 合法/无目录 | 仅派一次 |
| `continue` | exec-actions 续会话 | dispatch.resume | 提示 | 有会话/提权 | 无后门派发 |
| `restart` | exec-actions 重开 | dispatch.restart | 确认 | 同轮/旧快照 | 新旧引用正确 |
| `handoff` | 检查目标+交接 | dispatch.handoff | 目标参数 | 允许/提权 | 保留来源 |
| `fork` | 校验基线+新分支 | dispatch.fork | 选择基线 | 有基线/过期 | 清理失败留证 |
| `callback:retry` | 对尝试号+回执 | delivery.retry | 通道输入 | 失败/结果未知 | 不盲重发 |
| `worktree:list` | 仓库族清册 | workspace.list | 视图范围 | 当前/失联 | 同族可见 |
| `worktree:cleanup` | 预检+移除 | workspace.cleanup | 确认 | 空闲/越族 | 拒绝无写入 |
| `worktree:preflight` | 族内预检 | workspace.preflight | 引用参数 | 同族/越界 | 不改工作区 |
| `flow:approve` | 审批版本+恢复 | flow.approve | 关卡选择 | 当前/陈旧 | 过期 409 |
| `flow:cancel` | 限族取消+收尾 | flow.cancel | 确认 | 可停/异族 | 后代不遗留 |
| `flow:rerun` | 校验证据+重排 | flow.rerun | 阶段输入 | 本轮/旧轮 | 轮次递增 |
| `models` | 目录发现+缓存 | policy.models | 解析探测 | 命中/未知目标 | 纯读不写 |
| `config` | 设全局键值 | policy.patch | 值转换 | 有效/非法键 | 仅写指定层 |
| `settings:get` | 汇总有效设置 | policy.effective | 目标探测 | 有配置/缺省 | 来源可追溯 |
| `settings:patch` | 校验补丁+写层 | policy.patch | 表单字段 | 有效/非法层 | 无越层写 |
| `routing:status` | 读路由状态 | policy.status | 展示 | 有限额/空 | 同时间窗口 |
| `routing:preview` | 评估不执行 | policy.route | 场景字段 | 命中/拒绝 | 零派发 |
| `routing:reset` | 清额度冷却 | policy.reset | 选择范围 | 指定/未命中 | 计数一致 |
| `update:check` | 探测+缓存 | admin.check | 网络事实 | 新版/超时 | 不擅自安装 |
| `update:apply` | 升级执行+回执 | admin.update | 包管理器 | 完成/失败 | 报告真实结果 |
| `trajectories:list` | 读跨区目录 | query.trajectories | 标题 | 在盘/离线 | 保留离线项 |
| `trajectory:delete` | 核归属+移除 | workspace.delete | 确认 | 可删/占用 | 不跨目录 |
| `doctor` | 环境诊断 | admin.diagnose | 宿主事实 | 可用/缺失 | 不自行修复 |
| `usage` | ledger 汇总 | query.usage | 天数 | 有数据/空 | 范围不扩大 |
| `open-config` | 定位文件+打开 | admin.openConfig | 系统打开 | 存在/失败 | 干跑不打开 |

### mcp + apps

`src/mcp/tools.mjs` 的 `TOOLS` 和 `TOOL_HANDLERS` 共用这 14 项。Apps 精简参数说明，
保留类型、枚举和必填约束，经 `callAppTool` 把宿主提供的调用者身份交给同一个 `callTool`。
先校验 cwd，再按工具和动作选路径。`isError` 由各工具解释，不能统一按非零退出码推断。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `braid_send` | CLI 校验目标+登记任务 | dispatch.send | stdin、调用者、JSON | 有效/禁用目标 | 权限不扩大，只启动一次 |
| `braid_ask` | CLI 前台只读执行 | runtime.ask | stdin、文本 | 成功/超时 | 保留错误通道 |
| `braid_wait` | 解析 ID 集合并等待 | runtime.wait | 超时、状态头 | 多任务/空集合 | 仅 1、3 标错，保留早退 |
| `braid_observe` | 读运行快照或终态 | query.observe | 有界 JSON | 已知/缺任务 | 仅 1 标错，不超过 8 KiB |
| `braid_status` | 读列表或任务投影 | query.status | compact、verbose | 待审/未知 id | 仅 1 标错，5 非错误 |
| `braid_result` | 校验本轮结果或导出 | query.result / query.export | 脱敏和 Markdown 选项 | 已存/运行中 | 0、5 非错误，不读旧轮 |
| `braid_continue` | 按 id 或 last 选会话+续问 | dispatch.resume | stdin、调用者 | 可续/会话失效 | 只 resume 一次 |
| `braid_restart` | 要求 id，按 spec 重开 | dispatch.restart | 超时、JSON | 已取消/空 id | 保留 restarted_from |
| `braid_cancel` | CLI 核身份+取消 | runtime.cancel | id、文本 | 活动/不存在 | 区分取消命令 0 与终态 4 |
| `braid_handoff` | 校验来源和目标+交接 | dispatch.handoff | 可选 stdin、权限旗标 | 有来源/无目标 | 不丢父链 |
| `braid_models` | 读目录，探测时可写缓存 | policy.models | 目标和刷新选项 | 命中/未知目标 | 命中不写，核对默认值 |
| `braid_route` | 评估候选和限制 | policy.route | 文件列表、stdin | 命中/无候选 | 不提供 execute |
| `braid_worktree` | 按 action 选查询或清理 | workspace.list / preflight / cleanup | 名称、引用、force | 列举/未知动作 | 清理不走快路径 |
| `braid_flow` | 按 action、id 选择检查点操作 | query.flow / flow.* | 阶段名、JSON | 已知/缺 id | 仅 status 可走快路径 |

### apps

`src/mcp/codex-app.mjs` 在上述工具外注册三个仅供应用使用的入口。前两项只返回视图标识，
不加载任务；`braid_board` 才按 `surface` 和 `action` 调用下方 `codex` 表中的动作。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `braid_global` | 返回 global 视图 | 适配 | 资源 URI、structuredContent | Apps/普通 MCP | 普通模式不注册，打开视图不派发 |
| `braid_thread` | 返回 thread 视图 | 适配 | 线程视图元数据 | Apps/普通 MCP | 不代选会话或工作区 |
| `braid_board` | boardAction 定域后执行 | 见 codex 各操作 | 动态导入、结构化结果 | 合法视图/未知视图 | 保留错误的 status 和 code |

### fast

`src/mcp/in-process.mjs` 的 `FAST_RUNNERS` 返回 CLI 形状的结果；相关环境变量不同、
源码目录不可用、动作不支持或发生未分类异常时返回 `null`。由调用方回退到 CLI，不能将
明确的业务失败再执行一次。以下是工具名，不表示其所有动作都支持进程内执行。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `braid_status` | jobStatusOutcome 读投影 | query.status | 视图选项、三路返回值 | 旧记录/坏状态 | 旧记录两路同投影，坏状态回退 |
| `braid_observe` | 读探测快照和终态证据 | query.observe | JSON 序列化 | 活动/未找到 | 快照 2，未找到 1 |
| `braid_result` | 按 id 或最近已结束任务读产物 | query.result / query.export | Markdown 或文本 | 本轮结果/仍运行 | 错误不触发二次查询 |
| `braid_models` | 探测并合并默认值及映射 | policy.models | 解析目标输出 | 缓存/错误目标 | 比对缓存写入，错误目标 1 |
| `braid_route` | 读配置并评估路由 | policy.route | 环境、场景字段 | 同环境/环境不同 | 分歧回退，不启动目标 |
| `braid_worktree` | 仅 list、preflight | workspace.list / workspace.preflight | JSON、target_ref | 预检/清理 | 预检失败 1，清理返回 null |
| `braid_flow` | 仅 status 读 staged 快照 | query.flow | JSON | 已暂停/非 staged | 非 staged 报错，写动作返回 null |

### actions

仅展开标准工具输入模式中 `action.enum` 声明的组合。MCP 没有 CLI 的全部子命令和别名；
下表中改变状态的动作由 `src/mcp/tools.mjs` 直接调用 CLI。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `braid_flow status` | 读指定工作流 | query.flow | id、JSON | 待审/缺 id | 不推进检查点 |
| `braid_flow approve` | 核待审阶段+恢复 | flow.approve | 可选 stage | 当前关卡/错关卡 | 拒绝时零派发 |
| `braid_flow cancel` | 取消工作流及后代 | flow.cancel | id、JSON | 活动/未知工作流 | 不遗留运行后代 |
| `braid_flow rerun` | 从指定阶段重新执行 | flow.rerun | stage 转 --from | 已知阶段/空 stage | 缺阶段不启动 CLI |
| `braid_worktree list` | 读受管目录 | workspace.list | JSON | 有记录/空目录 | 两路相同且无写入 |
| `braid_worktree preflight` | 按名称核目标引用 | workspace.preflight | target_ref 转 --target | 可合/缺 name | 不改引用或工作树 |
| `braid_worktree cleanup` | 核归属和占用+删除 | workspace.cleanup | name、force | 空闲/仍在用 | 不绕过运行保护 |

### codex

`src/codex-board.mjs` 的 `boardAction` 区分 thread 和 global。线程按宿主会话及工作区过滤，
全局任务按轨迹和宿主可见性过滤。`context`、`trajectories:list` 先于线程范围解析；设置类动作
可在全局未选轨迹时调用。`archive` 只在全局开放。下表与 `control` 同名的操作复用其判定，
并保留这里列出的视图约束。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `context` | 匹配线程根或全局主轨迹 | query.context | 线程 cwd、标题 | 有线程/无会话 | 未识别时不臆选工作区 |
| `trajectories:list` | 按 Codex 宿主列轨迹 | query.trajectories | 轨迹视图 | 有记录/空清单 | 不混入不可见任务 |
| `list` | 过滤任务并触发会话同步 | query.board | 偏好和行展示 | 有轨迹/全局未选 | 未选返回空列表和偏好 |
| `detail` | 按任务、轨迹及轮次读详情 | query.detail | 增量偏移、时间线 | 同线程/另一线程 | 不返回越界详情 |
| `diff` | 核可见性后读差异 | query.diff | mode | 可见/不可见 | 不读取其他轨迹的基线 |
| `export-markdown` | 过滤目标后脱敏导出 | query.export | Markdown 展示 | 本线程/异线程 | 拒绝不含任务正文 |
| `handoff-summary` | 核目标后读摘要 | query.handoff | 摘要展示 | 已知/已删除 | 不触发交接 |
| `session:note` | 按范围+写会话备注 | store.note | 会话和文本 | 匹配/失配 | 不写其他会话 |
| `send` | 解析派发目录+登记 | dispatch.send | 宿主身份、表单 | 绝对路径/相对路径 | 线程带会话，全局不冒用 |
| `continue` | 核源任务+续问 | dispatch.resume | 提示、模型 | 可见/跨线程 | 只续原会话 |
| `restart` | 核目标和修订+重跑 | dispatch.restart | 确认、超时 | 当前/旧修订 | 只建一个新任务 |
| `handoff` | 核权限+交接 | dispatch.handoff | 目标、只读选择 | 允许/提权 | 不扩大权限 |
| `fork` | 核基线+登记分叉 | dispatch.fork | 基线和镜像选项 | 匹配/基线变动 | 保留原任务引用 |
| `cancel` | 核执行轮次+取消 | runtime.cancel | 确认 | 本轮/已换轮 | 不取消新轮 |
| `delete` | 核批量目标+删除 | store.delete | ids、确认 | 同域/混入不可见项 | 区分缺失与无权 |
| `archive` | 全局核目标+归档 | store.archive | 批量选择 | global/thread | 线程入口拒绝 |
| `callback:retry` | 核通道和尝试号+重投 | delivery.retry | kind、attemptId | 可重试/失效 | 不重投旧尝试 |
| `steer:preview` | 核轨迹和目标后预览 | recovery.preview | 提示、工作区 | 同轨迹/已切换 | 不认领执行 |
| `steer:receipt` | 允许查历史轨迹回执 | recovery.receipt | operationId | 原目录离线/错轨迹 | 只查回执，不重发 |
| `steer` | 核预览及 worker+认领 | recovery.steer | 确认标识 | 匹配/worker 已换 | 同操作只执行一次 |
| `flow:approve` | 过滤 Flow+核审批证据 | flow.approve | 阶段、修订 | 当前/过期 | 不批准不可见任务 |
| `flow:cancel` | 固定范围+停止后代 | flow.cancel | flowId 别名 | 可见/越界 | 不跨线程取消 |
| `flow:rerun` | 核阶段+重排执行 | flow.rerun | 阶段、确认 | 合法/未知阶段 | 旧轮回执不得复用 |
| `worktree:list` | 按仓库族或全局列举 | workspace.list | allWorkspaces | 全局/线程 | 线程不走全局捷径 |
| `worktree:preflight` | 按仓库族预检 | workspace.preflight | 引用选择 | 同族/异族 | 不依赖任务 id 授权 |
| `worktree:cleanup` | 校验受管目录+移除 | workspace.cleanup | 确认、force | 空闲/运行中 | 强制也保护运行任务 |
| `models` | 按范围探测并缓存 | policy.models | 目录视图 | 命中/未知目标 | 核缓存变化 |
| `settings:get` | 合并全局或线程设置 | policy.effective | 表单投影 | 有覆盖/无覆盖 | 保留来源层级 |
| `settings:patch` | 校验层级+提交补丁 | policy.patch | 字段转换 | 合法/非法层 | 仅改指定层 |
| `config` | 校验键值+写全局设置 | policy.patch | 键值输入 | 有效/非法键 | 不改工作区层 |
| `routing:status` | 读限额与冷却 | policy.status | 状态展示 | 已用/空窗口 | 不重置配额 |
| `routing:preview` | 读候选与拒绝原因 | policy.route | 场景输入 | 可用/限额 | 不派发 |
| `routing:reset` | 选择范围+清计数 | policy.reset | 重置选项 | 命中/未命中 | 保留其他额度 |
| `doctor` | 按范围诊断 | admin.diagnose | 宿主探测 | 可用/缺目标 | 不自动修复 |
| `update:check` | 读版本+更新缓存 | admin.check | 网络响应 | 有新版/离线 | 检查不安装 |
| `update:apply` | 执行升级+回执 | admin.update | 包管理器 | 成功/失败 | 保留失败原因 |

### dsh

`dsh/index.mjs` 的 `apply` 注入四项宿主能力。命令与 HTTP 控制请求都能调用控制面，但只有
带连接上下文的路径会在读取时同步已删除会话或补投报告。工具注册使用标准 MCP 表，不含 Apps。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `skills` | 按配置列出并加载技能 | policy.effective | 注册、解析和填充模板 | 启用/禁用目标 | 注册不执行任务 |
| `tools` | 取 cwd、会话并调用 callTool | 见 mcp 各操作 | DSH 参数及 ok、output | 有目录/无法解析 | 保留调用者和 isError 语义 |
| `commands` | 注册侧栏命令 | 适配 | commands.register | 已注入/无命令服务 | 不记录原始输入 |
| `connection` | 注册控制、事件及回注监听 | 适配 | fetch、effect 和释放钩子 | 支持 fetch/不支持 | 无 fetch 仍监听报告，卸载时释放 |
| `braid-ctl` | 解析会话范围和动作，默认 list | 见 control 各操作 | JSON 或短命令、kind | 空输入/坏 JSON | 无 cwd 不执行，不猜工作区 |
| `POST /api/braid/ctl` | 按全局、会话或轨迹转发 | 见 control 各操作 | HTTP 状态、变更通知 | 已绑定/无会话写入 | fallbackLatest 不授权工作区写入 |
| `GET /api/braid/events` | 解析订阅范围 | 适配 | SSE、clientId 和中止信号 | 可解析/未知会话 | 断开释放订阅，不混发 |

### sidecar

`src/sidecar/server.mjs` 先检查请求并处理事件流，`routes.mjs` 再分派静态资源、查询和控制请求。
`static-cache.mjs` 只为五个资源提供 HEAD。`POST /api/ctl` 的 action 复用 `control` 表，
不是每个动作都有独立 URL。列表刷新引起的同步和模型查询触发的缓存写入另见 `background` 和 `implicit`。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `GET /` | 返回内置 HTML | 适配 | HTML、ETag | 首读/未变 | 304 无正文 |
| `GET /sidebar` | 复用首页资源 | 适配 | 视图别名 | 正常/请求被拒 | 与首页同内容 |
| `GET /board.css` | 读样式缓存 | 适配 | CSS、gzip | 支持压缩/不支持 | 解压后字节一致 |
| `GET /board.js` | 读工作台包 | 适配 | 脚本响应 | 新版/命中 ETag | 包内无独立业务判定 |
| `GET /sidecar-bridge.js` | 读宿主桥接脚本 | 适配 | 资源传输 | 正常/未变 | 桥接只转发操作 |
| `HEAD /` | 取首页元数据 | 适配 | 响应头 | 首读/未变 | 同 GET 头，无正文 |
| `HEAD /sidebar` | 取首页别名元数据 | 适配 | 响应头 | 有效/拒绝 | 不执行控制动作 |
| `HEAD /board.css` | 取样式元数据 | 适配 | 压缩协商 | gzip/未压缩 | 长度匹配所选表示 |
| `HEAD /board.js` | 取工作台包元数据 | 适配 | 脚本类型 | 更新/未变 | ETag 同 GET，无正文 |
| `HEAD /sidecar-bridge.js` | 取桥接包元数据 | 适配 | 响应头 | 首读/缓存命中 | 不发送脚本正文 |
| `GET /api/events` | 解析工作区或固定轨迹 | 适配 | SSE、连接替换 | 有效/无法解析 | 未找到返回 404，断开清理 |
| `GET /api/board` | list 或 trajectory:jobs，触发同步 | query.board | If-None-Match、会话标题 | 已变/未变 | 304 无正文，维护单独记账 |
| `GET /api/job` | 按轨迹和轮次读详情 | query.detail | sinceOffset、timelineOnly | 同轮/错轮 | 不拼接旧时间线 |
| `GET /api/diff` | 按 mode 查差异 | query.diff | 查询参数 | 有基线/轨迹失效 | 不越工作区读文件 |
| `GET /api/export-markdown` | 脱敏导出任务 | query.export | includeThread | 有任务/缺任务 | 不泄露未脱敏内容 |
| `GET /api/trajectories` | 读轨迹并调度跨区同步 | query.trajectories | 标题映射 | 有标题/探测超时 | 标题缺失不等于已删除 |
| `GET /api/doctor` | 选工作区并诊断 | admin.diagnose | 环境信息 | 有目标/缺目标 | 不触发修复 |
| `GET /api/usage` | 按范围和天数汇总 | query.usage | all、days | 指定天数/缺省 | 缺省 30 天 |
| `GET /api/models` | 目录探测+可选缓存写入 | policy.models | target、refresh、fast | 命中/探测失败 | 区分纯读与刷新 |
| `GET /api/settings` | 读生效设置 | policy.effective | 可选目标信息 | 工作区覆盖/无覆盖 | 不提交补丁 |
| `POST /api/ctl` | 按 action 定域并执行 | 见 control 各操作 | JSON、状态、SSE | 已知动作/缺 action | 缺动作 400，不扩大工作区范围 |
| `POST /api/cancel` | 核任务+取消树 | runtime.cancel | 任务标识 | 活动/过期轮次 | 不误停新轮 |
| `POST /api/delete` | 核归属+删除任务 | store.delete | 选择集 | 已停/仍在用 | 核对删除范围和残留 |
| `POST /api/trajectory/delete` | 释放监听+删除轨迹 | workspace.delete | dryRun、恢复监听 | 可删/拒绝 | 拒绝后恢复监听，成功通知同族 |
| `POST /api/archive` | 改任务归档状态 | store.archive | 批量选择 | 已知/已缺失 | 保留逐项结果 |
| `POST /api/continue` | 核会话+续问 | dispatch.resume | 提示、模型 | 可续/缺会话 | 只启动一次 resume |
| `POST /api/restart` | 按 spec 重开 | dispatch.restart | 确认、超时 | 已停/仍运行 | 保留父链 |
| `POST /api/handoff` | 核目标+交接 | dispatch.handoff | 目标选择 | 允许/权限冲突 | 原任务不变 |
| `POST /api/worktree/cleanup` | 按仓库族预检+移除 | workspace.cleanup | 确认、force | 受管/越界 | 运行中拒绝删除 |
| `POST /api/config` | 校验键值+写全局层 | policy.patch | 键值转换 | 有效/未知键 | 不误写项目层 |
| `POST /api/settings` | 校验层和补丁+提交 | policy.patch | 表单字段 | 合法/非法层 | 保留逐项错误 |
| `POST /api/open-config` | 定位配置并请求打开 | admin.openConfig | 系统打开接口 | 可打开/失败 | 不伪报成功 |

### flow

以 `src/flow/index.mjs` 的实际导出为准。`braid/flow` 和 `@ricardozengg/braid/flow` 共用
`primitives.mjs` 和 `synthesize.mjs`；此快照的包入口不导出 `staged`。声明式 Flow 的检查点
操作见 CLI、MCP 和控制动作表，不把这些操作当作额外的 SDK 原语。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `agent` | 校验预设，调用时执行回合 | flow.turn | 可调用对象、Session | 有效预设/非法 schema | 创建预设不派发，调用才启动 |
| `synthesize` | 并发只读分析后汇总 | flow.synthesize | Promise、结果包装 | 允许部分成功/全部失败 | 并发上限、缺席列表与取消一致 |
| `orchestrate` | 校验隔离方式+写 roster 并启动 lead | flow.orchestrate | lead 提示、Session | 合法名册/无 lead | owner 和派生权限可追溯 |
| `refine` | 按评价结果和轮次上限续问 | flow.refine | 用户评价函数、Session | 需返工/已阻塞 | pass 或 blocked 不再执行 |

### background

下表按实际触发点列出，不要求用户显式调用。worker 的投递监视器和宿主的回注监听器不是同一条
执行路径。宿主列表刷新可以触发维护；UI 的计时器、SSE 和回执变化只负责刷新显示，不授权重投。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `watchWorkerDelivery` | worker-shared 按通道启用 IPC 监视器 | runtime.watchDelivery | 断开和结束信号 | 有投递通道/全禁用 | 禁用不派生，正常结束不补投 |
| `recoverWorkerExit` | worker-delivery-watch 断连后核 PID 和轮次+收尾 | runtime.recoverExit | 断连事实 | 意外退出/已换轮 | 不改新轮，已有回执不重投 |
| `dispatchJobCallbacks` | 终态钩子选择通道+写回执 | delivery.dispatch | webhook、命令响应 | 已配置/投递失败 | 回执失败不改任务终态 |
| `queueDshReportReinject` | 终态钩子按会话+登记待投报告 | delivery.enqueue | 宿主报告格式 | DSH 已启用/禁用 | 同一幂等键不重复登记 |
| `watchDshReportReinject` | 启动扫描、信号文件监听和退避重试 | delivery.reconcile | 监听、会话接口和 ACK | 有待投项/已投递 | 重启不重复注入，卸载停止重试 |
| `reinjectFinishedReports` | DSH 列表或详情补投+记回执 | delivery.reconcile | 连接上下文 | 普通详情/指定 executionId | 指定轮次跳过，失败不阻断读 |
| `syncDeletedSessions` | DSH 列表或轨迹清单触发判删 | store.reconcileSessions | 活跃会话和探测事实 | 明确删除/探测异常 | 区分当前与全部工作区 |
| `scheduleCodexDeletedReconcile` | 全局上下文或任务列表延迟同步 | store.reconcileSessions | Codex 线程探测 | 已删/当前活动 | 活跃线程不清理 |
| `refreshAgySessionsInBackground` | sidecar 刷新标题和活跃集合 | 适配 | 宿主请求、内存缓存、SSE | 标题变化/超时 | 请求合并，失败不当作判删 |
| `scheduleDeletedAgySync` | sidecar 读板或列轨迹后调度同步 | store.reconcileSessions | 活跃集合、变更通知 | 确认删除/未知 | 实际删除才通知清理 |
| `createPendingDirPoller` | SSE 为尚未监听的目录补挂监听 | 适配 | 文件监听与轮询 | 目录出现/客户断开 | 无订阅时停止轮询 |
| `triggerUpdateCheckOnce` | MCP 初始化检查开关并发起更新探测 | admin.check | 协议初始化 | 允许/已禁用 | 禁用不启动 _update_check |
| `scheduleNextPoll` | board-poll 根据可见性和 SSE 排程 | 适配 | 定时器、渲染 | 可见/隐藏 | 隐藏停表，刷新不派发 |
| `deliveryStamp` | board-poll 比较回注和回调回执 | 适配 | 详情缓存失效 | 回执已变/未变 | 终态未变也能刷新，不决定重试 |
| `refreshBoard` | workbench 合并 SSE、轮询和手动刷新 | 适配 | 节流、渲染 | 活动/已销毁 | 不凭刷新重复执行业务动作 |

### implicit

这三项是可能改变磁盘内容的维护动作，不是查询投影。`maintenance` 单独记录输入及目录差异；
比较两个实现时，分别从同一份初始快照恢复，不能让后执行的一方读取前一方写入的结果。

<!-- prettier-ignore -->

| 入口/动作 | 现有判定与写入点 | 规划 Rust 操作 | 保留的 JS 适配 | 正反例 | 退役检查 |
| --- | --- | --- | --- | --- | --- |
| `writeProbeCache` | model-catalog 探测后按策略写模型缓存 | policy.cacheModels | 探测结果、时点 | 强制刷新/有效命中 | 首次新增 models-cache.json，命中不写 |
| `reconcileDeletedHostSessions` | host-session-sync 按宿主确认删除+按轨迹清理 | store.reconcileSessions | 探测和活跃会话集合 | 确认已删/状态不明 | 只删已确认项，保留运行任务 |
| `pruneOldJobs` | job-store 在提交前按期限及数量淘汰 | store.retain | 提交结果展示 | 过期终态/活动线程 | 同次提交移除 expired 并保留 keep |

## 本次复测（2026-12-30）

Windows x64，Node.js v26.15.0，运行仓库中的 JS 与隔离假驱动。

- `--verify`：两个独立临时工作区各录制 10 个场景，按入口归一化后逐项相等，未解释差异 0。
- 定向测试：通过 5，失败 0，取消 0，跳过 0。`checkMapping(scanInventory())` 核对了 13 个分组，
  无缺项、多项或重复项。过期审批返回 409 且零派发；取消后状态码为 4，重启和续问各派发一次。
- `git diff --check` 和两份 `.mjs` 的 `node --check` 通过。三个文件均为 LF，脚本和测试的最长行
  分别为 99 和 98 个字符。工作树未安装开发依赖，`npm run lint`、`npm run format:check` 因找不到
  ESLint、Prettier 未能启动。未运行全量 `npm test`。

macOS、Linux 未复测。此次结果仅覆盖 Windows 上述 JS 样本，不代表真实宿主 UI、在线目标或
Rust 实现已验证。其他平台需在各自环境运行文首命令，分别记录结果，不能沿用 Windows 的结论。
