use super::*;
use braid_core::{
    lock,
    retention::{self, cleanup, sync_repair, worktree::ManagedRepo},
    store::{jobs, policy_store as policy_tx},
};
use std::{cell::RefCell, collections::HashMap, fs, io, path::PathBuf};

const STALE: CoreError = failure(ErrorCategory::StaleEvidence);
const FAILED: CoreError = failure(ErrorCategory::ExecutionFailed);

fn io_error(err: io::Error) -> CoreError {
    match err.kind() {
        io::ErrorKind::InvalidInput => INVALID,
        io::ErrorKind::InvalidData if err.to_string() == "stale_evidence" => STALE,
        io::ErrorKind::InvalidData => failure(ErrorCategory::CorruptState),
        _ => FAILED,
    }
}

fn absolute(v: &Value) -> ReadResult<&Path> {
    let path = Path::new(text(v)?);
    path.is_absolute().then_some(path).ok_or(INVALID)
}

fn number(v: &Value) -> ReadResult<u64> {
    v.as_u64()
        .filter(|&n| n <= braid_core::MAX_JS_SAFE_INTEGER)
        .ok_or(INVALID)
}

fn string(v: &Value) -> ReadResult<&str> {
    v.as_str().ok_or(INVALID)
}

fn array(v: &Value) -> ReadResult<&[Value]> {
    v.as_array().map(Vec::as_slice).ok_or(INVALID)
}

// Synchronous JS mutators cannot be serialized. Keep ownership on the acquiring
// Node thread, including across nested locks (e.g. state -> repo index).
thread_local! {
    static GUARDS: RefCell<HashMap<PathBuf, lock::LockGuard>> = RefCell::default();
}

fn acquire(p: &Value) -> ReadResult<Value> {
    let path = absolute(&p["path"])?;
    if GUARDS.with_borrow(|guards| guards.contains_key(path)) {
        return Err(STALE);
    }
    let guard = match lock::acquire_lock(path, Default::default()) {
        Err(e) if e.kind() == io::ErrorKind::TimedOut => return Ok(json!({"timeout":true})),
        result => result.map_err(io_error)?,
    };
    GUARDS.with_borrow_mut(|guards| guards.insert(path.to_owned(), guard));
    Ok(json!({"acquired":true}))
}

fn release(p: &Value) -> ReadResult<Value> {
    let path = absolute(&p["path"])?;
    let guard = GUARDS
        .with_borrow_mut(|guards| guards.remove(path))
        .ok_or(STALE)?;
    drop(guard);
    Ok(json!({}))
}

fn held(path: &Path) -> ReadResult<()> {
    GUARDS
        .with_borrow(|guards| guards.contains_key(path))
        .then_some(())
        .ok_or(STALE)
}

fn atomic(file: &Path, data: &str) -> ReadResult<Value> {
    lock::write_atomic(file, data.as_bytes()).map_err(io_error)?;
    Ok(json!({}))
}

fn state_read(p: &Value) -> ReadResult<Value> {
    let file = absolute(&p["dir"])?.join("state.json");
    // Keep raw legacy records and JS key order. Reader projections add defaults
    // that must never be written back by a callback transaction.
    let bytes = match fs::read(file) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Ok(json!({"missing":true,"state":{"jobs":[],"sessions":{}}}));
        }
        Err(e) => return Err(io_error(e)),
    };
    if flag(p, "raw")? {
        let raw = String::from_utf8(bytes).map_err(|_| failure(ErrorCategory::CorruptState))?;
        let result = json!({"raw":raw});
        return Ok(if result.to_string().len() > 4 * 1024 * 1024 {
            json!({"oversize":true})
        } else {
            result
        });
    }
    let state: Value =
        serde_json::from_slice(&bytes).map_err(|_| failure(ErrorCategory::CorruptState))?;
    Ok(json!({"state":object(&state)?}))
}

fn state_snapshot(dir: &Path, raw: &str) -> ReadResult<Value> {
    held(&lock::state_lock_path(dir))?;
    let state: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
    array(&state["jobs"])?;
    Ok(state)
}

fn find_job<'a>(state: &'a Value, id: &str) -> ReadResult<&'a Value> {
    let mut matches = array(&state["jobs"])?.iter().filter(|j| j["id"] == id);
    let job = matches.next().ok_or(STALE)?;
    matches.next().is_none().then_some(job).ok_or(STALE)
}

// A callback can settle a followup, change sessions and register a worker in
// one commit. Do not reacquire state.lock or split those changes into writes.
fn commit_job(p: &Value, op: &str) -> ReadResult<Value> {
    let dir = absolute(&p["dir"])?;
    let raw = string(&p["snapshot"])?;
    let next = state_snapshot(dir, raw)?;
    let id = text(&p["id"])?;
    let job = find_job(&next, id)?;
    let file = dir.join("state.json");
    let prior: Value = match fs::read(&file) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| failure(ErrorCategory::CorruptState))?
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => json!({"jobs":[]}),
        Err(e) => return Err(io_error(e)),
    };
    match op {
        "job_register" => {
            if prior["jobs"]
                .as_array()
                .is_some_and(|jobs| jobs.iter().any(|j| j["id"] == id))
            {
                return Err(STALE);
            }
        }
        "job_publish_identity" => {
            let before = find_job(&prior, id)?;
            if before["status"] != "running"
                || !jobs::same_execution(job, before)
                || (before["pid"].is_u64() && before["pid"] != job["pid"])
            {
                return Err(STALE);
            }
            for (field, pid) in [
                ("worker_identity", "pid"),
                ("target_identity", "target_pid"),
            ] {
                if !job[field].is_null() && job[field]["pid"] != job[pid] {
                    return Err(INVALID);
                }
            }
        }
        _ => {
            find_job(&prior, id)?;
        }
    }
    atomic(&file, raw)
}

fn register(p: &Value) -> ReadResult<Value> {
    if p.get("snapshot").is_some() {
        return commit_job(p, "job_register");
    }
    jobs::register_job(
        absolute(&p["dir"])?,
        p.get("root").map(absolute).transpose()?,
        object(&p["job"])?.clone(),
    )
}

fn identity(p: &Value) -> ReadResult<Value> {
    if p.get("snapshot").is_some() {
        return commit_job(p, "job_publish_identity");
    }
    let dir = absolute(&p["dir"])?;
    let expected = object(&p["expected"])?;
    let pid = number(&p["pid"])?;
    let started_at = text(&p["started_at"])?;
    let identity = p["identity"].clone();
    if flag(p, "target")? {
        jobs::record_target(
            dir,
            expected,
            &jobs::Target {
                pid,
                identity,
                started_at,
                hard_deadline_at: p["hard_deadline_at"].as_str(),
                cleanup: p.get("cleanup").cloned(),
            },
        )
    } else {
        jobs::record_worker(dir, expected, pid, started_at, identity)
    }
}

fn publish_result(p: &Value) -> ReadResult<Value> {
    let dir = absolute(&p["dir"])?;
    let expected = object(&p["expected"])?;
    let body = string(&p["body"])?;
    if let Some(meta) = p.get("metadata") {
        // The caller holds the guard through the final state publication, which
        // includes JS-only completion fields (usage, Git delta, flow checkpoint).
        held(&lock::state_lock_path(dir))?;
        let id = text(&expected["id"])?;
        let file = absolute(&expected["result_file"])?;
        if file.parent() != Some(&dir.join("jobs"))
            || file != dir.join("jobs").join(format!("{id}.result.md"))
            || !fs::symlink_metadata(dir.join("jobs"))
                .map_err(io_error)?
                .is_dir()
        {
            return Err(INVALID);
        }
        let state = state_read(&json!({"dir":dir}))?;
        let current = find_job(&state["state"], id)?;
        if current["status"] != "running"
            || !jobs::same_target_execution(current, expected)
            || current["result_file"] != expected["result_file"]
        {
            return Err(STALE);
        }
        let bytes = format!("{}\n", object(meta)?);
        atomic(file, body)?;
        return atomic(&file.with_added_extension("status.json"), &bytes).map_err(|mut error| {
            error.effect = EffectState::Unknown;
            error
        });
    }
    jobs::publish_result(
        dir,
        expected,
        &jobs::Report {
            body,
            status: text(&p["status"])?,
            finished_at: text(&p["finished_at"])?,
            reason: p["reason"].as_str(),
            warnings: flag(p, "warnings")?,
            verification: p.get("verification").cloned(),
            failure_certainty: p.get("failure_certainty").cloned(),
            native: p.get("native").cloned(),
        },
    )
}

fn config_patch(p: &Value) -> ReadResult<Value> {
    let home = absolute(&p["home"])?;
    if let Some(prepared) = p.get("prepared") {
        // config.mjs already checked the revision and backed up the original
        // under this lock. Preserve the validated sparse draft's key ordering.
        let file = home.join("config.json");
        held(&lock::named_lock_path(&file))?;
        let raw = string(prepared)?;
        let revision = policy_tx::routing_revision(raw.as_bytes())?;
        atomic(&file, raw)?;
        return Ok(json!({"revision":revision}));
    }
    let revision = policy_tx::patch_global_config(
        home,
        text(&p["scope"])?,
        object(&p["patch"])?,
        p.get("expectedRoutingRevision").map(text).transpose()?,
    )?;
    Ok(json!({"revision":revision}))
}

fn session_note(p: &Value) -> ReadResult<Value> {
    let dir = absolute(&p["dir"])?;
    if let Some(prepared) = p.get("prepared") {
        held(&dir.join("session-notes.lock"))?;
        let notes = object(prepared)?.as_object().ok_or(INVALID)?;
        if notes.iter().any(|(k, v)| {
            k.trim().is_empty()
                || k.contains('\0')
                || k.encode_utf16().count() > 256
                || v.as_str().is_none_or(|s| s.chars().count() > 80)
        }) {
            return Err(INVALID);
        }
        return atomic(&dir.join("session-notes.json"), &format!("{prepared}\n"));
    }
    let note = jobs::note_session(dir, text(&p["key"])?, string(&p["note"])?)?;
    Ok(json!({"note":note}))
}

fn cooldown(p: &Value) -> ReadResult<Value> {
    let now = number(&p["now"])?;
    let until = policy_tx::record_target_outcome(
        absolute(&p["home"])?,
        text(&p["target"])?,
        p["model"].as_str().unwrap_or_default(),
        text(&p["status"])?,
        p["reason"].as_str().unwrap_or_default(),
        &p["config"],
        now,
    )?;
    Ok(json!({"ok":true,"active":until>now,"cooled_until":until}))
}

fn reset(p: &Value) -> ReadResult<Value> {
    let sessions = flag(p, "sessions")?;
    let all = flag(p, "all")?;
    let removed = policy_tx::reset_routing_state(
        absolute(&p["home"])?,
        p["target"].as_str(),
        p["model"].as_str(),
        sessions,
        all,
        number(&p["now"])?,
    )?;
    Ok(json!({"ok":true,"all":all,"sessions_reset":sessions||all,"removed_cooldowns":removed}))
}

// Engine requires a plain function pointer. Scope JS bigint lstat evidence to
// one synchronous invocation; never synthesize Windows file IDs from times.
thread_local! {
    static FILE_IDS: RefCell<HashMap<PathBuf,String>> = RefCell::default();
}

fn file_ids(paths: &[PathBuf]) -> io::Result<Vec<String>> {
    FILE_IDS.with_borrow(|facts| {
        paths
            .iter()
            .map(|p| {
                facts
                    .get(p)
                    .cloned()
                    .ok_or_else(|| io::Error::other("missing_file_identity"))
            })
            .collect()
    })
}

fn retention_op(
    p: &Value,
    run: impl FnOnce(&retention::Engine<'_>) -> ReadResult<Value>,
) -> ReadResult<Value> {
    let engine = retention::Engine::new(absolute(&p["home"])?, file_ids);
    let mut facts = HashMap::new();
    if let Some(rows) = p.get("fileIds") {
        for row in array(rows)? {
            facts.insert(absolute(&row[0])?.to_owned(), text(&row[1])?.to_owned());
        }
    }
    FILE_IDS.set(facts);
    let result = run(&engine);
    FILE_IDS.set(HashMap::new());
    result
}

fn prune(p: &Value) -> ReadResult<Value> {
    let now_ms = number(&p["now"])? as i64;
    if let Some(jobs) = p.get("jobs") {
        let ids = cleanup::retention_ids(array(jobs)?, object(&p["config"])?, now_ms);
        return Ok(json!({"matched_ids":ids}));
    }
    retention_op(p, |engine| {
        let change = cleanup::Change::Prune {
            older_than_ms: number(&p["olderThanMs"])? as i64,
            now_ms,
        };
        let report = engine
            .apply(text(&p["name"])?, &change, flag(p, "dryRun")?)
            .map_err(io_error)?;
        Ok(
            json!({"matched_ids":report.matched_ids,"deleted_ids":report.deleted_ids,"protected_count":report.protected_count}),
        )
    })
}

fn delete(p: &Value) -> ReadResult<Value> {
    if let Some(ids) = p.get("ids") {
        let ids = array(ids)?
            .iter()
            .map(text)
            .collect::<ReadResult<Vec<_>>>()?;
        let batch = cleanup::Batch::new(&ids, cleanup::Action::Delete);
        return retention_op(p, |engine| {
            let report = engine
                .apply(
                    text(&p["name"])?,
                    &cleanup::Change::Batch(batch),
                    flag(p, "dryRun")?,
                )
                .map_err(io_error)?;
            if report
                .results
                .iter()
                .any(|r| r["status"] == "failed" || r["status"] == "pending")
            {
                return Err(STALE);
            }
            Ok(
                json!({"matched_ids":report.matched_ids,"deleted_ids":report.deleted_ids,"results":report.results}),
            )
        });
    }
    jobs::mark_deleted_with_pending_artifacts(
        absolute(&p["dir"])?,
        array(&p["expected"])?,
        array(&p["plan"])?,
    )?;
    Ok(json!({}))
}

fn trajectory(p: &Value, dry_run: bool) -> ReadResult<Value> {
    retention_op(p, |engine| {
        let report = engine.trajectory(
            text(&p["name"])?,
            absolute(&p["active"])?,
            flag(p, "includeExtras")?,
            dry_run,
        );
        Ok(json!(report))
    })
}

fn doctor(p: &Value) -> ReadResult<Value> {
    let dead = array(&p["deadPids"])?;
    retention_op(p, |engine| {
        let plan = engine
            .doctor(absolute(&p["active"])?, true, |pid| {
                dead.iter().any(|v| v.as_u64() == Some(u64::from(pid)))
            })
            .map_err(io_error)?;
        Ok(json!(plan))
    })
}

fn host_sync(p: &Value) -> ReadResult<Value> {
    if let Some(fact) = p.get("fact") {
        let deleted =
            sync_repair::deleted_session(text(&p["host"])?, text(&p["session"])?, object(fact)?);
        return Ok(json!({"deleted":deleted}));
    }
    if let Some(verdicts) = p.get("verdicts") {
        // Custom probe adapters expose only a boolean, not raw host records.
        let sessions: Vec<_> = array(verdicts)?
            .iter()
            .take(8)
            .filter(|v| v[1] == true)
            .filter_map(|v| v[0].as_str())
            .filter(|s| !s.is_empty() && *s != "__cli__")
            .collect();
        return Ok(json!({"sessions":sessions}));
    }
    retention_op(p, |engine| {
        let change = cleanup::Change::Sync(object(&p["facts"])?);
        let report = engine
            .apply(text(&p["name"])?, &change, flag(p, "dryRun")?)
            .map_err(io_error)?;
        Ok(json!({"matched_ids":report.matched_ids,"deleted_ids":report.deleted_ids}))
    })
}

fn repo(p: &Value) -> ReadResult<ManagedRepo> {
    ManagedRepo::open(absolute(&p["home"])?, absolute(&p["root"])?).map_err(io_error)
}

fn create_worktree(p: &Value) -> ReadResult<Value> {
    let repo = repo(p)?;
    let name = text(&p["name"])?;
    let plan = repo
        .plan_worktree_create(
            name,
            p["base"].as_str(),
            Path::new(""),
            flag(p, "mirrorEnv")?,
        )
        .map_err(io_error)?;
    let created = repo.create(&plan).map_err(|_| CoreError {
        effect: EffectState::Unknown,
        ..FAILED
    })?;
    Ok(
        json!({"name":name,"path":created.path(),"branch":format!("braid/{name}"),"repo_root":p["root"],"base_commit":p["base"],"mirrored_env":created.mirrored_env()}),
    )
}

// A damaged linked checkout can have an empty directory in place of its gitfile.
// Restore only a matching Braid registration, then re-run every cleanup guard.
fn restore_gitfile(root: &Path, path: &Path) -> io::Result<()> {
    use std::io::Write;
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or(io::ErrorKind::InvalidInput)?;
    let admin = root.join(".git/worktrees").join(name);
    let link = path.join(".git");
    if !fs::symlink_metadata(&link)?.is_dir()
        || !fs::symlink_metadata(&admin)?.is_dir()
        || Path::new(fs::read_to_string(admin.join("gitdir"))?.trim()) != link
        || fs::read_to_string(admin.join("HEAD"))?.trim() != format!("ref: refs/heads/braid/{name}")
        || !fs::read_dir(&admin)?.any(|e| {
            e.is_ok_and(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("braid-created-")
            })
        })
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    fs::remove_dir(&link)?; // Never remove a nonempty .git directory.
    match fs::File::create_new(&link) {
        Ok(mut file) => writeln!(file, "gitdir: {}", admin.display()),
        Err(err) => {
            let _ = fs::create_dir(&link);
            Err(err)
        }
    }
}

fn worktree_cleanup(p: &Value) -> ReadResult<Value> {
    let repo = repo(p)?;
    let path = absolute(&p["path"])?;
    let force = flag(p, "force")?;
    let apply = flag(p, "apply")?;
    let uncertain = |_| CoreError {
        effect: EffectState::Unknown,
        ..FAILED
    };
    let plan = match repo.plan_worktree_cleanup(path, force) {
        Err(err) if apply && force && err.to_string() == "git_failed" => {
            restore_gitfile(absolute(&p["root"])?, path).map_err(uncertain)?;
            repo.plan_worktree_cleanup(path, force).map_err(uncertain)?
        }
        result => result.map_err(io_error)?,
    };
    if !apply {
        return Ok(json!(plan));
    }
    let result = repo.cleanup(&plan).map_err(uncertain)?;
    Ok(json!(result))
}

const OPS: &[(&str, Query)] = &[
    ("lock_acquire", acquire),
    ("lock_release", release),
    ("atomic_write", |p| {
        atomic(absolute(&p["file"])?, string(&p["data"])?)
    }),
    ("state_read", state_read),
    ("job_register", register),
    ("job_publish_identity", identity),
    ("job_publish_result", publish_result),
    ("job_patch", |p| commit_job(p, "job_patch")),
    ("job_archive", |p| {
        let updated = jobs::archive_jobs(
            absolute(&p["dir"])?,
            array(&p["expected"])?,
            if p["stamp"].is_null() {
                None
            } else {
                Some(text(&p["stamp"])?)
            },
        )?;
        Ok(json!({"updated":updated}))
    }),
    ("job_delete", delete),
    ("session_note_set", session_note),
    ("config_patch", config_patch),
    ("routing_reserve", |p| {
        policy_tx::reserve_session_slot(
            absolute(&p["home"])?,
            string(&p["session"])?,
            number(&p["limit"])?,
            number(&p["now"])?,
        )
    }),
    ("routing_release", |p| {
        let count = policy_tx::release_reservation(
            absolute(&p["home"])?,
            string(&p["session"])?,
            number(&p["now"])?,
        )?;
        Ok(json!({"ok":true,"count":count}))
    }),
    ("routing_reset", reset),
    ("routing_cooldown", cooldown),
    ("worktree_create", create_worktree),
    ("worktree_preflight", |p| {
        repo(p)?
            .preflight(absolute(&p["path"])?, p["target"].as_str())
            .map_err(io_error)
    }),
    ("worktree_plan_cleanup", worktree_cleanup),
    ("retention_prune", prune),
    ("trajectory_delete_plan", |p| trajectory(p, true)),
    ("trajectory_delete", |p| trajectory(p, false)),
    ("artifact_cleanup", |p| {
        retention_op(p, |engine| {
            let report = engine
                .retry_artifacts(text(&p["name"])?, flag(p, "dryRun")?)
                .map_err(io_error)?;
            Ok(json!(report))
        })
    }),
    ("host_sync_reconcile", host_sync),
    ("doctor_fix_plan", doctor),
];

#[napi_derive::napi]
pub fn get_state_handshake_json() -> String {
    json!({"version":CORE_CONTRACT_VERSION,"operations":OPS.iter().map(|(op,_)|op).collect::<Vec<_>>()}).to_string()
}

#[napi_derive::napi]
pub fn invoke_state_op_json(request_json: String) -> String {
    query_response(parse_request(&request_json, "state").and_then(|request| {
        let (_, op) = OPS
            .iter()
            .find(|(name, _)| request["operation"] == *name)
            .ok_or(UNAVAILABLE)?;
        op(&request["payload"]).map(|value| value.to_string())
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn invoke(operation: &str, payload: Value) -> Value {
        let request = json!({"version":CORE_CONTRACT_VERSION,"kind":"state","operation":operation,"payload":payload});
        serde_json::from_str(&invoke_state_op_json(request.to_string())).unwrap()
    }

    #[test]
    fn state_channel_is_versioned_and_separate() {
        let handshake: Value = serde_json::from_str(&get_state_handshake_json()).unwrap();
        assert_eq!(handshake["version"], CORE_CONTRACT_VERSION);
        for name in [
            "state_read",
            "job_publish_result",
            "config_patch",
            "retention_prune",
        ] {
            assert!(
                handshake["operations"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(name))
            );
            assert!(!get_handshake_json().contains(name));
        }
        assert_eq!(
            invoke("unknown", json!({}))["error"]["category"],
            "capability_unavailable"
        );
        assert_eq!(
            invoke("atomic_write", json!({}))["error"]["category"],
            "invalid_input"
        );
    }

    #[test]
    fn state_transactions_preserve_execution_and_quota() {
        let base = std::env::var_os("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp"));
        fs::create_dir_all(&base).unwrap();
        let dir = base.join(format!(
            "braid-state-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        assert_eq!(
            invoke("state_read", json!({"dir":dir}))["result"]["state"],
            json!({"jobs":[],"sessions":{}})
        );
        assert!(!dir.exists());
        fs::create_dir_all(dir.join("jobs")).unwrap();
        let stamp = "2026-12-30T00:00:00.000Z";
        let job = json!({"id":"one","target":"agy","status":"running","started_at":stamp});
        let registered = invoke("job_register", json!({"dir":dir,"job":job}));
        let worker = invoke(
            "job_publish_identity",
            json!({"dir":dir,"expected":registered["result"],"pid":42,"started_at":stamp}),
        );
        let publication = json!({"dir":dir,"expected":worker["result"],"body":"ready","status":"done","finished_at":stamp});
        assert_eq!(
            invoke("job_publish_result", publication.clone())["result"]["completed_seq"],
            1
        );
        assert_eq!(
            invoke("job_publish_result", publication)["error"]["category"],
            "stale_evidence"
        );
        assert_eq!(
            fs::read_to_string(dir.join("jobs/one.result.md")).unwrap(),
            "ready"
        );
        let slot = json!({"home":dir,"session":"one","limit":1,"now":1000});
        assert_eq!(
            invoke("routing_reserve", slot.clone())["result"]["ok"],
            true
        );
        assert_eq!(
            invoke("routing_reserve", slot.clone())["result"]["ok"],
            false
        );
        assert_eq!(invoke("routing_release", slot)["result"]["count"], 0);
        fs::remove_dir_all(dir).unwrap();
    }
}
