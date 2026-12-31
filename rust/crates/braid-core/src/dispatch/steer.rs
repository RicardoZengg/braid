//! Planning and replay never acquire a claim. Only its winner may contact the worker.
use super::*;
use crate::{
    lifecycle, lock,
    process::{IdentityCheckResult, ProcessIdentity},
    store::{
        claims::{self, Steer},
        jobs,
    },
};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeCall {
    Inject,
    Query,
}

fn owner_id(j: &Value) -> String {
    let (host, sid) = owner(j);
    hash(&json!([host, (!sid.is_empty()).then_some(sid)]))
}

fn locate<'a>(s: &Scope, state: &'a Value, q: &Value) -> StoreResult<&'a Value> {
    require(
        s.entry != Entry::Flow && s.facts["canSteer"] == true,
        DENIED,
    )?;
    require(valid_id(text(&q["operationId"])), INVALID)?;
    let prompt = plan::prompt(&q["prompt"], false)?;
    let max = if s.entry == Entry::Control {
        32768
    } else {
        524288
    };
    require(
        prompt.len() as u64 <= s.facts["maxPromptBytes"].as_u64().unwrap_or(max).min(max),
        INVALID,
    )?;
    let j = lookup(state, text(&q["jobId"]))?;
    s.authorize(j)?;
    require(
        !q["trajectoryId"].is_null()
            || !list(&s.facts["familyJobs"])
                .iter()
                .any(|other| other["id"] == j["id"]),
        STALE,
    )?;
    let (host, sid) = owner(j);
    require(
        (s.facts["host"].is_null() || policy::normalize_host_id(text(&s.facts["host"])) == host)
            && (text(&s.facts["sessionId"]).is_empty() || s.facts["sessionId"] == sid),
        DENIED,
    )?;
    if s.entry == Entry::Control || q.get("trajectoryId").is_some() {
        require(q["trajectoryId"] == s.trajectory()?, STALE)?;
    }
    if s.entry == Entry::Control || q.get("executionId").is_some() {
        require(q["executionId"] == execution_id(j), STALE)?;
    }
    Ok(j)
}

fn history<'a>(
    s: &Scope,
    state: &'a Value,
    j: &Value,
    q: &Value,
) -> StoreResult<Option<&'a Value>> {
    let rows = &state["steer_receipts"];
    require(rows.is_null() || rows.is_array(), CORRUPT)?;
    let mut prior = None;
    let mut busy = false;
    let id = execution_id(j);
    for r in list(rows).iter().filter(|r| r["job_id"] == j["id"]) {
        require(
            r["trajectory_id"] == s.trajectory()?
                && text(&r["execution_id"]).len() == 64
                && valid_id(text(&r["operation_id"])),
            CORRUPT,
        )?;
        if r["execution_id"] != id {
            continue;
        }
        require(r["owner_id"] == owner_id(j), DENIED)?;
        if r["operation_id"] == q["operationId"] {
            require(
                prior.is_none() && r["prompt_digest"] == hash(&q["prompt"]),
                STALE,
            )?;
            prior = Some(r);
        }
        busy |= r["progress"] != "stopped"
            || r["no_effect"] != true
            || !r["reserved_job_id"].is_null()
            || !r["continued_job_id"].is_null();
    }
    require(prior.is_some() || !busy, STALE)?;
    Ok(prior)
}

// A struct preserves the field order of JS JSON.stringify(origin) in the preview digest.
#[derive(serde::Serialize)]
struct Origin<'a> {
    trajectory_id: &'a str,
    job_id: &'a Value,
    execution_id: String,
    workspace: &'a str,
}

fn preflight(s: &Scope, state: &Value, j: &Value, q: &Value) -> StoreResult<Value> {
    require(
        s.facts["stale"] != true
            && j["started_at"].is_string()
            && j["reason"] != "waiting_approval",
        STALE,
    )?;
    require(
        j["target"] != "flow"
            && ["workflow", "workflow_task", "flow_id", "flow_stage"]
                .iter()
                .all(|k| j[k].is_null()),
        DENIED,
    )?;
    require(
        j["readonly"].is_boolean()
            && matches!(text(&j["permissions"]), "restricted" | "unrestricted"),
        CORRUPT,
    )?;
    let target = text(&j["target"]);
    plan::settings(s, &Value::Null, j, target, true)?;
    plan::workspace_for(s, Action::Continue, j, &Value::Null)?;
    plan::conflicts(s, state, j, true)?;
    let origin = Origin {
        trajectory_id: s.trajectory()?,
        job_id: &j["id"],
        execution_id: execution_id(j),
        workspace: s.root.file_name().and_then(|p| p.to_str()).ok_or(INVALID)?,
    };
    require(
        !list(&state["jobs"])
            .iter()
            .any(|v| v["continued_from"] == j["id"] || v["restarted_from"] == j["id"]),
        STALE,
    )?;
    let pending = &state["pending_followups"];
    require(
        (pending.is_null() || pending.is_array())
            && !list(pending)
                .iter()
                .any(|v| v["job_id"] == j["id"] && v["execution_id"] == origin.execution_id),
        STALE,
    )?;
    let mut view = json!(origin);
    if s.entry == Entry::Control || s.facts["requirePreview"] == true {
        let f = &s.facts;
        let args = json!([
            owner_id(j),
            f["host"],
            f["sessionId"],
            f["global"],
            f["readonly"],
            f["restricted"],
            j["cwd"],
            j["branch"],
            j["target"],
            j["conversation_id"],
            j["readonly"],
            j["permissions"],
            j["model"],
            j["effort"],
            q["operationId"],
            q["prompt"]
        ]);
        let prefix = serde_json::to_string(&origin).map_err(|_| INVALID)?;
        view["preview_id"] =
            digest::hash(format!("[{prefix},{}", &args.to_string()[1..]).as_bytes()).into();
    }
    let running = j["status"] == "running";
    let spec = s
        .dir
        .join("jobs")
        .join(format!("{}.spec.json", text(&j["id"])));
    if running {
        let worker: ProcessIdentity =
            serde_json::from_value(j["worker_identity"].clone()).map_err(|_| STALE)?;
        require(
            j["pid"] == worker.pid
                && j["worker_started_at"].is_string()
                && worker.check() == IdentityCheckResult::Matched,
            STALE,
        )?;
        require(
            state::inspect_job(j, &Value::Null)?["status"] == "running",
            STALE,
        )?;
        require(
            if j["target_pid"].is_null() {
                j["target_identity"].is_null() && j["execution_started_at"].is_null()
            } else {
                j["target_pid"].as_u64().is_some_and(|v| v > 1)
                    && (j["target_identity"].is_null()
                        || j["target_identity"]["pid"] == j["target_pid"])
            },
            STALE,
        )?;
        let marker = spec.with_added_extension("cancel");
        require(
            j["cancel_requested_at"].is_null()
                && !marker.is_symlink()
                && !marker.try_exists().map_err(|_| STALE)?,
            STALE,
        )?;
    } else {
        require(plan::exited(j), STALE)?;
    }
    let native = running
        && ["verified", "requestId", "acknowledgement", "receiptQuery"]
            .iter()
            .all(|k| s.facts["nativeSteer"][k] == true);
    let method = if native {
        "native"
    } else {
        require(
            valid_id(text(&j["conversation_id"]))
                && policy::registry()["agents"][target]["capabilities"]["supportsResume"] == true,
            UNAVAILABLE,
        )?;
        if running {
            require(
                spec == Path::new(text(&j["spec_file"])) && spec.is_file() && !spec.is_symlink(),
                STALE,
            )?;
            view["worker_id"] = hash(&json!([
                origin.trajectory_id,
                origin.execution_id,
                j["pid"],
                j["worker_started_at"],
                j["worker_identity"]["pid"],
                j["worker_identity"]["born"]
            ]))
            .into();
            "cancel_continue"
        } else {
            "continue"
        }
    };
    view["ok"] = true.into();
    view["method"] = method.into();
    view["interrupts"] = (method == "cancel_continue").into();
    Ok(view)
}

pub fn preview_steer(s: &Scope, q: &Value) -> StoreResult<Value> {
    let state = s.read()?;
    let j = locate(s, &state, q)?;
    require(history(s, &state, j, q)?.is_none(), STALE)?;
    preflight(s, &state, j, q)
}

fn receipt(row: &Value) -> Value {
    let mut out = json!({});
    for k in [
        "trajectory_id",
        "job_id",
        "execution_id",
        "operation_id",
        "method",
        "progress",
        "updated_at",
        "reason",
        "continued_job_id",
    ] {
        out[k] = row[k].clone();
    }
    if row["no_effect"] == true && row["progress"] == "stopped" {
        out["can_retry"] = true.into();
    }
    if row["method"] == "native" && row["progress"] == "unknown" {
        out["reason"] = "native_unverified".into();
    }
    out
}

fn inject(
    s: &Scope,
    q: &Value,
    mut send: impl FnMut(NativeCall, &Value) -> Value,
) -> Steer<'static> {
    let mut key = json!({"jobId":q["jobId"],"operationId":q["operationId"],"executionId":q["executionId"],"trajectoryId":s.trajectory().ok(),"prompt":q["prompt"]});
    for call in [NativeCall::Inject, NativeCall::Query] {
        let reply = send(call, &key);
        key.as_object_mut().unwrap().remove("prompt");
        if reply["operationId"] == key["operationId"]
            && reply["executionId"] == key["executionId"]
            && ["jobId", "trajectoryId"]
                .iter()
                .all(|k| reply.get(k).is_none() || reply[k] == key[k])
        {
            match text(&reply["status"]) {
                "accepted" => return Steer::Injected,
                "rejected" => return Steer::NoEffect,
                _ => {}
            }
        }
    }
    Steer::Unknown
}

// Cancellation took effect: stopping here must not release the operation as NoEffect.
fn stopped(s: &Scope, j: &Value, waiting: &Value, reason: &str) -> StoreResult<Value> {
    lock::update_trajectory_state(&s.dir, Default::default(), |raw| {
        if !lookup(raw, text(&j["id"]))
            .is_ok_and(|v| jobs::same_worker(v, j) && owner(v) == owner(j))
        {
            return Ok(None);
        }
        let Some(row) = raw["steer_receipts"]
            .as_array_mut()
            .and_then(|a| a.iter_mut().find(|v| *v == waiting))
        else {
            return Ok(None);
        };
        row["progress"] = "stopped".into();
        row["reason"] = reason.into();
        row["no_effect"] = false.into();
        Ok(Some(receipt(row)))
    })
    .map_err(|_| UNKNOWN)?
    .ok_or(STALE)
}

fn same_source(j: &Value, now: &Value) -> bool {
    jobs::same_worker(now, j)
        && owner(now) == owner(j)
        && [
            "target",
            "conversation_id",
            "readonly",
            "permissions",
            "cwd",
            "model",
            "effort",
            "raw",
            "timeout",
            "stall_timeout",
            "verify_cmd",
            "thread_id",
            "branch",
            "worktree_name",
            "worktree_path",
            "worktree_branch",
            "worktree_base_commit",
            "parent_job_id",
            "dsh_session_isolated",
            "execution_started_at",
            "target_pid",
            "target_identity",
        ]
        .iter()
        .all(|k| j[k] == now[k])
}

/// The native adapter bounds the duration of each call and returns null on transport loss.
pub fn execute_steer(
    s: &Scope,
    q: &Value,
    child: &str,
    native: impl FnMut(NativeCall, &Value) -> Value,
    start: impl FnOnce(&Plan, &Value) -> Start,
) -> StoreResult<Value> {
    let state = s.read()?;
    let j = locate(s, &state, q)?;
    if let Some(row) = history(s, &state, j, q)? {
        return Ok(receipt(row));
    }
    require(q["executionId"].is_string(), STALE)?;
    let view = preflight(s, &state, j, q)?;
    let method = text(&view["method"]);
    if method != "native" {
        require(
            valid_id(child) && !list(&state["jobs"]).iter().any(|v| v["id"] == child),
            INVALID,
        )?;
    }
    if view["interrupts"] == true {
        require(q["confirmedWorkerId"] == view["worker_id"], STALE)?;
    }
    if view["preview_id"].is_string() {
        require(q["previewId"] == view["preview_id"], STALE)?;
    }
    let op = text(&q["operationId"]);
    let claim = claims::claim_steer(&s.dir, j, op, method, text(&q["prompt"]), &s.at)?;
    if !claim.claimed {
        return Ok(receipt(&claim.receipt));
    }
    let advance = |step| claims::settle_steer(&s.dir, j, op, step, &s.at);
    let fresh = s.read()?;
    let current = locate(s, &fresh, q)?;
    if !same_source(j, current) || preflight(s, &fresh, current, q).as_ref() != Ok(&view) {
        return advance(Steer::NoEffect).map(|r| receipt(&r));
    }
    if method == "native" {
        return advance(inject(s, q, native)).map(|r| receipt(&r));
    }
    let cancel = method == "cancel_continue";
    if cancel {
        let waiting = advance(Steer::WaitingExit)?;
        let timeout = Duration::from_secs(if cfg!(windows) { 10 } else { 3 });
        let report = match lifecycle::cancel_job_tree(&[&s.dir], current, timeout) {
            Ok(r) => r,
            Err(_) => return advance(Steer::Unknown).map(|r| receipt(&r)),
        };
        if report.job["tree_cleanup"]["confirmed"] != true {
            return stopped(s, j, &waiting, "cleanup_unconfirmed");
        }
        if !report.ok
            || !report.requested.iter().any(|id| *id == j["id"])
            || !plan::exited(&report.job)
        {
            return stopped(s, j, &waiting, "exit_unverified");
        }
    }
    let verifying = advance(Steer::Verifying)?;
    let prepare = || -> StoreResult<Plan> {
        let mut request = if s.entry == Entry::Control {
            recovery_selection(s, text(&j["id"]))?
        } else {
            json!({"id":j["id"]})
        };
        request["prompt"] = q["prompt"].clone();
        let mut p = continue_job(s, &request, child)?;
        let now = &p.source;
        require(
            same_source(j, now)
                && (!cancel
                    || (now["status"] == "canceled"
                        && now["tree_cleanup"]["confirmed"] == true
                        && now["cancel_requested_at"].is_string())),
            STALE,
        )?;
        for k in [
            "caller_host",
            "caller_session_id",
            "caller_session_title",
            "root_caller",
            "parent_job_id",
        ] {
            if let Some(v) = j.get(k) {
                p.spec[k] = v.clone();
            } else {
                p.spec.as_object_mut().unwrap().remove(k);
            }
        }
        p.spec["steer_operation_id"] = op.into();
        p.spec["steer_execution_id"] = q["executionId"].clone();
        Ok(p)
    };
    let p = match prepare() {
        Ok(p) => p,
        Err(_) if cancel => return stopped(s, j, &verifying, "source_changed"),
        Err(_) => return advance(Steer::NoEffect).map(|r| receipt(&r)),
    };
    claims::settle_steer(&s.dir, &p.source, op, Steer::Reserve(child), &s.at)?;
    let launched = launch::activate(s, &p, Some(op), start);
    let state = s.read().map_err(|_| UNKNOWN)?;
    let now = locate(s, &state, q)?;
    let row = history(s, &state, now, q)?.ok_or(UNKNOWN)?;
    if launched.is_err() && row["progress"] == "verifying" {
        return advance(Steer::Unknown).map(|r| receipt(&r));
    }
    Ok(receipt(row))
}

/// A batch is not a transaction. Each control selection must still be current when its
/// turn arrives, including after an earlier item changed the same trajectory.
pub fn batch_retry(
    s: &Scope,
    items: &[(Action, &Value, &str)],
    mut start: impl FnMut(&Plan, &Value) -> Start,
) -> Vec<StoreResult<Value>> {
    items
        .iter()
        .map(|&(action, q, id)| {
            require(s.entry == Entry::Control, DENIED)?;
            require(
                matches!(action, Action::Restart | Action::Continue),
                INVALID,
            )?;
            let p = plan::plan(s, action, q, id)?;
            launch(s, p, &mut start)
        })
        .collect()
}
