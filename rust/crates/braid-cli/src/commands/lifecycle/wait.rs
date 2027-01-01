use super::{family, inspect, lookup, observe, read_json, settled, text};
use crate::{Args, CliResult, home, paths, root, trajectory};
use braid_core::{
    DurationSpec, ErrorCategory,
    lifecycle::{self, Budget, WaitEvent, WaitOptions, WaitOutcome},
};
use serde_json::{Value, json};
use std::{
    io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

static SIGNALS: AtomicUsize = AtomicUsize::new(0);

// Only composite --wait owns the worker. A standalone `wait` must remain interruptible
// without canceling jobs launched by another process.
#[allow(
    unsafe_code,
    reason = "std has no portable SIGINT/SIGTERM registration API"
)]
fn install_signals() -> io::Result<()> {
    extern "C" fn notify(_: i32) {
        SIGNALS.fetch_add(1, Ordering::Relaxed);
    }
    unsafe extern "C" {
        fn signal(sig: i32, handler: extern "C" fn(i32)) -> usize;
    }
    for sig in [2, 15] {
        // SAFETY: same C ABI and signal numbers as the worker. No allocation, locking,
        // or channel operations can run in the process-lifetime signal handler.
        if unsafe { signal(sig, notify) } == usize::MAX {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

fn advisory(file: &str, job: &Value, last: &mut String) {
    let Some(s) = read_json(file) else { return };
    if s["execution_seq"].as_u64().unwrap_or(1)
        != job["workflow"]["execution_seq"].as_u64().unwrap_or(1)
    {
        return;
    }
    let signal = &s["stall_signal"];
    let kind = text(&signal["kind"]);
    if matches!(kind, "slow_thinking" | "waiting_tool") && signal["severity"] != "hard" {
        let key = format!("{}:{kind}", text(&s["last_progress_at"]));
        if *last != key {
            *last = key;
            eprintln!(
                "[braid] {kind}: no effective progress for {}s (continuing wait to keep Windows worker alive)",
                signal["silence_seconds"]
            );
        }
    }
}

fn owned_wait(root: &Path, dir: &Path, id: &str, budget: DurationSpec) -> CliResult<WaitOutcome> {
    install_signals()?;
    let siblings = family(&home(), root)?;
    let siblings = siblings.iter().map(PathBuf::as_path).collect::<Vec<_>>();
    let (tx, rx) = mpsc::channel();
    let (done, stop) = mpsc::channel::<()>();
    let mut opts = WaitOptions::new(budget);
    opts.cancel_on_signal = true;
    opts.events = Some(&rx);
    opts.siblings = &siblings;
    let job = if cfg!(windows) {
        let state = braid_core::reader::state::load_state(dir)?;
        super::list(&state["jobs"])
            .iter()
            .find(|job| job["id"] == id)
            .cloned()
            .unwrap_or_default()
    } else {
        Value::Null
    };
    // The core owns both the grace deadline and second-signal handling. The relay
    // never reads or writes process state on behalf of the signal handler.
    thread::scope(|scope| {
        scope.spawn(move || {
            let mut last = String::new();
            let mut ticks = 0_u32;
            loop {
                for _ in 0..SIGNALS.swap(0, Ordering::Relaxed).min(2) {
                    if tx.send(WaitEvent::SigInt).is_err() {
                        return;
                    }
                }
                if ticks.is_multiple_of(8)
                    && let Some(file) = job["progress_file"].as_str()
                {
                    advisory(file, &job, &mut last);
                }
                ticks = ticks.wrapping_add(1);
                if !matches!(
                    stop.recv_timeout(Duration::from_millis(25)),
                    Err(mpsc::RecvTimeoutError::Timeout)
                ) {
                    return;
                }
            }
        });
        let result = lifecycle::wait_for_job(dir, id, &opts);
        drop(done);
        Ok(result?)
    })
}

fn single(
    root: &Path,
    id: &str,
    budget: DurationSpec,
    cancel_on_signal: bool,
    stall_ms: Option<u64>,
) -> CliResult {
    let dir = trajectory(root)?;
    let outcome = if cancel_on_signal {
        owned_wait(root, &dir, id, budget)?
    } else {
        let mut opts = WaitOptions::new(budget);
        opts.stall_ms = stall_ms;
        lifecycle::wait_for_job(&dir, id, &opts).map_err(|e| {
            if e.category == ErrorCategory::NotFound {
                "job record disappeared from state.json".to_owned()
            } else {
                format!("wait failed: {:?}", e.category)
            }
        })?
    };
    if outcome.cancellation.as_ref().is_some_and(|r| r.interrupted) {
        return Ok(4);
    }
    let job = &outcome.jobs[0];
    if job["status"] == "running" {
        let current = inspect(job)?;
        if current["status"] == "running" {
            return observe(&current, outcome.early_exit.as_ref());
        }
        settled(&current, false)?;
        return Ok(lifecycle::job_exit_code(text(&current["status"])).into());
    }
    settled(job, false)?;
    Ok(outcome.exit_code.into())
}

pub fn wait_single(
    root: &Path,
    id: &str,
    budget: DurationSpec,
    cancel_on_signal: bool,
) -> CliResult {
    single(root, id, budget, cancel_on_signal, None)
}

fn stall_timeout(value: &Value) -> CliResult<Option<u64>> {
    let raw = text(value);
    let timeout = lifecycle::parse_optional_stall_timeout(value).map_err(|error| {
        let raw_trimmed = raw.trim();
        let detail = if error == "timeout_ceiling" {
            format!("timeout \"{raw_trimmed}\" exceeds maximum 120m ceiling")
        } else {
            format!("invalid timeout \"{raw_trimmed}\" (examples: none, 10m, 60m, 300s)")
        };
        format!("invalid --stall-timeout \"{raw}\" ({detail})")
    })?;
    Ok(timeout.map(|s| lifecycle::duration_to_ms(&json!(s)).unwrap_or_default() as u64))
}

pub(super) fn run(a: &Args) -> CliResult {
    let timeout = &a.opts["timeout"];
    if lifecycle::is_unlimited_timeout(timeout) {
        return Err(format!(
            "invalid --timeout \"{}\" (expected a finite duration, e.g. 100s or 20m)",
            text(timeout)
        )
        .into());
    }
    let budget = lifecycle::budget(Budget::Wait, timeout).map_err(|_| {
        format!(
            "invalid --timeout \"{}\" (examples: 100s, 20m)",
            text(timeout)
        )
    })?;
    let stall_ms = stall_timeout(&a.opts["stallTimeout"])?;
    let ids: Vec<_> = a
        .get("id")
        .into_iter()
        .chain(a.pos.iter().map(String::as_str))
        .collect();
    let ids = lifecycle::unique_wait_ids(&ids);
    if ids.len() < 2 {
        let found = lookup(a, ids.first().copied())?;
        return single(&found.root, text(&found.job["id"]), budget, false, stall_ms);
    }
    let dirs = family(&paths(a).home, &root()?)?;
    let dirs = dirs.iter().map(PathBuf::as_path).collect::<Vec<_>>();
    let mut options = WaitOptions::new(budget);
    options.stall_ms = stall_ms;
    options.fail_fast = a.flag("failFast");
    let outcome = match lifecycle::batch_wait(&dirs, &ids, &options) {
        Err(e) if e.category == ErrorCategory::NotFound => {
            for id in ids {
                lookup(a, Some(id))?;
            }
            return Err("job record disappeared from state.json".into());
        }
        result => result?,
    };
    if let Some(summary) = outcome.summary {
        println!("{summary}");
    } else {
        let mut newline = true;
        for (i, job) in outcome.jobs.iter().enumerate() {
            if i > 0 {
                print!("{}\n---\n\n", if newline { "" } else { "\n" });
            }
            newline = settled(job, false)?;
        }
    }
    Ok(outcome.exit_code.into())
}
