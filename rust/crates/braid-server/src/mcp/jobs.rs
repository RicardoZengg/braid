//! Read-only job adapters. Never use process-wide cwd or write a refreshed record.
mod markdown;

pub(super) use markdown::export_markdown;

use super::{core_error, iso_time, now_ms, paths, redact, text};
use braid_core::{
    ErrorCategory,
    lifecycle::job_exit_code,
    observation,
    process::{IdentityCheckResult, ProcessIdentity},
    reader::{
        state,
        workspace::{LocatedJob, Workspace},
    },
};
use serde_json::{Value, json};
use std::{
    env, fs,
    io::{self, Read, Seek, SeekFrom},
    path::Path,
};

// The core POSIX probe launches ps. Use the same boot-id:start-ticks identity directly.
#[cfg(target_os = "linux")]
pub(super) fn probe(pid: u32) -> io::Result<Option<ProcessIdentity>> {
    let stat = match fs::read(format!("/proc/{pid}/stat")) {
        Err(e) if e.kind() == io::ErrorKind::NotFound && Path::new("/proc/self/stat").is_file() => {
            return Ok(None);
        }
        result => result?,
    };
    // comm may contain whitespace, closing parentheses and non-UTF-8 bytes.
    let tail = stat.rsplit(|b| *b == b')').next().unwrap_or_default();
    let mut fields = std::str::from_utf8(tail)
        .map_err(|_| io::ErrorKind::InvalidData)?
        .split_ascii_whitespace();
    if matches!(fields.next(), Some("Z" | "X")) {
        return Ok(None);
    }
    let ticks = fields.nth(18).ok_or(io::ErrorKind::InvalidData)?;
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    Ok(Some(ProcessIdentity {
        pid,
        born: None,
        linux_start: Some(format!("{}:{ticks}", boot.trim())),
    }))
}

#[cfg(not(any(windows, target_os = "linux")))]
pub(super) fn probe(_: u32) -> io::Result<Option<ProcessIdentity>> {
    // Never infer worker death from an unavailable process table.
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(windows)]
pub(super) fn probe(pid: u32) -> io::Result<Option<ProcessIdentity>> {
    ProcessIdentity::probe(pid)
}

fn worker_check(job: &Value) -> Value {
    let pid = job["pid"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|n| *n > 1);
    let (state, reason) = match pid.map(probe) {
        None => ("unknown", "startup_pending"),
        Some(Err(_)) => ("unknown", "identity_unavailable"),
        Some(Ok(None)) => ("exited", "pid_absent"),
        Some(Ok(Some(actual))) => {
            match serde_json::from_value::<ProcessIdentity>(job["worker_identity"].clone()) {
                Err(_) if job["worker_started_at"].is_null() => ("unknown", "startup_pending"),
                Err(_) => ("unknown", "missing_identity"),
                Ok(id) if id.pid != actual.pid => ("unknown", "inconsistent_pid"),
                Ok(id) => match id.compare(&actual) {
                    IdentityCheckResult::Matched => ("matched", "creation_time_matches"),
                    IdentityCheckResult::Reused => ("reused", "creation_time_changed"),
                    _ => ("unknown", "identity_unavailable"),
                },
            }
        }
    };
    json!({"state": state, "reason": reason, "checked_at": iso_time(now_ms() as i64)})
}

pub(super) fn inspect(job: &Value) -> Result<Value, String> {
    if matches!(text(&job["status"]), "running" | "queued") {
        return inspected(job, &worker_check(job));
    }
    Ok(job.clone())
}

fn inspected(job: &Value, check: &Value) -> Result<Value, String> {
    let mut current = job.clone();
    let view = state::inspect_job(job, check).map_err(core_error)?;
    if let (Some(record), Value::Object(fields)) = (current.as_object_mut(), view) {
        record.extend(fields);
    }
    Ok(current)
}

pub(super) fn read_json(path: impl AsRef<Path>) -> Option<Value> {
    let path = path.as_ref();
    if !path.is_absolute() || !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    // Absent and malformed sidecars are distinct for a staged flow's first execution.
    Some(serde_json::from_slice(&fs::read(path).ok()?).unwrap_or_default())
}

fn final_meta(job: &Value) -> Option<Value> {
    let path = job["result_file"].as_str().filter(|s| !s.is_empty())?;
    read_json(format!("{path}.status.json"))
}

fn result_available(job: &Value) -> Result<bool, String> {
    if !state::has_current_result(job).map_err(core_error)? {
        return Ok(false);
    }
    let path = Path::new(text(&job["result_file"]));
    if !fs::symlink_metadata(path).is_ok_and(|m| m.is_file()) {
        return Err("unauthorized".into());
    }
    Ok(true)
}

fn tail(path: &str) -> io::Result<String> {
    let mut file = fs::File::open(path)?;
    let offset = file.metadata()?.len().saturating_sub(8192);
    file.seek(SeekFrom::Start(offset))?;
    let mut bytes = Vec::new();
    file.take(8192).read_to_end(&mut bytes)?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn observe(found: LocatedJob, home: &Path) -> Result<(String, bool), String> {
    let mut job = inspect(&found.job)?;
    let mut facts = json!({});
    if job["status"] == "running" {
        let progress = read_json(text(&job["progress_file"]));
        // An execution can finish or be replaced while the progress file is being read.
        let state = Workspace::open(home, &found.root, None)
            .and_then(|ws| ws.load_state())
            .map_err(core_error)?;
        let latest = state["jobs"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|row| row["id"] == job["id"])
            .ok_or("stale_evidence")?;
        let same = state::same_worker(latest, &found.job);
        job = if same {
            inspected(latest, &job["worker_check"])?
        } else {
            inspect(latest)?
        };
        if job["status"] == "running" {
            facts["progress"] = if same {
                progress
            } else {
                read_json(text(&job["progress_file"]))
            }
            .unwrap_or_default();
            facts["env"] = json!({
                "BRAID_STALL_WARN_MS": env::var("BRAID_STALL_WARN_MS").ok(),
                "BRAID_TOOL_STALL_WARN_MS": env::var("BRAID_TOOL_STALL_WARN_MS").ok(),
            });
        }
    }
    if job["status"] != "running" {
        if let Some(meta) = final_meta(&job) {
            facts["final"] = meta;
        }
        let available = result_available(&job)?;
        facts["result_exists"] = available.into();
        if available {
            facts["result_tail"] = tail(text(&job["result_file"])).unwrap_or_default().into();
        }
        if job["status"] != "done" {
            facts["log_bytes"] = json!(fs::metadata(text(&job["log_file"])).ok().map(|m| m.len()));
        }
    }
    facts["worker_check"] = job["worker_check"].clone();
    facts["observed_at"] = iso_time(now_ms() as i64).into();
    Ok((
        observation::observe(&job, &facts).to_string(),
        job_exit_code(text(&job["status"])) == 1,
    ))
}

fn access(job: &Value) -> &'static str {
    if job["readonly"] == true {
        "readonly"
    } else {
        "writable"
    }
}

fn status_table(state: &Value, verbose: bool) -> Result<String, String> {
    let jobs = state["jobs"].as_array().ok_or("corrupt_state")?;
    if jobs.is_empty() {
        return Ok("No braid jobs recorded in this repository.".into());
    }
    let mut table = String::from("id | target | access | status | started | finished");
    if verbose {
        table += " | model | effort | branch | reason";
    }
    for row in &jobs[jobs.len().saturating_sub(20)..] {
        let job = inspect(row)?;
        let field = |k: &str| job[k].as_str().filter(|s| !s.is_empty()).unwrap_or("-");
        table += &format!(
            "\n{} | {} | {} | {} | {} | {}",
            text(&job["id"]),
            text(&job["target"]),
            access(&job),
            text(&job["status"]),
            text(&job["started_at"]),
            field("finished_at")
        );
        if verbose {
            for key in ["model", "effort", "worktree_branch", "reason"] {
                table += " | ";
                table += field(key);
            }
        }
        let check = &job["worker_check"];
        if check.is_object() && check["state"] != "matched" {
            table += &format!(" | {}: {}", text(&check["state"]), text(&check["reason"]));
        }
    }
    Ok(redact(&table))
}

fn deliverable(job: &Value, root: &Path, args: &Value) -> Result<String, String> {
    let id = text(&job["id"]);
    let status = text(&job["status"]);
    if status == "running" {
        return Err(format!(
            "job {id} is still running — collect with `braid wait {id}` or peek with `braid observe {id}`"
        ));
    }
    if args["markdown"] == true {
        return markdown::family_export(root, id);
    }
    if !result_available(job)? {
        let log = job["log_file"].as_str().unwrap_or("undefined");
        return Err(format!(
            "job {id} ({status}) has no stored result. Log: {log}"
        ));
    }
    let target = text(&job["target"]);
    let mut out = format!(
        "# Job {id} (target={target}, {}, status={status}",
        access(job)
    );
    let session = text(&job["conversation_id"]);
    if !session.is_empty() {
        out += &format!(", session={session}");
    }
    out += ")\n";
    let resume = match target {
        "agy" => "agy --conversation",
        "codex" => "codex resume",
        "claude" => "claude --resume",
        "dsh" => "dsh tui --resume",
        "grok" => "grok --resume",
        _ => "",
    };
    if !session.is_empty() && !resume.is_empty() {
        out += &format!("<!-- interactive_resume: {resume} {session} -->\n");
    }
    out.push('\n');
    let body = fs::read(text(&job["result_file"])).map_err(|_| "MCP query failed")?;
    let body = String::from_utf8_lossy(&body);
    if args["redact"] == true {
        out += &redact(&body);
    } else {
        out += &body;
    }
    Ok(out)
}

pub(super) fn query(name: &str, args: &Value, root: &Path) -> Result<(String, bool), String> {
    let home = paths().home;
    let ws = Workspace::open(&home, root, None).map_err(core_error)?;
    let id = match &args["id"] {
        Value::Null => None,
        Value::String(s) => (!s.is_empty()).then_some(s.as_str()),
        _ => return Err("invalid_input".into()),
    };
    let verbose = args["verbose"] == true;
    if id.is_none() && name != "braid_observe" {
        let state = ws.load_state().map_err(core_error)?;
        if name == "braid_status" {
            return Ok((status_table(&state, verbose)?, false));
        }
        for row in state["jobs"].as_array().into_iter().flatten().rev() {
            let job = inspect(row)?;
            if job["status"] != "running" {
                return Ok((deliverable(&job, root, args)?, false));
            }
        }
        return Err("no finished braid jobs in this repository".into());
    }
    let found = ws.lookup_job(id).map_err(|e| match (e.category, id) {
        (ErrorCategory::NotFound, None) => "no braid jobs recorded in this repository".into(),
        (ErrorCategory::NotFound, Some(id)) if name == "braid_observe" => {
            format!("no job \"{id}\" recorded in this repository")
        }
        (ErrorCategory::NotFound, Some(id)) => {
            redact(&format!("no job \"{id}\" in this repository"))
        }
        _ => core_error(e),
    })?;
    if name == "braid_observe" {
        return observe(found, &home);
    }
    let job = inspect(&found.job)?;
    if name == "braid_result" {
        return Ok((deliverable(&job, &found.root, args)?, false));
    }
    let facts = json!({"worker_check": job["worker_check"]});
    let status = observation::job_status(&job, &facts, !verbose);
    let output = format!("{status:#}");
    Ok((
        if verbose { redact(&output) } else { output },
        job_exit_code(text(&job["status"])) == 1,
    ))
}
