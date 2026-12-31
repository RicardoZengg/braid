use braid_core::lifecycle::*;
use braid_core::{
    ErrorCategory,
    process::{ManagedProcess, ProcessIdentity, SpawnSpec},
};
use braid_core::{lock, reader::state::load_state, store::jobs};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

#[test]
fn signal_is_opt_in_and_followed_by_an_independent_exit_barrier() {
    let tmp = Temp::new();
    let mut child = ManagedProcess::spawn_gated(sleeper_spec(), |_| Ok(true)).unwrap();
    let mut job = tmp.add("worker", json!({}));
    job = jobs::record_worker(
        &tmp.0,
        &job,
        child.identity().pid.into(),
        AT,
        json!(child.identity()),
    )
    .unwrap();
    let (tx, rx) = mpsc::channel();
    let opts = WaitOptions {
        events: Some(&rx),
        ..WaitOptions::new(ms(200))
    };
    tx.send(WaitEvent::SigInt).unwrap();
    assert_eq!(wait_for_job(&tmp.0, "worker", &opts).unwrap().exit_code, 2);
    assert!(!marker(&job).exists());
    // Drain any unread first signal so slow runners never treat it as a second signal below.
    while rx.try_recv().is_ok() {}
    tx.send(WaitEvent::SigTerm).unwrap();
    thread::scope(|s| {
        s.spawn(|| {
            let start = std::time::Instant::now();
            while !marker(&job).is_file() {
                assert!(start.elapsed() < Duration::from_secs(4));
                thread::sleep(Duration::from_millis(10));
            }
            thread::sleep(Duration::from_millis(80));
            let current = &load_state(&tmp.0).unwrap()["jobs"][0];
            finish(&tmp.0, current, "canceled");
            assert!(
                child
                    .terminate_and_confirm(Duration::from_secs(4))
                    .confirmed
            );
        });
        let result = wait_for_job(
            &tmp.0,
            "worker",
            &WaitOptions {
                events: Some(&rx),
                cancel_on_signal: true,
                ..WaitOptions::new(DurationSpec::Infinite)
            },
        )
        .unwrap();
        assert_eq!(result.exit_code, 4);
        assert!(result.cancellation.unwrap().ok);
    });
}

#[test]
fn repeated_signal_interrupts_grace_without_another_request() {
    let tmp = Temp::new();
    let (mut child, _) = target(&tmp, |_| {});
    let (tx, rx) = mpsc::channel();
    let opts = WaitOptions {
        events: Some(&rx),
        cancel_on_signal: true,
        ..WaitOptions::new(DurationSpec::Infinite)
    };
    tx.send(WaitEvent::SigInt).unwrap();
    tx.send(WaitEvent::SigTerm).unwrap();
    let result = wait_for_job(&tmp.0, "job", &opts).unwrap();
    let report = result.cancellation.unwrap();
    assert_eq!(result.exit_code, 4);
    assert!(report.interrupted && !report.ok);
    assert_eq!(report.requested, ["job"]);
    assert!(child.try_wait().unwrap().is_none());
}

#[cfg(windows)]
#[test]
fn owner_query_failure_survives_result_publication_and_recheck() {
    let tmp = Temp::new();
    let (mut child, job) = target(&tmp, |_| {});
    cancel_job_tree(&[&tmp.0], &job, Duration::ZERO).unwrap();
    child.inject_job_query_failure();
    let receipt =
        terminate_registered(&tmp.0, &job, &mut child, Duration::from_millis(120)).unwrap();
    assert!(!receipt.confirmed);
    let latest = &load_state(&tmp.0).unwrap()["jobs"][0];
    assert_eq!(latest["tree_cleanup"]["reason"], "job_exit_unconfirmed");
    finish(&tmp.0, latest, "canceled");
    let result = cancel_job_tree(&[&tmp.0], latest, Duration::from_secs(2)).unwrap();
    assert!(!result.ok);
    assert_eq!(result.remaining[0].reason, "job_exit_unconfirmed");
}

fn marker(job: &Value) -> PathBuf {
    Path::new(job["spec_file"].as_str().unwrap()).with_added_extension("cancel")
}

#[test]
fn cancel_checks_parent_generation_then_follows_both_edges_across_trajectories() {
    let tmp = Temp::new();
    let other = Temp::new();
    let root = tmp.add(
        "parent",
        json!({"target":"flow","workflow":{"phase":"running","execution_seq":2}}),
    );
    let leaf = tmp.add("leaf", json!({"parent_job_id":"middle"}));
    let middle = other.add("middle", json!({"flow_id":"parent"}));
    let unrelated = other.add("unrelated", json!({}));
    let dirs = [&*tmp.0, &*other.0];
    let mut stale = root.clone();
    stale["workflow"]["execution_seq"] = 1.into();
    assert_eq!(
        cancel_job_tree(&dirs, &stale, Duration::ZERO)
            .unwrap_err()
            .category,
        ErrorCategory::StaleEvidence
    );
    assert!(!marker(&root).exists() && !marker(&leaf).exists());
    let result = cancel_job_tree(&dirs, &root, Duration::ZERO).unwrap();
    assert!(!result.ok);
    assert_eq!(result.requested, ["parent", "leaf", "middle"]);
    println!("P503_TREE={}", json!(result.requested));
    for job in [&root, &middle, &leaf] {
        assert!(marker(job).is_file());
    }
    assert!(!marker(&unrelated).exists());
    let snapshot = fs::read(tmp.0.join("state.json")).unwrap();
    let again = cancel_job_tree(&dirs, &root, Duration::ZERO).unwrap();
    assert!(again.requested.is_empty());
    assert_eq!(fs::read(tmp.0.join("state.json")).unwrap(), snapshot);
}

#[test]
fn a_live_worker_must_commit_state_before_its_sidecar_is_final() {
    let tmp = Temp::new();
    let me = ProcessIdentity::probe(std::process::id()).unwrap().unwrap();
    let job = tmp.add("publishing", json!({}));
    let job = jobs::record_worker(&tmp.0, &job, me.pid.into(), AT, json!(me)).unwrap();
    let report = jobs::Report {
        status: "done",
        finished_at: AT,
        ..Default::default()
    };
    assert!(
        jobs::publish_result_until(&tmp.0, &job, &report, Some(jobs::PublishStep::State)).is_err()
    );
    let opts = WaitOptions::new(ms(0));
    assert_eq!(
        wait_for_job(&tmp.0, "publishing", &opts).unwrap().exit_code,
        2
    );
    assert!(cancel_job_tree(&[&tmp.0], &job, Duration::ZERO).is_err());
    assert!(!marker(&job).exists());
    finish(&tmp.0, &job, "done");
    assert_eq!(
        wait_for_job(&tmp.0, "publishing", &opts).unwrap().exit_code,
        0
    );
}

#[test]
fn a_child_lock_cannot_carry_an_old_cancel_across_parent_resume() {
    let root = Temp::new();
    let sibling = Temp::new();
    let parent = root.add(
        "root",
        json!({"target":"flow","workflow":{"phase":"running","execution_seq":1}}),
    );
    let child = sibling.add("child", json!({"flow_id":"root"}));
    let guard = lock::acquire_lock(&lock::state_lock_path(&sibling.0), Default::default()).unwrap();
    thread::scope(|s| {
        let cancel =
            s.spawn(|| cancel_job_tree(&[&root.0, &sibling.0], &parent, Duration::from_secs(5)));
        let start = std::time::Instant::now();
        while !marker(&parent).exists() {
            assert!(start.elapsed() < Duration::from_secs(4));
            thread::sleep(Duration::from_millis(10));
        }
        lock::update_trajectory_state(&root.0, Default::default(), |state| {
            state["jobs"][0]["workflow"]["execution_seq"] = 2.into();
            Ok(Some(()))
        })
        .unwrap();
        drop(guard);
        let err = cancel.join().unwrap().unwrap_err();
        assert_eq!(err.category, ErrorCategory::StaleEvidence);
        assert_eq!(err.effect, braid_core::EffectState::Unknown);
        assert!(!marker(&child).exists());
    });
}

#[test]
fn unconfirmed_tree_is_not_a_success_even_after_terminal_state() {
    let tmp = Temp::new();
    let job = tmp.add("bad", json!({"tree_cleanup":{"confirmed":false,"reason":"job_exit_unconfirmed","remaining_pids":[]}}));
    finish(&tmp.0, &job, "canceled");
    let outcome = cancel_job_tree(&[&tmp.0], &job, Duration::from_secs(5)).unwrap();
    assert!(!outcome.ok);
    assert_eq!(outcome.remaining[0].reason, "job_exit_unconfirmed");
    println!(
        "P503_CLEANUP={}",
        json!({"ok":outcome.ok,"reason":outcome.remaining[0].reason})
    );
}

#[test]
fn approval_cancel_invalidates_old_claim_and_report() {
    let tmp = Temp::new();
    let job = tmp.add("paused", json!({"target":"flow","workflow":{"phase":"waiting_approval","stages":[{"key":"a","phase":"waiting_approval"}],"tasks":{"a":{"phase":"claimed"}}}}));
    finish(&tmp.0, &job, "attention");
    let result = cancel_job_tree(
        &[&tmp.0],
        &load_state(&tmp.0).unwrap()["jobs"][0],
        Duration::ZERO,
    )
    .unwrap();
    assert!(result.ok);
    let latest = &load_state(&tmp.0).unwrap()["jobs"][0];
    assert_eq!(latest["status"], "canceled");
    assert_eq!(latest["workflow"]["execution_seq"], 2);
    assert_eq!(latest["workflow"]["stages"][0]["phase"], "canceled");
    assert_eq!(latest["workflow"]["tasks"]["a"]["phase"], "canceled");
    assert!(braid_core::reader::state::has_current_result(latest).unwrap());
}

// A bounded, real executable with no shell and no stdin dependency.
#[test]
fn sleeper() {
    if std::env::var_os("P503_SLEEPER").is_some() {
        thread::sleep(Duration::from_secs(30));
    }
}
fn sleeper_spec() -> SpawnSpec {
    let mut spec = SpawnSpec::new(std::env::current_exe().unwrap());
    spec.args = vec!["--exact".into(), "sleeper".into()];
    spec.env_overrides.insert("P503_SLEEPER".into(), "1".into());
    spec
}

fn target(tmp: &Temp, mut adjust: impl FnMut(&mut ProcessIdentity)) -> (ManagedProcess, Value) {
    let me = ProcessIdentity::probe(std::process::id()).unwrap().unwrap();
    let job = tmp.add("job", json!({"timeout":"none"}));
    let mut job = jobs::record_worker(&tmp.0, &job, me.pid.into(), AT, json!(me)).unwrap();
    let child = ManagedProcess::spawn_gated(sleeper_spec(), |id| {
        let mut saved = id.clone();
        adjust(&mut saved);
        job = jobs::record_target(
            &tmp.0,
            &job,
            &jobs::Target {
                pid: id.pid.into(),
                identity: json!(saved),
                started_at: AT,
                hard_deadline_at: None,
                cleanup: None,
            },
        )
        .unwrap();
        Ok(true)
    })
    .unwrap();
    (child, job)
}

#[test]
fn deadline_leaves_unlimited_target_alive_then_registered_owner_cleans_it() {
    let tmp = Temp::new();
    let (mut child, job) = target(&tmp, |_| {});
    let opts = WaitOptions {
        cancel_on_signal: true,
        ..WaitOptions::new(ms(50))
    };
    assert_eq!(wait_for_job(&tmp.0, "job", &opts).unwrap().exit_code, 2);
    assert!(!marker(&job).exists());
    assert!(terminate_registered(&tmp.0, &job, &mut child, Duration::ZERO).is_err());
    assert!(child.try_wait().unwrap().is_none());
    let requested = cancel_job_tree(&[&tmp.0], &job, Duration::ZERO).unwrap();
    assert!(!requested.ok);
    assert_eq!(requested.requested, ["job"]);
    let cleanup = terminate_registered(&tmp.0, &job, &mut child, Duration::from_secs(5)).unwrap();
    assert!(cleanup.confirmed);
    assert!(child.try_wait().unwrap().is_some());
    let latest = &load_state(&tmp.0).unwrap()["jobs"][0];
    assert_eq!(latest["tree_cleanup"]["confirmed"], true);
    assert_eq!(
        latest["cancel_requested_at"],
        fs::read_to_string(marker(&job)).unwrap()
    );
}

#[test]
fn reused_and_unknown_target_neither_signal_nor_wait() {
    for reason in ["identity_reused", "identity_unknown"] {
        let tmp = Temp::new();
        let (mut child, job) = target(&tmp, |id| {
            if reason == "identity_unknown" {
                id.born = Some("invalid".into());
                id.linux_start = None;
            } else if let Some(start) = &id.linux_start {
                id.linux_start = Some(format!("{}:1", start.split_once(':').unwrap().0));
            } else {
                id.born = Some("2001-01-01T00:00:00.000Z".into());
            }
        });
        let start = std::time::Instant::now();
        let res = cancel_job_tree(&[&tmp.0], &job, Duration::from_secs(5)).unwrap();
        assert!(!res.ok);
        assert_eq!(res.remaining[0].reason, reason);
        let evidence =
            terminate_registered(&tmp.0, &job, &mut child, Duration::from_secs(5)).unwrap();
        assert!(!evidence.confirmed);
        assert_eq!(evidence.reason.as_deref(), Some(reason));
        assert!(start.elapsed() < Duration::from_secs(3));
        assert!(child.try_wait().unwrap().is_none());
        println!("P503_REFUSED={}", json!(evidence.reason));
        assert!(
            child
                .terminate_and_confirm(Duration::from_secs(5))
                .confirmed
        );
    }
}

const AT: &str = "2026-01-01T00:00:00.000Z";
struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(format!(
                "p503-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
        fs::create_dir_all(dir.parent().unwrap()).unwrap();
        fs::create_dir(&dir).unwrap();
        fs::create_dir(dir.join("jobs")).unwrap();
        Self(dir)
    }
    fn add(&self, id: &str, extra: Value) -> Value {
        let mut job = json!({"id":id,"target":"fake","status":"running","started_at":AT});
        job.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        jobs::register_job(&self.0, None, job).unwrap()
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn finish(dir: &Path, job: &Value, status: &str) {
    jobs::publish_result(
        dir,
        job,
        &jobs::Report {
            status,
            finished_at: AT,
            ..Default::default()
        },
    )
    .unwrap();
}

#[test]
fn wakes_on_events_and_recovers_when_every_event_is_lost() {
    for notify in [false, true] {
        let tmp = Temp::new();
        // Without a PID the legacy sidecar alone can settle JS wait. A live worker forces
        // this test to observe the later state.json replacement instead.
        let job = tmp.add("one", json!({"pid":std::process::id()}));
        let (tx, rx) = mpsc::channel();
        tx.send(WaitEvent::StateChanged).unwrap();
        let opts = WaitOptions {
            events: Some(&rx),
            poll: Duration::from_millis(if notify { 5000 } else { 10 }),
            ..WaitOptions::new(ms(0))
        };
        assert_eq!(wait_for_job(&tmp.0, "one", &opts).unwrap().exit_code, 2);
        assert_eq!(rx.try_recv(), Ok(WaitEvent::StateChanged));
        let dir = tmp.0.clone();
        thread::scope(|s| {
            s.spawn(|| {
                tx.send(WaitEvent::StateChanged).unwrap();
                thread::sleep(Duration::from_millis(50));
                finish(&dir, &job, "done");
                if notify {
                    tx.send(WaitEvent::StateChanged).unwrap();
                }
            });
            let start = std::time::Instant::now();
            let result = wait_for_job(
                &dir,
                "one",
                &WaitOptions {
                    budget: ms(4000),
                    ..opts
                },
            )
            .unwrap();
            assert_eq!(result.exit_code, 0);
            assert!(start.elapsed() < Duration::from_secs(3));
            assert_eq!(load_state(&dir).unwrap()["jobs"][0]["status"], "done");
        });
    }
}

#[test]
fn disconnected_batch_watcher_still_converges_in_input_order() {
    let tmp = Temp::new();
    let live = tmp.add("live", json!({"pid":std::process::id()}));
    let done = tmp.add("done", json!({}));
    finish(&tmp.0, &done, "done");
    let (tx, rx) = mpsc::channel();
    tx.send(WaitEvent::SigInt).unwrap();
    drop(tx);
    let opts = WaitOptions {
        events: Some(&rx),
        poll: Duration::from_millis(10),
        ..WaitOptions::new(ms(4000))
    };
    thread::scope(|s| {
        s.spawn(|| {
            thread::sleep(Duration::from_millis(60));
            finish(&tmp.0, &live, "error");
        });
        let result = batch_wait(&[&tmp.0], &["done", "live", "done"], &opts).unwrap();
        assert_eq!(result.exit_code, 3);
        assert_eq!(result.jobs[0]["id"], "done");
        assert_eq!(result.jobs[1]["status"], "error");
        assert!(result.summary.is_none() && result.cancellation.is_none());
        assert!(!marker(&live).exists());
    });
}

#[test]
fn stalled_advisories_do_not_release_the_windows_owner() {
    let tmp = Temp::new();
    let job = tmp.add("stall", json!({}));
    for (kind, severity, code) in [
        ("waiting_tool", "advisory", 2),
        (
            "slow_thinking",
            "warning",
            if cfg!(windows) { 2 } else { 5 },
        ),
        ("waiting_tool", "hard", 5),
        ("reconnect_loop", "hard", 5),
    ] {
        lock::write_atomic(
            Path::new(job["progress_file"].as_str().unwrap()),
            json!({"live_state":"stalled","stall_signal":{"kind":kind,"severity":severity}})
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        let result = wait_for_job(
            &tmp.0,
            "stall",
            &WaitOptions {
                cancel_on_signal: true,
                ..WaitOptions::new(ms(120))
            },
        )
        .unwrap();
        assert_eq!(result.exit_code, code);
        assert_eq!(result.jobs[0]["status"], "running");
        assert!(!marker(&job).exists());
    }
}

#[test]
fn stale_progress_cannot_release_a_new_execution() {
    let tmp = Temp::new();
    let job = tmp.add(
        "flow",
        json!({"target":"flow","workflow":{"execution_seq":2,"phase":"running"}}),
    );
    let path = Path::new(job["progress_file"].as_str().unwrap());
    for seq in [1, 2] {
        lock::write_atomic(
            path,
            json!({"execution_seq":seq,"pending_decision":{"summary":"choose"}})
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        let result = wait_for_job(&tmp.0, "flow", &WaitOptions::new(ms(50))).unwrap();
        assert_eq!(result.exit_code, if seq == 1 { 2 } else { 5 });
    }
    assert_eq!(
        wait_for_job(&tmp.0, "flow", &WaitOptions::new(ms(0)))
            .unwrap()
            .exit_code,
        2
    );
}

#[test]
fn batch_precedence_and_early_returns_never_cancel_siblings() {
    let tmp = Temp::new();
    let other = Temp::new();
    for status in ["done", "attention", "canceled", "error", "crashed"] {
        let job = tmp.add(status, json!({}));
        finish(&tmp.0, &job, status);
    }
    let live = other.add("live", json!({"pid":std::process::id()}));
    let opts = WaitOptions::new(ms(0));
    let dirs = [&*tmp.0, &*other.0];
    let before = fs::read(other.0.join("state.json")).unwrap();
    for (ids, fast, code) in [
        ("done", false, 0),
        ("attention done", false, 5),
        ("canceled attention", false, 4),
        ("canceled attention crashed", false, 3),
        ("live error", false, 2),
        ("live error", true, 3),
        ("live error attention", true, 5),
        ("live canceled", true, 2),
    ] {
        let result = batch_wait(
            &dirs,
            &ids.split(' ').collect::<Vec<_>>(),
            &WaitOptions {
                fail_fast: fast,
                ..opts
            },
        )
        .unwrap();
        assert_eq!(result.exit_code, code);
    }
    lock::write_atomic(
        Path::new(live["progress_file"].as_str().unwrap()),
        json!({"pending_decision":{"summary":"你".repeat(200)}})
            .to_string()
            .as_bytes(),
    )
    .unwrap();
    let result = batch_wait(&dirs, &[" live ", "done", "live", ""], &opts).unwrap();
    assert_eq!(result.exit_code, 5);
    assert_eq!(result.jobs.len(), 2);
    let s = result.summary.unwrap();
    assert_eq!(s["jobs"][0]["job_id"], "live");
    assert_eq!(s["pending_decisions"][0]["summary"], "你".repeat(100));
    assert_eq!(s["early_exit_reason"], "pending_decision");
    assert_eq!(fs::read(other.0.join("state.json")).unwrap(), before);
}

#[test]
fn large_batch_includes_the_newline_in_its_byte_ceiling() {
    let tmp = Temp::new();
    let mut state = json!({"jobs":[]});
    let ids: Vec<_> = (0..200)
        .map(|i| format!("{i}{}", "中\"".repeat(30)))
        .collect();
    for id in &ids {
        state["jobs"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":id,"target":"fake","status":"running"}));
    }
    lock::write_atomic(&tmp.0.join("state.json"), state.to_string().as_bytes()).unwrap();
    let result = batch_wait(
        &[&tmp.0],
        &ids.iter().map(String::as_str).collect::<Vec<_>>(),
        &WaitOptions::new(ms(0)),
    )
    .unwrap();
    let s = result.summary.unwrap();
    assert!(s.to_string().len() < 8192);
    assert_eq!(s["pending_count"], 200);
    assert_eq!(s["jobs_omitted"], 200);
}

fn ms(ms: u64) -> DurationSpec {
    DurationSpec::Milliseconds { ms }
}

fn matrix(raw: &Value) -> Value {
    let scenarios: Vec<_> = [
        Budget::Ask,
        Budget::Flow,
        Budget::Send,
        Budget::Wait,
        Budget::McpWait,
    ]
    .map(|kind| budget(kind, raw).ok())
    .into();
    json!({
        "duration":duration_to_ms(raw), "unlimited":is_unlimited_timeout(raw),
        "finite":parse_finite_timeout(raw,"2m",MAX_BACKGROUND_MS).ok(),
        "send":parse_valid_send_timeout(raw,"none").ok(),
        "stall":parse_optional_stall_timeout(raw).ok(),
        "override":parse_wait_timeout_override(raw).ok(),
        "worker":resolve_send_budget_ms(raw).ok(),
        "collection":resolve_wait_budget_ms(raw,WAIT_GRACE_MS).ok(),
        "custom":resolve_wait_budget_ms(raw,5000).ok(),
        "composite":resolve_composite_wait_budget_ms(raw,None,WAIT_GRACE_MS).ok(),
        "explicit":resolve_composite_wait_budget_ms(raw,Some(ms(250)),WAIT_GRACE_MS).ok(),
        "infinite":resolve_composite_wait_budget_ms(raw,Some(DurationSpec::Infinite),WAIT_GRACE_MS).ok(),
        "scenarios":scenarios,
    })
}

// The migration runner supplies inputs, never expected answers. No new binary or binding.
#[test]
fn lifecycle_parity() {
    let Some(file) = std::env::var_os("P503_CASES") else {
        assert_eq!(
            matrix(&json!("none"))["composite"],
            json!({"kind":"infinite"})
        );
        return;
    };
    let data: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    let dir = Path::new(&file).parent().unwrap();
    let budgets: Vec<_> = data["inputs"]
        .as_array()
        .unwrap()
        .iter()
        .map(matrix)
        .collect();
    let mut batches = vec![];
    for case in data["batches"].as_array().unwrap() {
        let ids: Vec<_> = case["ids"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s.as_str().unwrap())
            .collect();
        let result = batch_wait(
            &[dir],
            &ids,
            &WaitOptions {
                fail_fast: case["fast"] == true,
                ..WaitOptions::new(ms(0))
            },
        )
        .unwrap();
        let ids: Vec<_> = result.jobs.iter().map(|j| &j["id"]).collect();
        let code = batch_exit_code(result.jobs.iter().map(|j| j["status"].as_str().unwrap()));
        batches.push(json!({"ids":ids,"code":code,"exit":result.exit_code,"early":result.early_exit,"summary":result.summary}));
    }
    println!(
        "P503_PARITY={}",
        json!({"budgets":budgets,"batches":batches,"grace":CANCEL_GRACE_MS})
    );
}

#[test]
fn timeout_domains_are_not_interchangeable() {
    use Budget::*;
    for (kind, expected) in [
        (Ask, ms(120_000)),
        (Flow, ms(7_200_000)),
        (Send, DurationSpec::Infinite),
        (Wait, ms(100_000)),
        (McpWait, ms(1_200_000)),
    ] {
        assert_eq!(budget(kind, &Value::Null), Ok(expected));
        assert_eq!(budget(kind, &json!(" NoNe ")).is_ok(), kind == Send);
        assert_eq!(
            budget(kind, &json!("0s")).is_ok(),
            matches!(kind, Wait | McpWait)
        );
        assert_eq!(
            budget(kind, &json!("121m")).is_ok(),
            matches!(kind, Wait | McpWait)
        );
    }
    assert_eq!(
        resolve_wait_budget_ms(&json!("none"), 55),
        Ok(ms(1_200_000))
    );
    assert_eq!(
        resolve_composite_wait_budget_ms(&json!("none"), None, 30_000),
        Ok(DurationSpec::Infinite)
    );
    assert_eq!(
        resolve_composite_wait_budget_ms(&json!("120m"), None, 30_000),
        Ok(ms(7_230_000))
    );
    assert_eq!(
        resolve_composite_wait_budget_ms(&json!("none"), Some(ms(5)), 30_000),
        Ok(ms(5))
    );
    assert!(parse_wait_timeout_override(&json!("0s")).is_err());
    assert_eq!(
        parse_wait_timeout_override(&json!("none")),
        Ok(DurationSpec::Infinite)
    );
    assert_eq!(duration_to_ms(&json!("0.0005 S")), Some(1.0));
    assert_eq!(duration_to_ms(&json!(5)), Some(5.0));
    assert_eq!(duration_to_ms(&json!("5")), Some(5000.0));
    for raw in [
        ".1", "1.", "1e5", "+1", "-0", "1 day", "NaN", "Infinity", "1.2.3s",
    ] {
        assert_eq!(duration_to_ms(&json!(raw)), None);
    }
    assert!(budget(Wait, &json!("9007199254740992ms")).is_err());
}
