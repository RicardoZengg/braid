use super::{Args, CliResult, Engine, entries, read_state};
use braid_core::lock;
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

fn same_dir(left: &str, right: &Path) -> bool {
    let path = Path::new(left);
    path == right
        || (cfg!(windows) && left.eq_ignore_ascii_case(&right.to_string_lossy()))
        || (!left.is_empty()
            && fs::canonicalize(path).is_ok_and(|p| right.canonicalize().is_ok_and(|r| p == r)))
}

fn indexes(home: &Path) -> impl Iterator<Item = PathBuf> {
    entries(&home.join("repo-index"))
        .unwrap_or_default()
        .into_iter()
        .filter_map(|entry| {
            let path = entry.path();
            (entry.file_type().ok()?.is_file() && path.extension()? == "json").then_some(path)
        })
}

fn indexed_root(home: &Path, dir: &Path) -> Option<String> {
    indexes(home).find_map(|index| {
        let data: Value = serde_json::from_slice(&fs::read(index).ok()?).ok()?;
        data["trajectories"].as_array()?.iter().find_map(|row| {
            if same_dir(row["trajectory_dir"].as_str()?, dir) {
                return row["workspace_root"].as_str().map(str::to_owned);
            }
            None
        })
    })
}

#[derive(Default, Serialize)]
pub(super) struct IndexReport {
    pub matched_entries: usize,
    pub removed_entries: usize,
    removed_files: Vec<PathBuf>,
    updated_files: Vec<PathBuf>,
}

// Single-trajectory pruning unlinks only its own stale references. Doctor also
// handles malformed rows and older index formats; unrelated fields survive.
pub(super) fn repair_indexes(home: &Path, only: Option<&Path>, dry: bool) -> IndexReport {
    let mut report = IndexReport::default();
    for index in indexes(home) {
        let Ok(raw) = fs::read(&index) else { continue };
        let Ok(mut data) = serde_json::from_slice::<Value>(&raw) else {
            continue;
        };
        let Some(rows) = data.get_mut("trajectories").and_then(Value::as_array_mut) else {
            continue;
        };
        let keep = |row: &Value| {
            let Some(dir) = row["trajectory_dir"].as_str().filter(|s| !s.is_empty()) else {
                return only.is_some();
            };
            only.is_some_and(|target| !same_dir(dir, target))
                || !matches!(Path::new(dir).try_exists(), Ok(false))
        };
        let count = rows.iter().filter(|row| !keep(row)).count();
        report.matched_entries += count;
        if dry || count == 0 {
            continue;
        }
        let _ = lock::with_lock(&lock::named_lock_path(&index), Default::default(), || {
            if home.join("repo-index").is_symlink()
                || !fs::symlink_metadata(&index)?.is_file()
                || fs::read(&index)? != raw
            {
                return Ok(());
            }
            let rows = data["trajectories"].as_array_mut().unwrap();
            let before = rows.len();
            rows.retain(keep);
            let removed = before - rows.len();
            if removed == 0 {
                return Ok(());
            }
            if rows.is_empty() {
                fs::remove_file(&index)?;
                report.removed_files.push(index.clone());
            } else {
                lock::write_atomic(&index, format!("{data:#}\n").as_bytes())?;
                report.updated_files.push(index.clone());
            }
            report.removed_entries += removed;
            Ok(())
        });
    }
    report
}

pub(super) struct Inspection {
    pub meta: Value,
    pub reason: Option<&'static str>,
    pub error: String,
}

pub(super) fn inspect(
    engine: &Engine<'_>,
    home: &Path,
    workspace: &Path,
    id: &str,
    force: bool,
) -> Inspection {
    let plan = engine.trajectory(id, workspace, force, true);
    let reason = plan.reason_code;
    let directory = home.join("trajectories").join(id);
    let mut meta = json!({"has_config":false, "extra_files":[]});
    let mut count = 0;
    let mut extras = vec![];
    let mut state_error = None;
    // Never inspect a path rejected by the engine's name/canonical-child checks.
    if !matches!(
        reason,
        Some("invalid_id" | "unsafe_path" | "not_found" | "read_error")
    ) {
        match read_state(&directory) {
            Ok(state) => {
                let jobs = state["jobs"].as_array().unwrap();
                count = jobs.len();
                let root = state["workspace_root"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .or_else(|| indexed_root(home, &directory))
                    .or_else(|| {
                        jobs.iter()
                            .rev()
                            .find_map(|j| j["cwd"].as_str().map(str::to_owned))
                    });
                let exists = root.as_ref().and_then(|r| match fs::metadata(r) {
                    Ok(m) => Some(m.is_dir()),
                    Err(e)
                        if matches!(
                            e.kind(),
                            io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
                        ) =>
                    {
                        Some(false)
                    }
                    Err(_) => None,
                });
                for entry in entries(&directory).unwrap_or_default() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if !matches!(name.as_str(), "state.json" | "state.lock" | "jobs")
                        && !name.starts_with("state.json.tmp-")
                        && !name.starts_with("state.lock.")
                    {
                        extras.push(name);
                    }
                }
                meta = json!({"id":id, "trajectory_dir":directory, "workspace_root":root,
                    "workspace_exists":exists, "has_config":extras.iter().any(|s| s == "config.json"), "extra_files":extras});
            }
            Err(e) => state_error = Some(e.to_string()),
        }
    }
    let error = match reason {
        None => String::new(),
        Some("invalid_id") => "Invalid trajectoryId.".into(),
        Some("not_found") => format!("Trajectory \"{id}\" not found."),
        Some("no_state") => "Trajectory is missing state.json.".into(),
        Some("corrupt_state") => {
            state_error.unwrap_or_else(|| "Trajectory state.json jobs is invalid.".into())
        }
        Some("unsafe_path") => {
            format!("Refusing to operate on symbolic link or non-directory trajectory \"{id}\".")
        }
        Some("active_workspace") => {
            "Cannot delete the currently active workspace trajectory.".into()
        }
        Some("has_running_jobs") => {
            "Trajectory still has running job(s); stop and remove jobs first.".into()
        }
        Some("active_workflow" | "not_empty") => {
            format!("Trajectory still has {count} job(s); clear jobs first.")
        }
        Some("launching_job") => {
            "Trajectory has an in-flight or unrecorded job spec; refusing deletion.".into()
        }
        Some("has_config") => {
            "Trajectory contains config.json; explicit confirmation is required to delete it."
                .into()
        }
        Some("has_extra_files") => format!(
            "Trajectory contains extra file(s) ({}); confirm to delete.",
            extras.join(", ")
        ),
        Some(other) => format!("Cannot remove trajectory \"{id}\": {other}."),
    };
    Inspection {
        meta,
        reason,
        error,
    }
}

fn single(a: &Args, home: &Path, workspace: &Path, engine: &Engine<'_>) -> CliResult {
    let id = a
        .get("trajectory")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("`braid prune --trajectory <id>` requires a trajectory id.")?;
    let dry = a.flag("dryRun");
    let force = a.flag("force");
    let mut check = inspect(engine, home, workspace, id, force);
    if !dry && check.reason == Some("pending_artifacts") {
        engine.retry_artifacts(id, false)?;
        check = inspect(engine, home, workspace, id, force);
    }
    if check.reason.is_some() {
        return Err(check.error.into());
    }
    let mut data = check.meta;
    if dry {
        data["can_delete"] = json!(true);
        data["is_active"] = json!(false);
        data["reason_code"] = Value::Null;
    } else {
        let result = engine.trajectory(id, workspace, force, false);
        if !result.deleted {
            return Err(format!(
                "Cannot remove trajectory \"{id}\": {}.",
                result.reason_code.unwrap_or("delete_failed")
            )
            .into());
        }
        let dir = home.join("trajectories").join(id);
        data["repo_index_removed"] = json!(repair_indexes(home, Some(&dir), false).removed_entries);
    }
    if a.flag("json") {
        data["ok"] = json!(true);
        data["status"] = json!(200);
        data["dry_run"] = json!(dry);
        data["deleted"] = json!(!dry);
        println!("{data:#}");
    } else {
        let verb = if dry { "Would remove" } else { "Removed" };
        println!("{verb} workspace trajectory \"{id}\".");
    }
    Ok(0)
}

pub(super) fn prune(a: &Args, home: &Path, workspace: &Path, engine: &Engine<'_>) -> CliResult {
    if a.opts.get("trajectory").is_some() {
        return single(a, home, workspace, engine);
    }
    if !a.flag("all") {
        return Err("`braid prune --empty-workspaces` requires `--all` to confirm scanning all trajectories.".into());
    }
    let dry = a.flag("dryRun");
    let mut matched = vec![];
    let mut deleted = vec![];
    let mut skipped = vec![];
    for entry in entries(&home.join("trajectories"))? {
        let kind = entry.file_type()?;
        let id = entry.file_name().to_string_lossy().into_owned();
        if !(kind.is_dir() || kind.is_symlink()) || id.starts_with('.') {
            continue;
        }
        let check = inspect(engine, home, workspace, &id, false);
        let item = check.meta;
        if let Some(reason) = check.reason {
            skipped.push(json!({"id":id,"reason":reason,"error":check.error,
                "has_config":item["has_config"],"extra_files":item["extra_files"]}));
            continue;
        }
        matched.push(json!({"id":id, "workspace_root":item["workspace_root"], "workspace_exists":item["workspace_exists"]}));
        if !dry {
            let result = engine.trajectory(&id, workspace, false, false);
            if result.deleted {
                repair_indexes(home, Some(&entry.path()), false);
                deleted.push(id);
            } else {
                skipped.push(json!({"id":id,"reason":"delete_failed","error":format!("Cannot remove trajectory \"{id}\": {}.", result.reason_code.unwrap_or("delete_failed"))}));
            }
        }
    }
    if a.flag("json") {
        println!(
            "{:#}",
            json!({"ok":true, "dry_run":dry, "matched":matched, "deleted":deleted,"skipped":skipped})
        );
    } else {
        let (verb, count) = if dry {
            ("Would remove", matched.len())
        } else {
            ("Removed", deleted.len())
        };
        println!(
            "{verb} {count} empty workspace trajectory record(s) (skipped {}).",
            skipped.len()
        );
        for item in skipped {
            if matches!(
                item["reason"].as_str(),
                Some("has_config" | "has_extra_files")
            ) {
                println!(
                    "  skipped {}: {}",
                    item["id"].as_str().unwrap(),
                    item["error"].as_str().unwrap()
                );
            }
        }
    }
    Ok(0)
}
