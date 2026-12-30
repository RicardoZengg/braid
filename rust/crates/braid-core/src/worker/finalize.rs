use super::{
    Run, Stop, Stream,
    ask::capture,
    git::Git,
    now,
    redaction::redact,
    run_streaming, stamp,
    stream::{INVALID, annotate, current},
    tail,
};
use crate::{
    EffectState, ErrorCategory, observation,
    process::{ProcessIdentity, SpawnSpec},
    store::{StoreResult, jobs},
};
use serde_json::{Value, json};
use std::fmt::Write;
use std::io;
use std::path::Path;
use std::time::{Duration, Instant};

/// The explicit command is for display. Only the trusted, pre-resolved spec is run.
pub struct Verify<'a> {
    pub command: &'a str,
    pub spec: SpawnSpec,
    pub timeout: Duration,
}
impl<'a> Verify<'a> {
    pub fn new(command: &'a str, spec: SpawnSpec) -> Self {
        Self {
            command,
            spec,
            timeout: Duration::from_secs(120),
        }
    }
}

pub struct Delivery<'a> {
    pub git: &'a Path,
    pub raw: bool,
    pub verify: Option<Verify<'a>>,
}

fn verification(git: &Git<'_>, mut verify: Verify<'_>) -> Value {
    let start = Instant::now();
    verify.spec.cwd = Some(git.cwd.into());
    let mut v = json!({"command":redact(verify.command.trim(),false),"ok":false,"timed_out":false,"exit_code":-1});
    let output = match capture(verify.spec, None, verify.timeout, 4 * 1024 * 1024) {
        Ok(out) => {
            let exec = out.execution;
            let timed = exec.stop == Some(Stop::HardTimeout);
            v["timed_out"] = timed.into();
            v["tree_cleanup"] = json!(exec.cleanup);
            v["exit_code"] = if timed {
                124
            } else {
                exec.exit_code.unwrap_or(1)
            }
            .into();
            v["ok"] =
                (exec.exit_code == Some(0) && exec.stop.is_none() && exec.cleanup.confirmed).into();
            if exec.stop == Some(Stop::OutputLimit) {
                v["output_limit"] = true.into();
            }
            format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            )
        }
        Err(e) => e.to_string(),
    };
    let after = git.capture();
    v["git_head"] = json!(after.head);
    v["status_fingerprint"] = after.fingerprint().into();
    v["duration_ms"] = (start.elapsed().as_millis() as u64).into();
    v["verified_at"] = stamp(now()).into();
    v["stdout_tail"] = tail(&redact(output.trim(), false), 4096).into();
    v
}

fn success_body(run: &Run, delta: &[String], raw: bool, verify: Option<&Value>) -> String {
    let mut body = run.response.trim_end().to_owned();
    let readonly = run.job["readonly"] == true;
    if !delta.is_empty() && (readonly || !raw) {
        body.push_str(if readonly {"\n\n---\n[braid warning] Job ran with --readonly, but working-tree changes were detected during execution:"}else{"\n\n---\n[braid workspace delta]"});
        let count = if readonly {
            delta.len()
        } else {
            delta.len().min(50)
        };
        for line in &delta[..count] {
            write!(body, "\n- {line}").unwrap();
        }
        if count < delta.len() {
            write!(body, "\n- ... ({} more)", delta.len() - count).unwrap();
        }
    }
    if let Some(v) = verify {
        let status = if v["ok"] == true {
            "PASS".to_owned()
        } else if v["timed_out"] == true {
            "TIMEOUT".to_owned()
        } else {
            format!("FAIL (exit {})", v["exit_code"])
        };
        let seconds = v["duration_ms"].as_f64().unwrap_or_default() / 1000.;
        write!(
            body,
            "\n---\n[braid verification: {status} in {seconds:.1}s] `{}`",
            v["command"].as_str().unwrap_or_default()
        )
        .unwrap();
        if v["ok"] != true
            && let Some(s) = v["stdout_tail"].as_str().filter(|s| !s.is_empty())
        {
            write!(body, "\n```text\n{}\n```", tail(s, 1200)).unwrap();
        }
    }
    body.push('\n');
    body
}

fn failure_body(run: &Run, status: &str, reason: &str) -> String {
    let mut job = run.job.clone();
    job["status"] = status.into();
    job["reason"] = reason.into();
    job["native"] = run.native.clone();
    let mut packet = observation::diagnostic_packet(&job, &Value::Null);
    packet["last_snapshot"] = run.progress.clone();
    packet["result_exists"] = true.into();
    packet["reason"] = reason.into();
    let heading = if status == "attention" {
        "Job needs attention"
    } else {
        "Job failed"
    };
    let detail = if status == "canceled" {
        "Execution canceled."
    } else {
        run.native["stream_error"].as_str().unwrap_or(reason)
    };
    let mut body = format!(
        "{heading}:\n{detail}\n\n{}\n",
        serde_json::to_string_pretty(&packet).unwrap()
    );
    if !run.response.is_empty() && status != "canceled" {
        writeln!(
            body,
            "\n[braid partial output; not a completed response]\n{}",
            redact(&run.response, false)
        )
        .unwrap();
    }
    body
}

fn publish(
    dir: &Path,
    run: &Run,
    body: &str,
    verify: Option<Value>,
    warnings: bool,
) -> StoreResult<Value> {
    let expected = &run.job;
    let attempt = |job: &Value| {
        let (status, reason) = if !job["cancel_requested_at"].is_null() {
            if job["tree_cleanup"]["confirmed"] == false {
                ("error", Some("incomplete_teardown"))
            } else {
                ("canceled", Some("canceled"))
            }
        } else {
            (run.status, run.reason)
        };
        let failure;
        let body = if let Some(reason) = reason {
            failure = failure_body(run, status, reason);
            &failure
        } else {
            body
        };
        let report = jobs::Report {
            body,
            status,
            reason,
            warnings,
            finished_at: &stamp(now()),
            verification: verify.clone(),
            native: Some(run.native.clone()),
            failure_certainty: reason.map(|r| observation::failure_certainty(job, r).into()),
        };
        jobs::publish_result(dir, job, &report)
    };
    match attempt(expected) {
        Err(e)
            if e.category == ErrorCategory::StaleEvidence
                && e.effect == EffectState::NotApplied
                && expected["cancel_requested_at"].is_null() =>
        {
            // Only a late cancellation may change the report. Never rerun the target or verify.
            let latest = current(dir, expected)?;
            if latest["cancel_requested_at"].is_null() {
                return Err(e);
            }
            attempt(&latest)
        }
        result => result,
    }
}

/// Dedicated worker entry. A successful return, not a report file, authorizes post-finish hooks.
pub fn run_worker(
    opts: Stream<'_>,
    delivery: Delivery<'_>,
    register: impl FnOnce(&ProcessIdentity) -> io::Result<bool>,
    mut canceled: impl FnMut() -> bool,
) -> StoreResult<Value> {
    let dir = opts.dir;
    let cwd = opts
        .spec
        .cwd
        .clone()
        .filter(|p| p.is_absolute())
        .ok_or(INVALID)?;
    if !delivery.git.is_absolute()
        || delivery
            .verify
            .as_ref()
            .is_some_and(|v| v.command.trim().is_empty() || v.timeout.is_zero())
    {
        return Err(INVALID);
    }
    let job = current(dir, opts.job)?;
    if let Some(cmd) = job["verify_cmd"].as_str()
        && delivery.verify.as_ref().map(|v| v.command.trim()) != Some(cmd.trim())
    {
        return Err(INVALID);
    }
    let git = Git {
        program: delivery.git,
        cwd: &cwd,
    };
    let before = git.capture();
    if let Some(head) = &before.head {
        let branch = git.read(&["rev-parse", "--abbrev-ref", "HEAD"]);
        annotate(dir, &job, json!({"base_head":head,"branch":branch}))?;
    }
    let mut run = run_streaming(opts, register, &mut canceled)?;
    let after = git.capture();
    let delta = git.delta(&before, &after);
    run.job = current(dir, &run.job)?;
    if canceled() && run.status == "done" {
        run.status = "canceled";
        run.reason = Some("canceled");
    }
    let verify = delivery
        .verify
        .filter(|_| run.status == "done" && run.job["cancel_requested_at"].is_null())
        .map(|v| verification(&git, v));
    let mut summary = json!({});
    if let Some(head) = verify
        .as_ref()
        .and_then(|v| v["git_head"].as_str())
        .or(after.head.as_deref())
    {
        summary["end_head"] = head.into();
    }
    if !delta.is_empty() {
        summary["workspace_delta"] = json!(&delta[..delta.len().min(50)]);
    }
    if !run.usage.is_null() {
        summary["usage"] = run.usage.clone();
    }
    if !run.job["worktree_path"].is_null()
        && let Some(dirty) = after.dirty
    {
        summary["worktree_dirty"] = dirty.into();
    }
    let warnings = !run.warnings.is_empty()
        || (run.job["readonly"] == true && !delta.is_empty())
        || verify.as_ref().is_some_and(|v| v["ok"] != true);
    let body = success_body(&run, &delta, delivery.raw, verify.as_ref());
    // The dedicated Windows host may itself have inherited the disposable worktree cwd.
    #[cfg(windows)]
    if std::env::current_dir().is_ok_and(|p| p.starts_with(&cwd)) {
        std::env::set_current_dir(dir).map_err(|_| crate::CoreError {
            category: ErrorCategory::ExecutionFailed,
            effect: EffectState::Unknown,
        })?;
    }
    if summary != json!({}) {
        run.job = annotate(dir, &run.job, summary)?;
    }
    publish(dir, &run, &body, verify, warnings)
}
