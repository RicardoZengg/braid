//! Inventory is host-filtered, but deletion eligibility must include hidden jobs.
use super::super::context::index_root;
use super::{Control, artifacts, home, host_probes, list, name, project, text, workspace};
use braid_core::retention::Engine;
use braid_runtime::delivery::file_ids::identities;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant, SystemTime},
};

fn workspace_root(dir: &Path, state: &Value) -> Option<PathBuf> {
    let recorded = |v: &Value| {
        let path = Path::new(text(v).trim());
        path.is_absolute().then(|| path.to_owned())
    };
    recorded(&state["workspace_root"])
        .or_else(|| index_root(dir))
        .or_else(|| {
            list(&state["jobs"])
                .iter()
                .rev()
                .find_map(|j| recorded(&j["cwd"]))
        })
}

fn exists(root: &Path) -> Option<bool> {
    match fs::metadata(root) {
        Ok(meta) => Some(meta.is_dir()),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            Some(false)
        }
        Err(_) => None,
    }
}

fn inventory(dir: &Path) -> (u64, Vec<String>) {
    // Only byte totals have a TTL. Extra files and deletion blockers must stay live.
    type Sizes = HashMap<PathBuf, (SystemTime, Instant, u64)>;
    static SIZES: LazyLock<Mutex<Sizes>> = LazyLock::new(Default::default);
    const TTL: Duration = Duration::from_secs(10);
    let stamp = dir
        .join("state.json")
        .metadata()
        .and_then(|m| m.modified())
        .ok();
    let cached = SIZES.lock().ok().and_then(|cache| {
        let (mtime, at, size) = cache.get(dir)?;
        (Some(*mtime) == stamp && at.elapsed() < TTL).then_some(*size)
    });
    let mut stack = vec![dir.to_owned()];
    let mut bytes = 0u64;
    let mut extras = Vec::new();
    while let Some(path) = stack.pop() {
        for entry in fs::read_dir(&path).into_iter().flatten().flatten() {
            if path == dir {
                let key = entry.file_name().to_string_lossy().into_owned();
                if !matches!(key.as_str(), "state.json" | "state.lock" | "jobs")
                    && !key.starts_with("state.json.tmp-")
                    && !key.starts_with("state.lock.")
                {
                    extras.push(key);
                }
            }
            if cached.is_some() {
                continue;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                stack.push(entry.path());
            } else if kind.is_file()
                && let Ok(meta) = entry.metadata()
            {
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    extras.sort();
    if cached.is_none()
        && let Some(stamp) = stamp
        && let Ok(mut cache) = SIZES.lock()
    {
        cache.retain(|_, (_, at, _)| at.elapsed() < TTL);
        cache.insert(dir.to_owned(), (stamp, Instant::now(), bytes));
    }
    (cached.unwrap_or(bytes), extras)
}

fn summary(dir: &Path, ctx: &Control, engine: &Engine<'_>) -> Option<Value> {
    let active = &ctx.workspace;
    let id = name(dir);
    let file = dir.join("state.json");
    if id.starts_with('.') || file.is_symlink() || !file.is_file() || dir.join("jobs").is_symlink()
    {
        return None;
    }
    let state = fs::read(&file)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null);
    let jobs = list(&state["jobs"]);
    let mut counts =
        json!({"total":0,"running":0,"done":0,"error":0,"canceled":0,"attention":0,"archived":0});
    let mut last = None::<String>;
    let mut running = false;
    for job in jobs {
        let view = artifacts::inspect(dir, job);
        let status = text(&view["status"]);
        running |= status == "running";
        if !host_probes::is_job_visible_to_host(job, Some(ctx.host)) {
            continue;
        }
        let key = match status {
            "running" | "done" | "canceled" | "attention" => status,
            _ => "error",
        };
        for field in ["total", key] {
            counts[field] = (counts[field].as_u64().unwrap() + 1).into();
        }
        if !text(&job["archived_at"]).is_empty() {
            counts["archived"] = (counts["archived"].as_u64().unwrap() + 1).into();
        }
        if let Some(stamp) = [
            &view["finished_at"],
            &job["finished_at"],
            &job["started_at"],
        ]
        .into_iter()
        .map(text)
        .find(|s| !s.is_empty())
            && last.as_deref().is_none_or(|s| stamp > s)
        {
            last = Some(stamp.to_owned());
        }
    }
    if !jobs.is_empty() && counts["total"] == 0 {
        return None;
    }
    let root = workspace_root(dir, &state);
    let is_active = active.is_absolute()
        && (workspace::workspace_trajectory_dir(&home(), active).is_ok_and(|p| p == dir)
            || root.as_deref().is_some_and(|p| {
                p == active
                    || (cfg!(windows)
                        && p.to_string_lossy()
                            .eq_ignore_ascii_case(&active.to_string_lossy()))
            }));
    let (bytes, extras) = inventory(dir);
    let reason = if !state["jobs"].is_array() {
        Some("corrupt_state")
    } else if is_active {
        Some("active_workspace")
    } else if running {
        Some("has_running_jobs")
    } else if jobs.iter().any(|j| {
        matches!(
            text(&j["workflow"]["phase"]),
            "running" | "waiting_approval"
        )
    }) {
        Some("active_workflow")
    } else if !jobs.is_empty() {
        Some("not_empty")
    } else {
        engine.trajectory(id, active, false, true).reason_code
    };
    let with_extras = reason.is_none()
        || (matches!(reason, Some("has_config" | "has_extra_files"))
            && engine.trajectory(id, active, true, true).can_delete);
    let mut out = json!({"id":id,"trajectory_dir":dir,"workspace_root":root,
        "workspace_exists":root.as_deref().and_then(exists),"project":project(root.as_deref().unwrap_or(Path::new(""))),
        "is_active":is_active,"has_config":extras.iter().any(|s|s=="config.json"),"extra_files":extras,
        "can_delete":reason.is_none(),"can_delete_with_extras":with_extras,"delete_block_reason":reason,
        "bytes":bytes,"last_activity_at":last});
    if let Value::Object(map) = counts {
        out.as_object_mut().unwrap().extend(map);
    }
    Some(out)
}

pub(super) fn all(ctx: &Control) -> Value {
    let base = home();
    let engine = Engine::new(&base, identities);
    let dir = base.join("trajectories");
    let mut items = vec![];
    if !dir.is_symlink() {
        for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
            if entry.file_type().is_ok_and(|t| t.is_dir())
                && let Some(item) = summary(&entry.path(), ctx, &engine)
            {
                items.push(item);
            }
        }
    }
    items.sort_by(|a, b| {
        b["is_active"]
            .as_bool()
            .cmp(&a["is_active"].as_bool())
            .then_with(|| text(&b["last_activity_at"]).cmp(text(&a["last_activity_at"])))
            .then_with(|| text(&a["id"]).cmp(text(&b["id"])))
    });
    json!({"ok":true,"trajectories":items,"session_titles":ctx.titles})
}
