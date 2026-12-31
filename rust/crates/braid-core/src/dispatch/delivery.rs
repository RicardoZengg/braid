//! The host owns HTTP and process I/O. Neither transport errors nor timeouts prove non-delivery.
use super::*;
use crate::{
    lifecycle::job_exit_code,
    lock, observation,
    store::{claims, jobs},
};
use std::time::Duration;

pub struct CallbackRequest<'a> {
    pub kind: &'a str,
    pub target: &'a str,
    pub payload: Value,
    pub idempotency_key: Option<String>,
    pub timeout_ms: u64,
}
pub enum CallbackResult {
    Http(u16),
    Exit(i32),
    NotStarted,
    Unknown,
}

fn event(job: &Value) -> &str {
    if job["status"] == "attention"
        && (job["reason"] == "waiting_approval" || job["workflow"]["phase"] == "waiting_approval")
    {
        "waiting_approval"
    } else {
        text(&job["status"])
    }
}

fn same_completion(job: &Value, prior: &Value) -> bool {
    jobs::same_worker(job, prior)
        && terminal(job)
        && event(job) == event(prior)
        && job["workflow"]["waiting_stage"] == prior["workflow"]["waiting_stage"]
        && [
            "finished_at",
            "caller_host",
            "caller_session_id",
            "root_caller",
            "target",
            "cwd",
        ]
        .iter()
        .all(|k| job[k] == prior[k])
}
fn completed<'a>(s: &Scope, state: &'a Value, prior: &Value) -> StoreResult<&'a Value> {
    let job = lookup(state, text(&prior["id"]))?;
    s.authorize(job)?;
    require(same_completion(job, prior), STALE)?;
    Ok(job)
}
fn elapsed(s: &Scope, j: &Value) -> Option<i64> {
    let end = time::epoch(&j["finished_at"]).or_else(|| time::epoch(&json!(s.at)))?;
    Some((end - time::epoch(&j["started_at"])?).max(0))
}
fn summary(body: &str) -> String {
    redaction::redact(envelope::strip(body, true), false)
}
fn payload(s: &Scope, j: &Value, body: &str) -> Value {
    let mut payload = json!({"event":event(j),"job_id":j["id"],"execution_seq":j["execution_seq"],
        "waiting_stage":j["workflow"]["waiting_stage"],"workspace":j["cwd"],
        "workspace_delta_count":list(&j["workspace_delta"]).len(),"warnings":j["warnings"]==true,
        "exit_code":job_exit_code(text(&j["status"])),"elapsed_seconds":elapsed(s,j).map(|ms|((ms+50)/100) as f64 / 10.0),
        "summary":summary(body).chars().take(500).collect::<String>(),"verification":null});
    for k in [
        "parent_job_id",
        "flow_id",
        "flow_stage",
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
        payload[k] = j[k].clone();
    }
    if let Some(v) = j["verification"].as_object() {
        let mut verified = json!({});
        for k in ["ok", "exit_code", "timed_out", "duration_ms", "verified_at"] {
            if let Some(value) = v.get(k) {
                verified[k] = value.clone();
            }
        }
        payload["verification"] = verified;
    }
    payload
}

fn channel<'a>(cfg: &'a Value, kind: &str, event: &str) -> StoreResult<(&'a str, bool, String)> {
    let events = list(&cfg["events"]);
    require(
        if events.is_empty() {
            matches!(event, "done" | "error" | "attention" | "waiting_approval")
        } else {
            events.iter().any(|e| e == event)
        },
        STALE,
    )?;
    let target = match kind {
        "command" => text(&cfg["command"]).trim(),
        "webhook" => {
            let url = text(&cfg["webhookUrl"]).trim();
            let (scheme, rest) = url.split_once("://").ok_or(STALE)?;
            let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
            require(
                matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
                    && !host.is_empty()
                    && !host.contains(char::is_whitespace),
                STALE,
            )?;
            url
        }
        _ => return Err(INVALID),
    };
    require(!target.is_empty() && !target.contains('\0'), STALE)?;
    let idempotent = kind == "webhook" && cfg["webhookIdempotent"] == true;
    let mut bytes = format!("{kind}\0{target}");
    if kind == "webhook" {
        bytes.push('\0');
        bytes.push(if idempotent { '1' } else { '0' });
    }
    Ok((target, idempotent, digest::hash(bytes.as_bytes())))
}
fn pending(j: &Value, claim: &Value) -> Option<usize> {
    let mut rows = list(&j["callback_receipts"])
        .iter()
        .enumerate()
        .filter(|(_, r)| r["kind"] == claim["kind"]);
    let (i, r) = rows.next()?;
    (r == claim && rows.next().is_none()).then_some(i)
}

/// Commit transport details and the attempt count together, conditional on the exact pending row.
fn finish(
    s: &Scope,
    prior: &Value,
    claim: &Value,
    result: CallbackResult,
    retried: bool,
    summary: &Value,
) -> StoreResult<Value> {
    let mut row = claim.clone();
    if retried {
        row["attempts"] = (row["attempts"].as_u64().ok_or(CORRUPT)? + 1).into();
    }
    row["status"] = match result {
        CallbackResult::Http(code) if row["kind"] == "webhook" && (100..600).contains(&code) => {
            row["status_code"] = code.into();
            if (200..300).contains(&code) {
                "delivered"
            } else {
                row["error"] = format!("HTTP {code}").into();
                "failed"
            }
        }
        CallbackResult::Exit(code) if row["kind"] == "command" => {
            row["exit_code"] = code.into();
            if code == 0 {
                "delivered"
            } else {
                row["outcome_unknown"] = true.into();
                row["error"] = format!("exit {code}").into();
                "unknown"
            }
        }
        CallbackResult::NotStarted => {
            row["error"] = "not_started".into();
            "failed"
        }
        _ => {
            row["outcome_unknown"] = true.into();
            "unknown"
        }
    }
    .into();
    lock::update_trajectory_state(&s.dir, Default::default(), |state| {
        let Ok(job) = lookup(state, text(&prior["id"])) else {
            return Ok(None);
        };
        if !same_completion(job, prior) {
            return Ok(None);
        }
        let Some(i) = pending(job, claim) else {
            return Ok(None);
        };
        let j = state["jobs"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|j| j["id"] == prior["id"])
            .unwrap();
        j["callback_receipts"][i] = row.clone();
        if j["callback_summary"].is_null() {
            j["callback_summary"] = summary.clone();
        }
        Ok(Some(row))
    })
    .map_err(|_| UNKNOWN)?
    .ok_or(CoreError {
        effect: EffectState::Unknown,
        ..STALE
    })
}

/// `prior` pins the worker and terminal event. A manual retry must supply both the failed
/// attempt ID and a new one; the configured destination never comes from the request.
pub fn dispatch_callback(
    s: &Scope,
    prior: &Value,
    kind: &str,
    attempt: &str,
    retry_of: Option<&str>,
    body: &str,
    mut send: impl FnMut(&CallbackRequest) -> CallbackResult,
) -> StoreResult<Value> {
    require(valid_id(attempt), INVALID)?;
    let state = s.read()?;
    let j = completed(s, &state, prior)?;
    let cfg = &s.config.config["callbacks"];
    let (target, idempotent, fingerprint) = channel(cfg, kind, event(j))?;
    if let Some(previous) = retry_of {
        require(valid_id(previous) && previous != attempt, STALE)?;
        let evidence = json!({"events":cfg["events"],"fingerprints":{(kind):fingerprint}});
        require(
            observation::callback_retry_reason(j, &evidence, kind, Some(previous)).is_none(),
            STALE,
        )?;
    }
    let request = CallbackRequest {
        kind,
        target,
        payload: payload(s, j, body),
        idempotency_key: idempotent.then(|| {
            format!(
                "{}:{}:{}:webhook",
                text(&j["id"]),
                j["execution_seq"],
                event(j)
            )
        }),
        timeout_ms: cfg["timeoutMs"].as_u64().unwrap_or(5000).clamp(500, 30000),
    };
    let claim = claims::claim_delivery(&s.dir, j, kind, attempt, &fingerprint, retry_of, &s.at)?;
    require(claim.claimed, STALE)?;
    let mut result = send(&request);
    let retry = idempotent
        && matches!(
            result,
            CallbackResult::Http(408 | 429 | 500 | 502 | 503 | 504)
        );
    if retry {
        std::thread::sleep(Duration::from_millis(250));
        let fresh = s.read().map_err(|_| UNKNOWN)?;
        require(
            pending(completed(s, &fresh, j)?, &claim.receipt).is_some(),
            STALE,
        )?;
        result = send(&request);
    }
    finish(
        s,
        j,
        &claim.receipt,
        result,
        retry,
        &request.payload["summary"],
    )
}

fn report(s: &Scope, j: &Value, body: &str) -> String {
    let model = j["model"]
        .as_str()
        .filter(|v| !v.is_empty())
        .unwrap_or("default");
    let duration = (elapsed(s, j).unwrap_or(0) + 500) / 1000;
    let mut out = format!(
        "[braid-report] job={} target={} model={model} status={} duration={duration}s files={}",
        text(&j["id"]),
        text(&j["target"]),
        text(&j["status"]),
        list(&j["workspace_delta"]).len()
    );
    let v = &j["verification"];
    if v.is_object() {
        let status = if v["ok"] == true { "passed" } else { "failed" };
        let exit = v["exit_code"]
            .as_i64()
            .map_or_else(|| "unknown".to_owned(), |n| n.to_string());
        out += &format!(" verification={status} verify_exit={exit}");
    }
    if j["warnings"] == true {
        out += " warnings=true";
    }
    let detail = summary(body)
        .lines()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .take(6)
        .collect::<Vec<_>>()
        .join("\n");
    if !detail.is_empty() {
        out.push('\n');
        out.extend(detail.chars().take(320));
    }
    out.chars().take(499).collect()
}

/// Queueing only wakes the host. The authoritative text and revision stay on the trajectory.
pub fn queue_dsh_report(s: &Scope, prior: &Value, body: &str) -> StoreResult<Value> {
    let state = s.read()?;
    let j = completed(s, &state, prior)?;
    require(
        s.config.config["dshReportReinject"] == true
            && j["caller_host"] == "dsh"
            && !text(&j["caller_session_id"]).trim().is_empty(),
        DENIED,
    )?;
    let queued = claims::queue_reinject(&s.dir, j, &report(s, j, body), &s.at)?;
    if queued.receipt["status"] == "pending" {
        let _ = fs::write(s.home.join(".dsh-report"), s.at.as_bytes());
    }
    Ok(queued.receipt)
}

/// Only call with a connected session. A missing session leaves pending intact. Once claimed,
/// a crash or lost ACK leaves unknown on disk even if the host already appended the message.
pub fn reinject_dsh(
    s: &Scope,
    prior: &Value,
    session: &str,
    attempt: &str,
    inject: impl FnOnce(&Value) -> bool,
) -> StoreResult<Value> {
    let state = s.read()?;
    let j = completed(s, &state, prior)?;
    require(
        !session.is_empty()
            && session == text(&j["caller_session_id"]).trim()
            && j["caller_host"] == "dsh",
        DENIED,
    )?;
    let row = &j["report_reinject"];
    require(
        row["status"] == "pending"
            && row["event"] == event(j)
            && row["report"].is_string()
            && valid_id(attempt),
        STALE,
    )?;
    let claim = claims::claim_reinject(&s.dir, j, attempt, &s.at)?;
    let saved = claim.receipt;
    require(
        claim.claimed
            && saved["event"] == event(j)
            && saved["key"] == row["key"]
            && saved["report"] == row["report"],
        STALE,
    )?;
    let ack = inject(
        &json!({"sessionId":session,"jobId":j["id"],"key":saved["key"],"text":saved["report"]}),
    );
    claims::settle_reinject(&s.dir, j, attempt, ack, &s.at).map_err(|e| CoreError {
        effect: EffectState::Unknown,
        ..e
    })
}
