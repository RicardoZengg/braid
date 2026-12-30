use braid_core::store::claims::*;
use braid_core::store::jobs::*;
use braid_core::store::policy_store::*;
use braid_core::{CoreError, EffectState, ErrorCategory};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn simultaneous_steer_receipts_exclude_followups_and_settle_once() {
    let f = Fixture::new();
    let d = &f.0;
    let job = register_job(d, None, ordinary("j")).unwrap();
    let done = publish_result(d, &job, &report()).unwrap();
    let claim = || claim_steer(d, &done, "op", "continue", "next", AT).unwrap();
    let hits = std::thread::scope(|s| {
        let a = s.spawn(claim);
        let b = s.spawn(claim);
        [a.join().unwrap(), b.join().unwrap()]
    });
    assert_eq!(hits.iter().filter(|c| c.claimed).count(), 1);
    assert_eq!(hits[0].receipt, hits[1].receipt);
    assert_eq!(
        claim_steer(d, &done, "op", "continue", "changed", AT),
        Err(STALE)
    );
    assert_eq!(claim_followup(d, &done, "f", "child", AT), Err(STALE));
    assert_eq!(
        settle_steer(d, &done, "late", Steer::NoEffect, AT),
        Err(STALE)
    );
    settle_steer(d, &done, "op", Steer::NoEffect, AT).unwrap();
    assert!(!claim().claimed);
    let follow = || claim_followup(d, &done, "f", "child", AT).unwrap();
    assert!(follow().claimed);
    assert!(!follow().claimed);
    assert_eq!(
        claim_steer(d, &done, "second", "continue", "next", AT),
        Err(STALE)
    );
    let mut child = ordinary("child");
    child["continued_from"] = "j".into();
    assert_eq!(
        settle_followup(d, &done, "late", Some(child.clone())),
        Err(STALE)
    );
    settle_followup(d, &done, "f", Some(child)).unwrap();
    assert!(!follow().claimed);
    assert_eq!(f.state()["jobs"][1]["id"], "child");
    assert!(f.state().get("pending_followups").is_none());
}

#[test]
fn steer_reservation_registers_exactly_one_successor() {
    let f = Fixture::new();
    let d = &f.0;
    let job = register_job(d, None, ordinary("source")).unwrap();
    let done = publish_result(d, &job, &report()).unwrap();
    let claim = || claim_steer(d, &done, "op", "continue", "next", AT).unwrap();
    assert!(claim().claimed);
    let settle = |outcome| settle_steer(d, &done, "op", outcome, AT);
    assert_eq!(settle(Steer::Reserve("next")), Err(STALE));
    settle(Steer::Verifying).unwrap();
    settle(Steer::Reserve("next")).unwrap();
    let mut next = ordinary("next");
    next["continued_from"] = "source".into();
    assert_eq!(register_job(d, None, next.clone()), Err(STALE));
    assert_eq!(settle(Steer::NoEffect), Err(STALE));
    settle(Steer::Continued(next.clone())).unwrap();
    assert_eq!(settle(Steer::Continued(next)), Err(STALE));
    let duplicate = claim();
    assert!(!duplicate.claimed);
    assert_eq!(duplicate.receipt["continued_job_id"], "next");
    assert_eq!(f.state()["jobs"].as_array().unwrap().len(), 2);
}

#[test]
fn native_unknown_and_cancel_marker_block_automatic_fallback() {
    let f = Fixture::new();
    let d = &f.0;
    let job = register_job(d, None, ordinary("native")).unwrap();
    let worker = record_worker(d, &job, 41, AT, Value::Null).unwrap();
    claim_steer(d, &worker, "first", "native", "next", AT).unwrap();
    settle_steer(d, &worker, "first", Steer::Unknown, AT).unwrap();
    assert_eq!(
        settle_steer(d, &worker, "first", Steer::Injected, AT),
        Err(STALE)
    );
    assert_eq!(
        claim_steer(d, &worker, "retry", "cancel_continue", "next", AT),
        Err(STALE)
    );
    let job = register_job(d, None, ordinary("cancel")).unwrap();
    let worker = record_worker(d, &job, 42, AT, Value::Null).unwrap();
    fs::write(d.join("jobs").join("cancel.spec.json.cancel"), AT).unwrap();
    assert_eq!(
        claim_steer(d, &worker, "op", "native", "next", AT),
        Err(STALE)
    );
}

#[test]
fn checkpoint_preserves_stage_extensions_and_rejects_stale_approval() {
    let f = Fixture::new();
    let d = &f.0;
    let mut flow = running("checkpoint");
    flow["workflow"]["stages"] =
        json!([{"key":"s","phase":"running","extension":42,"approved_at":AT}]);
    let job = register_job(d, None, flow).unwrap();
    assert!(claim_checkpoint(d, &job, "a", AT).unwrap().claimed);
    assert_eq!(claim_checkpoint(d, &job, "b", AT), Err(STALE));
    let patch = json!({"phase":"running","stages":[{"key":"s","phase":"done"}]});
    assert_eq!(store_checkpoint(d, &job, "b", &patch), Err(STALE));
    assert_eq!(
        store_checkpoint(d, &job, "a", &json!({"execution_seq":2})),
        Err(STALE)
    );
    assert_eq!(
        store_checkpoint(
            d,
            &job,
            "a",
            &json!({"stages":[{"key":"s","approved_at":null}]})
        ),
        Err(STALE)
    );
    store_checkpoint(d, &job, "a", &patch).unwrap();
    assert!(!claim_checkpoint(d, &job, "a", AT).unwrap().claimed);
    assert_eq!(store_checkpoint(d, &job, "a", &patch), Err(STALE));
    let wf = &f.state()["jobs"][0]["workflow"];
    assert_eq!(
        wf["stages"][0],
        json!({"key":"s","phase":"done","extension":42,"approved_at":AT})
    );
    assert_eq!(wf["extension"], false);
}

#[test]
fn checkpoint_claim_does_not_authorize_overwriting_a_concurrent_approval_or_rerun() {
    let f = Fixture::new();
    let d = &f.0;
    let mut flow = running("flow");
    flow["workflow"]["stages"] = json!([{"key":"s","phase":"waiting_approval"}]);
    let old = register_job(d, None, flow).unwrap();
    claim_checkpoint(d, &old, "before", AT).unwrap();
    let mutate = |change: fn(&mut Value)| {
        braid_core::lock::update_trajectory_state(d, Default::default(), |state| {
            change(&mut state["jobs"][0]["workflow"]);
            Ok(Some(()))
        })
        .unwrap();
    };
    mutate(|wf| wf["stages"][0]["approved_at"] = AT.into());
    let changed = f.state()["jobs"][0].clone();
    let patch = json!({"phase":"done"});
    assert_eq!(store_checkpoint(d, &old, "before", &patch), Err(STALE));
    assert_eq!(store_checkpoint(d, &changed, "before", &patch), Err(STALE));
    claim_checkpoint(d, &changed, "after", AT).unwrap();
    mutate(|wf| wf["execution_seq"] = json!(2));
    let snapshot = f.state();
    assert_eq!(store_checkpoint(d, &changed, "after", &patch), Err(STALE));
    assert_eq!(f.state(), snapshot);
}

fn ordinary(id: &str) -> Value {
    json!({"id":id,"target":"codex","status":"running","started_at":AT,"caller_host":"dsh","caller_session_id":"session"})
}
#[test]
fn callbacks_retry_only_failed_known_attempt_and_dsh_does_not_resend_unknown() {
    let f = Fixture::new();
    let d = &f.0;
    let job = register_job(d, None, ordinary("j")).unwrap();
    let done = publish_result(d, &job, &report()).unwrap();
    let claim = |id, prior| claim_delivery(d, &done, "webhook", id, "channel", prior, AT);
    assert!(claim("one", None).unwrap().claimed);
    assert!(!claim("one", None).unwrap().claimed);
    assert_eq!(claim("two", None), Err(STALE));
    settle_delivery(d, &done, "webhook", "one", Delivery::Failed("network"), AT).unwrap();
    assert_eq!(
        claim_delivery(d, &done, "webhook", "two", "other", Some("one"), AT),
        Err(STALE)
    );
    assert_eq!(claim("two", Some("one")).unwrap().receipt["attempts"], 2);
    assert_eq!(
        settle_delivery(d, &done, "webhook", "one", Delivery::Delivered, AT),
        Err(STALE)
    );
    settle_delivery(d, &done, "webhook", "two", Delivery::Unknown, AT).unwrap();
    assert_eq!(claim("three", Some("two")), Err(STALE));
    let queue = queue_reinject(d, &done, "report", AT).unwrap();
    assert_eq!(queue.receipt["key"], format!("j::{AT}::session"));
    assert!(claim_reinject(d, &done, "deliver", AT).unwrap().claimed);
    assert!(!claim_reinject(d, &done, "deliver", AT).unwrap().claimed);
    assert_eq!(claim_reinject(d, &done, "new", AT), Err(STALE));
    assert_eq!(settle_reinject(d, &done, "new", true, AT), Err(STALE));
    settle_reinject(d, &done, "deliver", true, AT).unwrap();
    assert!(!queue_reinject(d, &done, "report", AT).unwrap().claimed);
    assert_eq!(
        f.state()["jobs"][0]["report_reinject"]["status"],
        "delivered"
    );
    assert_eq!(f.state()["jobs"][0]["status"], "done");
}
#[test]
fn patch_checks_only_global_revision_and_distinguishes_false_from_delete() {
    let f = Fixture::new();
    let d = &f.0;
    let _held = braid_core::lock::acquire_lock(&d.join("state.lock"), Default::default()).unwrap();
    let file = d.join("config.json");
    let raw = r#"{"agents":{"codex":{"enabled":true,"future":0}},"routing":{"mode":"suggest","candidates":["dsh"]},"future":true}"#;
    fs::write(&file, raw).unwrap();
    let patch = json!({"agents":{"codex":null,"dsh":{"enabled":false}},"routing":{"mode":"off"},"maxRetainedDays":0});
    assert!(patch_global_config(d, "project", &patch, None).is_err());
    assert_eq!(
        patch_global_config(d, "global", &patch, Some("expired")),
        Err(STALE)
    );
    assert_eq!(fs::read_to_string(&file).unwrap(), raw);
    let rev = routing_revision(raw.as_bytes()).unwrap();
    patch_global_config(d, "global", &patch, Some(&rev)).unwrap();
    let saved = read(&file);
    assert_eq!(
        saved["agents"],
        json!({"codex":{"future":0},"dsh":{"enabled":false}})
    );
    assert_eq!(saved["routing"], json!({"mode":"off","candidates":["dsh"]}));
    assert_eq!(saved["maxRetainedDays"], 0);
    assert_eq!(saved["future"], true);
    assert_eq!(
        patch_global_config(d, "global", &patch, Some(&rev)),
        Err(STALE)
    );
    for bad in [
        json!({"routing":{"mode":"bad"}}),
        json!({"routing":{"cooldown":{"failureThreshold":0}}}),
        json!({"ui":{"theme":"bad"}}),
        json!({"timeouts":{"ask":"none"}}),
        json!({"agents":{"bogus":null}}),
    ] {
        assert!(patch_global_config(d, "global", &bad, None).is_err());
        assert_eq!(read(&file), saved);
    }
}

#[test]
fn independent_budget_and_cooldown_decay() {
    let f = Fixture::new();
    let d = &f.0;
    let _held = braid_core::lock::acquire_lock(&d.join("state.lock"), Default::default()).unwrap();
    let _cfg =
        braid_core::lock::acquire_lock(&d.join("config.json.lock"), Default::default()).unwrap();
    let path = d.join("routing-state.json");
    fs::write(
        &path,
        r#"{"future":false,"sessions":{"s":{"count":1,"updated_at":1,"x":3}}}"#,
    )
    .unwrap();
    assert_eq!(reserve_session_slot(d, " s ", 2, 2).unwrap()["count"], 2);
    assert_eq!(reserve_session_slot(d, "s", 2, 3).unwrap()["ok"], false);
    assert_eq!(release_reservation(d, "s", 4).unwrap(), 1);
    assert_eq!(read(&path)["sessions"]["s"]["x"], 3);
    let cfg = json!({"durationMs":20,"windowMs":10});
    let fail = |time| {
        record_target_outcome(d, "Codex", "inherit", "error", "network", &cfg, time).unwrap()
    };
    assert_eq!(fail(5), 0);
    assert_eq!(fail(16), 0);
    assert_eq!(fail(26), 46);
    assert_eq!(fail(46), 0);
    record_target_outcome(d, "codex", "", "done", "", &cfg, 47).unwrap();
    assert_eq!(read(&path)["cooldowns"], json!({}));
    fail(48);
    fail(49);
    assert_eq!(
        reset_routing_state(d, Some("codex"), None, false, false, 50).unwrap(),
        1
    );
    assert_eq!(
        reserve_session_slot(d, "s", 1, 86_400_004).unwrap()["ok"],
        true
    );
    reset_routing_state(d, None, None, false, true, 86_400_004).unwrap();
    assert_eq!(
        read(&path),
        json!({"future":false,"version":1,"sessions":{},"cooldowns":{}})
    );
    let mut full = read(&path);
    for i in 0..256 {
        full["sessions"][format!("s{i}")] = json!({"count":1,"updated_at":100});
    }
    fs::write(&path, full.to_string()).unwrap();
    assert_eq!(reserve_session_slot(d, "z", 1, 100).unwrap()["ok"], true);
    assert_eq!(reserve_session_slot(d, "z", 1, 100).unwrap()["ok"], false);
    assert_eq!(read(&path)["sessions"].as_object().unwrap().len(), 256);
}

const AT: &str = "2026-12-30T11:22:33.000Z";
fn base() -> PathBuf {
    option_env!("CARGO_TARGET_TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
}
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = base().join(format!(
            "job-store-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(base()).unwrap();
        fs::create_dir(&dir).unwrap();
        fs::create_dir(dir.join("jobs")).unwrap();
        Self(dir)
    }
    fn state(&self) -> Value {
        read(&self.0.join("state.json"))
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}
fn read(file: &Path) -> Value {
    serde_json::from_slice(&fs::read(file).unwrap()).unwrap()
}
fn running(id: &str) -> Value {
    json!({"id":id,"target":"flow","status":"running","started_at":AT,"workflow":{"phase":"running","extension":false},"extension":[0,null]})
}
const STALE: CoreError = CoreError {
    category: ErrorCategory::StaleEvidence,
    effect: EffectState::NotApplied,
};
#[test]
fn registration_and_worker_target_compare_and_swap() {
    let f = Fixture::new();
    let d = &f.0;
    let job = register_job(d, None, running("first")).unwrap();
    assert_eq!(
        job["spec_file"],
        json!(d.join("jobs").join("first.spec.json"))
    );
    assert_eq!(register_job(d, None, running("first")), Err(STALE));
    let mut prior = job.clone();
    prior["workflow"]["execution_seq"] = json!(1);
    assert!(same_execution(&job, &prior));
    prior["workflow"]["execution_seq"] = json!(2);
    assert_eq!(
        record_worker(d, &prior, 10, AT, json!({"pid":10})),
        Err(STALE)
    );
    let worker = record_worker(d, &job, 10, AT, json!({"pid":10,"born":"stamp"})).unwrap();
    assert_eq!(record_worker(d, &job, 11, AT, Value::Null), Err(STALE));
    let target = Target {
        pid: 20,
        identity: json!({"pid":20,"parent":10,"born":"target"}),
        started_at: AT,
        hard_deadline_at: None,
        cleanup: None,
    };
    assert_eq!(record_target(d, &job, &target), Err(STALE));
    let current = record_target(d, &worker, &target).unwrap();
    assert_eq!(record_target(d, &worker, &target), Err(STALE));
    assert_eq!(current["extension"], json!([0, null]));
    assert!(current.get("execution_seq").is_none());
    assert!(f.state().get("workspace_root").is_none());
    assert_eq!(f.state()["jobs"][0], current);
}

#[test]
fn target_birth_and_cleanup_may_only_advance_a_pending_launch() {
    let f = Fixture::new();
    let d = &f.0;
    let job = register_job(d, None, ordinary("launch")).unwrap();
    let worker = record_worker(d, &job, 10, AT, Value::Null).unwrap();
    let mut input = Target {
        pid: 12,
        started_at: AT,
        identity: Value::Null,
        hard_deadline_at: None,
        cleanup: None,
    };
    let launch = record_target(d, &worker, &input).unwrap();
    assert_eq!(launch["tree_cleanup"]["reason"], "cleanup_pending");
    assert_eq!(record_target(d, &launch, &input), Err(STALE));
    input.identity = json!({"pid":12,"born":"target"});
    let identified = record_target(d, &launch, &input).unwrap();
    input.cleanup = Some(json!({"confirmed":false,"reason":"incomplete_teardown"}));
    assert_eq!(record_target(d, &launch, &input), Err(STALE));
    let closed = record_target(d, &identified, &input).unwrap();
    input.cleanup = Some(json!({"confirmed":true}));
    assert_eq!(record_target(d, &closed, &input), Err(STALE));
    assert_eq!(f.state()["jobs"][0], closed);
}

fn report() -> Report<'static> {
    Report {
        status: "done",
        finished_at: AT,
        body: "new body",
        ..Default::default()
    }
}
#[test]
fn partial_publication_never_commits_terminal_state() {
    for step in [PublishStep::Body, PublishStep::Metadata, PublishStep::State] {
        let f = Fixture::new();
        let d = &f.0;
        let mut job = running("work");
        job["workflow"]["execution_seq"] = json!(2);
        let job = register_job(d, None, job).unwrap();
        let job = record_worker(d, &job, 42, AT, Value::Null).unwrap();
        let body = Path::new(job["result_file"].as_str().unwrap());
        let meta = body.with_added_extension("status.json");
        fs::write(body, "old").unwrap();
        fs::write(&meta, r#"{"status":"done"}"#).unwrap();
        let before = fs::read(d.join("state.json")).unwrap();
        let err = publish_result_until(d, &job, &report(), Some(step)).unwrap_err();
        assert_eq!(err.category, ErrorCategory::ExecutionFailed);
        assert_eq!(before, fs::read(d.join("state.json")).unwrap());
        assert_eq!(
            fs::read_to_string(body).unwrap(),
            if step == PublishStep::Body {
                "old"
            } else {
                "new body"
            }
        );
        assert_eq!(
            read(&meta)["execution_seq"] == 2,
            step == PublishStep::State
        );
        assert!(!braid_core::reader::state::has_current_result(&job).unwrap());
        let done = publish_result(d, &job, &report()).unwrap();
        assert_eq!(done["completed_seq"], 1);
        assert_eq!(f.state()["completed_seq"], 1);
        assert!(braid_core::reader::state::has_current_result(&done).unwrap());
        assert_eq!(publish_result(d, &job, &report()), Err(STALE));
    }
}
#[test]
fn removal_queues_cleanup_but_never_removes_files() {
    let f = Fixture::new();
    let d = &f.0;
    let job = register_job(d, Some(d), running("flow")).unwrap();
    let plan = json!({"name":"flow.result.md","id":"flow","identity":"disk-identity"});
    assert!(
        mark_deleted_with_pending_artifacts(
            d,
            std::slice::from_ref(&job),
            std::slice::from_ref(&plan)
        )
        .is_err()
    );
    let done = publish_result(d, &job, &report()).unwrap();
    let ids = archive_jobs(d, std::slice::from_ref(&done), Some(AT)).unwrap();
    assert_eq!(ids, ["flow"]);
    assert_eq!(
        mark_deleted_with_pending_artifacts(d, &[done], &[]),
        Err(STALE)
    );
    let archived = f.state()["jobs"][0].clone();
    mark_deleted_with_pending_artifacts(d, &[archived], std::slice::from_ref(&plan)).unwrap();
    assert_eq!(f.state()["jobs"], json!([]));
    assert_eq!(f.state()["pending_artifacts"], json!([plan]));
    assert_eq!(
        settle_artifacts(
            d,
            &[json!({"id":"flow","name":"flow.result.md","identity":"swapped"})]
        ),
        Err(STALE)
    );
    settle_artifacts(d, &[plan]).unwrap();
    assert!(f.state().get("pending_artifacts").is_none());
    assert!(Path::new(job["result_file"].as_str().unwrap()).is_file());
    let _held = braid_core::lock::acquire_lock(&d.join("state.lock"), Default::default()).unwrap();
    assert_eq!(note_session(d, " s ", "  a\nb   ").unwrap(), "a b");
    assert_eq!(read(&d.join("session-notes.json"))["s"], "a b");
    note_session(d, "s", "").unwrap();
    assert_eq!(read(&d.join("session-notes.json")), json!({}));
}

#[test]
fn layered_identity_matches_only_authoritative_fields() {
    let job = json!({"id":"id","started_at":AT,"spec_file":"spec","pid":4,"worker_started_at":AT,
        "worker_identity":{"pid":4,"born":"stamp","linux_start":"1"},"execution_started_at":AT,
        "target_pid":6,"target_identity":{"pid":6,"born":"stamp","linux_start":"2","parent":4},
        "hard_deadline_at":null,"tree_cleanup":{"confirmed":false,"descendants":[{"pid":7}],"reason":"pending"}});
    for (layer, paths) in [
        (0, vec!["/id", "/started_at", "/spec_file"]),
        (
            1,
            vec![
                "/pid",
                "/worker_started_at",
                "/worker_identity/pid",
                "/worker_identity/born",
                "/worker_identity/linux_start",
            ],
        ),
        (
            2,
            vec![
                "/target_pid",
                "/execution_started_at",
                "/hard_deadline_at",
                "/target_identity/pid",
                "/target_identity/born",
                "/target_identity/linux_start",
                "/target_identity/parent",
                "/tree_cleanup/confirmed",
                "/tree_cleanup/descendants/0/pid",
                "/tree_cleanup/reason",
            ],
        ),
    ] {
        for path in paths {
            let mut prior = job.clone();
            *prior.pointer_mut(path).unwrap() = json!("different");
            assert_eq!(same_execution(&job, &prior), layer > 0, "{path}");
            assert_eq!(same_worker(&job, &prior), layer > 1, "{path}");
            assert!(!same_target_execution(&job, &prior), "{path}");
        }
    }
    let mut prior = job.clone();
    prior["worker_identity"]["extension"] = true.into();
    assert!(same_target_execution(&job, &prior));
    prior.as_object_mut().unwrap().remove("hard_deadline_at");
    assert!(!same_target_execution(&job, &prior));
}

#[test]
fn malformed_state_and_unsafe_paths_fail_closed() {
    let f = Fixture::new();
    let d = &f.0;
    let file = d.join("state.json");
    for bytes in ["{", "[]", r#"{"jobs":[{}]}"#, r#"{"sessions":[]}"#] {
        fs::write(&file, bytes).unwrap();
        assert_eq!(
            register_job(d, None, running("j")).unwrap_err().category,
            ErrorCategory::CorruptState
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), bytes);
    }
    fs::write(&file, "{}").unwrap();
    assert!(register_job(d, None, running("../other")).is_err());
    let mut bad = ordinary("j");
    bad["result_file"] = json!(file);
    assert!(register_job(d, None, bad).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "{}");
}

#[test]
fn named_caches_and_index_are_independent() {
    let f = Fixture::new();
    let d = &f.0;
    let _held = braid_core::lock::acquire_lock(&d.join("state.lock"), Default::default()).unwrap();
    cache_models(d, "agy", &json!({"fetched_at":4,"models":["a"]}), 5, AT).unwrap();
    assert_eq!(
        cache_models(d, "agy", &json!({"fetched_at":3}), 6, AT),
        Err(STALE)
    );
    assert_eq!(
        cache_models(
            d,
            "agy",
            &json!({"fetched_at":6,"warning":"offline"}),
            6,
            AT
        ),
        Err(STALE)
    );
    pin_target(d, "agy", Some(&json!("fixture")), AT).unwrap();
    register_repo_trajectory(d, d, d, d, AT).unwrap();
    register_repo_trajectory(d, d, d, d, AT).unwrap();
    let file = fs::read_dir(d.join("repo-index"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(read(&file)["trajectories"].as_array().unwrap().len(), 1);
    assert_eq!(
        read(&d.join("models-cache.json"))["targets"]["agy"]["models"],
        json!(["a"])
    );
    assert_eq!(read(&d.join("targets.json"))["targets"]["agy"], "fixture");
    assert!(!d.join("state.json").exists());
}

#[cfg(windows)]
#[test]
fn actual_state_replace_failure_does_not_commit_or_delete() {
    let f = Fixture::new();
    let d = &f.0;
    let job = register_job(d, None, running("f")).unwrap();
    let path = d.join("state.json");
    let before = fs::read(&path).unwrap();
    let original = fs::metadata(&path).unwrap().permissions();
    let mut ro = original.clone();
    ro.set_readonly(true);
    fs::set_permissions(&path, ro).unwrap();
    let result = publish_result(d, &job, &report());
    fs::set_permissions(&path, original).unwrap();
    assert_eq!(result.unwrap_err().effect, EffectState::Unknown);
    assert_eq!(fs::read(&path).unwrap(), before);
    let done = publish_result(d, &job, &report()).unwrap();
    let mut ro = fs::metadata(&path).unwrap().permissions();
    ro.set_readonly(true);
    let original = fs::metadata(&path).unwrap().permissions();
    fs::set_permissions(&path, ro).unwrap();
    let result = mark_deleted_with_pending_artifacts(
        d,
        &[done],
        &[json!({"id":"f","name":"f.result.md","identity":"old"})],
    );
    fs::set_permissions(&path, original).unwrap();
    assert!(result.is_err());
    assert_eq!(f.state()["jobs"][0]["status"], "done");
    assert!(f.state().get("pending_artifacts").is_none());
    assert_eq!(
        fs::read_to_string(job["result_file"].as_str().unwrap()).unwrap(),
        "new body"
    );
}

// The only process adapter is test-only and pinned to the Cargo fixture root.
#[test]
#[ignore = "driven by scripts/migration/p4-02-store-parity.mjs"]
fn parity_worker() {
    let name = std::env::var("P4_STORE_FIXTURE").unwrap();
    assert!(
        name.starts_with("p4-02-") && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    );
    let d = &base().join(name);
    let action = std::env::var("P4_STORE_ACTION").unwrap();
    let file = d.join("state.json");
    let job = || read(&file)["jobs"][0].clone();
    match action.as_str() {
        "old-startup" => {
            let before = fs::read(&file).unwrap();
            let prior = read(&d.join("launch.json"));
            assert_eq!(record_worker(d, &prior, 42, AT, Value::Null), Err(STALE));
            assert_eq!(before, fs::read(&file).unwrap());
        }
        "record" => {
            let state = braid_core::reader::state::load_state(d).unwrap();
            assert_eq!(state["extra"], json!({"future":[null,false,0]}));
            let j = &state["jobs"][0];
            assert_eq!(j["extension"], "js");
            let worker = record_worker(d, j, 42, AT, json!({"pid":42,"born":"first"})).unwrap();
            record_target(
                d,
                &worker,
                &Target {
                    pid: 43,
                    identity: json!({"pid":43,"parent":42,"born":"target"}),
                    started_at: AT,
                    hard_deadline_at: None,
                    cleanup: None,
                },
            )
            .unwrap();
            register_job(d, None, ordinary("rust")).unwrap();
            note_session(d, "demo", "ready").unwrap();
        }
        "stale" => {
            let prior = read(&d.join("previous.json"));
            assert_eq!(record_worker(d, &prior, 42, AT, Value::Null), Err(STALE));
            assert_eq!(publish_result(d, &prior, &report()), Err(STALE));
        }
        "late" => {
            let prior = read(&d.join("previous.json"));
            assert_eq!(
                settle_delivery(d, &prior, "command", "same", Delivery::Delivered, AT),
                Err(STALE)
            );
            settle_delivery(d, &job(), "command", "same", Delivery::Delivered, AT).unwrap();
        }
        "body" | "metadata" | "state" => {
            let step = match action.as_str() {
                "body" => PublishStep::Body,
                "metadata" => PublishStep::Metadata,
                _ => PublishStep::State,
            };
            let err = publish_result_until(d, &job(), &report(), Some(step)).unwrap_err();
            assert_eq!(err.category, ErrorCategory::ExecutionFailed);
            assert_eq!(
                err.effect,
                if step == PublishStep::Body {
                    EffectState::NotApplied
                } else {
                    EffectState::Unknown
                }
            );
        }
        "publish" => {
            let done = publish_result(d, &job(), &report()).unwrap();
            assert!(
                claim_delivery(d, &done, "command", "same", "channel", None, AT)
                    .unwrap()
                    .claimed
            );
        }
        "reserve-a" | "reserve-b" => {
            let result = reserve_session_slot(d, "race", 2, 100).unwrap();
            fs::write(d.join(format!("{action}.json")), result.to_string()).unwrap();
        }
        "patch" | "expired" => {
            let rev = fs::read_to_string(d.join("expected-revision")).unwrap();
            let patch = read(&d.join("patch.json"));
            let result = patch_global_config(d, "global", &patch, Some(&rev));
            if action == "expired" {
                assert_eq!(result, Err(STALE));
            } else {
                fs::write(d.join("saved-revision"), result.unwrap()).unwrap();
            }
        }
        _ => panic!("unknown fixture operation"),
    }
}
