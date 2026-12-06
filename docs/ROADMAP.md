# Braid 后续演进路线图（Roadmap）

> 本文档记录 **Braid** 在 `v1.0.0` 之后的演进状态与迭代规划（最后同步：2026-12-06）。整体按 **数据生命周期与可靠性补洞（`v1.0.1`）→ 日常可信体验与开箱分发（`v1.1`）→ 可信计量与按需扩展（`v1.2`）→ 需求驱动实验（`v2.0`）** 分波次推进。

---

## 0. 当前已完成状态

### 已发布基线 · `v1.0.0`

- **核心运行时**：5 端对称委派（`agy`、`codex`、`claude`、`dsh`、`grok`）、后台生命周期（`send` / `ask` / `wait` / `observe` / `continue` / `cancel` / `restart`）、跨 Harness 结构化交接（`handoff`）、受管 Git Worktree 隔离（`worktree`）、`--verify` 实证校验与过期检测、脱敏与停滞护栏、`prune` 归档保护清理。
- **编排引擎**：`braid/flow` 四个函数式原语（`agent` / `synthesize` / `orchestrate` / `refine`）与分段持久化流水线（`staged` + 断点恢复 + 阶段前审批门禁）。
- **可视化工作台与交付**：Claude 风格多主题画布、项目 → 父会话 → 线程 → 轮次层级树、行级 Diff 折叠/批注/`continue`、全 5 端 `install`/`uninstall`、零运行时依赖纯 ESM 与三平台离线 CI。

### 工作区已落地（待整理提交与打标）· `v1.0.1` & `v1.1 Wave 1 (Part 1)`

- **工作区轨迹安全删除闭环（`v1.0.1`）**：
  - `state.json` 顶层持久化 `workspace_root`（回退读 `repo-index` / `job.cwd`），列表返回 `workspace_exists` 区分「目录已删除」与「历史路径未知」。
  - 新增 `src/trajectory-manage.mjs`（单段目录名、防软链/Windows junction、canonical `realpath` 校验、严格 JSON 解析、`state.lock` 串行保护活动/非空/启动中/未完成工作流轨迹，自动清理跳过含 `config.json` 或未知文件目录），统一接入 Sidecar `POST /api/trajectory/delete`、DSH `/api/braid/ctl`、设置页常驻「删除记录」入口及 CLI `braid prune --all --empty-workspaces` / `--trajectory <id>`。
  - 修复设置页批量删除反馈误报；统一 `pruneExpiredJobs` 保护未完成工作流子任务，并清理 `state.sessions[id]` 与 staged 阶段产出。
- **Codex 瞬时重连容错与品牌焕新（`v1.0.1`）**：
  - 修复 `src/drivers/codex.mjs` 中途可恢复重连后（`turn.completed` 且 `exit_code === 0`）仍误判失败并丢弃最终报告的问题。
  - 全仓图标统一升级为原创「棱镜经纬织结」（SVG/PNG/Logo 与双宿主前端同步）。
- **实时流式时间线与 SSE `jobs/` 监听（`v1.1 Wave 1 · Part 1`）**：
  - 新增 `src/job-events-stream.mjs` 增量 `byteOffset` 规范化 NDJSON 解析器（覆盖 DSH / Codex / Claude / 通用 Harness，精确统计 `total_tool_calls` 与 `total_thinking`，不破坏 `observe <= 8 KiB` 契约）；修复 `src/sidecar/sse.mjs` 覆盖 `jobs/` 子目录监听；DSH 驱动 `thinking` 阶段保活。
  - 工作台运行中直接渲染实时思考/文本/工具流，已完成任务在 Trace 标签页展示完整时间线。
- **DSH 左侧主侧栏与工作台人机工程大升级（`v1.1 Wave 1 · Part 1`）**：
  - DSH 插件注册 `sidebar.panellist`、`main`（完整 `mountWorkbench`）与 `settings.section.icon` 插槽，支持无 `sessionId` 默认工作区回退解析。
  - 导航拆分为 **进行中 / 待处理 / 已完成 / 台账归档** 四分桶；统一 `.braid-mini-btn` 全站按钮样式；修复模型选择器滑块重入泄漏孤儿弹窗与保存跳动；折叠已禁用 Agent；常驻侧栏展开按钮；支持长提示词折叠、相对短路径文件胶囊与紧凑结构化 Error Callout。
  - 支持 `--caller-host` / `--caller-session` / `--caller-title` 透传，命令行派发独立归入 `__cli__` 分组；`skills/flow/SKILL.md` 补充 Contract-First & Staged Flows 委派卫生指南。

---

## 1. 近期计划 · `v1.1`（收口发布 → 体验收尾 → 开箱分发）

### 前置收口 · 整理提交与基线发版

- 将当前工作区已落地的 `v1.0.1` 与 `v1.1 Wave 1 (Part 1)` 改动按清晰提交粒度收口，通过全量离线测试与三平台 CI，同步更新已安装宿主插件包并打标发布。

### Wave 1 剩余项 · 日常可信体验收尾

- **实时刷新闭环收尾**：
  - Sidecar SSE 补齐 repo-family 兄弟 worktree 监听与按选中任务节流刷新；
  - 对齐 DSH 宿主事件刷新与可见态降级策略，进一步减少后台无效轮询。
- **Diff 审查筛选与草稿持久化**：
  - 补齐**按文件筛选**（一键隐藏 lockfile / 生成产物）；
  - 持久化逐行批注与续问草稿（切任务不丢失），底层工作区变更导致草稿过时时给出明确提示。
- **交接链路可见性**：在详情与轮次条补全 `handed_off_from` 元数据与视觉标注，清晰展示跨 Harness 交接脉络。
- **批量归档与窄范围可预览 `doctor --fix`**：
  - 补齐工作台/设置页批量归档（降低全功能 `Ctrl/Cmd+K` 命令面板优先级）；
  - `braid doctor --fix` 默认支持 `--dry-run` 预览，仅自动修复安全空轨迹、陈旧锁与失效 `repo-index`（**跳过有效配置、未知文件与 worktree 强删**）；新增 **DSH `desktop` 与 `headless` 供应商配置漂移提醒**，陈旧全局模型覆盖改为清晰引导而非静默改写。

### Wave 2 · 开箱即用与分发自动化

- **npm 公共包分发与契约对齐**：
  - 发版前先拍板最终包名（`braid` vs `@ricardozengg/braid`）及 `braid/flow` 公开导入兼容策略，避免普通 Node 项目导入断裂。
  - 新增 GitHub Actions Release Workflow：推送 `v*` 标签自动校验全部清单版本号一致、通过三平台全量测试并发布 npm 与 GitHub Release；同步将 `update-check` 改为检查正式发布渠道而非 `main` 分支源码。
- **分段工作流审批依据与内置模板**：
  - 在审批暂停卡片直接展示上一阶段关键产出、变更文件清单与 `--verify` 验证状态，支持一键「批准进入下一阶段」（将“附意见打回重跑某阶段”延后为独立 attempt 状态机演进，避免原地覆写已有证据与重放副作用）。
  - 新增 `braid flow init <template>`，首批内置 2 个可读、可直接修改的 `.mjs` 模板：`pr-review`（双模型只读交叉评审）与 `bugfix-tdd`（带明确验证命令的修复闭环）。
- **一键导出脱敏 Markdown 复盘**：复用现有 Mermaid 阶段图与耗时渲染，将多轮委派或 `braid-flow` 执行脉络导出为脱敏 Markdown 摘要，便于直接贴入 PR / Issue。

---

## 2. 中期计划 · `v1.2`（可信计量、跨项目视角与按需扩展）

在核心日常体验与分发稳定后，再补齐可信的成本观测、跨仓聚合与受控扩展能力。

### 2.1 可信计量与派发前预算护栏

- **独立用量账本**：将用量完成记录与可清理的历史轨迹解耦，避免用户删除/清理历史任务导致统计归零；在汇总视图中显式标注数据覆盖率与未知成本项，新增按模型、项目、工作流阶段维度的耗时与费用拆解。
- **派发前软/硬预算检查**：基于独立账本按单日或单工作流提供软提醒与**派发前**硬暂停（超限时转入 `attention` 等待人工确认，阻止继续派发新任务/新轮次/新阶段）；不承诺无法跨原生 CLI 验证的“运行中实时精准美元止损”。

### 2.2 全局工作台与 Worktree 交付指引

- **跨项目全局 Needs You 视图**：面向同时维护多个仓库的开发者，提供跨项目聚合待处理收件箱与严格定位的单项目操作路由（沿用现有浏览器通知，不引入常驻系统托盘进程）。
- **Worktree 交付与合并指引**：新增 `braid worktree diff <name>` 与状态/基线/验证摘要，给出可复制的显式合并与清理 Git 命令；将冲突解决、暂存与提交编辑交给宿主 IDE 与 Git（待 dirty 检测与安全门禁加固后再评估自动 merge）。

### 2.3 自定义脱敏与按需接入原生 CLI

- **自定义脱敏规则**：支持项目级 `.braid/redact.json` 补充私有凭据、内网主机名、业务 ID 规则（优先字面值与受限正则），覆盖 `result --redact`、交接上下文与复盘导出。
- **按真实需求逐个接入新 Harness**：基于现有轻驱动架构按需评估单个新原生 CLI（如 `opencode` / `pi`），统一纳入 `braid doctor --check` 契约门禁；不承诺大而全的“声明式通用驱动”，不接入绕过原生 CLI 的通用 OpenAI-compatible API 反代。任务路由优先通过模板预设配置承载。

---

## 3. 远期实验 · `v2.0`（需求驱动验证）

以下方向仅在有明确实际场景时以独立实验轨推进，不提前绑定重型架构承诺：

- **无中心 SSH / Tailscale 跨机委派原型**：通过系统短连接 SSH 调用远端本机 Braid 并以固定 JSON 协议交换任务，优先验证断连后结果取回、取消语义、版本差异与幂等防重投；延续零中心服务器、凭据留在目标机的安全边界。
- **GitHub PR 幂等评论联动**：基于本机 `gh` CLI 将 `braid-flow` 审查结论与验证实证同步到对应 PR（支持幂等更新而非刷屏）。
- **分段工作流打回重跑**：在具备清晰 attempt 编号、历史证据保留与下游失效语义的前提下，支持带审查意见重跑指定阶段。

---

## 4. 长期坚持的架构护栏（Non-Goals）

无论迭代到哪个版本，Braid 始终坚持以下边界，避免演变为臃肿的重型平台：

1. **绝不引入运行时依赖**：保持纯 ESM（`Node >= 20.6`）与零 `dependencies`，不引入本地数据库守护进程、系统托盘常驻服务或重型前端构建链。
2. **绝不做 API 反代或凭据托管**：始终调用本机已认证的官方原生 CLI，完整保留各家 `Model × Harness` 工具链能力。
3. **坚持渐进式披露**：主会话上下文保持克制，`observe` 始终维持 `<= 8 KiB`，完整日志与轨迹始终存放在仓库外的 `~/.braid/trajectories/`。
4. **坚持硬工程门禁与前端拆分纪律**：所有 `.mjs` 模块保持 `<= 600` 有效行、函数 `<= 120` 行、圈复杂度 `<= 20`、零循环依赖；`src/ui/parts/**` 虽未纳入 `.mjs` ESLint 规则，同样坚持按职责小模块拆分并在每次 UI 变更后执行 `npm run sync:ui` 保持 AGY/DSH 双端一致与三平台全离线 CI 通过。
