//! Re-read both the user-visible evidence and the original state before admitting any recovery.
use super::{Control, board, fail, home, text, timestamp, trajectory};
use braid_core::{dispatch, reader::state};
use serde_json::{Value, json};

type Rejection = (u16, Value);

pub(super) fn required(action: &str) -> bool {
    matches!(
        action,
        "continue"
            | "restart"
            | "cancel"
            | "callback:retry"
            | "handoff"
            | "fork"
            | "flow:approve"
            | "flow:cancel"
            | "flow:rerun"
    )
}

fn reject(reason: &str) -> Rejection {
    (
        409,
        json!({"ok":false,"reason":reason,"error":format!("Recovery unavailable: {reason}. Refresh the evidence.")}),
    )
}

fn stale() -> Rejection {
    reject("stale_snapshot")
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn check_action(ctx: &Control, detail: &Value) -> Result<(), Rejection> {
    let action = ctx.action.as_str();
    let p = &ctx.payload;
    let job = &detail["job"];
    let evidence = &detail["recovery"];
    if job["recovery"]["revision"] != p["recoveryRevision"] || !evidence["actions"].is_object() {
        return Err(stale());
    }
    let blocked = evidence["blocked"].as_str();
    if action == "cancel" && p["reconcileOnly"] == true {
        if evidence["can_reconcile"] != true {
            return Err(reject(blocked.unwrap_or("worker_unverified")));
        }
    } else if let Some(reason) = blocked.or_else(|| evidence["actions"][action].as_str()) {
        return Err(reject(reason));
    }
    match action {
        "callback:retry" => {
            let kind = if text(&p["kind"]).is_empty() {
                &p["callbackKind"]
            } else {
                &p["kind"]
            };
            let receipt = list(&detail["callback_receipts"])
                .iter()
                .find(|r| r["kind"] == *kind)
                .unwrap_or(&Value::Null);
            if !text(&p["attemptId"]).is_empty() && receipt["attempt_id"] != p["attemptId"] {
                return Err(stale());
            }
            if receipt["status"] == "failed"
                && receipt["outcome_unknown"] != true
                && !list(&evidence["retryable_channels"]).contains(kind)
            {
                return Err(reject("channel_unavailable"));
            }
        }
        "flow:approve" => {
            let approvals = list(&detail["workflow_approval_evidence"]["approvals"]);
            let keys: Vec<_> = approvals
                .iter()
                .map(|a| text(&a["waiting_stage"]["key"]))
                .collect();
            let key = text(&p["stageKey"]);
            if key.is_empty() {
                return Err(fail(400, format!("Specify stageKey: {}", keys.join(", "))));
            }
            if text(&p["approvalRevision"]).is_empty()
                || p["approvalRevision"] != evidence["approval_revision"]
                || list(&evidence["blocked_stages"]).contains(&p["stageKey"])
                || !keys.contains(&key)
            {
                return Err(reject("approval_changed"));
            }
        }
        "continue" | "restart" | "handoff" | "fork" => {
            if (job["readonly"] == true && p.get("readonly").is_some() && p["readonly"] != true)
                || (!p["permissions"].is_null() && p["permissions"] != job["permissions"])
                || !p["explicitConfigPath"].is_null()
                || !p["config"].is_null()
            {
                return Err(reject("permission_denied"));
            }
            if matches!(text(&job["status"]), "running" | "queued") {
                return Err(reject("still_running"));
            }
        }
        _ => (),
    }
    Ok(())
}

pub(super) fn authorize(ctx: &mut Control) -> Result<(), Rejection> {
    let id = ctx.id();
    let fields = ["trajectoryId", "executionId", "recoveryRevision"];
    if id.is_empty() || fields.iter().any(|&k| text(&ctx.payload[k]).is_empty()) {
        return Err(stale());
    }
    let dir = trajectory(&ctx.workspace);
    if dir.file_name().and_then(|s| s.to_str()) != ctx.payload["trajectoryId"].as_str()
        || ctx.pinned.as_ref().is_some_and(|d| d != &dir)
    {
        return Err(reject("workspace_mismatch"));
    }
    // detail() forces a full snapshot on non-detail actions (ignore caller timeline offsets).
    let detail = board::detail(ctx).map_err(|_| stale())?;
    check_action(ctx, &detail)?;
    let state = state::load_state(&dir).map_err(|_| reject("state_unavailable"))?;
    let mut matches = list(&state["jobs"]).iter().filter(|j| j["id"] == id);
    let expected = matches.next().ok_or_else(stale)?;
    if matches.next().is_some() {
        return Err(stale());
    }
    let facts = json!({"host":"agy","sessionId":ctx.session,"global":ctx.session.is_none()});
    let mut scope = dispatch::Scope::new(&home(), &ctx.workspace, &timestamp(), facts)
        .map_err(|_| reject("state_unavailable"))?;
    scope.entry = dispatch::Entry::Control;
    let selected=dispatch::recovery_selection(&scope,id).map_err(|err| {
        if err.category==braid_core::ErrorCategory::Unauthorized {(403,json!({"ok":false,"reason":"unauthorized","error":"Control action rejected: unauthorized."}))} else {stale()}
    })?;
    if selected["id"] != id || fields.iter().any(|&k| selected[k] != ctx.payload[k]) {
        return Err(stale());
    }
    ctx.expected = Some(expected.clone());
    ctx.pinned = (!ctx.action.starts_with("flow:")).then_some(dir);
    Ok(())
}
