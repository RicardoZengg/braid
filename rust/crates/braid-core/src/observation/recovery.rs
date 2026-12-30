use super::{
    array, callback_retry_reason, copy_fields,
    diagnostics::CEILING,
    nonempty, status, text,
    time::{duration, epoch},
    truthy,
};
use serde_json::{Value, json};

fn spec_matches(j: &Value, spec: &Value) -> bool {
    nonempty(&spec["prompt"]).is_some()
        && [
            "id",
            "target",
            "permissions",
            "readonly",
            "cwd",
            "worktree_path",
            "worktree_branch",
            "model",
            "effort",
        ]
        .iter()
        .all(|k| j.get(k) == spec.get(k))
}

fn cleanup_pending(j: &Value) -> bool {
    !j["tree_cleanup"].is_null() && j["tree_cleanup"]["confirmed"] != true
}

fn exited(j: &Value, f: &Value) -> bool {
    let pid = &j["target_pid"];
    let bad_target = if pid.is_null() {
        (truthy(&j["execution_started_at"]) && j["reason"] != "launch_error")
            || truthy(&j["target_identity"])
    } else {
        pid.as_u64()
            .is_none_or(|p| p <= 1 || p > crate::MAX_JS_SAFE_INTEGER)
            || (!j["target_identity"].is_null() && j["target_identity"]["pid"] != *pid)
    };
    if bad_target
        || !status::terminal(&j["status"])
        || cleanup_pending(j)
        || (!j["worker_identity"].is_null() && j["worker_identity"]["pid"] != j["pid"])
        || j["reason"] == "incomplete_teardown"
    {
        return false;
    }
    (j["tree_cleanup"]["confirmed"] == true && j["worker_check"]["state"] == "reused")
        || (j["status"] == "done" && !truthy(&j["cancel_requested_at"]))
        || (status::gone(&status::worker(j, f))
            && (pid.is_null() || status::gone(&f["target_check"])))
}

fn launch_barrier(j: &Value, f: &Value) -> Option<&'static str> {
    if !truthy(&j["cwd"]) || f["workspace_match"] != true {
        return Some("workspace_mismatch");
    }
    if f["state_unavailable"] == true {
        return Some("state_unavailable");
    }
    if !exited(j, f) {
        return Some("exit_unverified");
    }
    if array(&f["descendants"])
        .iter()
        .any(|child| !exited(&child["job"], child))
    {
        return Some("descendant_pending");
    }
    if j["reason"] == "waiting_approval" {
        return Some("waiting_approval");
    }
    let target = text(&j["target"]);
    let caps = &f["capabilities"];
    if !caps.is_object() || target != target.to_lowercase() {
        return Some("unsupported_target");
    }
    let config = &f["config"];
    if !config.is_object() {
        return Some("config_unavailable");
    }
    if config["agents"][target]["enabled"] == false {
        return Some("target_disabled");
    }
    if f["binary_available"] != true {
        return Some("binary_unavailable");
    }
    let model = text(&j["model"]);
    if (!j["model"].is_null()
        && (model.is_empty()
            || model.starts_with('-')
            || model.contains(char::is_whitespace)
            || model.contains('\0')))
        || (!j["effort"].is_null() && !array(&caps["efforts"]).contains(&j["effort"]))
    {
        return Some("invalid_model");
    }
    let permissions = match text(&config["defaults"][target]["permissions"]) {
        v @ ("restricted" | "unrestricted") => v,
        _ => text(&config["permissions"]),
    };
    if !matches!(text(&j["permissions"]), "restricted" | "unrestricted")
        || !j["readonly"].is_boolean()
        || (j["readonly"] == true && caps["readonly"] != true)
        || (j["permissions"] == "restricted" && caps["supportsSandbox"] != true)
        || (j["readonly"] == false && f["readonly"] == true)
        || (j["permissions"] == "unrestricted"
            && (f["restricted"] == true || permissions == "restricted"))
    {
        return Some("permission_denied");
    }
    if !j["timeout"].is_null()
        && !text(&j["timeout"]).trim().eq_ignore_ascii_case("none")
        && duration(&j["timeout"]).is_none_or(|ms| !(1..=CEILING).contains(&ms))
    {
        return Some("invalid_timeout");
    }
    if f["cwd_available"] != true {
        return Some("cwd_unavailable");
    }
    if ["worktree_path", "worktree_branch", "worktree_name"]
        .iter()
        .any(|&k| truthy(&j[k]))
        && f["worktree_match"] != true
    {
        return Some("worktree_mismatch");
    }
    if truthy(&j["branch"]) && j["branch"] != f["branch"] {
        return Some("branch_changed");
    }
    if epoch(&j["started_at"]).is_none() {
        return Some("execution_unknown");
    }
    if f["operation_busy"] == true {
        return Some("operation_busy");
    }
    if f["successor_exists"] == true {
        return Some("successor_exists");
    }
    if f["session_busy"] == true {
        return Some("session_busy");
    }
    if caps["supportsResume"] != true {
        return Some("resume_unsupported");
    }
    let s = text(&j["conversation_id"]);
    if s.is_empty()
        || s.len() > 160
        || s == "."
        || s.contains("..")
        || s.starts_with('-')
        || !s
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:@-".contains(&c))
        || (target == "dsh"
            && !j["dsh_session_isolated"].is_boolean()
            && f["dsh_ambiguous"] == true)
    {
        return Some("missing_session");
    }
    None
}

/// Recovery Center evidence. `actions` lists *denials*; consumers must also check global
/// `blocked`, liveness and channel evidence. An absent denial is not a dispatch ticket.
pub fn recovery_evidence(j: &Value, f: &Value) -> Value {
    let view = status::inspected(j, f);
    let state = text(&view["worker_check"]["state"]);
    let running = j["status"] == "running";
    let live = view["status"] == "running";
    let reused = running && state == "reused";
    let scope = nonempty(&f["scope"]).or_else(|| {
        f.get("expected_revision")
            .filter(|r| !truthy(r) || **r != f["revision"])
            .map(|_| "stale_snapshot")
    });
    let blocked = scope.or(if reused {
        Some("pid_reused")
    } else if state == "unknown"
        || (!live && cleanup_pending(j))
        || view["reason"] == "incomplete_teardown"
    {
        Some("worker_unverified")
    } else {
        None
    });
    let spec = spec_matches(j, &f["spec"]);
    let can_reconcile = scope.is_none()
        && ((running && matches!(state, "reused" | "exited"))
            || (!running && j["tree_cleanup"]["confirmed"] == false));
    let mut actions = json!({});
    let cancel = if reused {
        Some("pid_reused")
    } else if state != "matched" || !live {
        Some("worker_unverified")
    } else if truthy(&j["cancel_requested_at"]) {
        Some("cancel_pending")
    } else if !truthy(&j["spec_file"]) {
        Some("cancel_unavailable")
    } else {
        None
    };
    if let Some(c) = cancel {
        actions["cancel"] = json!(c);
    }
    if !spec {
        actions["restart"] = json!("missing_spec");
    }
    let callbacks = array(&j["callback_receipts"])
        .iter()
        .filter(|r| status::current(j, r));
    let report = &j["report_reinject"];
    let delivery = !live
        && (callbacks.clone().any(|r| r["status"] != "delivered")
            || (status::current(j, report)
                && truthy(&report["status"])
                && report["status"] != "delivered"));
    let mut channels = vec![];
    if blocked.is_none()
        && delivery
        && truthy(&j["cwd"])
        && callbacks
            .clone()
            .any(|r| r["status"] == "failed" && !truthy(&r["outcome_unknown"]))
    {
        if f["config_unavailable"] == true {
            actions["callback:retry"] = json!("config_unavailable");
        } else if f["workspace_match"] == true {
            for r in callbacks {
                let kind = text(&r["kind"]);
                if callback_retry_reason(j, &f["callbacks"], kind, None).is_none() {
                    channels.push(kind);
                }
            }
        }
    }
    let limited = truthy(&j["routing_failure"])
        || matches!(
            text(&view["reason"]).to_lowercase().as_str(),
            "rate_limit"
                | "rate_limited"
                | "no_candidate"
                | "no_candidates"
                | "session_budget_exhausted"
                | "channel_in_cooldown"
                | "quota_exceeded"
                | "429"
        );
    let barrier = if ["workflow", "flow_id", "workflow_task", "flow_stage"]
        .iter()
        .any(|&k| truthy(&j[k]))
        || j["target"] == "flow"
    {
        Some("flow_managed")
    } else if !live && limited {
        Some("routing")
    } else if live || blocked.is_some() {
        None
    } else {
        if view["status"] == "done" && delivery {
            actions["restart"] = json!("delivery");
        }
        launch_barrier(j, f)
    };
    if let Some(reason) = barrier {
        if matches!(reason, "missing_session" | "resume_unsupported") {
            actions["continue"] = json!(reason);
        } else {
            for k in ["restart", "continue", "handoff", "fork"] {
                actions[k] = json!(reason);
            }
        }
    }
    let stages: Vec<_> = array(&f["approvals"])
        .iter()
        .filter(|a| truthy(&a["verify_gate_blocked"]))
        .map(|a| &a["waiting_stage"]["key"])
        .collect();
    let descendants: Vec<_> = array(&f["descendants"])
        .iter()
        .map(|c| {
            let child = &c["job"];
            json!({"id":child["id"],"status":child["status"],
            "cleanup":child["tree_cleanup"]["confirmed"]})
        })
        .collect();
    let mut out = json!({"checked_at":f["observed_at"],"blocked":blocked,"actions":actions,
        "retryable_channels":channels,"can_reconcile":can_reconcile,"spec_available":spec,
        "approval_revision":f["approval_revision"],"blocked_stages":stages,
        "descendants":descendants});
    if let Some(pid) = j.get("pid") {
        out["worker_pid"] = pid.clone();
    }
    if let Some(born) = j["worker_identity"].get("born") {
        out["worker_born"] = born.clone();
    }
    if let Some(tree) = j.get("tree_cleanup") {
        let mut item = if tree.is_null() {
            Value::Null
        } else {
            json!({})
        };
        copy_fields(&mut item, tree, &["confirmed", "reason"]);
        out["tree_cleanup"] = item;
    }
    out
}
