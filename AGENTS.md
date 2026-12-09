# AGENTS.md

> `CLAUDE.md` is a symlink to this file so all coding-agent harnesses share one entry.

## Engineering & Modularity Invariants

1. **Pure ESM & Zero Runtime Dependencies**: Target Node `>=20.6` using `.mjs` modules only, `node:` prefixes for built-ins, and explicit `.mjs` extensions on relative imports. **Never add runtime `dependencies`**; tooling belongs strictly in `devDependencies` and must not enter `package.json` `"files"`.
2. **Thin Entrypoints (`src/cli.mjs`, `src/mcp/braid-mcp.mjs`)**: Keep entry files strictly to argument/RPC dispatch and public re-exports—never accumulate state persistence, worker execution, diagnostics, or subcommand bodies inside a single file.
3. **Module Responsibilities**:
   - **Core runtime & CLI**: `src/cli-args.mjs` (flags/prompts/help), `src/job-store.mjs` & `src/state-lock.mjs` (state, locks & trajectories), `src/job-manage.mjs` & `src/trajectory-manage.mjs` (job/trajectory lifecycle & safe deletion), `src/job-diagnostics.mjs`, `src/observation.mjs`, `src/context-window.mjs` & `src/job-events-stream.mjs` (bounded `observe`, fine-grained `live_state`, context watermarks, `failure_certainty` & incremental NDJSON timelines), `src/job-worker.mjs`, `src/worker-shared.mjs`, `src/job-callbacks.mjs`, `src/dsh-report-reinject.mjs`, `src/watch-wait.mjs`, `src/batch-wait.mjs`, `src/process-tree.mjs` & `src/stream-worker.mjs` (detached workers, terminal webhooks/scripts, DSH idempotent report reinjection, event-driven wait & early-exit `--fail-fast`, descendant PID tracking & NDJSON streaming), `src/commands/{dispatch,lifecycle,cancel-tree,admin,flow,worktree}.mjs` (CLI subcommands).
   - **Isolation, safety, diagnostics & export**: `src/handoff.mjs` (cross-harness handoff), `src/worktree.mjs` & `src/repo-family.mjs` (managed worktrees & nested-repo/family lookup), `src/verify-runner.mjs` (`--verify` evidence & staleness), `src/usage-ledger.mjs` (30-day usage ledger), `src/guardrails.mjs` (redaction & stall warnings), `src/export-markdown.mjs` (redacted Markdown debrief export), `src/doctor-hygiene.mjs`, `src/dsh-config-drift.mjs` & `src/contract-check.mjs` (`doctor --check`/`--fix`, DSH profile drift & `--help` contract checks), `src/update-check.mjs` (GitHub Releases update probe).
   - **Programmable workflows (`src/flow/*`)**: `braid/flow` / `@ricardozengg/braid/flow` primitives (`agent`/`synthesize`/`orchestrate`/`refine`/`staged`), `runtime`/`staged-runner`/`checkpoint`/`approval-evidence`, `loader` (dual specifier compat), `git-delta`, `schema`, `templates` (`braid flow init`), `trace`/`trace-render` & `skill-template`.
   - **Config, drivers, hosts & UI**: `src/config.mjs`, `src/config-defaults.mjs`, `src/config-patch.mjs`, `src/model-catalog.mjs` & `src/targets.mjs` (layered config, patch validation & binary discovery), `src/drivers/{agy,agy-protocol,codex,claude,dsh,dsh-protocol,grok,reconnect-utils}.mjs` (target harnesses & shared reconnect tolerance), `src/installer.mjs`, `src/installer-hosts.mjs` & `src/installer-templates.mjs` (5-host bundles), `src/mcp/{braid-mcp,tools,flow-tool,exec,in-process}.mjs` (stdio MCP & in-process read-only fast path), `src/sidebar-state.mjs`, `src/board-cache.mjs`, `src/session-tree.mjs`, `src/host-sessions.mjs`, `src/host-session-sync.mjs`, `src/control-actions.mjs`, `src/sidecar/*`, `src/ui/parts/*` + `src/ui/sync-dsh-client.mjs`, `dsh/*` (Antigravity/DSH sidebars, SSE, deleted-session sync & Workbench UI).
4. **Hard Anti-Bloat Gates**: Every `.mjs` module must stay `<= 600` effective lines (`max-lines`), functions `<= 120` lines (`max-lines-per-function`), nesting `<= 4` (`max-depth`), cyclomatic complexity `<= 20` (`complexity`), with zero circular imports (`import-x/no-cycle`). Frontend `src/ui/parts/*` is additionally guarded by `tests/hosts/ui-guardrails.test.mjs` (`lineRatchet <= 500` for new parts, `colorGuard` token-only chrome, `i18nParity`, `lazyInit`) and the `dsh/client.js` size ratchet in `tests/hosts/ui-keyed-patch-and-throttle.test.mjs`.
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
