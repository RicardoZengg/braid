# Braid 后续演进路线图（Roadmap）

> 本文档记录 **Braid** 在 `v1.0.0` 之后的演进状态与迭代规划（最后同步：2026-12-06）。整体按 **已合入 `main` 的 `v1.0.1` + `v1.1`（Wave 1 / Wave 2）→ `v1.1.0` 发版前收尾与打标 → 可信计量与按需扩展（`v1.2`）→ 需求驱动实验（`v2.0`）** 分阶段推进。

---

## 0. 当前已完成状态

### 已发布基线 · `v1.0.0`

- **核心运行时**：5 端对称委派（`agy`、`codex`、`claude`、`dsh`、`grok`）、后台生命周期（`send` / `ask` / `wait` / `observe` / `continue` / `cancel` / `restart`）、跨 Harness 结构化交接（`handoff`）、受管 Git Worktree 隔离（`worktree`）、`--verify` 实证校验与过期检测、脱敏与停滞护栏、`prune` 归档保护清理。
- **编排引擎**：`braid/flow` 四个函数式原语（`agent` / `synthesize` / `orchestrate` / `refine`）与分段持久化流水线（`staged` + 断点恢复 + 阶段前审批门禁）。
- **可视化工作台与交付**：Claude 风格多主题画布、项目 → 父会话 → 线程 → 轮次层级树、行级 Diff 折叠/批注/`continue`、全 5 端 `install`/`uninstall`、零运行时依赖纯 ESM 与三平台离线 CI。

### 已合入 `main`（待发版打标 `v1.1.0`）· `v1.0.1` & `v1.1` ✅

> 原 51 个工作区改动与 `v1.1 Wave 1` / `Wave 2` 已全部按 Conventional Commits 收口推送至 `origin/main`（`7c95625`），Ubuntu / macOS / Windows 三平台离线 CI 全绿。

- **可靠性与数据生命周期补洞（`v1.0.1`）**：
  - **工作区轨迹安全删除闭环**：`state.json` 持久化 `workspace_root` 与 `workspace_exists`；新增 `src/trajectory-manage.mjs`（单段目录名、防软链/junction、canonical `realpath`、`state.lock` 串行保护与安全校验），统一接入 Sidecar `POST /api/trajectory/delete`、DSH `/api/braid/ctl`、设置页「删除记录」入口及 CLI `braid prune --all --empty-workspaces` / `--trajectory <id>`；统一 `pruneExpiredJobs` 保护未完成工作流子任务并清理 `state.sessions[id]` 与 staged 产出。
  - **Codex 瞬时重连容错与品牌焕新**：修复 `src/drivers/codex.mjs` 中途可恢复重连后（`turn.completed` 且 `exit_code === 0`）误判失败的问题；全仓图标统一升级为原创「棱镜经纬织结」（SVG/PNG/Logo 与双宿主前端同步）；加固 Windows 临时目录卸载 `EBUSY` 重试。
- **日常可信体验闭环（`v1.1 Wave 1`）**：
  - **实时流式时间线与双端 SSE**：新增 `src/job-events-stream.mjs` 增量 `byteOffset` NDJSON 解析器（不破坏 `observe <= 8 KiB` 契约）；Sidecar SSE 覆盖 `jobs/`、repo-family 兄弟 worktree、动态 `repo-index` 监听与选中任务节流刷新；DSH 宿主新增 `GET /api/braid/events` 推送与写操作广播，双端对齐可见态降级与活跃降频轮询；DSH 驱动 `thinking` 阶段保活。
  - **DSH 左侧主侧栏与工作台人机工程**：注册 `sidebar.panellist`、`main`（完整 `mountWorkbench`）与 `settings.section.icon` 插槽；导航拆分为 **进行中 / 待处理 / 已完成 / 台账归档** 四分桶；支持 `--caller-host` / `--caller-session` / `--caller-title` 透传并将命令行派发归入 `__cli__` 分组。
  - **Diff 筛选、草稿持久化与交接可见性**：支持按路径搜索与一键隐藏 lockfile / 生成产物；持久化逐行批注与续问草稿并在工作区/Diff 变动时提示过期；详情顶栏、元数据侧栏与轮次条补全可点击的 `handed_off_from` 交接徽标。
  - **批量归档与窄范围可预览 `doctor --fix`**：补齐工作台侧栏（含已完成一键全归档）与设置页批量归档；新增 `braid doctor --fix [--dry-run]`（仅自动修复安全空轨迹、当前工作区陈旧锁与失效 `repo-index`，不静默改写配置/worktree）与 DSH `desktop` / `headless` 供应商配置漂移检测（CLI + 设置页体检）。
- **开箱即用与分发自动化（`v1.1 Wave 2`）**：
  - **npm 作用域包与自动化发版**：根包名敲定为 `@ricardozengg/braid`（`publishConfig.access = "public"`），`src/flow/loader.mjs` 同时兼容 `'braid/flow'` 与 `'@ricardozengg/braid/flow'`；新增 `.github/workflows/release.yml`（9 处版本号与 `npm pack` 泄漏检查、三平台全量测试、幂等 GitHub Release 与配置 `NPM_TOKEN` 时自动 `npm publish`）；`src/update-check.mjs` 切至 GitHub Releases API（`releases/latest`）。
  - **分段工作流审批依据与内置模板**：审批暂停卡片与 CLI 输出直接展示上一阶段关键产出、变更文件清单与 `--verify` 实证状态，支持一键批准推进；新增 `braid flow init <pr-review|bugfix-tdd>` 内置 2 个可直接修改的 `.mjs` 模板。
  - **一键导出脱敏 Markdown 复盘**：新增 `src/export-markdown.mjs`，复用 `redactSensitiveText` 与 Mermaid 阶段/轮次图渲染，统一打通工作台导出按钮、Sidecar `/api/export-markdown`、DSH `export-markdown` 与 CLI `braid result --markdown`。

---

## 1. 近期计划 · `v1.1.0` 发版前收尾

`v1.1` 功能主体已全部落地，正式打标 `v1.1.0` 前需先收口 2 项实机宿主安装修复与发版流程：

- **宿主安装器实机问题修复（阻塞发版体验）**：
  - **Antigravity Windows 运行中 sidecar 原地更新**：修复 `src/installer.mjs` 在 `installForAgyHost` 中先 `fs.rmSync(sidecarsRoot)` 导致 Windows 下运行中 sidecar 目录锁触发 `EPERM` 并误删 `sidecar.json` 的缺陷，改为原地覆写并仅清理过期兄弟项。
  - **DSH `@ricardozengg/braid` 包名平滑迁移与卸载兼容**：修复 `src/installer-hosts.mjs` 在安装前检测旧 `braid` 注册并先移除再 `add`（避免与 `@ricardozengg/braid` 重复加载），同步更新 `uninstallDsh` 兼容新旧包名。
  - **本机三宿主同步验收**：修复后重跑 `node bin/braid.mjs install` 与 `node bin/braid.mjs install --host dsh`，实机核验 Antigravity（恢复 `sidecar.json` 与 `braid-flow`）、Codex（刷新插件缓存 `flow init`）与 DSH（单条 `@ricardozengg/braid` 软链）。
- **`v1.1.0` 正式发版打标**：
  - 按 `CONTRIBUTING.md` §6 同步全部 9 处版本号至 `1.1.0`，生成 `releases/assets/braid-1.1.0-overview.png` 与 `docs/releases/v1.1.0.md`；
  - 推送 `v1.1.0` annotated tag 触发 `.github/workflows/release.yml` 自动发布 GitHub Release（若已配置 `NPM_TOKEN` 则自动发布 `@ricardozengg/braid@1.1.0`）。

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
