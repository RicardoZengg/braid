# Braid 后续演进路线图（Roadmap）

> 本文档记录 **Braid** 在 `v1.0.0` / `v1.2.0` 之后的演进状态与分阶段版本规划（最后同步：2026-12-09，当前最新正式发布 **`v1.2.0`**，tag 指向最终收口提交 `90b22bd`；`main` 已合入尚未发版的 `v1.3` Wave 1 完整交付与前序体验增量：`35a3561` → `ce231be`，全量离线测试 **461 项 / 458 通过 / 0 失败 / 3 项 POSIX-only 跳过**）。
>
> 本版路线图已**移除旧规划中边际收益偏低的外围项**（独立美元预算账本、跨项目全局收件箱、自定义脱敏规则、批量接入新 CLI 等统一降级至 Backlog），按依赖顺序拆分为 **4 个可独立发版、可量化验收的主线小版本（`v1.2 → v1.5`）**，由底向上稳步演进：

| 版本       | 核心主题                              | 关键交付与验收标尺                                                                                                                            |
| :--------- | :------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------------- |
| **`v1.2`** | **性能瘦身与极速响应**                | CLI 懒加载、只读 MCP 进程内直调（`< 15ms`）、MCP Schema 瘦身、事件驱动等待、UI 拆模块 + 护栏三件套 + Keyed 增量渲染（零闪烁）                 |
| **`v1.3`** | **会话管理、精细监控与输出交互**      | 无头 NDJSON 细粒度状态机、上下文水位条、`wait` 早退、预排续问队列、三范围 Diff、工作台发起器、双栏并排对比、轻量终态回调                      |
| **`v1.4`** | **`braid-flow` 深入演进与预设流矩阵** | 静态扫描 + 实时拓扑 Flow Page、蓝图目录、`allowPartial`/`debate`/`divide`/`qualityGates`/`allowedPaths`、8 套开箱即用预设 Flow 与自然语言建流 |
| **`v1.5`** | **难度感知智能选模与自动编排**        | 统一驱动能力表、`L1/L2/L3` 难度路由器（保 Prompt Cache + 健康断路器）、`braid auto` 自适应编排、`braid fork` 与动态选模原语                   |

---

## 0. 当前已完成状态

### 已发布基线 · `v1.0.0`（2026-12-05）

- **核心运行时**：5 端对称委派（`agy`、`codex`、`claude`、`dsh`、`grok`）、后台生命周期（`send` / `ask` / `wait` / `observe` / `continue` / `cancel` / `restart`）、跨 Harness 结构化交接（`handoff`）、受管 Git Worktree 隔离（`worktree`）、`--verify` 实证校验与过期检测、脱敏与停滞护栏、`prune` 归档保护清理。
- **编排引擎**：`braid/flow` 四个函数式原语（`agent` / `synthesize` / `orchestrate` / `refine`）与分段持久化流水线（`staged` + 断点恢复 + 阶段前审批门禁）。
- **可视化工作台与交付**：Claude 风格多主题画布、项目 → 父会话 → 线程 → 轮次层级树、行级 Diff 折叠/批注/`continue`、全 5 端 `install`/`uninstall`、零运行时依赖纯 ESM 与三平台离线 CI。

### 已发布基线 · `v1.1.1` ✅（2026-12-07，首个公开 `v1.1.x` GitHub Release）

> 整合 `v1.0.1`、`v1.1 Wave 1/2`、未发布的 `v1.1.0` 标签变更（22 项联合审查修复）以及 `v1.1.1` 发布后三路审计加固、UI 观感优化、技能模板升级与 README 品牌收口（334 项离线测试三平台全绿）。

- **可靠性与数据生命周期补洞（`v1.0.1`）**：
  - **工作区轨迹安全删除闭环**：`state.json` 持久化 `workspace_root` 与 `workspace_exists`；新增 `src/trajectory-manage.mjs`（单段目录名、防软链/junction、canonical `realpath`、`state.lock` 串行保护与回滚防活锁），统一接入 Sidecar、DSH、设置页与 CLI `prune --all --empty-workspaces` / `--trajectory <id>`；统一 `pruneExpiredJobs` 保护未完成工作流子任务。
  - **Codex 瞬时重连容错与品牌焕新**：修复 Codex 可恢复重连误判失败；全仓图标与 README Hero/徽标统一升级为原创「棱镜经纬织结」，清理全部历史 `cospan` 残留引用。
- **日常可信体验闭环（`v1.1 Wave 1`）**：
  - **实时流式时间线与双端 Repo-Family SSE**：新增 `src/job-events-stream.mjs` 增量 `byteOffset` NDJSON 解析器（不破坏 `observe <= 8 KiB` 契约）；Sidecar 与 DSH（`GET /api/braid/events`）共同支持 `jobs/`、兄弟 worktree、`repo-index` 与 `~/.braid/trajectories` 首次建目录监听，并在满池驱逐（≥3 视图）时发送 `event: evicted` 平滑降级轮询。
  - **DSH 左侧主侧栏与工作台人机工程**：注册 `sidebar.panellist`、`main`（完整 `mountWorkbench`）与 `settings.section.icon`；导航拆分为 **进行中 / 待处理 / 已完成 / 台账归档** 四分桶；支持 `--caller-host` / `--caller-session` / `--caller-title` 透传并将命令行直派归入 `__cli__` 分组。
  - **Diff 审查、草稿持久化与交接可见性**：支持路径筛选、一键隐藏 lockfile / 生成产物、逐行批注与续问草稿持久化及过期提示、中文/非 ASCII 路径统计（`-c core.quotepath=false`）、hunk 内 `--`/`++` 准确解析，以及可点击的 `handed_off_from` 交接徽标。
  - **批量归档与窄范围可预览 `doctor --fix`**：补齐工作台与设置页批量归档；新增 `braid doctor --fix [--dry-run]` 与 DSH `desktop` / `headless` 供应商配置漂移检测。
- **开箱即用与分发自动化（`v1.1 Wave 2`）**：
  - **npm 作用域包与自动化发版**：根包名 `@ricardozengg/braid`，`src/flow/loader.mjs` 兼容 `'braid/flow'` 与 `'@ricardozengg/braid/flow'`；上线 `.github/workflows/release.yml`（9 处版本校验、`npm pack` 泄漏检查、三平台测试、幂等 GitHub Release 与可选 `npm publish`，并修复 `sed` 括号转义缺陷）；`src/update-check.mjs` 切换至 GitHub Releases API。
  - **分段工作流审批依据、内置模板与 Markdown 复盘导出**：审批门禁展示脱敏产出/变更清单/`--verify` 状态；新增 `braid flow init <pr-review|bugfix-tdd>`；新增 `src/export-markdown.mjs` 一键导出脱敏复盘（含旧轨迹直读容错）。
- **两轮全量审计加固与 UX 抛光（`v1.1.0` → `v1.1.1`）**：
  - **干净交付物与诚实终态**：UI 详情与 Markdown 导出剥离机器页脚（保留 `--readonly` 告警及 CLI/MCP 原始 `.result.md` 契约）；5 个驱动均显式输出回合完成标记，`hard_timeout` 或非零/信号中断前的半截过程话术绝不再伪装为 `done`。
  - **克制恢复卡片与全站 `attention` 语义统一**：恢复卡片改为中性底 + 暖琥珀/克制红左侧色条、自然中/英人类文案（不再透出给外层 Agent 的英文提示）、单卡折叠原始诊断无重复框，并统一步骤条、侧边栏圆点与状态胶囊的 `attention` 琥珀色调。
  - **严格工作区隔离与跨平台 CI 稳态**：修复 Windows 盘符大小写/macOS 软链路径规范化（`canonicalDirPath`）、清零多处 `process.cwd()` 泄漏与 DSH 无会话删除保护绕过、修复 8 处变更按钮吞错与切换任务竞态、修复 Windows `EBUSY`（探针 `cwd: os.tmpdir()` + 终态前释放 worker `cwd`）与 macOS SSE 首写抖动，并在全部宿主机技能模板默认提醒子 Agent 仅跑定向测试、避免反复跑全量测试导致超时。

### 已发布基线 · `v1.2.0` ✅（2026-12-08 最终收口，性能瘦身与极速响应）

> 按 `v1.2` 验收门禁交付：只读 MCP 热态中位数 `0.15–2.96 ms`（同机 CLI 子进程 `183.5 ms`）、`dsh/client.js` 体积 `-21.6%`、前端四重护栏全绿；385 项离线测试三平台全绿。tag `v1.2.0` 指向最终收口提交 `90b22bd`（2026-12-08），GitHub Actions `Release #47968061607` 五项任务（`Verify version` + Ubuntu / macOS / Windows 全量测试 + `Publish release`）全部通过。

- **低延迟底座与 MCP 瘦身**：`src/cli.mjs` 全子命令懒加载；`braid_observe` / `braid_status`（默认精简，`verbose: true` 展开全量）/ 新增 `braid_models` / `braid_flow`（`list` / `trace`）经 `src/mcp/in-process.mjs` 进程内直调（保留无同级 `src/` 时的 CLI 回退，兼容 Codex 独立打包）；`tools/list` Schema `10,680 B → 7,488 B`（`-29.9%`）并加字节预算单测；`src/watch-wait.mjs` 事件驱动等待替代 `batch-wait` 与 `staged-runner` 的 100–250ms 忙轮询；`/api/job` 与 DSH `detail` 增量拉取（`sinceOffset` / `timelineOnly`）、看板 `(filePath, mtimeMs, size)` 缓存 + `ETag` / `304` / `not_modified` + 陈旧 busy 兜底、`repo-family` 120s 长缓存 + `fs.watch` 失效（含 Windows 退出防挂死）。
- **前端护栏、拆模块与零闪烁增量渲染**：`src/ui/parts/**` 正式纳入 ESLint；`lineRatchet` / `colorGuard` / `i18nParity` / `lazyInit` 四重自动化护栏；`inspector.js`、`board-main.js`、`settings-panel.js`、`model-picker.js`、`workbench.css`、`board.css` 六个巨石文件全部拆为 `<= 500` 行子模块，Settings / ModelPicker 改为按需初始化；Sidecar 静态资源内存缓存 + `ETag` / `304` + `node:zlib` gzip（`/board.js` `-74%`、`/board.css` `-84%`）；零依赖词法安全打包压缩使 `dsh/client.js` 从 `18,833 → 2,906` 行、`659,932 B → 517,404 B`（`-21.6%`）；Keyed DOM Patcher 替换三处全量重绘、SSE 健康时停 1.5s 冗余轮询、隐藏页零刷新。
- **安静语义实时时间线与回复语言控制**：右侧时间线把工具入参解析为中/英可读胶囊（`读取` / `搜索` / `编辑` / `新建` / `运行` + 文件名/命令短胶囊，默认收起、点击展开原始入参输出），连续只读步骤自动聚合，整体对齐安静中性浅灰视觉；新增 `ui.responseLanguage`（`auto | zh | en | off`）配置与设置页开关，按配置向委派信封注入回复语言约定。
- **发版收口修复（`90b22bd`）**：
  - **macOS FSEvents 历史事件噪声**：`src/watch-wait.mjs` 改为「裸 fs 事件绝不结束等待」——防抖后必须 `check()` 为真才唤醒，macOS 对新监听目录回放历史创建事件时不再虚假唤醒；`src/flow/staged-runner.mjs` 相应改用子任务 `state.json` 的 `mtimeMs:size` 签名作为推进判据。
  - **5 宿主统一 `dsh-claude-style` 实时输出**：新增 `src/ui/parts/timeline-format.js`（工具族识别、入参容错解析、安静单行摘要），`inspector-timeline.js` 由 467 行收敛至 257 行（格式逻辑抽至 `timeline-format.js`），`inspector-conversation.js`、`workbench-live.css`、`markdown.css` 同步——两行极简折叠过程头、淡出无边框分隔列表 + `›` 展开、思考首行摘要、语义 `动作 · 摘要` 工具行、Claude 风格圆角 Markdown 表格。

### `main` 主干已落地增量（未发版 · 归入 `v1.3.0` 轨道）

> `v1.2.0` 发版后的主干增量（`35a3561` / `7febe22` / `07f972c` / `3b26f78` + `v1.3` Wave 1 三切片 `dd19868` / `a84a93f` / `ce231be`）已全部提交并经协调方全量验收通过：**461 项离线测试 / 458 通过 / 0 失败 / 3 项 POSIX-only 跳过**，`dsh/client.js` 现为 `563,225 B`（棘轮 `565,760 B`）。
>
> - **`v1.3` Wave 1 完整交付（`dd19868` / `a84a93f` / `ce231be`）**：详见下方 `§2 · Wave 1`。
> - **前序体验与组织增量（`35a3561` / `7febe22` / `07f972c` / `3b26f78`）**：

- **未归档任务 5 天自动清理（`35a3561`）**：新增 `maxRetainedDays`（默认 `5`，合法 `0..365`，`0` 为关闭；设置页「超时与历史保留」新增输入项）。写入路径（`job-store.updateState` 的 `pruneOldJobs`）与看板加载路径（`maybePruneExpiredJobs`，5 分钟节流 + 命中前零写盘快检）双触发；按线程根聚合判定，保护运行中 / 已归档 / 未结束 flow 子任务 / 活跃多轮线程，绝不让 5 天淘汰把一段对话拆散。
- **正版官方 Claude 暖羊皮纸色板与书刊排版（`07f972c`）**：`src/ui/parts/tokens.css`（807 行）把默认 `claude` 浅色切为正版暖米白羊皮纸——`#FAF9F5` 画布、`#F5F4EE` 侧栏、`#F0EEE6` 暖石气泡、`#141413` 暖碳墨色、`#D97757` 陶土橙，暗色对齐正版暖碳黑 `#262624`；`--braid-font-prose` 书刊衬线栈补入 `Georgia` 与 `Noto Serif SC`（UI 用 `Segoe UI Variable Text` / `Noto Sans SC`，代码用 `Cascadia Code`），新增 `--braid-code-inline-bg` / `--braid-code-inline-ink` 语义令牌。`markdown.css` 加抗锯齿 + `optimizeLegibility` + kerning/ligatures，正文 `15px/1.78`、标题 `600` 字重；行内代码彻底去边框改为浅暖微胶囊，列表弱灰 `::marker`、`12.5px` 暖纸代码块与圆角暖表头表格。
- **过程流收敛为单一竖轨折叠块（`07f972c`）**：存在时间线时隐藏上方 `braid-exec-summary`，改动文件数并入唯一单行折叠头 + 单个旋转 `›`；展开后呈现正版 Claude 标志性的左侧 `1.5px` 暖灰竖向引导轨（`inspector-conversation.js` / `inspector-stage.js` / `inspector-timeline.js` / `workbench-live.css`）。`workbench-canvas.css` / `workbench-chrome.css` 同步：用户气泡去硬框无阴影 `18px` 圆角（默认收起 `144px` + 无框展开胶囊，元信息默认 `opacity: 0.62` 悬停亮起）、阅读列居中 `720px`、顶栏页签柔和药丸选中态、回复底栏去框轻量化；`src/ui/sync-dsh-client.mjs` 新增安全的 CSS 数字前导零压缩（`0.14s → .14s`，跳过字符串与 `url()`），`dsh/client.js` 仍保持在体积棘轮（`536,576 B`）内。
- **右侧侧边栏收敛为「仅本会话未归档任务」（`3b26f78`）**：移除「工作区 / 已归档」切换器，改为刷新按钮左侧的安静计数徽标（`collapseThreadedJobs` 按线程计数，恒等于可见卡片数）；右侧固定过滤 `caller_match && !archived_at`，其他会话与已归档记录统一在左侧 Workbench 查看（空态文案明示去处），卡片不再渲染多余的「本会话」小标签，仅保留一键归档 / 展开详情 / 删除与轮次 / `flow` / 只读 / `wt:` 徽章。
- **主会话删除联动清理（`pruneDeletedHostSessions`，默认开启，`3b26f78`）**：新增 `src/host-session-sync.mjs`。Antigravity 侧经 `ListConversations({ includeArchived: true })` 缓存 `liveIds`，仅当 `GetConversation` 返回 `404 + not_found` 才判定会话已删除（归档会话仍为 `200`，5xx / 401 / 超时 / 未配置 env 一律视为未知）；DSH 侧经 `sessionPersistence.stat` 的 `null` / `ENOENT`（且 `persistence` 可信）判定。确认删除后按轨迹收集该会话下**全部非运行中任务（含已归档）** 调 `deleteWorkspaceJobs(..., { includeThread: true, cancelRunning: false })`，单次扫盘最多探测 8 个未知会话（30s 存活缓存轮转窗口）、同作用域 15s 节流 + in-flight 去重；宿主严格隔离（`agy` 清扫绝不触碰 `dsh` / `__cli__` 任务）。设置页「超时与历史保留」新增开关；新增 `tests/runtime/host-session-sync.test.mjs`（11 项）并将 `tests/hosts/braid-board-archive-columns.test.mjs` 更新至 7 项。
- **父工作区自动聚合嵌套子 Git 仓（`7febe22`）**：`src/repo-family.mjs` 补扫 `~/.braid/trajectories/` 下的严格子目录轨迹（120s 缓存 + `watchFamilyDir` 失效），壳目录工作区（如 `dsjgch-cloud`）可直接看到并操作嵌套子仓（如 `gchgz-backend`）的运行中与历史任务；嵌套仓只记 `nested_repo_name`，**不设** `worktree_name`，避免假 `wt:` 徽标与误清理。
- **左侧 Workbench 批量栏重构 + 空黑方块根因修复（`7febe22`）**：`patchKeyedChildren` 复用节点只走 `update()`，批量按钮在首次 `create()` 时未写 label 与 disabled 态，导致空节点闪烁成黑方块——改为建节点即 `paintBatchBtn()` 画全。批量操作同步改为紧凑圆角内联条（`.braid-wb-batch-bar`，样式拆入新增 `src/ui/parts/workbench-tree.css`），补齐「全选 / 取消全选（`x/y`）」「归档 / 恢复（`N`）」「带行内二次确认的批量删除（`N`）」。
- **左侧全页跨工作区两级树（`7febe22`）**：新增 `src/ui/parts/workbench-workspaces.js`（`workbench.js` 由 503 行瘦身至 480 行，并移除 `LEGACY_LINE_BASELINES` 中原有的 534 行基线），聚合全部非空工作区（当前工作区置顶、其余按最新活动排序，按 `job.id` / `trajectory_id` 去重防父子仓重复）；`workbench-threads.js` 渲染「工作区 → 挂载会话 → 线程卡片」两级可折叠树（仅当存在第二个有内容的工作区才升起工作区头）；`inspector.js` 与 `inspector-*.js` 统一改为动态 `activeTrajectoryId()` 路由，跨工作区选中、归档、删除、Diff 与批量操作全部精准落到对应轨迹。

---

## 1. `v1.2`：插件瘦身、代码精简与低延迟底座 ✅（已完成 · 随 `v1.2.0` 发布）

> 先把热路径延迟、前端体积与渲染地基打牢，为后续会话监控、Flow 拓扑与自动编排扫清性能债和代码债。

### Wave 1 · CLI / MCP / 等待链路降延迟与瘦身

- **CLI 全子命令懒加载（`src/cli.mjs`）**：将顶层静态全量导入的 `commands/admin.mjs`、`dispatch.mjs`、`lifecycle.mjs`、`job-worker.mjs`、`update-check.mjs` 改为按子命令动态 `await import()`，消除高频短命令（`--version` / `observe` / `status`）的 ~49ms 模块冷启动税。
- **MCP & DSH 只读工具进程内直调（In-Process Fast Path）**：改造 `src/mcp/tools.mjs`、`src/mcp/exec.mjs` 与 `dsh/index.mjs`；对 `braid_observe`、`braid_status`、`braid_models`、`braid_flow(list/trace)` 跳过 `spawn(node, [bin/braid.mjs])` 子进程冷启动（当前单次 ~133ms+），进程内直调核心 ESM 函数，将响应压至 `< 15ms`。
- **MCP Schema 与返回值双重瘦身**：剔除 `src/mcp/tools.mjs` 跨工具重复粘贴的冗长参数说明（如 4 处重复的 `MODEL_PARAM_DESC`），每个工具 description 压至 1–2 句，详细用法下沉至按需加载的 Skill 正文；`braid_status` 等列表返回默认精简字段（`verbose: true` 才展开全量），并加 `tools/list` 字节/Token 预算回归单测防反弹。
- **事件驱动等待替代忙轮询**：采用 `snapshot → fs.watch subscribe → 二次 snapshot` 防丢事件模式，替换 `src/batch-wait.mjs`（200ms 轮询）与 `src/flow/staged-runner.mjs`（100–250ms 轮询）的定时扫盘，压低磁盘 I/O 与唤醒延迟；发版收口（`90b22bd`）再补一层「裸 fs 事件不结束等待」防护，挡掉 macOS FSEvents 对新监听目录的历史创建事件回放。
- **增量详情与看板状态缓存**：
  - `/api/job` 与 DSH `detail` 支持 `sinceOffset` / `timelineOnly` 增量拉取：任务运行期间 SSE 仅拉取 `events.jsonl` 新增条目与精简状态，不再每 350ms 全量重传 `prompt`、`envelope`、`result_text` 与 250 条历史 timeline；
  - `listWorkspaceBoard()`（`src/sidebar-state.mjs`）增加 `(filePath, mtimeMs, size)` 摘要缓存、Board 指纹 / `ETag` 短路以及**陈旧 busy 查询层兜底**（超静默阈值无事件时防止 UI 状态灯长期假死）；`repo-family.mjs` 同步 `git` 探测改长缓存 + `fs.watch` 驱动失效。

### Wave 2 · 前端防反弹护栏、拆模块与零闪烁增量渲染

- **三项轻量自动化前端护栏测试**：
  - **`lineRatchet` 行数棘轮**：新 UI 文件上限 500 行，存量大文件只减不增、每拆分一块同步下调基线，彻底杜绝反弹；
  - **`colorGuard` 主题色令牌护栏**：禁止应用 chrome 写死 `#hex` / `rgba()`（仅允许白名单语义色与 `var(--braid-*)`），从源头根治多皮肤与暗色模式色差；
  - **`i18nParity` 双语全等校验**：离线测试强校验 `I18N.en` 与 `I18N.zh` 键全等、非空、模板函数签名一致。
- **前端 God Files 拆分与产物瘦身**：
  - 将 `src/ui/parts/**` 纳入 ESLint 治理，按职责拆解 `inspector.js`（2,153 行）、`board-main.js`（2,056 行）、`settings-panel.js`（1,498 行）、`model-picker.js`（1,482 行）与冗余 CSS（`workbench.css` 1,960 行 / `board.css` 1,483 行）；清理客户端重复建树（`session-tree-ui.js`）及 `board-main`/`workbench` 重复状态逻辑；
  - `src/sidecar/server.mjs` 对静态资源加内存缓存、`ETag`/`304` 与 `node:zlib` gzip 压缩；`src/ui/sync-dsh-client.mjs` 增加零依赖轻量注释/空白剥离，显著缩减 `dsh/client.js`（当前 17,391 行 / 644 KB）；Settings 与 ModelPicker 改为打开时按需初始化，不拖慢侧栏首屏。
- **Keyed DOM Patcher 与零空转节流**：
  - 引入零依赖轻量 Keyed DOM Patcher，替换 `workbench.js`（`sidebar.textContent = ''`）、`inspector.js`（`root.textContent = ''`）与 `board-main.js`（`listEl.textContent = ''`）的全量清空重绘；
  - SSE 正常连接时停掉 1.5s `LIVE_DETAIL_POLL_MS` 冗余轮询；页面隐藏即停一切定时器、切回前台且超过周期时立即补刷一次，彻底消除闪烁、滚动跳动和划词复制被打断。

**`v1.2` 验收门禁**：只读 MCP 延迟 `< 15ms`、`dsh/client.js` 体积降幅 `>= 30%`、前端三件套护栏全绿、SSE 高频推送下滚动与选区零重置、三平台离线 CI 全绿。

---

## 2. `v1.3`：会话管理、精细状态监控与工作台交互升级

> 把日常最高频的「管理会话、盯实时状态、读流式输出、就地发起/对比/审查」打磨到顺手且克制的完成度。
>
> **进度（2026-12-09）**：**Wave 1 已全部落地（✅ 已完成 · `main` 未发版）**——无头 NDJSON 细粒度状态机与 1 秒本地 tick、双停滞阈值 + 上下文水位条 + Claude `[1m]` 透传、顶部 Live Telemetry Strip、5 驱动重连容错与确定性失败分层、`braid wait` 阻塞早退 / `--fail-fast`（MCP `fail_fast`）、模块化 `config-patch.mjs` + 轻量 Webhook/脚本回调 + DSH 幂等 `[braid-report]` 回注。`main` 亦已提前落地 Wave 2 的批量删除 / 卡片一键归档 / 跨工作区两级树与嵌套子仓聚合 / 右侧收敛为仅当前会话，Wave 3 的结构化折叠过程流与正版 Claude 暖羊皮纸排版精修，以及未归档任务 5 天自动清理与 AGY/DSH 主会话删除联动清理。以下清单已按当前代码核对，不再保留已完成的滞后描述。

### Wave 1 · 细粒度状态监控与可靠回调（✅ 已完成）

- **无头 NDJSON 细粒度状态机（零 Hook 入侵）**（✅ 已完成）：`src/observation.mjs` 与 `src/job-events-stream.mjs` 统一输出细粒度实时态——`initializing / thinking / tool_running(tool, summary) / reconnecting(attempt) / stalled / waiting_approval / responding / done / error`——配套单调 `turn_seq`、`active_tool`、前端 **1 秒本地 tick 耗时**（隐藏页即停、零网络零重建）与 **距上次事件秒数（Heartbeat Age，≥ 60s 转琥珀告警）**，实时工具调用数与改动文件数同行呈现；Board 卡片、Workbench 线程卡与 Inspector 过程头共用同一套细粒度状态徽章。
- **长工具计时区分与上下文水位感知**（✅ 已完成）：`tool_running`（测试/构建命令）与 `thinking` 采用不同停滞阈值，正常长命令不再被误报卡死；新增 `src/context-window.mjs` 统一各家 `usage` 归一（识别 live tracker 的 `cached_tokens` 键，DSH/Claude 按 `input + cached` 求和，OpenAI 折叠式仅在 `cached > input` 时相加），Inspector 用量卡展示轻量**上下文占用进度条**（如 `62% · 124,000/200,000`），`≥ 80%` 转琥珀并给出「上下文偏高，建议 Handoff 交接」一键入口，对话区在 `≥ 80%` 时同样内联露出（aside 抽屉关闭也不丢警告）；Claude 驱动支持 `[1m]` / `[500k]` 等大上下文窗口后缀透传。
- **顶部极简并发状态条（Live Telemetry Strip）**（✅ 已完成）：侧栏品牌头下与 Board 任务列表上方各挂一条单行条带，实时呈现活跃任务数（脉冲点）、需人工处理数（可点击直达「待你处理」分桶）与各 Harness 活跃占用（`dsh 2` / `codex 1`）；空闲时整体 `hidden`，零视觉噪音。
- **全驱动重连容错、确定性失败分层与 `wait` 阻塞早退**（✅ 已完成）：
  - 统一排查加固 5 驱动瞬时断流/重连容错，UI 内联明确区分「重连恢复中（第 N 次尝试）」与「真失败」，停滞超阈值时直接给出内联干预（看原始日志 / 取消重试 / 换模型接力），且取消失败绝不继续重启以免并发双 worker；
  - `failure_certainty` 区分**明确未执行（`definite`，如 `launch_error`，可安全一键重跑，Restart 升为主按钮）**与**状态不确定（`unknown`，中途断联/超时可能已有部分改动，内联「查看 Diff」后再决定 continue/restart）**；
  - `braid wait` 新增 `--fail-fast`（MCP 对应 `fail_fast`）与阻塞态早退（遇 `waiting_approval`、`attention` 或首个关键失败立即返回，不再干等超时）。
- **轻量终态回调与 DSH 幂等回注**（✅ 已完成）：
  - 配置写入收敛到模块化 `src/config-patch.mjs`（分层合并 + 字段白名单校验）；`src/job-callbacks.mjs` 在进入终态或 `waiting_approval` 时支持可选轻量 Webhook / 本地脚本回调（零常驻进程，低成本对接飞书/钉钉/企微/Slack/自定义脚本），回执落 `callback_receipts` 并在 Inspector 侧栏可见；
  - `src/dsh-report-reinject.mjs` 为 DSH 场景提供可选「完成回注」（将 `< 500 字` 结构化 `[braid-report]` 摘要回插至原父会话），采用 `(job_id, revision, target_session)` 幂等键保证不重复投递，并在 Inspector 侧栏显示 `已回注 / 待回注 / 已丢弃 (原因)`，绝不静默丢报告；设置页 Runtime 页签可直接配置 Webhook URL、本地回调命令与「DSH 完成回注」开关。

### Wave 2 · 会话管理与高效组织（部分落地）

- **多维筛选与 Flow 内联聚合**（待做 · 现状：左侧 Workbench 仅四分桶状态导航（进行中 / 待你处理 / 已完成 / 台账归档），右侧仅当前会话 + 搜索过滤）：侧栏新增 **全部 / Flow / 独立任务** 过滤及按 Harness / 模型 / Worktree 筛选；Flow 卡片支持在列表内联展开/收起子任务状态摘要。
- **置顶（Pin）与自定义备注标题**（待做）：支持重点线程置顶，以及为 `__cli__` 或无标题父会话设置本地自定义标题。
- **多轮连贯对话流 & 串行预排续问队列**（待做）：
  - 支持在「单轮聚焦」与「纵向连贯对话流（第 `1 → N` 轮连续阅读）」间切换；Handoff 时支持同步选目标模型与 Effort；
  - 运行中任务底部支持预排 1–N 条**待发续问（Queued Follow-up）**，当前轮次成功 `done` 后自动衔接 `continue` 发出，若命中 `error / attention / canceled` 则自动暂停队列交由人工处理。
- **批量清理与 Monorepo Worktree 锚点**（批量删除与卡片操作已完成 · `main` 未发版；Monorepo 锚点待做）：批量归档之外已补齐**批量删除**（左侧 Workbench 行内二次确认、右侧 board 同一套确认逻辑，自动跳过运行中任务），卡片提供一键归档 / 移回工作区图标按钮与删除入口；从 Monorepo 子目录发起 `--worktree` 时保留对应相对子目录工作路径仍未实现。
- **跨工作区组织与嵌套子仓可见性**（已完成 · `main` 未发版）：左侧 Workbench 聚合全部非空工作区为「工作区 → 挂载会话 → 线程卡片」两级可折叠树（当前工作区置顶、按 `job.id` / `trajectory_id` 去重），父工作区自动聚合严格子目录下的嵌套子 Git 仓轨迹；右侧 inspector 改为动态 `activeTrajectoryId()` 路由，跨工作区的选中、归档、删除与 Diff 均落在正确轨迹。

### Wave 3 · 流式输出观感、三范围 Diff 与实用工作台功能（部分落地）

- **流式阅读与代码呈现**：
  - **智能贴底滚动（Sticky Auto-Scroll）**（待做）：在底部平滑跟随，上滑回看自动锁视口并浮出「↓ 回到最新」按钮；
  - **结构化可折叠工具卡片**（已完成 · `90b22bd`）：两行极简折叠过程头、淡出无边框分隔列表 + `›` 展开、思考首行摘要、语义 `动作 · 摘要` 工具行，连续只读步骤自动聚合；**剩余**：命令卡片展示退出码与 stdout/stderr 展开、文件改动卡片点击直达 Diff 对应文件；
  - **排版与引用交互**（部分完成）：指令 / 执行轨迹 / 交付物视觉层次、思考块默认折叠（增量刷新不丢展开态）与正版 Claude 暖羊皮纸排版（`07f972c`：`15px/1.78` 衬线正文、无边框行内代码微胶囊、单一 `1.5px` 竖轨折叠块、圆角暖表头表格）已就位；**剩余**：零依赖轻量代码高亮（JS/TS/Python/Shell/JSON/Diff）、行号、长代码块折叠、长回复目录（TOC）与可点击 `file:line` 引用胶囊。
- **高实用性工作台视图**（全部待做）：
  - **轻量发起面板（Quick Composer / Flow Launcher）**：侧栏「+」直接选 Harness + 模型/Effort 或 Flow 模板发起任务并进入实时流式监控，无需切回聊天框敲命令；
  - **三范围 Diff 审阅切换**：Diff Tab 支持 **本轮改动（Turn） / 任务累计（Workspace，含未跟踪文件） / 分支基线（`merge-base..HEAD` 固定提交对比）**，补齐并排 Split Diff 与文件树导航；
  - **双栏并排对比视图（Side-by-Side Compare）**：选中任意 2 个任务或 `synthesize()` 多个盲评提案在主舞台并排对照（展示耗时、Token、改动文件与结论差异）；
  - **一键复制精简交接摘要（`< 2 KiB`）**：提取结论、变更文件、验证状态与待决项带回主会话，避免万字原文撑爆主上下文；
  - **效率交互与真机多皮肤收口**：1-click 快捷追问胶囊、全站快捷键（`Cmd/Ctrl+K`、`J/K`、`1-4`、`Esc`）、桌面通知点击直达任务，以及真实 AGY / DSH 双端 6 皮肤亮暗色对比度验收。

### `v1.3` 后续推进切片与验收门禁

按「后端契约先行、前端部件拆分防膨胀、每切片独立提交与全量门禁把关」的节奏推进余下两个 Wave：

1. **Wave 2 · Slice 2A（后端与状态模型）**：线程置顶（Pin）与本地自定义会话标题持久化（`state.json` + Sidecar/DSH `control-actions`）、串行预排续问队列（`queued_followups` 落盘 + Worker `done` 自动触发 `continue` + 非 `done` 自动暂停队列）、Monorepo 子目录 `--worktree` 相对工作路径锚点保留。
2. **Wave 2 · Slice 2B（前端会话组织与连续流）**：多维筛选（全部 / Flow / 独立任务 + Harness / 模型 / Worktree）、Flow 卡片内联展开子任务摘要、置顶/改名交互、单轮聚焦 ↔ 第 `1 → N` 轮纵向连贯对话流切换、Handoff 同步选模型/Effort、运行中底部预排续问输入与队列管理。
3. **Wave 3 · Slice 3A（阅读、工具卡与轻量高亮）**：智能贴底滚动（Sticky Auto-Scroll +「↓ 回到最新」）、命令卡退出码与 stdout/stderr 展开、文件改动卡点击直达 Diff、零依赖轻量代码高亮（JS/TS/Python/Shell/JSON/Diff）+ 行号 + 长代码块折叠 + 长回复目录（TOC）+ 可点击 `file:line` 引用胶囊。
4. **Wave 3 · Slice 3B（核心工作台视图）**：轻量发起面板（Quick Composer / Flow Launcher）、三范围 Diff（Turn / Workspace / `merge-base..HEAD` + Split Diff + 文件树导航）、双栏并排对比视图（Side-by-Side Compare）、一键复制 `< 2 KiB` 精简交接摘要。
5. **Wave 3 · Slice 3C（效率交互与 `v1.3.0` 收口）**：1-click 快捷追问胶囊、全站快捷键（`Cmd/Ctrl+K`、`J/K`、`1-4`、`Esc`）、桌面通知点击直达任务、真实 AGY/DSH 双端 6 皮肤亮暗色对比度验收，随后按 `CONTRIBUTING.md §6` 发版 `v1.3.0`。

**`v1.3` 验收门禁**：`observe` 严格 `<= 8 KiB`、所有 `.mjs <= 600` 有效行、所有新增 UI 部件 `<= 500` 行且 `lineRatchet`/`colorGuard`/`i18nParity`/`lazyInit` 全绿、`npm run sync:ui` 与 `node bin/braid.mjs install` 零漂移、三平台离线 CI 全绿，并完成真实 AGY/DSH 桌面端视觉抽验。

---

## 3. `v1.4`：`braid-flow` 深入演进与内置预设 Flow 矩阵

> 将 `braid-flow` 从“开发者手写脚本能力”升级为“可视化拓扑 + 硬质量门禁 + 开箱即用预设库 + 自然语言建流”的完整编排工作流引擎。

### Wave 1 · Flow 实时拓扑、蓝图目录与工程规范闭环

- **静态 Flow 拓扑扫描器（`src/flow/board-graph.mjs`）+ 专属 Flow Page 实时拓扑图**：
  - 零执行静态词法扫描 `flow.mjs`（按 `(filePath, mtimeMs)` 缓存，轮询绝不执行用户 JS），提取 `agent()` 预设、阶段顺序、`synthesize` 扇出汇聚、`orchestrate` 工人池、`refine` 循环回边，同时原生兼容 `staged` 分段定义；
  - 将 **静态未达阶段骨架 + `.trace.json`（已完成耗时、瓶颈占比与 `pass/revise/blocked` 裁决）+ 实时子任务状态（运行进度、`refine` 轮次与并发工人）** 三源合一渲染为专属 Flow Page，支持点击任意节点钻取子任务详情与瓶颈高亮。
- **静态 Flow 蓝图目录（Flow Catalog）**：侧栏直接列出 `.braid/flows/` 与 `~/.braid/flows/` 的所有工作流（含覆盖标记），未运行时即可预览完整静态拓扑与模型矩阵并一键带参发起。
- **仓库优先落盘与 Blocker 安全评审规范**：升级 `braid-flow` 技能模板——项目级流默认落盘 `<repo>/.braid/flows/<name>/flow.mjs` 并通过路径指针引用 `AGENTS.md` / `REVIEW.md` / `SIMPLIFY.md`；严格区分正确性 `review` 与可选 `simplify`，严禁将耗尽轮次仍未解决的 Review Blocker 静默降级为 `non-blocking`。

### Wave 2 · Flow 引擎核心原语与质量门禁增强

- **并行容错（`allowPartial: true`）与辩论汇聚（`debate`）**：
  - `synthesize()` 及并行原语支持 `allowPartial: true`：当部分模型超时或 API 异常时不再一刀切取消全部兄弟任务，保留显式失败记录并基于其余有效结果继续汇聚；
  - `synthesize(..., { debate: true })` 支持盲评后增加一轮交叉质询反驳再裁决。
- **零重叠切片辅助（`divide`）**：提供 `divideFiles`（按文件无重叠均分给多 Agent）与 `divideDimensions`（按安全/并发/契约/测试真实性等固定维度分工），避免多模型重复挑同一表面问题。
- **声明式质量门禁（`qualityGates`）与写路径白名单（`allowedPaths`）**：
  - 升级 `verify-runner.mjs` 与 `refine`/`staged` 支持多条必过命令门禁（typecheck / lint / test / security），按门禁配置 `retry(退避) | abort | skip`，严格执行「每条命令仅认最新一次执行记录 + 绑定最新代码指纹」；
  - 支持为可写阶段声明 `allowedPaths` 白名单（如 `['src/flow/**', 'tests/flow/**']`），集成/交付前基于 `workspace_delta` 自动拦截越界改动。
- **渐进式传参、先验 Schema 与断点重跑**：
  - `staged` 阶段大产出（超过 `8 KiB`）改为 L0 `manifest.json` + 产物文件路径传参，避免撑爆下游上下文；
  - 结构化结果先校验 Schema 再落终态，校验失败时允许原会话修正重试而非直接判死；
  - 函数式 Flow 支持可选阶段缓存与 `braid flow rerun <flow-id> --stage <stage> --feedback "..."`（带审查意见打回重跑并跳过已完成阶段）；
  - 统一 Harness 并发池与限流退避下沉至 `src/flow/runtime.mjs`，供 `synthesize` / `orchestrate` / `staged` 共享；自动识别精简的 `.braid/brief.md`（`<= 4 KiB`）按指针注入共享项目上下文。

### Wave 3 · 8 套开箱即用预设 Flow 矩阵与自然语言建流

- **升级内置预设流库**（免 `init` 可直接运行，支持 `braid flow init <name>` 复制到项目定制，统一支持 `--quality quick|standard|full` 质量深度开关）：
  1. **`dev`（主力开发）**：`plan(可选审批) → implement → qualityGates → refine(跨家族 review，禁降级 Blocker) → refine(simplify) → deliver`；
  2. **`review`（多维并行审校）**：`divide(dimensions)` 只读并行审计（正确性/边界、并发/安全、精简度、假绿测试核查）→ 去重分级带 `file:line` 汇总；
  3. **`debate`（架构选型 / 疑难会诊）**：`blind → debate → synthesize`（开启 `allowPartial`），输出利弊矩阵与推荐决策；
  4. **`bugfix-tdd`（升级现有模板）**：`diagnose → [审批] → write-failing-test(硬红灯门禁) → fix(硬绿灯门禁) → 跨家族 audit`，根治假绿测试；
  5. **`refactor-wave`（大规模并行重构）**：冻结接口契约 → 冲突感知目录切分（`allowedPaths` + 按需 worktree）→ 统一集成验证；
  6. **`quality-loop`（持续收敛修债）**：状态持久化循环 `诊断 → 修复 → qualityGates` 直到全绿才退出，支持中断续跑与上限止损；
  7. **`research`（深度调研简报）**：多视角并行只读探查 → 输出 `< 4 KiB` 带实证简报（可直存 `.braid/brief.md` 喂给下一步 `dev`）；
  8. **`hotfix`（极速热修）**：最小定位修改 → 定向单测验证 → 单轮只读防扩散核查。
- **预演与自然语言建流**：新增 `braid flow <name> --dry-run`（零 Token 输出拓扑、命中模型与门禁清单），以及 `braid flow generate` / `braid flow improve`（用自然语言生成或迭代 `.braid/flows/<name>/flow.mjs`）。

---

## 4. `v1.5`：难度感知智能选模与自适应自动编排系统

> 在 `v1.4` 稳固的预设流与门禁之上接上透明、可控、保护 Prompt Cache 的“智能路由大脑”。

### Wave 1 · 统一驱动能力表与难度感知路由器（`src/router.mjs`）

- **统一驱动能力声明表（Adapter Capabilities）**：将 5 驱动能力差异（`supportsResume` / `supportsFork` / `supportsEffort` / `supportsThinking` / `contextWindow`）收拢为显式元信息，清理零散硬编码特例，并新增显式 **`braid fork`** 派发模式（从任意历史轮次分叉新探索分支）。
- **三级难度能力矩阵（`L1 Quick / L2 Standard / L3 Deep`）**：
  - **`L1 · Quick`**（检索/快答/单点小改）：低延迟高性价比模型 + `low` effort（如 `dsh/flash`、`grok/fast`、`agy/hydrogen(low)`、`claude/haiku`）；
  - **`L2 · Standard`**（常规功能/单模块重构/单测/常规修 Bug）：主力均衡模型 + `medium/high` effort（如 `codex/sol(medium)`、`claude/sonnet(high)`、`agy/neon(medium)`）；
  - **`L3 · Deep`**（跨模块架构/疑难排障/安全与深度评审）：旗舰强推理模型 + `high/xhigh` effort（如 `agy/neon(xhigh)`、`codex/astra(xhigh)`、`codex/sol(xhigh)`、`claude/opus(high)`）。
- **双模式低延迟路由 + Prompt Cache 边界保护 + 健康断路器**：
  - **0ms 启发式初筛 + 模糊边界可选轻量 LLM 分诊**（1–2s 输出结构化 `{ tier, taskKind, harness, model, effort, suggestedFlow, reason }`）；
  - **卡在阶段边界切模型**：绝不在同一个多轮 `continue` 会话中途盲目换模型击穿 Prompt Cache；
  - **本机目录约束 + 短期健康度断路器 + `excludeModels`**：严格只在已安装启用的 `model-catalog` 内选型，支持全局拉黑不稳定/过贵模型，短窗口连续超时/429/认证失败时自动降级备选 Harness 并在 UI 模型选择器标态；
  - **全白盒可调试**：新增 `braid doctor --models` 一键透视各难度与任务类别命中的模型及 Fallback 链；每次自动选模都在卡片与回执展示选模理由并支持一键手动覆盖。

### Wave 2 · 自适应自动编排（`braid auto`）与动态选模原语

- **自适应编排入口（`braid auto` / `/braid-auto` / MCP `braid_auto`）**：
  - 按分诊难度与意图自动选择最合适流形态，对简单任务零编排税：
    - **L1 轻量任务**：直派单 Agent，零额外轮次；
    - **L2 常规任务**：自动走 `hotfix` / `dev --quality quick|standard`；
    - **L3 复杂/多模块任务**：旗舰模型先做 **Plan / 契约冻结**（可配审批门禁）→ 冲突感知并行 `orchestrate()`（有文件重叠自动 worktree，无重叠共享加速）→ 跨模型家族 `refine(review + simplify)` → `qualityGates` 验收交付；
    - **方案选型/技术调研/纯审计**：自动路由到 `debate` / `research` / `review`。
- **动态选模原语与安全自动升档**：
  - 在 `braid/flow` 中提供 `agent('auto', { role, tier, crossFamilyFrom? })` 与 `route(prompt, opts)`，彻底让 8 套预设流与自定义流摆脱写死过期模型名；
  - **失败自动升档（Escalation on Failure）**：在 `refine` 首轮或门禁失败时，严格结合 `v1.3` 确定性失败分层（对只读任务或明确可安全修复状态），自动升档至更强模型/Effort 并优先切入 `debug → fix` 闭环，避免在弱模型上死磕。

---

## 5. 穿插清理的运维与质量项（随版本顺手收口）

1. **打通 npmjs 自动发包（仍未发布）**：截至 2026-12-08，`@ricardozengg/braid` 在公共 registry 上仍为 404。`.github/workflows/release.yml` 已内置 `npm publish --access public`（预发布版本走 `--tag next`），未配置 `NPM_TOKEN` 时跳过并在 job summary 明示、GitHub Release 照常发布。待配置 `NPM_TOKEN`（或 npm OIDC Trusted Publishing）后跑一次 `workflow_dispatch` 验证 `npm install -g @ricardozengg/braid` 开箱即用。
2. **升级 GitHub Actions 运行时**：测试矩阵已统一为 Node 22（活跃 LTS），`actions/checkout` 与 `actions/setup-node` 仍为 `v4`，需再升主版本以消除 Node 20 运行时弃用告警。
3. **设置页多宿主一键同步与诊断懒加载**：在设置页提供一键检测并同步 5 端宿主机插件/技能（可视化触发 `braid install` 预览与执行），同时将 `doctor` 与模型目录探测改为异步懒加载，消除进入设置页卡顿。
4. **`v1.3.0` 发版收口策略（取代原 `v1.2.1` 建议）**：由于 `main` 已落地 `v1.3` Wave 1（新增 CLI `--fail-fast`、MCP `braid_wait.fail_fast`、`callbacks`/`dshReportReinject` 配置与前端遥测 UI，属 minor 级能力扩展），不再单独回切 `v1.2.1` patch；待 Wave 2 与 Wave 3 收口（或按需先切 `v1.3.0-rc.1` 预发布）后，统一执行 `npm run sync:ui`、`node bin/braid.mjs install`、9 处版本号升级、`npm run lint` / `format:check`、全量离线测试（`node tests/run.mjs --test-concurrency=4`）与真实 AGY/DSH 双端亮暗色视觉抽验，再由 `.github/workflows/release.yml` 跑三平台矩阵发布 `v1.3.0`。

---

## 6. 降级移出主线的低优先项（Backlog · 仅强场景时重启）

以下旧规划项经重评移出主线，不占用 `v1.2 – v1.5` 研发预算：

- 独立用量账本与派发前美元预算硬暂停（原生 CLI 订阅制/计费口径不一，精准成本覆盖率偏低）；
- 跨项目全局 Needs You 收件箱（优先把当前工作区会话与状态监控做深）；
- Worktree 自动合并 / 复杂合并指引（继续交由宿主 IDE 与 Git 原生流程）；
- 自定义 `.braid/redact.json` 脱敏规则（内置脱敏已满足通用场景）；
- 横向接入更多原生 CLI（`opencode` / `pi` 等，先将现有 5 端稳定性、速度与编排做透）；
- 无中心 SSH/Tailscale 跨机委派与 GitHub PR 评论自动联动（远期需求驱动实验）。

---

## 7. 长期坚持的架构护栏（Non-Goals）

无论迭代到哪个版本，Braid 始终坚持以下底线，避免演变为臃肿的重型平台：

1. **绝不引入运行时依赖**：保持纯 ESM（`Node >= 20.6`）与零 `dependencies`，不引入本地数据库守护进程、系统托盘常驻服务、侵入式 CLI Hook 注入或重型前端构建链（压缩/词法解析/语法高亮/Keyed DOM Patcher 均保持轻量原生实现）。
2. **绝不做 API 反代或凭据托管**：始终调用本机已认证的官方原生 CLI，完整保留各家 `Model × Harness` 原生工具链能力。
3. **坚持渐进式披露与诚实白盒**：主会话上下文保持克制，`observe` 始终维持 `<= 8 KiB`，完整日志与轨迹始终存放在仓库外的 `~/.braid/trajectories/`；路由与编排决策始终白盒透明、可解释、可覆盖。
4. **坚持硬工程门禁与前后端统一反膨胀纪律**：所有 `.mjs` 模块保持 `<= 600` 有效行、函数 `<= 120` 行、圈复杂度 `<= 20`、零循环依赖；前端坚持 `lineRatchet` / `colorGuard` / `i18nParity` 护栏，每次 UI 变更后执行 `npm run sync:ui` 保持 AGY/DSH 双端一致与三平台全离线 CI 通过。
