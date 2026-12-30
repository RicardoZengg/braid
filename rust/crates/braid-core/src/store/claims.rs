//! Durable commit points only. A caller may perform an external action only for a fresh claim.
use super::{
    CORRUPT, Change, INVALID, STALE, StoreResult, digest::hash, jobs::*, redact, require, rows,
    text, transaction, valid_id,
};
use serde_json::{Value, json};
use std::path::Path;

#[derive(Debug, PartialEq)]
pub struct Claim {
    pub claimed: bool,
    pub receipt: Value,
}
fn fresh(row: &Value) -> Change<Claim> {
    Change::Write(Claim {
        claimed: true,
        receipt: row.clone(),
    })
}
fn duplicate(row: &Value) -> Change<Claim> {
    Change::Keep(Claim {
        claimed: false,
        receipt: row.clone(),
    })
}
fn digest(value: Value) -> String {
    hash(value.to_string().as_bytes())
}
fn execution(job: &Value) -> String {
    digest(json!([
        job["id"],
        job["started_at"],
        job["spec_file"],
        seq(job)
    ]))
}
fn check(id: &str, at: &str) -> StoreResult<()> {
    require(valid_id(id), INVALID)?;
    validate(&json!({"id":"stamp","target":"flow","status":"running","started_at":at}))
}
fn event(job: &Value) -> &Value {
    if job["status"] == "attention" {
        for field in [&job["reason"], &job["workflow"]["phase"]] {
            if field == "waiting_approval" {
                return field;
            }
        }
    }
    &job["status"]
}
fn completed<'a>(state: &'a mut Value, prior: &Value) -> StoreResult<&'a mut Value> {
    let i = index(state, prior)?;
    let job = &mut state["jobs"][i];
    require(
        terminal(&job["status"])
            && event(job) == event(prior)
            && job["finished_at"] == prior["finished_at"]
            && job["workflow"]["waiting_stage"] == prior["workflow"]["waiting_stage"]
            && equal(
                job,
                prior,
                &["caller_host", "caller_session_id", "root_caller"],
            ),
        STALE,
    )?;
    Ok(job)
}
fn receipt_matches(job: &Value, r: &Value) -> bool {
    r["job_id"] == job["id"]
        && r["event"] == *event(job)
        && (r["execution_seq"] == json!(seq(job))
            || (r["execution_seq"].is_null() && seq(job) == Some(1)))
        && r.get("execution_id").is_none_or(|id| *id == execution(job))
}
fn channel(job: &Value, kind: &str) -> StoreResult<Option<usize>> {
    require(matches!(kind, "command" | "webhook"), INVALID)?;
    let mut hits = job["callback_receipts"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .filter(|(_, row)| row["kind"] == kind);
    let index = hits.next().map(|(i, _)| i);
    require(hits.next().is_none(), CORRUPT)?;
    Ok(index)
}
/// A retry must name its failed predecessor and the same configured channel fingerprint.
pub fn claim_delivery(
    dir: &Path,
    prior: &Value,
    kind: &str,
    attempt: &str,
    fingerprint: &str,
    retry_of: Option<&str>,
    at: &str,
) -> StoreResult<Claim> {
    check(attempt, at)?;
    require(!fingerprint.trim().is_empty(), INVALID)?;
    transaction(dir, |state| {
        let job = completed(state, prior)?;
        let pos = channel(job, kind)?;
        let mut row = json!({
            "job_id":job["id"],"execution_id":execution(job),"execution_seq":seq(job),"event":event(job),
            "parent_job_id":job["parent_job_id"],"flow_id":job["flow_id"],
            "flow_stage":job["flow_stage"],"waiting_stage":job["workflow"]["waiting_stage"],
            "kind":kind,"status":"pending","at":at,"attempts":1,
            "attempt_id":attempt,"target_fingerprint":fingerprint
        });
        if let Some(i) = pos {
            let old = &job["callback_receipts"][i];
            require(
                receipt_matches(job, old) && old["target_fingerprint"] == fingerprint,
                STALE,
            )?;
            if old["attempt_id"] == attempt {
                return Ok(duplicate(old));
            }
            require(
                old["status"] == "failed"
                    && old["outcome_unknown"] != true
                    && retry_of.is_some_and(|a| old["attempt_id"] == a),
                STALE,
            )?;
            let mut history = old
                .get("previous_attempts")
                .cloned()
                .unwrap_or_else(|| json!([]));
            let ids = history.as_array_mut().ok_or(CORRUPT)?;
            require(!ids.iter().any(|id| id == attempt), STALE)?;
            ids.push(old["attempt_id"].clone());
            row["previous_attempts"] = history;
            row["attempts"] = (old["attempts"].as_u64().unwrap_or(1) + 1).into();
            for (key, value) in old.as_object().ok_or(CORRUPT)? {
                if row.get(key).is_none()
                    && !matches!(
                        key.as_str(),
                        "status_code" | "exit_code" | "error" | "outcome_unknown"
                    )
                {
                    row[key] = value.clone();
                }
            }
            job["callback_receipts"][i] = row.clone();
        } else {
            require(retry_of.is_none(), STALE)?;
            rows(job, "callback_receipts")?.push(row.clone());
        }
        validate(job)?;
        Ok(fresh(&row))
    })
}

pub enum Delivery<'a> {
    Delivered,
    Failed(&'a str),
    Unknown,
}
pub fn settle_delivery(
    dir: &Path,
    prior: &Value,
    kind: &str,
    attempt: &str,
    outcome: Delivery<'_>,
    at: &str,
) -> StoreResult<Value> {
    check(attempt, at)?;
    transaction(dir, |state| {
        let job = completed(state, prior)?;
        let pos = channel(job, kind)?.ok_or(STALE)?;
        require(receipt_matches(job, &job["callback_receipts"][pos]), STALE)?;
        let row = &mut job["callback_receipts"][pos];
        require(
            row["attempt_id"] == attempt && row["status"] == "pending",
            STALE,
        )?;
        row["at"] = at.into();
        row["status"] = match outcome {
            Delivery::Delivered => "delivered",
            Delivery::Failed(message) => {
                row["error"] = redact(message, false)
                    .chars()
                    .take(512)
                    .collect::<String>()
                    .into();
                "failed"
            }
            Delivery::Unknown => {
                row["outcome_unknown"] = true.into();
                "unknown"
            }
        }
        .into();
        Ok(Change::Write(row.clone()))
    })
}

fn reinject_key(job: &Value) -> StoreResult<String> {
    require(job["caller_host"] == "dsh", STALE)?;
    let session = text(&job["caller_session_id"])?.trim();
    let seq = seq(job).ok_or(CORRUPT)?;
    let generation = if seq > 1 {
        format!("{seq}:")
    } else {
        String::new()
    };
    let revision = if job["reason"] == "waiting_approval" {
        format!(
            "waiting_approval:{}",
            text(&job["workflow"]["waiting_stage"]).unwrap_or("1")
        )
    } else {
        job["finished_at"]
            .as_str()
            .unwrap_or(text(&job["status"])?)
            .to_owned()
    };
    Ok(format!(
        "{}::{generation}{revision}::{session}",
        text(&job["id"])?
    ))
}
/// Caller has checked dshReportReinject. Queueing is not authorization to call the host.
pub fn queue_reinject(dir: &Path, prior: &Value, report: &str, at: &str) -> StoreResult<Claim> {
    check("queue", at)?;
    transaction(dir, |state| {
        let job = completed(state, prior)?;
        let key = reinject_key(job)?;
        if job["report_reinject"]["key"] == key {
            return Ok(duplicate(&job["report_reinject"]));
        }
        require(
            job["report_reinject"].is_null() || job["report_reinject"]["key"].is_string(),
            CORRUPT,
        )?;
        job["report_reinject"] = json!({
            "key":key,"job_id":job["id"],"target_session":text(&job["caller_session_id"])?.trim(),
            "event":event(job),"status":"pending","report":redact(report,false),"updated_at":at
        });
        Ok(fresh(&job["report_reinject"]))
    })
}
fn reinject(job: &mut Value) -> StoreResult<&mut Value> {
    let row = &job["report_reinject"];
    require(
        row["key"] == reinject_key(job)?
            && row["job_id"] == job["id"]
            && row["target_session"] == text(&job["caller_session_id"])?.trim(),
        STALE,
    )?;
    Ok(&mut job["report_reinject"])
}
pub fn claim_reinject(dir: &Path, prior: &Value, attempt: &str, at: &str) -> StoreResult<Claim> {
    check(attempt, at)?;
    transaction(dir, |state| {
        let row = reinject(completed(state, prior)?)?;
        if row["attempt_id"] == attempt {
            return Ok(duplicate(row));
        }
        require(
            row["status"] == "pending" && row["attempt_id"].is_null(),
            STALE,
        )?;
        row["attempt_id"] = attempt.into();
        row["status"] = "unknown".into();
        row["updated_at"] = at.into();
        row["reason"] = "delivery_unconfirmed".into();
        Ok(fresh(row))
    })
}
pub fn settle_reinject(
    dir: &Path,
    prior: &Value,
    attempt: &str,
    delivered: bool,
    at: &str,
) -> StoreResult<Value> {
    check(attempt, at)?;
    transaction(dir, |state| {
        let row = reinject(completed(state, prior)?)?;
        require(
            row["status"] == "unknown"
                && row["attempt_id"] == attempt
                && row["settled_at"].is_null(),
            STALE,
        )?;
        row["updated_at"] = at.into();
        row["settled_at"] = at.into();
        if delivered {
            row["status"] = "delivered".into();
            row["reason"] = Value::Null;
            row["delivered_at"] = at.into();
        }
        Ok(Change::Write(row.clone()))
    })
}

fn list<'a>(state: &'a Value, key: &str) -> StoreResult<&'a [Value]> {
    if state[key].is_null() {
        return Ok(&[]);
    }
    let items = state[key].as_array().ok_or(CORRUPT)?;
    require(
        items
            .iter()
            .all(|r| r["job_id"].is_string() && r["execution_id"].is_string()),
        CORRUPT,
    )?;
    Ok(items)
}
fn belongs(row: &Value, job: &Value, id: &str) -> bool {
    row["job_id"] == job["id"] && row["execution_id"] == id
}
fn operation(
    state: &Value,
    key: &str,
    job: &Value,
    id: &str,
    op: &str,
) -> StoreResult<Option<usize>> {
    let mut found = list(state, key)?
        .iter()
        .enumerate()
        .filter(|(_, r)| belongs(r, job, id) && r["operation_id"] == op);
    let pos = found.next().map(|(i, _)| i);
    require(found.next().is_none(), CORRUPT)?;
    Ok(pos)
}
fn released(r: &Value) -> bool {
    r["progress"] == "stopped"
        && r["no_effect"] == true
        && r["continued_job_id"].is_null()
        && r["reserved_job_id"].is_null()
}
fn no_successor(state: &Value, job: &Value, child: Option<&str>) -> StoreResult<()> {
    require(
        !state["jobs"].as_array().unwrap().iter().any(|j| {
            j["continued_from"] == job["id"]
                || j["restarted_from"] == job["id"]
                || child.is_some_and(|id| j["id"] == id)
        }),
        STALE,
    )
}
fn source(state: &Value, prior: &Value) -> StoreResult<usize> {
    let i = index(state, prior)?;
    let job = &state["jobs"][i];
    require(
        same_target_execution(job, prior)
            && equal(
                job,
                prior,
                &[
                    "target",
                    "status",
                    "reason",
                    "cancel_requested_at",
                    "caller_host",
                    "caller_session_id",
                    "root_caller",
                    "readonly",
                    "permissions",
                    "conversation_id",
                    "cwd",
                    "model",
                    "effort",
                    "worktree_path",
                    "thread_id",
                    "raw",
                    "branch",
                    "verify_cmd",
                    "timeout",
                    "stall_timeout",
                    "dsh_session_isolated",
                    "worktree_branch",
                    "worktree_name",
                    "worktree_base_commit",
                    "flow_id",
                    "flow_stage",
                    "parent_job_id",
                ],
            ),
        STALE,
    )?;
    Ok(i)
}
pub fn claim_followup(
    dir: &Path,
    prior: &Value,
    op: &str,
    child: &str,
    at: &str,
) -> StoreResult<Claim> {
    check(op, at)?;
    require(valid_id(child), INVALID)?;
    transaction(dir, |state| {
        let job = &state["jobs"][source(state, prior)?];
        let id = execution(job);
        for key in ["pending_followups", "followup_receipts"] {
            if let Some(i) = operation(state, key, job, &id, op)? {
                let row = &state[key][i];
                require(row["child_id"] == child, STALE)?;
                return Ok(duplicate(row));
            }
        }
        require(terminal(&job["status"]) && cleanup_settled(job), STALE)?;
        no_successor(state, job, Some(child))?;
        require(
            !list(state, "pending_followups")?
                .iter()
                .any(|r| belongs(r, job, &id) || r["child_id"] == child),
            STALE,
        )?;
        require(
            !list(state, "steer_receipts")?
                .iter()
                .any(|r| belongs(r, job, &id) && !released(r) && r["progress"] != "injected"),
            STALE,
        )?;
        let row = json!({
            "job_id":job["id"],"execution_id":id,"operation_id":op,"child_id":child,
            "dispatcher_pid":std::process::id(),"created_at":at
        });
        rows(state, "pending_followups")?.push(row.clone());
        Ok(fresh(&row))
    })
}
fn child_of(child: &Value, prior: &Value) -> bool {
    [
        "continued_from",
        "restarted_from",
        "handed_off_from",
        "forked_from",
    ]
    .iter()
    .any(|&key| child[key] == prior["id"])
}
/// Success registers the reserved child in the very same commit. None means proven no launch.
pub fn settle_followup(
    dir: &Path,
    prior: &Value,
    op: &str,
    child: Option<Value>,
) -> StoreResult<Value> {
    transaction(dir, |state| {
        let job = &state["jobs"][source(state, prior)?];
        let i = operation(state, "pending_followups", job, &execution(job), op)?.ok_or(STALE)?;
        let mut row = rows(state, "pending_followups")?.remove(i);
        if state["pending_followups"].as_array().unwrap().is_empty() {
            state.as_object_mut().unwrap().remove("pending_followups");
        }
        if let Some(child) = child {
            require(
                child["id"] == row["child_id"] && child_of(&child, prior),
                STALE,
            )?;
            no_successor(state, prior, None)?;
            insert(dir, state, child)?;
            row["status"] = "registered".into();
        } else {
            row["status"] = "not_started".into();
        }
        rows(state, "followup_receipts")?.push(row.clone());
        Ok(Change::Write(row))
    })
}

fn owner(job: &Value) -> String {
    let root = &job["root_caller"];
    let host = text(&root["host"])
        .or_else(|_| text(&job["caller_host"]))
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let host = match host.as_str() {
        "antigravity" => "agy",
        "codex-cli" | "codex-mcp-client" => "codex",
        "deepseek-harness" => "dsh",
        "claude-code" => "claude",
        "grok-cli" => "grok",
        "__cli__" => "cli",
        s => s,
    };
    let session = text(&root["session_id"])
        .or_else(|_| text(&job["caller_session_id"]))
        .ok()
        .map(str::trim);
    digest(json!([(!host.is_empty()).then_some(host), session]))
}
fn trajectory(dir: &Path) -> StoreResult<&str> {
    dir.file_name().and_then(|s| s.to_str()).ok_or(INVALID)
}
fn cleanup_settled(job: &Value) -> bool {
    job["tree_cleanup"].is_null() || job["tree_cleanup"]["confirmed"] == true
}
fn worker_id(dir: &Path, job: &Value) -> StoreResult<String> {
    Ok(digest(json!([
        trajectory(dir)?,
        execution(job),
        job["pid"],
        job["worker_started_at"],
        job["worker_identity"]["pid"],
        job["worker_identity"]["born"]
    ])))
}
/// The authorized caller supplies a preflight plan. Recheck its source under the trajectory lock.
pub fn claim_steer(
    dir: &Path,
    prior: &Value,
    op: &str,
    method: &str,
    prompt: &str,
    at: &str,
) -> StoreResult<Claim> {
    check(op, at)?;
    require(
        valid_id(text(&prior["id"])?) && !prompt.trim().is_empty() && !op.starts_with('-'),
        INVALID,
    )?;
    let prompt_digest = digest(json!(prompt));
    transaction(dir, |state| {
        let job = &state["jobs"][index(state, prior)?];
        let id = execution(job);
        if let Some(i) = operation(state, "steer_receipts", job, &id, op)? {
            let r = &state["steer_receipts"][i];
            require(
                r["owner_id"] == owner(job)
                    && r["trajectory_id"] == trajectory(dir)?
                    && r["prompt_digest"] == prompt_digest
                    && r["method"] == method,
                STALE,
            )?;
            return Ok(duplicate(r));
        }
        source(state, prior)?;
        require(
            job["target"] != "flow"
                && ["workflow", "workflow_task", "flow_id", "flow_stage"]
                    .iter()
                    .all(|&k| job[k].is_null()),
            STALE,
        )?;
        let running = job["status"] == "running";
        require(
            if running {
                matches!(method, "native" | "cancel_continue")
                    && job["pid"].is_u64()
                    && job["worker_started_at"].is_string()
                    && job["cancel_requested_at"].is_null()
                    && !dir
                        .join("jobs")
                        .join(format!("{}.spec.json.cancel", text(&job["id"])?))
                        .try_exists()
                        .map_err(super::io_error)?
            } else {
                method == "continue" && terminal(&job["status"]) && cleanup_settled(job)
            },
            STALE,
        )?;
        no_successor(state, job, None)?;
        require(
            !list(state, "pending_followups")?
                .iter()
                .any(|r| belongs(r, job, &id)),
            STALE,
        )?;
        require(
            !list(state, "steer_receipts")?
                .iter()
                .any(|r| belongs(r, job, &id) && !released(r)),
            STALE,
        )?;
        let row = json!({
            "trajectory_id":trajectory(dir)?,"job_id":job["id"],"execution_id":id,
            "operation_id":op,"owner_id":owner(job),"dispatcher_pid":std::process::id(),
            "dispatcher_started_at":at,"worker_id":worker_id(dir,job)?,"prompt_digest":prompt_digest,
            "method":method,"progress":"registered","updated_at":at,"reason":null,"continued_job_id":null
        });
        rows(state, "steer_receipts")?.push(row.clone());
        Ok(fresh(&row))
    })
}
pub enum Steer<'a> {
    WaitingExit,
    Verifying,
    Reserve(&'a str),
    Continued(Value),
    Injected,
    NoEffect,
    Unknown,
}
pub fn settle_steer(
    dir: &Path,
    prior: &Value,
    op: &str,
    outcome: Steer<'_>,
    at: &str,
) -> StoreResult<Value> {
    check(op, at)?;
    transaction(dir, |state| {
        let job = &state["jobs"][index(state, prior)?];
        let i = operation(state, "steer_receipts", job, &execution(job), op)?.ok_or(STALE)?;
        let mut row = state["steer_receipts"][i].clone();
        require(
            same_worker(job, prior)
                && row["owner_id"] == owner(job)
                && row["owner_id"] == owner(prior)
                && row["trajectory_id"] == trajectory(dir)?
                && row["worker_id"] == worker_id(dir, job)?,
            STALE,
        )?;
        let phase = text(&row["progress"])?;
        let method = text(&row["method"])?;
        require(
            matches!(phase, "registered" | "waiting_exit" | "verifying"),
            STALE,
        )?;
        let reserved = !row["reserved_job_id"].is_null();
        let next = match outcome {
            Steer::WaitingExit if phase == "registered" && method == "cancel_continue" => {
                "waiting_exit"
            }
            Steer::Verifying
                if (phase == "registered" && method == "continue") || phase == "waiting_exit" =>
            {
                "verifying"
            }
            Steer::Injected if phase == "registered" && method == "native" => "injected",
            Steer::NoEffect if !reserved => {
                row["no_effect"] = true.into();
                "stopped"
            }
            Steer::Unknown => "unknown",
            Steer::Reserve(child) if phase == "verifying" && !reserved => {
                source(state, prior)?;
                require(
                    valid_id(child) && terminal(&job["status"]) && cleanup_settled(job),
                    STALE,
                )?;
                no_successor(state, job, Some(child))?;
                require(
                    !list(state, "pending_followups")?
                        .iter()
                        .any(|r| r["child_id"] == child)
                        && !list(state, "steer_receipts")?
                            .iter()
                            .any(|r| r["reserved_job_id"] == child),
                    STALE,
                )?;
                row["reserved_job_id"] = child.into();
                "verifying"
            }
            Steer::Continued(child) if phase == "verifying" && reserved => {
                source(state, prior)?;
                require(
                    row["reserved_job_id"] == child["id"]
                        && child["continued_from"] == job["id"]
                        && terminal(&job["status"]),
                    STALE,
                )?;
                no_successor(state, job, None)?;
                row["continued_job_id"] = child["id"].clone();
                state["steer_receipts"][i]
                    .as_object_mut()
                    .ok_or(CORRUPT)?
                    .remove("reserved_job_id");
                insert(dir, state, child)?;
                "continued"
            }
            _ => return Err(STALE),
        };
        row["progress"] = next.into();
        row["updated_at"] = at.into();
        state["steer_receipts"][i] = row.clone();
        Ok(Change::Write(row))
    })
}

fn checkpoint_key(job: &Value) -> String {
    digest(json!([
        job["workflow"],
        job["pid"],
        job["worker_started_at"],
        job["worker_identity"],
        job["permissions"],
        job["readonly"],
        owner(job)
    ]))
}
pub fn claim_checkpoint(dir: &Path, prior: &Value, op: &str, at: &str) -> StoreResult<Claim> {
    check(op, at)?;
    transaction(dir, |state| {
        let job = &state["jobs"][index(state, prior)?];
        let id = execution(job);
        if let Some(i) = operation(state, "checkpoint_receipts", job, &id, op)? {
            return Ok(duplicate(&state["checkpoint_receipts"][i]));
        }
        source(state, prior)?;
        require(
            job["target"] == "flow"
                && job["status"] == "running"
                && job["workflow"] == prior["workflow"],
            STALE,
        )?;
        let key = checkpoint_key(job);
        require(
            !list(state, "checkpoint_receipts")?
                .iter()
                .any(|r| belongs(r, job, &id) && r["status"] == "pending" && r["snapshot"] == key),
            STALE,
        )?;
        let row = json!({"job_id":job["id"],"execution_id":id,"operation_id":op,"status":"pending","snapshot":key,"at":at});
        rows(state, "checkpoint_receipts")?.push(row.clone());
        Ok(fresh(&row))
    })
}

// Preserve opaque stage/task extensions. Approval, resume ownership and generation cannot
// be silently changed by an older worker's checkpoint.
fn merge_checkpoint(wf: &mut Value, patch: &Value) -> StoreResult<()> {
    let initial = wf.is_null();
    if initial {
        *wf = json!({});
    }
    for (k, v) in patch.as_object().ok_or(INVALID)? {
        match k.as_str() {
            "resume_claim_token" | "resume_claimed_at" => require(wf[k] == *v, STALE)?,
            "version" | "definition_hash" if !initial => require(wf[k] == *v, STALE)?,
            "execution_seq" => require(v.as_u64() == Some(wf[k].as_u64().unwrap_or(1)), STALE)?,
            "stages" if !initial => {
                let stages = rows(wf, k)?;
                for update in v.as_array().ok_or(INVALID)? {
                    let key = text(&update["key"])?;
                    let stage = stages.iter_mut().find(|r| r["key"] == key).ok_or(STALE)?;
                    for field in ["approved_at", "approved_via"] {
                        require(
                            update.get(field).is_none_or(|val| *val == stage[field]),
                            STALE,
                        )?;
                    }
                    stage
                        .as_object_mut()
                        .ok_or(CORRUPT)?
                        .extend(update.as_object().unwrap().clone());
                }
            }
            "tasks" if !initial => {
                for (slot, update) in v.as_object().ok_or(INVALID)? {
                    let task = wf[k]
                        .get_mut(slot)
                        .and_then(Value::as_object_mut)
                        .ok_or(STALE)?;
                    task.extend(update.as_object().ok_or(INVALID)?.clone());
                }
            }
            _ => wf[k] = v.clone(),
        }
    }
    Ok(())
}
pub fn store_checkpoint(dir: &Path, prior: &Value, op: &str, patch: &Value) -> StoreResult<Value> {
    transaction(dir, |state| {
        let i = source(state, prior)?;
        let job = &state["jobs"][i];
        let pos =
            operation(state, "checkpoint_receipts", job, &execution(job), op)?.ok_or(STALE)?;
        let receipt = &state["checkpoint_receipts"][pos];
        require(
            job["target"] == "flow"
                && job["status"] == "running"
                && job["workflow"] == prior["workflow"]
                && receipt["status"] == "pending"
                && receipt["snapshot"] == checkpoint_key(job),
            STALE,
        )?;
        let job = &mut state["jobs"][i];
        merge_checkpoint(&mut job["workflow"], patch)?;
        validate(job)?;
        let saved = job["workflow"].clone();
        state["checkpoint_receipts"][pos]["status"] = "stored".into();
        Ok(Change::Write(saved))
    })
}
