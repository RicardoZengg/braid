use super::{
    Control, Reply, Value, cancel, dispatch, exit, fail, family, home, jobs, json, list, lock,
    safe_dir, scope, state, text, timestamp, trajectory,
};
use braid_core::{
    board::index::BoardIndex,
    retention::{
        Engine,
        cleanup::{Action, Batch, Change},
    },
};
use braid_runtime::delivery::file_ids::identities;
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::Path,
};

fn stale() -> (u16, Value) {
    (
        409,
        json!({"ok":false,"reason":"stale_snapshot","error":"Refresh the selected job before deleting."}),
    )
}

// A settings confirmation represents an ordered set of exact executions, not a thread.
fn validate_selection(ctx: &Control, ids: &[&str], original: &[Value]) -> Result<(), (u16, Value)> {
    let p = &ctx.payload;
    let single = p.get("executionId").is_some() || p.get("recoveryRevision").is_some();
    if !single && p.get("selections").is_none() {
        return Ok(());
    }
    let selections = list(&p["selections"]);
    if ids.is_empty()
        || ids.len() != original.len()
        || p["includeThread"] == true
        || p["includeFlowChildren"] == true
        || (single && (ids.len() != 1 || p.get("selections").is_some()))
        || (!single && selections.len() != ids.len())
    {
        return Err(stale());
    }
    let dir = trajectory(&ctx.workspace);
    if ctx.pinned.as_ref().is_some_and(|pin| pin != &dir)
        || dir.file_name().and_then(|s| s.to_str()) != p["trajectoryId"].as_str()
    {
        return Err(stale());
    }
    let scope = scope(ctx).map_err(|_| stale())?;
    for (i, &id) in ids.iter().enumerate() {
        let selection = if single { p } else { &selections[i] };
        let current = dispatch::recovery_selection(&scope, id).map_err(|_| stale())?;
        if original[i] != id
            || (!single && selection["id"] != id)
            || current["trajectoryId"] != p["trajectoryId"]
            || current["recoveryRevision"] != selection["recoveryRevision"]
            || current["executionId"] != selection["executionId"]
        {
            return Err(stale());
        }
    }
    Ok(())
}

// Core's conservative dry run skips canceled jobs that retain PID fields. When
// fresh probes proved exit, journal their artifacts through the same identity check.
fn plan_exited(dir: &Path, job: &Value, plan: &mut Vec<Value>) -> io::Result<()> {
    let jobs = dir.join("jobs");
    let mut paths = Vec::new();
    for key in [
        "spec_file",
        "events_file",
        "progress_file",
        "result_file",
        "log_file",
    ] {
        let path = Path::new(text(&job[key]));
        if path.parent() != Some(jobs.as_path()) {
            continue;
        }
        paths.push(path.to_owned());
        if key == "spec_file" {
            paths.push(path.with_added_extension("cancel"));
            if let Some(stem) = text(&job[key]).strip_suffix(".spec.json") {
                paths.push(format!("{stem}.trace.json").into());
            }
        } else if key == "result_file" {
            paths.push(path.with_added_extension("status.json"));
        }
    }
    for path in paths {
        let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file())
            || plan.iter().any(|p| p["name"] == name)
        {
            continue;
        }
        let ids = identities(std::slice::from_ref(&path))?;
        plan.push(json!({"name":name,"id":job["id"],"identity":ids[0]}));
    }
    Ok(())
}

#[derive(Default)]
struct Changes {
    success: Vec<String>,
    skipped: Vec<Value>,
    failed: Vec<Value>,
}

impl Changes {
    fn skip(&mut self, job: &Value, message: Option<&str>) {
        let mut item = json!({"id":job["id"],"target":job["target"],"status":job["status"]});
        if let Some(message) = message {
            item["error"] = message.into();
        }
        self.skipped.push(item);
    }

    fn archive(&mut self, dir: &Path, selected: &[Value], stamp: Option<&str>) -> Result<(), ()> {
        let updated = jobs::archive_jobs(dir, selected, stamp).map_err(|_| ())?;
        for job in selected
            .iter()
            .filter(|j| !updated.iter().any(|id| j["id"] == id.as_str()))
        {
            self.skipped
                .push(json!({"id":job["id"],"reason":"already_at_target"}));
        }
        self.success.extend(updated);
        Ok(())
    }

    fn delete(&mut self, dir: &Path, selected: &[Value], cancel_running: bool) -> Result<(), ()> {
        let mut candidates = HashMap::new();
        for job in selected {
            let id = text(&job["id"]);
            let mut candidate = job.clone();
            if job["status"] == "running" || job["tree_cleanup"]["confirmed"] == false {
                if exit::reconcile(dir, job).is_some() {
                    candidate = reload(dir, job).ok_or(())?;
                } else if job["status"] == "running" {
                    if !cancel_running {
                        self.skip(job, None);
                        continue;
                    }
                    let res = cancel(dir, job);
                    if res["ok"] != true || res["status"] == "running" {
                        self.skip(job, res["message"].as_str());
                        continue;
                    }
                    candidate = reload(dir, job).ok_or(())?;
                }
            }
            if exit::unresolved(&candidate) {
                self.skip(
                    &candidate,
                    Some(&format!(
                        "Process exit unconfirmed; recheck with braid cancel {id}"
                    )),
                );
            } else {
                candidates.insert(id, candidate);
            }
        }
        if candidates.is_empty() {
            return Ok(());
        }
        let home = home();
        let engine = Engine::new(&home, identities);
        let name = dir.file_name().and_then(|s| s.to_str()).ok_or(())?;
        let ids: Vec<_> = candidates.keys().copied().collect();
        let change = Change::Batch(Batch::new(&ids, Action::Delete));
        // Dry-run the core's active-flow and artifact checks under the publication lock.
        // A plain Engine::apply would use its own fresh selection instead of the UI's snapshot.
        let mut skipped = Vec::new();
        let deleted = lock::update_trajectory_state(dir, Default::default(), |raw| {
            if !safe_dir(dir) {
                return Err(io::ErrorKind::InvalidData.into());
            }
            let current = state::decode_state(&serde_json::to_vec(raw)?)
                .map_err(|_| io::ErrorKind::InvalidData)?;
            let mut plan = engine.commit(name, &change, true)?;
            if plan.results.iter().any(|r| r["status"] == "failed") {
                return Err(io::Error::other("batch_write_failed"));
            }
            let active: HashSet<_> = list(&current["jobs"])
                .iter()
                .filter(|job| {
                    matches!(
                        text(&job["workflow"]["phase"]),
                        "running" | "waiting_approval"
                    )
                })
                .map(|j| text(&j["id"]))
                .collect();
            let mut removed = Vec::new();
            for j in list(&current["jobs"]) {
                let id = text(&j["id"]);
                let Some(expected) = candidates.get(id) else {
                    continue;
                };
                // A confirmed process exit permits removing an old cancellation receipt,
                // but never an active workflow or a worker replaced during the probe.
                let settled = matches!(
                    text(&j["status"]),
                    "done" | "error" | "attention" | "crashed" | "canceled"
                ) && matches!(
                    text(&j["workflow"]["phase"]),
                    "" | "done" | "failed" | "canceled"
                ) && ![
                    &j["parent_job_id"],
                    &j["flow_id"],
                    &j["workflow_task"]["flow_id"],
                ]
                .iter()
                .any(|v| active.contains(text(v)));
                let matched = plan.matched_ids.iter().any(|s| s == id);
                if j == expected && (settled || matched) {
                    if !matched {
                        plan_exited(dir, j, &mut plan.planned_artifacts)?;
                    }
                    removed.push(id.to_owned());
                } else {
                    skipped.push(j.clone());
                }
            }
            if removed.is_empty() {
                return Ok(None);
            }
            let deleted: HashSet<_> = removed.iter().map(String::as_str).collect();
            raw["jobs"]
                .as_array_mut()
                .unwrap()
                .retain(|j| !deleted.contains(text(&j["id"])));
            raw["sessions"]
                .as_object_mut()
                .unwrap()
                .retain(|k, _| !deleted.contains(k.as_str()));
            for key in ["pending_followups", "steer_receipts"] {
                if let Some(rows) = raw[key].as_array_mut() {
                    rows.retain(|r| !deleted.contains(text(&r["job_id"])));
                }
            }
            for item in plan
                .planned_artifacts
                .into_iter()
                .filter(|r| deleted.contains(text(&r["id"])))
            {
                if raw["pending_artifacts"].is_null() {
                    raw["pending_artifacts"] = json!([]);
                }
                raw["pending_artifacts"]
                    .as_array_mut()
                    .ok_or(io::ErrorKind::InvalidData)?
                    .push(item);
            }
            Ok(Some(removed))
        })
        .map_err(|_| ())?;
        for job in skipped {
            self.skip(&job, None);
        }
        if let Some(deleted) = deleted {
            self.success.extend(deleted);
            let _ = engine.retry_artifacts(name, false);
        }
        Ok(())
    }

    fn result(&self, id: &str, target: &Value, requested: bool) -> Value {
        let (status, reason, next) = if target.is_null() {
            ("skipped", "not_found", "review")
        } else if self.success.iter().any(|s| s == id) {
            ("success", "", "none")
        } else if let Some(row) = self.failed.iter().find(|r| r["id"] == id) {
            ("failed", text(&row["error"]), "retry")
        } else if let Some(row) = self.skipped.iter().find(|r| r["id"] == id) {
            let reason = row["error"]
                .as_str()
                .or_else(|| row["reason"].as_str())
                .unwrap_or("skipped_running");
            if row["status"] == "unknown" {
                ("pending", reason, "recheck")
            } else {
                ("skipped", reason, "review")
            }
        } else {
            ("pending", "missing_result_detail", "recheck")
        };
        json!({"id":id,"status":status,"reason":(!reason.is_empty()).then_some(reason),"requested":requested,"target":target,"next":next})
    }
}

fn reload(dir: &Path, prior: &Value) -> Option<Value> {
    let current = state::load_state(dir).ok()?;
    list(&current["jobs"])
        .iter()
        .find(|j| jobs::same_worker(j, prior))
        .cloned()
}

pub(super) fn apply(ctx: &Control) -> Reply {
    let p = &ctx.payload;
    let archive = ctx.action == "archive";
    let original = p["ids"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(&p["id"]));
    let mut seen = HashSet::new();
    let ids: Vec<_> = original
        .iter()
        .map(|s| text(s).trim())
        .filter(|s| !s.is_empty() && seen.insert(*s))
        .collect();
    let mut dirs = ctx
        .pinned
        .as_ref()
        .map_or_else(|| family(&ctx.workspace), |dir| vec![dir.clone()]);
    let requested_trajectory = text(&p["trajectoryId"]).trim();
    if !requested_trajectory.is_empty() {
        dirs.retain(|dir| dir.file_name().and_then(|s| s.to_str()) == Some(requested_trajectory));
        if dirs.len() != 1 {
            return Err(fail(404, "Unknown or invalid trajectoryId."));
        }
    }
    let mut owners = HashMap::new();
    let mut entries = Vec::new();
    for (index, dir) in dirs.iter().enumerate() {
        if !safe_dir(dir) {
            return Err(fail(400, "Unsafe trajectory directory."));
        }
        let state =
            state::load_state(dir).map_err(|_| fail(409, "Cannot verify trajectory state."))?;
        for job in list(&state["jobs"]) {
            let id = text(&job["id"]);
            if !ctx.accessible(job) || owners.contains_key(id) {
                continue;
            }
            owners.insert(id.to_owned(), (index, entries.len()));
            entries.push(json!({"job":job}));
        }
    }
    if !archive {
        validate_selection(ctx, &ids, original)?;
    }
    if ids.is_empty() {
        let mut body =
            json!({"ok":false,"error":"At least one job id is required.","not_found":[]});
        if archive {
            body["updated"] = json!([]);
        } else {
            body["deleted"] = json!([]);
            body["skipped_running"] = json!([]);
        }
        return Err((400, body));
    }
    let include_thread = p["includeThread"].as_bool().unwrap_or(archive);
    let include_children = p["includeFlowChildren"] == true;
    let stamp = timestamp();
    let mut query = json!({"entries":entries,"trajectory":"family","now":stamp});
    let mut board = BoardIndex::default();
    let mut expanded = Vec::new();
    let mut missing = Vec::new();
    let mut included = HashSet::new();
    for &id in &ids {
        let Some(&(_, index)) = owners.get(id) else {
            missing.push(id);
            continue;
        };
        let fresh = included.insert(id.to_owned());
        if fresh {
            expanded.push(id.to_owned());
        }
        let children = include_children && entries[index]["job"]["target"] == "flow";
        if (!include_thread || !fresh && !include_children) && !children {
            continue;
        }
        // One family projection allows lineage links spanning sibling worktrees, while
        // an explicit trajectory has already restricted the input to that directory.
        query["detail"] = json!({"id":id});
        let detail = board
            .query(&query)
            .map_err(|_| fail(409, "Cannot verify job lineage."))?;
        for (key, enabled) in [
            ("thread_job_ids", include_thread),
            ("flow_child_ids", children),
        ] {
            if !enabled {
                continue;
            }
            for related in list(&detail[key]).iter().map(text) {
                if included.insert(related.to_owned()) {
                    expanded.push(related.to_owned());
                }
            }
        }
    }
    let archived = p["archived"] != false;
    let mut changes = Changes::default();
    let mut groups = vec![Vec::new(); dirs.len()];
    for row in &entries {
        let id = text(&row["job"]["id"]);
        if included.contains(id) {
            groups[owners[id].0].push(row["job"].clone());
        }
    }
    for (dir, group) in dirs.iter().zip(groups).filter(|(_, g)| !g.is_empty()) {
        let result = if archive {
            changes.archive(dir, &group, archived.then_some(&stamp))
        } else {
            changes.delete(dir, &group, p["cancelRunning"] == true)
        };
        if result.is_err() {
            changes.failed.extend(
                group
                    .iter()
                    .map(|j| json!({"id":j["id"],"error":"batch_write_failed"})),
            );
        }
    }
    let mut results: Vec<_> = missing
        .iter()
        .map(|id| changes.result(id, &Value::Null, true))
        .collect();
    results.extend(expanded.iter().map(|id| {
        changes.result(
            id,
            &entries[owners[id].1]["job"]["target"],
            seen.contains(id.as_str()),
        )
    }));
    let ok = missing.len() < ids.len();
    let mut body = json!({"ok":ok,"workspace":ctx.workspace,"requested":ids,"expanded":expanded,"not_found":missing,"results":results,"failed":changes.failed});
    if archive {
        body["archived"] = archived.into();
        body["updated"] = json!(changes.success);
        body["skipped"] = Value::Array(changes.skipped);
    } else {
        body["deleted"] = json!(changes.success);
        body["skipped_running"] = Value::Array(changes.skipped);
    }
    if ok {
        Ok(body)
    } else {
        Err((if archive { 400 } else { 404 }, body))
    }
}
