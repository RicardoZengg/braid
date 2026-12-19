---
name: codex
description: Point-to-point headless delegation to OpenAI Codex (`codex`) via braid ($braid:codex). Delegate code review, second-opinion debugging, repository research, scoped implementation tasks, or (only when explicitly requested via Codex) raster image generation/editing to OpenAI Codex CLI. Model shortcuts include `sol`, `terra`, `astra`, `luna`. Use when you need explicit model/effort selection or an isolated detached braid session.
---

# $braid:codex — Delegate to OpenAI Codex (`codex`)

`$braid:codex` is a **persona-free** point-to-point delegation primitive. State the concrete task directly in `prompt`, and select `readonly: true` (research/review/verification) vs `readonly: false` (default writable workspace edits). Runs `unrestricted` by default unless `restricted: true` or `config.json` opts into OS sandboxing.

## 1. Preferred Path: Bundled `braid` MCP Tools

Always prefer the bundled `braid` MCP tools over raw shell command calls—they run outside host command sandboxing and block cleanly inside a single tool call without polling overhead:

1. **Dispatch (`braid_send`):**
   Call MCP tool `braid_send` with:
   - `cwd`: **required** absolute path of your current repository/workspace
   - `to`: `"codex"`
   - `prompt`: your task instructions
   - `readonly`: `true` for read-only inspection/review, `false` (default) when file edits are allowed
   - `restricted` *(optional)*: `true` to opt into strict OS sandboxing (defaults to `unrestricted`)
   - `model` *(optional)* / `effort` *(optional)* / `raw` *(optional)* / `timeout` *(optional, default `"none"` = no wall clock; e.g. `"60m"`)*
   - **Models & effort (verbatim shortcut contract)**: pass user model shortcuts **verbatim** to `model` / `--model` (`sol`, `terra`, `astra`, `luna`), pass explicit full model IDs or `<provider>/<model>` verbatim when specified, or omit `model` / `--model` when unspecified so `braid` uses effective target defaults (`~/.braid/config.json` and `<workspace>/.braid/config.json` defaults; pass `inherit` to defer to Codex CLI settings). **Never guess or expand version numbers (such as `gpt-6.0-*`) or append effort suffixes (such as `-medium`) on the host side**—always pass reasoning effort separately via `effort` / `--effort` (supported `--effort`: `low`, `medium`, `high`, `xhigh`) and let `braid` resolve shortcuts deterministically at runtime.
   - **Scoped verification & timeout hygiene**: In `--prompt` / `prompt`, instruct the sub-agent to run only targeted checks/tests for changed files and **avoid repeatedly running the full test suite** (or stashing/re-running baselines) inside the delegated turn—leave the final full test gate to the host session, and split broad multi-module tasks into smaller waves to avoid hitting timeouts.

2. **Collect (`braid_wait`):**
   Call MCP tool `braid_wait` with `{ "cwd": "<workspace>", "id": "<job_id>", "timeout": "20m" }` (or `{ "cwd": "<workspace>", "ids": ["<id1>", "<id2>"], "timeout": "20m" }` for batch WaitAll).
   - `braid_wait` blocks quietly until the detached worker(s) finish and returns `status` + full deliverable outputs in one shot.
   - **Batch vs. separate `braid_wait`:** pass `ids: [id1, id2, ...]` when the next step needs all parallel outputs together (e.g., merging multi-module reviews or validating parallel subtasks together)—wakes the host only once. Issue separate `braid_wait` calls when parallel jobs are independent with uneven runtimes (e.g., 2 min vs. 15 min) and you want to act on whichever finishes first.
   - If `exit_code === 2` (`status === "running"`), call `braid_wait` again (batch timeout returns bounded <= 8 KiB JSON without duplicating completed bodies).
   - If `exit_code === 5` (`status === "attention"`), ask the user before calling `braid_continue`.

3. **Follow-up / Peek / Fast Q&A:**
   - Multi-turn continuation in the same codex session: `braid_continue` (`cwd`, `id` or `last: true`, `prompt` with only the delta instruction) -> then `braid_wait` on the new job ID.
   - Mid-flight bounded snapshot (<= 8 KiB JSON with `phase` and `touched_files`): `braid_observe` (`cwd`, `id`).
   - Fast zero-tool foreground Q&A: `braid_ask` (`cwd`, `to: "codex"`, `prompt`).
   - Cancel: `braid_cancel` (`cwd`, `id`).

4. **Result Handling & Evidence Boundaries:**
   - Preserve codex's `file:line` citations, observed facts vs inferences, and severity ordering verbatim.
   - Never mask a failed or incomplete delegation with a silent host-side substitute—surface the delegation failure first.
   - When `readonly: true` was used for a review, present the findings before auto-applying controversial edits if the user only asked for a review.

- **Soft routing (read-only suggestion):** For an external delegation expected to take 1-2+ min with a self-contained task description, optionally call read-only `braid_route` (MCP) or `braid route --json` (CLI) first to see a suggested target and exclusion reasons; only present the suggestion to the user (never auto-dispatch from it), and keep the work local when the result is `keep_local`.

- **Parent-as-decision-maker** — an early-exit wait (`5` / attention) may carry a bounded `pending_decision` (`kind`, `summary`, `options`, `resume`):
  - Decide in-authority choices yourself (technical approach, implementation detail, non-destructive gates) and answer with `braid_continue {cwd, id, prompt}`.
  - Summarize out-of-bounds decisions to the user first (product direction, destructive migration, external contract change, ambiguous requirements), then relay their answer.
  - Children are headless and never wait on stdin: they emit a `<braid-decision>` block and end their turn. Never leave a job blocked on a decision you are allowed to make.

## 2. CLI Fallback (only if `braid` MCP server is unavailable)

Run unsandboxed in your workspace directory:
```bash
node "<skill-dir>/../../bin/braid.mjs" send --to codex [--readonly] --prompt "<task>"
node "<skill-dir>/../../bin/braid.mjs" wait <job-id...> --timeout 10m
```

## 3. Raster Image Generation & Editing (Non-Codex Hosts, Explicit Opt-In)

- **Only when running in a non-Codex host (such as Claude Code or DeepSeek Harness) and the user explicitly asks to generate or edit an image via Codex**: read `<skill-dir>/references/draw.md` (`references/draw.md` in this skill's directory) before dispatching. Inside Codex itself, use `$imagegen` directly instead of delegating.
