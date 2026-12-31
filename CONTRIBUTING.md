# Contributing to Braid

Braid is designed to be developed and verified cleanly by **both human contributors and coding agents**. This guide defines the concrete engineering rules, offline test setup, and verification matrix required before opening a pull request.

> **For coding agents & reviewers:** Read [`AGENTS.md`](AGENTS.md) and this file before editing code, run a pre-review cleanup pass using [`SIMPLIFY.md`](SIMPLIFY.md), and apply [`REVIEW.md`](REVIEW.md) when reviewing or preparing high-risk changes. Follow the [Verification Matrix](#verification-matrix-for-agents--humans) for every surface you touch, and report actual observed outputs—never fabricated checkmarks—in the pull request body.

---

## 1. Local Setup

- **Native runtime:** Rust `>= 1.101` for the workspace in [`rust/`](rust/Cargo.toml) (`braid-core`, `braid-runtime`, `braid-server`, `braid-cli`). Builds without MSVC `cl.exe`, OpenSSL, or system SQLite (uses bundled `rust-lld` and pure-Rust SQLite/WAL/TLS).
- **Node.js:** `>= 20.6` for the thin JS layers (Flow SDK, DSH bridge, UI bundling) and test harness; zero runtime `dependencies`.
- **Build the native binary:**

```bash
cargo build --release --manifest-path rust/Cargo.toml --locked
```

`bin/braid.mjs` resolves it via `BRAID_BIN_NATIVE`, `native/<platform>-<arch>/braid(.exe)`, or `rust/target/{release,debug}/braid(.exe)`.

- **Install dev tooling (linting & formatting only):**

```bash
npm ci
```

- **Run the baseline gate:**

```bash
npm ci
(cd rust && cargo fmt --all --check && cargo clippy --workspace --all-targets --locked -- -D warnings && cargo test --workspace --locked)
npm run lint
npm run format:check
npm run sync:ui
npm test
```

All tests in `npm test` run **100% offline with zero token burn** using deterministic fake CLI harnesses in [`tests/fakes/`](tests/fakes/). See [`tests/README.md`](tests/README.md) for domain layout, shared test helpers, verification tiers, and known blind spots.

---

## 2. Hard Engineering Rules

These rules are enforced by ESLint ([`eslint.config.mjs`](eslint.config.mjs)) and tests:

1. **Pure ESM & Zero Runtime Dependencies:** Target Node `>= 20.6` with `.mjs` modules, `node:` specifiers for built-ins, and explicit `.mjs` extensions on relative imports. Never add `"dependencies"` to `package.json` or leak dev tooling into `package.json` `"files"`.
2. **Thin Entrypoints & Acyclic Modules:** Keep `bin/braid.mjs`, `src/cli.mjs`, `src/cli-args.mjs`, `src/native-bin.mjs`, `src/workspace-paths.mjs`, and `src/core-contract.mjs` to dispatch/re-exports only; MCP (`braid mcp`) and Sidecar (`braid sidecar`) are served natively by `braid-server`. Split JS modules along real responsibility boundaries rather than mechanical line caps, and keep zero circular imports (`import-x/no-cycle`) and line width `<= 100`.
3. **Contract Stability:** Preserve existing CLI flags, job exit codes (`0` done / `2` running / `3` error / `4` canceled / `5` attention), `<= 8 KiB` bounded `observe` JSON, out-of-tree `~/.braid/trajectories/` state storage, scoped npm package name (`@ricardozengg/braid`), public exports (`durationToMs`, `repoRoot`, `workspaceStateDir`, `parseCliArgs`, `JOB_EXIT_CODES`, `main`, and dual-specifier `braid/flow` / `@ricardozengg/braid/flow` exports `agent`, `synthesize`, `orchestrate`, `refine`, `staged`), and stdio MCP behavior.
4. **Cross-Platform Process Safety:** Rust `braid-core` owns process supervision (Windows Job objects, descendant identity checks, `.cmd` / `.bat` shim unwrapping via `braid-runtime::targets`). Every JS `spawn` / `spawnSync` must still pass `windowsHide: true`; keep parsers CRLF-safe and verify Windows black-box behavior via `tests/windows/` (`cmd-shims.test.mjs`, `runtime.test.mjs`).
5. **Verbatim Model Shortcut Contract:** Host skill templates (`agy`, `codex`, `claude`, `dsh`, `grok`) must list shortcuts verbatim and never hardcode ephemeral full model version strings that go stale—let the Rust policy/reader layer (`rust/crates/braid-core/src/reader/policy/`) and driver resolvers (`rust/crates/braid-runtime/src/drivers/`) map shortcuts deterministically at runtime.
6. **Delta-Only Skill References:** Progressive-disclosure files under `skills/<target>/references/*.md` (and their template renderers) should document only target-specific capabilities, flags, and boundaries not already covered by `SKILL.md`. Keep them host-agnostic by default; split by host (`agy` / `mcp` / `win32`) only when dispatch mechanics genuinely diverge from `SKILL.md` (e.g., `$imagegen` writable output paths in `draw.md`).

---

## 3. Verification Matrix (For Agents & Humans)

Run the **Base Gate** on every PR, plus every row that matches the files you modified:

| Changed Surface                                                                                                                                                                                                                            | Required Verification & Evidence                                                                                                                                                                                                                                                                                             |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Base Gate (every change)**                                                                                                                                                                                                               | Rust workspace gate (`cargo fmt --all --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked`) + `npm run lint`, `npm run format:check`, `npm run sync:ui`, and `npm test` must all pass with 0 failures.                                                              |
| **Drivers, model mappings, or binary discovery**<br>(`rust/crates/braid-runtime/src/drivers/*`, `rust/crates/braid-runtime/src/targets/*`, `rust/crates/braid-core/src/reader/policy/*`, `rust/crates/braid-runtime/src/installer/mod.rs`) | Base Gate + run `node bin/braid.mjs doctor --check --offline` (zero-token `--help` flag contract & DSH profile drift verification) and keep `rust/crates/braid-runtime/tests/drivers_targets.rs` + `tests/drivers/` black-box suites green.                                                                                  |
| **Installer, skills, or stdio MCP**<br>(`rust/crates/braid-runtime/src/installer/mod.rs`, `rust/crates/braid-server/src/mcp/*`, `skills/*`, `.mcp.json`, host plugin manifests)                                                            | Base Gate + run `node bin/braid.mjs install` (syncs deterministic host bundles) + re-run `npm run format:check` and `tests/hosts/mcp-install.test.mjs` / `tests/hosts/installer-*.test.mjs`.                                                                                                                                 |
| **Programmable workflows (`braid-flow`)**<br>(`src/flow/*`, `rust/crates/braid-cli/src/commands/bridge/*`, `rust/crates/braid-core/src/flow/*`)                                                                                            | Base Gate + flow suites in `tests/flow/` (`npm test -- flow`) backed by `tests/fakes/fake-flow-cli.mjs`.                                                                                                                                                                                                                     |
| **Sidecar HTTP/SSE or DSH client bundle**<br>(`src/ui/*`, `src/ui/parts/*`, `rust/crates/braid-server/src/sidecar/*`, `dsh/*`)                                                                                                             | Base Gate + `npm run sync:ui` (or `node bin/braid.mjs install`) so `src/ui/braid-board.{css,js}` and `dsh/client.js` stay in sync with `src/ui/parts/*` + `tests/hosts/dsh-sidebar-*.test.mjs`, `tests/hosts/sidecar-*.test.mjs`, and `tests/hosts/ui-*.test.mjs`. Note visual verification in PR when modifying CSS/layout. |
| **Process supervision, state store, workers, retention, or Windows shims**<br>(`rust/crates/braid-core/src/{store,lock,process,retention,lifecycle}/*`, `rust/crates/braid-runtime/src/worker/*`)                                          | Base Gate + `cargo test --workspace --locked` + `tests/runtime/` black-box CLI tests + `tests/windows/` invariants. Confirm `Tests (Windows)` CI (`windows-latest`) passes once the PR is Ready for review (first-time external PRs still require maintainer CI approval).                                                   |
| **CLI flags, subcommands, export, or help text**<br>(`rust/crates/braid-cli/src/*`, `src/cli-args.mjs`, `src/cli.mjs`)                                                                                                                     | Base Gate + update `rust/crates/braid-cli/src/args.rs` / `help.txt` and `printHelp()` in `src/cli-args.mjs` consistently; cover with `tests/runtime/` or `tests/flow/`.                                                                                                                                                      |

### Offline Fake vs. Live CLI Testing Policy

Never burn paid tokens in `npm test`. See [`tests/README.md`](tests/README.md) for the canonical rules on test placement, reusable helpers/fakes (`tests/helpers/`, `tests/fakes/fake-{agy,codex,claude,dsh,grok}.mjs`), `AGY_BIN` / `CODEX_BIN` / `CLAUDE_BIN` / `DSH_BIN` / `GROK_BIN` overrides, Windows temp-dir teardown safety, upstream `--help` mirroring, and opt-in live smoke reporting.

---

## 4. Issues & Pull Request Workflow

### Opening an Issue

Use the matching template in [`.github/ISSUE_TEMPLATE/`](.github/ISSUE_TEMPLATE/):

- **Bug Report** (`bug`): unexpected behavior, crashes, cross-platform or worktree bugs. Include `braid doctor --check --json` output when relevant.
- **Feature Request / RFC** (`feature`): new capabilities, CLI/MCP ergonomics, or protocol improvements.
- **New Harness or Model Support** (`feature`, `drivers`): adding a new target coding agent CLI or model/effort mapping.

### Submitting a Pull Request

> **Default PR cadence:** branch/worktree from `main` → implement + [`SIMPLIFY.md`](SIMPLIFY.md) pass + local Base Gate → **1 round** of independent [`REVIEW.md`](REVIEW.md) when high-risk → fix blockers and self-verify diff + gates → open PR, apply labels, and confirm CI (including `Tests (Windows)`).

1. Branch from `main` using a descriptive prefix (`feat/...`, `fix/...`, `chore/...`, `docs/...`). Never commit directly to `main` from an unreviewed feature branch.
2. Keep each PR focused on one logical change and use Conventional Commits (`feat(scope): ...`, `fix(scope): ...`, `chore(scope): ...`).
3. Before opening the PR, run a short PR-scoped pass against [`SIMPLIFY.md`](SIMPLIFY.md) to remove dead state, redundant internal checks, and single-use wrappers, then re-verify.
4. Check [`REVIEW.md`](REVIEW.md) to match review depth to your change's risk (align on boundaries pre-code for new control surfaces or harnesses; run an independent fresh-context review when changing job status semantics, process trees, auth, or workspace isolation).
5. Fill out [`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md) for **human comprehension, not diff narration**:
   - Start with a plain-language **TL;DR** and a small **Before → After** CUJ example so a reviewer understands the user-visible impact in 10 seconds.
   - **Never narrate the diff** (no file-by-file summaries or internal function lists)—agents and reviewers inspect the git diff for implementation details; keep the PR body strictly to incremental value (intent, examples, non-obvious trade-offs/boundaries, linked issues, and verification).
   - Link related issues (`Fixes #N` / `Closes #N` / `Relates to #N`) and paste **actual observed verification results** (commands run, test pass/skip counts, and any manual/real-OS checks).
6. **Apply GitHub labels (`--label`) and assignees (`--assignee`) on every PR and issue:** pick one **Type** label (`bug`, `feature`, `docs`, `chore`, or `tracking`) plus every affected **Area** label (`core`, `drivers`, `hosts`, `ADLC`)—for example, `bug,core` for a CLI runtime fix, `chore,docs,ADLC` for agent-automation or ADLC governance updates, or `chore` + all affected areas for a release PR. For PR assignees, assign the contributor (`--assignee <contributor>`); when a maintainer pushes follow-up edits directly onto an external PR, assign **both** the contributor and the maintainer.
7. Never commit local trajectory artifacts (`~/.braid/`), `.env` files, or unrelated scratch directories.

---

## 5. Model Update & Retire Checklist

Classify every model change first so shortcuts, defaults, and compatibility stay coherent:

- **Add**: upstream ships a new model family/tier → add shortcut, mapping, effort metadata (if new), and tests.
- **Repoint**: same-line generational upgrade (e.g. `sol: gpt-6.1-sol → gpt-6.2-sol`) → keep the shortcut name stable and update its mapping (and defaults, if applicable).
- **Retire**: upstream removes a model with no 1:1 replacement → remove the dead shortcut from advertised lists and built-in mappings so unknown aliases pass through verbatim to the upstream CLI's real error instead of synthesizing a retired ID.

### Must Update Together (No Half-Migrated State)

1. **Config & defaults (`rust/crates/braid-core/src/reader/policy/` + driver fallbacks):** Update target model shortcuts, built-in default mappings, and—whenever a retired model is currently a default—migrate the default model/askModel entries and any driver fallback literal in `rust/crates/braid-runtime/src/drivers/*` **in the same PR**. Never leave bare `send` / `ask` pointing at a dead default.
2. **Host surfaces & deterministic bundles:** Update target reference docs in `rust/crates/braid-runtime/src/installer/mod.rs`, update MCP model descriptions in `rust/crates/braid-server/src/mcp/*`, sync the shortcut tables in `README.md` / `README.zh-CN.md`, and run `node bin/braid.mjs install` so installed skills/manifests stay bit-for-bit synced.
3. **Tests & upstream CLI verification:** Update pinned default assertions in `tests/drivers/` and `tests/runtime/`; for retired shortcuts, assert verbatim pass-through **with `--effort`** (proving neither dead remapping nor synthesized `-low`/`-medium` suffixes); when introducing a new versioned model prefix, keep the anti-leak regex in `tests/hosts/mcp-install.test.mjs` current; confirm `tests/hosts/mcp-install.test.mjs` verifies MCP shortcut coverage; verify live model IDs against the upstream CLI (e.g. `agy models`) and run `node bin/braid.mjs doctor --check`.

### Do Not Touch (Preserve Compatibility & History)

1. **Explicit full-ID effort parsing:** Keep versioned effort-family parsing in `rust/crates/braid-runtime/src/drivers/*` and `rust/crates/braid-core/src/reader/policy/*` intact so callers explicitly passing full model IDs (enterprise/older CLIs or custom configs) retain deterministic effort handling.
2. **Same-named shortcuts on other harnesses:** Scope every removal strictly to `<target>` (e.g. dropping `flash` from `agy` must never remove `flash` from `dsh` in the Rust policy tables, `skills/dsh/SKILL.md`, or MCP tool descriptions).
3. **User config overrides:** Never block user-defined `mappings.<target>.<alias>` entries in `~/.braid/config.json` or workspace configs.
4. **Historical release snapshots:** Never edit `docs/releases/v*.md` or `releases/assets/*` retroactively.
5. **Offline determinism:** Do not add runtime network/CLI model probing to model resolution; keep all resolution offline and deterministic.

---

## 6. Release Checklist

Follow this deterministic checklist when cutting a `vX.Y.Z` release (see [`docs/releases/README.md`](docs/releases/README.md) for header-image, contributor-acknowledgment, and upgrade-block conventions):

1. **Sync & branch:** Fast-forward `main` to `origin/main` and create `chore/release-vX.Y.Z`.
2. **Bump version across all release locations** (enforced by `scripts/verify-release.mjs`, `tests/release/verify-release.test.mjs`, and `.github/workflows/release.yml`):
   - `package.json` and `package-lock.json` (both top-level `"version"` and `packages[""].version`)
   - `.antigravity-plugin/plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.grok-plugin/plugin.json`, and `dsh/package.json`
   - `rust/Cargo.toml` `[workspace.package].version` (the native binary reports `braid <version>`)
3. **Header illustration & release notes:**
   - Generate `releases/assets/braid-X.Y.Z-overview.png` (`3:2` Pixel Blueprint, layout matched to release scope) via `braid-codex` (`--effort low`), visually inspect the saved PNG for text and layout accuracy, and record the prompt metadata in `releases/assets/prompt.json`.
   - Audit external PR/commit contributors since the previous tag with `gh api repos/RicardoZengg/braid/releases/generate-notes -f tag_name=vX.Y.Z -f previous_tag_name=vPREV --jq '.body'` (and cross-check `git log vPREV..HEAD` for `Co-authored-by` trailers).
   - Create `docs/releases/vX.Y.Z.md` (header image + `braid-codex` attribution, `## Highlights`, `### What's New` with inline `by @<handle>` credits on external PRs, `## Validation`, `## Contributors` whenever non-maintainer PRs landed, and agent-first `## Upgrade` pinned to `vX.Y.Z`) and prepend the release to `docs/releases/README.md`.
4. **Verify & open the Release PR:**
   - Run `node bin/braid.mjs install` (plus `npm run sync:ui` if UI assets changed), the Rust workspace gate, `npm run lint`, `npm run format:check`, `node tests/run.mjs --test-concurrency=4`, `node scripts/verify-release.mjs`, `node scripts/verify-clean-room.mjs`, and `node bin/braid.mjs doctor --check --offline`.
   - Open `chore(release): braid vX.Y.Z — <headline>` with labels `chore` + affected areas (`core`, `drivers`, `hosts`, `ADLC`). Confirm `Tests (Windows)` CI passes before merging whenever the release includes runtime, lifecycle, locking, or OS-path changes.
5. **Tag & automated publish via [`.github/workflows/release.yml`](.github/workflows/release.yml):**
   - Squash-merge the release PR, fast-forward `main`, and push an annotated tag:
     `git tag -a vX.Y.Z -m "braid vX.Y.Z" && git push origin vX.Y.Z`
   - Pushing `vX.Y.Z` automatically runs `.github/workflows/release.yml`:
     1. Verifies the tag matches all 9 version locations, confirms `@ricardozengg/braid` has zero runtime dependencies, and checks `npm pack --dry-run --json` leaks no `tests/` or `node_modules/`.
     2. Runs `npm run lint`, `npm run format:check`, and `node tests/run.mjs --test-concurrency=4 --test-timeout=240000` on Ubuntu, macOS, and Windows.
     3. Idempotently creates or updates the GitHub Release from `docs/releases/vX.Y.Z.md` (automatically rewriting relative image/doc links to raw/blob tag URLs and marking prerelease tags like `vX.Y.Z-rc.1`).
     4. Publishes `@ricardozengg/braid` (`npm publish --access public`) automatically when repository secret `NPM_TOKEN` is configured (or skips cleanly without failing the GitHub Release when `NPM_TOKEN` is absent).
   - For a dry-run check without publishing, trigger `release.yml` manually via `workflow_dispatch` with `tag: vX.Y.Z` and `dry_run: true`.
