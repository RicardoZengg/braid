//! Terminal notifications. Claim before network/process I/O; never resend a lost acknowledgement.

use super::{http_agent, redact, time::epoch};
use crate::worker::{config_paths, sha256, timestamp};
use braid_core::{
    EffectState, ErrorCategory,
    dispatch::{CallbackRequest, CallbackResult, Scope, dispatch_callback},
    lifecycle::job_exit_code,
    lock::update_trajectory_state,
    reader::{
        policy::load_effective_config, state::same_worker, workspace::workspace_trajectory_dir,
    },
};
use serde_json::{Value, json};
use std::{path::Path, thread, time::Duration};

#[must_use]
pub fn resolve_callback_event_name(job: &Value) -> Option<&'static str> {
    match job["status"].as_str() {
        Some("attention")
            if job["reason"] == "waiting_approval"
                || job["workflow"]["phase"] == "waiting_approval" =>
        {
            Some("waiting_approval")
        }
        Some("attention") => Some("attention"),
        Some("done") => Some("done"),
        Some("crashed") => Some("crashed"),
        Some("canceled") => Some("canceled"),
        Some("running") => Some("running"),
        Some("queued") => Some("queued"),
        Some("error" | "") | None => Some("error"),
        _ => None,
    }
}

#[must_use]
pub fn callback_target_fingerprint(kind: &str, target: &str, webhook_idempotent: bool) -> String {
    let mut bytes = format!("{kind}\0{target}");
    if kind == "webhook" {
        bytes.push('\0');
        bytes.push(if webhook_idempotent { '1' } else { '0' });
    }
    sha256(bytes.as_bytes())
}

// A warning is part of the agent's answer; only machine-generated evidence is omitted.
fn summary(body: &str) -> String {
    let mut offset = 0;
    for line in body.split_inclusive('\n') {
        let tail = &body[offset + line.len()..];
        if line.trim_end_matches(['\r', '\n']) == "---"
            && (tail.starts_with("[braid workspace delta]")
                || tail.starts_with("[braid verification:")
                || tail.starts_with("[braid flow profile:"))
        {
            break;
        }
        offset += line.len();
    }
    redact(body[..offset].trim()).chars().take(500).collect()
}

fn nullable(value: &Value) -> &Value {
    if value == "" || value == false || value == 0 {
        &Value::Null
    } else {
        value
    }
}

fn identity(job: &Value) -> Value {
    json!({
        "event": resolve_callback_event_name(job), "job_id": nullable(&job["id"]),
        "execution_seq": job["workflow"]["execution_seq"].as_u64().unwrap_or(1),
        "parent_job_id": nullable(&job["parent_job_id"]), "flow_id": nullable(&job["flow_id"]),
        "flow_stage": nullable(&job["flow_stage"]), "waiting_stage": nullable(&job["workflow"]["waiting_stage"]),
    })
}

#[must_use]
pub fn build_callback_payload(job: &Value, _root: &Path, result_text: &str) -> Value {
    let mut body = identity(job);
    for key in [
        "target",
        "model",
        "effort",
        "status",
        "reason",
        "failure_certainty",
        "started_at",
        "finished_at",
        "result_file",
    ] {
        body[key] = nullable(&job[key]).clone();
    }
    let code = job_exit_code(job["status"].as_str().unwrap_or_default());
    body["exit_code"] = json!((code != 1).then_some(code));
    body["warnings"] = json!(!nullable(&job["warnings"]).is_null());
    body["verification"] = Value::Null;
    if let Some(verification) = job["verification"].as_object() {
        let mut verified = json!({});
        for key in ["ok", "exit_code", "timed_out", "duration_ms", "verified_at"] {
            if let Some(value) = verification.get(key) {
                verified[key] = value.clone();
            }
        }
        body["verification"] = verified;
    }
    body["elapsed_seconds"] = json!(epoch(&job["started_at"]).and_then(|start| {
        let end = epoch(&job["finished_at"]).or_else(|| epoch(&json!(timestamp())))?;
        let tenths = ((end - start).max(0) + 50) / 100;
        Some(if tenths % 10 == 0 {
            json!(tenths / 10)
        } else {
            json!(tenths as f64 / 10.)
        })
    }));
    body["workspace"] = nullable(&job["cwd"]).clone();
    body["workspace_delta_count"] = job["workspace_delta"].as_array().map_or(0, Vec::len).into();
    body["summary"] = summary(result_text).into();
    body
}

fn attempt_id() -> Option<String> {
    let mut bytes = [0; 16];
    rustls_rustcrypto::provider()
        .secure_random
        .fill(&mut bytes)
        .ok()?;
    bytes[6] = (bytes[6] & 15) | 0x40;
    bytes[8] = (bytes[8] & 63) | 0x80;
    let hex = format!("{:032x}", u128::from_be_bytes(bytes));
    Some(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

fn bounded_error(raw: &str) -> String {
    let text = redact(raw.trim());
    String::from_utf8_lossy(&text.as_bytes()[..text.len().min(512)])
        .trim()
        .to_owned()
}

fn run_command(req: &CallbackRequest<'_>) -> (CallbackResult, Option<String>) {
    use braid_core::worker::{Ask, Stop, run_ask};
    let execute = || {
        let (mut spec, _cleanup) = crate::win_shell::shell_spec(req.target, &std::env::temp_dir())?;
        for (name, key) in [
            ("BRAID_CALLBACK_EVENT", "event"),
            ("BRAID_JOB_ID", "job_id"),
            ("BRAID_JOB_STATUS", "status"),
            ("BRAID_JOB_TARGET", "target"),
        ] {
            spec.env_overrides.insert(
                name.into(),
                req.payload[key].as_str().unwrap_or_default().into(),
            );
        }
        run_ask(Ask {
            spec,
            readonly: true,
            input: Some(format!("{}\n", req.payload).into_bytes()),
            timeout: Some(&format!("{}ms", req.timeout_ms)),
        })
    };
    let output = match execute() {
        Ok(output) => output,
        Err(err) => {
            return (
                CallbackResult::NotStarted,
                Some(bounded_error(&err.to_string())),
            );
        }
    };
    let execution = output.execution;
    if execution.stop == Some(Stop::HardTimeout) {
        return (CallbackResult::Unknown, Some("timeout".into()));
    }
    if execution.stop.is_none() && execution.cleanup.confirmed && execution.exit_code == Some(0) {
        return (CallbackResult::Exit(0), None);
    }
    let error = bounded_error(&String::from_utf8_lossy(&output.stderr));
    match execution
        .exit_code
        .filter(|&code| code != 0 && execution.stop.is_none())
    {
        Some(code) => (
            CallbackResult::Exit(code),
            (!error.is_empty()).then_some(error),
        ),
        None => (
            CallbackResult::Unknown,
            Some(if error.is_empty() {
                "command_failed".into()
            } else {
                error
            }),
        ),
    }
}

fn send(req: &CallbackRequest<'_>) -> (CallbackResult, Option<String>) {
    if req.kind == "command" {
        return run_command(req);
    }
    let agent = http_agent(Duration::from_millis(req.timeout_ms));
    let mut request = agent
        .post(req.target)
        .header("Content-Type", "application/json")
        .header("User-Agent", "braid-callback");
    if let Some(key) = &req.idempotency_key {
        request = request.header("Idempotency-Key", key.as_str());
    }
    match request.send(req.payload.to_string().as_bytes()) {
        Ok(response) => (CallbackResult::Http(response.status().as_u16()), None),
        Err(ureq::Error::Timeout(_)) => (
            CallbackResult::Unknown,
            Some("Webhook callback timed out".into()),
        ),
        // HTTP client diagnostics may include the full webhook URL, including private query values.
        Err(_) => (CallbackResult::Unknown, Some("fetch_failed".into())),
    }
}

fn current<'a>(state: &'a mut Value, prior: &Value) -> Option<&'a mut Value> {
    let mut matches = state["jobs"]
        .as_array_mut()?
        .iter_mut()
        .filter(|j| j["id"] == prior["id"]);
    let job = matches.next()?;
    (matches.next().is_none()
        && same_worker(job, prior)
        && resolve_callback_event_name(job) == resolve_callback_event_name(prior)
        && job["finished_at"] == prior["finished_at"]
        && job["workflow"]["waiting_stage"] == prior["workflow"]["waiting_stage"])
        .then_some(job)
}

// With no replacement this is a read-only check just before the one automatic retry.
fn compare_receipt(dir: &Path, job: &Value, expected: &Value, replacement: Option<&Value>) -> bool {
    let mut matched = false;
    let result = update_trajectory_state(dir, Default::default(), |state| {
        let Some(row) = current(state, job)
            .and_then(|j| j["callback_receipts"].as_array_mut())
            .and_then(|rows| rows.iter_mut().find(|row| row["kind"] == expected["kind"]))
            .filter(|row| **row == *expected)
        else {
            return Ok(None);
        };
        matched = true;
        Ok(replacement.map(|value| *row = value.clone()))
    });
    result.is_ok() && matched
}

// The native operation owns all ordinary single-channel claims, retries and settlements.
// Only a pruned job can fall back to its first untracked send.
fn single(
    job: &Value,
    home: &Path,
    root: &Path,
    dir: &Path,
    cfg: &Value,
    kind: &str,
    result_text: &str,
) -> Option<Vec<Value>> {
    let Ok(mut scope) = Scope::new(home, root, &timestamp(), json!({})) else {
        return Some(vec![]);
    };
    scope.config.config["callbacks"] = cfg.clone();
    let mut detail = None;
    let Some(attempt) = attempt_id() else {
        return Some(vec![]);
    };
    let result = dispatch_callback(&scope, job, kind, &attempt, None, result_text, |req| {
        let (outcome, message) = send(req);
        detail = message;
        outcome
    });
    let mut receipt = match result {
        Ok(receipt) => receipt,
        Err(e) if e.category == ErrorCategory::NotFound && e.effect == EffectState::NotApplied => {
            return None;
        }
        Err(_) => return Some(vec![]),
    };
    if let Some(error) = detail {
        let expected = receipt.clone();
        receipt["error"] = error.into();
        compare_receipt(dir, job, &expected, Some(&receipt));
    }
    Some(vec![receipt])
}

fn claim_all(dir: &Path, job: &Value, requests: &[CallbackRequest<'_>]) -> Option<Vec<Value>> {
    let mut pending = Vec::new();
    for req in requests {
        let mut row = identity(job);
        row["kind"] = req.kind.into();
        row["status"] = "pending".into();
        row["at"] = timestamp().into();
        row["attempts"] = 1.into();
        row["attempt_id"] = attempt_id()?.into();
        row["target_fingerprint"] =
            callback_target_fingerprint(req.kind, req.target, req.idempotency_key.is_some()).into();
        pending.push(row);
    }
    let mut pruned = false;
    let claimed = update_trajectory_state(dir, Default::default(), |state| {
        let Some(job) = current(state, job) else {
            pruned = state["jobs"]
                .as_array()
                .is_some_and(|jobs| jobs.iter().all(|j| j["id"] != job["id"]));
            return Ok(None);
        };
        if !job["callback_receipts"].is_null() && job["callback_receipts"] != json!([]) {
            return Ok(None);
        }
        job["callback_receipts"] = json!(pending);
        job["callback_summary"] = requests[0].payload["summary"].clone();
        Ok(Some(()))
    })
    .ok()?;
    (pruned || claimed.is_some()).then_some(pending)
}

fn deliver_claim(dir: &Path, job: &Value, req: &CallbackRequest<'_>, claim: &Value) -> Value {
    let mut row = claim.clone();
    let (mut outcome, mut detail) = send(req);
    if req.idempotency_key.is_some()
        && matches!(
            outcome,
            CallbackResult::Http(408 | 429 | 500 | 502 | 503 | 504)
        )
    {
        thread::sleep(Duration::from_millis(250));
        if compare_receipt(dir, job, claim, None) {
            (outcome, detail) = send(req);
            row["attempts"] = 2.into();
        }
    }
    row["status"] = match outcome {
        CallbackResult::Http(code) => {
            row["status_code"] = code.into();
            if (200..300).contains(&code) {
                "delivered"
            } else {
                row["error"] = format!("HTTP {code}").into();
                "failed"
            }
        }
        CallbackResult::Exit(code) => {
            row["exit_code"] = code.into();
            if code == 0 {
                "delivered"
            } else {
                row["error"] = format!("exit {code}").into();
                row["outcome_unknown"] = true.into();
                "unknown"
            }
        }
        CallbackResult::NotStarted => "failed",
        CallbackResult::Unknown => {
            row["outcome_unknown"] = true.into();
            "unknown"
        }
    }
    .into();
    if req.kind == "command" && row.get("exit_code").is_none() {
        row["exit_code"] = Value::Null;
    }
    if let Some(message) = detail {
        row["error"] = message.into();
    }
    compare_receipt(dir, job, claim, Some(&row));
    row
}

fn dispatch(
    job: &Value,
    home: &Path,
    root: &Path,
    cfg: &Value,
    result_text: &str,
) -> Option<Vec<Value>> {
    let id = job["id"].as_str().filter(|v| !v.is_empty())?;
    let event = resolve_callback_event_name(job)?;
    let enabled = match cfg["events"].as_array().filter(|events| !events.is_empty()) {
        Some(events) => events.iter().any(|item| item == event),
        None => matches!(event, "done" | "error" | "attention" | "waiting_approval"),
    };
    if !enabled {
        return None;
    }
    let mut channels = Vec::new();
    if let Some(url) = cfg["webhookUrl"].as_str().map(str::trim)
        && let Ok(uri) = url.parse::<ureq::http::Uri>()
        && matches!(uri.scheme_str(), Some("http" | "https"))
        && uri.host().is_some_and(|s| !s.is_empty())
    {
        channels.push(("webhook", url));
    }
    if let Some(command) = cfg["command"]
        .as_str()
        .map(str::trim)
        .filter(|c| !c.is_empty())
    {
        channels.push(("command", command));
    }
    if channels.is_empty() {
        return None;
    }
    let dir = workspace_trajectory_dir(home, root).ok()?;
    if dir.is_symlink() || dir.join("state.json").is_symlink() || dir.join("jobs").is_symlink() {
        return None;
    }
    let timeout_ms = cfg["timeoutMs"]
        .as_f64()
        .unwrap_or(5000.)
        .round()
        .clamp(500., 30000.) as u64;
    let workflow = &job["workflow"];
    let legacy = workflow.is_object()
        && (workflow["phase"].as_str().is_none_or(str::is_empty)
            || workflow["stages"].as_array().is_some_and(|stages| {
                stages
                    .iter()
                    .any(|s| s["phase"].as_str().is_none_or(str::is_empty))
            }));
    if !legacy && let [(kind, _)] = channels.as_slice() {
        let mut cfg = cfg.clone();
        cfg["timeoutMs"] = timeout_ms.into();
        if let Some(receipts) = single(job, home, root, &dir, &cfg, kind, result_text) {
            return Some(receipts);
        }
    }

    // Core's single-channel operation cannot atomically reserve both destinations or read
    // pre-phase staged snapshots. Use the JS claim protocol for these cases only.
    let payload = build_callback_payload(job, root, result_text);
    let requests: Vec<_> = channels
        .into_iter()
        .map(|(kind, target)| CallbackRequest {
            kind,
            target,
            payload: payload.clone(),
            timeout_ms,
            idempotency_key: (kind == "webhook" && cfg["webhookIdempotent"] == true)
                .then(|| format!("{id}:{}:{event}:webhook", payload["execution_seq"])),
        })
        .collect();
    let pending = claim_all(&dir, job, &requests)?;
    let deliver = |i: usize| deliver_claim(&dir, job, &requests[i], &pending[i]);
    if requests.len() == 1 {
        return Some(vec![deliver(0)]);
    }
    Some(thread::scope(|scope| {
        let Ok(webhook) = thread::Builder::new().spawn_scoped(scope, || deliver(0)) else {
            return vec![deliver(0), deliver(1)];
        };
        let command = deliver(1);
        webhook.join().ok().into_iter().chain([command]).collect()
    }))
}

/// Dispatch using an already-resolved configuration, including explicit overrides.
#[must_use]
pub fn dispatch_job_callbacks_with_config(
    job: &Value,
    home: &Path,
    root: &Path,
    config: &Value,
    result_text: &str,
) -> Vec<Value> {
    let receipts = dispatch(job, home, root, &config["callbacks"], result_text).unwrap_or_default();
    for receipt in &receipts {
        if receipt["status"] != "delivered" {
            eprintln!(
                "[braid] {} callback failed: {}",
                receipt["kind"].as_str().unwrap_or_default(),
                receipt["error"].as_str().unwrap_or("unknown")
            );
        }
    }
    receipts
}

#[must_use]
pub fn dispatch_job_callbacks(
    job: &Value,
    root: &Path,
    explicit_config_path: Option<&Path>,
    result_text: &str,
) -> Vec<Value> {
    let paths = config_paths(explicit_config_path);
    let Ok(config) = load_effective_config(&paths, Some(root), false) else {
        return vec![];
    };
    dispatch_job_callbacks_with_config(job, &paths.home, root, &config.config, result_text)
}
