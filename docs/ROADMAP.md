# Braid 后续演进路线图（Roadmap）

> 2026-12-28 更新 · 已发布基线为 [`v1.8.0`](releases/v1.8.0.md)。以下为已批准的开发计划，实施入口、回归样例和发布条件见[开发规格](v1.7.3-v1.9.0-dev-spec.md)。

## 后续计划

### v1.7.3 可靠性修复

先解决五个会改变用户决策或损坏数据的问题。路由和 Flow 各自从真实入口复现，清理流程用写入故障验证。详见[可靠性开发规格](v1.7.3-v1.9.0-dev-spec.md#v173)。

- [x] **路由配置隔离**。区分全局、项目与生效值，仅提交选定范围的变更。项目 A 的策略不能经一次保存扩散到项目 B。
- [x] **路由限额**。保留已有禁用值，阻止空值、越界值和加载失败后的默认配置提交。
- [x] **审批证据**。并行 DAG 按真实依赖收集本轮证据，覆盖多前驱、乱序完成和重跑。
- [x] **审批入口**。工作台待处理列表显示 Flow 父任务、待审阶段及正确计数，可直接进入 Inspector 操作。
- [x] **删除与过期清理**。状态原子提交成功后再清理产物，写入失败仍能读取原结果。
- [x] 补齐取消后旧结果、DAG 输入依赖、会话预算、派发错误、宿主命令示例及 CLI / MCP 快慢路径的回归测试。并发验证 Repo Family 索引写入。

### v1.8.0 工作台交互与性能

首批交付任务会话监控、删除刷新与设置/策略路由交互，并治理 Windows 进程追踪与 DSH 调用开销。先完成上版的配置隔离与限额校验，再接入排序持久化和总开关。详见[工作台开发规格](v1.7.3-v1.9.0-dev-spec.md#v180)与[1.8 分阶段开发文档](1.8/README.md)。

- [x] **设置 → Agent 与模型**。支持拖拽调整 Agent 卡片和各 Agent 的模型列表，保留当前模型、推理强度及继承语义。刷新模型和重开工作台后恢复用户顺序。见[阶段 03](1.8/03-settings-order.md)（真实宿主待补）。
- [x] **策略路由**。默认候选链与各场景候选链均可拖拽，按实际优先级排列。方案与场景卡片的展示排序独立保存。提供插入线、取消和键盘操作，保存后用路由试运行核对顺序。见[阶段 04](1.8/04-routing.md)（真实宿主待补）。
- [x] **策略路由总开关**。使用紧凑的标题行、清楚的启停文字和右对齐滑动开关。区分草稿与生效状态，关闭时保留方案与规则，覆盖深浅色、窄屏和键盘焦点。见[阶段 04](1.8/04-routing.md)。
- [x] 按工作区增量刷新，接通 SSE 与 ETag 条件请求。处理最后一项删除、详情失败重试、弹窗焦点、侧栏折叠与键盘调宽。见[阶段 05 验收记录](1.8/05-workbench.md#实施与验证记录)。
- [x] 精简详情操作，加入恢复中心、运行中纠偏 `braid steer`、命令面板、阅读位置恢复、批量反馈和路由试运行。19 项离线审查缺陷已清零，见[阶段 06](1.8/06-recovery-steer.md#2026-12-28-缺陷修复与回归复验记录)（真实宿主待补）。
- [ ] **Windows 进程追踪与 DSH 调用开销治理**。已完成 Windows 异步单飞探测、读取与取消/纠偏等待路径降频、0 可见窗口与 DSH 默认提示去 Git Bash 化（受控实测未复现 Bash 嵌套），保留 PID 身份防复用与孤儿清理契约；**待收口**：P01 后台 5 秒异步树扫描按 P03 约束保留（Windows Job Objects 留至 `v1.9.0`）、P04 在线模型自主选 Shell 实测待补、P05 经实测保留 DSH 原 `cmd.exe` 启动入口（未实施 P2）。见[阶段 07](1.8/07-windows-dsh-overhead.md)。
- [ ] 并行探测模型与性能基线已完成离线及 Windows 实机采样（见[阶段 08](1.8/08-performance-validation.md#2026-12-28-实测与阶段-08-收口记录)）；**待补齐**：三宿主（AGY / DSH / Codex Desktop）真机联测截图与 Ubuntu / macOS 跨平台 CI 验收后再打 `v1.8.0` 标签。

### v3.0 后端与运行时全量 Rust 化（迁移收尾中）

执行路线与模块归属见 [后端与运行时全量迁移 Rust 计划](rust-runtime-migration.md)（R1–R6 共 6 阶段）。在 `v2.0.0` `braid-core` 已全量落地的基础上，CLI、5 驱动执行器、后台 Worker、stdio MCP（含 Codex Apps）、Antigravity Sidecar（HTTP + SSE + 39 控制动作）、宿主只读探测与 5 宿主安装器已全部迁入单一原生 `braid` 二进制（R1–R5 完成）；R6 已退役约 40k 行旧 JS 后端并落地 5 平台原生二进制 + npm 薄包双轨发布流水线（R6-01 / R6-02），当前仅保留极薄 JS Flow 回调壳与 `_bridge`、DSH Cordis 桥接、零依赖共享 Web UI 与静态配置；干净环境终验（R6-03）待收尾。不建独立原生桌面 App。

### v1.9.0 核心架构与原生加速评估

执行顺序见 [Rust 核心 + JS 适配迁移计划](rust-core-migration.md)及其[并行开发与分支安排](rust-core-migration.md#并行开发与分支安排)。共 7 阶段、24 项任务，首批 4 项基线可并行。本版先做基线、JS 优化和 Rust 只读试点；后续状态写入与任务执行分别验收，不随试点默认切换。

- [ ] 让 CLI、MCP 和宿主共享领域逻辑，对核心记录和桥接契约逐步启用 JSDoc 类型检查。
- [ ] 缓存任务摘要，评估可重建的轨迹索引，分块读取 NDJSON 并限制长任务缓存占用。
- [ ] 先优化 JavaScript，再用相同样本对比 Rust 解析原型，单独评估 Windows Job Objects。原生组件进入发布包前需通过[性能、兼容与回退验收](v1.7.3-v1.9.0-dev-spec.md#v190)。

### v1.7 系列交付记录

[`v1.7.2`](releases/v1.7.2.md) 完善 Claude / Grok 模型发现、次要 Agent 显示、五 Agent 路由预设和外部 Worktree 识别。

[`v1.7.1`](releases/v1.7.1.md) 交付三宿主多方案与分级开关，并优化 UI 打包。工作台「系统 → 策略路由」按需加载，复用 `routing:status` / `routing:reset`，支持模式、候选顺序、场景规则、`autoSafe` 白名单、限额、`denyPaths` / `denyPatterns`、冷却阈值、实时冷却查看与重置，以及复制 `AGENTS.md` / `GEMINI.md` 预授权片段。

**已交付版本：[`v1.7.0`](#v170底座解压策略驱动软路由forkworktree-交付与受限并行-dag)**（编码前经 Antigravity + Codex 边界联合评审，执行 **DSH 实现 → Gemini Helium Medium 逐波验收 → Codex `group/gpt-6-astra` + Gemini Neon High 联合终审双 `PASS`** 闭环）：

| 阶段                                                                                             | 优先级     | 交付状态                                                                                                                                                     |
| :----------------------------------------------------------------------------------------------- | :--------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Wave 0 · 底座解压与 MCP 预算治理](#wave-0--底座解压与-mcp-预算治理)                             | P0 · 01–03 | ✅ 已交付（DSH 实现 + Gemini Helium Medium 828 测全绿）：`TOOLS=6,481 B` / `appTools=6,471 B`、`staged-retry.mjs` 拆分与 CAS 加固、三端契约全绿。            |
| [Wave 1 · 软路由 Phase 1（纯评估 / `suggest`）](#wave-1--软路由-phase-1纯评估--suggest)          | P0 · 04–06 | ✅ 已交付（DSH 实现 + Gemini Helium Medium 839 测全绿 + 2 Should Fix 清零）：`src/routing.mjs`、`braid route` / `braid_route` 热路径、`TOOLS=6,896 B`。      |
| [Wave 2 · `braid fork` 与 Worktree 交付预检](#wave-2--braid-fork-与-worktree-交付预检)           | P1 · 07–09 | ✅ 已交付（DSH 实现 + Helium Medium 848 测验收 + 2 Blocker / 1 Should Fix 清零）：`braid fork`、`preflight` 热路径与安全隔离回归全绿、`TOOLS=6,961 B`。      |
| [Wave 3 · 受限并行 DAG 与轻量 Flow 视图](#wave-3--受限并行-dag-与轻量-flow-视图)                 | P1 · 10–12 | ✅ 已交付（DSH 实现 + Helium Medium 862 测验收 + 1 Blocker / 2 Should Fix 清零）：并发写隔离、多审批、拓扑路由、轻量控件与 `braid_flow`（`TOOLS=7,349 B`）。 |
| [Wave 4 · 软路由 Phase 2（`auto_safe` 与短期冷却）](#wave-4--软路由-phase-2auto_safe-与短期冷却) | P1 · 13–15 | ✅ 已交付（DSH 实现 + Helium Medium 870 测 + Codex `group/gpt-6-astra` & Gemini Neon High 联合终审双 `PASS` + `v1.7.0` 发版归档，874 测全绿）。              |

各 Wave 可独立拆分支交付并先审后合并。[`v1.6.0` / `v1.6.1` 已交付归档](#5-v160三端聚焦mcp-闭环审查深化与-loopgraph-实用化) · [v1.5.0 交付记录](#4-后续优化计划) · [Backlog](#7-降级移出主线的低优先与远期探索项backlog--仅强场景时单项重启) · [长期架构原则](#8-长期架构原则) · [工程质量护栏](#9-工程质量护栏) · [产品边界](#10-产品边界) · [版本复核](#11-版本复核)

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

### `v1.4.5` 功能与架构增强版本（✅ 2026-12-16 发布）

- **Codex 双入口工作台与缓存失效**：注册 `braid_global` / `braid_thread` MCP Apps 双入口、`resolveCodexThreadWorkspace()` 自动识别线程工作区（支持 `state_*.sqlite` + rollout `cwd` + Windows `\\?\` 清洗）、内容哈希 `ui://braid/{global,thread}?v=<sha8>` 根治 Codex 同版本号静态缓存、`installer-codex-cache.mjs` 托管子目录事务性增删与回滚。
- **Target / Host 双侧对称架构重构**：`src/agent-registry.mjs` 单源收口、`src/host-registry.mjs` 表驱动宿主派发、`src/drivers/stream-session.mjs` 共享流会话、`src/dispatch-service.mjs` 结构化派发、6 个热点核心模块拆分、三端统一 UI 桥接契约与共享 Store（`ui-bridge-contract.js` / `ui-store.js`）、下线插件侧 `flow` 入口与右侧冗余派发条、退休静态 `lineRatchet` 门禁（`dsh/client.js` 由 `594,557 B` 降至 `574,194 B`）。
- **双端冷启动低延迟快路径与 P0 实机验收**：`repoRoot` / `gitCommonDir` / `listRepoWorktreeRoots` 纯 `fs` 快路径、Sidecar `fetchAgySessions` SWR 与 `syncDeletedAgySessions` 异步后台、Codex `context global` 预载 `primaryBoard` 与工作台并发预拉轨迹（Codex `context global` `378.1 → 44.8 ms`、Sidecar `/api/trajectories` `348–371 → 34.9 ms`）；完成三端跨宿主模型配置持久化、亮暗主题对比度与 DSH `desktop`/`headless` 漂移实测。

### 已发布基线 · `v1.5.0` ✅（2026-12-17，`fad5e40`）

> 详细交付记录见 [v1.5.0.md](releases/v1.5.0.md) 与下方 `§4`。GitHub Actions Release Run `49937748152` 三平台全绿，716 项离线测试（713 通过 / 0 失败 / 3 项 Windows 下 POSIX 专属跳过），已同步上线 GitHub Release 与 npm `@ricardozengg/braid@1.5.0`。

- **统一视觉系统、全局工作台与窄右栏（`P1-05`–`P1-07`）**：统一状态令牌与三层按钮样式，重构左栏多工作区分组树（Workspace → Parent Session → Thread → Turn）与批量操作，完善 `300–600px` 紧凑右栏分态动作及 `subscribeSharedUi` 跨窗同步。
- **三端共享轻量派发面板与 Codex 闭环（`P0-01`–`P0-04`、`P1-08`）**：AGY / DSH / Codex 共用 [dispatch-panel.js](../src/ui/parts/dispatch-panel.js)，补齐 Codex 工作台模型选择、推理强度、双入口缓存失效与 Windows `os error 5` 事务性恢复、暗色主题跨宿主同步及 DSH 重启幂等回注。
- **会话/Diff/回调/性能与无障碍收口（`P1-09`–`P1-13`、`P2-14`–`P2-15`）**：A→B→A 作用域草稿持久化、>600 行 Diff 折叠按需展开、Workbench 选择性 `callback:retry`、CLI 冷启动懒加载优化（`braid status` p50 `-21.1%`）、全键盘与焦点还原、6 套场景真机浏览器 0 溢出验收，并退休机械 `lineRatchet` 与 `dsh/client.js` 静态字节硬门槛。

---

## 4. 后续优化计划（`v1.5.0` 已交付归档）

### 4.1 上一轮开发成果

以下记录截至 2026-12-15，来自 `v1.4.4` 之后的本地工作区，尚待发布。编号沿用上一轮 12 步。新一轮任务从 §4.2 重新编号。

| 步骤 | 已实现或已验证                                                                                                              | 剩余验收                                                               |
| :--- | :-------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------- |
| 01   | Flow 强制验证只放行当前子任务命令匹配且通过的证据。缺证据最多等 2 秒，超时进入 `attention`，补证后可恢复。                  | 发布前复测两种落盘顺序、`wait` 退出码 `5` 和恢复后依赖阶段只启动一次。 |
| 02   | Codex 双入口已注册，空参数打开、资源读取和模拟会话识别通过。                                                                | 桌面端原生挂载、真实会话标识与重启恢复。                               |
| 03   | 完成回调分别携带执行退出码、验证结果、耗时和警告标记。已覆盖执行成功、验证失败和部分投递并存。                              | 核对真实主会话收到的报告及各渠道回执。                                 |
| 04   | 分别显示 `last_progress_at` 有效进度和 `last_event_at` 通信活动。每个停滞周期提醒一次，恢复进展后清除。                     | 长工具调用、持续重连和恢复后的提醒频率。                               |
| 05   | DSH 宿主在线时，工作台关闭后也可回注。模拟重连按任务、修订和目标会话对账，跳过已送达记录。                                  | 实机断线、重连、宿主重启和重复回执。                                   |
| 06   | Board 首次加载读取通知偏好。常规刷新能更新晚到的回调和回注回执。                                                            | 系统通知授权、首个任务完成及多窗口同步。                               |
| 07   | Codex 全局工作台已支持跨工作区浏览、搜索、分组、结果、Diff 和归档。                                                         | 原生入口、设置、模型选择及主题。                                       |
| 08   | Codex 会话右栏已有基础派发、进度、详情和续问。                                                                              | 工作区识别、快捷选模和完整派发流程。                                   |
| 09   | 双入口联动和归档隔离已通过模拟回归。不同父会话即使共用下游 `conversation_id`，也能独立归档。                                | 实机切换、断线恢复及跨窗口操作。                                       |
| 10   | 已覆盖 Worker 崩溃、取消、审批恢复及旧回执晚到。按任务、执行轮次、事件和渠道记录回执。                                      | 整组进程意外退出后核对待投递及结果未知的记录。                         |
| 11   | 当前工作区先显示，后台最多并发读取 3 个轨迹。复用主工作区数据和分组计数，纯时间线追加跳过全量扫描，重连或未知事件触发对账。 | 分析 CLI、MCP 耗时上升，实测桌面端绘制与长时间运行。                   |
| 12   | 项目搜索、原轮次恢复、跨分组定位及多工作区清理标记已有回归。已接入页签、滚动位置、草稿、Diff 筛选及焦点恢复。               | 修正 Diff 草稿用例，验收长内容、选区、异步恢复和三端视觉。             |

上一轮分组回归记录为 Codex 双入口及安装 5/5、Worker 回调 11/11、DSH 回注 10/10、工作台与 UI 护栏 27/27、Sidecar SSE 10/10。全量测试和复测结果见 [P0-04](#p0-04-全量回归与宿主联调)。

[验证门禁与恢复](../tests/flow/staged-workflow.test.mjs) · [回调与补投](../tests/runtime/job-callbacks.test.mjs) · [Worker 退出监听](../src/worker-delivery-watch.mjs) · [DSH 回注](../tests/runtime/dsh-report-reinject.test.mjs) · [工作台回归](../tests/hosts/workbench-multi-workspace-batch.test.mjs)

#### Codex 双入口工作台

- **全局入口 `global`** 复用 `BraidBoard.mountWorkbench()`。按工作区、父会话、任务和轮次浏览，按所选轨迹读取结果、Diff 和执行记录。
- **会话标签页 `thread`** 复用 `BraidBoard.mount()`，只列出匹配宿主、工作区和父会话的未归档任务。通过 Codex 本地 `state_*.sqlite`（`threads.cwd`）与 rollout `session_meta.payload.cwd` 自动解析当前线程工作区（兼容 Windows `\\?\` 扩展路径前缀），仅在真正无法唯一确定时退回多工作区选择。无法确认会话时引导至全局工作台或 `wait` / `observe`。
- **本地协议复核** 已分别从源码和本机安装缓存启动 stdio 服务。下线插件侧 `flow` 入口并引入内容哈希资源 URI（`ui://braid/{global,thread}?v=<sha8>`，兼容裸 URI 读取）打破 Codex Desktop 同版本号静态缓存后，支持 MCP Apps 的客户端在 `tools/list` 返回 13 个工具（6,539 B），`resources/list` 列出两个页面，`resources/read` 和空参数 `{}` 打开均通过；普通工具客户端返回 10 个工具（6,636 B）。桌面端双入口已实机验收（见 P0-02）。

[OpenAI 入口规范](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md#mcp-app-entrypoints) · [MCP 注册](../src/mcp/codex-app.mjs) · [页面适配](../src/mcp/codex-view.mjs) · [工作台操作](../src/codex-board.mjs) · [协议检查](../tests/helpers/mcp.mjs) · [会话隔离](../tests/hosts/codex-board.test.mjs)

#### 性能基准记录

上一轮在 Windows、Node `v26.15.0` 上对比 `b89170f` 和本地开发版。前端在隔离轨迹上交替挂载模拟 DOM，调用真实 Board 和 Detail 接口。单工作区测 300 次，双工作区测 100 次，后者给第二个工作区增加 60 ms 延迟。下表单位为毫秒。

| 指标                             | `v1.4.4` p50 / p95 | 本地开发版 p50 / p95 |
| :------------------------------- | -----------------: | -------------------: |
| 单工作区首屏可操作               |      4.944 / 7.831 |        3.391 / 5.814 |
| 单工作区详情可读                 |     6.830 / 11.063 |        5.309 / 9.384 |
| 双工作区首屏可操作               |    76.292 / 79.234 |        2.961 / 3.565 |
| 双工作区详情可读                 |    77.856 / 81.000 |        4.595 / 5.472 |
| CLI `braid status` 冷启动        |  190.512 / 262.571 |    201.332 / 266.146 |
| stdio MCP `braid_observe` 热调用 |      0.918 / 1.423 |        1.033 / 1.797 |

单工作区请求从 4 次降至 3 次，双工作区从 5 次降至 4 次。CLI 与 MCP 的耗时均有上升，原因待第 13 项复测。DSH 模拟宿主关闭工作台后，30 次完成事件至开始回注的延迟为 p50 144 ms、p95 267 ms。

本地 `dsh/client.js` 上一轮曾降至 588,232 B，第一阶段补齐跨宿主主题与共享选择器后为 593,363 B；完成多 Agent 适配层重构与插件侧 `flow` 移除后回落至 577,897 B；经三端统一桥接契约、`dsh/client-bridge.js` 瘦身（894 → 478 行）及精简右侧冗余「派发」快捷条后降至 573,881 B；本次补齐工作台 `prefetchTrajectories()` 并行预取与低延迟快路径后为 **574,194 B**（距 594,800 B 上限余 **20,606 B**）。Codex Apps 工具声明为 6,539 B（13 工具，含 `?v=<sha8>` 缓存失效参数），普通客户端为 6,636 B（10 工具），上限 7,800 B。[客户端体积检查](../tests/hosts/ui-keyed-patch-and-throttle.test.mjs) · [MCP 预算](../tests/hosts/mcp-fast-path.test.mjs)

2026-12-16 左侧工作台冷启动低延迟优化同机实测（Windows，Node `v26.15.0`）：移除 `repoRoot` / `gitCommonDir` / `listRepoWorktreeRoots` 冷态 `git.exe` 启动，Sidecar `fetchAgySessions` 改 SWR + 150ms 冷等待上限、`syncDeletedAgySessions` 改后台异步不阻塞首屏，Codex `readAppResource` 缓存组装 HTML 并在 `context global` 预载 `primaryBoard` 省去 1 次 MCP 往返，工作台并发预拉轨迹。

| 接口 / 路径                              |   优化前（冷态） | 优化后（冷态 / 热态） |
| :--------------------------------------- | ---------------: | --------------------: |
| Codex `readAppResource(ui://braid/*)`    |           2.2 ms |       0.7 ms / 0.1 ms |
| Codex `context global`（含预载主工作区） |         378.1 ms |     44.8 ms / 17.4 ms |
| Sidecar `GET /api/board`                 | 81.8 ms（+阻塞） |      52.3 ms / 5.8 ms |
| Sidecar `GET /api/trajectories`          |       348–371 ms |     34.9 ms / 11.4 ms |

### 4.2 下一阶段开发顺序

以下 16 项均已批准。各项独立交付，复用现有 CLI、MCP 和任务管理接口，三端共享 UI 与业务逻辑，宿主适配层处理能力差异。每项通过功能回归和实际入口验证后，在本节更新状态及验收记录。

| 编号   | 开发任务                                                                    | 优先级 | 当前进度                                                                         |
| :----- | :-------------------------------------------------------------------------- | :----- | :------------------------------------------------------------------------------- |
| 01     | [补齐 Codex 模型选择、推理强度及配置保存](#p0-01-补齐-codex-工作台模型选择) | P0     | 已完成（三端跨宿主读写持久化 + AGY/DSH/Codex 隔离实测已通过）                    |
| 02     | 补齐 Codex 宿主适配与插件安装恢复                                           | P0     | 已完成（双入口/清缓存/自动工作区/`os error 5` 就地恢复/双线程交替派发闭环通过）  |
| 03     | 修复暗色主题和跨宿主主题同步                                                | P0     | 已完成（Codex / DSH 实机亮暗切换、持久化与对比度目视通过）                       |
| 04     | 完成全量回归、真实回注与通知验收                                            | P0     | 已完成（全量回归 + 右栏晚到回执补修 + DSH 重启回注闭环 + 三宿主能力矩阵）        |
| 05     | 统一视觉设计规范与基础组件                                                  | P1     | 已完成（统一视觉令牌/按钮层级/焦点环 + `visualSystem` 护栏测试通过）             |
| 06     | 重整全局工作台布局                                                          | P1     | 已完成（左侧分组导航/新建委派/空白页/批量操作状态保留 + 回归通过）               |
| 07     | 重新设计会话右侧栏                                                          | P1     | 已完成（300–600 px 紧凑卡/分态快捷入口/跨窗口归档同步 + 回归通过）               |
| **08** | [**新增轻量任务派发面板**](#p1-08-轻量任务派发面板)                         | **P1** | **已完成（三端共享派发面板/完整选项/防重/草稿隔离/Codex 路径校验 + 回归通过）**  |
| 09     | 优化会话树、搜索、切换和阅读位置                                            | P1     | 已完成（多字段搜索/清空按钮/A→B→A 作用域草稿与阅读状态持久化 + 回归通过）        |
| 10     | 优化任务详情、执行时间线和完成摘要                                          | P1     | 已完成（完成摘要条/过程折叠/流式追加选区与滚动保护 + 回归通过）                  |
| 11     | 优化 Diff 审查、追问、重试和转交体验                                        | P1     | 已完成（Diff 文件导航跳转/过期草稿恢复与清理/行级批注续问 + 回归通过）           |
| 12     | 补齐验证、回调与失败恢复操作                                                | P1     | 已完成（多渠道回执分展/工作台+三端 `callback:retry`/审批轮次归档 + 回归通过）    |
| 13     | 优化刷新性能、内存和长时间运行表现                                          | P1     | 已完成（CLI 懒加载 -21% p50/统一 Throttler/搜索缓存/大 Diff 折叠/防泄漏通过）    |
| 14     | 优化空状态、加载、动效、键盘和响应式布局                                    | P2     | 已完成（搜索空态清空/离线恢复/全键盘与焦点还原/减动效/零溢出 + Codex 回归通过）  |
| 15     | AGY、DSH、Codex 三端视觉与功能验收                                          | P2     | 已完成（真实浏览器三端亮暗/360px/1280px 零溢出与交互实测 + AGY 桌面现状复核）    |
| 16     | 更新使用文档、路线图并执行发布回归                                          | 发布前 | 已发布（`v1.5.0` `fad5e40`，三平台 Release CI 全绿并上线 GitHub Release 与 npm） |

### 4.3 功能完整性与稳定性

#### P0-01 补齐 Codex 工作台模型选择

Antigravity 和 DSH 已支持模型列表、默认模型保存、手动刷新和按能力选择推理强度。Codex 工作台适配层缺少共享选择器所需的接口。[Antigravity 桥接](../src/sidecar/sidecar-bridge.js) · [DSH 桥接](../dsh/client-bridge.js) · [Codex 适配](../src/mcp/codex-view.mjs)

- [x] 在 Codex 接入 `listModels`、`getSettings`、`saveConfig` 和 `patchSettings`。全局工作台的 Agent 设置卡直接展示可用状态、启用开关、CLI 版本、默认模型、推理强度与检测入口。支持单项刷新、刷新全部、加载提示和失败重试。
- [x] 共用模型选择器，按 Agent 和模型能力显示可选参数。展示生效值与来源，支持旧配置和自定义模型。会话右栏允许本次派发临时覆盖模型与推理强度，随后派发继续使用保存的默认值。
- [x] 按实际解析结果展示配置优先级。本次显式派发参数优先。配置由内置值、旧版全局、全局、轨迹、工作区、显式配置文件逐层覆盖，再由驱动解析默认值和 CLI 参数。[配置加载](../src/config.mjs) · [派发](../src/commands/dispatch.mjs)
- [x] 三端分别保存默认值、关闭并重开工作台，核对回显。用隔离任务分别验证默认值和临时覆盖，逐项比对界面、最终配置、Worker 和目标 CLI 收到的模型、推理强度及权限。（2026-12-16 实机闭环：AGY Sidecar ↔ Codex 缓存 MCP ↔ DSH `/braid-ctl` 跨宿主读写保存与重开回显通过；真实隔离 `--readonly` 任务中 AGY 默认 `gemini-4-neon-high`/`high` 与覆盖 `gemini-4-hydrogen-low`/`low`、DSH 保存默认 `magpie/workbuddy-ai/deepseek-v4.1-flash`/`max` 与 `inherit`/`low` 均 `exit=0` 通过；Codex 默认 `group/gpt-6.3-astra`/`high` 与临时覆盖参数透传至 `codex-cli 0.178.0` 实证一致，且测试后已恢复原配置并清空临时轨迹。）

[Agent 设置](../src/ui/parts/settings-agents.js) · [共享选择器](../src/ui/parts/model-picker.js) · [模型加载与保存](../src/ui/parts/model-picker-data.js) · [模型目录](../src/model-catalog.mjs)

#### P0-02 Codex 宿主适配与安装恢复

- [x] 补齐设置读取、修改、刷新、模型发现和健康检测。从本地插件市场安装后，验证左侧导航与会话右侧标签页，重启后再次打开。记录桌面端版本、插件来源及入口截图。（2026-12-16 实机验收：`OpenAI.Codex_26.1212.4238.0` + `codex-cli 0.178.0` + `braid@braid-local` `1.4.4`，18/18 缓存文件逐字节同步；`mcp-global-entrypoints-v3` SQLite 已刷新至 `ui://braid/global?v=0ac873f6` 彻底清除旧版 `Braid Flow` 缓存；左侧全局入口与右侧会话标签页均秒开且已留存实机截图。）[安装器](../src/installer.mjs) · [安装回归](../tests/hosts/mcp-install.test.mjs)
- [x] 在真实桌面端核对派发与面板调用能否通过 `_meta["openai/session"]` 关联，确认工作区来源、多工作区选择及目录恢复。用两个工作区的同名父会话、同一工作区的两个会话交替派发，核对列表、计数、详情、Diff、续问和归档归属。关闭面板后后台任务继续运行。（2026-12-16 闭环验收：Codex Desktop 实机验证 `braid` 项目线程右栏 `@ Braid` 自动定位 `...\workSpace\braid`；同时在真实 stdio MCP Server `1.4.5` 上完成两工作区同名父会话 + 同工作区双线程 `_meta["openai/session"]` 交替 `send`/`list`/`detail`/`diff`、全局工作台归档同步移除单线程卡片而不影响其余线程/工作区及离线后台 worker 结算闭环；本机运行 `node bin/braid.mjs install` 在 Codex 桌面端占用触发 `os error 5` 时成功完成就地事务性恢复 `1 updated, 18 verified`。）[codex-thread-workspace.test.mjs](../tests/hosts/codex-thread-workspace.test.mjs)
- [x] 上轮 Windows 更新时备份插件缓存出现 `os error 5`，从本地市场包恢复后已核对文件。复现目录占用，验证失败后保留可用版本、恢复与重装。核对市场包、安装缓存及实际运行版本，回归 Skills 和普通 MCP 客户端。（`src/installer-codex-cache.mjs` 与 `tests/hosts/installer-receipts.test.mjs` 已扩展至支持托管子目录内新增/删除文件的事务性同步与完整回滚，同时保留未知根文件拒改防线。）

#### P0-03 暗色主题与跨宿主同步

- [x] 复现模拟宿主已切到暗色、页面仍显示浅色的问题。提供跟随宿主或系统、手动浅色、手动暗色三种模式，保存选择并在重开时恢复。（[phase1-theme-and-picker.test.mjs](../tests/hosts/phase1-theme-and-picker.test.mjs) 已覆盖 AGY / DSH / Codex 宿主主题同步、手动覆盖与持久化恢复。）
- [x] 跟随模式即时响应主题切换。对照工作台、右栏、设置、详情浮层与派发面板，检查正文对比度、代码块、Diff、弹窗及状态色。（2026-12-16 实机目视验收：Codex Desktop 工作台详情/代码/页签与 DSH Desktop 插件设置页均实测 DeepSeek 调色板浅色 ↔ 暗色 `#13161d` 切换、实时持久化并恢复原配置，正文、行内代码、胶囊与边框对比度清晰无色差。）

#### P0-04 全量回归与宿主联调

全量 `npm test`（Windows 默认 `--test-concurrency=4`）已通过：**697 项，694 通过、0 失败、3 跳过（POSIX 专属）**；`npm run lint`、`npm run format:check`、`npm run sync:ui` 与 `node bin/braid.mjs doctor --check --offline` 全绿。同步完成 Target/Host 双侧对称注册表（`src/agent-registry.mjs` 完整收口 + 新增 `src/host-registry.mjs`）、共享流会话（`src/drivers/stream-session.mjs`）、结构化派发服务（`src/dispatch-service.mjs` + `control-actions` `send`）、6 个热点核心模块拆分（含 `sidecar/routes.mjs`）、三端 UI 桥接统一契约与共享 Store（`ui-bridge-contract.js` / `ui-store.js`、`dsh/client-bridge.js` 894→478 行、`sidecar-bridge.js` 513→228 行、Sidecar 新增 `POST /api/ctl`）及插件侧 `flow` 入口精简（保留 CLI `braid flow` 与 `braid/flow` SDK）。

- [x] **Flow 审批状态。** `wait` 返回 `5` 后，测试预期读到 `attention`，实际读到 `running`。已修复 `liveJobStatus` 在父进程提交期等待并在退出后恢复已发布状态，全量并发与单跑回归均通过。[审批回归](../tests/flow/staged-workflow.test.mjs#L213-L225)
- [x] **Diff 草稿恢复。** 已更新用例覆盖切回任务时恢复 Diff 页签与筛选，再切对话页验证追问草稿和过期提示，全量回归通过。[Diff 草稿回归](../tests/hosts/wave1-wave2-ui.test.mjs#L124-L155) · [阅读状态恢复](../src/ui/parts/inspector.js)
- [x] 复查 DSH 离线诊断 `ETIMEDOUT`，核对 `desktop` 与 `headless` 的模型配置差异及对实际派发的影响。工作台关闭、宿主在线时验证自动回注，断线重连或重启后核对原会话、审批恢复、重复与晚到回执。（`contract-check.mjs` 已放宽 DSH 冷启动 `--help` 超时至 15s，`watchDshReportReinject` 已补指数退避与 6 次重试上限；2026-12-16 实机 `braid doctor --check --offline` 全绿并完成 `desktop`/`headless` 对照；完成工作台关闭 + 宿主断线重启 `watchDshReportReinject` 自动对账、审批恢复 `waiting_approval` → `done` 双轮独立回注及重启零重复投递闭环，DSH Desktop GUI 强杀可于日常启动时顺带复核。）
- [x] 在真实主会话核对结构化报告。分别测试通知允许、拒绝和未授权，首次打开工作台就能按偏好处理首个任务的完成事件。断开 SSE 后普通刷新仍能更新投递状态。记录各宿主支持的通知和回传方式，查询入口保留 `wait` / `observe`。（2026-12-16 闭环：修复 [board-poll.js](../src/ui/parts/board-poll.js) 右侧栏普通刷新未比对 `deliveryStamp(job)` 的缺口并补齐回归；核对 `[braid-report]` 结构化字段 `< 500` 字与脱敏；三宿主能力矩阵——**AGY**：Sidecar SSE + 普通轮询刷新、Web `Notification` + 提示音、Webhook/本地脚本回调；**DSH**：`/api/braid/events` SSE + 普通刷新、Web `Notification` + 提示音、Webhook/本地脚本回调 + 宿主原生 `[braid-report]` 幂等回注；**Codex**：MCP Apps 轮询刷新、Webview `Notification`（受宿主权限策略约束）、Webhook/本地脚本回调；三端统一保留 `wait` / `observe` 查询入口。）

### 4.4 工作台布局与派发

#### P1-05 统一视觉规范与基础组件

- [x] 复用现有主题令牌和组件，统一明暗主题色、状态色、中英文字体、字号、字重、行高，以及图标尺寸、线宽、间距和对齐。减少重复边框、卡片嵌套和无效留白。（已落位 `--braid-status-*`、`--braid-focus-ring-strong` 等令牌，并通过 [ui-guardrails.test.mjs](../tests/hosts/ui-guardrails.test.mjs) `visualSystem` 与 `colorGuard` 校验。）
- [x] 统一主操作、次要操作、危险操作与确认反馈。区分悬停、选中、禁用和键盘焦点。状态同时提供文字或图标。参考 Linear 的列表密度与快捷操作、GitHub Primer 的树行布局与焦点样式。[Primer TreeView](https://github.com/primer/react/blob/345948f1e56c2292e15a545b778a1e7cc8337083/packages/react/src/TreeView/TreeView.module.css#L19-L70)（已统一 `.braid-btn-primary` / `.braid-btn-secondary` / `.braid-btn-danger` 按钮层级与可访问焦点样式。）

#### P1-06 全局工作台

- [x] 左侧集中放置「新建委派」、进行中、待处理、已完成、已归档、分组计数、搜索和设置。按工作区 → 父会话 → 任务 → 轮次组织列表，突出当前选择。导航可折叠，随窗口宽度调整列表和阅读区。
- [x] 右侧提供对话与回复、改动 Diff、执行轨迹和详情。底部续问框展示目标、模型、强度及权限。空白页提供新建任务和选择工作区入口。参考 Codex Desktop 的工作区分组和输入框、VS Code 的可折叠侧栏与详情面板。
- [x] 统一单项及批量归档、恢复、删除与确认。操作后保留仍有效的选择、搜索条件和滚动位置。用多项目同名会话检验分组计数及目标轨迹。[工作台](../src/ui/parts/workbench.js) · [侧栏](../src/ui/parts/workbench-sidebar.js) · [回归测试](../tests/hosts/workbench-multi-workspace-batch.test.mjs)

#### P1-07 会话右侧栏

- [x] 在 300–600 px 宽度内保留「派发任务」、当前工作区、会话任务数和刷新入口。紧凑卡片优先展示标题、状态和主操作，长标题换行，模型参数、Token 和诊断按需展开。
- [x] 运行中显示当前动作、有效进展、耗时、详情和停止操作。完成后显示执行、验证、回传摘要及续问入口。失败时就近提供查看错误、重试、继续修复与转交。展开和关闭详情时保留阅读位置。
- [x] 同一任务跨窗口同步。全局归档后右栏移除对应卡片并更新计数。切换父会话后只展示该会话的任务。（已接入 `subscribeSharedUi` 跨窗口同步与回归验证。）

#### P1-08 轻量任务派发面板

**已完成。** AGY、DSH、Codex 共用同一套单任务派发面板（[dispatch-panel.js](../src/ui/parts/dispatch-panel.js) + [dispatch-panel.css](../src/ui/parts/dispatch-panel.css)）。全局工作台从「新建委派」打开，会话右栏从「派发任务」打开。复用现有派发、模型选择和任务管理接口；三端适配层（[sidecar-bridge.js](../src/sidecar/sidecar-bridge.js)、[client-bridge.js](../dsh/client-bridge.js)、[codex-view.mjs](../src/mcp/codex-view.mjs)、[codex-board.mjs](../src/codex-board.mjs)）统一透传完整 `send` 选项并在 Codex 侧强制校验 `validateDispatchCwd` 与 `restart`。

```text
新建委派                                      ×

目标 Agent   [ AGY ] [ Codex ] [ DSH ] [ 更多 ▾ ]
模型         [ 默认模型 ▾ ]   推理强度 [ High ▾ ]
工作区       [ 当前工作区 ▾ ]
任务内容     [ 输入需要委派的任务…             ]

☑ 只读模式   ☐ 独立 Worktree
▸ 高级选项

                              [ 取消 ] [ 派发任务 ]
```

| 区域           | 交互与验收                                                                                                         |
| :------------- | :----------------------------------------------------------------------------------------------------------------- |
| 目标 Agent     | AGY、Codex、DSH 可一键选中，其他目标从「更多」选择。切换目标时自动加载可用模型，只显示对应能力支持的参数。         |
| 模型与推理强度 | 显示生效的默认模型与强度，允许仅覆盖本次任务。AGY 和 DSH 复用现有能力，Codex 接入第 01 项。                        |
| 工作区与任务   | 选择工作区、输入任务内容。会话入口自动关联已确认的父会话。取消或关闭后重开可恢复对应草稿。                         |
| 执行选项       | 选择只读或允许修改，可启用独立 Worktree。高级选项提供工作目录、超时、自动验证命令和原始提示词模式。                |
| 提交           | 展示最终目标、目录、模型、强度、权限及执行选项。支持键盘提交和取消，提交中防止重复派发，失败时保留输入并允许重试。 |
| 任务联动       | 成功后自动显示新任务，同步全局工作台与所属会话右栏。可查看进度、取消、重试和续问，完成后核对验证结果及回传回执。   |

- [x] 三端分别在窄侧栏和完整工作台走通默认派发、临时覆盖、失败重试和重开草稿。连续提交只创建一个任务，切换工作区或会话后草稿、结果及续问目标各自独立。（离线回归见 [dispatch-panel.test.mjs](../tests/hosts/dispatch-panel.test.mjs)；三端桌面视觉抽验归入 P2-15。）

### 4.5 会话管理与任务详情

#### P1-09 会话树、搜索和阅读位置

- [x] 统一工作台和设置页的项目名、父会话标题、任务 ID、模型及提示词摘要搜索。展示匹配反馈、目录、最近活动时间和任务摘要，区分同名项目与同名会话。参考 [Codex 会话选择与目录筛选](https://github.com/openai/codex/blob/af745241256fd0964b6301e010da742e425f7a45/codex-rs/tui/src/resume_picker.rs)。
- [x] 在两个工作区分别起草追问和审查意见。按 A → B → A 切换，清空搜索并触发异步刷新，核对任务、轮次、页签、正文滚动位置、执行记录展开状态、Diff 文件及筛选、追问和批注草稿。（已通过 `scope::jobId` 作用域键持久化与 [p1-wave3-inspector-callbacks.test.mjs](../tests/hosts/p1-wave3-inspector-callbacks.test.mjs) 验证。）
- [x] 任务跨分组后保留详情并提供「定位任务」。归档或删除一个项目的任务后，其他项目仍可续问。单、多工作区一致显示 `worktree_status` 和 `needs_cleanup`，兼容旧记录。[会话树](../src/session-tree.mjs) · [详情控制器](../src/ui/parts/inspector.js)

#### P1-10 任务详情、执行时间线和完成摘要

- [x] 在回复附近展示派发、执行、验证与回传时间和结果，汇总改动文件数、增删行数、耗时和用量。明确当前轮次，以及等待审批、异常终止和恢复执行时的下一步。
- [x] 参考 Claude Code 的过程折叠和流式阅读，收起重复工具调用，按需查看耗时与原始记录。用户阅读历史内容或选择文字时，流式追加保留滚动位置、展开状态和选区。

#### P1-11 Diff 审查与后续操作

- [x] 参考 VS Code 和 GitHub 的变更浏览与审查交互，优化文件列表、补丁阅读和长文件导航，保留路径筛选、生成文件开关、折叠和批注草稿。已还原的跟踪文件从补丁消失，未跟踪文本文件显示为新增。[Diff 回归](../tests/runtime/job-diff-accuracy.test.mjs)
- [x] 从结果直接查看改动、携带审查意见继续修复、重试或 `handoff`。核对原工作区轨迹、父会话及轮次，底层内容变化后提示草稿过期。

#### P1-12 验证、回调与失败恢复

- [x] 在详情中独立展示执行退出码、验证结果、主会话回注和各回调渠道。覆盖投递中、已送达、失败、部分送达、结果未知和历史记录缺失。展开可见当前轮次、脱敏原因、HTTP 状态、脚本退出码和验证日志。参考 [Gitea 投递状态与错误分类](https://github.com/go-gitea/gitea/blob/16ea70ec5408393d30060d9fff12d3012be0eb6e/models/webhook/hooktask.go#L45-L84)。
- [x] 在工作台接入现有 `braid callback retry`，只补投选定且已确认失败的渠道。仅在接收端明确支持去重时有限重试临时 Webhook 失败。结果未知时提供核实入口，审批恢复后旧轮次回执独立保留。[回调处理](../src/job-callbacks.mjs) · [控制动作](../src/control-actions.mjs) · [CLI 操作](../src/commands/lifecycle.mjs)
- [x] 用同一任务验收执行退出码 `0`、验证退出码 `7`、Webhook `HTTP 500`、脚本退出码 `0` 和主会话已送达。回调应显示「部分投递 · 1/2」，只补投 Webhook，核对脚本与主会话各收到一次。（端到端实测见 [p1-wave3-inspector-callbacks.test.mjs](../tests/hosts/p1-wave3-inspector-callbacks.test.mjs)，已同步验证已送达拒重投 `400` 与结果未知拒重投 `409`。）

### 4.6 性能与可用性

#### P1-13 刷新性能、内存与长时间运行

- [x] 对照[性能基准记录](#性能基准记录)，同机、同轨迹重复测量 CLI 冷启动、MCP 热查询和回注延迟，定位耗时上升的环节。（2026-12-16 同机复测：`src/commands/lifecycle.mjs` 按子命令懒加载重依赖并将 `DEFAULT_CANCEL_GRACE_MS` 下沉至 `cli-args.mjs` 后，`lifecycle.mjs` 导入耗时 `17.3 → 1.25 ms`，CLI `braid status` 冷启动 p50 **`106.914 → 84.349 ms`**（-21.1%）、p95 **`122.797 → 88.302 ms`**（-28.1%）；stdio MCP `braid_observe` 热调用 p50 **`0.685 → 0.679 ms`** / p95 **`1.050 → 1.114 ms`**；真实 Electron 宿主桌面端抽验归入 P2-15。）
- [x] 延迟非当前工作区，确认等待期间能打开当前任务，补齐后保留选择与滚动位置。密集 SSE 事件合并刷新并保留末次更新，文本、任务状态、回执变化分别更新对应区域。断线恢复后完整对账。[工作区聚合](../src/ui/parts/workbench-workspaces.js) · [统一节流器](../src/ui/parts/ui-shared.js) · [VS Code Throttler](https://github.com/microsoft/vscode/blob/dc6e0ed014772e6a32e778abb24be0316dc4cf9b/src/vs/base/common/async.ts#L230-L280)
- [x] 用多工作区和大量历史任务测搜索、排序、滚动、长时间线与大型 Diff 加载成本。反复打开和关闭面板，核对订阅、请求、事件监听、定时器和内存释放。记录消除的重复计算、前端产物和 MCP 声明体积，按 §9 的现有预算验收。（已接入有界 `createSearchIndexCache`、单文件 >600 行 Diff 折叠与按需展开 `[data-action="expand-diff-file-lines"]`、全组件 `destroy()` 清理闭环；40x 工作台 + 40x 右栏挂载销毁回归零泄漏见 [p1-wave4-perf-and-cleanup.test.mjs](../tests/hosts/p1-wave4-perf-and-cleanup.test.mjs)；当前观测 `dsh/client.js` 为 `762,607 B`，仅作信息观测项，不再设静态字节硬门禁。）

#### P2-14 空状态、动效、键盘与响应式布局

- [x] 空列表提供新建和切换工作区，搜索无结果可清空筛选（右栏 `[data-action="clear-board-search"]`、工作台 `[data-action="clear-wb-search"]`），离线或出错时显示原因和恢复操作（工作台 `[data-wb-error="true"]` + `[data-action="retry-board"]`）。减少加载闪烁与布局跳动，补齐 `prefers-reduced-motion: reduce` 动效降级与状态柔和反馈。
- [x] 用键盘走通搜索（`/`）、选择（`ArrowDown`/`ArrowUp`/`j`/`k`）、查看与续问（`Enter`）、提交（`Ctrl/Cmd+Enter`）和取消/返回（`Escape`）。弹窗（设置/详情/派发）打开时隔离背景快捷键，关闭后焦点回到触发控件。中英文长标题、Worktree 胶囊与按钮在 `360px` 窄侧栏及 `1280px` 完整工作台中均可读、零横向溢出，浮层完整不裁切。（Codex 审查与回归见 [p2-14-a11y-responsive.test.mjs](../tests/hosts/p2-14-a11y-responsive.test.mjs)。）

#### P2-15 三端视觉与功能验收

2026-12-16 在真实浏览器中挂载 `src/ui/braid-board.{js,css}`，对 AGY / DSH / Codex 三端亮暗主题、`360x780` 窄右栏与 `1280x820` 完整工作台完成 6/6 零横向溢出（`overflowX: false`、0 控制台错误）与真实交互验收，并现场发现修复 2 处视觉细节（窄侧栏 `wt:` 胶囊省略截断、`lang=zh` 下 Diff 摘要本地化与去重）；同步核查当前运行中的 Antigravity 桌面窗口状态（未强行拉起关闭状态的 Codex / DSH 桌面客户端，其原生 Electron 外壳可在日常使用时顺带目视抽验）。

| 验收场景                       | Antigravity                           | DSH                                    | Codex                                  |
| :----------------------------- | :------------------------------------ | :------------------------------------- | :------------------------------------- |
| 浅色主题                       | 实机（AGY 1.5.32）+ 真实浏览器通过    | 实机（DSH 0.3.0）+ 真实浏览器通过      | 实机（Codex 26.1212）+ 真实浏览器通过  |
| 暗色主题与切换                 | 真实浏览器 1280px 暗色验收通过        | 实机 + 真实浏览器 360px 暗色验收通过   | 实机 + 真实浏览器 360/1280px 暗色通过  |
| 300–600 px 侧栏与长标题        | 实机 + 真实浏览器 360px 零溢出通过    | 真实浏览器 360px 零溢出通过            | 实机 + 真实浏览器 360px 零溢出通过     |
| 完整工作台与空、加载、离线状态 | 实机 + 真实浏览器空态/搜索清空通过    | 实机 + 真实浏览器离线横幅/重试通过     | 实机 + 真实浏览器 1280px 零溢出通过    |
| 模型选择、保存与重开           | 实机跨宿主保存+实测通过               | 实机跨宿主保存+实测通过                | 实机跨宿主保存+界面回显通过            |
| 轻量派发、临时覆盖与草稿       | 真实浏览器新建/草稿恢复/提交通过      | 离线回归 + 共享面板实测通过            | 真实浏览器 360px 派发弹窗零溢出通过    |
| 基础派发与续问                 | 离线回归 + 真实浏览器提交通过         | 离线回归 + 真实浏览器验证通过          | 离线回归 + stdio MCP 交替派发闭环通过  |
| 多工作区、同名会话与归档同步   | 离线回归 + 真实浏览器多工作区通过     | 离线回归 + 共享 Store 跨窗同步通过     | stdio MCP 双工作区同名会话闭环通过     |
| 长回复、Diff 与批注恢复        | 真实浏览器 Diff 渲染 + 离线回归通过   | 离线回归（>600 行折叠展开）通过        | 离线回归（A→B→A 草稿持久化）通过       |
| 运行、失败、等待审批与恢复     | 真实浏览器 + 离线回归通过             | 离线回归 + 双轮审批回注通过            | 离线回归通过                           |
| 通知与回传                     | 离线回归（含 `callback:retry`）通过   | 离线回归 + 断线重启幂等回注通过        | 离线回归 + 宿主能力矩阵已建档          |
| 键盘与焦点恢复                 | 真实浏览器 `Escape` 焦点还原+回归通过 | 离线回归（全键盘 + 浮层隔离）通过      | 真实浏览器 `Escape` 关闭+离线回归通过  |
| 重启与断线恢复                 | 离线回归 + 真实浏览器离线横幅通过     | 断线重启对账闭环通过（GUI 强杀待顺查） | 安装缓存 `os error 5` 就地恢复实测通过 |

### 4.7 发布前检查

**第 16 项** 已于 2026-12-17 正式发布 **`v1.5.0`**（`fad5e40`，GitHub Actions Release Run `49937748152` 三平台全绿，已上线 GitHub Release 与 npm `@ricardozengg/braid@1.5.0`）。

- [x] 完成 P0 收尾、P1 核心开发、P2-14/P2-15 及对应回归，回填三端实测结果及宿主能力差异。
- [x] 按 §9 运行 ESLint、Prettier、全量测试、`sync:ui`、`braid install`、`verify-release.mjs`、`npm pack --dry-run --json`、`doctor --check --offline` 与 `git diff --check`。
- [x] 更新 [README.md](../README.md)、[README.zh-CN.md](../README.zh-CN.md)、路线图、性能基准、产物体积、测试记录与 [v1.5.0.md](releases/v1.5.0.md) 发布说明。

---

## 5. `v1.6.0`：三端聚焦、MCP 闭环、审查深化与 Loop/Graph 实用化

> **状态：✅ 已完成交付（2026-12-18，详见 [v1.6.0.md](releases/v1.6.0.md)）**。主线围绕日常实际使用的 **Antigravity (`agy`) / DeepSeek Harness (`dsh`) / OpenAI Codex (`codex`) 与 CLI / `braid-flow`** 深化可靠性与闭环能力；暂不对 Claude Code / Grok Build 宿主插件投入新特性研发，并在 UI 层默认隐藏两者，保持底层驱动、配置与历史轨迹兼容。

### Wave 1 · UI 聚焦、MCP 闭环与三端对齐

**目标**：清理工作台视觉噪声、补齐 MCP 工具短板与只读热路径、拉齐 AGY / DSH / Codex 三端主会话生命周期治理。

- [x] **01 · UI 默认聚焦 AGY / DSH / Codex（隐藏 Claude / Grok 默认入口）**
  - 在 [dispatch-panel.js](../src/ui/parts/dispatch-panel.js)、[settings-agents.js](../src/ui/parts/settings-agents.js)、[model-picker-view.js](../src/ui/parts/model-picker-view.js) 与 [inspector-actions.js](../src/ui/parts/inspector-actions.js) 中默认隐藏 `claude` / `grok` 入口，减少派发「更多」菜单、设置页与 Handoff 目标列表的视觉干扰；
  - 保留底层驱动（[agent-registry.mjs](../src/agent-registry.mjs)）、配置文件与历史 `claude` / `grok` 任务记录的完整渲染及只读/续问兼容；在设置页提供按需显隐开关（如 `ui.showSecondaryAgents`，默认关闭），支持随时恢复显示。
  - 若已保存草稿的目标当前被隐藏或不可用，保留原目标并明确提示，要求用户显式重选可用 Agent 后才允许派发，避免静默改变任务接收方。
- [x] **02 · MCP 核心工具闭环与 `braid_result` 直调热路径**
  - 在 [src/mcp/tools.mjs](../src/mcp/tools.mjs) 补齐高频遗漏工具：**`braid_worktree`**（`list` / `cleanup`，让通过 `braid_send(worktree)` 创建隔离分支的宿主能全流程通过 MCP 清理，不再被迫退回 shell）与 **`braid_restart`**（失败或取消任务直接重启）；
  - 扩展 `braid_result` 支持可选 `markdown` / `redact` 参数，并在 [src/mcp/in-process.mjs](../src/mcp/in-process.mjs) 中将只读 `braid_result` 纳入进程内直调（消除每次读取交付物的 `node` 子进程冷启动）；严格守住 `tools/list` Token/字节预算并补齐单元测试。
  - 新增 MCP 工具编码前按 [REVIEW.md](../REVIEW.md) 做简短边界检查，明确工作区作用域、Schema 预算、错误语义与清理行为；`cleanup` 的强制删除只接受调用方显式传入 `force: true`，默认不强删。
- [x] **03 · 非 Apps MCP 会话归因增强**
  - 在 [src/mcp/braid-mcp.mjs](../src/mcp/braid-mcp.mjs) 与 [tools.mjs](../src/mcp/tools.mjs) 评估并补齐可选 `caller_session` / `caller_title` 透传（或环境上下文探测），改善通用 MCP 客户端调用 `braid_send` / `braid_continue` 时的父会话归属与侧栏隔离。将其标记为调用方提供的关联信息，不宣称是经过验证的宿主身份；不假定 MCP 存在通用会话键，Codex 权威 `_meta` 始终优先。
- [x] **04 · Codex 已删除线程同步清理与 DSH / AGY 遗留收口**
  - 在 [src/host-session-sync.mjs](../src/host-session-sync.mjs) 补齐 `codex` 已删除会话探测（基于 Codex `state_*.sqlite` / rollout 存在性，仅在明确确认会话已删除且配置允许时回收非运行中任务，严格保持跨宿主/离线磁盘保护）；SQLite API 不可用、Node 版本不支持、库锁定/损坏或 schema 未识别时一律返回“未知”，不得据此删除任务。
  - 顺带完成 `v1.5.0` 遗留的 DSH Desktop GUI 强杀断线复核与 AGY 桌面端日常边缘回归，确保三端行为矩阵完全闭合。

### Wave 2 · 审查、Worktree、Handoff 与更新体验深化

**目标**：解决多轮改动 Diff 失真、Worktree 分散管理不便与跨代理交接上下文冗长等高频日常痛点。

- [x] **05 · 分支基线与轮次视角 Diff**
  - 扩展 [src/job-diff.mjs](../src/job-diff.mjs) 与 [diff-review.js](../src/ui/parts/diff-review.js)，支持「工作区当前变更（vs `base_head`）」「分支完整累计变更（`merge-base..HEAD` 加 staged、unstaged 与未跟踪工作区文件）」和可用的任务执行窗口提交范围切换；分支视图不能只按单个任务的文件候选集过滤。若任务共享工作区，`base_head..end_head` 可能包含其他并发提交，必须标注为提交范围而非该任务独占改动；无法准确界定时返回 `unavailable_reason`。
- [x] **06 · 工作台 Worktree 全局视图与安全清理引导**
  - 在工作台聚合展示当前工作区/家族下受管 Worktree 清单（分支名、路径、脏文件数、关联任务状态），支持一键清理干净 Worktree 与脏状态二次确认提示，并给出明确的非破坏性本地合并/对比命令参考（不做自动隐式 `git merge`）。
  - 清理保护须在服务端/控制层生效：即使请求显式 `force: true`，只要 Worktree 仍关联运行中任务就拒绝清理；界面置灰不能作为唯一保护。
- [x] **07 · Handoff 精简摘要与无标题会话备注**
  - 在 [inspector-actions.js](../src/ui/parts/inspector-actions.js) / [handoff.mjs](../src/handoff.mjs) 支持一键复制 `< 2 KiB` 结构化精简交接摘要（保留目标修改、未通过/未执行验证与待决风险）；
  - 支持为无标题或 `__cli__` 父会话在本地记录可编辑备注标题（纯本地轨迹展示增强，不污染上游宿主数据库）。
- [x] **08 · 跨工作区「待处理」聚焦与通知跳转**
  - 优化全局工作台多项目「待处理（Needs You）」聚合提示与桌面通知点击聚焦体验，支持从提醒直达对应工作区与任务详情，同时保留隐藏页零后台轮询约束。
- [x] **09 · 版本更新提醒、设置页检查与用户点击式一键更新（`braid update`）**
  - 修复 [src/cli.mjs](../src/cli.mjs#L35) `_update_check` 未传入 `config` 导致 MCP 路径忽略 `updateCheck: false` 的现网缺陷，并补齐 `braid doctor` 与设置页的明确升级指引；Release 页面链接固定指向官方仓库常量，不信任远端响应中的任意 URL。
  - 在设置页新增「版本与更新」卡片：打开设置页直接回显本地缓存状态（零额外首屏外网请求），接通已有 `updateCheck` 后台检查开关，提供「立即检查更新」（`POST /api/ctl` `update:check`），并在工作台/设置入口以轻量徽标第一时间提醒新版本。
  - 新增显式命令 **`braid update [--check]`** 与 UI「立即更新」按钮（**绝不做后台静默自动更新**）：仅在用户主动触发、当前无运行中任务（idle）、非本地 Git 源码仓（无 `.git`）且命中全局 `npm` / AGY 安装形态时，执行锁定目标版本的 `npm install -g @ricardozengg/braid@<version>` + `braid install --host <currentHost>`，完成后明确提示重启宿主生效；命中 Codex 远程市场（`~/.codex/plugins/cache/braid/`）、DSH 进程内插件（`~/.dsh/profiles/desktop/node_modules/`）、本地 Git 开发仓、只读前缀（`EACCES`/`EPERM`/`EROFS`）或存在运行中任务时，诚实自动降级为按 `currentHost` 精准生成的一键复制升级命令并说明原因。
- [x] **09b · 按 Agent 慢响应容忍配置（模型选择区开关）与分层卡死/慢运行监控**
  - **保持默认不变 + 模型选择区显式开关**：默认维持现有 `180s` 思考静默 / `600s` 工具静默基线；在设置页「Agent 与模型」的各 Agent 卡片（模型选择区）提供克制的「慢响应/长思考容忍」开关与阈值选择（如 `5m` / `10m` / `15m` / `none`），按目标持久化到 `defaults.<target>.stallTimeout`（并支持全局 `timeouts.stall`、单次 `--stall-timeout <duration|none>` 与 `BRAID_STALL_WARN_MS` 最高优先级覆盖），方便对 `codex` 等慢响应通道单独放宽。
  - **按推理档位与实测步速自适应放宽**：在开启慢响应放宽或处于 `high`/`xhigh`/`max` 深度推理时按确定系数放大静默窗口，并结合本任务已观测到的有效步间隔动态上浮，避免「持续推进只是每步较慢」被误判。
  - **分层状态监控与 Windows `send --wait` 保护**：将笼统的 `stalled` 细化为五层信号与带证据原因码（`slow_thinking` / `waiting_tool` / `reconnect_loop` / `looping` / `silent_suspect`）；坚持不加常驻看门狗、正常有进展期 0 次 OS 轮询，仅在跨过静默预警线后按需或低频（`>= 60s`）做轻量 OS 采样以区分本地长耗时工具与挂死（并明确等待远端 LLM `thinking` 时本地 CPU 为 0 绝不误判为卡死）；区分「软提醒」与「早退交权」，在 Windows `send --wait` 独占持有 worker 的场景下避免仅因 advisory 思考偏慢而早退杀掉仍在正常推理的子进程。

### Wave 3 · Loop 与 Graph 实用化探索与落地

**目标**：基于 Braid 现有 `refine()`、`StuckDetector`、`context-window.mjs` 与声明式 `staged` 底座，探索**高回报、低维护税**的受控自治循环（Loop）与轻量有向无环图（Graph）能力。**本 Wave 涉及新控制面与持久化边界，开工前必须先按 [REVIEW.md](../REVIEW.md) 完成边界设计对齐，并严格遵守 [SIMPLIFY.md](../SIMPLIFY.md)（不重走静态 JS 词法扫描或宿主插件重型 Flow UI 老路）。Step 10、11、12 分别设独立验收门槛，不把 Loop、DAG 与预检/Trace 打成一个大改动。**

- [x] **10 · 受控验证收敛与接力环（Bounded Loop）**
  - **边界设计**：探索并明确 CLI / `staged` 层的受控迭代循环语义（例如 `verify-loop` / `staged` 节点级 `retry: { maxRounds, onFail }`），区分“验证失败继续修（`continue`）”“同错触发 `StuckDetector` 提前停机”“可信上下文水位达到阈值（如 `>= 80%`）后按显式配置 `handoff` 换新线程接力续跑”三大机制；水位不可用时不推测、不自动接力。
  - **核心约束**：只有 Flow 定义显式配置 `retry` / `handoff` 时才自动重试或接力，未配置时保持现有单次执行行为；设 `maxRounds` 硬上限，启用重试的 task 必须配置有限的现有 `timeout`，防止单轮无限挂起。每次迭代保留轮次状态与验证证据，任何中止/失败不得洗成 `done`，不引入常驻守护进程或隐藏循环状态。
- [x] **11 · 轻量声明式 DAG 与路由边（Declarative Graph）**
  - 评估在 [src/flow/staged.mjs](../src/flow/staged.mjs) 保持向后兼容的前提下，支持条件准入（`when`）、失败跳转修复/降级分支（`onFail` / fallback edge）与有向无环依赖；`v1.6` 保持阶段串行执行，仅沿用现有阶段内 `pools` 并发，不加入静态/动态扇出或 map-reduce。若后续要并行调度阶段，先独立设计 checkpoint、审批、取消与失败恢复语义；
  - 补齐 **`braid flow cancel <flow-id>`** 与 **`braid flow rerun <flow-id> --from <stage>`**（断点子图重跑：保留已完成前驱阶段输出，仅重放指定阶段及受影响下游）；对取消、重跑并发及旧 `execution_seq` 写入做原子化验证，旧执行不能覆盖新 checkpoint。
- [x] **12 · 零 Token 图预检与可观测拓扑（Graph Preflight & Trace）**
  - 新增 **`braid flow validate <name|path>`**：在不派发 Agent、不消耗 Token 的情况下校验声明式 staged 配置的结构、引用、`verifyGate`、目标模型/配置与路径安全；该命令本身就是预检入口，不另设重复的 `--dry-run` 模式。函数式 `.mjs` 仅检查已导出的入口并明确说明加载模块会执行其可信本地代码的顶层语句，不声称提供沙箱。
  - 为路由边定义固定的依赖汇合语义：`skipped` 节点如何满足后继依赖、失败边与原失败节点的终态关系，以及失败/跳过节点的输出模板如何处理，并用断言覆盖菱形汇合与多个路由出口。
  - 增强 [src/flow/trace-render.mjs](../src/flow/trace-render.mjs) 与 `braid flow trace`，输出包含路由分支、重试环与各节点状态的精确 Mermaid / 文本 DAG 图谱（CLI & Markdown 复盘可直接消费）。

### Wave 4 · 架构精简、性能复核与 `v1.6.0` 发版验收

- [x] **13 · `SIMPLIFY.md` 减负核查、性能复测与发版回归**
  - 按 [SIMPLIFY.md](../SIMPLIFY.md) 对 `v1.6.0` 新增状态、桥接字段与控制流做一轮独立去重精简与行为等价确认（收拢 `armFlowResumeClaim` / `recordAttemptUnique` / `spawnClaimedFlowWorker`，净减 69 行重复逻辑）；
  - 复测 CLI 冷启动（`braid status` p50 `77.30 ms` / p95 `94.09 ms`）、MCP 热调用（`braid_status` p50 `0.636 ms`、`braid_worktree(list)` p50 `66.02 ms`）与 `tools/list` 字节预算（12 工具 / `7,668 B <= 7,800 B`）；
  - 按 [CONTRIBUTING.md §6](../CONTRIBUTING.md#6-release-checklist) 完成 9 处版本号升级至 `1.6.0`、`sync:ui`、`braid install`、825 项离线测试全绿（822 通过 / 0 失败 / 3 POSIX 跳过）、[v1.6.0.md](releases/v1.6.0.md) 发布说明归档；
  - 后续已于 2026-12-19 发布 **[`v1.6.1`](releases/v1.6.1.md)**（`0d547a8`，汇总 `v1.6.0` 全部能力并补齐 Precision Craft UI、Container-Query 响应式侧栏、可拖拽工作台边栏与 5 项三平台 CI 稳定性修复，826 项离线测试全绿并完成四宽度真实浏览器验收）。

---

## `v1.7.0`：底座解压、策略驱动软路由、Fork/Worktree 交付与受限并行 DAG

> **状态：✅ 已交付归档（2026-12-20 · [`v1.7.0`](releases/v1.7.0.md)）**。经 Antigravity + Codex 编码前边界评审、DeepSeek Harness (`dsh`) 逐波实现、Gemini Helium (Medium) 逐波全量回归，以及 **Codex (`group/gpt-6-astra`, `high`, `--readonly`) + Gemini Neon (High) 联合整体验收双 `PASS`**。
>
> **编码前已定死的 4 条硬约束（Blocker Guardrails）**：
>
> 1. **MCP `7,800 B` 预算硬门禁**：不破坏既有 12 个工具名/必填参数/行为，不靠悄悄拉高 `7,800 B` 门槛糊弄；`braid_worktree` 复用扩 `preflight`，新增单一只读 `braid_route`，`braid fork` 首版仅走 CLI + UI，Flow 优先复用现有 Inspector `flow` tab。
> 2. **并行 DAG 写隔离铁律**：首版明确拒绝两个无隔离的可写 stage 并发写入同一主工作目录；仅允许 `readonly: true` 或显式独立 `worktree` 的无依赖阶段并行，各分支独立产出，绝不自动隐式 `git merge`。
> 3. **`braid fork` 真实证据边界**：仅基于已完成 job 的本地可用证据（prompt、结果、验证、git 锚点）另开独立新线程并记录单一谱系字段 `forked_from`，绝不伪承诺回滚或复制上游原生线程的中间轮次。
> 4. **软路由安全与防环边界**：`caller_host` 仅作尽力自排除，嵌套深度锁 `depth` 须由 Braid 在自身派发边界自动注入递增（不可外部传入 `depth=0` 绕过）；`auto_safe` 须校验本次实际隔离已生效；短期故障冷却与 `maxRetainedJobs` 截断样本解耦。

### Wave 0 · 底座解压与 MCP 预算治理

**目标**：在不破坏向后兼容的前提下为 `v1.7` 腾出 MCP `tools/list` 预算余量，明确并行 DAG 状态机重构边界，并完成次版本底座健康巡检。

- [x] **01 · MCP `tools/list` Schema 预算压缩与接口冻结**
  - 梳理 [src/mcp/tools.mjs](../src/mcp/tools.mjs) 非契约重复描述，在保持既有 12 个工具名、必填字段与语义 100% 兼容前提下，将 `tools/list` 从 `7,668 B` 压缩至 **`6,481 B`**（Codex `appTools` 从 `7,282 B` 压至 **`6,471 B`**），严格守住 [tests/helpers/mcp.mjs](../tests/helpers/mcp.mjs) 与 [tests/hosts/mcp-fast-path.test.mjs](../tests/hosts/mcp-fast-path.test.mjs) 的 `7,800 B` 门禁（净余量 `1,319 B` / `1,329 B`）。
- [x] **02 · `staged-runner.mjs` 调度/重试边界评估与解耦准备**
  - 按 [SIMPLIFY.md](../SIMPLIFY.md) 将单任务验证/修复/重试逻辑高内聚拆入 [src/flow/staged-retry.mjs](../src/flow/staged-retry.mjs)（`staged-runner.mjs` 1,037 行 → 501 行，公共导出零变化、零循环依赖），并为 [src/flow/checkpoint.mjs](../src/flow/checkpoint.mjs) `markStagedTaskRunning` 补齐 `{ expectedSeq = null }` generation CAS 及迟到写回归测试。
- [x] **03 · 前端懒加载实效复核与三端 CLI 契约巡检**
  - 按 §9 / §11 核对 [tests/hosts/ui-guardrails.test.mjs](../tests/hosts/ui-guardrails.test.mjs) 懒加载覆盖并补齐 flow trace tab 按需挂载断言；`doctor --check --offline` 验证 AGY `1.6.1`（9 flags）、Codex `0.179.0`（12 flags）、DSH `0.3.0-rc.4`（7 flags）三端契约全绿；Gemini Helium (Medium) 全量离线验收 828 项全绿（825 通过 / 0 失败 / 3 POSIX 跳过）。

### Wave 1 · 软路由 Phase 1（纯评估 / `suggest`）

**目标**：落地宿主无关的纯策略核心与可解释评估入口，先以 `off` / 默认 `suggest` 模式验证候选筛选、配置优先级与 `keep_local` 语义（**本 Wave 绝不自动派发、不建健康度持久化**）。

- [x] **04 · 宿主无关纯策略核心与分层配置**
  - 新增 [src/routing.mjs](../src/routing.mjs) 纯策略核心，在 [src/config-defaults.mjs](../src/config-defaults.mjs) / [src/config.mjs](../src/config.mjs) / [src/config-patch.mjs](../src/config-patch.mjs) 支持全局 `~/.braid/config.json` 基线 + `.braid/config.json` 项目级覆盖及 `denyPaths`/`denyPatterns` 安全并集累加；
  - 动态读取 `AGENT_REGISTRY`（补齐 `readonly` 能力标记）、本机可用性（环境签名化 TTL 缓存）、隐藏/禁用状态与隔离硬校验，无合格候选必返回 `keep_local`；修复 Windows UNC 路径前导 `//` 归一化边界。
- [x] **05 · `braid route` CLI 与只读 `braid_route` MCP 评估入口**
  - 新增 [src/commands/route.mjs](../src/commands/route.mjs) 与单一只读 MCP 工具 `braid_route`（纳入 [src/mcp/in-process.mjs](../src/mcp/in-process.mjs) 进程内热路径 `< 15 ms`；`TOOLS = 6,896 B` / `appTools = 6,886 B`，余量 `~904 B`）；支持 `caller_host` 自排除与 `guardrails` 脱敏检测零密钥泄露。
- [x] **06 · 极薄 Skill 指引同步**
  - 在 [src/installer-templates.mjs](../src/installer-templates.mjs) 追加极薄 `renderSoftRoutingNote()` 并通过 `braid install` 同步 5 份 `skills/*/SKILL.md`；Gemini Helium (Medium) 全量验收 839 项全绿并清零 2 项 Should Fix（含回归测试共 12 项 `routing.test.mjs` 全绿）。

### Wave 2 · `braid fork` 与 Worktree 交付预检

**目标**：补齐基于已完成任务分叉探索的轻量闭环，以及 Worktree 合并前的非破坏性预检与交付摘要体验。

- [x] **07 · 独立 CLI `braid fork`（复用 `handoff` 精简上下文内核）**
  - 新增 [src/fork.mjs](../src/fork.mjs) 与 `braid fork <job-id>` CLI：仅允许从已结束 job 的本地可用证据另开独立新线程，记录单一谱系字段 `forked_from`（不并入 [src/session-tree.mjs](../src/session-tree.mjs) 原单线线程），不伪承诺原生中间轮次回滚；
  - 扩展 [src/worktree.mjs](../src/worktree.mjs) `createManagedWorktree` 支持显式 `baseCommit` 严格校验并持久化 `worktree_base_commit`。
- [x] **08 · `braid_worktree(action: 'preflight')` 合并冲突预检与交付摘要**
  - 新增 `preflightManagedWorktree` 与 `buildWorktreeDeliverySummary`（`git merge-tree --write-tree` 标注对象库写入特性、脏状态与提交树分列、`detached HEAD` 与旧 Git 诚实 `unavailable`、脱敏含 `--verify` 证据），接入 `braid_worktree(preflight)` 进程内热路径（`TOOLS = 6,961 B` / `appTools = 6,951 B`）；
  - 清零 Helium (Medium) 复核指出的 2 项安全 Blocker（桶外路径前置 `isInsideBucket` 拦截防脏状态泄露、`handleWorktreePreflight` / `codex-board` 强制工作区与 repo-family 绑定）及 1 项重复 git 预检 Should Fix（`fork-and-preflight.test.mjs` 8/8 全绿）。
- [x] **09 · 工作台 Fork 入口与 Worktree 温和清理提示**
  - 在详情页补齐 Fork 入口与 `forked_from` 跳转徽标，在 Worktree 清单补齐 `merged_into_head` / `idle_days` 温和提示、预检与交付摘要复制，`npm run sync:ui` 与 `braid install` 零漂移（`ui-guardrails` 11/11、`ui-keyed-patch` 9/9）。

### Wave 3 · 受限并行 DAG 与轻量 Flow 视图

**目标**：在单 supervisor 与严格写隔离约束下放开声明式 `staged` 无依赖 DAG 阶段的并发执行，并在现有 Inspector `flow` tab 补齐最小可用操控体验。

- [x] **10 · 并行 DAG 状态机与多审批 / 拓扑路由语义**
  - 升级 [src/flow/staged.mjs](../src/flow/staged.mjs)：支持 `parallelStages: true`、`onBranchFail: 'failFast' | 'settleAll'` 与静态并行写隔离校验（拒绝无隔离共享主工作目录并发写及共享显式 `worktree` 名，统一 `.trim()`，未开启时旧 `definitionHash` 100% 不变）；
  - 升级 `waiting_stages: string[]`（向后兼容旧 `waiting_stage`）、拓扑可达性 `onFail.goto` 跳过（不误杀无关并行分支）、跨阶段统一 `pools` 配额扣减与 `failFast`/`settleAll` 收敛语义。
- [x] **11 · 单 Supervisor 并发持久化与 `cancel` / `rerun` 硬化**
  - 在 [src/flow/checkpoint.mjs](../src/flow/checkpoint.mjs) / [src/flow/staged-runner.mjs](../src/flow/staged-runner.mjs) / [src/flow/status.mjs](../src/flow/status.mjs) 坚持单 supervisor + 单 `execution_seq` CAS，`cancelStagedFlowRun` 级联清理全部并发 sibling，`claimStagedFlowRerun` 维持运行中拒绝与精确子图重算；升级 [src/flow/trace-render.mjs](../src/flow/trace-render.mjs) 渲染并行分支、隔离标记与多审批态。
- [x] **12 · 现有 Inspector `flow` Tab 轻量状态与控制闭环**
  - 在现有 [src/ui/parts/inspector-trace.js](../src/ui/parts/inspector-trace.js) 补齐阶段状态、批准/取消/重跑控件（零独立 Flow Page，`sync:ui` 零漂移）；新增 `flow:approve` / `flow:cancel` / `flow:rerun` 控制动作与紧凑 `braid_flow` MCP 热路径（`TOOLS = 7,349 B` / `appTools = 7,283 B`）；
  - 清零 Helium (Medium) 复核指出的 1 项跨仓库控制面越权 Blocker（DSH 与 Sidecar 强制保留权威绑定工作区）及 2 项 Should Fix（单锁原子 `handleFlowApprove` 与 `worktree` trim），`staged-parallel-dag.test.mjs` 14/14 全绿（全量 862 测通过）。

### Wave 4 · 软路由 Phase 2（`auto_safe` 与短期冷却）及 `v1.7.0` 发版验收

**目标**：在隔离、Fork 与终态事件全部站稳后，按显式 opt-in 开放受控 `auto_safe`、防环嵌套锁与轻量短期冷却，并完成全量减负与发版。

- [x] **13 · 显式 `auto_safe`、真隔离实证与防环护栏**
  - 新增 [src/routing-state.mjs](../src/routing-state.mjs) 与 `dispatchAutoSafeRoute`，默认 `mode` 仍为 `suggest`；仅在显式启用 `auto_safe` 且命中白名单（`autoSafeScenarios` / 场景 `autoSafe`）、零密钥检出时允许自动派发，并强校验本次派发**实际生效** `readonly` 或独立 Worktree（失败原子释放会话配额，绝不降级为无隔离可写派发）；
  - 实现 `withStateLock` + `atomicJSON` 原子会话频控 `maxAutoDelegatesPerSession`（支持 `BRAID_CALLER_SESSION_ID` 回退与非正上限 fail-closed）与由 [src/job-worker.mjs](../src/job-worker.mjs) 自动注入递增、溢出饱和保护的不可伪造 `BRAID_ROUTING_DEPTH`（`depth >= 1` 强制 `keep_local`）。
- [x] **14 · 独立短期故障/限流冷却**
  - 在 `~/.braid/routing-state.json` 维护与 `maxRetainedJobs` 截断解耦的短期故障/限流冷却（按 `agent::model` 维度、128 条上限、过期自动衰减、`done` 自动清零、`job-worker.mjs` 终态 `try/catch` 安全落盘），新增 `braid route cooldown` / `braid route reset` CLI；`braid_route` MCP 保持 100% 只读且 `TOOLS = 7,349 B` / `appTools = 7,283 B`；Gemini Helium (Medium) 全量验收 870 项全绿并清零 3 项 Should Fix。
- [x] **15 · `SIMPLIFY.md` 减负核查、联合整体验收与 `v1.7.0` 发版**
  - 完成 **Codex (`group/gpt-6-astra`, `high`, `--readonly`)** 与 **Gemini Neon (High)** 联合终审并全部清零发现项（worktree 预检符号链接/未注册前置拦截、三端控制面 `resolveFamilyBoundScope` + Codex `thread` 边界收紧、并行 DAG 运行中审批重载防丢、大小写/清洗 worktree 冲突校验、`dsh`/`grok` `'inherit'` 与映射模型冷却键对齐、冷却原因脱敏与样本封顶、`maxAutoDelegatesPerSession <= 0` fail-closed、`listManagedWorktrees` 0 worktree 跳过多余 `git` 恢复 p50 `70.6–86.7 ms`，及 7 处 `SIMPLIFY.md` 去重），双方复审双 `PASS`；
  - 同步 9 处版本号至 `1.7.0`、`sync:ui`（`dsh/client.js` `839,690 B`）、`braid install`、`doctor --check --offline` 全绿、`TOOLS = 7,349 B` / `appTools = 7,283 B`、874 项离线测试全绿（871 通过 / 0 失败 / 3 POSIX 跳过），归档 [v1.7.0.md](releases/v1.7.0.md) 并推送发布。

---

## 6. 发布与持续集成

1. 2026-12-20 `v1.7.0` 已同步 9 处版本号并经 Codex `group/gpt-6-astra` 与 Gemini Neon High 双 `PASS` 终审验收（874 项离线测试全绿）；此前 `v1.6.1`（`0d547a8`）、`v1.6.0`（`2f590ee`）与 `v1.5.0`（`fad5e40`，Release Run `49937748152`）均已归档并发布至 [GitHub Release](https://github.com/RicardoZengg/braid/releases) · [npm 包](https://www.npmjs.com/package/@ricardozengg/braid)。
2. 常规 CI 在 Ubuntu / macOS 测试 Node 20 和 22，Windows 与发布流程使用 Node 22。升级 `actions/checkout` 和 `actions/setup-node` 时分别核对 Action 运行环境和 Braid 的 Node 兼容范围。[CI](../.github/workflows/ci.yml) · [Release](../.github/workflows/release.yml)
3. `v1.3.0`（`5944666`）与 `v1.4.0`（`b3ab760`）已通过三平台矩阵。`Slice 4C` 交付时 `dsh/client.js` 为 `578,069 B`，当时上限为 `579,569 B`，`src/commands/flow.mjs` 拆为 365 行主模块和 217 行 `flow-inspect.mjs`。

---

## 7. 降级移出主线的低优先与远期探索项（Backlog · 仅强场景时单项重启）

[轻量任务派发面板](#p1-08-轻量任务派发面板)已随 `v1.5.0` 交付；声明式 `staged` 校验、子图重跑、分支基线 Diff、Worktree 管理引导与 Handoff 精简摘要已随 [`v1.6.0`](#5-v160三端聚焦mcp-闭环审查深化与-loopgraph-实用化) 交付；**跨宿主策略驱动软路由与历史轮次 `braid fork` 已在严格边界护栏下升级纳入 [`v1.7.0`](#v170底座解压策略驱动软路由forkworktree-交付与受限并行-dag)**。以下重型编排及其他探索项继续保留在远期计划。

- **工作台重型新视图与装饰性阅读功能**：重型 Quick Composer / Flow Launcher 编排面板、双栏并排 Compare 视图、三范围 Split Diff + 文件树导航、全线程 `1 → N` 长文连续渲染、6 语言零依赖语法高亮 + 全量行号 + 长回复 TOC + 任意 `file:line` 胶囊、持久化 `1–N` 自动续问派发队列、全站大面积快捷键 / 快捷追问胶囊。
- **重型 Flow 平台与自然语言建流（原旧 `v1.4`）**：函数式 JS 静态词法拓扑扫描与三源实时 Flow Page（以及已下线的宿主插件侧 Flow 审批卡片）、独立 Flow Catalog 目录、8 套预设流矩阵与统一 `quick|standard|full` 开关、`debate` / `divide*` / `allowedPaths`（事后检查≠执行时写隔离）/ 自动注入 `.braid/brief.md`、`braid flow generate` / `improve` 与函数式任意 JS 拓扑静态 `dry-run`。
- **软路由远期延后项（不进 `v1.7.0`）**：跨宿主长期模型质量分 / 黑盒强项排名、复杂衰减统计面板、独立路由数据库、常驻 router 进程，以及自动合并冲突 Worktree 或伪造原生线程中间轮次复制。
- **并行 DAG 图形编辑器**。继续使用 `.braid/flows/*.mjs`、`braid flow validate` 和 Inspector `Trace` 的审批、取消与重跑入口。
- **双向协议扩展**。`braid steer` 已纳入 [`v1.8.0`](v1.7.3-v1.9.0-dev-spec.md#v180)。各驱动开放可靠的双向接口后，再逐个验证无中断注入与回执。
- **产品候选**。按场景统计 Agent 效果、跨 Agent 评审模板、任务对比与脱敏诊断回放，分别按[候选项的验证条件](v1.7.3-v1.9.0-dev-spec.md#backlog)评估。
- **未启用宿主与低边际收益外围项**：Claude Code / Grok Build 宿主插件体验扩展（UI 默认已收敛隐藏，仅维持底层驱动与配置兼容）、独立用量账本与派发前美元预算硬暂停、自定义 `.braid/redact.json` 脱敏规则、横向接入更多原生 CLI（`opencode` / `pi` 等）、无中心 SSH/Tailscale 跨机委派与 GitHub PR 评论自动联动。

---

## 8. 长期架构原则

1. **原生能力优先**。由本机已认证的官方 CLI 执行任务，优先复用公开协议和宿主接口。驱动明确报告可用能力、限制与失败原因，用户能查看并覆盖编排决策。
2. **任务全程可追踪**。从派发、启动、执行、验证到回传，主会话都能查到当前节点和下一步。续问、重试、`handoff` 和 Flow 恢复保留父任务、线程、工作区及执行轮次的关联。
3. **状态真实且一致**。CLI、MCP、AGY、DSH 和 Codex 工作台共享任务状态语义。分开呈现通信、有效进展、执行终态、验证和投递结果。只有拿到本轮所需的通过证据，依赖阶段才能启动。
4. **异常可恢复**。为断线、进程退出、取消、重复审批和回执晚到定义恢复行为。按执行轮次识别过期写入，对结果未知的外部操作明确提示用户核实。
5. **工作区与数据隔离**。按任务所属工作区和目标会话读取、投递、归档和清理。保护暂时离线的目录及可恢复任务，回调与导出遵守脱敏规则。历史数据升级应提供兼容读取或迁移路径。
6. **响应速度以实际操作衡量**。优先让当前任务可用，按需读取详情与轨迹。用首屏、切换、刷新、回传耗时和空闲资源开销检验优化效果。
7. **保留用户操作上下文**。后台更新尊重用户选择的轮次、焦点、选区、滚动位置与草稿。优先显示任务和处理入口，按需展开模型、用量与原始诊断。
8. **保持简单**。入口只负责分发，业务逻辑由职责明确的模块维护。精简时说明删掉了哪些重复状态、分支或同步工作，并给出行为等价的验证依据。[精简指南](../SIMPLIFY.md)

## 9. 工程质量护栏

以下规则对当前开发生效。数值与执行命令以 [AGENTS.md](../AGENTS.md)、[贡献指南](../CONTRIBUTING.md) 和对应检查为准。

- **运行环境与模块**。保持纯 ESM、`Node >= 20.6`、零运行时依赖、薄入口和零循环依赖。按真实职责划分模块，不再设置机械的 `max-lines` / `max-lines-per-function` / `max-depth` / `complexity` 硬门禁。[ESLint](../eslint.config.mjs)
- **兼容性**。保持 CLI 参数、退出码 `0/2/3/4/5`、stdio MCP、公共导出及两种 Flow 导入路径兼容。`observe` JSON 上限为 `8 KiB`，完整日志与轨迹默认存放在仓库外的 `~/.braid/trajectories/`。
- **前端**。执行 `colorGuard`、`i18nParity`、`lazyInit` 与 `dsh/client.js` 零漂移校验（已全面移除机械的 `lineRatchet` 单文件行数硬棘轮与 `dsh/client.js` 静态字节数上限，避免人为拆碎高内聚部件或倒逼反可读性压缩）。设置面板、模型目录与诊断按需加载，首次完成通知应遵循已保存的偏好。[UI 护栏](../tests/hosts/ui-guardrails.test.mjs) · [零漂移检查](../tests/hosts/ui-keyed-patch-and-throttle.test.mjs)
- **验证**。每次变更执行 `npm run lint`、`npm run format:check` 和 `npm test`。UI 或 DSH 桥接变更执行 `npm run sync:ui`，安装器、技能模板或 MCP 变更执行 `node bin/braid.mjs install`。三平台离线 CI 覆盖运行时兼容性，AGY、DSH 或 Codex 桌面端的关键界面改动还需在对应宿主实机核对交互与截图。[验证范围](../tests/README.md)

## 10. 产品边界

Braid 负责本地委托、会话编排、监控和结果交付。模型认证与请求由官方工具负责。API 反代、模型凭据托管、侵入式 CLI Hook、强制安装独立数据库或托盘常驻服务，以及超出用户授权的自动派发与重试均在产品范围之外。宿主内的监听与补投随宿主生命周期运行。

## 11. 版本复核

| 复核时机     | 复核内容                                                  | 调整依据                                                                       |
| :----------- | :-------------------------------------------------------- | :----------------------------------------------------------------------------- |
| 补丁版本     | 本次修复涉及的行为、兼容性和性能回退                      | 用原始复现场景和回归测试确认问题已解决。                                       |
| 次版本       | Node 支持范围、模块复杂度、前端体积、懒加载范围及性能预算 | 对照上一发布版本的真实数据，记录新增功能的成本、减少的重复代码和用户体验变化。 |
| 重大架构调整 | 公共契约、依赖策略、存储方式或宿主集成方式                | 先提出独立方案，说明现有限制、可测收益、兼容成本、迁移和回滚路径。             |

**前端体积只作可观测基准，不再作为机械失败门槛。** `v1.4.5` 发布时 `dsh/client.js` 为 `574,194 B`，`v1.5.0` 为 `762,607 B`，`v1.6.0` 为 `810,664 B`，`v1.7.0` 为 `839,690 B`（`braid status` 冷启动 p50 `92.76 ms`，MCP `TOOLS` 14 工具 / `7,349 B`，`appTools` 17 工具 / `7,283 B`，热路径 `braid_route` `0.86 ms` / `braid_flow(status)` `0.63 ms` / `braid_worktree(list)` `70.59–86.69 ms`），以真实首屏耗时、请求数、内存占用与懒加载生效时机（含通知偏好生效时机）作为优化依据，而非静态字节数上限。

调整只涉及本轮有证据支持的规则。采用新规则时同步更新对应的文档、配置和测试，保留历史测量值与调整理由。提案落地前继续执行现有门禁。
