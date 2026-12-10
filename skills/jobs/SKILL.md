---
name: jobs
description: Internal lifecycle reference for braid detached jobs inside Codex.
user-invocable: false
---

# braid:jobs (Codex Host Protocol)

Use the `braid` MCP tools with `cwd` set to your active workspace root (state & trajectories live under `~/.braid/trajectories/`):
- `braid_wait` — block cleanly on a single `id` or batch WaitAll `ids: [...]` (batch when all parallel outputs are needed together; separate calls when runtimes are uneven and you want to act on whichever finishes first).
- `braid_observe` — bounded <= 8 KiB JSON progress snapshot without reading the full result body.
- `braid_continue` — continue a prior `job_id`'s native conversation thread (or `last: true`).
- `braid_result` — read the stored output of a finished `job_id`.
- `braid_cancel` — cancel a running `job_id`.
- `braid_status` — list recorded jobs for `cwd`.
- `braid_flow` — launch, list, or inspect traces of programmable cross-harness workflows.

- **Parent-as-decision-maker** — an early-exit wait (`5` / attention) may carry a bounded `pending_decision` (`kind`, `summary`, `options`, `resume`):
  - Decide in-authority choices yourself (technical approach, implementation detail, non-destructive gates) and answer with `braid_continue {cwd, id, prompt}` or `braid flow approve <flow_id> [stage]` (CLI).
  - Summarize out-of-bounds decisions to the user first (product direction, destructive migration, external contract change, ambiguous requirements), then relay their answer.
  - Children are headless and never wait on stdin: they emit a `<braid-decision>` block and end their turn, or a staged flow pauses at `waiting_approval`. Never leave a job blocked on a decision you are allowed to make.
