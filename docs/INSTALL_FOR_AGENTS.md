# Installing & Upgrading Braid — A Guide for Coding Agents

You are a coding agent asked to install, upgrade, or verify **Braid**. Follow this guide top to bottom. When you finish (or get blocked), report the outcome to the user **in the user's own language** — the language they have been using with you, not necessarily English.

> [!IMPORTANT]
> If you reached this file through a URL, read its **raw** text — `curl -fsSL https://raw.githubusercontent.com/RicardoZengg/braid/main/docs/INSTALL_FOR_AGENTS.md` — or clone the repo. Fetching a rendered HTML page through a web-summarizing tool can paraphrase commands and break installation.

## 0. Prerequisites

1. **Node.js `>= 20.6` and `git`** — verify `node --version` and `git --version`. Braid uses pure ESM with zero runtime dependencies.
2. **Target harness CLIs (`agy`, `claude`, `codex`, `dsh`, `grok`)** — check which CLIs are installed and authenticated on this machine (`command -v agy claude codex dsh grok` on macOS/Linux, or `Get-Command agy, claude, codex, dsh, grok` in PowerShell). Braid only needs the host you run in plus whichever peer harnesses the user wants to delegate to.
   - **Never install or authenticate missing target CLIs yourself.** If a target CLI the user wants is missing or unauthenticated, tell them how to install/sign in to that CLI and let them handle it.

## 1. Detect Which Host Harness You Are Running In

Follow the section matching the host harness you are currently running inside (or the host(s) the user asked you to set up):

- **Antigravity (`agy`)** — you use `/braid-*` skills, `run_command`, and plugins under `~/.gemini/config/plugins/` → **Section 2a**
- **Claude Code (`claude`)** — you use `/braid:*` skills, `CLAUDE.md`, and `claude plugin` → **Section 2b**
- **OpenAI Codex (`codex`)** — you use `$braid:*` skills, `AGENTS.md`, and `codex plugin` → **Section 2c**
- **DeepSeek Harness (`dsh`)** — you run inside DeepSeek Harness (Desktop or Web), have `plugin_manager` or `dsh plugin`, and invoke `/braid-*` skills → **Section 2d**
- **Grok Build (`grok`)** — you run inside xAI Grok Build CLI and manage plugins via `grok plugin` → **Section 2e**

## 2a. Antigravity (`agy`) — Install / Upgrade

**Install** (or point `BRAID_REPO` to a user-provided local checkout path):

- macOS / Linux (bash/zsh):

  ```bash
  git clone https://github.com/RicardoZengg/braid.git ~/.braid/repo
  node ~/.braid/repo/bin/braid.mjs install --host agy
  ```

- Windows (PowerShell):

  ```powershell
  git clone https://github.com/RicardoZengg/braid.git "$HOME\.braid\repo"
  node "$HOME\.braid\repo\bin\braid.mjs" install --host agy
  ```

`install --host agy` detects installed peer CLIs (`agy`, `codex`, `claude`, `dsh`, `grok`), writes `~/.gemini/config/plugins/braid/` (skills `braid-<target>` + `braid-jobs` + sidecar `braid_board`), and initializes `~/.braid/config.json` and `~/.braid/targets.json`. Pass `--force` if the user wants skills mounted even for targets not yet installed.

**Upgrade** an existing `~/.braid/repo` install:

```bash
git -C ~/.braid/repo pull --ff-only
node ~/.braid/repo/bin/braid.mjs install --host agy
```

_(On Windows PowerShell, replace `~/.braid/repo` with `"$HOME\.braid\repo"`.)_

Tell the user to **reload/restart Antigravity** if skills or the `Braid` sidebar panel do not appear immediately.

## 2b. Claude Code (`claude`) — Install / Upgrade

Use the `claude` CLI (humans can type `/plugin ...` in the TUI; from shell tools, run `claude plugin ...`):

**Install** (use a local path instead of `RicardoZengg/braid` if the user supplied a local checkout):

```bash
claude plugin marketplace add RicardoZengg/braid
claude plugin install braid@braid
```

**Upgrade** an existing install:

```bash
claude plugin marketplace update braid
claude plugin update braid@braid
```

> [!IMPORTANT]
> `claude plugin install` does not upgrade an already-installed plugin, and `claude plugin update` skips updating if `version` in `.claude-plugin/plugin.json` has not bumped. If the marketplace git commit moved without a version bump (check `gitCommitSha` in `~/.claude/plugins/installed_plugins.json` against `git -C ~/.claude/plugins/marketplaces/braid log -1`), refresh explicitly:
>
> ```bash
> claude plugin uninstall braid@braid && claude plugin install braid@braid
> ```

Verify with `claude plugin list` that `braid@braid` is enabled. **A Claude Code restart is required** before `/braid:*` skills and the `braid` MCP server load into the active session.

## 2c. OpenAI Codex (`codex`) — Install / Upgrade

**Install** (or pass a local checkout path if the user supplied one):

```bash
codex plugin marketplace add https://github.com/RicardoZengg/braid
codex plugin add braid@braid
```

**Upgrade** an existing install:

```bash
codex plugin marketplace upgrade
codex plugin add braid@braid
```

**Restart Codex** afterwards — Codex caches plugins per version directory.

> [!NOTE]
> Once loaded, always prefer the bundled **`braid_*` MCP tools** (`braid_send`, `braid_wait`, `braid_continue`, `braid_observe`, `braid_ask`, `braid_cancel`) over raw shell fallback calls, because the MCP server runs outside Codex's command sandbox where peer CLIs need network/keychain/local socket access.

## 2d. DeepSeek Harness (`dsh`) — Install / Upgrade

Requires `pnpm` on `PATH` when installing via CLI.

- If you have the native `plugin_manager` tool in your session:

  ```json
  {
    "action": "install_bundle",
    "target": "github:RicardoZengg/braid",
    "enabled": true
  }
  ```

- Or from the terminal (`--profile desktop` for the Desktop app, `--profile web` for Web):

  ```bash
  dsh plugin --profile desktop add github:RicardoZengg/braid
  ```

  _(For a local checkout during development, pass `/absolute/path/to/braid` instead of `github:RicardoZengg/braid`.)_

**Upgrade** to a newer tag or commit ref:

```bash
dsh plugin --profile desktop add 'github:RicardoZengg/braid#<tag-or-commit>'
```

Once enabled, the Cordis bundle (`dsh/index.mjs` + `dsh/client.js`) registers `/braid-*` skills, native `braid_*` tools, `/braid-ctl`, and the right-sidebar task panel.

## 2e. Grok Build (`grok`) — Install / Upgrade

**Install** (from GitHub marketplace, or directly from a local checkout via `grok plugin install /path/to/braid --trust`):

```bash
grok plugin marketplace add RicardoZengg/braid
grok plugin install braid@braid --trust
```

**Upgrade** an existing install:

```bash
grok plugin update braid
```

Restart Grok Build afterwards so the bundled `skills/` and `braid` MCP server load cleanly into the active session.

## 2f. npm (`@ricardozengg/braid`) — Global CLI Install / Upgrade

The published npm package is scoped (`@ricardozengg/braid`) because the unscoped `braid` name is already taken on npmjs.org.

**Install:**

```bash
npm install -g @ricardozengg/braid
braid --help
```

**Upgrade** an existing global install:

```bash
npm install -g @ricardozengg/braid@latest
```

This puts the `braid` binary on `PATH`. Workflow scripts may import either `braid/flow` or `@ricardozengg/braid/flow` — both resolve to the same `agent` / `synthesize` / `orchestrate` / `refine` primitives.

## 3. Verification & Optional Smoke Test

1. **Zero-token CLI & contract verification (run this automatically):**
   Locate the installed `braid` root (`~/.braid/repo` for `agy`; `installPath` from `~/.claude/plugins/installed_plugins.json` for `claude`; `codex plugin list` path for `codex`) and run:

   ```bash
   node "<braid-root>/bin/braid.mjs" doctor --check
   ```

   For an npm global install (`npm install -g @ricardozengg/braid`), run `braid doctor --check` directly.

   This probes installed peer binaries and verifies `--help` CLI flag contracts without spending any model tokens.
   - If a peer CLI shows `NOT FOUND` even though it is installed in a non-standard path, tell the user they can set `AGY_BIN` / `CODEX_BIN` / `CLAUDE_BIN` / `DSH_BIN` / `GROK_BIN` or pin binaries via `braid install`.

2. **Optional live smoke test (ask the user before spending model quota):**
   After restarting the host harness (or invoking `braid` directly), ask the user if they want to run a quick zero-tool check on a target of their choice:
   - Via skill/MCP: e.g. `/braid-codex` / `/braid:codex` / `$braid:codex` asking `"reply with OK"` (calls `braid_ask`), or
   - Via CLI: `node "<braid-root>/bin/braid.mjs" doctor --ping` (pings every installed target).

## 4. Config & Execution Model Notes

- **Permissions**: Tool-using `send` runs `unrestricted` by default so builds, tests, and local sockets do not stall. Pass `--readonly` (or `readonly: true`) for inspection/review, and `--restricted` (or `"permissions": "restricted"` in `config.json`) when OS sandboxing is wanted.
- **Timeouts & Watchdog**: Background `send` defaults to `timeouts.send: "none"` (no arbitrary wall-clock kill on actively progressing runs; pass an explicit `--timeout 60m` up to `120m` only when a hard deadline is required). Combined `send --wait` under `none` waits `20m` and returns exit `2` without killing the background worker; `ask` (`2m`) and outer `flow` budgets (`120m`) stay finite.
- **Windows Shell** — Braid detects Git Bash for delegated environments, `--verify`, and local callbacks. When the target is `dsh`, the initial prompt leaves shell selection to DSH. Request POSIX explicitly in the task if needed. Set `BRAID_GIT_BASH` to override the detected path or `BRAID_WINDOWS_SHELL=default` to opt out.
- **Layered config**: Effective settings merge built-ins → `~/.braid/config.json` → `~/.braid/trajectories/<repo-hash>/config.json` → `<workspace>/.braid/config.json`. Run `braid config` to inspect active defaults and override provenance, or `braid config --init --global` to create a starter override file.
- **Out-of-tree state**: Job logs, diffs, and trajectories live under `~/.braid/trajectories/` so the target repository's `git status` stays clean.
- **Programmable workflows (`braid flow` CLI & SDK)**: Store multi-step `.mjs` workflows in `<workspace>/.braid/flows/<name>/flow.mjs` (or `<name>.mjs`) or `~/.braid/flows/`; invoke via the `braid flow` CLI and inspect stage profiles with `braid flow trace` (host plugins focus on point-to-point delegation and do not bundle `braid-flow` skills, while the bundled `braid_flow` MCP tool supports `status`, `approve`, `cancel`, and `rerun` on staged flows). Imports work as either `braid/flow` or `@ricardozengg/braid/flow`.

## 5. Report Back

Summarize cleanly in the user's language:

1. Whether install/upgrade succeeded (and from GitHub or a local checkout).
2. The `doctor --check` inventory (which of `agy`, `codex`, `claude`, `dsh`, `grok` are `READY` vs `NOT FOUND`).
3. Whether the user needs to **restart/reload** their host client before using `/braid-*` / `/braid:*` / `$braid:*`.
4. Offer the optional live smoke test if not already run.
