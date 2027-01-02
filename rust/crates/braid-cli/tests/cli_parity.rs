use serde_json::Value;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

const BRAID: &str = env!("CARGO_BIN_EXE_braid");

struct Repo(PathBuf);

impl Repo {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let tmp = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = tmp.join(format!(
            "cli-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&dir).unwrap();
        fs::create_dir_all(dir.join("repo/.git")).unwrap();
        fs::create_dir(dir.join("home")).unwrap();
        fs::write(dir.join("home/config.json"), r#"{"updateCheck":false}"#).unwrap();
        Self(dir)
    }

    fn command(&self, program: &str) -> Command {
        let mut cmd = Command::new(program);
        let package = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..");
        for id in ["agy", "codex", "claude", "dsh", "grok"] {
            cmd.env(
                format!("{}_BIN", id.to_ascii_uppercase()),
                package.join(format!("tests/fakes/fake-{id}.mjs")),
            );
        }
        for (k, _) in std::env::vars_os() {
            let key = k.to_string_lossy();
            if key.starts_with("BRAID_") || key.starts_with("FAKE_") {
                cmd.env_remove(k);
            }
        }
        cmd.current_dir(self.0.join("repo"))
            .env("BRAID_HOME", self.0.join("home"))
            .env("BRAID_CONFIG_DIR", self.0.join("home"))
            .env("BRAID_NO_UPDATE_CHECK", "1")
            .env("HOME", self.0.join("home"))
            .env("USERPROFILE", self.0.join("home"))
            .env("CODEX_HOME", self.0.join("home/codex"))
            .env("DSH_HOME", self.0.join("home/dsh"))
            .env_remove("ANTIGRAVITY_CONVERSATION_ID");
        cmd
    }

    fn run(&self, args: &[&str], code: i32) -> Output {
        check(self.command(BRAID).args(args), code)
    }

    fn json(&self, args: &[&str], code: i32) -> Value {
        parse(self.run(args, code))
    }
}

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn check(cmd: &mut Command, code: i32) -> Output {
    let out = cmd.output().unwrap();
    assert_eq!(
        out.status.code(),
        Some(code),
        "{:?}: {out:?}",
        cmd.get_args()
    );
    out
}

fn parse(out: Output) -> Value {
    serde_json::from_slice(&out.stdout).unwrap_or_else(|err| panic!("{err}: {out:?}"))
}

#[test]
fn entrypoint_contract() {
    let repo = Repo::new();
    let version = env!("CARGO_PKG_VERSION");
    for flag in ["-v", "--version"] {
        let out = repo.run(&[flag], 0);
        assert_eq!(out.stdout, format!("braid {version}\n").as_bytes());
        assert!(out.stderr.is_empty());
    }
    let help = repo.run(&["--help"], 0);
    let text = String::from_utf8(help.stdout).unwrap();
    assert!(text.starts_with(&format!("braid v{version} — ")));
    assert!(text.contains("Usage:\n  braid send --to <agy|codex|claude|dsh|grok>"));
    assert!(text.contains("Exit codes for `wait` / `--wait` / `status <id>`:"));
    assert!(text.ends_with("4 = canceled | 5 = attention (resumable)\n"));
    for args in [&[][..], &["help"], &["status", "-h"]] {
        assert_eq!(repo.run(args, 0).stdout, text.as_bytes());
    }
    let shim = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../bin/braid.mjs");
    for backend in ["js", "native"] {
        let out = check(
            repo.command("node")
                .arg(&shim)
                .arg("--help")
                .env("BRAID_CLI_BACKEND", backend)
                .env("BRAID_BIN_NATIVE", BRAID),
            0,
        );
        assert_eq!(out.stdout, text.as_bytes());
        assert!(out.stderr.is_empty());
    }
    for (args, message) in [
        (
            vec!["no-such"],
            "unknown subcommand \"no-such\" (run `braid --help`)",
        ),
        (
            vec!["send", "--oops"],
            "unknown flag \"--oops\" (pass task text via --prompt, --prompt-file, or --stdin)",
        ),
        (vec!["send", "--to", "--wait"], "--to requires a value"),
        (
            vec!["--readonly", "--writable"],
            "cannot combine `--readonly` and `--writable`",
        ),
    ] {
        let out = repo.run(&args, 1);
        assert!(out.stdout.is_empty());
        assert_eq!(out.stderr, format!("braid error: {message}\n").as_bytes());
    }
}

#[test]
fn prompt_limit_counts_utf8_bytes_and_rejects_mixed_sources() {
    let repo = Repo::new();
    let oversized = "界".repeat(512 * 1024 / 3 + 1);
    let path = repo.0.join("repo/prompt.txt");
    fs::write(&path, &oversized).unwrap();
    let err = b"braid error: task prompt exceeds 524288 bytes ceiling; reference files in the workspace instead of inlining them.\n";
    let out = repo.run(&["send", "--to=codex", "--prompt-file=prompt.txt"], 1);
    assert_eq!(out.stderr, err);
    let mut child = repo
        .command(BRAID)
        .args(["ask", "--to=codex", "--stdin"])
        .stdin(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(oversized.as_bytes())
        .unwrap();
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(out.stderr, err);
    let out = repo.run(&["send", "--to", "codex", "--stdin", "--prompt=p"], 1);
    assert!(
        out.stderr
            .starts_with(b"braid error: ambiguous prompt source:")
    );
    let out = repo.run(&["ask", "--to=codex", "--full-access", "--prompt=--ok"], 0);
    assert!(String::from_utf8_lossy(&out.stdout).contains("prompt_echo=--ok"));
}

#[test]
fn detached_job_observe_wait_result_continue_and_cancel() {
    let repo = Repo::new();
    let gate = repo.0.join("release");
    let sent = parse(check(
        repo.command(BRAID)
            .args([
                "send",
                "--to=codex",
                "--json",
                "--raw",
                "--readonly",
                "--prompt",
                "first",
            ])
            .env("FAKE_CODEX_RELEASE_FILE", &gate),
        0,
    ));
    let id = sent["job_id"].as_str().unwrap();
    assert!(id.starts_with("codex-"));
    assert_eq!(sent["status"], "running");
    assert_eq!(sent["readonly"], true);
    let obs = repo.run(&["observe", "--job", id], 2);
    assert!(obs.stdout.len() <= 8192);
    let body = parse(obs);
    assert_eq!(body["job_id"], id);
    assert_eq!(body["status"], "running");
    fs::write(&gate, b"ready").unwrap();
    let waited = repo.run(&["wait", id, "--timeout", "30s", "--stall-timeout=none"], 0);
    assert!(String::from_utf8_lossy(&waited.stdout).contains("prompt_echo=first"));
    assert_eq!(repo.run(&["result", id], 0).stdout, waited.stdout);
    assert_eq!(repo.json(&["observe", id], 0)["status"], "done");
    assert_eq!(repo.json(&["status", id], 0)["status"], "done");
    let debrief = repo.json(&["result", id, "--markdown", "--redact", "--json"], 0);
    assert_eq!(debrief["turn_count"], 1);
    assert!(
        debrief["markdown"]
            .as_str()
            .unwrap()
            .contains("# Delegation debrief:")
    );
    let next = parse(check(
        repo.command(BRAID)
            .args([
                "continue",
                "--id",
                id,
                "--writable",
                "--json",
                "--prompt=second",
            ])
            .env("FAKE_CODEX_DELAY_MS", "15000"),
        0,
    ));
    assert_eq!(next["continued_from"], id);
    assert_eq!(next["readonly"], false);
    let next_id = next["job_id"].as_str().unwrap();
    repo.run(&["cancel", next_id], 0);
    assert_eq!(repo.json(&["status", next_id], 4)["status"], "canceled");
    repo.run(&["wait", id, next_id, "--timeout=10s", "--fail-fast"], 4);
}

#[test]
fn dispatch_rejects_bad_flags_before_creating_a_job() {
    let repo = Repo::new();
    for (flags, message) in [
        (
            vec!["--wait", "--json"],
            "cannot combine `--wait` and `--json`",
        ),
        (vec!["--wait-timeout=0"], "invalid --wait-timeout \"0\""),
        (vec!["--stall-timeout=bad"], "invalid --timeout \"bad\""),
        (
            vec!["--timeout=121m"],
            "--timeout \"121m\" exceeds maximum 120m ceiling",
        ),
        (
            vec!["--restricted", "--unrestricted"],
            "cannot combine `--restricted` and `--unrestricted`",
        ),
        (vec!["--effort=bad"], "invalid --effort \"bad\" for codex"),
    ] {
        let mut args = vec!["send", "--to=codex", "--prompt=test"];
        args.extend(flags);
        let out = repo.run(&args, 1);
        assert!(out.stdout.is_empty());
        assert!(
            String::from_utf8_lossy(&out.stderr).contains(message),
            "{out:?}"
        );
    }
    let empty = repo.run(&["continue", "--last", "--to=codex"], 1);
    assert!(String::from_utf8_lossy(&empty.stderr).contains("no previous resumable \"codex\" job"));
    assert!(!repo.0.join("home/trajectories").exists());
}

#[test]
fn inline_wait_resumes_last_and_restarts_the_original_spec() {
    let repo = Repo::new();
    let root = repo.0.join("repo");
    let dir = braid_core::reader::workspace::workspace_trajectory_dir(&repo.0.join("home"), &root)
        .unwrap();
    let state = || braid_core::reader::state::load_state(&dir).unwrap();
    let first = check(
        repo.command(BRAID)
            .args([
                "send",
                "--to=codex",
                "--wait",
                "--timeout=none",
                "--stall-timeout=none",
                "--readonly",
                "--caller-host=dsh",
                "--caller-session=origin",
                "--caller-title=Review",
                "--prompt=original request",
            ])
            .env("BRAID_ROUTING_DEPTH", "2"),
        0,
    );
    let jobs = state();
    let initial = &jobs["jobs"][0];
    let id = initial["id"].as_str().unwrap();
    assert!(String::from_utf8_lossy(&first.stderr).contains(&format!(
        "[braid] job {id} started (target=codex, access=readonly"
    )));
    assert!(String::from_utf8_lossy(&first.stdout).contains("original request"));
    assert_eq!(initial["status"], "done");
    assert_eq!(initial["stall_timeout"], "none");
    assert_eq!(initial["routing_depth"], 3);
    assert!(initial["pid"].is_number());
    assert_eq!(initial["worker_identity"]["pid"], initial["pid"]);
    assert!(initial.get("prompt").is_none() && initial.get("binary").is_none());
    let log = fs::read_to_string(dir.join(format!("jobs/{id}.log"))).unwrap();
    assert!(log.contains(&format!(
        "[braid] worker started {id} pid={}",
        initial["pid"]
    )));
    let spec: Value =
        serde_json::from_slice(&fs::read(dir.join(format!("jobs/{id}.spec.json"))).unwrap())
            .unwrap();
    assert_eq!(spec["prompt"], "original request");
    assert_eq!(spec["root"], root.to_str().unwrap());
    assert_eq!(spec["thread_id"], id);
    assert_eq!(spec["root_caller"]["title_snapshot"], "Review");
    let next = repo.run(
        &[
            "continue",
            "--last",
            "--to=CODEX",
            "--wait",
            "--prompt=second request",
        ],
        0,
    );
    assert!(String::from_utf8_lossy(&next.stderr).contains(&format!("continuing {id} on codex")));
    assert!(String::from_utf8_lossy(&next.stdout).contains("resumed=true"));
    let restarted = repo.run(&["restart", id, "--wait", "--timeout=30s"], 0);
    assert!(
        String::from_utf8_lossy(&restarted.stderr).contains(&format!("restarted {id} on codex"))
    );
    let body = String::from_utf8_lossy(&restarted.stdout);
    assert!(body.contains("resumed=false") && body.contains("original request"));
    let jobs = state();
    let restart = &jobs["jobs"][2];
    assert_eq!(restart["restarted_from"], id);
    assert_eq!(restart["thread_id"], id);
    assert_eq!(restart["root_caller"], initial["root_caller"]);
    assert_eq!(restart["timeout"], "30s");
    assert_eq!(restart["readonly"], true);
}

#[test]
fn inline_wait_reports_failure_or_returns_a_still_collectable_job() {
    let repo = Repo::new();
    let gate = repo.0.join("release");
    let out = check(
        repo.command(BRAID)
            .args([
                "send",
                "--to=codex",
                "--prompt=hold",
                "--wait",
                "--wait-timeout=1ms",
            ])
            .env("FAKE_CODEX_RELEASE_FILE", &gate),
        2,
    );
    fs::write(&gate, "ready").unwrap();
    let pending = parse(out);
    assert_eq!(pending["status"], "running");
    let id = pending["job_id"].as_str().unwrap();
    repo.run(&["wait", id, "--timeout=30s"], 0);
    check(
        repo.command(BRAID)
            .args([
                "send",
                "--to=codex",
                "--prompt=fail",
                "--wait",
                "--timeout=30s",
            ])
            .env("FAKE_CODEX_FAIL", "1"),
        3,
    );
}

#[test]
fn shared_launcher_preserves_steer_receipts_and_thread_boundaries() {
    let repo = Repo::new();
    let sent = repo.json(
        &[
            "send",
            "--to=codex",
            "--caller-host=dsh",
            "--caller-session=owner",
            "--prompt=first",
            "--json",
        ],
        0,
    );
    let id = sent["job_id"].as_str().unwrap();
    let wait = |id: &str| repo.run(&["wait", id, "--timeout=30s"], 0);
    wait(id);
    let steer = [
        "steer",
        id,
        "--operation-id=op1",
        "--prompt=amend",
        "--json",
    ];
    let receipt = repo.json(&steer, 0);
    assert_eq!(receipt["receipt"]["progress"], "continued", "{receipt}");
    let continued = receipt["receipt"]["continued_job_id"].as_str().unwrap();
    wait(continued);
    let replay = repo.json(&steer, 0);
    assert_eq!(replay["receipt"]["continued_job_id"], continued);
    assert_eq!(replay["claimed"], false);
    let blocked = repo.run(&["restart", id, "--json"], 1);
    assert!(String::from_utf8_lossy(&blocked.stderr).contains("already claimed"));
    let handoff = repo.json(&["handoff", continued, "--to=claude", "--json"], 0);
    assert_eq!(handoff["thread_id"], id);
    wait(handoff["job_id"].as_str().unwrap());
    let fork = repo.json(&["fork", continued, "--json"], 0);
    assert_eq!(fork["thread_id"], fork["job_id"]);
    assert_ne!(fork["thread_id"], id);
    wait(fork["job_id"].as_str().unwrap());
}

#[test]
fn native_config_routing_inventory_and_retention() {
    let repo = Repo::new();
    assert_eq!(
        repo.run(&["status"], 0).stdout,
        b"No braid jobs recorded in this repository.\n"
    );
    let config = repo.json(&["config", "--json"], 0);
    assert_eq!(config["home_dir"], repo.0.join("home").to_str().unwrap());
    assert_eq!(config["effective_config"]["updateCheck"], false);
    let applied = repo.json(&["config", "set", "agents.grok.enabled=false", "--json"], 0);
    assert_eq!(applied["ok"], true);
    assert_eq!(
        repo.json(&["config", "--json"], 0)["effective_config"]["agents"]["grok"]["enabled"],
        false
    );
    let route = repo.json(
        &[
            "route",
            "--scenario",
            "default",
            "--readonly",
            "--files=a,b",
            "--files",
            "c",
            "--json",
        ],
        0,
    );
    assert!(route["decision"].is_string());
    assert_eq!(route["scenario"], "default");
    assert!(repo.json(&["route", "cooldown", "--json"], 0)["cooldowns"].is_array());
    assert_eq!(repo.json(&["usage", "--json"], 0)["totals"]["jobs"], 0);
    let report = repo.json(&["prune", "--older-than=7d", "--dry-run", "--json"], 0);
    assert_eq!(report["dry_run"], true);
    assert_eq!(report["matched_ids"], serde_json::json!([]));
    let doctor = repo.json(&["doctor", "--offline", "--json"], 0);
    assert!(doctor["hygiene"].is_object());
    assert_eq!(doctor["targets"]["codex"]["installed"], true);
    assert_eq!(doctor["update"]["skipped"], true);
    assert_eq!(
        repo.json(&["worktree", "list", "--json"], 0)["worktrees"],
        serde_json::json!([])
    );
    assert!(repo.json(&["models", "--to", "codex", "--fast", "--json"], 0)["targets"]["codex"]["models"].is_array());
}

#[test]
fn empty_workspace_preview_preserves_protected_trajectories() {
    let repo = Repo::new();
    let trajectories = repo.0.join("home/trajectories");
    for name in ["empty", "protected"] {
        let dir = trajectories.join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("state.json"), br#"{"jobs":[]}"#).unwrap();
    }
    fs::write(trajectories.join("protected/config.json"), b"{}").unwrap();
    let plan = repo.json(
        &[
            "prune",
            "--all",
            "--empty-workspaces",
            "--dry-run",
            "--json",
        ],
        0,
    );
    assert_eq!(plan["matched"][0]["id"], "empty");
    assert_eq!(plan["skipped"][0]["reason"], "has_config");
    assert!(trajectories.join("empty/state.json").is_file());
    assert!(trajectories.join("protected/config.json").is_file());
}

#[test]
fn flow_templates_and_declarative_checkpoint() {
    let repo = Repo::new();
    let init = repo.json(&["flow", "init", "pr-review", "--json"], 0);
    assert_eq!(init["overwritten"], false);
    assert!(PathBuf::from(init["filePath"].as_str().unwrap()).is_file());
    let list = repo.json(&["flow", "list", "--json"], 0);
    assert_eq!(list["flows"][0]["name"], "pr-review");
    let yaml = "stages:\n  - key: ship\n    requiresApproval: true\n    tasks:\n      - key: check\n        target: codex\n        prompt: 'Inspect: {{prompt}}'\n";
    let json = r#"{"stages":[{"key":"ship","requiresApproval":true,"tasks":[{"key":"check","target":"codex","prompt":"Inspect: {{prompt}}"}]}]}"#;
    for (file, contents) in [("check.yaml", yaml), ("check.json", json)] {
        fs::write(repo.0.join("repo").join(file), contents).unwrap();
        let validation = repo.json(&["flow", "validate", file, "--json"], 0);
        assert_eq!(validation["ok"], true);
        assert_eq!(validation["kind"], "staged");
        assert_eq!(validation["task_count"], 1);
    }
    let flow = repo.json(&["flow", "check.yaml", "--json", "--prompt=test"], 0);
    let id = flow["flow_id"].as_str().unwrap();
    repo.run(&["wait", id, "--timeout=30s"], 5);
    let status = repo.json(&["flow", "status", id, "--json"], 0);
    assert_eq!(status["flow_id"], id);
    assert_eq!(status["waiting_stages"][0], "ship");
    repo.run(&["flow", "approve", id, "ship", "--wait"], 0);
    let status = repo.json(&["flow", "status", id, "--json"], 0);
    assert_eq!(status["status"], "done");
}
