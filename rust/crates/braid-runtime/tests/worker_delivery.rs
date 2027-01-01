use braid_core::reader::workspace::workspace_trajectory_dir;
use braid_runtime::delivery::callbacks::{
    build_callback_payload, callback_target_fingerprint, dispatch_job_callbacks_with_config,
    resolve_callback_event_name,
};
use braid_runtime::delivery::dsh_reinject::queue_with_config;
use braid_runtime::delivery::{format_verification_footer, run_workspace_verification};
use braid_runtime::win_shell::{
    build_delegation_shell_env, resolve_shell_command, resolve_windows_git_bash,
};
use braid_runtime::worker::{JobContext, cmd_ask, cmd_worker};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

struct Sandbox {
    home: PathBuf,
    root: PathBuf,
    dir: PathBuf,
}

impl Sandbox {
    fn new() -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let base = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        fs::create_dir_all(&base).unwrap();
        let home = base.join(format!(
            "braid runtime {}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&home).unwrap();
        let root = home.join("workspace");
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        let dir = workspace_trajectory_dir(&home, &root).unwrap();
        fs::create_dir_all(dir.join("jobs")).unwrap();
        Self { home, root, dir }
    }

    fn save(&self, job: &Value) {
        let state = json!({"workspace_root":self.root, "jobs":[job], "sessions":{}});
        fs::write(self.dir.join("state.json"), state.to_string()).unwrap();
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.home).unwrap();
    }
}

#[test]
fn windows_quoted_path_probe_and_non_destructive_augmentation() {
    let sandbox = Sandbox::new();
    let git = sandbox.root.join("Git");
    for dir in ["bin", "cmd", "usr/bin"] {
        fs::create_dir_all(git.join(dir)).unwrap();
    }
    let bash = git.join("bin").join("bash.exe");
    fs::write(&bash, "").unwrap();
    fs::write(git.join("cmd/git.exe"), "").unwrap();
    let mut env = BTreeMap::from([
        (
            "Path".into(),
            format!("other;\"{}\"", git.join("cmd").display()),
        ),
        ("SHELL".into(), "pwsh.exe".into()),
    ]);
    assert_eq!(resolve_windows_git_bash("win32", &env), Some(bash.clone()));
    assert_eq!(resolve_shell_command("win32", &env), (bash.clone(), "-c"));
    let delegated = build_delegation_shell_env("win32", &env);
    assert!(!delegated.contains_key("PATH"));
    assert_eq!(delegated["SHELL"], bash.to_str().unwrap());
    assert_eq!(delegated["BRAID_GIT_BASH"], delegated["SHELL"]);
    assert_eq!(delegated["CLAUDE_CODE_GIT_BASH_PATH"], delegated["SHELL"]);
    assert_eq!(
        delegated["Path"],
        format!(
            "{};{};{}",
            env["Path"],
            git.join("bin").display(),
            git.join("usr").join("bin").display()
        )
    );
    assert_eq!(build_delegation_shell_env("win32", &delegated), delegated);
    env.insert("BRAID_WINDOWS_SHELL".into(), " Default ".into());
    assert_eq!(
        resolve_shell_command("win32", &env),
        ("cmd.exe".into(), "/c")
    );
    assert_eq!(build_delegation_shell_env("win32", &env), env);
}

#[test]
fn explicit_bash_precedence_opt_out_and_posix_passthrough() {
    let s = Sandbox::new();
    let mut env = BTreeMap::new();
    for (key, name) in [
        ("SHELL", "SH.EXE"),
        ("CLAUDE_CODE_GIT_BASH_PATH", "other.exe"),
        ("BRAID_GIT_BASH", "bash.exe"),
    ] {
        let path = s.root.join(name);
        fs::write(&path, "").unwrap();
        env.insert(key.into(), path.display().to_string());
        assert_eq!(resolve_windows_git_bash("win32", &env), Some(path));
    }
    assert_eq!(build_delegation_shell_env("linux", &env), env);
    assert_eq!(
        resolve_shell_command("linux", &env),
        ("/bin/sh".into(), "-c")
    );
    assert_eq!(
        build_delegation_shell_env("win32", &env)["SHELL"],
        env["SHELL"]
    );
    env.insert("BRAID_WINDOWS_SHELL".into(), "default".into());
    assert_eq!(resolve_windows_git_bash("win32", &env), None);
}

fn finished(s: &Sandbox) -> Value {
    json!({"id":"j-1", "target":"codex", "cwd":s.root,"status":"done",
        "started_at":"2026-01-01T00:00:00.000Z","finished_at":"2026-01-01T00:00:02.600Z"})
}

#[test]
fn dsh_queue_matches_authoritative_pending_receipt_and_never_replaces_it() {
    let s = Sandbox::new();
    let mut job = finished(&s);
    job["caller_host"] = "dsh".into();
    job["caller_session_id"] = " session-1 ".into();
    s.save(&job);
    let queue = |enabled, body| {
        queue_with_config(
            &job,
            &s.home,
            &s.root,
            &json!({"dshReportReinject":enabled}),
            body,
        )
    };
    assert!(queue(false, "skipped").is_none());
    assert!(!s.home.join("dsh-reinject").exists());
    let first = queue(true, "Answer\n---\n[braid verification: PASS]").unwrap();
    assert_eq!(first["key"], "j-1::2026-01-01T00:00:02.600Z::session-1");
    assert_eq!(first["target_session"], "session-1");
    assert_eq!(first["status"], "pending");
    assert_eq!(
        first["report"],
        "[braid-report] job=j-1 target=codex model=default status=done duration=3s files=0\nAnswer"
    );
    assert_eq!(queue(true, "second"), Some(first.clone()));
    let files: Vec<_> = fs::read_dir(s.home.join("dsh-reinject")).unwrap().collect();
    assert_eq!(files.len(), 1);
    let bytes = fs::read(files[0].as_ref().unwrap().path()).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), first);
    let state = braid_core::reader::state::load_state(&s.dir).unwrap();
    assert_eq!(state["jobs"][0]["report_reinject"], first);
    assert!(s.home.join(".dsh-report").is_file());
}

#[test]
fn load_worker_spec_and_save_envelope_without_overwriting_the_user_prompt() {
    let s = Sandbox::new();
    let file = s.dir.join("jobs/j-1.spec.json");
    let spec = json!({"id":"j-1", "target":"dsh", "root":s.root, "cwd":s.root, "prompt":"任务", "readonly":false});
    fs::write(&file, spec.to_string()).unwrap();
    let mut job =
        json!({"id":"j-1", "target":"dsh", "cwd":s.root,"status":"running","spec_file":file});
    s.save(&job);
    let ctx = JobContext::load_from(&s.home, &s.root, "j-1").unwrap();
    let facts =
        json!({"branch":"demo", "windowsGitBash":"bash.exe", "preExistingPorcelain":" M file"});
    let wrapped = ctx.prepare_prompt(facts).unwrap();
    assert!(wrapped.starts_with("[braid delegation context]"));
    assert!(wrapped.contains("git branch: demo"));
    assert!(wrapped.contains(" M file"));
    assert!(!wrapped.contains("Shell (Windows)"));
    let saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(saved["prompt"], "任务");
    assert_eq!(
        wrapped,
        format!("{}\n\n[Task]\n任务", saved["envelope"].as_str().unwrap())
    );
    job["spec_file"] = json!(s.root.join("different.json"));
    s.save(&job);
    assert!(JobContext::load_from(&s.home, &s.root, "j-1").is_err());
    assert!(JobContext::load_from(&s.home, &s.root, "../j-1").is_err());
}

#[test]
fn ask_rejects_invalid_input_before_invoking_a_driver() {
    for (args, message) in [
        ("", "requires `--to"),
        ("--to other --prompt x", "other"),
        ("--to codex --prompt --model x", "--prompt requires a value"),
        ("--to codex --restricted --unrestricted", "cannot combine"),
        ("--to claude --stdin --prompt inline", "ambiguous"),
        ("--to dsh --prompt=", "empty"),
        ("--to grok", "prompt required"),
        ("--to agy --prompt ok --timeout none", "--timeout"),
        ("--to dsh --prompt ok --timeout 121m", "--timeout"),
        ("--to codex --unknown", "unknown flag"),
    ] {
        let argv: Vec<_> = args.split_whitespace().map(String::from).collect();
        let err = cmd_ask(&argv).unwrap_err();
        assert_eq!(err.exit_code, 1, "{args}: {err}");
        assert!(err.message.contains(message), "{args}: {err}");
    }
    let s = Sandbox::new();
    let file = s.root.join("prompt");
    fs::write(&file, "测".repeat(175_000)).unwrap();
    let err = cmd_ask(&[
        "--to=codex".into(),
        format!("--prompt-file={}", file.display()),
    ])
    .unwrap_err();
    assert!(err.message.contains("524288"), "{err}");
}

#[test]
fn worker_cancellation_publishes_once_without_starting_the_driver() {
    const NAME: &str = "worker_cancellation_publishes_once_without_starting_the_driver";
    if std::env::var_os("BRAID_TEST_CANCEL").is_some() {
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(cmd_worker("early").unwrap(), 4);
        std::env::set_current_dir(cwd).unwrap();
        assert_eq!(cmd_worker("early").unwrap(), 0);
        return;
    }
    let s = Sandbox::new();
    let spec = json!({"id":"early", "target":"codex", "root":s.root, "cwd":s.root,"prompt":"x"});
    let job = braid_core::store::jobs::register_job(&s.dir, Some(&s.root), json!({
        "id":"early", "target":"codex", "status":"running", "cwd":s.root,
        "started_at":"2026-01-01T00:00:00.000Z", "cancel_requested_at":"2026-01-01T00:00:01.000Z"
    })).unwrap();
    fs::write(job["spec_file"].as_str().unwrap(), spec.to_string()).unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", NAME])
        .env("BRAID_TEST_CANCEL", "1")
        .env("BRAID_HOME", &s.home)
        .env_remove("BRAID_CONFIG")
        .current_dir(&s.root)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    let state = braid_core::reader::state::load_state(&s.dir).unwrap();
    assert_eq!(state["completed_seq"], 1);
    let done = &state["jobs"][0];
    assert_eq!(done["status"], "canceled");
    assert!(done["target_pid"].is_null());
    assert_eq!(done["worker_identity"]["pid"], done["pid"]);
    assert!(done["worker_identity"]["born"].is_string());
    assert!(
        fs::read_to_string(done["result_file"].as_str().unwrap())
            .unwrap()
            .contains("Execution canceled.")
    );
}

#[test]
fn callback_wire_identity_summary_and_sha256_match_js() {
    let s = Sandbox::new();
    let mut job = finished(&s);
    job["status"] = "attention".into();
    job["workflow"] =
        json!({"phase":"waiting_approval","waiting_stage":"deploy","execution_seq":2});
    job["verification"] =
        json!({"ok":false,"exit_code":1,"command":"private","stdout_tail":"private"});
    job["workspace_delta"] = json!(["M a"]);
    assert_eq!(resolve_callback_event_name(&job), Some("waiting_approval"));
    let payload = build_callback_payload(
        &job,
        &s.root,
        "OK\n---\n[braid warning] note\n---\n[braid workspace delta]\n- a",
    );
    assert_eq!(payload["summary"], "OK\n---\n[braid warning] note");
    assert_eq!(payload["workspace_delta_count"], 1);
    assert_eq!(payload["verification"], json!({"ok":false,"exit_code":1}));
    assert_eq!(payload["waiting_stage"], "deploy");
    assert_eq!(payload["execution_seq"], 2);
    assert_eq!(payload["exit_code"], 5);
    assert_eq!(payload["elapsed_seconds"], 2.6);
    assert_eq!(
        build_callback_payload(&job, &s.root, &"界".repeat(510))["summary"],
        "界".repeat(500)
    );
    assert_eq!(
        callback_target_fingerprint("webhook", "https://example.org/hook", true),
        "bd051c57a28445af109c281ecf5ce8cf3a09c3264e79922e73326ae90fe31cb8"
    );
    assert_eq!(
        callback_target_fingerprint("command", "echo 你好", false),
        "94ba6a5df244b91437eadd1a321caae4bb27e3247d6e364e8086f71b1bb8587a"
    );
}

type Requests = Vec<(String, Value)>;

fn mock_webhook(statuses: &'static [u16]) -> (String, thread::JoinHandle<Requests>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/webhook", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let handle = thread::spawn(move || {
        let mut requests = Vec::new();
        for code in statuses {
            let deadline = Instant::now() + Duration::from_secs(5);
            let stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e)
                        if e.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(e) => panic!("missing callback: {e}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(stream);
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert_ne!(reader.read_line(&mut headers).unwrap(), 0);
            }
            let len = headers
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length")
                        .then(|| v.trim().parse::<usize>().unwrap())
                })
                .unwrap();
            let mut body = vec![0; len];
            reader.read_exact(&mut body).unwrap();
            requests.push((
                headers.to_lowercase(),
                serde_json::from_slice(&body).unwrap(),
            ));
            if *code == 0 {
                thread::sleep(Duration::from_millis(850));
            } else {
                write!(
                    reader.get_mut(),
                    "HTTP/1.1 {code} Mock\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                )
                .unwrap();
            }
        }
        requests
    });
    (url, handle)
}

#[test]
fn webhook_retries_once_with_stable_key_and_persists_one_receipt() {
    let s = Sandbox::new();
    let job = finished(&s);
    s.save(&job);
    let (url, server) = mock_webhook(&[503, 204]);
    let config = json!({"callbacks":{"webhookUrl":url,"webhookIdempotent":true}});
    let dispatch = || dispatch_job_callbacks_with_config(&job, &s.home, &s.root, &config, "ok");
    let start = Instant::now();
    let receipts = dispatch();
    assert!(start.elapsed() >= Duration::from_millis(250));
    for (headers, body) in server.join().unwrap() {
        assert!(headers.starts_with("post /webhook http/1.1"));
        assert!(headers.contains("idempotency-key: j-1:1:done:webhook\r\n"));
        assert!(headers.contains("content-type: application/json"));
        assert_eq!(body, build_callback_payload(&job, &s.root, "ok"));
    }
    assert_eq!(receipts.len(), 1);
    assert_eq!(receipts[0]["status"], "delivered");
    assert_eq!(receipts[0]["attempts"], 2);
    assert_eq!(receipts[0]["status_code"], 204);
    assert!(dispatch().is_empty());
    let state = braid_core::reader::state::load_state(&s.dir).unwrap();
    assert_eq!(state["jobs"][0]["callback_receipts"], json!(receipts));
}

#[test]
fn webhook_timeout_is_unknown_and_is_not_retried() {
    let s = Sandbox::new();
    let job = finished(&s);
    s.save(&job);
    let (url, server) = mock_webhook(&[0]);
    let config = json!({"callbacks":{"webhookUrl":url,"webhookIdempotent":true,"timeoutMs":500}});
    let receipts = dispatch_job_callbacks_with_config(&job, &s.home, &s.root, &config, "ok");
    assert_eq!(server.join().unwrap().len(), 1);
    assert_eq!(receipts[0]["attempts"], 1);
    assert_eq!(receipts[0]["outcome_unknown"], true);
    assert!(dispatch_job_callbacks_with_config(&job, &s.home, &s.root, &config, "ok").is_empty());
}

#[test]
fn command_receives_stdin_and_event_environment() {
    if std::env::var("BRAID_JOB_ID").as_deref() == Ok("j-1")
        && std::env::var_os("BRAID_CALLBACK_EVENT").is_some()
    {
        let payload: Value = serde_json::from_reader(std::io::stdin().lock()).unwrap();
        assert_eq!(payload["job_id"], "j-1");
        assert_eq!(payload["summary"], "hello");
        for key in ["BRAID_CALLBACK_EVENT", "BRAID_JOB_STATUS"] {
            assert_eq!(std::env::var(key).unwrap(), "done");
        }
        assert_eq!(std::env::var("BRAID_JOB_TARGET").unwrap(), "codex");
        return;
    }
    let s = Sandbox::new();
    let job = finished(&s);
    s.save(&job);
    let exe = std::env::current_exe().unwrap();
    let command = format!(
        "\"{}\" --exact command_receives_stdin_and_event_environment",
        exe.display()
    );
    let (url, server) = mock_webhook(&[503]);
    let config = json!({"callbacks":{"command":command,"webhookUrl":url}});
    let dispatch = || dispatch_job_callbacks_with_config(&job, &s.home, &s.root, &config, "hello");
    let receipts = dispatch();
    let requests = server.join().unwrap();
    assert!(!requests[0].0.contains("idempotency-key:"));
    assert_eq!(receipts[0]["attempts"], 1);
    assert_eq!(receipts[0]["status"], "failed");
    assert_eq!(receipts[1]["kind"], "command");
    assert_eq!(receipts[1]["exit_code"], 0, "{receipts:?}");
    assert_eq!(receipts[1]["status"], "delivered");
    assert!(dispatch().is_empty());
}

#[test]
fn verification_records_exit_and_renders_a_bounded_failure_footer() {
    let s = Sandbox::new();
    let run = |command| run_workspace_verification(command, &s.root, Duration::from_secs(5));
    assert!(run("   ").is_none());
    let pass = run("echo verified").unwrap();
    assert_eq!(pass["ok"], true, "{pass}");
    assert_eq!(pass["stdout_tail"], "verified");
    assert!(format_verification_footer(&pass).contains("[braid verification: PASS in "));
    let mut failure = run("exit 7").unwrap();
    assert_eq!(failure["ok"], false);
    assert_eq!(failure["exit_code"], 7);
    failure["duration_ms"] = 1520.into();
    failure["stdout_tail"] = "details".into();
    assert_eq!(
        format_verification_footer(&failure),
        "\n---\n[braid verification: FAIL (exit 7) in 1.5s] `exit 7`\n```text\ndetails\n```"
    );
}
