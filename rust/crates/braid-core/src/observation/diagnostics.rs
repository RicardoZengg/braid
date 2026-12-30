use super::time::{duration, seconds};
use super::{array, copy_fields, has_current_result, nonempty, status, text, truthy};
use serde_json::{Value, json};

pub fn failure_certainty(job: &Value, reason: &str) -> &'static str {
    if reason == "launch_error"
        || truthy(&job["readonly"])
        || (!truthy(&job["target_pid"])
            && !truthy(&job["execution_started_at"])
            && array(&job["workspace_delta"]).is_empty())
    {
        "definite"
    } else {
        "unknown"
    }
}

pub(super) const CEILING: i64 = 7_200_000;

fn suggested_timeout(job: &Value) -> (Option<String>, bool) {
    if job["reason"] == "response_timeout"
        || text(&job["timeout"]).trim().eq_ignore_ascii_case("none")
    {
        return (None, false);
    }
    let prev =
        duration(&job["timeout"]).unwrap_or(if job["target"] == "flow" { CEILING } else { 0 });
    if prev <= 0 {
        return (None, false);
    }
    let next = prev.saturating_mul(2).min(CEILING);
    let suggested = if next % 60_000 == 0 {
        format!("{}m", next / 60_000)
    } else {
        format!("{}s", seconds(next))
    };
    (Some(suggested), next <= prev)
}

/// Human guidance from job-diagnostics. Not the evidence required for a launch.
pub fn recovery_hint(job: &Value) -> Value {
    let id = text(&job["id"]);
    let flow = job["target"] == "flow";
    let timeout = matches!(text(&job["reason"]), "hard_timeout" | "response_timeout");
    let (suggested, ceiling) = if timeout {
        suggested_timeout(job)
    } else {
        (None, false)
    };
    let suffix = suggested
        .as_ref()
        .map(|s| format!(" --timeout {s}"))
        .unwrap_or_default();
    let mut out = json!({"continue":null,"restart":null});
    if timeout {
        out["suggested_timeout"] = json!(suggested);
        out["at_timeout_ceiling"] = json!(ceiling);
        out["requires_user_confirmation"] = json!(true);
    }
    if flow {
        let raw = nonempty(&job["flow_specifier"])
            .or_else(|| nonempty(&job["model"]))
            .unwrap_or("<flow-name>");
        let name = if raw.contains(char::is_whitespace) {
            json!(raw).to_string()
        } else {
            raw.to_owned()
        };
        out["inspect"] = json!(format!(
            "git status --short; git diff; braid flow trace {id}"
        ));
        out["rerun"] = json!(format!("braid flow {name}{suffix} --prompt \"...\""));
        if timeout {
            out["note"] = json!(match suggested {
                None => format!(
                    "Flow stopped on a native timeout; inspect `braid flow trace {id}` \
                    and the log before rerunning."
                ),
                Some(_) if ceiling => format!(
                    "Flow hit the 120m ceiling; inspect `braid flow trace \
                    {id}` and split the flow instead of extending it."
                ),
                Some(s) => format!(
                    "Flow timed out; inspect workspace changes and \
                    `braid flow trace {id}` before rerunning with a larger timeout \
                    (suggested: {s})."
                ),
            });
        } else if job["reason"] == "blocked" {
            out["inspect"] = json!(format!("braid result {id}; braid flow trace {id}"));
            if job["workflow"]["gate_blocked"]["reason"] == "missing" {
                out["continue"] = json!(format!("braid flow resume {id}"));
                out["note"] =
                    json!("Resume the flow after the missing verification evidence is recorded.");
            } else {
                out["note"] = json!(
                    "Inspect the blocker report and resolve the blocker before \
                    rerunning the flow."
                );
            }
        }
        return out;
    }
    let conv = truthy(&job["conversation_id"]);
    if conv {
        out["continue"] = json!(format!(
            "braid continue --id {id}{suffix} \
            --prompt \"Continue after inspecting partial workspace changes\""
        ));
    }
    out["restart"] = json!(format!("braid restart {id}{suffix}"));
    out["inspect"] = json!("git status --short; git diff");
    if timeout {
        out["inspect"] = json!("git status --short; git diff; git diff --cached");
        let mut note = match suggested {
            None => {
                "The target reported its own timeout, not a Braid wall-clock deadline; inspect \
                the driver output, the log and the network before adding time."
                    .to_owned()
            }
            Some(s) if conv => format!(
                "Ask the user whether to continue with a larger timeout \
                (suggested: {s}) or inspect the workspace first."
            ),
            Some(_) => {
                "No conversation ID is available yet. Inspect workspace changes and ask the \
                user before restarting."
                    .to_owned()
            }
        };
        if ceiling {
            note += " Already at the 120m ceiling: split the task, or pass `--timeout none` \
            to drop the wall clock.";
        }
        out["note"] = json!(note);
    }
    out
}

pub(super) fn log_info(out: &mut Value, f: &Value) {
    out["log_bytes"] = f["log_bytes"].clone();
    out["log_state"] = json!(match f["log_bytes"].as_u64() {
        None => "missing",
        Some(0) => "empty",
        _ => "present",
    });
}

pub fn diagnostic_packet(job: &Value, f: &Value) -> Value {
    let view = status::inspected(job, f);
    let mut out = status::monitor(&view);
    out["job_id"] = job["id"].clone();
    out["status"] = view["status"].clone();
    out["readonly"] = json!(truthy(&job["readonly"]));
    out["cwd"] = if truthy(&job["cwd"]) {
        job["cwd"].clone()
    } else {
        f["cwd"].clone()
    };
    copy_fields(&mut out, job, &["target", "started_at", "pid", "log_file"]);
    for k in [
        "finished_at",
        "worker_started_at",
        "target_pid",
        "events_file",
        "conversation_id",
        "model",
        "effort",
    ] {
        out[k] = if truthy(&job[k]) {
            job[k].clone()
        } else {
            Value::Null
        };
    }
    log_info(&mut out, f);
    out["result_exists"] = json!(has_current_result(job, f));
    if !matches!(text(&view["status"]), "done" | "running") {
        out["failure_certainty"] = json!(failure_certainty(job, text(&job["reason"])));
    }
    if truthy(&job["native"]) {
        out["native"] = job["native"].clone();
    }
    out["recovery"] = recovery_hint(job);
    out
}
