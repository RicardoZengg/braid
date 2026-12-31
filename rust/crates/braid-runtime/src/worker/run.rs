use super::{JobContext, RuntimeError, context::now_ms, git_output, invocation, timestamp};
use crate::{delivery, drivers, targets, win_shell};
use braid_core::{
    DurationSpec, lifecycle, observation,
    process::{IdentityCheckResult, ProcessIdentity, SpawnSpec},
    reader::{policy, state},
    store::{jobs, policy_store},
    worker::{Delivery, Stream, Verify, run_worker},
};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use std::{env, fs, io, process};

static INTERRUPTED: AtomicBool = AtomicBool::new(false);

// Only installed by a detached CLI worker, never in the dispatcher or foreground ask.
#[allow(unsafe_code, reason = "std has no SIGINT/SIGTERM registration API")]
fn install_signals() -> io::Result<()> {
    extern "C" fn cancel(_: i32) {
        INTERRUPTED.store(true, Ordering::Relaxed);
    }
    unsafe extern "C" {
        fn signal(sig: i32, handler: extern "C" fn(i32)) -> usize;
    }
    for sig in [2, 15] {
        // SAFETY: SIGINT/SIGTERM share these C runtime numbers on supported hosts;
        // the process-lifetime C callback performs just one lock-free atomic store.
        if unsafe { signal(sig, cancel) } == usize::MAX {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub(super) fn register_worker(ctx: &JobContext) -> Result<Value, RuntimeError> {
    install_signals()?;
    let pid = process::id();
    let identity = if ctx.job["worker_identity"].is_null() {
        json!(
            ProcessIdentity::probe(pid)?
                .ok_or_else(|| io::Error::other("worker identity unavailable"))?
        )
    } else {
        ctx.job["worker_identity"].clone()
    };
    let job = jobs::record_worker(&ctx.dir, &ctx.job, pid.into(), &timestamp(), identity)?;
    eprintln!(
        "[braid] worker started {} pid={pid}",
        job["id"].as_str().unwrap_or_default()
    );
    Ok(job)
}

fn current(ctx: &JobContext) -> Result<Value, RuntimeError> {
    let state = state::load_state(&ctx.dir)?;
    let mut jobs = state["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|j| j["id"] == ctx.job["id"]);
    if let Some(job) = jobs.next()
        && jobs.next().is_none()
        && jobs::same_worker(job, &ctx.job)
        && job["status"] == "running"
    {
        return Ok(job.clone());
    }
    Err(RuntimeError::new(3, "Worker execution changed"))
}

fn owner_gone(spec: &Value) -> bool {
    let Some(pid) = spec["owner_pid"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|n| *n > 1)
    else {
        return false;
    };
    match ProcessIdentity::probe(pid) {
        Ok(None) => true,
        Ok(Some(actual)) => {
            serde_json::from_value::<ProcessIdentity>(spec["owner_identity"].clone())
                .is_ok_and(|expected| expected.compare(&actual) == IdentityCheckResult::Reused)
        }
        Err(_) => false,
    }
}

pub(super) fn cancelled(ctx: &JobContext) -> bool {
    INTERRUPTED.load(Ordering::Relaxed)
        || ctx.spec_file.with_added_extension("cancel").exists()
        || current(ctx).is_ok_and(|job| !job["cancel_requested_at"].is_null())
        || owner_gone(&ctx.spec)
}

pub(super) fn post_finish(ctx: &JobContext, job: &Value, body: &str) {
    let Ok(config) = ctx.config() else { return };
    let home = &ctx.paths.home;
    delivery::dsh_reinject::queue_with_config(job, home, &ctx.root, &config.config, body);
    let _ = delivery::callbacks::dispatch_job_callbacks_with_config(
        job,
        home,
        &ctx.root,
        &config.config,
        body,
    );
}

fn record_outcome(ctx: &JobContext, job: &Value) {
    if job["status"] == "canceled" {
        return;
    }
    let reason = job["reason"].as_str().unwrap_or_default();
    let status = match job["status"].as_str() {
        Some("done") => "done",
        _ if reason.contains("timeout") => "timeout",
        _ => "error",
    };
    let config = ctx.config().map(|c| c.config).unwrap_or_default();
    let routing = &config["routing"];
    let profile = routing["activeProfile"].as_str().unwrap_or_default();
    let mut cfg = routing["cooldown"].clone();
    if let Some(overrides) = routing["profiles"][profile]["cooldown"].as_object() {
        for (key, value) in overrides {
            cfg[key] = value.clone();
        }
    }
    let _ = policy_store::record_target_outcome(
        &ctx.paths.home,
        job["target"].as_str().unwrap_or_default(),
        ctx.spec["model"].as_str().unwrap_or_default(),
        status,
        reason,
        &cfg,
        now_ms(),
    );
}

fn publish_failure(ctx: &JobContext, detail: &str) -> Result<Value, RuntimeError> {
    let job = current(ctx)?;
    let (status, reason, detail) = if job["tree_cleanup"]["confirmed"] == false {
        ("error", "incomplete_teardown", detail)
    } else if cancelled(ctx) || !job["cancel_requested_at"].is_null() {
        ("canceled", "canceled", "Execution canceled.")
    } else {
        ("error", "target_error", detail)
    };
    let mut failed = job.clone();
    failed["status"] = status.into();
    failed["reason"] = reason.into();
    let mut packet = observation::diagnostic_packet(&failed, &Value::Null);
    packet["result_exists"] = true.into();
    packet["reason"] = reason.into();
    let body = format!("Job failed:\n{}\n\n{packet:#}\n", delivery::redact(detail));
    #[cfg(windows)]
    let _ = env::set_current_dir(&ctx.dir);
    Ok(jobs::publish_result(
        &ctx.dir,
        &job,
        &jobs::Report {
            body: &body,
            status,
            reason: Some(reason),
            finished_at: &timestamp(),
            failure_certainty: Some(observation::failure_certainty(&job, reason).into()),
            ..Default::default()
        },
    )?)
}

fn execute(
    ctx: &JobContext,
    git: &Path,
    spec: SpawnSpec,
    input: Option<Vec<u8>>,
) -> Result<Value, RuntimeError> {
    let mut stream = Stream::new(&ctx.dir, &ctx.job, spec);
    stream.input = input;
    stream.hard_timeout = match lifecycle::budget(lifecycle::Budget::Send, &ctx.spec["timeout"])
        .map_err(str::to_owned)?
    {
        DurationSpec::Milliseconds { ms } => Some(Duration::from_millis(ms)),
        DurationSpec::Infinite => None,
    };
    if let Ok(raw) = env::var("BRAID_TOOL_STALL_WARN_MS")
        && let Ok(ms) = raw.parse::<u64>()
        && ms > 0
    {
        stream.tool_stall = Duration::from_millis(ms);
    }
    if let Ok(raw) = env::var("BRAID_POST_COMPLETION_GRACE_MS")
        && let Ok(ms) = raw.parse::<u64>()
    {
        stream.grace = Duration::from_millis(ms);
    }
    let verify_cmd = ctx.spec["verify_cmd"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let shell = verify_cmd
        .map(|cmd| win_shell::shell_spec(cmd, Path::new(ctx.spec["cwd"].as_str().unwrap())))
        .transpose()?;
    let (verify, _cleanup) = match shell.zip(verify_cmd) {
        Some(((spec, guard), cmd)) => (Some(Verify::new(cmd, spec)), Some(guard)),
        None => (None, None),
    };
    let delivery = Delivery {
        git,
        raw: ctx.spec["raw"] == true,
        verify,
    };
    // Core records the target and its cleanup inside the suspended process gate. Never
    // write target_pid here: a second record_target would reject the same generation.
    let register = |target: &ProcessIdentity| {
        let job = current(ctx).map_err(io::Error::other)?;
        Ok(target.born.is_some()
            && jobs::same_target_execution(&job, &ctx.job)
            && job["cancel_requested_at"].is_null())
    };
    let mut checked = Instant::now();
    let mut stopped = false;
    let marker = ctx.spec_file.with_added_extension("cancel");
    Ok(run_worker(stream, delivery, register, || {
        // Stream already checks state.json every 100ms. Avoid a process snapshot on each pulse.
        if checked.elapsed() >= Duration::from_secs(1) {
            stopped |= owner_gone(&ctx.spec);
            checked = Instant::now();
        }
        stopped |= INTERRUPTED.load(Ordering::Relaxed) || marker.exists();
        stopped
    })?)
}

fn launch(ctx: &mut JobContext) -> Result<Value, RuntimeError> {
    if cancelled(ctx) {
        return Err(RuntimeError::new(4, "Execution canceled."));
    }
    let spec = &ctx.spec;
    let target = spec["target"].as_str().unwrap_or_default();
    let config = ctx.config()?.config;
    if !drivers::is_valid_target(target) || !policy::is_agent_enabled(&config, target) {
        return Err(format!("Unknown or disabled target: {target}").into());
    }
    let cwd = Path::new(spec["cwd"].as_str().unwrap());
    let base = invocation::environment();
    // Git evidence is optional; when Git is absent a directory fails SpawnSpec's
    // file check without ever guessing an executable from the workspace.
    let git = targets::resolve_git_binary().unwrap_or_else(|| ctx.root.clone());
    let mut facts = json!({});
    if spec["raw"] != true && spec["conversation_id"].is_null() {
        facts["branch"] = json!(git_output(
            &git,
            cwd,
            &["rev-parse", "--abbrev-ref", "HEAD"]
        ));
        if spec["readonly"] != true {
            facts["preExistingPorcelain"] = json!(git_output(
                &git,
                cwd,
                &[
                    "-c",
                    "core.quotepath=false",
                    "status",
                    "--porcelain=v1",
                    "-uall"
                ]
            ));
        }
        if target != "dsh" {
            facts["windowsGitBash"] = json!(win_shell::resolve_windows_git_bash(
                invocation::PLATFORM,
                &base
            ));
        }
    }
    let text = |k: &str| spec[k].as_str().map(str::to_owned);
    let request = drivers::InvocationRequest {
        kind: drivers::InvocationKind::Send,
        prompt: ctx.prepare_prompt(facts)?,
        model: text("model"),
        effort: text("effort"),
        timeout: text("timeout"),
        workspace: ctx.root.clone(),
        readonly: spec["readonly"] == true,
        permissions: text("permissions").unwrap_or_else(|| "unrestricted".into()),
        conversation_id: text("conversation_id"),
        isolate_sessions: spec["dsh_session_isolated"].as_bool(),
    };
    let binary = text("binary")
        .filter(|s| !s.is_empty())
        .or_else(|| targets::resolve_target_binary(target))
        .ok_or_else(|| format!("target CLI \"{target}\" is not installed or not found on PATH."))?;
    let inv = drivers::build_invocation(target, &request)?;
    let (spawn, input, _cleanup) = invocation::encode(&binary, inv, cwd, &base, spec);
    execute(ctx, &git, spawn, input)
}

fn finish(ctx: &JobContext, job: &Value, started: Instant) -> i32 {
    record_outcome(ctx, job);
    let status = job["status"].as_str().unwrap_or("error");
    if status == "done" {
        let tag = |key: &str| ctx.spec[key].as_str().filter(|s| !s.is_empty());
        let effort = tag("effort").map_or_else(String::new, |e| format!(" effort={e}"));
        eprintln!(
            "[braid] target={} model={}{} permissions={} duration={:.1}s session={}",
            tag("target").unwrap_or_default(),
            tag("model").unwrap_or("default"),
            effort,
            tag("permissions").unwrap_or("unrestricted"),
            started.elapsed().as_secs_f64(),
            job["conversation_id"].as_str().unwrap_or("none")
        );
        if job["warnings"] != true
            && let Some(file) = job["progress_file"].as_str()
        {
            let _ = fs::remove_file(file);
        }
    }
    let body = job["result_file"]
        .as_str()
        .and_then(|path| fs::read_to_string(path).ok())
        .unwrap_or_default();
    let result = if status == "done" {
        body.as_str()
    } else {
        body.lines().nth(1).unwrap_or_default()
    };
    post_finish(ctx, job, result);
    if let Ok(cfg) = ctx.config()
        && let Some(name) = ctx.dir.file_name().and_then(|n| n.to_str())
    {
        let engine =
            braid_core::retention::Engine::new(&ctx.paths.home, delivery::file_ids::identities);
        let _ = engine.apply(
            name,
            &braid_core::retention::cleanup::Change::Retention {
                config: &cfg.config,
                now_ms: now_ms() as i64,
            },
            false,
        );
    }
    lifecycle::job_exit_code(status).into()
}

/// Execute a detached job worker (`braid _worker <job-id>`).
pub fn cmd_worker(job_id: &str) -> Result<i32, RuntimeError> {
    let started = Instant::now();
    let mut ctx = JobContext::load(job_id)?;
    if ctx.job["status"] != "running"
        || (!ctx.job["pid"].is_null() && ctx.job["pid"] != process::id())
    {
        return Ok(0);
    }
    ctx.job = register_worker(&ctx)?;
    let job = match launch(&mut ctx) {
        Ok(job) => job,
        Err(error) => publish_failure(&ctx, &error.message)?,
    };
    Ok(finish(&ctx, &job, started))
}
