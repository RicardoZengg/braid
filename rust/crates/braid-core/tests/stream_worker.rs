use braid_core::events::read_job_event_timeline;
use braid_core::process::SpawnSpec;
use braid_core::store::jobs;
use braid_core::worker::{Ask, Run, Stop, Stream, ask_timeout, run_ask, run_streaming};
use braid_core::worker::{Delivery, Verify, run_worker};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;
use std::{fs, thread};

struct Fixture(PathBuf);
impl Fixture {
    fn new(case: &str) -> Self {
        let root = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        fs::create_dir_all(&root).unwrap();
        let dir = root.join(format!("p5-02 {case} {}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let result = fs::remove_dir_all(&self.0);
        if !thread::panicking() {
            result.unwrap();
        }
    }
}
fn node(cwd: &Path, script: &str) -> SpawnSpec {
    static NODE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    let binary = NODE.get_or_init(|| {
        let mut cmd = Command::new("node");
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x0800_0000);
        let out = cmd
            .args(["-p", "process.execPath"])
            .env_remove("NODE_OPTIONS")
            .output()
            .unwrap();
        assert!(out.status.success());
        String::from_utf8(out.stdout).unwrap().trim().into()
    });
    let mut spec = SpawnSpec::new(binary);
    spec.cwd = Some(cwd.into());
    spec.args = vec!["-e".into(), script.into()];
    spec.env_remove.push("NODE_OPTIONS".into());
    for key in ["BRAID_HOME", "BRAID_CONFIG_DIR"] {
        spec.env_overrides
            .insert(key.into(), cwd.to_str().unwrap().into());
    }
    spec
}

#[test]
fn ask_limits_and_broken_pipe() {
    let f = Fixture::new("ask");
    let ask = |script: &str| Ask {
        spec: node(&f.0, script),
        readonly: true,
        input: None,
        timeout: None,
    };
    assert_eq!(ask_timeout(None).unwrap(), Duration::from_secs(120));
    for bad in ["none", "0", "-1s", "0.1ms", "121m", "NaN", ""] {
        assert!(ask_timeout(Some(bad)).is_err());
    }
    assert!(
        run_ask(Ask {
            readonly: false,
            ..ask("process.exit(1)")
        })
        .is_err()
    );
    for extra in [0, 1] {
        let out = run_ask(ask(&format!("process.stdout.write(Buffer.alloc(16*1024*1024));process.stderr.write(Buffer.alloc(16*1024*1024+{extra}));"))).unwrap();
        assert_eq!(out.stdout.len() + out.stderr.len(), 32 * 1024 * 1024);
        assert_eq!(
            out.execution.stop,
            (extra == 1).then_some(Stop::OutputLimit)
        );
        assert!(out.execution.cleanup.confirmed);
    }
    let pipe = run_ask(Ask {
        input: Some(vec![1; 4 * 1024 * 1024]),
        ..ask("console.log('early');process.exit(0)")
    })
    .unwrap();
    assert_eq!(
        pipe.execution.stdin_error,
        Some(std::io::ErrorKind::BrokenPipe)
    );
    assert_eq!(pipe.execution.stop, Some(Stop::InputClosed));
    assert!(pipe.execution.cleanup.confirmed);
    let timeout = run_ask(Ask {
        timeout: Some("200ms"),
        ..ask("setInterval(()=>{},10000)")
    })
    .unwrap();
    assert_eq!(timeout.execution.stop, Some(Stop::HardTimeout));
    assert!(timeout.execution.cleanup.confirmed);
    assert_eq!(fs::read_dir(&f.0).unwrap().count(), 0);
}

#[test]
fn ask_reaps_inheriting_descendant_after_root_exit() {
    let f = Fixture::new("ask-tree");
    let spec = node(
        &f.0,
        r#"
        const p=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{stdio:'inherit',windowsHide:true});
        require('node:fs').writeSync(1,String(p.pid));p.unref();
    "#,
    );
    let out = run_ask(Ask {
        spec,
        readonly: true,
        input: None,
        timeout: Some("5s"),
    })
    .unwrap();
    assert_eq!(out.execution.exit_code, Some(0));
    assert!(out.execution.stop.is_none() && out.execution.cleanup.confirmed);
    let pid = std::str::from_utf8(&out.stdout).unwrap().parse().unwrap();
    // The last Job member can disappear just before its process handle is signaled.
    let start = std::time::Instant::now();
    while braid_core::process::ProcessIdentity::probe(pid)
        .unwrap()
        .is_some()
    {
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "descendant still alive"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

const DRIVERS: [&str; 5] = ["agy", "codex", "claude", "dsh", "grok"];
const STAMP: &str = "2026-12-30T00:00:00.000Z";
fn register(dir: &Path, driver: &str) -> Value {
    register_with_stall(dir, driver, "none")
}
fn register_with_stall(dir: &Path, driver: &str, stall: &str) -> Value {
    fs::create_dir(dir.join("jobs")).unwrap();
    let job = jobs::register_job(dir,None,json!({"id":"task","target":driver,"status":"running","started_at":STAMP,"stall_timeout":stall})).unwrap();
    let pid = std::process::id();
    let identity = braid_core::process::ProcessIdentity::probe(pid)
        .unwrap()
        .unwrap();
    jobs::record_worker(dir, &job, pid.into(), STAMP, json!(identity)).unwrap()
}
fn events(driver: &str) -> [Value; 3] {
    match driver {
        "agy" => [
            json!({"event":"init","init":{"conversation_id":"session"}}),
            json!({"event":"step_update","step_update":{"step_index":0,"step_type":"agent_response","text_delta":"片段"}}),
            json!({"event":"result","result":{"status":"OK","response":"完成"}}),
        ],
        "codex" => [
            json!({"type":"thread.started","thread_id":"session"}),
            json!({"type":"item.updated","item":{"type":"agent_message","text":"片段","id":"a"}}),
            json!({"type":"turn.completed","usage":{"input_tokens":7}}),
        ],
        "claude" => [
            json!({"type":"system","session_id":"session"}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"片段"}]}}),
            json!({"type":"result","result":"完成"}),
        ],
        "dsh" => [
            json!({"type":"session","session":{"id":"session"}}),
            json!({"type":"text","delta":"片段"}),
            json!({"type":"final","response":"完成"}),
        ],
        "grok" => [
            json!({"type":"session","sessionId":"session"}),
            json!({"type":"text","data":"片段"}),
            json!({"type":"end","stopReason":"end_turn","text":"完成"}),
        ],
        _ => unreachable!(),
    }
}
fn emit(dir: &Path, lines: &[Value], end: &str) -> SpawnSpec {
    let mut spec = node(
        dir,
        &format!(
            r#"
        const fs=require('node:fs');fs.writeFileSync('started','1');
        const raw=Buffer.from(JSON.parse(process.env.FIXTURE).map(e=>JSON.stringify(e)).join('\r\n'));
        for(let i=0;i<raw.length;i+=7)fs.writeSync(1,raw.subarray(i,i+7));
        {end}
    "#
        ),
    );
    spec.env_overrides
        .insert("FIXTURE".into(), json!(lines).to_string());
    spec
}
#[test]
fn five_driver_timeline_and_crash() {
    for driver in DRIVERS {
        for case in ["normal", "crash"] {
            let f = Fixture::new(&format!("{driver}-{case}"));
            let job = register(&f.0, driver);
            let [init, text, done] = events(driver);
            let mut lines = vec![init.clone(), init, text];
            if case == "normal" {
                lines.push(done);
            }
            let spec = emit(
                &f.0,
                &lines,
                if case == "normal" {
                    ""
                } else {
                    "process.exit(7)"
                },
            );
            let run = run_streaming(Stream::new(&f.0, &job, spec), |_| Ok(true), || false).unwrap();
            assert_eq!(run.job["conversation_id"], "session");
            assert_eq!(run.job["tree_cleanup"]["confirmed"], true);
            parity(case, &run);
            assert!(run.timeline.byte_offset > 0);
            if case == "normal" {
                assert_eq!(run.status, "done", "{driver}");
                assert_eq!(
                    run.response,
                    if driver == "codex" {
                        "片段"
                    } else {
                        "完成"
                    }
                );
            } else {
                assert_eq!(run.status, "error");
                assert_eq!(run.reason, Some("target_error"));
                assert_eq!(run.response, "片段");
            }
        }
    }
}

fn parity(case: &str, run: &Run) {
    let path = run.job["events_file"].as_str().unwrap();
    let timeline = read_job_event_timeline(Some(path), None, None);
    assert_eq!(run.timeline, timeline, "{case}");
    let progress = fs::read(run.job["progress_file"].as_str().unwrap()).unwrap();
    assert!(progress.len() <= 8192);
    assert_eq!(
        serde_json::from_slice::<Value>(&progress).unwrap(),
        run.progress
    );
    if let Some(execution) = &run.execution {
        assert!(execution.cleanup.confirmed);
        assert_eq!(run.job["tree_cleanup"], json!(execution.cleanup));
        let target: braid_core::process::ProcessIdentity =
            serde_json::from_value(run.job["target_identity"].clone()).unwrap();
        use braid_core::process::IdentityCheckResult::{Dead, Reused};
        assert!(matches!(target.check(), Dead | Reused));
    }
    if std::env::var_os("P502_PARITY").is_some() {
        let lines = fs::read_to_string(path)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        println!(
            "P502={}",
            json!({"driver":run.job["target"],"case":case,"lines":lines,"response":run.response,"status":run.status,"reason":run.reason,"native":run.native,"session":run.job["conversation_id"],"usage":run.usage,"bytes":timeline.byte_offset})
        );
    }
}

fn request_cancel(dir: &Path) {
    braid_core::lock::update_trajectory_state(dir, Default::default(), |s| {
        s["jobs"][0]["cancel_requested_at"] = STAMP.into();
        Ok(Some(()))
    })
    .unwrap();
}

fn matrix(driver: &str) {
    for case in [
        "launch",
        "veto",
        "gate_cancel",
        "linger",
        "stall",
        "timeout",
        "resume",
        "cancel",
        "retry",
        "native",
        "late",
    ] {
        let f = Fixture::new(&format!("{driver}-{case}"));
        let job = register_with_stall(&f.0, driver, if case == "stall" { "50ms" } else { "none" });
        let [init, text, done] = events(driver);
        let mut lines = vec![];
        if !matches!(case, "timeout" | "stall") {
            lines.push(init);
        }
        if matches!(case, "retry" | "linger") && driver != "agy" {
            let retry = json!({"type":"error","message":"reconnecting 2/5","retryable":true});
            lines.extend([retry.clone(), retry]);
        }
        if case != "stall" {
            lines.push(text);
        }
        match case {
            "native"=>lines.push(match driver {
                "agy"=>json!({"event":"result","result":{"status":"ERROR","error":"failure"}}),
                "codex"=>json!({"type":"turn.failed","error":{"message":"failure"}}),
                "claude"=>json!({"type":"result","subtype":"error_max_turns","errors":["failure"]}),
                "dsh"=>json!({"type":"turn/end","reason":{"kind":"error","error":{"message":"failure"}}}),
                _=>json!({"type":"end","stopReason":"refused"}),
            }),
            "timeout"|"resume"|"stall"=>(),
            _=>lines.push(done),
        }
        let mut end = String::from("if(raw.length)fs.writeSync(1,'\\n');");
        if driver == "agy" && matches!(case, "retry" | "linger") {
            end.push_str(r#"fs.writeSync(2,'AGY_ERROR: {"retryable":true,"status":"retry"}\n');"#);
        }
        if case == "stall" {
            end.push_str("setTimeout(()=>process.exit(0),350);");
        } else if case != "retry" {
            end.push_str("setInterval(()=>{},10000);");
        }
        let mut spec = emit(&f.0, &lines, &end);
        if case == "launch" {
            spec.program = f.0.join("missing");
        }
        let mut stream = Stream::new(&f.0, &job, spec);
        stream.grace = Duration::from_millis(if matches!(case, "late" | "cancel") {
            3000
        } else {
            120
        });
        stream.hard_timeout = Some(Duration::from_millis(
            if matches!(case, "timeout" | "resume" | "late") {
                800
            } else {
                5000
            },
        ));
        let mut gate = 0;
        let mut raced = false;
        let run = run_streaming(
            stream,
            |_| {
                gate += 1;
                assert!(!f.0.join("started").exists());
                if case == "gate_cancel" {
                    request_cancel(&f.0);
                }
                Ok(case != "veto")
            },
            || {
                if case == "cancel"
                    && !raced
                    && fs::read_to_string(job["events_file"].as_str().unwrap())
                        .unwrap()
                        .lines()
                        .count()
                        >= 3
                {
                    request_cancel(&f.0);
                    raced = true;
                }
                false
            },
        )
        .unwrap();
        assert_eq!(gate, usize::from(case != "launch"));
        assert_eq!(
            f.0.join("started").exists(),
            !matches!(case, "launch" | "veto" | "gate_cancel")
        );
        let expected = match case {
            "launch" | "veto" => ("error", Some("launch_error")),
            "cancel" | "gate_cancel" => ("canceled", Some("canceled")),
            "stall" => ("error", Some("missing_result")),
            "timeout" => ("error", Some("hard_timeout")),
            "resume" => ("attention", Some("hard_timeout")),
            "native" => ("error", Some("target_error")),
            _ => ("done", None),
        };
        assert_eq!((run.status, run.reason), expected, "{driver}/{case}");
        match case {
            "cancel" => assert!(raced && run.timeline.live_state == "done"),
            "stall" => assert!(run.progress["live_state"] == "stalled" && !run.warnings.is_empty()),
            "linger" | "native" => assert_eq!(
                run.execution.as_ref().unwrap().stop,
                Some(Stop::PostCompletionGrace)
            ),
            "late" => assert_eq!(
                run.execution.as_ref().unwrap().stop,
                Some(Stop::HardTimeout)
            ),
            "retry" => {
                assert!(run.native["recovered_stream_error"].is_string());
                assert_eq!(run.warnings.len(), 1);
            }
            _ => (),
        }
        parity(case, &run);
    }
}
#[test]
fn agy_matrix() {
    matrix("agy");
}
#[test]
fn codex_matrix() {
    matrix("codex");
}
#[test]
fn claude_matrix() {
    matrix("claude");
}
#[test]
fn dsh_matrix() {
    matrix("dsh");
}
#[test]
fn grok_matrix() {
    matrix("grok");
}

fn git() -> PathBuf {
    std::env::split_paths(&std::env::var_os("PATH").unwrap())
        .map(|p| p.join(if cfg!(windows) { "git.exe" } else { "git" }))
        .find(|p| p.is_absolute() && p.is_file())
        .unwrap()
}

#[test]
fn transport_and_long_tool_are_not_effective_progress() {
    for case in ["retry-storm", "long-tool"] {
        let f = Fixture::new(case);
        let job = register_with_stall(&f.0, "dsh", "150ms");
        let active = if case == "long-tool" {
            json!({"type":"tool_call","callId":"one","name":"build"})
        } else {
            json!({"type":"error","message":"retry 3/5"})
        };
        let spec = emit(
            &f.0,
            &[events("dsh")[0].clone(), active],
            r#"
            fs.writeSync(1,'\n');
            setInterval(()=>console.log('{"type":"status"}'),30);
            setTimeout(()=>process.exit(2),600);
        "#,
        );
        let mut stream = Stream::new(&f.0, &job, spec);
        stream.hard_timeout = Some(Duration::from_secs(5));
        let run = run_streaming(stream, |_| Ok(true), || false).unwrap();
        assert_eq!(
            run.timeline,
            read_job_event_timeline(job["events_file"].as_str(), None, None)
        );
        if case == "long-tool" {
            assert_eq!(run.progress["live_state"], "tool_running");
            assert!(run.progress["last_progress_at"].is_string());
            assert_eq!(run.progress["total_tool_calls"], 1);
        } else {
            assert_eq!(run.progress["live_state"], "stalled");
            assert_eq!(run.progress["stall_signal"]["kind"], "reconnect_loop");
            assert!(
                run.progress["last_event_at"].is_string()
                    && run.progress["last_progress_at"].is_null()
            );
        }
    }
}

#[test]
fn dsh_step_usage_and_final_do_not_absorb_prior_log_or_late_deltas() {
    let f = Fixture::new("step-usage");
    let job = register(&f.0, "dsh");
    let first = json!({"type":"status","phase":"step_end","usage":{"inputTokens":7,"outputTokens":3,"cacheReadTokens":2,"totalTokens":15}});
    fs::write(job["events_file"].as_str().unwrap(), format!("{first}\n")).unwrap();
    let second =
        json!({"type":"status","phase":"step_end","usage":{"input_tokens":2,"output_tokens":1}});
    let spec = emit(
        &f.0,
        &[
            first,
            second,
            json!({"type":"tool_call","callId":"one","name":"write"}),
            json!({"type":"tool_result","callId":"one","output":"ok"}),
            json!({"type":"final","response":"answer"}),
            json!({"type":"text","delta":"late"}),
        ],
        "",
    );
    let run = run_streaming(Stream::new(&f.0, &job, spec), |_| Ok(true), || false).unwrap();
    assert_eq!(
        run.timeline,
        read_job_event_timeline(job["events_file"].as_str(), None, None)
    );
    assert_eq!(run.timeline.total_tool_calls, 1);
    assert_eq!(run.timeline.telemetry.usage.unwrap().steps, 3);
    assert_eq!(
        run.usage,
        json!({"steps":2,"input_tokens":9,"cached_tokens":2,"output_tokens":4,"total_tokens":18,"context_usage":{"input_tokens":2,"cached_tokens":0,"output_tokens":1}})
    );
    assert_eq!(run.response, "answer");
}
fn json_file(path: impl AsRef<Path>) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[test]
fn delivery_is_scoped_and_verification_is_evidence_not_a_gate() {
    let git = git();
    for case in ["fail", "pass", "timeout", "canceled", "crash", "stale"] {
        let f = Fixture::new(&format!("delivery-{case}"));
        let cwd = f.0.join("workspace");
        fs::create_dir(&cwd).unwrap();
        let mut init = Command::new(&git);
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut init, 0x0800_0000);
        assert!(
            init.current_dir(&cwd)
                .args(["init", "-q", "-b", "main"])
                .status()
                .unwrap()
                .success()
        );
        fs::write(cwd.join("started"), "old").unwrap();
        let mut job = register(&f.0, "dsh");
        if case == "stale" {
            job["pid"] = 42.into();
        }
        let lines = events("dsh");
        let spec = if case == "crash" {
            emit(&cwd, &lines[..2], "process.exit(3)")
        } else {
            emit(&cwd, &lines, "")
        };
        let verify = node(
            &cwd,
            match case {
                "timeout" => "setInterval(()=>{},10000)",
                "fail" => {
                    "require('node:fs').writeFileSync('verify.txt','verified');console.error('verification failed');process.exitCode=9"
                }
                "pass" => {
                    r#"require('node:child_process').execFileSync('git',['fast-import','--quiet'],{input:'commit refs/heads/main\ncommitter Test <test@example.invalid> 1700000000 +0000\ndata 4\ntest\n\ndone\n',windowsHide:true});"#
                }
                _ => "require('node:fs').writeFileSync('unwanted','1')",
            },
        );
        let delivery = Delivery {
            git: &git,
            raw: false,
            verify: Some(Verify {
                command: "fixture check",
                spec: verify,
                timeout: Duration::from_millis(if case == "timeout" { 250 } else { 5000 }),
            }),
        };
        let result = run_worker(
            Stream::new(&f.0, &job, spec),
            delivery,
            |_| Ok(true),
            || case == "canceled",
        );
        let file = Path::new(job["result_file"].as_str().unwrap());
        if case == "stale" {
            assert_eq!(
                result.unwrap_err().category,
                braid_core::ErrorCategory::StaleEvidence
            );
            assert!(!file.exists());
            assert_eq!(fs::read_to_string(cwd.join("started")).unwrap(), "old");
            continue;
        }
        let done = result.unwrap();
        let body = fs::read_to_string(file).unwrap();
        let meta = json_file(file.with_added_extension("status.json"));
        let state = json_file(f.0.join("state.json"));
        assert_eq!(state["jobs"][0], done);
        assert_eq!(state["completed_seq"], 1);
        assert_eq!(meta["status"], done["status"]);
        assert!(!cwd.join("unwanted").exists());
        if matches!(case, "canceled" | "crash") {
            assert!(done["verification"].is_null());
            assert_eq!(
                done["status"],
                if case == "crash" { "error" } else { "canceled" }
            );
            if case == "crash" {
                assert!(body.contains("片段"));
            }
            continue;
        }
        assert_eq!(state["sessions"]["task"]["conversation_id"], "session");
        assert_eq!(done["status"], "done");
        assert_eq!(done["workspace_delta"], json!(["M  started"]));
        assert_eq!(done["warnings"], case != "pass");
        let v = &done["verification"];
        assert_eq!(meta["verification"], *v);
        assert_eq!(v["tree_cleanup"]["confirmed"], true);
        assert_eq!(v["timed_out"], case == "timeout");
        assert_eq!(
            v["exit_code"],
            match case {
                "timeout" => 124,
                "fail" => 9,
                _ => 0,
            }
        );
        assert_eq!(v["ok"], case == "pass");
        assert!(body.contains("[braid verification:"));
        if case == "fail" {
            assert!(body.contains("verification failed"));
        }
        if case == "pass" {
            assert!(done["end_head"].is_string());
            assert_eq!(done["end_head"], v["git_head"]);
        }
        assert_eq!(v["status_fingerprint"].as_str().unwrap().len(), 16);
        if std::env::var_os("P502_PARITY").is_some() {
            println!("VERIFY={}", json!({"case":case,"verification":v}));
        }
        fs::rename(&cwd, f.0.join("released")).unwrap();
    }
}
