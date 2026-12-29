<p align="center"><img src="assets/logo/braid.svg" width="300" alt="BRAID"></p>

<h1 align="center">Braid — Unified Cross-Harness Coding Agent Orchestrator</h1>

<p align="center"><a href="README.md">English</a> | <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">
  <a href="#installation"><img src="assets/badges/antigravity-plugin.svg" height="20" alt="Antigravity: plugin"></a>
  <a href="#installation"><img src="assets/badges/codex-plugin.svg" height="20" alt="Codex: plugin"></a>
  <a href="#installation"><img src="assets/badges/dsh-plugin.svg" height="20" alt="DeepSeek Harness: plugin"></a>
  <a href="#installation"><img src="assets/badges/claude-code-plugin.svg" height="20" alt="Claude Code: plugin"></a>
  <a href="#installation"><img src="assets/badges/grok-plugin.svg" height="20" alt="Grok Build: plugin"></a><br>
  <a href="#braid-flow"><img src="assets/badges/braid-flow.svg" height="20" alt="braid-flow: workflow"></a>
  <a href="LICENSE"><img src="assets/badges/license-mit.svg" height="20" alt="license: MIT"></a>
</p>

**Weave your coding agents together — symmetric async delegation, cross-harness handoff, programmable workflows, and a Claude-style Workbench across Antigravity (`agy`), OpenAI Codex (`codex`), Claude Code (`claude`), DeepSeek Harness (`dsh`), and Grok Build (`grok`).**

Pure ESM (`Node >= 20.6`) with **zero runtime dependencies**, native host plugins, stdio MCP server (`braid_*`), and out-of-tree state (`~/.braid/trajectories/`).

<p align="center">
  <img src="assets/workbench-preview.png" width="900" alt="Braid Workbench — Claude-style pure-white canvas with Project -> Parent Session -> Thread tree, live inspection, Diff review, and verification status">
</p>

<p align="center">
  <a href="#highlights"><b>Highlights</b></a> ·
  <a href="#installation"><b>Installation</b></a> ·
  <a href="#quick-start"><b>Quick Start</b></a> ·
  <a href="#braid-flow"><b>braid-flow</b></a> ·
  <a href="#cli--mcp-reference"><b>CLI & MCP</b></a> ·
  <a href="#architecture"><b>Architecture</b></a> ·
  <a href="docs/ROADMAP.md"><b>Roadmap</b></a>
</p>

---

## Highlights

- **Symmetric 5-Harness Delegation (`Model × Harness`)** — Drive your locally authenticated official CLIs (`agy`, `codex`, `claude`, `dsh`, `grok`) natively without API proxies, preserving each harness's native tools and subscriptions.
- **Non-Destructive Async Lifecycle & Advisory Watchdog** — Background `braid send` defaults to `timeouts.send: "none"` (no arbitrary wall-clock kill on active runs), backed by 5-driver `isTurnCompleted()` + `15s` post-completion teardown grace, decoupled `20m` combined `--wait` / `braid wait --fail-fast`, layered progress vs. transport liveness, and a zero-dependency advisory `StuckDetector` (loop alerts without auto-killing write tasks).
- **Windows Git Bash Default & Safe Cross-Workspace Sync** — Auto-probes Git Bash on Windows (`src/win-shell.mjs`) for delegated workers, `--verify`, and local callbacks. DSH targets receive the same environment without a prompt telling them which shell to use. Deleted Antigravity/DSH host sessions sync per target workspace with offline-disk protection and 5-day non-archived retention (`maxRetainedDays`).
- **In-Flight Steering (`braid steer`) & Recovery Center** — Steer running or finished jobs via CLI (`braid steer <id> --prompt "..." [--dry-run]`) or the Workbench inspector with idempotent receipts, PID-reuse protection, and explicit cancel-and-continue verification; inspect actionable recovery evidence (worker/teardown, verification staleness, callback delivery, worktree cleanup, and staged approvals) directly in the Workbench.
- **Cross-Harness Structured Handoff (`braid handoff`)** — Transfer an existing task's context, parent session attribution, diff summary, and thread lineage from one harness to another (e.g. `codex` review → `claude` implementation) via CLI, MCP (`braid_handoff`), or Workbench button.
- **Claude-Style Workbench, Right Sidebar & Shared Dispatch Panel (`agy`, `dsh`, `codex`, `braid ui`)**:
  - Unified visual design tokens & button hierarchy across Antigravity, DeepSeek Harness, and Codex MCP Apps (`global` & `thread` views), with **6 selectable accent palettes** + cross-host dark/light theme sync and a single-row **Live Telemetry Strip** when tasks are busy.
  - **Drag-and-Drop Settings & Policy Routing Controls** — Reorder Agent cards, per-Agent model lists, and routing candidate/profile/rule chains with keyboard fallback and persisted order, paired with a compact Routing master switch, draft vs. active state, and live route dry-run previews.
  - **Shared lightweight single-task dispatch panel** (`New Delegation` / `Dispatch Task`) across all three desktop hosts with per-target capability-aware model/effort overrides, worktree & advanced options, duplicate-submit protection, error retry, and isolated per-workspace/sidebar drafts.
  - Hierarchical **Workspace → Parent Session → Thread → Turns** tree (including nested sub-repo aggregation) with 4-bucket navigation (**Active / Needs You / Done / Archived**), multi-field cached search + clear button, A→B→A scoped reading/draft persistence, completion summaries, selection/scroll-safe live timelines, offline/error recovery banners, full keyboard navigation (`/` / `j` / `k` / `Enter` / `Escape` / `a`) with modal focus restoration, and zero-overflow responsive layouts (`300–600px` narrow sidebar & full workbench).
  - **Interactive line-level Diff review** with file jump nav, `>600`-line fold-and-expand, path filtering, hide-lockfiles toggle, stale-draft detection, and one-click continue/retry/handoff; plus **Workbench `callback:retry`** for selectively redelivering failed webhook/command channels without duplicating already-delivered channels.
- **Managed Git Worktree Isolation (`braid send --worktree`)** — Spin up isolated out-of-tree Git worktrees (preserving monorepo subdir `cwd`), optional `.env` mirroring (`--mirror-env`), and dirty-check safe cleanup (`braid worktree cleanup`).
- **Verification Evidence, Callbacks, Cost Ledger & Diagnostics**:
  - `--verify "<cmd>"` runs post-task verification commands, records pass/fail evidence, and detects live staleness after subsequent workspace edits; optional lightweight terminal **webhook / local-command callbacks** and idempotent DSH `[braid-report]` reinjection.
  - 30-day multi-workspace usage & cost ledger (`braid usage` + Settings UI) and one-click redacted Markdown debrief export (`braid result --markdown` + Workbench export button with Mermaid timeline).
  - Secret redaction guardrails (`braid result --redact`), zero-token diagnostics + safe previewable auto-fix (`braid doctor --check --offline`, `braid doctor --fix --dry-run`, DSH `desktop`/`headless` provider drift detection), `PATH`-first target binary discovery (`ENV > PATH > targets.json > fallback`), and archive-safe retention pruning (`braid prune --older-than 30d`).
- **Programmable & Staged Persistent Workflows (`braid flow` CLI & SDK)** — Write zero-lock-in `.mjs` workflows using `agent`, `synthesize`, `orchestrate`, `refine`, and persistent `staged` pipelines with checkpoint/resume, structured stage-approval evidence, and starter templates (`braid flow init <pr-review|bugfix-tdd>`).

![Braid connects Antigravity, Codex, Claude Code, DeepSeek Harness, and Grok Build](assets/design.svg)

---

## Supported Harnesses & Built-in Model Shortcuts

| Harness                      | Model Family                | Skill / Command                   | Built-in Model Shortcuts                                       |
| :--------------------------- | :-------------------------- | :-------------------------------- | :------------------------------------------------------------- |
| **Antigravity** (`agy`)      | Google · Gemini & Claude    | `/braid-agy`                      | `neon`, `carbon`, `hydrogen`, `opus`, `sonnet`                 |
| **OpenAI Codex** (`codex`)   | OpenAI · GPT                | `$braid:codex` / `/braid-codex`   | `sol`, `terra`, `astra`, `luna`                                |
| **Claude Code** (`claude`)   | Anthropic · Claude          | `/braid:claude` / `/braid-claude` | `sonnet`, `opus`, `haiku`, `fable`                             |
| **DeepSeek Harness** (`dsh`) | DeepSeek & Custom Providers | `/braid-dsh`                      | `v4.1-flash` / `flash`, `v4-pro` / `pro`, `<provider>/<model>` |
| **Grok Build** (`grok`)      | xAI · Grok                  | `/braid:grok` / `/braid-grok`     | `build`, `fast`                                                |

---

## Installation

**Prerequisites:** Node.js `>= 20.6`, `git`, and whichever peer CLIs (`agy`, `codex`, `claude`, `dsh`, `grok`) you want to connect.

> [!TIP]
> **Agent-assisted install:** Paste this into any coding agent and it will detect your OS/host, install Braid, and run zero-token verification:
>
> ```text
> Read the raw text of https://raw.githubusercontent.com/RicardoZengg/braid/main/docs/INSTALL_FOR_AGENTS.md
> (curl it — do not work from a summary) and follow it to install and verify Braid for the harness you are running in.
> ```

### npm (global CLI)

```bash
npm install -g @ricardozengg/braid
braid --help
```

_(The package is scoped because the unscoped `braid` name is already taken on npmjs.org. This installs the `braid` binary and both `braid/flow` / `@ricardozengg/braid/flow` import specifiers.)_

### DeepSeek Harness (`dsh`)

```bash
dsh plugin --profile desktop add github:RicardoZengg/braid
```

_(Or install `github:RicardoZengg/braid` directly from the DSH Desktop **Plugins** sidebar. For local development, pass the local repo path.)_

### Antigravity (`agy`)

```bash
git clone https://github.com/RicardoZengg/braid.git ~/.braid/repo
node ~/.braid/repo/bin/braid.mjs install --host agy
```

_(On Windows PowerShell, clone anywhere such as `"$HOME\.braid\repo"` and run `node bin/braid.mjs install --host agy` + `npm link`.)_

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

### Multi-Host CLI Installer & Uninstaller

```bash
# Preview installation plan across all 5 hosts without writing to disk
braid install --host all --dry-run

# Install specific host(s) (all | agy | codex | dsh | claude | grok)
braid install --host agy

# Uninstall managed host bundles (never deletes ~/.braid/config.json or trajectories)
braid uninstall --host agy --dry-run
braid uninstall --host agy
```

---

## Quick Start

```bash
# 1. Verify discovered CLIs, CLI flag contracts, and local hygiene (zero tokens)
braid doctor --check --offline

# 2. Delegate a read-only code review in the background
braid send --to codex --model sol --effort high --readonly \
  --prompt "Review src/auth/ for race conditions and missing boundary checks."

# 3. Isolate edits in a managed Git worktree with automatic verification
braid send --to claude --worktree fix-auth --verify "npm test" \
  --prompt "Implement single-flight token refresh and add regression tests."

# 4. Hand off a finished review directly to another harness
braid handoff <job-id> --to claude --prompt "Apply the P0 fixes from this review."

# 5. Inspect 30-day usage & cost summary, or open the standalone Web Workbench
braid usage --days 30
braid ui
```

---

<a id="braid-flow"></a>

## `braid-flow` — Programmable Cross-Harness Workflows

Place reusable `.mjs` workflows in `<workspace>/.braid/flows/<name>/flow.mjs` (or global `~/.braid/flows/`). Neighboring `.md`/`.txt` prompts can be imported directly as UTF-8 strings.

| Primitive                       | Pattern              | Description                                                                                                                      |
| :------------------------------ | :------------------- | :------------------------------------------------------------------------------------------------------------------------------- |
| **`agent(spec, opts)`**         | Chaining / Routing   | Stateless `Model × Harness` worker returning a resumable `Session` (`.continue()`, `.touches()`, `.diff`, JSON `schema` repair). |
| **`synthesize(prompt, opts)`**  | Parallel Voting      | Fan out independent read-only analyses across multiple models and synthesize consensus.                                          |
| **`orchestrate(prompt, opts)`** | Orchestrator-Workers | Let a `lead` agent dynamically spawn `0..N` workers and return a resumable `Session`.                                            |
| **`refine(session, opts)`**     | Evaluator-Optimizer  | Evaluate diffs via an independent model or JS check and loop `.continue()` until passing or blocked.                             |
| **`staged(spec)`**              | Persistent Pipeline  | Multi-stage DAG with checkpointing, crash recovery, and human approval gates (`braid flow approve` / `braid flow resume`).       |

```js
import { agent, synthesize, orchestrate, refine } from '@ricardozengg/braid/flow';
import specPrompt from './spec.md';

const architect = agent('agy/gemini-4-carbon', { effort: 'high', readonly: true });
const reviewer = agent('codex/gpt-6.2-sol', { effort: 'high', readonly: true });
const lead = agent('agy/gemini-4-neon', { effort: 'high' });
const coder = agent('claude/claude-sonnet-4-6', {
  effort: 'high',
  description: 'Scoped edits & tests.',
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
    criteria: 'Flag real bugs, security holes, and concurrency issues only.',
    maxRounds: 2,
    stage: 'review',
  });
  return session.blocked
    ? session
    : session.continue('Run tests and summarize changes.', { stage: 'verify' });
};
```

> **Templates & import compatibility:** scaffold a starter workflow with `braid flow init <pr-review|bugfix-tdd> [--global]`. Both `braid/flow` and `@ricardozengg/braid/flow` resolve to the same primitives, so existing `.mjs` flows keep working while npm-installed projects can use the scoped specifier.

---

## CLI & MCP Reference

| CLI Subcommand                       | MCP Tool (`braid_*`)            | Purpose                                                                                                                                   |
| :----------------------------------- | :------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------- |
| `braid send`                         | `braid_send`                    | Launch async delegation (`--timeout none` default, `--readonly`, `--worktree`, `--verify`, `--wait`)                                      |
| `braid ask`                          | `braid_ask`                     | Fast foreground zero-tool Q&A (finite `2m` default)                                                                                       |
| `braid continue`                     | `braid_continue`                | Resume a native target session (`--id` or `--last`)                                                                                       |
| `braid steer`                        | —                               | Steer a running or finished job via native injection, verified cancel-and-continue, or resume (`--dry-run`)                               |
| `braid handoff`                      | `braid_handoff`                 | Structured cross-harness handoff preserving thread & parent context                                                                       |
| `braid wait`                         | `braid_wait`                    | Event-driven wait / batch `WaitAll` (`--fail-fast`; `0` done, `2` running, `3` error, `4` canceled, `5` attention)                        |
| `braid observe`                      | `braid_observe`                 | Bounded `<= 8 KiB` JSON snapshot (`live_state`, `context_window`, `stuck_notice`, `touched_files`)                                        |
| `braid status`                       | `braid_status`                  | List workspace jobs or inspect one job record (`verbose: true` for full detail)                                                           |
| `braid result`                       | `braid_result`                  | Read stored output (`--redact` secret masking, `--markdown` redacted debrief export)                                                      |
| `braid cancel` / `restart`           | `braid_cancel`, `braid_restart` | Transitive process-tree cancellation or restart as a new job                                                                              |
| `braid route`                        | `braid_route`                   | Policy routing recommendation & dry-run (`braid_route` is read-only; CLI `--execute` dispatches `auto_safe`)                              |
| `braid flow`                         | `braid_flow`                    | Init (`pr-review`/`bugfix-tdd`), run, list, trace, approve, cancel, rerun, or resume workflows (MCP: `status`/`approve`/`cancel`/`rerun`) |
| `braid worktree`                     | `braid_worktree`                | List, preflight, or safely clean up managed Git worktrees                                                                                 |
| `braid usage` / `prune`              | —                               | 30-day usage/cost ledger, archive-safe retention pruning, and safe empty-workspace cleanup                                                |
| `braid doctor` / `config` / `models` | `braid_models`                  | Zero-token `--help` checks, narrow `--fix [--dry-run]`, DSH config drift, layered config & models                                         |
| `braid install` / `uninstall` / `ui` | —                               | Multi-host bundle setup (`--dry-run`), safe uninstall, standalone Workbench                                                               |

---

### Preview a routing policy

Under Workbench → System → Policy routing, add a Balanced, Economy, Flagship, or Speed profile. New presets start in `suggest` mode and take effect on save. Set candidate order, isolation, and effort per scenario. **Use ask model** (`useAskModel`) selects each candidate’s `defaults.<agent>.askModel` when available, falling back to its regular model. It leaves the dispatch method unchanged.

Run `braid route review --json` to preview a review. Other preset scenarios are `architect`, `implement`, `debug`, `research`, `search`, `frontend`, `refactor`, and `test`. When the first choice is skipped, `fallback.skipped` lists the reasons. Once failures reach the cooldown threshold, subsequent evaluations skip that model channel. Running jobs are never resubmitted. If all candidates are excluded, the decision is `keep_local`.

## Architecture

![Braid async delegation lifecycle](assets/integration.svg)

- **Layered Config**: Built-in defaults → `~/.braid/config.json` → `~/.braid/trajectories/<repo-hash>/config.json` → `<workspace>/.braid/config.json`.
- **Out-of-Tree State**: All trajectories, event logs, diffs, and locks live under `~/.braid/trajectories/`, keeping your repository's `git status` clean.
- **Quality Gates & Roadmap**: Pure ESM `.mjs`, zero runtime dependencies, `0` circular imports, verified offline on Ubuntu, macOS, and Windows CI. See [`AGENTS.md`](AGENTS.md), [`CONTRIBUTING.md`](CONTRIBUTING.md), [`tests/README.md`](tests/README.md), and [`docs/ROADMAP.md`](docs/ROADMAP.md).

---

## Acknowledgements & License

- **License**: [MIT](LICENSE) — Copyright © 2026 Keli Wen, Copyright © 2026 RicardoZeng.
- **Origin & Inspiration**: Braid builds upon the MIT-licensed cross-harness orchestration work by Keli Wen, extended with a Claude-style multi-palette Workbench UI, hierarchical host parent-session tree, Needs You triage inbox, line-level Diff review, managed Git worktree isolation, structured cross-harness handoff, verification evidence tracking, 30-day usage ledger, secret redaction guardrails, staged persistent workflows, and full 5-host install/uninstall parity.
