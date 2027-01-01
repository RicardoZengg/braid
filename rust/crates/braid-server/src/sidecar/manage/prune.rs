use super::{Control, Reply, Value, fail, home, json, list, lock, text};
use braid_core::retention::Engine;
use braid_runtime::delivery::file_ids::identities;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

fn indexes(home: &Path) -> Vec<PathBuf> {
    let dir = home.join("repo-index");
    if dir.is_symlink() {
        return vec![];
    }
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let path = e.path();
            (e.file_type().ok()?.is_file() && path.extension()? == "json").then_some(path)
        })
        .collect()
}

fn matches(row: &Value, dir: &Path) -> bool {
    let path = text(&row["trajectory_dir"]);
    Path::new(path) == dir || (cfg!(windows) && path.eq_ignore_ascii_case(&dir.to_string_lossy()))
}

fn indexed_root(home: &Path, dir: &Path) -> Option<String> {
    indexes(home).iter().find_map(|p| {
        let data: Value = serde_json::from_slice(&fs::read(p).ok()?).ok()?;
        list(&data["trajectories"])
            .iter()
            .find(|row| matches(row, dir))?["workspace_root"]
            .as_str()
            .map(str::to_owned)
    })
}

fn remove_from_index(home: &Path, dir: &Path) -> usize {
    let mut removed = 0;
    for path in indexes(home) {
        let count = lock::with_lock(&lock::named_lock_path(&path), Default::default(), || {
            // A concurrent job may already have registered the same path again.
            if dir.try_exists()?
                || home.join("repo-index").is_symlink()
                || !fs::symlink_metadata(&path)?.is_file()
            {
                return Ok(0);
            }
            let mut index: Value = serde_json::from_slice(&fs::read(&path)?)?;
            let Some(rows) = index.get_mut("trajectories").and_then(Value::as_array_mut) else {
                return Ok(0);
            };
            let before = rows.len();
            rows.retain(|row| !matches(row, dir));
            let count = before - rows.len();
            if count > 0 {
                if rows.is_empty() {
                    fs::remove_file(&path)?;
                } else {
                    lock::write_atomic(&path, format!("{index:#}\n").as_bytes())?;
                }
            }
            Ok(count)
        });
        removed += count.unwrap_or(0);
    }
    removed
}

pub(super) fn remove(ctx: &Control) -> Reply {
    let p = &ctx.payload;
    let id = p["trajectoryId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| text(&p["id"]))
        .trim();
    if id.is_empty() {
        return Err(fail(400, "Missing trajectoryId."));
    }
    let home = home();
    let engine = Engine::new(&home, identities);
    let dry = p["dryRun"] == true;
    let extras = p["includeExtras"] == true;
    let mut result = engine.trajectory(id, &ctx.workspace, extras, true);
    if !dry && result.reason_code == Some("pending_artifacts") {
        let _ = engine.retry_artifacts(id, false);
        result = engine.trajectory(id, &ctx.workspace, extras, true);
    }
    let mut body = json!({"ok":false,"deleted":false,"dry_run":dry,"can_delete":false});
    if let Some(code @ ("not_found" | "unsafe_path" | "invalid_id")) = result.reason_code {
        let (status, error) = match code {
            "not_found" => (404, format!("Trajectory \"{id}\" not found.")),
            "unsafe_path" => (
                400,
                format!(
                    "Refusing to operate on symbolic link or non-directory trajectory \"{id}\"."
                ),
            ),
            _ => (400, "Invalid trajectoryId.".into()),
        };
        body["status"] = json!(status);
        body["code"] = code.into();
        body["error"] = error.into();
        return Err((status, body));
    }
    let dir = home.join("trajectories").join(id);
    let mut files = Vec::new();
    let mut count = 0;
    if !matches!(
        result.reason_code,
        Some("no_state" | "read_error" | "corrupt_state")
    ) && super::safe_dir(&dir)
        && let Ok(bytes) = fs::read(dir.join("state.json"))
        && let Ok(state) = serde_json::from_slice::<Value>(&bytes)
    {
        let jobs = list(&state["jobs"]);
        count = jobs.len();
        let root = state["workspace_root"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| indexed_root(&home, &dir))
            .or_else(|| {
                jobs.iter()
                    .rev()
                    .find_map(|job| job["cwd"].as_str().map(str::to_owned))
            });
        let exists = root.as_ref().and_then(|root| match fs::metadata(root) {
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
        });
        files = fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| {
                !matches!(name.as_str(), "state.json" | "state.lock" | "jobs")
                    && !name.starts_with("state.json.tmp-")
                    && !name.starts_with("state.lock.")
            })
            .collect();
        files.sort();
        body = json!({"id":id,"trajectory_dir":dir,"workspace_root":root,"workspace_exists":exists,"has_config":files.iter().any(|f|f=="config.json"),"extra_files":files,"dry_run":dry});
    }
    if result.can_delete && !dry {
        result = engine.trajectory(id, &ctx.workspace, extras, false);
    }
    body["ok"] = result.can_delete.into();
    body["deleted"] = result.deleted.into();
    if result.deleted {
        body["repo_index_removed"] = json!(remove_from_index(&home, &dir));
        body["status"] = 200.into();
        return Ok(body);
    }
    body["can_delete"] = result.can_delete.into();
    body["reason_code"] = json!(result.reason_code);
    if body["id"].is_string() {
        body["is_active"] = json!(result.reason_code == Some("active_workspace"));
    }
    let Some(reason) = result.reason_code else {
        body["status"] = 200.into();
        return Ok(body);
    };
    let status = match reason {
        "not_found" | "no_state" => 404,
        "delete_failed" => 500,
        _ => 409,
    };
    let error = match reason {
        "active_workspace" => "Cannot delete the currently active workspace trajectory.".into(),
        "has_running_jobs" => {
            "Trajectory still has running job(s); stop and remove jobs first.".into()
        }
        "active_workflow" | "not_empty" => {
            format!("Trajectory still has {count} job(s); clear jobs first.")
        }
        "launching_job" => {
            "Trajectory has an in-flight or unrecorded job spec; refusing deletion.".into()
        }
        "has_config" => {
            "Trajectory contains config.json; explicit confirmation is required to delete it."
                .into()
        }
        "has_extra_files" => format!(
            "Trajectory contains extra file(s) ({}); confirm to delete.",
            files.join(", ")
        ),
        "corrupt_state" => {
            "Trajectory state.json contains corrupted JSON; refusing deletion.".into()
        }
        "no_state" => "Trajectory is missing state.json.".into(),
        _ => format!("Cannot remove trajectory \"{id}\": {reason}."),
    };
    if let Some(trash) = result.quarantine {
        body["partial"] = true.into();
        body["quarantine"] = json!(trash);
    }
    body["status"] = json!(status);
    body["error"] = error.into();
    Err((status, body))
}
