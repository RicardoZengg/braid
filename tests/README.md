# Verification & Test Guide (`tests/README.md`)

Single source of truth for Braid's offline test suite, shared fixtures, verification tiers, and known blind spots. For setup, change-surface checks, and releases, see [`CONTRIBUTING.md`](../CONTRIBUTING.md).

## 1. Running Tests

[`tests/run.mjs`](run.mjs) discovers every `*.test.mjs` recursively across Node `>= 20.6` with zero runtime dependencies and zero token burn:

```bash
npm test                                    # full offline suite (Windows defaults to 4 workers)
npm test -- flow                            # programmable workflow suite
npm test -- hosts                           # one domain directory
npm test -- hosts/sidebar-ui.test.mjs       # one test file
node tests/run.mjs --test-concurrency=4     # cap parallelism on Windows / loaded runners
node tests/run.mjs --test-timeout=60000     # pass node --test flags directly
```

## 2. Domain Layout & Placement

Keep `tests/` root limited to `run.mjs` and this README. Append new regression cases to the matching domain file instead of creating per-PR or per-round files:

| Directory        | Owns                                                                                                                                                                                     |
| :--------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/drivers/` | Black-box driver CLI/fake-CLI behavior (`agy`, `codex`, `claude`, `dsh`, `grok`); low-level driver/model/process unit tests live in Rust (`rust/crates/braid-runtime/tests/`)            |
| `tests/flow/`    | Programmable `.mjs` workflows (`braid/flow` & `@ricardozengg/braid/flow` primitives, `staged` checkpoints & approval evidence, `flow init` templates, loader, git-delta, trace, CLI/MCP) |
| `tests/hosts/`   | Host bundles & sidebars (`dsh/index.mjs` Cordis bridge, `dsh/client.js`, native Sidecar HTTP/SSE, `braid-board.js` UI/drafts, native installer, stdio MCP + Codex Apps, UI guardrails)   |
| `tests/runtime/` | Black-box CLI lifecycle (`ask`, `wait`, `send`, `observe`, `doctor --dry-run`, `worktree`, `fork`, `route`), native-binary dispatch, plus kept Flow/CLI helpers                          |
| `tests/windows/` | Windows `.cmd` shim unwrapping, `windowsHide: true` invariants, Windows Job Object/runtime black-box behavior                                                                            |
| `tests/release/` | Release version/manifest gates (`scripts/verify-release.mjs`)                                                                                                                            |

Backend internals (state locks, workers, process trees, event normalizers, host probes, SQLite/WAL parser, MCP/Sidecar handlers, installer) are unit/integration tested inside the Rust workspace (`cargo test --workspace --locked`, 260+ tests). JS tests drive the native `braid` binary as a black box.

## 3. Shared Helpers & Deterministic Fakes

Reuse existing helpers and fakes before writing new harnesses:

- [`tests/helpers/paths.mjs`](helpers/paths.mjs): canonical `ROOT_DIR`, `SRC_DIR`, `TESTS_DIR`, `BRAID_BIN`, `MCP_ARGS`, `nativeBraidBin()`, `mcpServerCommand()`, and `FAKE_FILES` (`agy`, `codex`, `claude`, `dsh`, `grok`). `BRAID_BIN` (`bin/braid.mjs`) forwards to the native binary resolved from `BRAID_BIN_NATIVE`, `native/<platform>-<arch>/`, or `rust/target/`.
- [`tests/helpers/state.mjs`](helpers/state.mjs): direct `state.json` fixture helpers (`loadState`, `updateState`, `updateTrajectoryState`, `updateJob`, `finishJob`, `loadTrajectoryJobs`, `pidAlive`) plus re-exported `workspaceTrajectoryDir`/`workspaceStateDir`/`repoRoot` from `src/workspace-paths.mjs`.
- [`tests/helpers/native.mjs`](helpers/native.mjs): sync/async native-backed helpers for board/detail/actions (`listWorkspaceBoard`, `readBoardJobDetail`, `boardAction`, `cancelBoardJob`, `executeControlAction`, `sidecarJson`).
- [`tests/helpers/sidecar.mjs`](helpers/sidecar.mjs): `startSidecarServer()` spawning native `braid sidecar --port 0` and returning `{host, port, url, close}`.
- [`tests/helpers/mcp.mjs`](helpers/mcp.mjs): `openMcpSession()` (native `braid mcp` over stdio JSON-RPC), `rpcSync()`, `callTool()`, `appTools()`, `readAppResource()`, `appCaller()`, and `checkCodexViews()`.
- [`tests/helpers/flow.mjs`](helpers/flow.mjs): `BIN`, `FAKE_FLOW_CLI`, `makeTempGitRepo`, and isolated `runFlowBraid` runner for `braid-flow` tests.
- [`tests/helpers/sidebar.mjs`](helpers/sidebar.mjs): `withTempWorkspaces`, `withTempWorkspace`, `runBraidInHome`, `cancelJob`, `cancelTarget`, `recoveryTarget`, and `loadDshClientModule` (`window.__ModuleLoader__` + minimal React stub).
- [`tests/helpers/windows.mjs`](helpers/windows.mjs): `WIN_ONLY`, `rmTree`, `buildChildEnv`, `makeTempGitRepo`, `createCmdShimFixture`, `runBraid`, and `spawnTracked`.
- [`tests/fakes/`](fakes/): deterministic fake target CLIs (`fake-{agy,codex,claude,dsh,grok}.mjs` and `fake-flow-cli.mjs`) mirroring real upstream flag/NDJSON contracts.

## 4. Verification Tiers, Cost & Blind Spots

| Check                                            | Cost / Isolation                       | Proves                                                                                          | Known Blind Spots                                                                                 |
| :----------------------------------------------- | :------------------------------------- | :---------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| `npm run lint` & `npm run format:check`          | ~2s, static                            | ESM imports, Prettier, unused/undefined checks, zero circular imports                           | No runtime behavior                                                                               |
| `cargo test --workspace --locked`                | Seconds–minutes, offline               | Rust core/runtime/server/cli unit & integration contracts (state, workers, probes, MCP/Sidecar) | No live host UI or live upstream model inference                                                  |
| `npm test`                                       | Seconds, 100% offline, 0 tokens        | Black-box native CLI/MCP/Sidecar/Flow/host bridge/UI contracts against deterministic fakes      | Real upstream CLI flags, real Electron/DSH/browser rendering, Windows-only handle locking on Unix |
| `node bin/braid.mjs doctor --check`              | Seconds, 0 tokens, local CLIs          | Real installed CLI `--help` flag contracts (Rust `installer::check_contracts`)                  | Skips CLIs not installed locally; no live model inference                                         |
| `npm run sync:ui` / `node bin/braid.mjs install` | Seconds, deterministic local codegen   | `dsh/client.js`, `skills/*`, and host manifests stay in sync with sources                       | Does not load bundles inside live host UI                                                         |
| `Tests (Windows)` CI (`windows-latest`)          | Automatic on non-draft PRs & `main`    | `.cmd` shims, `windowsHide`, file-handle release, Windows lock retries                          | Skipped while PR is Draft; first-time external PRs require one-click maintainer CI approval       |
| Live smoke (`doctor --ping` / live host UI)      | Opt-in, burns tokens / needs live host | End-to-end upstream CLI or host UI behavior                                                     | Never run in `npm test`; report observed output separately in the PR body                         |

## 5. Repo-Specific Test Rules

1. **Zero token burn & strict isolation:** Always point `BRAID_HOME` and `BRAID_CONFIG_DIR` to a temp directory and set `BRAID_BIN_NATIVE` to the native `braid` binary (plus override `AGY_BIN`, `CODEX_BIN`, `CLAUDE_BIN`, `DSH_BIN`, and `GROK_BIN` with `FAKE_FILES`) so tests never touch `~/.braid/` or call real CLIs.
2. **Release background handles before teardown:** Always `wait` or `cancel` spawned background jobs before calling `fs.rmSync(..., { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })` to avoid Windows `EPERM` flakes.
3. **Mirror real upstream CLI flags:** Inspect the real binary's `--help` output first, update `contract_flags` in [`rust/crates/braid-runtime/src/installer/mod.rs`](../rust/crates/braid-runtime/src/installer/mod.rs), and reflect real flag asymmetries (e.g., `codex exec resume` rejecting `-C`/`-s`) in `tests/fakes/`.
4. **No deleted legacy JS imports:** Tests must not import removed `src/*.mjs` backend modules; use native `braid` CLI / `braid mcp` / `braid sidecar`, `tests/helpers/state.mjs`, `tests/helpers/native.mjs`, `tests/helpers/sidecar.mjs`, or `tests/helpers/mcp.mjs`.
