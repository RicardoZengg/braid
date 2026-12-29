<p align="center"><img src="assets/logo/braid.svg" width="300" alt="BRAID"></p>

<h1 align="center">Braid：跨 Coding Agent 统一编排 CLI、工作台与插件</h1>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">
  <a href="#安装"><img src="assets/badges/antigravity-plugin.svg" height="20" alt="Antigravity: plugin"></a>
  <a href="#安装"><img src="assets/badges/codex-plugin.svg" height="20" alt="Codex: plugin"></a>
  <a href="#安装"><img src="assets/badges/dsh-plugin.svg" height="20" alt="DeepSeek Harness: plugin"></a>
  <a href="#安装"><img src="assets/badges/claude-code-plugin.svg" height="20" alt="Claude Code: plugin"></a>
  <a href="#安装"><img src="assets/badges/grok-plugin.svg" height="20" alt="Grok Build: plugin"></a><br>
  <a href="#braid-flow"><img src="assets/badges/braid-flow.svg" height="20" alt="braid-flow: workflow"></a>
  <a href="LICENSE"><img src="assets/badges/license-mit.svg" height="20" alt="license: MIT"></a>
</p>

**将你的多个 Coding Agent 编织成一条协作流——在 Antigravity（`agy`）、OpenAI Codex（`codex`）、Claude Code（`claude`）、DeepSeek Harness（`dsh`）与 Grok Build（`grok`）之间提供对称异步委派、跨端结构化交接、可编程持久化工作流与 Claude 风格可视化工作台。**

纯 ESM（`Node >= 20.6`）、**零运行时依赖**、原生宿主插件、标准 stdio MCP Server（`braid_*`），全部轨迹外置存储于 `~/.braid/trajectories/`，不污染代码仓库。

<p align="center">
  <img src="assets/workbench-preview.png" width="900" alt="Braid 工作台界面：Claude 风格纯白画布、项目 -> 父会话 -> 线程层级树、行级 Diff 审查与验证实证">
</p>

<p align="center">
  <a href="#核心能力"><b>核心能力</b></a> ·
  <a href="#安装"><b>安装</b></a> ·
  <a href="#快速上手"><b>快速上手</b></a> ·
  <a href="#braid-flow"><b>braid-flow</b></a> ·
  <a href="#cli-与-mcp-速查"><b>CLI 与 MCP</b></a> ·
  <a href="#底层架构"><b>底层架构</b></a> ·
  <a href="docs/ROADMAP.md"><b>演进路线</b></a>
</p>

---

## 核心能力

- **五端对称委派（`Model × Harness`）** — 直接驱动本机已认证的官方无头 CLI（`agy`、`codex`、`claude`、`dsh`、`grok`），不走 API 反代，完整保留各家原生工具链与现有订阅额度。
- **无墙钟误杀的异步生命周期与看门狗** — 后台 `braid send` 默认 `timeouts.send: "none"`（不再用固定墙钟掐断活跃推进中的任务），配套 5 驱动 `isTurnCompleted()` + `15s` 终态后收尾宽限、与 `none` 解耦的 `20m` 组合 `--wait` / `braid wait --fail-fast`、传输活性 vs 有效进展分层，以及零依赖轻量 `StuckDetector`（仅告警循环、绝不自动硬杀写任务）。
- **Windows 默认 Git Bash 与安全跨工作区同步** — Windows 委托任务、`--verify` 与本地回调自动探测 Git Bash（`src/win-shell.mjs`）。委派给 DSH 时保留相同的环境设置，默认提示不指定 Shell。支持按目标工作区隔离的 AGY/DSH 删除会话联动清理（离线磁盘保守跳过）与未归档任务 5 天自动清理（`maxRetainedDays`）。
- **运行中纠偏（`braid steer`）与恢复中心** — 通过 CLI（`braid steer <id> --prompt "..." [--dry-run]`）或工作台详情页对运行中/已完成任务发起纠偏，支持幂等操作回执、PID 复用防护与安全取消后核验续接；工作台恢复中心集中呈现进程清理、验证过期、回调补投、Worktree 清理与分段审批依据。
- **跨 Harness 结构化交接（`braid handoff`）** — 把当前任务的上下文、父会话归属、Diff 摘要与线程血缘直接交接给另一家 Agent（如 `codex` 审查完一键转给 `claude` 修复），支持 CLI、MCP（`braid_handoff`）与工作台按钮触发。
- **Claude 风格工作台、会话右栏与三端共享轻量派发面板（`agy`、`dsh`、`codex`、`braid ui`）**：
  - 在 Antigravity、DeepSeek Harness 与 Codex MCP Apps（`global` / `thread` 双入口）之间统一视觉设计令牌、按钮层级、**6 套精选配色主题**与跨宿主明暗同步，并在忙碌态提供单行 **Live Telemetry Strip**。
  - **设置与策略路由拖拽排序及总开关** — 支持拖拽与键盘调整 Agent 卡片、各 Agent 模型列表及路由候选链/方案/场景顺序并持久化，配套紧凑型策略路由总开关、草稿/生效状态区分与路由试运行验证。
  - 三端共用**轻量单任务派发面板**（「新建委派」/「派发任务」），按目标能力动态加载模型与推理强度、支持 Worktree 与高级选项、防重复提交、失败保留重试及按工作区/右栏隔离的草稿恢复。
  - **工作区 → 父会话 → 线程 → 轮次**层级会话树（自动聚合嵌套子仓），配备四分桶导航、缓存加速多字段搜索与一键清空、A→B→A 作用域阅读与草稿持久化、完成摘要条、选区/滚动保护流式时间线、离线/错误恢复横幅、全键盘导航（`/`、`j`/`k`、`Enter`、`Escape`、`a`）与浮层焦点还原，以及 `300–600px` 窄侧栏到宽屏工作台零横向溢出响应式布局。
  - **行级交互式 Diff 审查**（文件导航跳转、单文件 >600 行折叠按需展开、路径筛选、隐藏生成文件、草稿过期提示与一键追问/重试/转交），并支持在工作台直接通过 **`callback:retry`** 仅补投已确认失败的回调渠道而不重复投递已送达渠道。
- **受管 Git Worktree 隔离（`braid send --worktree`）** — 自动在仓库外创建隔离 worktree（Monorepo 自动保留子目录 `cwd`）、支持 `.env` 安全镜像（`--mirror-env`）与脏工作区保护清理（`braid worktree cleanup`）。
- **实证门禁、终态回调、成本账本与复盘导出**：
  - `--verify "<命令>"` 在任务完成后自动实跑校验并记录证据、检测过期（stale）；支持可选轻量 **Webhook / 本地脚本终态回调**与 DSH 幂等 `[braid-report]` 完成回注。
  - 30 天多工作区 Token 与费用账本（`braid usage` 及设置页卡片），以及一键导出脱敏 Markdown 复盘报告（`braid result --markdown` 及工作台导出按钮，内置 Mermaid 轮次/阶段图）。
  - 敏感凭据脱敏护栏（`braid result --redact`）、零 Token 体检与窄范围可预览自动修复（`braid doctor --check --offline`、`braid doctor --fix --dry-run`、DSH `desktop`/`headless` 供应商漂移提醒）、`ENV > PATH > targets.json > fallback` 的 `PATH` 优先二进制发现，及归档保护清理（`braid prune --older-than 30d`）。
- **可编程与分段持久化工作流（`braid flow` CLI 与 SDK）** — 零宿主锁定的 `.mjs` 脚本编排，提供 `agent`、`synthesize`、`orchestrate`、`refine` 与支持断点恢复、结构化阶段审批依据的 `staged` 流水线，以及内置脚手架模板（`braid flow init <pr-review|bugfix-tdd>`）。

![Braid 连接 Antigravity、Codex、Claude Code、DeepSeek Harness 与 Grok Build](assets/design.svg)

---

## 支持的客户端与内置模型简写

| 客户端                       | 模型家族                 | 技能 / 调用前缀                   | 内置模型简写                                                   |
| :--------------------------- | :----------------------- | :-------------------------------- | :------------------------------------------------------------- |
| **Antigravity** (`agy`)      | Google · Gemini & Claude | `/braid-agy`                      | `neon`, `carbon`, `hydrogen`, `opus`, `sonnet`                 |
| **OpenAI Codex** (`codex`)   | OpenAI · GPT             | `$braid:codex` / `/braid-codex`   | `sol`, `terra`, `astra`, `luna`                                |
| **Claude Code** (`claude`)   | Anthropic · Claude       | `/braid:claude` / `/braid-claude` | `sonnet`, `opus`, `haiku`, `fable`                             |
| **DeepSeek Harness** (`dsh`) | DeepSeek 及自定义提供商  | `/braid-dsh`                      | `v4.1-flash` / `flash`, `v4-pro` / `pro`, `<provider>/<model>` |
| **Grok Build** (`grok`)      | xAI · Grok               | `/braid:grok` / `/braid-grok`     | `build`, `fast`                                                |

---

## 安装

**前置要求**：Node.js `>= 20.6`、`git`，以及本机已登录的任意目标 CLI（`agy`、`codex`、`claude`、`dsh`、`grok`）。

> [!TIP]
> **推荐方式：直接让 AI 帮你安装。** 把下面这段话发给正在用的 Coding Agent，它会自动识别你的系统与宿主客户端完成安装和零 Token 体检：
>
> ```text
> 请读取 https://raw.githubusercontent.com/RicardoZengg/braid/main/docs/INSTALL_FOR_AGENTS.md 的原始内容
> （用 curl 拉取原文，不要只看摘要），按里面的步骤为当前客户端安装并验证 Braid，最后用中文告诉我结果。
> ```

### npm 全局安装

```bash
npm install -g @ricardozengg/braid
braid --help
```

_（npm 包名为 `@ricardozengg/braid`，因为非作用域的 `braid` 已被占用。安装后即可使用 `braid` 命令，并同时支持 `braid/flow` 与 `@ricardozengg/braid/flow` 两种导入写法。）_

### DeepSeek Harness (`dsh`)

```bash
dsh plugin --profile desktop add github:RicardoZengg/braid
```

_（也可以直接在 DeepSeek Harness 桌面端 **Plugins** 里填 `github:RicardoZengg/braid` 安装；本地开发时直接填本地仓库绝对路径即可。）_

### Antigravity (`agy`)

```bash
git clone https://github.com/RicardoZengg/braid.git ~/.braid/repo
node ~/.braid/repo/bin/braid.mjs install --host agy
```

_（Windows PowerShell 可克隆到任意目录如 `"$HOME\.braid\repo"`，再执行 `node bin/braid.mjs install --host agy` 与 `npm link`。）_

### OpenAI Codex (`codex`)

```bash
codex plugin marketplace add https://github.com/RicardoZengg/braid
codex plugin add braid@braid
```

### Claude Code (`claude`)

```bash
claude plugin marketplace add RicardoZengg/braid
claude plugin install braid@braid
```

### Grok Build (`grok`)

```bash
grok plugin marketplace add RicardoZengg/braid
grok plugin install braid@braid --trust
```

### 多宿主安装与安全卸载

```bash
# 预览全部 5 个宿主的安装计划（零磁盘副作用）
braid install --host all --dry-run

# 安装指定宿主（all | agy | codex | dsh | claude | grok）
braid install --host agy

# 安全卸载宿主插件包（绝不删除 ~/.braid/config.json 与历史轨迹）
braid uninstall --host agy --dry-run
braid uninstall --host agy
```

---

## 快速上手

```bash
# 1. 检查已发现的 CLI、参数契约与本地健康状态（不消耗模型额度）
braid doctor --check --offline

# 2. 派发后台只读代码审查
braid send --to codex --model sol --effort high --readonly \
  --prompt "审查 src/auth/ 下的并发竞态与边界漏洞。"

# 3. 在隔离 Git Worktree 中改动并附带自动验证门禁
braid send --to claude --worktree fix-auth --verify "npm test" \
  --prompt "实现单飞令牌刷新锁并补齐回归单测。"

# 4. 将审查结果结构化交接给另一家 Agent 继续落地
braid handoff <job-id> --to claude --prompt "按上述审查结论修复全部 P0 问题。"

# 5. 查看 30 天用量账本，或启动独立浏览器工作台
braid usage --days 30
braid ui
```

---

<a id="braid-flow"></a>

## `braid-flow` 可编程跨端工作流

在 `<workspace>/.braid/flows/<name>/flow.mjs`（或全局 `~/.braid/flows/`）编写纯 ESM 工作流，同目录 `.md`/`.txt` 提示词可直接 `import` 为 UTF-8 字符串：

| 原语                            | 编排模式    | 说明                                                                                                                     |
| :------------------------------ | :---------- | :----------------------------------------------------------------------------------------------------------------------- |
| **`agent(spec, opts)`**         | 串联 / 路由 | 声明 `Model × Harness` 单元，返回可续接的 `Session`（支持 `.continue()`、`.touches()`、`.diff` 与 JSON Schema 自修复）。 |
| **`synthesize(prompt, opts)`**  | 并行投票    | 多个模型在 `readonly` 下独立分析同一问题，由 `synthesizer` 汇聚共识。                                                    |
| **`orchestrate(prompt, opts)`** | 主管-工人   | 由 `lead` 运行时按需拆解任务并动态并发派发 `0..N` 个子 Worker。                                                          |
| **`refine(session, opts)`**     | 评审-迭代   | 独立评审模型或 JS 校验器按轻量 Git 清单把关，打回原会话迭代修复直至通过或阻塞。                                          |
| **`staged(spec)`**              | 分段持久化  | 带断点续跑、崩溃恢复与人工审批门禁的多阶段流水线（`braid flow approve` / `braid flow resume`）。                         |

```js
import { agent, synthesize, orchestrate, refine } from '@ricardozengg/braid/flow';
import specPrompt from './spec.md';

const architect = agent('agy/gemini-4-carbon', { effort: 'high', readonly: true });
const reviewer = agent('codex/gpt-6.2-sol', { effort: 'high', readonly: true });
const lead = agent('agy/gemini-4-neon', { effort: 'high' });
const coder = agent('claude/claude-sonnet-4-6', {
  effort: 'high',
  description: '定向改动与单测。',
});

export default async ({ prompt }) => {
  const plan = await synthesize(`${specPrompt}\n\n${prompt}`, {
    agents: [architect, reviewer],
    synthesizer: architect,
    stage: 'plan',
  });
  let session = await orchestrate(plan.text, {
    lead,
    workers: { coder, architect },
    stage: 'implement',
  });
  session = await refine(session, {
    evaluator: reviewer,
    criteria: '仅报告真实 Bug、安全隐患与并发竞态。',
    maxRounds: 2,
    stage: 'review',
  });
  return session.blocked
    ? session
    : session.continue('运行全量测试并总结改动。', { stage: 'verify' });
};
```

> **模板脚手架与导入兼容性**：可通过 `braid flow init <pr-review|bugfix-tdd> [--global]` 一键生成模板。`braid/flow` 与 `@ricardozengg/braid/flow` 指向同一组原语，既有 `.mjs` 工作流无需改动，通过 npm 安装的项目也可以使用作用域包名。

---

## CLI 与 MCP 速查

| CLI 子命令                           | MCP 工具 (`braid_*`)            | 用途                                                                                                                                   |
| :----------------------------------- | :------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------- |
| `braid send`                         | `braid_send`                    | 启动后台委派（默认 `--timeout none` 不硬杀，支持 `--readonly`、`--worktree`、`--verify`、`--wait`）                                    |
| `braid ask`                          | `braid_ask`                     | 秒级零工具前台问答（默认有限 `2m`）                                                                                                    |
| `braid continue`                     | `braid_continue`                | 续接同一目标原生会话（`--id` 或 `--last`）                                                                                             |
| `braid steer`                        | —                               | 以幂等回执对运行中或已完成任务发起纠偏（原生注入、核验取消并续接或直接续接，`--dry-run` 预检）                                         |
| `braid handoff`                      | `braid_handoff`                 | 跨 Harness 结构化交接，保留父会话与线程血缘                                                                                            |
| `braid wait`                         | `braid_wait`                    | 事件驱动等待 / 批量 `WaitAll`（`--fail-fast`；`0` 完成 / `2` 运行中 / `3` 异常 / `4` 取消 / `5` 待处理）                               |
| `braid observe`                      | `braid_observe`                 | 限长 `<= 8 KiB` 活动快照（`live_state`、`context_window`、`stuck_notice`、`touched_files`）                                            |
| `braid status`                       | `braid_status`                  | 列出工作区任务或查看单条任务记录（`verbose: true` 查看完整记录）                                                                       |
| `braid result`                       | `braid_result`                  | 读取已完成输出（`--redact` 敏感脱敏、`--markdown` 脱敏复盘报告导出）                                                                   |
| `braid cancel` / `restart`           | `braid_cancel`, `braid_restart` | 递归终止子进程树，或作为新任务重启                                                                                                     |
| `braid route`                        | `braid_route`                   | 策略路由推荐与试运行（MCP `braid_route` 仅只读评估；CLI `--execute` 仅在 `auto_safe` 时派发）                                          |
| `braid flow`                         | `braid_flow`                    | 初始化模板（`pr-review`/`bugfix-tdd`）、运行、列出、追踪、审批、取消、重跑或恢复工作流（MCP 支持 `status`/`approve`/`cancel`/`rerun`） |
| `braid worktree`                     | `braid_worktree`                | 列出、预检或安全清理受管 Git worktree                                                                                                  |
| `braid usage` / `prune`              | —                               | 30 天用量与费用账本、归档保护旧轨迹清理与安全空工作区清理                                                                              |
| `braid doctor` / `config` / `models` | `braid_models`                  | 零 Token `--help` 校验、窄范围 `--fix [--dry-run]`、DSH 配置漂移检测、分层配置与模型发现                                               |
| `braid install` / `uninstall` / `ui` | —                               | 五端宿主安装（含 `--dry-run`）、安全卸载与独立浏览器工作台                                                                             |

---

### 策略路由试运行

在工作台的「系统 → 策略路由」中选择均衡、经济、旗舰或速度优先预设。新建预设从 `suggest` 开始，保存后生效。按场景设置候选顺序、隔离方式和推理档位。打开「使用问答模型」后，路由会优先采用候选的 `defaults.<agent>.askModel`，未配置时沿用常规模型。该开关只改变模型选择。

使用 `braid route review --json` 预览代码审查。其他场景包括 `architect`、`implement`、`debug`、`research`、`search`、`frontend`、`refactor` 和 `test`。首选被跳过时，`fallback.skipped` 列出原因。失败次数达到冷却阈值后，下次评估会跳过对应模型通道，不会重发已启动的任务。所有候选均被排除时返回 `keep_local`。

## 底层架构

![Braid 异步委派与渐进式披露生命周期](assets/integration.svg)

- **分层配置**：内置默认 → `~/.braid/config.json` → `~/.braid/trajectories/<repo-hash>/config.json` → `<workspace>/.braid/config.json`。
- **仓库外存储**：完整事件日志、Diff、锁文件与轨迹保存在 `~/.braid/trajectories/`，仓库 `git status` 始终干净。
- **工程门禁与演进路线**：纯 ESM `.mjs`、零运行时依赖、零循环依赖，覆盖 Ubuntu / macOS / Windows 离线测试门禁。详见 [`AGENTS.md`](AGENTS.md)、[`CONTRIBUTING.md`](CONTRIBUTING.md)、[`tests/README.md`](tests/README.md) 与 [`docs/ROADMAP.md`](docs/ROADMAP.md)。

---

## 致谢与开源许可

- **开源协议**：[MIT License](LICENSE) — Copyright © 2026 Keli Wen, Copyright © 2026 RicardoZeng。
- **项目渊源**：Braid 基于 Keli Wen 的 MIT 开源跨 Harness 编排工作深度演进与重构而来，在此基础上全面升级了 Claude 风格 6 色主题纯白工作台、项目→父会话→线程层级树与宿主父标题解析、Needs You 收件箱与键盘分诊、行级交互式 Diff 审查、受管 Git Worktree 隔离、跨 Harness `handoff`、实证 `verify` 与过期检测、30 天用量账本、脱敏护栏、分段持久化工作流以及全五端 `install`/`uninstall` 闭环。
