# Braid 后续演进路线图（Roadmap）

> 本文档记录 **Braid** 在 `v1.0.0` / `v1.2.0` / `v1.3.0` 之后的演进状态与分阶段版本规划（最后同步：2026-12-14，**`v1.3.0` / `v1.4.0` / `v1.4.1` / `v1.4.4` 均已发布**，其中 `v1.4.4` 合并并取代未发布的 `v1.4.2` / `v1.4.3` 标签，主线暂停于 `v1.5` 暂不立项）。
>
> 本版路线图已根据 **实测与源码联合审查（Antigravity + Codex）** 全面收束：**移除过度膨胀的新视图、重型 Flow 平台与黑盒自动路由承诺**（全部退回 Backlog），聚焦「**把已有功能、底层核心逻辑、Windows 委派体验与页面交互细节打磨扎实**」，当前仅规划 `v1.3` 与 `v1.4` 两个务实主线小版本（`v1.5` 暂不立项）：

| 版本       | 核心主题                                                             | 关键交付与验收标尺                                                                                                                                                                                                            |
| :--------- | :------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`v1.2`** | **性能瘦身与极速响应（✅ 已发布）**                                  | CLI 懒加载、只读 MCP 进程内直调（`< 15ms`）、MCP Schema 瘦身、事件驱动等待、UI 拆模块 + 护栏三件套 + Keyed 增量渲染（零闪烁）                                                                                                 |
| **`v1.3`** | **底层纠偏、Git Bash、无墙钟默认与看门狗收口（✅ 已发布 `v1.3.0`）** | 细粒度状态机与上下文水位条（W1）；P0 正确性修复与 Windows 默认 Git Bash（W2）；1M DSH 窗口/ETag 304/贴底滚动/草稿续问/UI 抛光（3A）；执行时限默认 `none` 与等待解耦（3B）；活性分层与轻量 `StuckDetector`（3C）与联合终审发版 |
| **`v1.4`** | **底层契约稳固、多工作区稳态与现有 Flow 深化（✅ 已发布 `v1.4.0`）** | 五驱动手动派发/诊断契约与清晰 `install` 回执、现有 `pr-review`/`bugfix-tdd` 与 `staged`/`synthesize` 失败可恢复性、多工作区限并发刷新与按需高频小增强                                                                         |
| **`v1.5`** | **暂不立项**                                                         | 不提前承诺重型新平台功能；待 `v1.3`/`v1.4` 打磨完成且日常真实工作流反复暴露同一缺口后，再从 Backlog 单项立项                                                                                                                  |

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

### 已发布轨道基线 · `v1.3.0` ✅（2026-12-09 · 底层纠偏、Git Bash、无墙钟默认与看门狗收口）

> `v1.2.0` 之后的全部主干增量（`35a3561` → `1676623`）已完成交付并经 **Antigravity + Codex (`group/gpt-6.2-astra` · `high`)** 联合终审（6 P1 + 1 P2 全部修复并补测），`dsh/client.js` 守在 `571,143 B`（棘轮 `571,150 B`，严格低于 15% 瘦身红线 `571,200 B`），详细发行说明见 [`docs/releases/v1.3.0.md`](releases/v1.3.0.md)。
>
> - **Wave 1 / 2 / 3 完整交付**：详见下方 `§2 · v1.3`。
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

## 2. `v1.3`：底层纠偏、Git Bash、无墙钟默认与看门狗收口 ✅（已完成）

> 目标：**“看得准、接得住、继续做、不误杀”**——已全部完成 Wave 1、Wave 2、Wave 3（Slice 3A / 3B / 3C）与 Codex 联合终审收口（`35a3561` → `1676623`）。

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

### Wave 2 · P0 正确性纠偏、Windows Git Bash 默认执行与运行时稳态（✅ 已完成 · `8462ace` / `4976c48`）

- **P0 · 跨工作区清理配置隔离（`src/host-session-sync.mjs`）**：全局扫描（`allWorkspaces: true`）不得只查发起方工作区配置；改为按**每个目标轨迹各自读取 `pruneDeletedHostSessions`**，配置读取异常或来源不明一律保守跳过，彻底杜绝“仓库 A 开启清理时误删仓库 B（含已归档）历史”。
- **P0 · Diff 假新增修复与预览口径标注（`src/job-manage.mjs` / `src/ui/parts/diff-review.js`）**：`appendUntrackedDiffChunks` 仅允许对**真实未跟踪（untracked）文件**合成 `new file` 补丁，修复“任务曾修改后恢复原状的已跟踪文件被显示成整篇新增”的误导问题；补齐二进制、候选截断与基线失效提示，并在历史轮次无独立快照时显式标明「当前工作区预览」。
- **P0 · `staged` Flow 并发恢复双父 Worker 防护（`src/flow/staged-runner.mjs` / `src/flow/checkpoint.mjs`）**：改为在状态锁内先认领唯一恢复代次（`execution_seq`）再 `spawn` 父 worker，旧代次禁止覆盖新状态，防止重复点击审批或并发恢复拉起两个父 worker。
- **P0/P1 · Windows 委托任务默认底层使用 Git Bash（避免落回 PowerShell）**：
  - 新增轻量探测模块 `src/win-shell.mjs`（仅 `win32` 生效，macOS/Linux 零影响；找不到 Git Bash 时安全回退；支持 `BRAID_GIT_BASH` 指定路径或 `BRAID_WINDOWS_SHELL=default` 关闭）：按 `BRAID_GIT_BASH` → `CLAUDE_CODE_GIT_BASH_PATH` → 现存 bash `SHELL` → `where git` 同级 `bin/bash.exe` & `usr/bin/bash.exe` → 常见安装路径自动探测；
  - **全委派路径环境注入**：`src/job-worker.mjs`（覆盖 `send`/`continue`/`handoff`/`restart`/`flow`）与 `src/commands/dispatch.mjs`（前台 `ask`）自动注入 `SHELL=<git-bash>`（当未设或指向 PowerShell/cmd 时）、`CLAUDE_CODE_GIT_BASH_PATH`、`BRAID_GIT_BASH` 并将 Git `bin`/`usr/bin` 去重追加至 `PATH` 末尾；
  - **委派信封显式约束**：`src/envelope.mjs` 在 Windows 且非 `--raw` 首次委派时加入一行极简约定，明确要求通过 Git Bash（POSIX 语法）执行命令、不要使用 PowerShell（除非任务明确依赖 Windows 专有 API）；
  - **Braid 自身壳命令对齐**：`src/verify-runner.mjs`（`--verify`）与 `src/job-callbacks.mjs`（本地终态回调）在 Windows 下使用探测到的 Git Bash 替代默认 `cmd.exe`（`shell: resolveShellOption()`）。
  - _明确边界_：`src/process-tree.mjs` 中查询 Win32 `ParentProcessId`/`CreationDate` 的进程表探针不属于委派任务执行，保持原状不破坏子孙进程精准清理；不篡改各 CLI 用户私有配置或向 `codex` 注入未验证 `-c` 未知键。
- **P1 · Monorepo 子目录锚点、`batch-wait` 快照一致与 Windows 测试稳态**：
  - `src/commands/dispatch.mjs` 与 `src/flow/staged-runner.mjs` 在 Monorepo 子目录使用 `--worktree` 时保留相对子目录工作路径，并统一 `continue` 与 `handoff` 在记录目录失效时的明确提示；
  - `src/batch-wait.mjs` 改为从最后一次状态快照生成超时摘要，早退提示区分“先处理审批”与“仅继续等待剩余 pending IDs”；
  - 生命周期测试（如 `tests/runtime/core.test.mjs` 的 Codex 用例）改用可控就绪/结束信号替代固定时间窗撞运气，消除 Windows 并发下的假超时。

### Wave 3 · 流式阅读、UI 抛光、执行时限解耦与看门狗（✅ 已完成 · `782c1a5` → `b8b8a05`）

- **Slice 3A · 流式阅读、草稿续问、工具卡与线上实测修复（✅ 已完成 · `782c1a5`）**：
  - DeepSeek V4/V4.1 上下文窗口校准至 `1_048_576`（1M）、`src/board-cache.mjs` 移除 `elapsed_ms` 恢复运行中任务 `304 / not_modified`、修复 Codex 非零退出码被 `aggregated_output` 吞掉、修复增量 Timeline 跨分片 `tool.id` 重复裸行与计数倒退；
  - 顶栏分段页签高对比度与左侧长模型名防挤压截断、详情侧栏权限模式中文化/精简模型名/补齐 `cached_tokens` 缓存命中行/消除主区与侧栏重复上下文卡片/运行中隐藏无效转交按钮、触及文件裁剪工作区前缀为相对路径并解析 `M`/`??` 徽标点击直跳 Diff；
  - 运行态 Sticky Auto-Scroll + 浮动「↓ 回到最新」、运行中可起草追问草稿（终态手动发送）、超 24 行长代码块折叠、远端 Workspace 瞬态刷新保活不弹跳选中。
- **Slice 3B · 执行时限与等待解耦（P0 · Antigravity + Codex 联合审查定稿）**：
  - **后台 `send` 默认改为 `none`（不设墙钟硬杀）**：仅接受 `'none'` 或合法正时长（保留 `120m` 有限值上限，拒绝 `0`/`unlimited`），显式 `--timeout 30m` 仍严格到期停止；前台 `ask`（`2m`）与外层 `flow` 总预算（`120m`）保持有限时长不放开 `none`；
  - **最终协议事件后短收尾宽限（`POST_COMPLETION_GRACE_MS`）**：5 驱动识别本次回合的最终完成事件后，若子进程挂着不退出，启动短宽限（默认 15s）强制清理进程树并带 cleanup warning 交付完整答复（绝不把失败或取消洗成 `done`）；AGY 在 `none` 模式下省略 `--print-timeout`（利用其原生 `0s` 无限制默认）；
  - **执行与等待彻底解耦**：`send/continue/restart/handoff --wait` 在 worker=`none` 时使用 `20m` 单次等待窗口（与 MCP `braid_wait` 一致），到期返回 `exit 2` 与 job ID 但**绝不杀死后台 worker**；有限 worker 保留原有 `timeout + 30s` 宽限；独立 `braid wait` 维持 `100s` 并拒绝 `none`；`orchestrate` 不再生成无效 `wait --timeout none`；
  - **配置校验、诊断与 UI/模板对齐**：`config-patch.mjs` 统一按 send/ask 规则校验超时；`job-diagnostics.mjs` 不再对已封顶/原生超时/`none` 盲目建议翻倍；设置页、恢复卡片文案、MCP 工具描述与宿主机技能模板同步 `none` 语义。
- **Slice 3C · 活性分层与轻量 `StuckDetector`（P1 · 只告警、默认不硬杀）**：
  - 区分「传输活性（重连/保活）」与「有效进展（工具完成/文件改动/阶段推进）」，重连尝试不掩盖无进展静默；保持长工具 `10m` / 普通 `3m` 静默告警，不伪造心跳、不误杀长测试；
  - 内存维护最近 12 条已完成工具调用的 `(工具名 + 参数摘要 + 结果/错误摘要)` 有界指纹窗：同 action+error 连续 3 次、同 action+result 4 次或 `ABABAB` 交替 6 次时标 `stuck` 并单次提醒主会话与 UI（带查看/停止入口），任一有效进展自动解除；默认不自动硬杀写任务。
- **Slice 3D · AGY / DSH 真机验收与 `v1.3.0` 发版收口**：
  - 在真实 Antigravity 与 DSH 桌面端完成全部 6 套皮肤亮暗色对比度、输入法（IME）组合、弹层焦点与长输出滚动抽验；
  - **可选 P2（不阻塞 `v1.3.0`，受包体余量约束，可滑入 `v1.3.1`）**：Handoff 同步手选目标模型与 Effort（后端已支持）、一键复制 `< 2 KiB` 精简交接摘要（保留验证失败/未验证与待决项）、无标题/`__cli__` 父会话本地自定义备注标题；
  - 按 `CONTRIBUTING.md §6` 完成 9 处版本号升级至 `1.3.0`、`npm run sync:ui`、`node bin/braid.mjs install`、全量离线测试与发版。

### `v1.3` 推进切片与验收门禁

1. **Slice 2A（✅ `8462ace`）**：P0 正确性红线 + Windows Git Bash 默认执行。
2. **Slice 2B（✅ `4976c48`）**：Monorepo `--worktree` 子目录锚点、`continue`/`handoff` 缺目录一致、`batch-wait` 快照与早退提示修正、Windows 生命周期测试可控就绪信号。
3. **Slice 3A（✅ `782c1a5`）**：1M DSH 上下文校准、ETag 304 修复、增量合并修复、阅读/草稿/工具卡/截图体验抛光。
4. **Slice 3B（✅ `406d7cf` / `80268a7`）**：P0 执行时限默认 `none`、最终协议事件后短收尾宽限、执行与 `--wait` 解耦（`none` 单次等待 `20m`）、配置校验/诊断/UI/MCP/模板对齐。
5. **Slice 3C（✅ `81d7c3a`）**：P1 传输活性 vs 有效进展分层 + 内存 12 步 `StuckDetector`（只告警不硬杀，带主会话/UI 提醒）。
6. **Slice 3D（✅ `b8b8a05` + `v1.3.0` 发版）**：Antigravity + Codex 联合终审（6 P1 + 1 P2 全部修复并补测）、9 处版本号升级至 `1.3.0` 与发版收口。

**`v1.3` 验收门禁**：`observe` 严格 `<= 8 KiB`、所有 `.mjs <= 600` 有效行、所有新增 UI 部件 `<= 500` 行且 `lineRatchet`/`colorGuard`/`i18nParity`/`lazyInit` 全绿、**`dsh/client.js` 严守 `<= 571,200 B`（15% 瘦身红线，当前 `570,904 B`，棘轮 `571,100 B`）**、`npm run sync:ui` 与 `node bin/braid.mjs install` 零漂移、三平台离线 CI 全绿，并完成真实 AGY/DSH 桌面端抽验。

---

## 3. `v1.4`：极简渐进披露交互、底层契约稳固与现有 Flow 深化（✅ 已发布 `v1.4.0`，`b3ab760`）

> **已完成并发布**：tag `v1.4.0` → `b3ab760`（2026-12-10），`dsh/client.js` `578,069 B`，597 项离线测试 594 通过 / 0 失败 / 3 跳过，Codex 终审 4 项真实缺口修复。以下 Slice 文本保留为交付记录。

> 不造重型新平台、不提前堆新原语数量，先释放前端包体余量并把上下文/会话统计升级为 **Antigravity 风格双胶囊 + 详情 Popover**，再把**五驱动手动派发与诊断体验、现有两套 Flow 模板与 4 原语/`staged` 的失败可恢复性、多工作区刷新开销**彻底磨透。
>
> **可执行详细开发文档（可直接派发给其他 Coding Agent 逐切片落地）**：[`docs/v1.4-dev-spec.md`](v1.4-dev-spec.md)

### Slice 4A · `dsh/client.js` 体积回血 + Antigravity 风格双胶囊与详情 Popover

- **`dsh/client.js` 体积回血（目标释放 ≥ 12 KB）**：当前包体 `571,139 / 571,200 B`（余量仅 61 B），其中 `dsh/client-bridge.js`（`30,981 B`）尚未走词法安全注释/空白压缩；扩展 `src/ui/sync-dsh-client.mjs`（保留宿主单测字符串契约）并清理前端冗余重复声明，同步下调 `RATCHET`，为后续 UI 打磨腾出健康空间。
- **Antigravity 风格双胶囊 + 详情 Popover（渐进披露，去堆砌）**：
  - 默认态把 Inspector 侧栏/主区原本摊平堆叠的「用量与轨迹」表格与进度条收拢为 **2 枚紧凑胶囊**（`◔ 18.5%` 上下文环形胶囊 + `36 步 · 98% 缓存` 会话统计胶囊），默认零视觉压迫；
  - 点击/悬停展开 **「上下文窗口」Popover**：已使用占比 + `used / limit` + 分段色条（🟣 缓存复用上下文 / 🟠 本步新增输入 / ⬜ 剩余空间）+ 高水位（`>= 80%` 且已收敛）内联「转交其他代理」入口；
  - 点击/悬停展开 **「会话统计」Popover**：轮次 / 工具步数 / 思考步数、完整模型名与强度、Token 明细与缓存命中率、参考费用（复用 `usage-ledger` 定价，无定价诚实省略）、以及从 `events.jsonl` 真实时间戳计算的 **工具用时 vs 模型用时**（绝不编造内部 Prompt 分段或虚假 TTFT）。
- **卡片过程态语义胶囊重构 + 右侧「待处理 N」点击跳转 + `usage-ledger` 归一化修复**：
  - 重构 `src/ui/parts/telemetry-strip.js` 卡片副胶囊：严格区分大状态（`进行中`/`已完成`/`待处理`）与会话执行过程态（`初始化中`/`思考中`/`查阅代码中`/`编辑代码中`/`执行命令中`/`运行测试中`/`输出中`/`重连中`/`等待确认`/`疑似停滞`/`疑似循环`），彻底移除 `运行 job_output · {"job_id":...}` 这类原始工具名与 JSON 参数噪声（原始详情仅保留在悬停 `title` 与展开时间线）；
  - `src/ui/parts/board-list.js` 补齐 `onClickNeedsYou` 回调，点击右侧「待处理 N」可筛选/定位到对应任务卡片；
  - 修复 `src/usage-ledger.mjs` `normalizeJobUsage` 漏读 `cached_tokens` / `cacheReadTokens` / `inputTokens` / `outputTokens` 的统计偏差。

### Slice 4B · 五驱动显式能力/配置来源契约、清晰 `install` 回执与设置页探测反馈

- **显式驱动能力与配置来源透视**：收拢 5 驱动的原生 resume 限制、合法 Effort、模型上下文窗口与配置分层来源（`legacy / global / trajectory / workspace / explicit`），由现有驱动契约校验，直接服务手动选模、`braid doctor` 与 Handoff，避免重复维护多份事实表。
- **清晰透明的 `install` 回执**：统一区分「文件已准备 / 宿主注册成功 / 需手动执行命令 / 注册失败」，消除 `install --host all` 对 DSH 默认不注册及 Claude/Grok 手动步骤在台账中含糊标成 `installedAt` 的误解，直接打印对应宿主的下一步可执行命令。
- **设置页探测状态与失败反馈**：保留现有首绘与懒加载路径，把被静默忽略的设置读取与单模型后台探测异常显式呈现为「缓存可用 / 探测中 / 失败可重试」，诊断操作锚定当前选中 workspace 并消除同步阻塞探测。
- **主会话监听与裁决子会话选项/方案确认（Parent-as-Decision-Maker）**：支持 `waiting_approval`、结构化 `<braid-decision>` 与中途 `stuck_notice`/`stalled` 触发 `braid wait` 立即早退唤醒主会话；在信封与宿主机技能模板固化「技术/授权内决策由主会话直接选择并 `continue`/`approve` 续跑，仅越界/高风险才升级给用户」的闭环协议；同步修正 Windows `KILL_ON_JOB_CLOSE` 下 `send --wait`（`timeout=none`）20m 提前退出误杀子 worker 的边界问题。

### Slice 4C · 现有 Flow 失败可恢复深化、模块拆解与多工作区限并发刷新

- **模块拆分债清理（先拆后改）**：`src/commands/flow.mjs` 已达 `569/600` 有效行、`src/ui/parts/inspector-banners.js` 已达 `499/500` 行，在新增 Flow/Banner 能力前先做轻量职责拆解。
- **缺失/损坏产物显式报错与受控 Schema 修正**：区分有效 JSON `null`、文件缺失与 JSON 解析失败（不再让 `staged` 下游带着假 `null` 继续派发）；为 `staged` 补齐受控 Schema 自修能力（与 `agent` 对齐），并在大产物场景按有界摘要 + 文件路径指针传参。
- **必过验证与审查 Blocker 收口**：保留普通 job 的既有退出契约，在现有 `pr-review` 与 `bugfix-tdd` 模板及技能示例中明确区分「必过验证」「正确性 review」与「可选 simplify」，禁止验证失败或 `refine` 耗尽轮次仍 `revise` 时静默顺滑进入交付步骤；失败 trace 清晰标出阶段、任务、job ID 与可执行恢复动作。
- **`synthesize()` 有界扇出与显式部分成功**：为只读汇聚提供有界并发上限与可选 `allowPartial: true`（默认保持现有严格失败语义），部分分析员异常时在汇总上下文中明示缺席者与原因，避免一刀切报废其余已完成分析。
- **多工作区刷新限并发与按需 P2**：降低多工作区全量刷新请求放大，结合 SSE 断流恢复与隐藏页切回场景验收请求数、选中项与滚动位置稳定性；按需评估 Handoff 手选模型/Effort、`< 2 KiB` 精简交接摘要、无标题/`__cli__` 父会话自定义备注标题、分支基线 Diff（`merge-base..HEAD`）。

**`v1.4` 推进顺序**：`Slice 4A`（包体回血 + 双胶囊/Popover + 侧栏跳转 + ledger 修复）→ `Slice 4B`（驱动契约 + `install` 四态回执 + 设置页探测反馈）→ `Slice 4C`（`flow.mjs`/`inspector-banners.js` 拆解 + 现有 Flow 失败可恢复 + `synthesize` 有界部分成功 + 多工作区限并发）。

### `v1.4.1` 维护版本（✅ 已发布）

- **按宿主隔离的侧边栏与工作台**：`normalizeHostId()` 统一 `antigravity` / `deepseek-harness` / `claude-code` / `codex-cli` / `grok-cli` 别名，`isJobVisibleToHost()` 在 `listWorkspaceBoard()` 与 `listAllTrajectories()` 中按当前宿主过滤共享工作区的任务、计数与 ETag；仅属于另一宿主的轨迹不再出现在侧边栏与设置页，空轨迹仍可清理，`deleteTrajectoryById` 保留全量状态 `409` 保护。
- **`PATH` 优先的目标二进制发现（`ENV > PATH > targets.json > fallback`）**：`resolveTargetBinary()` 优先命中 `PATH`，升级后的 CLI 或变更的 `PATH` 立即生效，不再被 `~/.braid/targets.json` 旧路径固定；`targets.json` 继续作为剥离 `PATH` 的 GUI/MCP/detached 宿主回退，`braid install` 仍会刷新固定路径。
- **Inspector 与多工作区可靠性**：删除动作检查 `res.deleted` 并提示 `skipped_running`/错误；同 ID 跨轨迹切换重置状态并以 `activeTrajectoryId()` 丢弃过期详情请求；已加载的空 Prompt 回退显示 `job.id`。
- **测试隔离与稳态**：`staged-artifact-and-repair.test.mjs` 将 `BRAID_HOME` / `BRAID_CONFIG_DIR` 隔离到临时目录（不再写入 `~/.braid/`），`6d06687` 在收尾前先收敛 blocked flow，消除 Linux `ENOTEMPTY` 抖动。

### `v1.4.2` 维护版本（未发布，已并入 `v1.4.4`）

- **Inspector 右侧指标浮层裁切修复**：移除 `.braid-metrics-anchor` 的 `position: relative` 与 `.braid-metric-popover.is-stats` 的左向偏移，并将 `.braid-ins-aside .braid-metric-popover` 改为与卡片内容齐平（`right: 0; width: auto; max-width: 100%`），彻底消除窄侧栏下浮层左侧被 `overflow-y: auto` 裁切的问题，同步更新 `dsh/client.js`（`578,719 B`）并补齐回归测试。

### `v1.4.3` 维护版本（未发布，已并入 `v1.4.4`）

- **循环检测精度与弹窗切轮修复**：`observation.mjs` 与 `dsh`/`claude`/`grok` 驱动保留 `tool_call` 输入并在 `tool_result` 关联，`stuck-detector.mjs` 改用完整规范化 SHA-256 指纹消除长路径分页读/交替编辑误报；`inspector-modal.js` 补齐 `onSelectJobId`/`resolveJob` 实现弹窗内原地切换历史轮次，轮次圆点改走 `statusTone()` 修复异常轮显绿。
- **官方原生遥测与 Powertools 风格指标面板**：新增 `codex-rollout.mjs`（直读官方 `token_count` 与 `model_context_window`）、`agy-session-db.mjs`（零依赖 `node:sqlite` + protobuf 读取官方窗口上限、上下文分类与 `ttftMs`/`streamingMs`）及 `pricing.mjs`，补齐 DSH `step_end` 持久化、`braid_ts` 到达时间戳与历史 `events.jsonl` 回填；新增 `inspector-metrics-chart.js` 双曲线 SVG 趋势图、多轮汇总、底部向上弹层与 `aside`/`footer` 槽位隔离（`dsh/client.js` `594,557 B`）。

### `v1.4.4` 维护版本（✅ 已发布，整合 `v1.4.2` + `v1.4.3`）

- **macOS SSE 首任务目录监听加固**：`src/sidecar/sse.mjs` 新增基于 `dev:ino:birthtimeNs` 目录身份的 `createReleasedDirSet()`（保证 Windows `releaseDirWatcher` 期间不误重挂句柄，同时目录删除重建后自动解除屏蔽）及 `250ms` 轻量 unref `pendingDirs` 对账轮询（仅在存在未挂监听目录时运行），彻底消除 macOS FSEvents 启动阶段丢弃 `<1ms` 建目录事件导致的 SSE 失聪与 CI 超时，并补齐回归测试。
- **消除 5 天自动清理测试时间炸弹**：将 `tests/hosts/v2-sessions-and-palettes.test.mjs` 与 `tests/runtime/official-telemetry.test.mjs` 中进入 `updateState()` 的固定历史时间戳改为相对当前的动态近期时间戳，避免跨过 `maxRetainedDays = 5` 窗口后被自动清理导致三端测试失败。

---

## 4. `v1.5`：暂不立项

> 在 `v1.3` 与 `v1.4` 将已有底层逻辑、五端宿主体验、页面交互细节与现有 Flow 稳定性全部磨透之前，**不预设 `v1.5` 版本承诺**。所有重型新平台构想统一沉淀在下方 Backlog，待真实高频使用反复暴露同一缺口后，再单项评估投入产出比立项。

---

## 5. 穿插清理的运维与质量项（随版本顺手收口）

1. **打通 npmjs 自动发包（仍未发布）**：截至 2026-12-10，`@ricardozengg/braid` 在公共 registry 上仍为 404。`.github/workflows/release.yml` 已内置 `npm publish --access public`（预发布版本走 `--tag next`），未配置 `NPM_TOKEN` 时跳过并在 job summary 明示、GitHub Release 照常发布。待配置 `NPM_TOKEN`（或 npm OIDC Trusted Publishing）后跑一次 `workflow_dispatch` 验证 `npm install -g @ricardozengg/braid` 开箱即用。
2. **升级 GitHub Actions 运行时**：测试矩阵已统一为 Node 22（活跃 LTS），`actions/checkout` 与 `actions/setup-node` 仍为 `v4`，需再升主版本以消除 Node 20 运行时弃用告警。
3. **`v1.3.0` / `v1.4.0` CI 护航与节奏（✅ 已完成）**：三平台矩阵已分别全绿发布 `v1.3.0`（`5944666`）与 `v1.4.0`（`b3ab760`）；`Slice 4C` 已为 `dsh/client.js`（`578,069 B`，棘轮 `579,569`）与 `src/commands/flow.mjs`（拆为 365 + `flow-inspect.mjs` 217）释放健康余量。

---

## 6. 降级移出主线的低优先与远期探索项（Backlog · 仅强场景时单项重启）

以下旧规划项经复盘移出 `v1.3 – v1.4` 主线，避免过早平台化、破坏包体棘轮或引入不可控复杂度：

- **工作台重型新视图与装饰性阅读功能**：Quick Composer / Flow Launcher 发起面板、双栏并排 Compare 视图、三范围 Split Diff + 文件树导航、全线程 `1 → N` 长文连续渲染、6 语言零依赖语法高亮 + 全量行号 + 长回复 TOC + 任意 `file:line` 胶囊、持久化 `1–N` 自动续问派发队列、全站大面积快捷键 / 快捷追问胶囊 / 桌面通知深链。
- **重型 Flow 平台与自然语言建流（原旧 `v1.4`）**：函数式 JS 静态词法拓扑扫描与三源实时 Flow Page、独立 Flow Catalog 目录、8 套预设流矩阵与统一 `quick|standard|full` 开关、`debate` / `divide*` / `allowedPaths`（事后检查≠执行时写隔离）/ 自动注入 `.braid/brief.md` / 函数级阶段缓存与 `rerun`、`braid flow generate` / `improve` 与函数式全拓扑 `dry-run`（仅声明式 `staged` 校验可单独考虑）。
- **智能自动选模与自适应编排（原旧 `v1.5`）**：`L1/L2/L3` 难度路由器、LLM 分诊、自动 fallback/失败自动升档、`agent('auto')` / `route()` 与 `braid auto` 三端入口、历史轮次 `braid fork`（需单独论证）。
- **其他低边际收益外围项**：独立用量账本与派发前美元预算硬暂停、跨项目全局 Needs You 收件箱、Worktree 自动合并指引、自定义 `.braid/redact.json` 脱敏规则、横向接入更多原生 CLI（`opencode` / `pi` 等）、无中心 SSH/Tailscale 跨机委派与 GitHub PR 评论自动联动。

---

## 7. 长期坚持的架构护栏（Non-Goals）

无论迭代到哪个版本，Braid 始终坚持以下底线，避免演变为臃肿的重型平台：

1. **绝不引入运行时依赖**：保持纯 ESM（`Node >= 20.6`）与零 `dependencies`，不引入本地数据库守护进程、系统托盘常驻服务、侵入式 CLI Hook 注入或重型前端构建链（压缩/词法解析/语法高亮/Keyed DOM Patcher 均保持轻量原生实现）。
2. **绝不做 API 反代或凭据托管**：始终调用本机已认证的官方原生 CLI，完整保留各家 `Model × Harness` 原生工具链能力。
3. **坚持渐进式披露与诚实白盒**：主会话上下文保持克制，`observe` 始终维持 `<= 8 KiB`，完整日志与轨迹始终存放在仓库外的 `~/.braid/trajectories/`；路由与编排决策始终白盒透明、可解释、可覆盖。
4. **坚持硬工程门禁与前后端统一反膨胀纪律**：所有 `.mjs` 模块保持 `<= 600` 有效行、函数 `<= 120` 行、圈复杂度 `<= 20`、零循环依赖；前端坚持 `lineRatchet` / `colorGuard` / `i18nParity` 护栏，每次 UI 变更后执行 `npm run sync:ui` 保持 AGY/DSH 双端一致与三平台全离线 CI 通过。
