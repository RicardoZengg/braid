//! Codex actions pinned to one authorized trajectory, never a repo-family lookup.
use super::{board, core_error, iso_time, jobs, now_ms, paths, text};
use braid_core::{
    board::delivery,
    dispatch::{Entry, Scope, recovery_selection},
    lock,
    reader::{state, workspace::workspace_trajectory_dir},
    retention::{
        Engine,
        cleanup::{Action, Batch, Change, JobReport},
    },
    store::jobs::note_session,
};
use braid_runtime::delivery::file_ids::identities;
use serde_json::{Value, json};
use std::{cell::Cell, collections::HashMap, fs, io, io::Read, path::Path};

pub(super) fn call(
    action: &str,
    payload: &Value,
    root: &Path,
    session: Option<&str>,
) -> Result<Value, String> {
    let home = paths().home;
    let dir = workspace_trajectory_dir(&home, root).map_err(core_error)?;
    let trajectory = dir
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("Invalid trajectory")?;
    if (!payload["trajectoryId"].is_null() && payload["trajectoryId"] != trajectory)
        || home.join("trajectories").is_symlink()
        || dir.is_symlink()
        || dir.join("state.json").is_symlink()
        || dir.join("jobs").is_symlink()
    {
        return Err("Workspace changed. Reopen the task.".into());
    }
    if action == "session:note" {
        let key = text(&payload["sessionKey"]).trim();
        if key.is_empty() {
            return Ok(json!({"ok":false,"status":400,"error":"Missing sessionKey."}));
        }
        if key.contains('\0') || key.encode_utf16().count() > 256 {
            return Ok(json!({"ok":false,"status":400,"error":"Invalid session key."}));
        }
        if dir.join("session-notes.json").is_symlink()
            || dir.join("session-notes.lock").is_symlink()
        {
            return Err("Invalid trajectory".into());
        }
        let note = note_session(&dir, key, text(&payload["note"])).map_err(core_error)?;
        return Ok(json!({"ok":true,"session_key":key,"note":note}));
    }

    let bytes = fs::read(dir.join("state.json")).map_err(|_| "state_unavailable")?;
    let state = state::decode_state(&bytes).map_err(core_error)?;
    if let Some(saved) = state["workspace_root"].as_str()
        && workspace_trajectory_dir(&home, Path::new(saved)).map_err(core_error)? != dir
    {
        return Err("Workspace changed. Reopen the task.".into());
    }
    let rows = state["jobs"].as_array().ok_or("corrupt_state")?;
    let jobs: HashMap<_, _> = rows.iter().map(|j| (text(&j["id"]), j)).collect();
    if jobs.len() != rows.len() {
        return Err("corrupt_state".into());
    }
    if action == "handoff-summary" {
        let job = jobs
            .get(text(&payload["id"]))
            .filter(|j| board::visible(j, session))
            .ok_or("Task unavailable in this view.")?;
        board::check_paths(job, &dir)?;
        return summary(job);
    }
    let stamp = iso_time(now_ms() as i64);
    let operation = match action {
        "delete" => Action::Delete,
        "archive" if session.is_none() && payload["archived"] == false => Action::Unarchive,
        "archive" if session.is_none() => Action::Archive(&stamp),
        _ => return Err("Unknown board action.".into()),
    };
    let mut requested = Vec::new();
    let ids = payload["ids"]
        .as_array()
        .map_or(std::slice::from_ref(&payload["id"]), Vec::as_slice);
    for item in ids {
        let id = text(item);
        if id.is_empty() || id.trim() != id {
            return Err("Task unavailable in this view.".into());
        }
        if !requested.contains(&id) {
            requested.push(id);
        }
    }
    if action == "delete"
        && !current_selection(root, session, payload, &requested, ids.len(), &stamp)
    {
        return Ok(
            json!({"ok":false,"reason":"stale_snapshot","code":"stale_snapshot",
            "status":409,"error":"Refresh the selected job before deleting."}),
        );
    }

    // Expand as an archive preview, so even a forged link cannot probe another thread's files.
    let mut preview = Batch::new(&requested, Action::Archive(&stamp));
    preview.include_thread = if action == "archive" {
        payload["includeThread"] != false
    } else {
        payload["includeThread"] == true
    };
    preview.include_flow_children = payload["includeFlowChildren"] == true;
    let mut engine = Engine::new(&home, identities);
    let expanded = engine
        .commit(trajectory, &Change::Batch(preview), true)
        .map_err(|e| e.to_string())?;
    let selected: Vec<_> = expanded.results.iter().map(|r| text(&r["id"])).collect();
    for id in &selected {
        if let Some(job) = jobs.get(id) {
            if !board::visible(job, session) {
                return Err("Task unavailable in this view.".into());
            }
            if action == "delete" {
                board::check_paths(job, &dir)?;
            }
        }
    }
    let change = Change::Batch(Batch {
        ids: &selected,
        action: operation,
        include_thread: false,
        include_flow_children: false,
    });
    let report = commit(&mut engine, trajectory, &change, bytes)?;
    if report.cleanup_pending
        && state["pending_artifacts"]
            .as_array()
            .is_none_or(Vec::is_empty)
    {
        // The state publication already succeeded. Leave failed unlinks for the normal retry.
        let _ = engine.retry_artifacts(trajectory, false);
    }
    Ok(outcome(root, operation, report, &jobs, &requested))
}

fn summary(job: &Value) -> Result<Value, String> {
    let result = Path::new(text(&job["result_file"]));
    let spec = jobs::read_json(text(&job["spec_file"]));
    let mut row = json!({"job":job,"inspection":jobs::inspect(job)?,"spec":spec});
    if fs::symlink_metadata(result).is_ok_and(|m| m.is_file())
        && let Ok(file) = fs::File::open(result)
    {
        // The handoff projector reads at most 65,536 characters of the deliverable.
        let mut bytes = vec![];
        if file.take(4 * 65536).read_to_end(&mut bytes).is_ok() {
            row["result"] = String::from_utf8_lossy(&bytes).into_owned().into();
        }
    }
    if let Some(meta) = jobs::read_json(result.with_added_extension("status.json")) {
        row["final"] = meta;
    }
    let mut summary = delivery::handoff(&row, 2048);
    summary["job_id"] = job["id"].clone();
    Ok(summary)
}

fn current_selection(
    root: &Path,
    session: Option<&str>,
    p: &Value,
    ids: &[&str],
    count: usize,
    stamp: &str,
) -> bool {
    let single = p.get("executionId").is_some() || p.get("recoveryRevision").is_some();
    if !single && p.get("selections").is_none() {
        return true;
    }
    if ids.len() != count
        || p["includeThread"] == true
        || p["includeFlowChildren"] == true
        || !p["trajectoryId"].is_string()
    {
        return false;
    }
    let items = if single && p.get("selections").is_none() {
        std::slice::from_ref(p)
    } else if let Some(selections) = p["selections"].as_array()
        && !single
    {
        selections.as_slice()
    } else {
        return false;
    };
    let facts = json!({"host":"codex","sessionId":session,"global":session.is_none()});
    let Ok(mut scope) = Scope::new(&paths().home, root, stamp, facts) else {
        return false;
    };
    scope.entry = Entry::Control;
    ids.len() == items.len()
        && ids.iter().zip(items).all(|(&id, selected)| {
            (single || selected["id"] == id)
                && recovery_selection(&scope, id).is_ok_and(|actual| {
                    actual["trajectoryId"] == p["trajectoryId"]
                        && actual["executionId"] == selected["executionId"]
                        && actual["recoveryRevision"] == selected["recoveryRevision"]
                })
        })
}

fn commit(
    engine: &mut Engine<'_>,
    trajectory: &str,
    change: &Change<'_>,
    bytes: Vec<u8>,
) -> Result<JobReport, String> {
    // Engine checks from its own preflight onward. Its synchronous fn-pointer publisher runs
    // under state.lock; bind that check back to the exact bytes authorized by this request.
    thread_local! { static EXPECTED: Cell<Option<Vec<u8>>> = const { Cell::new(None) }; }
    engine.publish = |file, data| {
        if EXPECTED.take() != Some(fs::read(file)?) {
            return Err(io::Error::other("stale_evidence"));
        }
        lock::write_atomic(file, data)
    };
    EXPECTED.set(Some(bytes));
    let report = engine.commit(trajectory, change, false);
    let _ = EXPECTED.take();
    engine.publish = lock::write_atomic;
    let report = report.map_err(|e| e.to_string())?;
    if report
        .results
        .iter()
        .any(|r| r["reason"] == "stale_evidence")
    {
        return Err("Workspace changed. Reopen the task.".into());
    }
    Ok(report)
}

fn outcome(
    root: &Path,
    action: Action<'_>,
    mut report: JobReport,
    jobs: &HashMap<&str, &Value>,
    requested: &[&str],
) -> Value {
    let mut expanded = vec![];
    let mut missing = vec![];
    let mut skipped = vec![];
    let mut failed = vec![];
    for item in &mut report.results {
        let id = text(&item["id"]).to_owned();
        item["requested"] = requested.contains(&id.as_str()).into();
        if item["reason"] == "not_found" {
            missing.push(id);
            continue;
        }
        match text(&item["status"]) {
            "failed" | "pending" => failed.push(json!({"id":id,"error":item["reason"]})),
            "skipped" if item["reason"] == "skipped_running" => {
                let status = jobs.get(id.as_str()).map(|j| &j["status"]);
                skipped.push(json!({"id":id,"target":item["target"],"status":status}));
            }
            "skipped" => skipped.push(json!({"id":id,"reason":item["reason"]})),
            _ => {}
        }
        expanded.push(id);
    }
    let mut result = json!({"ok":!expanded.is_empty(),"workspace":root,"not_found":missing,
        "failed":failed,"requested":requested,"expanded":expanded,"results":report.results});
    if result["ok"] == false {
        result["status"] = if matches!(action, Action::Delete) {
            404
        } else {
            400
        }
        .into();
    }
    if matches!(action, Action::Delete) {
        result["deleted"] = json!(report.deleted_ids);
        result["skipped_running"] = skipped.into();
    } else {
        result["archived"] = matches!(action, Action::Archive(_)).into();
        result["updated"] = json!(report.updated);
        result["skipped"] = skipped.into();
    }
    result
}
