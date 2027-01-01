//! Cache only successfully read regular files. Never infer in-place writes from a directory mtime.
use super::{name, text, timestamp};
use braid_core::{
    observation,
    process::{IdentityCheckResult, ProcessIdentity},
};
use braid_runtime::{delivery::file_ids, host_probes};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::Instant,
};

struct Cached {
    identity: String,
    used: Instant,
    value: Value,
}

fn cached(path: &Path, result: bool, read: impl FnOnce() -> Option<Value>) -> Option<Value> {
    type Cache = Mutex<HashMap<(PathBuf, bool), Cached>>;
    static FILES: LazyLock<Cache> = LazyLock::new(Default::default);
    let key = (path.to_owned(), result);
    let identity = file_ids::identities(std::slice::from_ref(&key.0))
        .ok()?
        .pop()?;
    if let Ok(mut cache) = FILES.lock()
        && let Some(entry) = cache.get_mut(&key)
        && entry.identity == identity
    {
        entry.used = Instant::now();
        return Some(entry.value.clone());
    }
    let value = read()?;
    if let Ok(mut cache) = FILES.lock() {
        if cache.len() >= 4096
            && let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, v)| v.used)
                .map(|(k, _)| k.clone())
        {
            cache.remove(&oldest);
        }
        cache.insert(
            key,
            Cached {
                identity,
                used: Instant::now(),
                value: value.clone(),
            },
        );
    }
    Some(value)
}

pub(super) fn read_json(path: &Path) -> Option<Value> {
    cached(path, false, || {
        serde_json::from_slice(&fs::read(path).ok()?).ok()
    })
}

fn contained(dir: &Path, path: &Path) -> bool {
    if !path.is_absolute() || !path.is_file() || path.is_symlink() || dir.is_symlink() {
        return false;
    }
    if path.parent() == Some(dir)
        || path.parent() == Some(dir.join("jobs").as_path()) && !dir.join("jobs").is_symlink()
    {
        return true;
    }
    matches!((dir.canonicalize(), path.canonicalize()), (Ok(base),Ok(file)) if file.starts_with(&base))
}

pub(super) fn file_path<'a>(dir: &Path, v: &'a Value) -> Option<&'a Path> {
    let path = Path::new(v.as_str()?);
    contained(dir, path).then_some(path)
}

pub(super) fn read_text(path: &Path, cap: u64, tail: bool) -> Option<Value> {
    let mut file = fs::File::open(path).ok()?;
    if tail {
        let start = file.metadata().ok()?.len().saturating_sub(cap);
        file.seek(SeekFrom::Start(start)).ok()?;
    }
    let mut bytes = Vec::new();
    file.take(cap).read_to_end(&mut bytes).ok()?;
    if !tail
        && let Err(err) = std::str::from_utf8(&bytes)
        && err.error_len().is_none()
    {
        bytes.truncate(err.valid_up_to());
    }
    Some(String::from_utf8_lossy(&bytes).into_owned().into())
}

pub(super) fn check_process(pid: &Value, identity: &Value) -> Value {
    let pid = pid
        .as_u64()
        .and_then(|p| u32::try_from(p).ok())
        .filter(|p| *p > 1);
    let (state, reason) = match pid.map(ProcessIdentity::probe) {
        None => ("unknown", "startup_pending"),
        Some(Err(_)) => ("unknown", "identity_unavailable"),
        Some(Ok(None)) => ("exited", "pid_absent"),
        Some(Ok(Some(actual))) => match serde_json::from_value::<ProcessIdentity>(identity.clone())
        {
            Err(_) => ("unknown", "missing_identity"),
            Ok(id) if id.pid != actual.pid => ("unknown", "inconsistent_pid"),
            Ok(id) => match id.compare(&actual) {
                IdentityCheckResult::Matched => ("matched", "creation_time_matches"),
                IdentityCheckResult::Reused => ("reused", "creation_time_changed"),
                _ => ("unknown", "identity_unavailable"),
            },
        },
    };
    json!({"state":state,"reason":reason,"checked_at":timestamp()})
}

pub(super) fn settled(job: &Value) -> bool {
    matches!(
        text(&job["status"]),
        "done" | "error" | "attention" | "crashed" | "canceled"
    )
}

fn inspect_with(dir: &Path, job: &Value, result_exists: bool, meta: Option<&Value>) -> Value {
    if settled(job) {
        return json!({"status":job["status"]});
    }
    let mut check = check_process(&job["pid"], &job["worker_identity"]);
    if check["reason"] == "missing_identity"
        && job["worker_identity"].is_null()
        && job["worker_started_at"].is_null()
    {
        check["reason"] = "startup_pending".into();
    }
    let mut facts = json!({"worker_check":check,"result_exists":result_exists,"final":meta});
    if let Some(spec) = job["spec_file"].as_str().filter(|s| !s.is_empty()) {
        let marker = Path::new(spec).with_added_extension("cancel");
        if contained(dir, &marker) {
            facts["cancel_marker"] = read_text(&marker, 128, false).unwrap_or_default();
        }
    }
    observation::inspect_job(job, &facts)
}

pub(super) fn inspect(dir: &Path, job: &Value) -> Value {
    if settled(job) {
        return json!({"status":job["status"]});
    }
    inspect_with(
        dir,
        job,
        file_path(dir, &job["result_file"]).is_some(),
        terminal_meta(dir, job).as_ref(),
    )
}

fn terminal_meta(dir: &Path, job: &Value) -> Option<Value> {
    let file = job["result_file"].as_str().filter(|s| !s.is_empty())?;
    let status = Path::new(file).with_added_extension("status.json");
    // Missing is a legacy first execution; unreadable must not resurrect a stale reply.
    if contained(dir, &status) {
        Some(read_json(&status).unwrap_or_default())
    } else if status.is_absolute()
        && matches!(status.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    {
        None
    } else {
        Some(Value::Null)
    }
}

fn telemetry(job: &Value) -> Option<Value> {
    let id = job["conversation_id"].as_str().filter(|s| !s.is_empty())?;
    match text(&job["target"]) {
        "agy" => host_probes::read_agy_session_telemetry(id, None),
        "codex" => host_probes::read_codex_rollout_telemetry(id, None),
        _ => None,
    }
}

pub(in super::super) fn read_row(dir: &Path, job: &Value, result_cap: u64) -> Value {
    let result = file_path(dir, &job["result_file"]);
    let meta = terminal_meta(dir, job);
    let inspection = inspect_with(dir, job, result.is_some(), meta.as_ref());
    let mut row = json!({"job":job,"trajectory":name(dir),"inspection":inspection,"native_telemetry":telemetry(job)});
    for (field, source) in [("spec", "spec_file"), ("progress", "progress_file")] {
        if let Some(path) = file_path(dir, &job[source]) {
            row[field] = read_json(path).unwrap_or_default();
        }
    }
    if let Some(meta) = meta {
        row["final"] = meta;
    }
    if result_cap != 0
        && let Some(path) = result
    {
        let read = || read_text(path, result_cap, false);
        let body = if result_cap == 4096 {
            cached(path, true, read)
        } else {
            read()
        };
        if let Some(body) = body {
            row["result"] = body;
        }
    }
    row
}
