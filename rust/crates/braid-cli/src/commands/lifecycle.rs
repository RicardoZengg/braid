//! Collection and read-only views of jobs in the current repository family.

mod callback;
mod markdown;
mod wait;

pub use wait::wait_single;

use crate::{Args, CliResult, locate, paths, redact, root, timestamp};
use braid_core::{
    ErrorCategory,
    lifecycle::{self, job_exit_code},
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
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn workspace(a: &Args) -> CliResult<Workspace> {
    Ok(Workspace::open(&paths(a).home, &root()?, None)?)
}

pub(super) fn family(home: &Path, root: &Path) -> CliResult<Vec<PathBuf>> {
    let members = Workspace::open(home, root, None)?.resolve_family_trajectories()?;
    let mut dirs = Vec::with_capacity(members.len());
    for member in members {
        let dir = member.trajectory_dir;
        if dir.is_symlink() || dir.join("state.json").is_symlink() || dir.join("jobs").is_symlink()
        {
            return Err("Invalid trajectory path".into());
        }
        dirs.push(dir);
    }
    Ok(dirs)
}

fn lookup(a: &Args, id: Option<&str>) -> CliResult<LocatedJob> {
    match workspace(a)?.lookup_job(id) {
        Err(e) if e.category == ErrorCategory::NotFound => Err(match id {
            Some(id) => format!("no job \"{id}\" in this repository").into(),
            None => "no braid jobs recorded in this repository".into(),
        }),
        found => Ok(found?),
    }
}

pub(crate) fn worker_check(job: &Value) -> Value {
    let pid = job["pid"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|n| *n > 1);
    let saved = serde_json::from_value::<ProcessIdentity>(job["worker_identity"].clone()).ok();
    let (state, reason) = match pid.map(ProcessIdentity::probe) {
        None => ("unknown", "startup_pending"),
        Some(Err(_)) => ("unknown", "identity_unavailable"),
        Some(Ok(None)) => ("exited", "pid_absent"),
        Some(Ok(Some(actual))) => match saved {
            None if job["worker_started_at"].is_null() => ("unknown", "startup_pending"),
            None => ("unknown", "missing_identity"),
            Some(id) if id.pid != actual.pid => ("unknown", "inconsistent_pid"),
            Some(id) => match id.compare(&actual) {
                IdentityCheckResult::Matched => ("matched", "creation_time_matches"),
                IdentityCheckResult::Reused => ("reused", "creation_time_changed"),
                _ => ("unknown", "identity_unavailable"),
            },
        },
    };
    json!({"state":state,"reason":reason,"checked_at":timestamp()})
}

pub(crate) fn inspect(job: &Value) -> CliResult<Value> {
    let mut current = job.clone();
    if matches!(text(&job["status"]), "running" | "queued") {
        let view = state::inspect_job(job, &worker_check(job))?;
        if let (Some(record), Value::Object(fields)) = (current.as_object_mut(), view) {
            record.extend(fields);
        }
    }
    Ok(current)
}

fn read_json(path: impl AsRef<Path>) -> Option<Value> {
    let path = path.as_ref();
    if path.is_symlink() {
        return None;
    }
    let data = fs::read(path).ok()?;
    Some(serde_json::from_slice(&data).unwrap_or_default())
}

fn tail(path: &Value) -> String {
    fn read(path: &str) -> io::Result<String> {
        let mut file = fs::File::open(path)?;
        let offset = file.metadata()?.len().saturating_sub(8192);
        file.seek(SeekFrom::Start(offset))?;
        let mut bytes = Vec::new();
        file.take(8192).read_to_end(&mut bytes)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }
    read(text(path)).unwrap_or_default()
}

fn facts(job: &Value) -> CliResult<Value> {
    let mut facts = json!({"observed_at":timestamp(),"worker_check":job["worker_check"]});
    if job["status"] == "running" {
        facts["progress"] = read_json(text(&job["progress_file"])).unwrap_or_default();
        facts["env"] = json!({
            "BRAID_STALL_WARN_MS":env::var("BRAID_STALL_WARN_MS").ok(),
            "BRAID_TOOL_STALL_WARN_MS":env::var("BRAID_TOOL_STALL_WARN_MS").ok(),
        });
    } else {
        if let Some(path) = job["result_file"].as_str()
            && let Some(meta) = read_json(format!("{path}.status.json"))
        {
            facts["final"] = meta;
        }
        let available = state::has_current_result(job)?;
        facts["result_exists"] = available.into();
        if available {
            facts["result_tail"] = tail(&job["result_file"]).into();
        }
        facts["log_bytes"] = json!(fs::metadata(text(&job["log_file"])).ok().map(|m| m.len()));
        facts["cwd"] = json!(env::current_dir()?);
    }
    Ok(facts)
}

fn observe(job: &Value, early: Option<&Value>) -> CliResult {
    let mut body = observation::observe(job, &facts(job)?);
    if let Some(hit) = early.filter(|_| job["status"] == "running") {
        let decision = &hit["decision"];
        body["early_exit"] = true.into();
        body["early_exit_reason"] = hit["reason"].clone();
        if !decision.is_null() {
            body["pending_decision"] = decision.clone();
        }
        if !hit["stall_signal"].is_null() {
            body["stall_signal"] = hit["stall_signal"].clone();
        }
        body["hint"] = match decision["resume"].as_str() {
            Some(resume) => format!("Early exit: decide the pending {}, then resume with `{resume}`.", text(&decision["kind"])),
            None => "Early exit: inspect with `braid observe <job_id>`, then `braid continue --id <job_id> --prompt \"...\"` or `braid cancel <job_id>`.".to_owned(),
        }.into();
        println!("{}", observation::bound_snapshot(body));
        return Ok(5);
    }
    println!("{body}");
    Ok(job_exit_code(text(&job["status"])).into())
}

fn access(job: &Value) -> &'static str {
    if job["readonly"] == true {
        "readonly"
    } else {
        "writable"
    }
}

fn store_header(job: &Value) -> String {
    let target = text(&job["target"]);
    let mut line = format!(
        "# Job {} (target={target}, {}, status={}",
        text(&job["id"]),
        access(job),
        text(&job["status"])
    );
    let session = text(&job["conversation_id"]);
    if !session.is_empty() {
        line += &format!(", session={session}");
    }
    line += ")\n";
    let cmd = match target {
        "agy" => "agy --conversation",
        "codex" => "codex resume",
        "claude" => "claude --resume",
        "dsh" => "dsh tui --resume",
        "grok" => "grok --resume",
        _ => "",
    };
    if !session.is_empty() && !cmd.is_empty() {
        line += &format!("<!-- interactive_resume: {cmd} {session} -->\n");
    }
    line
}

fn settled(job: &Value, mask: bool) -> CliResult<bool> {
    let status = text(&job["status"]);
    let log = text(&job["log_file"]);
    let body = if state::has_current_result(job)? {
        match fs::read(text(&job["result_file"])) {
            Ok(bytes) => Some(String::from_utf8_lossy(&bytes).into_owned()),
            Err(e)
                if matches!(
                    e.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                ) =>
            {
                None
            }
            Err(e) => return Err(e.into()),
        }
    } else {
        None
    };
    let render = |s: String| if mask { redact(&s) } else { s };
    let newline = body.as_ref().is_none_or(|s| s.ends_with('\n'));
    if let Some(body) = body {
        print!("{}\n{}", store_header(job), render(body));
    } else {
        let packet = observation::diagnostic_packet(job, &facts(job)?);
        println!(
            "Job {} ({}) finished with status {status} and no stored result. Log: {log}\n{packet:#}",
            text(&job["id"]),
            text(&job["target"])
        );
        if status == "crashed" {
            println!(
                "\nThe worker pid is not visible from this process. If the job was started from an unsandboxed/MCP context, rerun wait/status/result from the same context before treating it as crashed."
            );
        }
    }
    if status == "done" && job["warnings"] == true {
        eprintln!(
            "Job diagnostics (tail, up to 8192 bytes). Full log: {log}\n{}",
            render(tail(&job["log_file"]))
        );
    }
    Ok(newline)
}

fn result(a: &Args, id: Option<&str>) -> CliResult {
    let (root, job) = if id.is_some() {
        let found = lookup(a, id)?;
        (found.root, inspect(&found.job)?)
    } else {
        let state = workspace(a)?.load_state()?;
        let mut last = None;
        for job in list(&state["jobs"]).iter().rev() {
            let current = inspect(job)?;
            if current["status"] != "running" {
                last = Some(current);
                break;
            }
        }
        (
            root()?,
            last.ok_or("no finished braid jobs in this repository")?,
        )
    };
    let status = text(&job["status"]);
    let id = text(&job["id"]);
    if status == "running" {
        return Err(format!("job {id} is still running — collect with `braid wait {id}` or peek with `braid observe {id}`").into());
    }
    if a.flag("markdown") {
        let export = markdown::export(&paths(a).home, &root, &job)?;
        if a.flag("json") {
            println!("{export:#}");
        } else {
            print!("{}", text(&export["markdown"]));
        }
    } else {
        if !state::has_current_result(&job)? {
            return Err(format!(
                "job {id} ({status}) has no stored result. Log: {}",
                text(&job["log_file"])
            )
            .into());
        }
        settled(&job, a.flag("redact"))?;
    }
    Ok(if status == "attention" { 5 } else { 0 })
}

fn status(a: &Args, id: Option<&str>) -> CliResult {
    let view = env::var("BRAID_MCP_STATUS_VIEW").unwrap_or_else(|_| "cli".into());
    let render = |s: String| if view == "cli" { s } else { redact(&s) };
    if id.is_some() {
        let job = inspect(&lookup(a, id)?.job)?;
        let record = observation::job_status(
            &job,
            &json!({"worker_check":job["worker_check"]}),
            view == "compact",
        );
        let formatted = if view == "compact"
            && let Some(map) = record.as_object()
        {
            const ORDER: &[&str] = &[
                "id",
                "target",
                "status",
                "model",
                "effort",
                "readonly",
                "started_at",
                "finished_at",
                "reason",
                "execution_seq",
                "thread_id",
            ];
            let mut lines = Vec::new();
            for &key in ORDER {
                if let Some(val) = map.get(key) {
                    let k = serde_json::to_string(key).unwrap();
                    let v = serde_json::to_string_pretty(val)
                        .unwrap()
                        .replace('\n', "\n  ");
                    lines.push(format!("  {k}: {v}"));
                }
            }
            for (key, val) in map {
                if !ORDER.contains(&key.as_str()) {
                    let k = serde_json::to_string(key).unwrap();
                    let v = serde_json::to_string_pretty(val)
                        .unwrap()
                        .replace('\n', "\n  ");
                    lines.push(format!("  {k}: {v}"));
                }
            }
            if lines.is_empty() {
                "{}".to_owned()
            } else {
                format!("{{\n{}\n}}", lines.join(",\n"))
            }
        } else {
            format!("{record:#}")
        };
        println!("{}", render(formatted));
        return Ok(job_exit_code(text(&job["status"])).into());
    }
    let state = workspace(a)?.load_state()?;
    let jobs = list(&state["jobs"]);
    if jobs.is_empty() {
        println!("No braid jobs recorded in this repository.");
        return Ok(0);
    }
    let mut table = String::from("id | target | access | status | started | finished");
    if view == "verbose" {
        table += " | model | effort | branch | reason";
    }
    for row in &jobs[jobs.len().saturating_sub(20)..] {
        let job = inspect(row)?;
        let field = |key: &str| job[key].as_str().filter(|s| !s.is_empty()).unwrap_or("-");
        table += &format!(
            "\n{} | {} | {} | {} | {} | {}",
            text(&job["id"]),
            text(&job["target"]),
            access(&job),
            text(&job["status"]),
            text(&job["started_at"]),
            field("finished_at")
        );
        if view == "verbose" {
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
    println!("{}", render(table));
    Ok(0)
}

fn cancel(a: &Args, id: &str) -> CliResult {
    let found = lookup(a, Some(id))?;
    let dirs = family(&paths(a).home, &found.root)?;
    let dirs = dirs.iter().map(PathBuf::as_path).collect::<Vec<_>>();
    let budget = Duration::from_millis(lifecycle::CANCEL_WAIT_MS);
    let start = Instant::now();
    let mut changed = found.job["status"] == "running";
    let mut descendants = false;
    let mut prior = found.job;
    let report = loop {
        let report =
            lifecycle::cancel_job_tree(&dirs, &prior, budget.saturating_sub(start.elapsed()))
                .map_err(|e| match e.category {
                    ErrorCategory::StaleEvidence => {
                        format!("Worker execution changed; recheck with braid observe {id}.")
                    }
                    _ => format!("Failed to cancel job {id}: {:?}", e.category),
                })?;
        changed |= report.requested.iter().any(|requested| requested == id);
        descendants |= report.requested.iter().any(|requested| requested != id);
        // A startup marker can be published before worker registration. Recheck the same
        // pinned execution; never infer that a bare PID grants permission to signal it.
        if report.remaining.is_empty()
            || start.elapsed() >= budget
            || !report
                .remaining
                .iter()
                .all(|r| matches!(r.reason.as_str(), "identity_unknown" | "worker_running"))
        {
            break report;
        }
        prior = report.job;
        thread::sleep(Duration::from_millis(50));
    };
    if !report.remaining.is_empty() {
        let pending = report
            .remaining
            .iter()
            .map(|r| {
                let state = match r.reason.as_str() {
                    "worker_running" => "matched",
                    "worker_exited" => "exited",
                    "identity_reused" => "reused",
                    _ => "unknown",
                };
                format!("{} ({state}: {})", r.id, r.reason)
            })
            .collect::<Vec<_>>()
            .join(", ");
        return Err(format!("Cancellation requested; worker or descendants still running or unverified: {pending}. Recheck with braid observe {id}.").into());
    }
    let status = text(&report.job["status"]);
    if !report.ok || (changed && status != "canceled") {
        return Err(
            format!("Cancellation raced with {status}; inspect braid observe {id}.").into(),
        );
    }
    if changed {
        println!("Canceled job {id} (pid {}).", report.job["pid"]);
    } else if descendants {
        println!("Canceled running descendants of job {id} (job status: {status}).");
    } else {
        println!("Job {id} is not running (status: {status}).");
    }
    Ok(0)
}

pub fn run(a: &Args) -> CliResult {
    let id = a
        .pos
        .first()
        .map(String::as_str)
        .filter(|id| !id.is_empty())
        .or_else(|| a.get("id"))
        .filter(|s| !s.is_empty());
    match a.cmd.as_str() {
        "observe" => observe(&inspect(&locate(a, id)?.job)?, None),
        "wait" => wait::run(a),
        "result" => result(a, id),
        "status" => status(a, id),
        "cancel" => cancel(
            a,
            id.ok_or("`cancel` requires a job id (see `braid status`)")?,
        ),
        "callback" => callback::run(a),
        _ => unreachable!(),
    }
}
