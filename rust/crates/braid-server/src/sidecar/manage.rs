//! History mutations are pinned to the trajectory selected by the host, never the daemon cwd.

use super::{Control, Reply, fail, family, home, text, timestamp, trajectory};
use braid_core::{dispatch, lifecycle, lock, reader::state, store::jobs};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

mod batch;
mod callback;
mod exit;
mod prune;

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn safe_dir(dir: &Path) -> bool {
    dir.parent()
        .is_some_and(|parent| parent == home().join("trajectories") && !parent.is_symlink())
        && !dir.is_symlink()
        && !dir.join("state.json").is_symlink()
        && !dir.join("jobs").is_symlink()
}

fn scope(ctx: &Control) -> Result<dispatch::Scope, (u16, Value)> {
    let facts = json!({"host":"agy", "sessionId":ctx.session, "global":ctx.session.is_none()});
    let mut scope = dispatch::Scope::new(&home(), &ctx.workspace, &timestamp(), facts)
        .map_err(|_| fail(409, "Cannot verify control workspace."))?;
    scope.entry = dispatch::Entry::Control;
    Ok(scope)
}

pub(super) fn execute(ctx: &Control) -> Reply {
    if ctx.action == "trajectory:delete" {
        return prune::remove(ctx);
    }
    let dir = ctx
        .pinned
        .clone()
        .unwrap_or_else(|| trajectory(&ctx.workspace));
    if !safe_dir(&dir) {
        return Err(fail(400, "Unsafe trajectory directory."));
    }
    match ctx.action.as_str() {
        "session:note" => note(ctx, &dir),
        "delete" | "archive" => batch::apply(ctx),
        "cancel" | "callback:retry" => {
            let id = ctx.id();
            let stale = || fail(409, "Worker execution changed.");
            let expected = ctx.expected.as_ref().ok_or_else(stale)?;
            let current = state::load_state(&dir).map_err(|_| stale())?;
            let mut rows = list(&current["jobs"]).iter().filter(|job| job["id"] == id);
            let job = rows.next().ok_or_else(stale)?;
            if rows.next().is_some() || !jobs::same_target_execution(job, expected) {
                return Err(stale());
            }
            let scope = scope(ctx)?;
            let selected = dispatch::recovery_selection(&scope, id).map_err(|_| stale())?;
            if dir != trajectory(&ctx.workspace)
                || ["trajectoryId", "executionId", "recoveryRevision"]
                    .iter()
                    .any(|k| selected[*k] != ctx.payload[*k])
            {
                return Err(stale());
            }
            if ctx.action == "callback:retry" {
                callback::retry(ctx, &dir, job, scope)
            } else if ctx.payload["reconcileOnly"] == true {
                let Some(updated) = exit::reconcile(&dir, job) else {
                    return Ok(
                        json!({"ok":false,"job_id":id,"status":job["status"],"error":"Process exit unconfirmed or execution changed."}),
                    );
                };
                Ok(json!({"ok":true,"job_id":id,"status":updated["status"]}))
            } else {
                Ok(cancel(&dir, job))
            }
        }
        _ => unreachable!(),
    }
}

fn note(ctx: &Control, dir: &Path) -> Reply {
    let key = text(&ctx.payload["sessionKey"]).trim();
    if key.is_empty() {
        return Err(fail(400, "Missing sessionKey."));
    }
    if key.contains('\0') || key.encode_utf16().count() > 256 {
        return Err(fail(400, "Invalid session key."));
    }
    if dir.join("session-notes.json").is_symlink() {
        return Err(fail(400, "Unable to save session note."));
    }
    let raw = match &ctx.payload["note"] {
        Value::Null => String::new(),
        Value::String(value) => value.clone(),
        value => value.to_string(),
    };
    let note = jobs::note_session(dir, key, &raw)
        .map_err(|_| fail(400, "Unable to save session note."))?;
    Ok(json!({"ok":true,"session_key":key,"note":note}))
}

fn cancel(dir: &Path, job: &Value) -> Value {
    let id = text(&job["id"]);
    let budget = Duration::from_millis(lifecycle::CANCEL_WAIT_MS);
    let Ok(report) = lifecycle::cancel_job_tree(&[dir], job, budget) else {
        return json!({"ok":false,"job_id":id,"status":null,"message":format!("Worker execution changed; recheck with braid observe {id}.")});
    };
    let status = text(&report.job["status"]);
    if !report.remaining.is_empty() {
        let mut messages = Vec::new();
        let mut remaining = Vec::new();
        for item in report.remaining {
            let state = match item.reason.as_str() {
                "worker_running" => "matched",
                "worker_exited" => "exited",
                "identity_reused" => "reused",
                _ => "unknown",
            };
            messages.push(format!("{} ({state}: {})", item.id, item.reason));
            remaining.push(json!({"id":item.id,"state":state,"reason":item.reason}));
        }
        let message = format!(
            "Cancellation requested; worker or descendants still running or unverified: {}. Recheck with braid observe {id}.",
            messages.join(", ")
        );
        return json!({"job_id":id,"status":status,"ok":false,"cancel_requested":!report.job["cancel_requested_at"].is_null() || !report.requested.is_empty(),"remaining":remaining,"message":message});
    }
    let changed = job["status"] == "running" || report.requested.iter().any(|s| s == id);
    let message = if changed && status == "canceled" {
        format!("Canceled job {id} (pid {}).", job["pid"])
    } else if changed {
        format!("Cancellation raced with {status}; inspect braid observe {id}.")
    } else if !report.requested.is_empty() {
        format!("Canceled running descendants of job {id} (job status: {status}).")
    } else {
        format!("Job {id} is not running (status: {status}).")
    };
    json!({"ok":report.ok && (!changed || status=="canceled"),"job_id":id,"status":status,"message":message})
}
