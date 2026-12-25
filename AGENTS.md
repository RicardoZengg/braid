# AGENTS.md

> `CLAUDE.md` is a symlink to this file so all coding-agent harnesses share one entry.

## Engineering & Modularity Invariants

1. **Pure ESM & Zero Runtime Dependencies**: Target Node `>=20.6` using `.mjs` modules only, `node:` prefixes for built-ins, and explicit `.mjs` extensions on relative imports. **Never add runtime `dependencies`**; tooling belongs strictly in `devDependencies` and must not enter `package.json` `"files"`.
2. **Thin Entrypoints (`src/cli.mjs`, `src/mcp/braid-mcp.mjs`)**: Keep entry files strictly to argument/RPC dispatch and public re-exports—never accumulate state persistence, worker execution, diagnostics, or subcommand bodies inside a single file.
3. **Module Responsibilities**:
   - **Core runtime & CLI**: `src/cli-args.mjs` (flags/prompts/help & timeout policy), `src/dispatch-service.mjs` (structured send/continue/restart service shared by CLI & control plane), `src/job-store.mjs` & `src/state-lock.mjs` (state, locks & trajectories), `src/job-manage.mjs`, `src/job-diff.mjs` & `src/trajectory-manage.mjs` (job/trajectory lifecycle, workspace-vs-base diff & safe deletion), `src/job-diagnostics.mjs`, `src/observation.mjs`, `src/stuck-detector.mjs`, `src/context-window.mjs`, `src/job-events-stream.mjs` & `src/job-events-normalizers.mjs` (bounded `observe`, fine-grained `live_state`, layered progress vs transport liveness, advisory loop detection, context watermarks, `failure_certainty` & incremental NDJSON timelines), `src/job-worker.mjs`, `src/worker-shared.mjs`, `src/win-shell.mjs` (Windows Git Bash probe, delegated shell env & `shell` option), `src/job-callbacks.mjs`, `src/dsh-report-reinject.mjs`, `src/watch-wait.mjs`, `src/batch-wait.mjs`, `src/process-tree.mjs` & `src/stream-worker.mjs` (detached workers, terminal webhooks/scripts, DSH idempotent report reinjection, event-driven wait & early-exit `--fail-fast`, descendant PID tracking & NDJSON streaming), `src/commands/{dispatch,lifecycle,cancel-tree,admin,flow,worktree}.mjs` (CLI subcommands).
   - **Isolation, safety, diagnostics & export**: `src/handoff.mjs` (cross-harness handoff), `src/worktree.mjs` & `src/repo-family.mjs` (managed worktrees & nested-repo/family lookup), `src/verify-runner.mjs` (`--verify` evidence & staleness), `src/usage-ledger.mjs` (30-day usage ledger), `src/guardrails.mjs` (redaction & stall warnings), `src/export-markdown.mjs` (redacted Markdown debrief export), `src/doctor-hygiene.mjs`, `src/dsh-config-drift.mjs` & `src/contract-check.mjs` (`doctor --check`/`--fix`, DSH profile drift & `--help` contract checks), `src/update-check.mjs` (GitHub Releases update probe).
   - **Programmable workflows (`src/flow/*`)**: `braid/flow` / `@ricardozengg/braid/flow` primitives (`agent`/`synthesize`/`orchestrate`/`refine`/`staged`), `runtime`/`staged-runner`/`checkpoint`/`approval-evidence`, `loader` (dual specifier compat), `git-delta`, `schema`, `templates` (`braid flow init`), `trace`/`trace-render` & `skill-template`.
   - **Config, drivers, hosts & UI**: `src/agent-registry.mjs`, `src/host-registry.mjs` & `src/driver-capabilities.mjs` (single-source target/host specs & capabilities), `src/config.mjs`, `src/config-defaults.mjs`, `src/config-patch.mjs`, `src/model-catalog.mjs`, `src/model-parsers.mjs` & `src/targets.mjs` (layered config, patch validation, model parsing & binary discovery), `src/drivers/{agy,agy-protocol,codex,claude,dsh,dsh-protocol,grok,reconnect-utils,stream-session}.mjs` (target harnesses, shared stream session & reconnect tolerance), `src/installer.mjs`, `src/installer-hosts.mjs`, `src/installer-codex-cache.mjs` & `src/installer-templates.mjs` (5-host bundles & Windows cache recovery), `src/mcp/{braid-mcp,tools,exec,in-process,codex-app,codex-view}.mjs` (stdio MCP, Codex Apps views & in-process read-only fast path), `src/codex-board.mjs`, `src/sidebar-state.mjs`, `src/sidebar-detail.mjs`, `src/board-cache.mjs`, `src/session-tree.mjs`, `src/host-sessions.mjs`, `src/host-session-sync.mjs`, `src/control-actions.mjs`, `src/sidecar/{server,routes,security,sse,sse-watch,static-cache,sidecar-bridge}.*`, `src/ui/parts/*` (incl. `ui-bridge-contract.js` & `ui-store.js`) + `src/ui/sync-dsh-client.mjs`, `dsh/{index,session-resolve,client-bridge,client}.*` (Antigravity/DSH/Codex sidebars, SSE, deleted-session sync & Workbench UI).
4. **Architecture & UI Guardrails**: Keep module boundaries cohesive with zero circular imports (`import-x/no-cycle`)—do not split cohesive modules just to chase mechanical line-count or bundle-size ceilings. Frontend `src/ui/parts/*` is guarded by `tests/hosts/ui-guardrails.test.mjs` (`colorGuard` token-only chrome, `i18nParity`, `lazyInit`) and zero-drift bundle sync in `tests/hosts/ui-keyed-patch-and-throttle.test.mjs`.
5. **Contract Stability**: Preserve CLI flags, job exit codes (`0/2/3/4/5`), `<= 8 KiB` bounded `observe` JSON, out-of-tree `~/.braid/trajectories/` storage, public exports (`durationToMs`, `repoRoot`, `workspaceStateDir`, `parseCliArgs`, `JOB_EXIT_CODES`, `main`, and dual-specifier `braid/flow` / `@ricardozengg/braid/flow` primitives), and stdio MCP behavior.

## Scenario Routing

Load only the guide for the phase you are in:

| When you are…                                                              | Read                                                                                                                          |
| :------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------- |
| Checking completed milestones, pre-release items, or future plans          | [`docs/ROADMAP.md`](docs/ROADMAP.md)                                                                                          |
| Setting up, running change-surface checks, labeling, or cutting a release  | [`CONTRIBUTING.md`](CONTRIBUTING.md)                                                                                          |
| Adding, updating, or retiring a model shortcut or default                  | [`CONTRIBUTING.md` (§5 Model Update & Retire Checklist)](CONTRIBUTING.md#5-model-update--retire-checklist)                    |
| Writing tests, reusing helpers/fakes, or checking verification blind spots | [`tests/README.md`](tests/README.md)                                                                                          |
| Trimming diff bloat before review or planning architectural cleanup        | [`SIMPLIFY.md`](SIMPLIFY.md)                                                                                                  |
| Reviewing a PR (risk depth, core lenses, findings & convergence)           | [`REVIEW.md`](REVIEW.md)                                                                                                      |
| Filing an issue or writing a human-first PR description                    | [`.github/ISSUE_TEMPLATE/`](.github/ISSUE_TEMPLATE/) & [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md) |

## Base Verification Gate

Run `npm run lint`, `npm run format:check`, and `npm test` before finishing any change (plus `node bin/braid.mjs install` whenever installer/skill templates or `src/mcp/` change, and `npm run sync:ui` whenever `src/ui/` or `dsh/client-bridge.js` changes).

## Pirten 会话自动交接规则（仅限 Codex CLI）

本节仅适用于模型供应商为 Pirten 的 Codex CLI 会话。Pirten 单会话上限为 100 次调用或 250K 输入 tokens，且未启用上下文压缩。

### 计数与触发

长任务中持续跟踪当前会话累计助手/工具轮次和输入上下文用量。正常阶段持续推进开发、验证与排查。满足以下任一条件时立即交接：

- 累计助手/工具轮次达到 **78～80 轮**。
- 估算输入上下文接近 **180K～200K tokens**。长日志或大文件较多时提前交接。

### 写入交接文件并停止

立即将手头的最小改动收尾到可编译或可定位问题的状态，避免开启新的大规模重构。在项目根目录创建或覆盖 `HANDOFF.md`，按顺序写全以下五节：

1. **当前总目标与验收标准**：用一句话说明最终目标和通过条件。
2. **已完成改动清单**：逐项列出修改过的文件路径、关键函数或符号及改动要点。
3. **已运行验证与真实结果**：列出执行过的命令、通过项、仍失败的项目，并原样摘录关键报错。
4. **未完成事项与下一步第一条指令**：按顺序写明新会话接手后立即执行的 1～3 步。
5. **关键约束与已排雷结论**：明确不可触碰的边界，以及已尝试但行不通的方案。

写完后向用户原样发送以下提示，随后停止当前会话的工作：

> 当前会话已接近 80 轮安全交接点，我已把完整进度、文件清单与下一步指令写入 `HANDOFF.md`。请新开一个会话，首句直接发送：`阅读 HANDOFF.md 继续执行`，即可无缝续接。

### 新会话接手

当用户要求阅读 `HANDOFF.md` 继续执行时，先完整读取项目根目录的 `HANDOFF.md` 及其中提到的关键文件，再从「下一步第一条指令」继续，避免重复已完成的改动。全部任务验收通过后，可按需更新或清理 `HANDOFF.md`。
