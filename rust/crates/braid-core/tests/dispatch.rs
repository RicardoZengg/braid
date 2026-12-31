use braid_core::{ErrorCategory, dispatch::*, reader::workspace::workspace_trajectory_dir};
use serde_json::{Value, json};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

const AT: &str = "2026-12-30T12:00:00.000Z";
struct Fixture {
    home: PathBuf,
    root: PathBuf,
    dir: PathBuf,
}
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let home = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(format!(
                "dispatch-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        let root = home.join("repo");
        fs::create_dir_all(root.join(".git")).unwrap();
        let dir = workspace_trajectory_dir(&home, &root).unwrap();
        fs::create_dir_all(dir.join("jobs")).unwrap();
        Self { home, root, dir }
    }
    fn scope(&self) -> Scope {
        Scope::new(&self.home,&self.root,AT,json!({"available":["codex","claude","dsh","agy","grok"],"host":"dsh","sessionId":"owner","canSteer":true})).unwrap()
    }
    fn job(&self, id: &str) -> Value {
        json!({"id":id,"target":"codex","cwd":self.root,"started_at":"2026-12-30T11:59:57.000Z","finished_at":AT,"status":"done","conversation_id":"session","readonly":true,"permissions":"restricted","caller_host":"dsh","caller_session_id":"owner","thread_id":"origin","model":"gpt-6.2-sol","effort":"high","spec_file":self.dir.join(format!("jobs/{id}.spec.json"))})
    }
    fn save(&self, jobs: Value) {
        fs::write(
            self.dir.join("state.json"),
            json!({"workspace_root":self.root,"jobs":jobs}).to_string(),
        )
        .unwrap();
    }
    fn state(&self) -> Value {
        braid_core::reader::state::load_state(&self.dir).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.home).unwrap();
    }
}

#[test]
fn continuation_binds_local_selection_and_control_evidence() {
    let f = Fixture::new();
    let mut s = f.scope();
    let first = f.job("first");
    let mut other = f.job("other");
    other["target"] = "dsh".into();
    let mut active = f.job("active");
    active["status"] = "running".into();
    active["conversation_id"] = "busy".into();
    let mut missing = f.job("missing");
    missing["conversation_id"] = Value::Null;
    f.save(json!([first, other, active, missing]));
    let mut q = json!({"last":true,"to":"CODEX","prompt":"码".repeat(174762)+"aa"});
    let p = continue_job(&s, &q, "next").unwrap();
    assert_eq!(p.spec()["continued_from"], "first");
    assert_eq!(p.spec()["conversation_id"], "session");
    assert_eq!(p.spec()["thread_id"], "origin");
    assert!(p.input().starts_with("[braid follow-up | mode: readonly"));
    q["prompt"] = format!("{}a", q["prompt"].as_str().unwrap()).into();
    assert_eq!(
        continue_job(&s, &q, "next").err().unwrap().category,
        ErrorCategory::InvalidInput
    );
    s.entry = Entry::Control;
    let mut q = json!({"id":"first","prompt":"next"});
    assert_eq!(
        continue_job(&s, &q, "next").err().unwrap().category,
        ErrorCategory::StaleEvidence
    );
    q = recovery_selection(&s, "first").unwrap();
    q["prompt"] = "界".repeat(10922).into();
    assert!(continue_job(&s, &q, "next").is_ok());
    q["readonly"] = false.into();
    assert_eq!(
        continue_job(&s, &q, "next").err().unwrap().category,
        ErrorCategory::Unauthorized
    );
    assert_eq!(f.state()["jobs"].as_array().unwrap().len(), 4);
}

#[test]
fn envelopes_lineage_and_refusals() {
    let f = Fixture::new();
    let mut s = f.scope();
    s.config.config["ui"]["lang"] = "en".into();
    s.facts["instructions"] = "  rules  ".into();
    s.facts["parent"] = json!({"id":"flow","readonly":true});
    let q = json!({"to":"codex","prompt":"  task  ","readonly":true,"model":"sol"});
    let sent = dispatch_send(&s, &q, "child").unwrap();
    assert_eq!(sent.spec()["parent_job_id"], "flow");
    assert!(sent.input().contains("in English"));
    assert!(
        sent.input()
            .ends_with("[Standing Instructions]\nrules\n\n  task  ")
    );
    let mut raw = q.clone();
    raw["raw"] = true.into();
    assert_eq!(
        dispatch_send(&s, &raw, "child").unwrap().input(),
        "  task  "
    );
    raw["readonly"] = false.into();
    assert_eq!(
        dispatch_send(&s, &raw, "child").err().unwrap().category,
        ErrorCategory::Unauthorized
    );
    let mut j = f.job("job");
    let mut orig = j.clone();
    orig["prompt"] = "original".into();
    orig["raw"] = true.into();
    fs::write(j["spec_file"].as_str().unwrap(), orig.to_string()).unwrap();
    f.save(json!([j]));
    let q = json!({"id":"job","to":"claude","prompt":"note"});
    let restart = dispatch_restart(&s, &q, "child").unwrap();
    assert_eq!(restart.input(), "original");
    assert_eq!(restart.spec()["restarted_from"], "job");
    assert!(restart.spec()["conversation_id"].is_null());
    let handoff = dispatch_handoff(&s, &q, "child").unwrap();
    assert_eq!(handoff.spec()["handed_off_from"], "job");
    assert_eq!(handoff.spec()["thread_id"], "origin");
    assert_ne!(handoff.spec()["model"], j["model"]);
    assert!(handoff.input().contains("## Original Goal\n\noriginal"));
    let fork = dispatch_fork(&s, &q, "child").unwrap();
    assert_eq!(fork.spec()["forked_from"], "job");
    assert_eq!(fork.spec()["thread_id"], "child");
    assert!(fork.input().contains("independent new thread"));
    assert!(dispatch_fork(&s, &json!({"id":"job","worktree":true}), "child").is_err());
    s.config.config["agents"]["claude"]["enabled"] = false.into();
    assert!(dispatch_handoff(&s, &q, "child").is_err());
    s.config.config["agents"]["claude"]["enabled"] = true.into();
    j["cwd"] = json!(f.home.join("gone"));
    f.save(json!([j]));
    assert!(dispatch_handoff(&s, &q, "child").is_err());
    fs::create_dir_all(f.root.join("nested/.git")).unwrap();
    j["cwd"] = json!(f.root.join("nested"));
    f.save(json!([j]));
    assert_eq!(
        continue_job(&s, &q, "child").err().unwrap().category,
        ErrorCategory::Unauthorized
    );
    assert!(dispatch_restart(&s, &q, "child").is_err());
    assert!(dispatch_fork(&s, &q, "child").is_err());
}

fn auto_scope(f: &Fixture) -> Scope {
    let mut s = f.scope();
    s.config.config["routing"] = json!({"mode":"auto_safe","autoSafeScenarios":["review"],"candidates":["codex"],"maxAutoDelegatesPerSession":1});
    s
}
fn count(f: &Fixture) -> u64 {
    let raw = fs::read(f.home.join("routing-state.json")).unwrap();
    serde_json::from_slice::<Value>(&raw).unwrap()["sessions"]["owner"]["count"]
        .as_u64()
        .unwrap_or(0)
}
#[test]
fn auto_reserves_before_launch_and_only_compensates_proven_failure() {
    let f = Fixture::new();
    let s = auto_scope(&f);
    let mut q = json!({"scenario":"review","prompt":"review","execute":true});
    for (k, v) in [
        ("execute", json!(false)),
        ("scenario", json!("other")),
        ("depth", json!(1)),
        ("requireWorktree", json!(true)),
        ("prompt", json!(format!("sk-{}", "x".repeat(25)))),
    ] {
        let mut bad = q.clone();
        bad[k] = v;
        assert!(dispatch_auto(&s, &bad, "child", |_, _| panic!()).is_err());
    }
    assert!(!f.home.join("routing-state.json").exists());
    assert!(
        dispatch_auto(&s, &q, "a", |_, job| {
            assert_eq!(job["readonly"], true);
            assert_eq!(count(&f), 1);
            Start::NotStarted
        })
        .is_err()
    );
    assert_eq!(count(&f), 0);
    let e = dispatch_auto(&s, &q, "b", |_, _| Start::Unknown).unwrap_err();
    assert_eq!(e.effect, braid_core::EffectState::Unknown);
    assert_eq!(count(&f), 1);
    q["sessionId"] = "forged".into();
    assert!(dispatch_auto(&s, &q, "c", |_, _| panic!()).is_err());
}

fn steer(j: &Value) -> Value {
    json!({"jobId":j["id"],"operationId":"op","executionId":execution_id(j),"prompt":"adjust"})
}

#[test]
fn steer_replay_reads_the_first_receipt_even_after_successor_registration() {
    let f = Fixture::new();
    let s = f.scope();
    let j = f.job("prior");
    f.save(json!([j]));
    let mut q = steer(&j);
    assert_eq!(preview_steer(&s, &q).unwrap()["method"], "continue");
    assert!(f.state()["steer_receipts"].is_null());
    let mut calls = 0;
    for child in ["one", "two"] {
        let r = execute_steer(
            &s,
            &q,
            child,
            |_, _| panic!(),
            |p, j| {
                assert_eq!(p.spec()["steer_operation_id"], "op");
                calls += 1;
                Start::Started(j.clone())
            },
        )
        .unwrap();
        assert_eq!(r["continued_job_id"], "one");
    }
    assert_eq!(calls, 1);
    assert_eq!(f.state()["jobs"].as_array().unwrap().len(), 2);
    q["prompt"] = "different".into();
    assert!(execute_steer(&s, &q, "three", |_, _| panic!(), |_, _| panic!()).is_err());
    q["operationId"] = "compete".into();
    assert!(preview_steer(&s, &q).is_err());
}

fn running(f: &Fixture, pid: u32) -> Value {
    let mut j = f.job("live");
    j["status"] = "running".into();
    j["finished_at"] = Value::Null;
    j["pid"] = pid.into();
    j["worker_started_at"] = AT.into();
    j["worker_identity"] = json!(
        braid_core::process::ProcessIdentity::probe(pid)
            .unwrap()
            .unwrap()
    );
    fs::write(j["spec_file"].as_str().unwrap(), "{}").unwrap();
    f.save(json!([j]));
    j
}
fn native_scope(f: &Fixture) -> Scope {
    let mut s = f.scope();
    s.facts["nativeSteer"] =
        json!({"verified":true,"requestId":true,"acknowledgement":true,"receiptQuery":true});
    s
}
#[test]
fn native_ack_must_match_and_unknown_never_falls_back() {
    let f = Fixture::new();
    let s = native_scope(&f);
    let j = running(&f, std::process::id());
    let q = steer(&j);
    assert_eq!(preview_steer(&s, &q).unwrap()["method"], "native");
    let mut calls = vec![];
    for _ in 0..2 {
        let r = execute_steer(
            &s,
            &q,
            "child",
            |call, key| {
                calls.push(call);
                json!({"status":"accepted","operationId":"wrong","executionId":key["executionId"]})
            },
            |_, _| panic!(),
        )
        .unwrap();
        assert_eq!(r["progress"], "unknown");
    }
    assert_eq!(calls, [NativeCall::Inject, NativeCall::Query]);
    assert!(f.state()["jobs"][0]["cancel_requested_at"].is_null());
    assert!(
        braid_core::store::claims::settle_steer(
            &f.dir,
            &j,
            "op",
            braid_core::store::claims::Steer::Injected,
            AT
        )
        .is_err()
    );
}

// A real process owns the worker PID. It cooperates with the P5-03 marker; the test
// process must observe exit as well as the independently persisted cleanup evidence.
#[test]
fn steer_child() {
    let Some(dir) = std::env::var_os("BRAID_P504_CHILD") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let until = std::time::Instant::now() + std::time::Duration::from_secs(12);
    while !dir.join("jobs/live.spec.json.cancel").exists() {
        assert!(std::time::Instant::now() < until);
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    braid_core::lock::update_trajectory_state(&dir, Default::default(), |state| {
        let job = &mut state["jobs"][0];
        job["status"] = "canceled".into();
        job["finished_at"] = AT.into();
        let proof = braid_core::process::CleanupEvidence {
            confirmed: std::env::var_os("BRAID_P504_CONFIRMED").is_some(),
            reason: None,
            remaining_pids: vec![],
            method: "test",
        };
        job["tree_cleanup"] = json!(proof);
        Ok(Some(()))
    })
    .unwrap();
}
fn cancel_case(confirmed: bool) -> (Value, usize) {
    let f = Fixture::new();
    let s = f.scope();
    let mut command = std::process::Command::new(std::env::current_exe().unwrap());
    command
        .args(["--exact", "steer_child"])
        .env("BRAID_P504_CHILD", &f.dir)
        .env_remove("BRAID_P504_CONFIRMED")
        .stdout(std::process::Stdio::null())
        .stdin(std::process::Stdio::null());
    if confirmed {
        command.env("BRAID_P504_CONFIRMED", "1");
    }
    let mut child = command.spawn().unwrap();
    let j = running(&f, child.id());
    let mut q = steer(&j);
    let preview = preview_steer(&s, &q).unwrap();
    assert_eq!(preview["method"], "cancel_continue");
    assert!(execute_steer(&s, &q, "next", |_, _| panic!(), |_, _| panic!()).is_err());
    q["confirmedWorkerId"] = preview["worker_id"].clone();
    let mut calls = 0;
    let receipt = execute_steer(
        &s,
        &q,
        "next",
        |_, _| panic!(),
        |_, job| {
            calls += 1;
            Start::Started(job.clone())
        },
    )
    .unwrap();
    assert!(child.wait().unwrap().success());
    (receipt, calls)
}
#[test]
fn cancellation_needs_exit_and_positive_cleanup() {
    for ok in [true, false] {
        let (r, n) = cancel_case(ok);
        assert_eq!(n, usize::from(ok));
        assert_eq!(r["progress"] == "continued", ok);
    }
}

#[test]
fn native_claim_excludes_competitors_and_a_late_ack_cannot_replace_a_new_execution() {
    let f = Fixture::new();
    let s = native_scope(&f);
    let j = running(&f, std::process::id());
    let q = steer(&j);
    let mut competitor = q.clone();
    competitor["operationId"] = "other".into();
    let r = execute_steer(
        &s,
        &q,
        "child",
        |call, key| {
            assert_eq!(call, NativeCall::Inject);
            assert!(
                execute_steer(&s, &competitor, "other", |_, _| panic!(), |_, _| panic!()).is_err()
            );
            let replay = execute_steer(&s, &q, "again", |_, _| panic!(), |_, _| panic!()).unwrap();
            assert_eq!(replay["progress"], "registered");
            let mut next = j.clone();
            next["started_at"] = AT.into();
            f.save(json!([next]));
            let mut ack = key.clone();
            ack["status"] = "accepted".into();
            ack
        },
        |_, _| panic!(),
    );
    assert!(r.is_err());
    assert!(f.state()["steer_receipts"].is_null());
    assert!(execute_steer(&s, &q, "again", |_, _| panic!(), |_, _| panic!()).is_err());
}

#[test]
fn steer_requires_fresh_preview_owner_and_worker() {
    let f = Fixture::new();
    let mut s = native_scope(&f);
    s.entry = Entry::Control;
    let j = running(&f, std::process::id());
    let mut q = steer(&j);
    q["trajectoryId"] = recovery_selection(&s, "live").unwrap()["trajectoryId"].clone();
    q["previewId"] = preview_steer(&s, &q).unwrap()["preview_id"].clone();
    q["prompt"] = "changed".into();
    assert!(execute_steer(&s, &q, "child", |_, _| panic!(), |_, _| panic!()).is_err());
    s.facts["sessionId"] = "other".into();
    assert!(preview_steer(&s, &q).is_err());
    s.facts["sessionId"] = "owner".into();
    for (k, v) in [
        ("flow_id", json!("flow")),
        ("cancel_requested_at", json!(AT)),
        ("worker_identity", Value::Null),
        ("reason", json!("waiting_approval")),
        ("pid", json!(1)),
    ] {
        let mut changed = j.clone();
        changed[k] = v;
        f.save(json!([changed]));
        assert!(preview_steer(&s, &q).is_err(), "{k}");
    }
    f.save(json!([j]));
    fs::write(f.dir.join("jobs/live.spec.json.cancel"), AT).unwrap();
    assert!(preview_steer(&s, &q).is_err());
    assert!(f.state()["steer_receipts"].is_null());
}

fn batch_case() -> Value {
    let f = Fixture::new();
    let mut s = f.scope();
    s.entry = Entry::Control;
    let jobs: Vec<_> = ["first", "second", "third", "fourth", "unverified"]
        .iter()
        .map(|id| {
            let mut j = f.job(id);
            j["status"] = "error".into();
            j["conversation_id"] = json!(id);
            if *id != "unverified" {
                j["tree_cleanup"] = json!({"confirmed": true});
                j["worker_check"] = json!({"state": "reused"});
            }
            let mut spec = j.clone();
            spec["prompt"] = "original".into();
            fs::write(j["spec_file"].as_str().unwrap(), spec.to_string()).unwrap();
            j
        })
        .collect();
    f.save(json!(jobs));
    let selections: Vec<_> = jobs
        .iter()
        .map(|j| {
            let mut q = recovery_selection(&s, j["id"].as_str().unwrap()).unwrap();
            q["prompt"] = "retry".into();
            q
        })
        .collect();
    let mut started = vec![];
    let results = batch_retry(
        &s,
        &[
            (Action::Restart, &selections[0], "a"),
            (Action::Restart, &selections[1], "b"),
            (Action::Continue, &selections[2], "c"),
            (Action::Restart, &selections[3], "d"),
            (Action::Restart, &selections[4], "e"),
        ],
        |p, j| {
            started.push(j["id"].clone());
            if j["id"] == "a" {
                assert_eq!(p.spec()["prompt"], "original");
                braid_core::lock::update_trajectory_state(&f.dir, Default::default(), |raw| {
                    raw["jobs"][1]["reason"] = "changed".into();
                    raw["jobs"][3]["caller_session_id"] = "other".into();
                    Ok(Some(()))
                })
                .unwrap();
            }
            Start::Started(j.clone())
        },
    );
    let ok: Vec<_> = results.iter().map(Result::is_ok).collect();
    assert_eq!(
        results[1].as_ref().unwrap_err().category,
        ErrorCategory::StaleEvidence
    );
    assert_eq!(
        results[3].as_ref().unwrap_err().category,
        ErrorCategory::Unauthorized
    );
    assert_eq!(
        results[4].as_ref().unwrap_err().category,
        ErrorCategory::StaleEvidence
    );
    json!({"ok":ok,"started":started})
}
#[test]
fn batch_checks_each_selection_at_its_turn() {
    assert_eq!(
        batch_case(),
        json!({"ok":[true,false,true,false,false],"started":["a","c"]})
    );
}

fn delivery_scope(f: &Fixture) -> Scope {
    let mut s = f.scope();
    s.config.config["callbacks"] = json!({"webhookUrl":"https://example.invalid/notify","webhookIdempotent":true,"command":"notify"});
    s.config.config["dshReportReinject"] = true.into();
    s
}
fn webhook_case(code: u16, idempotent: bool) -> Value {
    let f = Fixture::new();
    let mut s = delivery_scope(&f);
    let j = f.job("job");
    f.save(json!([j]));
    s.config.config["callbacks"]["webhookIdempotent"] = idempotent.into();
    let mut keys = vec![];
    let r = dispatch_callback(&s, &j, "webhook", "attempt", None, "result", |req| {
        assert_eq!(req.payload["summary"], "result");
        assert_eq!(
            f.state()["jobs"][0]["callback_receipts"][0]["status"],
            "pending"
        );
        keys.push(req.idempotency_key.clone());
        CallbackResult::Http(if keys.len() == 1 { code } else { 204 })
    })
    .unwrap();
    assert_eq!(r, f.state()["jobs"][0]["callback_receipts"][0]);
    json!({"status":r["status"],"attempts":r["attempts"],"status_code":r["status_code"],"target_fingerprint":r["target_fingerprint"],"keys":keys})
}
#[test]
fn webhook_retries_once_only_for_opted_in_transient_codes() {
    for code in [408, 429, 500, 502, 503, 504] {
        let row = webhook_case(code, true);
        assert_eq!(
            row["keys"],
            json!(["job:1:done:webhook", "job:1:done:webhook"])
        );
        assert_eq!(row["attempts"], 2);
        assert_eq!(row["status_code"], 204);
        assert_eq!(webhook_case(code, false)["keys"], json!([null]));
    }
    for code in [200, 400, 409, 501, 505] {
        assert_eq!(webhook_case(code, true)["attempts"], 1);
    }
}

fn manual_case() -> Value {
    let f = Fixture::new();
    let mut s = delivery_scope(&f);
    let mut j = f.job("job");
    f.save(json!([j]));
    let failed = dispatch_callback(&s, &j, "webhook", "one", None, "result", |_| {
        CallbackResult::Http(400)
    })
    .unwrap();
    assert_eq!(failed["status"], "failed");
    let mut refused = vec![];
    let deny = |s: &Scope, j: &Value, prior: &str| {
        dispatch_callback(s, j, "webhook", "two", Some(prior), "", |_| panic!()).is_err()
    };
    for (key, value) in [
        ("status", json!("pending")),
        ("status", json!("unknown")),
        ("status", json!("delivered")),
        ("outcome_unknown", json!(true)),
        ("execution_seq", json!(2)),
        ("event", json!("error")),
        ("target_fingerprint", json!("old")),
        ("kind", json!("command")),
    ] {
        j["callback_receipts"] = json!([failed]);
        j["callback_receipts"][0][key] = value;
        f.save(json!([j]));
        refused.push(deny(&s, &j, "one"));
    }
    j["callback_receipts"] = json!([failed]);
    f.save(json!([j]));
    refused.push(deny(&s, &j, "wrong"));
    let cfg = s.config.config["callbacks"].clone();
    for (key, value) in [
        ("webhookUrl", json!("https://example.invalid/moved")),
        ("webhookIdempotent", json!(false)),
        ("events", json!(["error"])),
        ("webhookUrl", Value::Null),
    ] {
        s.config.config["callbacks"] = cfg.clone();
        s.config.config["callbacks"][key] = value;
        refused.push(deny(&s, &j, "one"));
    }
    s.config.config["callbacks"] = cfg;
    let mut calls = 0;
    let r = dispatch_callback(&s, &j, "webhook", "two", Some("one"), "result", |_| {
        calls += 1;
        assert!(deny(&s, &j, "one"));
        CallbackResult::Http(204)
    })
    .unwrap();
    refused.push(deny(&s, &j, "two"));
    assert!(
        braid_core::store::claims::settle_delivery(
            &f.dir,
            &j,
            "webhook",
            "one",
            braid_core::store::claims::Delivery::Unknown,
            AT
        )
        .is_err()
    );
    json!({"refused":refused,"status":r["status"],"attempts":r["attempts"],"calls":calls})
}
#[test]
fn retry_requires_current_known_failure_and_unchanged_event_destination_and_attempt() {
    assert_eq!(
        manual_case(),
        json!({"refused":vec![true;14],"status":"delivered","attempts":2,"calls":1})
    );
}

fn command_case() -> Value {
    let f = Fixture::new();
    let s = delivery_scope(&f);
    let j = f.job("job");
    f.save(json!([j]));
    let mut calls = 0;
    let r = dispatch_callback(&s, &j, "command", "one", None, "result", |req| {
        calls += 1;
        assert!(req.idempotency_key.is_none());
        CallbackResult::Exit(7)
    })
    .unwrap();
    let denied =
        dispatch_callback(&s, &j, "command", "two", Some("one"), "", |_| panic!()).is_err();
    json!({"status":r["status"],"unknown":r["outcome_unknown"],"attempts":r["attempts"],"exit":r["exit_code"],"retryDenied":denied,"calls":calls})
}
#[test]
fn command_exit_and_lost_webhook_ack_are_never_retried() {
    assert_eq!(
        command_case(),
        json!({"status":"unknown","unknown":true,"attempts":1,"exit":7,"retryDenied":true,"calls":1})
    );
    let f = Fixture::new();
    let s = delivery_scope(&f);
    let j = f.job("job");
    f.save(json!([j]));
    let mut received = 0;
    let r = dispatch_callback(&s, &j, "webhook", "a", None, "", |_| {
        received += 1;
        CallbackResult::Unknown
    })
    .unwrap();
    assert_eq!(received, 1);
    assert_eq!(r["status"], "unknown");
    assert!(dispatch_callback(&s, &j, "webhook", "b", Some("a"), "", |_| panic!()).is_err());
    let r = dispatch_callback(&s, &j, "command", "a", None, "", |_| {
        CallbackResult::NotStarted
    })
    .unwrap();
    assert_eq!(r["status"], "failed");
    assert_eq!(
        dispatch_callback(&s, &j, "command", "b", Some("a"), "", |_| {
            CallbackResult::Exit(0)
        })
        .unwrap()["status"],
        "delivered"
    );
}

#[test]
fn replaced_attempt_suppresses_automatic_retry_and_late_settlement() {
    let f = Fixture::new();
    let s = delivery_scope(&f);
    let j = f.job("job");
    f.save(json!([j]));
    let mut calls = 0;
    let r = dispatch_callback(&s, &j, "webhook", "a", None, "", |_| {
        calls += 1;
        braid_core::lock::update_trajectory_state(&f.dir, Default::default(), |state| {
            state["jobs"][0]["callback_receipts"][0]["attempt_id"] = "other".into();
            Ok(Some(()))
        })
        .unwrap();
        CallbackResult::Http(503)
    });
    assert_eq!(calls, 1);
    assert!(r.is_err());
    assert_eq!(
        f.state()["jobs"][0]["callback_receipts"][0]["status"],
        "pending"
    );
}

fn dsh_case() -> Value {
    let f = Fixture::new();
    let s = delivery_scope(&f);
    let mut j = f.job("job");
    j["status"] = "attention".into();
    j["reason"] = "waiting_approval".into();
    j["workflow"] = json!({"phase":"waiting_approval","execution_seq":1,"waiting_stage":"review"});
    let mut received = vec![];
    let mut statuses = vec![];
    for i in 0..6 {
        match i {
            1 => j["workflow"]["waiting_stage"] = "publish".into(),
            2 => j["workflow"]["execution_seq"] = 2.into(),
            3 => {
                j["status"] = "done".into();
                j["reason"] = Value::Null;
                j["workflow"]["phase"] = "done".into();
                j["workflow"]["waiting_stage"] = Value::Null;
            }
            4 => j["finished_at"] = "2026-12-30T12:00:01.000Z".into(),
            5 => j["caller_session_id"] = "next".into(),
            _ => {}
        }
        f.save(json!([j]));
        let queued = queue_dsh_report(&s, &j, "  report  ").unwrap();
        assert_eq!(queued["status"], "pending");
        assert!(reinject_dsh(&s, &j, "wrong", "a", |_| panic!()).is_err());
        let session = j["caller_session_id"].as_str().unwrap();
        let r = reinject_dsh(&s, &j, session, "attempt", |req| {
            assert_eq!(f.state()["jobs"][0]["report_reinject"]["status"], "unknown");
            received.push(json!([req["key"], req["sessionId"], req["text"]]));
            assert!(reinject_dsh(&s, &j, session, "compete", |_| panic!()).is_err());
            i != 0
        })
        .unwrap();
        statuses.push(r["status"].clone());
        let reconnected = delivery_scope(&f);
        assert_eq!(queue_dsh_report(&reconnected, &j, "changed").unwrap(), r);
        assert!(reinject_dsh(&reconnected, &j, session, "b", |_| panic!()).is_err());
        j["report_reinject"] = r;
    }
    json!({"received":received,"statuses":statuses})
}
#[test]
fn dsh_reconnect_does_not_replay_an_ack_loss_or_success() {
    let result = dsh_case();
    assert_eq!(
        result["statuses"],
        json!([
            "unknown",
            "delivered",
            "delivered",
            "delivered",
            "delivered",
            "delivered"
        ])
    );
    assert_eq!(result["received"].as_array().unwrap().len(), 6);
    assert_eq!(
        result["received"][2][0],
        "job::2:waiting_approval:publish::owner"
    );
}

fn steer_case(mode: &str) -> Value {
    let f = Fixture::new();
    let s = native_scope(&f);
    let j = if mode == "continue" {
        let j = f.job("job");
        f.save(json!([j]));
        j
    } else {
        running(&f, std::process::id())
    };
    let q = steer(&j);
    let before = fs::read(f.dir.join("state.json")).unwrap();
    let preview = preview_steer(&s, &q).unwrap();
    assert_eq!(before, fs::read(f.dir.join("state.json")).unwrap());
    let mut calls = 0;
    let mut launches = 0;
    let mut responses = vec![];
    for child in ["one", "two"] {
        let r = execute_steer(
            &s,
            &q,
            child,
            |call, key| {
                calls += 1;
                assert_eq!(key.get("prompt").is_some(), call == NativeCall::Inject);
                let mut ack = key.clone();
                ack["status"] = if mode == "reject" {
                    "rejected"
                } else {
                    "accepted"
                }
                .into();
                if mode == "unknown" || (mode == "query" && call == NativeCall::Inject) {
                    ack["trajectoryId"] = "wrong".into();
                }
                ack
            },
            |_, job| {
                launches += 1;
                Start::Started(job.clone())
            },
        )
        .unwrap();
        responses.push(r);
    }
    assert_eq!(responses[0], responses[1]);
    json!({"method":preview["method"],"interrupts":preview["interrupts"],"calls":calls,"launches":launches,"progress":responses[0]["progress"],"cancel":!f.state()["jobs"][0]["cancel_requested_at"].is_null()})
}
#[test]
fn native_delivery_requires_bound_ack_and_replays_the_receipt() {
    for (mode, progress, count) in [
        ("accepted", "injected", 1),
        ("reject", "stopped", 1),
        ("query", "injected", 2),
        ("unknown", "unknown", 2),
    ] {
        let r = steer_case(mode);
        assert_eq!(r["progress"], progress);
        assert_eq!(r["calls"], count);
        assert_eq!(r["launches"], 0);
    }
}

fn route_case(mode: &str) -> Value {
    let f = Fixture::new();
    let s = auto_scope(&f);
    let mut reserved = 0;
    let mut isolation = false;
    let q = json!({"scenario":"review","prompt":"review","execute":true});
    let result = dispatch_auto(&s, &q, "route", |_, job| {
        reserved = count(&f);
        isolation = job["readonly"] == true;
        match mode {
            "started" => Start::Started(job.clone()),
            "notStarted" => Start::NotStarted,
            _ => Start::Unknown,
        }
    });
    json!({"reserved":reserved,"readonly":isolation,"dispatched":result.is_ok(),"after":count(&f)})
}

fn launch_projection(p: &Plan) -> Value {
    let spec = p.spec();
    let mut row = json!({});
    for key in [
        "continued_from",
        "restarted_from",
        "handed_off_from",
        "forked_from",
        "conversation_id",
        "thread_id",
        "target",
        "model",
        "effort",
        "readonly",
        "permissions",
        "raw",
        "root_caller",
        "timeout",
        "cwd",
    ] {
        row[key] = spec[key].clone();
    }
    let body = spec["prompt"].as_str().unwrap();
    row["bytes"] = body.len().into();
    if body.len() < 4096 {
        row["prompt"] = body.into();
    }
    row
}

// Only the migration script requests this projection. JS supplies inputs, never expected values.
#[test]
#[ignore = "run by scripts/migration/p5-04-dispatch-parity.mjs"]
fn dispatch_parity() {
    let home = PathBuf::from(std::env::var_os("BRAID_P504_FIXTURE").unwrap());
    let cases: Value = serde_json::from_slice(&fs::read(home.join("cases.json")).unwrap()).unwrap();
    let mut s = Scope::new(
        &home,
        &home.join("repo"),
        AT,
        json!({"available":["codex","claude"],"host":"dsh","sessionId":"owner","canSteer":true}),
    )
    .unwrap();
    let mut out = json!({"selection":recovery_selection(&s,"job").unwrap()});
    for (name, case) in cases.as_object().unwrap() {
        s.entry = if case["control"] == true {
            Entry::Control
        } else {
            Entry::Cli
        };
        let q = &case["q"];
        let plan = match case["action"].as_str().unwrap() {
            "continue" => continue_job(&s, q, "child"),
            "restart" => dispatch_restart(&s, q, "child"),
            "handoff" => dispatch_handoff(&s, q, "child"),
            "fork" => dispatch_fork(&s, q, "child"),
            _ => panic!(),
        };
        out["dispatch"][name] = match plan {
            Ok(p) => launch_projection(&p),
            Err(e) if case["category"] == true => json!(e.category),
            Err(_) => false.into(),
        };
    }
    for mode in ["notStarted", "unknown", "started"] {
        out["route"][mode] = route_case(mode);
    }
    for mode in ["continue", "accepted", "reject", "unknown", "query"] {
        out["steer"][mode] = steer_case(mode);
    }
    for ok in [true, false] {
        let (r, n) = cancel_case(ok);
        out["steer"][format!("cleanup-{ok}")] =
            json!({"method":r["method"],"progress":r["progress"],"launches":n});
    }
    out["batch"] = batch_case();
    for code in [204, 400, 408, 409, 429, 500, 501, 502, 503, 504, 505] {
        out["webhook"][code.to_string()] = webhook_case(code, true);
    }
    out["webhook"]["noOptIn"] = webhook_case(503, false);
    out["command"] = command_case();
    out["manual"] = manual_case();
    out["dsh"] = dsh_case();
    println!("P504:{out}");
}
