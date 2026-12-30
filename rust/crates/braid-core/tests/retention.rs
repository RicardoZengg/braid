use braid_core::retention::{
    Engine,
    cleanup::{Action, Batch, Change, retention_ids},
};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

struct Sandbox(PathBuf);
impl Sandbox {
    fn new() -> Self {
        static N: AtomicU64 = AtomicU64::new(0);
        let base = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let home = base.join(format!(
            "retention-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&base).unwrap();
        fs::create_dir(&home).unwrap();
        let s = Self(home);
        fs::create_dir_all(s.dir().join("jobs")).unwrap();
        s
    }
    fn dir(&self) -> PathBuf {
        self.0.join("trajectories/t")
    }
    fn seed(&self, v: Value) {
        fs::write(self.dir().join("state.json"), v.to_string()).unwrap();
    }
    fn state(&self) -> Value {
        serde_json::from_slice(&fs::read(self.dir().join("state.json")).unwrap()).unwrap()
    }
    fn engine(&self) -> Engine<'_> {
        Engine::new(&self.0, identities)
    }
}
impl Drop for Sandbox {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

// A test-only adapter for the six bigint lstat facts; never given write access or job data.
fn identities(files: &[PathBuf]) -> io::Result<Vec<String>> {
    use std::{
        io::Write,
        process::{Command, Stdio},
    };
    let mut child = Command::new("node")
        .args([
            "-e",
            r#"
        const fs = require('node:fs');
        const ids = JSON.parse(fs.readFileSync(0, 'utf8')).map(file => {
            const s = fs.lstatSync(file, { bigint: true });
            return [s.dev,s.ino,s.birthtimeNs,s.mtimeNs,s.ctimeNs,s.size].join(':');
        });
        process.stdout.write(JSON.stringify(ids));"#,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    child
        .stdin
        .take()
        .unwrap()
        .write_all(&serde_json::to_vec(files)?)?;
    Ok(serde_json::from_slice(&child.wait_with_output()?.stdout)?)
}

#[test]
fn commit_failure_preserves_original_and_interrupted_commit_is_recoverable() {
    let s = Sandbox::new();
    let dir = s.dir().join("jobs");
    let (result, log, shared) = (dir.join("result"), dir.join("log"), dir.join("shared"));
    for p in [&result, &log, &shared] {
        fs::write(p, "original").unwrap();
    }
    let before = json!({"jobs":[{"id":"a","status":"done","result_file":result,"log_file":log,"events_file":shared}, {"id":"b","status":"done","events_file":shared}],"sessions":{"a":1,"b":2},"pending_followups":[{"job_id":"a"}],"steer_receipts":[{"job_id":"a"}],"unknown":42});
    s.seed(before.clone());
    let change = Change::Batch(Batch::new(&["a", "missing"], Action::Delete));
    let mut e = s.engine();
    e.publish = |_: &Path, _| Err(io::Error::other("ENOSPC"));
    let failed = e.apply("t", &change, false).unwrap();
    assert_eq!(failed.results[1]["status"], "failed");
    assert_eq!(s.state(), before);
    assert_eq!(fs::read_to_string(&result).unwrap(), "original");
    let report = s.engine().commit("t", &change, false).unwrap();
    assert_eq!(report.results[0]["reason"], "not_found");
    assert_eq!(report.results[1]["status"], "success");
    let state = s.state();
    assert_eq!(state["pending_artifacts"].as_array().unwrap().len(), 3);
    assert_eq!(state["sessions"], json!({"b":2}));
    assert_eq!(state["pending_followups"], json!([]));
    assert_eq!(state["steer_receipts"], json!([]));
    assert_eq!(state["unknown"], 42);
    assert!(result.exists());
    fs::write(&result, "replacement").unwrap();
    assert_eq!(
        s.engine().retry_artifacts("t", true).unwrap().matched,
        std::slice::from_ref(&log)
    );
    assert!(log.exists());
    assert_eq!(
        s.engine().retry_artifacts("t", false).unwrap().removed,
        [log]
    );
    assert_eq!(fs::read_to_string(result).unwrap(), "replacement");
    assert!(shared.exists());
    assert!(s.state().get("pending_artifacts").is_none());
}
use serde_json::{Value, json};

#[test]
fn sync_requires_readable_config_clear_ownership_and_positive_evidence() {
    let s = Sandbox::new();
    let workspace = s.0.join("workspace");
    fs::create_dir(&workspace).unwrap();
    let dir = braid_core::reader::workspace::workspace_trajectory_dir(&s.0, &workspace).unwrap();
    fs::create_dir(&dir).unwrap();
    let name = dir.file_name().unwrap().to_str().unwrap();
    let mut j = job("archived");
    j["root_caller"] = json!({"host":"agy","session_id":"session-a"});
    j["archived_at"] = json!("2024-01-01");
    let mut other = job("unknown");
    other["continued_from"] = json!("archived");
    let mut state = json!({"workspace_root":workspace,"jobs":[j,other]});
    let save = |v: &Value| fs::write(dir.join("state.json"), v.to_string()).unwrap();
    save(&state);
    let facts =
        json!({"host":"agy","live":[],"sessions":{"session-a":{"status":404,"body":"not_found"}}});
    let run = || {
        s.engine()
            .apply(name, &Change::Sync(&facts), false)
            .unwrap()
            .deleted_ids
    };
    let config = dir.join("config.json");
    for raw in ["{", "[]", r#"{"pruneDeletedHostSessions":false}"#] {
        fs::write(&config, raw).unwrap();
        assert!(run().is_empty());
    }
    fs::write(&config, "{}").unwrap();
    state["jobs"][1]["root_caller"] = state["jobs"][0]["root_caller"].clone();
    state["jobs"][1]["status"] = json!("running");
    save(&state);
    assert!(run().is_empty());
    state["jobs"][1]
        .as_object_mut()
        .unwrap()
        .remove("root_caller");
    save(&state);
    assert_eq!(run(), ["archived"]);
}

#[test]
fn host_facts_reject_unknowns_and_require_positive_deletion() {
    use braid_core::retention::sync_repair::deleted_session;
    let missing = json!({"status":404,"body":"not_found"});
    for key in ["__cli__", "", "../folder", "a..b", "foo/bar", " "] {
        assert!(!deleted_session("agy", key, &missing));
    }
    let dsh = json!({"live":false,"stat":"error","message":"Not Found","stored_count":1});
    let db = json!({"has_id":true,"has_rows":true,"contains":false,"readable":true});
    let codex = json!({"databases":[db],"rollout_exists":false,"rollout_error":false});
    for (host, mut fact) in [("agy", missing), ("dsh", dsh), ("codex", codex)] {
        assert!(!deleted_session(host, "ok", &Value::Null));
        assert!(deleted_session(host, "ok", &fact));
        fact["error"] = json!(true);
        assert!(!deleted_session(host, "ok", &fact));
    }
}

#[test]
fn only_current_execution_status_can_pin_an_old_flow() {
    let s = Sandbox::new();
    let result = s.dir().join("jobs/flow.result");
    let mut j = job("flow");
    j["workflow"] = json!({"execution_seq":2,"phase":"done"});
    j["result_file"] = json!(result);
    for seq in [1, 2] {
        let status = json!({"execution_seq":seq,"finished_at":"2024-12-31T00:00:00.000Z"});
        fs::write(
            result.with_added_extension("status.json"),
            status.to_string(),
        )
        .unwrap();
        let ids = retention_ids(std::slice::from_ref(&j), &json!({}), NOW);
        assert_eq!(ids.is_empty(), seq == 2);
    }
}

#[cfg(windows)]
#[test]
fn exclusive_handle_blocks_only_the_busy_artifact() {
    use std::os::windows::fs::OpenOptionsExt;
    let s = Sandbox::new();
    let e = s.engine();
    let result = s.dir().join("jobs/result");
    let log = s.dir().join("jobs/log");
    for file in [&result, &log] {
        fs::write(file, "test").unwrap();
    }
    s.seed(json!({"jobs":[{"id":"a","status":"done","log_file":log,"result_file":result}]}));
    e.commit(
        "t",
        &Change::Batch(Batch::new(&["a"], Action::Delete)),
        false,
    )
    .unwrap();
    let held = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&result)
        .unwrap();
    let report = e.retry_artifacts("t", false).unwrap();
    assert_eq!(report.removed, [log]);
    assert_eq!(report.failed[0]["name"], "result");
    assert_eq!(s.state()["pending_artifacts"], json!(report.failed));
    drop(held);
    assert_eq!(e.retry_artifacts("t", false).unwrap().removed, [result]);
}

#[test]
fn doctor_rechecks_empty_trajectory_index_and_artifacts() {
    let s = Sandbox::new();
    let e = s.engine();
    let file = s.dir().join("jobs/result");
    fs::write(&file, "old").unwrap();
    s.seed(json!({"jobs":[{"id":"a","status":"done","result_file":file},job("b")]}));
    e.commit(
        "t",
        &Change::Batch(Batch::new(&["a"], Action::Delete)),
        false,
    )
    .unwrap();
    let empty = s.0.join("trajectories/empty");
    fs::create_dir(&empty).unwrap();
    fs::write(empty.join("state.json"), r#"{"jobs":[]}"#).unwrap();
    let index = s.0.join("repo-index");
    fs::create_dir(&index).unwrap();
    let back = s.0.join("trajectories/restored");
    let data =
        json!({"trajectories":[{"trajectory_dir":back},{"trajectory_dir":s.dir()}],"custom":7});
    fs::write(index.join("one.json"), data.to_string()).unwrap();
    let preview = e.doctor(&s.0, true, |_| false).unwrap();
    assert_eq!((preview.total_fixable, preview.total_applied), (3, 0));
    assert!(file.exists() && empty.exists());
    fs::create_dir(&back).unwrap();
    fs::write(empty.join("new"), "keep").unwrap();
    let applied = e.doctor(&s.0, false, |_| false).unwrap();
    assert_eq!(applied.total_applied, 1);
    assert!(!file.exists() && empty.exists());
    assert_eq!(
        fs::read_to_string(index.join("one.json")).unwrap(),
        data.to_string()
    );
    assert_eq!(e.doctor(&s.0, false, |_| false).unwrap().total_applied, 0);
}

#[test]
fn real_git_worktree_guards_and_scoped_rollback() {
    use braid_core::reader::workspace::workspace_trajectory_dir;
    use braid_core::retention::worktree::{ManagedRepo, cleanup_worktree_result};
    let s = Sandbox::new();
    let repo = s.0.join("repo");
    assert!(
        std::process::Command::new("git")
            .args([
                "clone",
                "-q",
                "--shared",
                "--single-branch",
                "--no-checkout"
            ])
            .arg(
                Path::new(env!("CARGO_MANIFEST_DIR"))
                    .ancestors()
                    .nth(3)
                    .unwrap()
            )
            .arg(&repo)
            .status()
            .unwrap()
            .success()
    );
    fs::write(repo.join(".env.test"), "fixture").unwrap();
    fs::write(repo.join(".env.other"), "not allowed").unwrap();
    fs::write(repo.join(".env.local"), vec![0u8; 256 * 1024 + 1]).unwrap();
    let r = ManagedRepo::open(&s.0, &repo).unwrap();
    let create = |name, base, cwd| r.plan_worktree_create(name, base, Path::new(cwd), true);
    for bad in ["../escape", "--flag", "a.lock", "a..b", "x/y", "."] {
        assert!(create(bad, None, "").is_err());
    }
    assert!(create("ok", Some("--help"), "").is_err());
    assert!(create("ok", Some("unknown-ref"), "").is_err());
    assert!(create("ok", None, "../").is_err());
    let plan = create("topic", None, "rust").unwrap();
    let created = r.create(&plan).unwrap();
    let path = created.path();
    assert_eq!(created.cwd(), path.join("rust"));
    assert!(path.join(".env.test").exists() && !path.join(".env.other").exists());
    assert_eq!(created.mirrored_env(), [".env.test"]);
    let preview = r.plan_worktree_cleanup(path, true).unwrap();
    assert!(r.create(&plan).is_err());
    assert!(r.plan_worktree_cleanup(&repo, true).is_err());
    assert_eq!(r.preflight(path, Some("HEAD")).unwrap()["status"], "clean");
    let dir = workspace_trajectory_dir(&s.0, &repo).unwrap();
    fs::create_dir_all(&dir).unwrap();
    let state = dir.join("state.json");
    fs::write(
        &state,
        json!({"jobs":[{"id":"active","status":"running","worktree_path":path}]}).to_string(),
    )
    .unwrap();
    assert!(r.plan_worktree_cleanup(path, true).is_err());
    assert!(r.cleanup(&preview).is_err());
    assert!(path.exists());
    fs::write(&state,json!({"jobs":[{"id":"completed","status":"done","worktree_name":"topic","verification":{"ok":true}}]}).to_string()).unwrap();
    assert_eq!(
        r.preflight(path, Some("HEAD")).unwrap()["recorded_verification"],
        true
    );
    assert!(r.rollback_unstarted(&created, false).is_err());
    assert!(path.exists());
    assert!(r.rollback_unstarted(&created, true).unwrap().ok);
    assert!(!path.exists());
    let result = cleanup_worktree_result(true, false);
    assert!(result.partial && !result.ok && !result.branch_deleted);
    let plan = r
        .plan_worktree_create("blocked", None, Path::new("missing-package"), false)
        .unwrap();
    let created = r.create(&plan).unwrap();
    assert_eq!(created.cwd(), created.path());
    assert!(!created.path().join(".env.test").exists());
    let note = created.path().join("untracked");
    fs::write(&note, "keep").unwrap();
    assert!(r.rollback_unstarted(&created, true).is_err());
    assert!(r.plan_worktree_cleanup(created.path(), false).is_err());
    let cleanup = r.plan_worktree_cleanup(created.path(), true).unwrap();
    let branch = repo.join(".git/refs/heads/braid/blocked");
    fs::write(branch.with_added_extension("lock"), "").unwrap();
    let result = r.cleanup(&cleanup).unwrap();
    assert!(result.partial && !result.ok && !created.path().exists() && branch.exists());
    assert!(create("blocked", None, "").is_err());
}

#[test]
fn trajectory_refuses_untrusted_state_active_or_unconfirmed_data() {
    let s = Sandbox::new();
    let e = s.engine();
    let check = |confirmed| e.trajectory("t", &s.0, confirmed, true).reason_code;
    assert_eq!(
        e.trajectory("../t", &s.0, true, false).reason_code,
        Some("invalid_id")
    );
    assert_eq!(check(true), Some("no_state"));
    fs::write(s.dir().join("state.json"), "{").unwrap();
    assert_eq!(check(true), Some("corrupt_state"));
    s.seed(json!({"jobs":{},"unknown":5}));
    assert_eq!(check(false), Some("corrupt_state"));
    s.seed(json!({"jobs":[],"workspace_root":s.0}));
    assert_eq!(check(true), Some("active_workspace"));
    for (j, reason) in [
        (job("a"), "not_empty"),
        (json!({"id":"a","status":"running"}), "has_running_jobs"),
        (
            json!({"id":"a","status":"attention","workflow":{"phase":"waiting_approval"}}),
            "active_workflow",
        ),
    ] {
        s.seed(json!({"jobs":[j]}));
        assert_eq!(check(true), Some(reason));
    }
    s.seed(json!({"jobs":[]}));
    assert!(e.trajectory("t", &s.0, false, true).can_delete);
    let spec = s.dir().join("jobs/orphan.spec.json");
    fs::write(&spec, "").unwrap();
    assert_eq!(
        e.trajectory("t", &s.0, true, false).reason_code,
        Some("launching_job")
    );
    fs::remove_file(spec).unwrap();
    fs::write(s.dir().join("note"), "a").unwrap();
    assert_eq!(check(false), Some("has_extra_files"));
    fs::write(s.dir().join("config.json"), "{}").unwrap();
    assert_eq!(check(false), Some("has_config"));
    assert_eq!(check(true), None);
    assert!(e.trajectory("t", &s.0, true, false).deleted);
    assert!(!s.dir().exists());
}

const NOW: i64 = 1_735_689_600_000; // 2025-01-01
fn job(id: &str) -> Value {
    json!({"id":id,"target":"agy","status":"done","started_at":"2024-01-01T00:00:00Z"})
}

#[test]
fn age_pins_components_but_count_evicts_individual_unprotected_turns() {
    let mut jobs: Vec<_> = (0..12).map(|i| job(&i.to_string())).collect();
    jobs[1]["continued_from"] = json!("0");
    jobs[2]["handed_off_from"] = json!("1");
    jobs[2]["archived_at"] = json!("2024-01-01");
    jobs[3]["workflow"] = json!({"phase":"waiting_approval"});
    jobs[4]["parent_job_id"] = json!("3");
    jobs[5]["workflow_task"] = json!({"flow_id":"3"});
    jobs[6]["conversation_id"] = json!("conv");
    jobs[7]["conversation_id"] = json!("conv");
    jobs[7]["finished_at"] = json!("2024-12-27T00:00:00.000Z");
    jobs[8]["started_at"] = Value::Null;
    jobs[9]["completed_seq"] = json!(2);
    jobs[10]["completed_seq"] = json!(1);
    jobs[11]["status"] = json!("running");
    assert_eq!(retention_ids(&jobs, &json!({}), NOW), ["9", "10"]);
    for off in [Value::Null, json!(0)] {
        let config = json!({"maxRetainedDays":off,"maxRetainedJobs":2});
        assert_eq!(retention_ids(&jobs, &config, NOW), ["6", "8", "10"]);
    }
}

#[test]
fn batch_expands_only_requested_relationships_and_rechecks_activity() {
    let s = Sandbox::new();
    let e = s.engine();
    let mut jobs: Vec<_> = ["a", "b", "c", "d", "e", "f"]
        .into_iter()
        .map(job)
        .collect();
    jobs[0]["target"] = json!("flow");
    jobs[1]["continued_from"] = json!("a");
    jobs[2]["parent_job_id"] = json!("a");
    jobs[3]["parent_job_id"] = json!("c");
    jobs[4]["status"] = json!("running");
    jobs[5]["workflow_task"] = json!({"flow_id":"a"});
    s.seed(json!({"jobs":jobs}));
    let archive = Change::Batch(Batch::new(
        &[" a ", "a"],
        Action::Archive("2025-01-01T00:00:00Z"),
    ));
    assert_eq!(e.apply("t", &archive, false).unwrap().updated, ["a", "b"]);
    assert!(
        e.apply("t", &archive, false)
            .unwrap()
            .results
            .iter()
            .all(|r| r["reason"] == "already_at_target")
    );
    let unarchive = Change::Batch(Batch::new(&["a"], Action::Unarchive));
    assert_eq!(e.apply("t", &unarchive, false).unwrap().updated, ["a", "b"]);
    let mut batch = Batch::new(&["a", "e"], Action::Delete);
    batch.include_flow_children = true;
    let report = e.apply("t", &Change::Batch(batch), false).unwrap();
    assert_eq!(report.deleted_ids, ["a", "c", "d", "f"]);
    assert_eq!(report.results.last().unwrap()["reason"], "skipped_running");
    assert_eq!(s.state()["jobs"], json!([jobs[1], jobs[4]]));
}

#[test]
fn fresh_state_rejects_a_new_execution_while_collecting_facts() {
    let s = Sandbox::new();
    let file = s.dir().join("jobs/flow.result");
    fs::write(&file, "report").unwrap();
    s.seed(json!({"jobs":[{"id":"a","status":"done","result_file":file}]}));
    let e = Engine::new(&s.0, |files| {
        let dir = files[0].parent().unwrap().parent().unwrap();
        assert!(!dir.join("state.lock").exists());
        braid_core::lock::update_trajectory_state(dir, Default::default(), |v| {
            v["jobs"][0]["workflow"] = json!({"execution_seq":2});
            Ok(Some(()))
        })?;
        identities(files)
    });
    let report = e
        .apply(
            "t",
            &Change::Batch(Batch::new(&["a"], Action::Delete)),
            false,
        )
        .unwrap();
    assert_eq!(report.results[0]["status"], "pending");
    assert!(report.deleted_ids.is_empty() && file.exists());
    assert_eq!(s.state()["jobs"][0]["workflow"]["execution_seq"], 2);
}

#[test]
fn dry_prune_and_forged_pending_paths_have_no_side_effects() {
    let s = Sandbox::new();
    let e = s.engine();
    let file = s.0.join("outside");
    fs::write(&file, "keep").unwrap();
    let mut j = job("old");
    j["spec_file"] = json!(file);
    let before = json!({"jobs":[j],"pending_artifacts":[{"id":"gone","name":"../../outside","identity":identities(std::slice::from_ref(&file)).unwrap()[0]}]});
    s.seed(before.clone());
    let change = Change::Prune {
        now_ms: NOW,
        older_than_ms: 1000,
    };
    let preview = e.apply("t", &change, true).unwrap();
    assert_eq!(preview.matched_ids, ["old"]);
    assert!(preview.planned_artifacts.is_empty());
    assert_eq!(s.state(), before);
    let mut next = before;
    next["jobs"][0]["archived_at"] = json!("now");
    s.seed(next);
    assert!(e.apply("t", &change, false).unwrap().deleted_ids.is_empty());
    assert!(e.retry_artifacts("t", false).unwrap().removed.is_empty());
    assert!(file.exists());
}

#[test]
fn failed_settlement_is_not_a_failed_delete_and_next_doctor_converges() {
    let s = Sandbox::new();
    let file = s.dir().join("jobs/test.log");
    fs::write(&file, "log").unwrap();
    s.seed(json!({"jobs":[{"id":"a","status":"done","log_file":file},job("b")]}));
    let mut e = s.engine();
    e.publish = |file, data| {
        let next: Value = serde_json::from_slice(data)?;
        if next.get("pending_artifacts").is_none() {
            return Err(io::Error::other("bookkeeping"));
        }
        braid_core::lock::write_atomic(file, data)
    };
    let r = e
        .apply(
            "t",
            &Change::Batch(Batch::new(&["a"], Action::Delete)),
            false,
        )
        .unwrap();
    assert_eq!(r.deleted_ids, ["a"]);
    assert!(r.cleanup_pending && r.artifacts.bookkeeping_failed && !file.exists());
    assert!(s.state()["pending_artifacts"].is_array());
    s.engine().doctor(&s.0, false, |_| false).unwrap();
    assert!(s.state().get("pending_artifacts").is_none());
}

#[test]
fn doctor_reaps_only_verified_locks_and_preserves_live_index_fields() {
    let s = Sandbox::new();
    s.seed(json!({"jobs":[job("saved")]}));
    let lock = s.dir().join("state.lock");
    fs::create_dir(&lock).unwrap();
    let owner = lock.join("owner-2147483646-abc");
    fs::write(&owner, "").unwrap();
    let indexes = s.0.join("repo-index");
    fs::create_dir(&indexes).unwrap();
    let file = indexes.join("repo.json");
    let live = json!({"trajectory_dir":s.dir(),"other":42});
    fs::write(
        &file,
        json!({"trajectories":[live,{"trajectory_dir":s.0.join("trajectories/missing")}],"x":true})
            .to_string(),
    )
    .unwrap();
    let e = s.engine();
    let r = e.doctor(&s.0, true, |_| true).unwrap();
    assert!(owner.exists());
    assert_eq!(r.stale_locks.len(), 1);
    assert_eq!(e.doctor(&s.0, false, |_| false).unwrap().total_applied, 1);
    assert!(owner.exists());
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(file).unwrap()).unwrap(),
        json!({"trajectories":[live],"x":true})
    );
    assert_eq!(e.doctor(&s.0, false, |_| true).unwrap().total_applied, 1);
    assert!(!lock.exists());
}

#[test]
#[ignore = "driven by scripts/migration/p4-03-retention-parity.mjs"]
fn parity_worker() {
    use braid_core::retention::{sync_repair::deleted_session, worktree::ManagedRepo};
    let base = option_env!("CARGO_TARGET_TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let key = std::env::var("P4_RETENTION").unwrap();
    assert!(
        key.starts_with("p4-03-") && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    );
    let home = base.join(key);
    let req: Value = serde_json::from_slice(&fs::read(home.join("case.json")).unwrap()).unwrap();
    let mut e = Engine::new(&home, identities);
    let name = req["id"].as_str().unwrap();
    let workspace = home.join("repo");
    let dry = req["dry_run"] == true;
    let output = match req["op"].as_str().unwrap() {
        "retention" => json!(retention_ids(
            req["jobs"].as_array().unwrap(),
            &req["config"],
            req["now"].as_i64().unwrap()
        )),
        "batch" => {
            let ids: Vec<_> = req["ids"]
                .as_array()
                .unwrap()
                .iter()
                .map(|id| id.as_str().unwrap())
                .collect();
            let action = if req["archive"] == true {
                Action::Archive("2025-01-01T00:00:00Z")
            } else {
                Action::Delete
            };
            let mut batch = Batch::new(&ids, action);
            batch.include_thread = req["thread"] == true;
            if req["fail"] == true {
                e.publish = |_, _| Err(io::Error::other("ENOSPC"));
            }
            json!(e.commit(name, &Change::Batch(batch), dry).unwrap())
        }
        "retry" => json!(e.retry_artifacts(name, dry).unwrap()),
        "doctor" => json!(e.doctor(&workspace, dry, |_| false).unwrap()),
        "trajectory" => json!(e.trajectory(name, &workspace, req["confirmed"] == true, dry)),
        "prune" => json!(
            e.apply(
                name,
                &Change::Prune {
                    older_than_ms: 86_400_000,
                    now_ms: req["now"].as_i64().unwrap()
                },
                dry
            )
            .unwrap()
        ),
        "probe" => json!(
            req["cases"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| deleted_session(c["host"].as_str().unwrap(), "session-a", &c["fact"]))
                .collect::<Vec<_>>()
        ),
        "sync" => json!(e.apply(name, &Change::Sync(&req["facts"]), dry).unwrap()),
        "worktree" => {
            let repo = ManagedRepo::open(&home, &workspace).unwrap();
            let path = Path::new(req["path"].as_str().unwrap());
            json!(
                repo.plan_worktree_cleanup(path, true)
                    .err()
                    .map(|e| e.to_string())
            )
        }
        _ => panic!("unknown operation"),
    };
    println!("p4={output}");
}
