//! Read-only Git presentation is shared with the native CLI. Removal always
//! rechecks registration, active jobs and HEAD via the core managed bucket.
use super::{
    Control, Error, Reply, Workspace, fail, fs, home, list, state, text, trajectory, worker_state,
};
use braid_core::{
    reader::workspace::{git_common_dir, repo_root},
    retention::worktree::ManagedRepo,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
};

fn main_root(ws: &Path) -> Result<PathBuf, Error> {
    if ws.as_os_str().is_empty() {
        return Err(fail(400, "Missing workspace."));
    }
    let root = repo_root(ws, None).map_err(|_| fail(400, "Invalid workspace."))?;
    let common = git_common_dir(&root).map_err(|_| fail(400, "Invalid workspace."))?;
    Ok(common
        .as_deref()
        .and_then(Path::parent)
        .map(Path::to_owned)
        .unwrap_or(root))
}

fn bucket(root: &Path) -> Result<PathBuf, Error> {
    let dir = trajectory(root);
    let (slug, digest) = dir
        .file_name()
        .and_then(|v| v.to_str())
        .and_then(|s| s.rsplit_once('-'))
        .filter(|(_, digest)| digest.is_ascii() && digest.len() >= 10)
        .ok_or_else(|| fail(400, "Invalid workspace."))?;
    Ok(home()
        .join("worktrees")
        .join(format!("{slug}-{}", &digest[..10])))
}

fn cli(root: &Path, args: &[&str]) -> Reply {
    let unavailable = || fail(400, "Native worktree command unavailable.");
    let exe = std::env::current_exe().map_err(|_| unavailable())?;
    if exe.file_stem().and_then(|name| name.to_str()) != Some("braid") {
        return Err(unavailable());
    }
    let mut command = Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command
        .current_dir(root)
        .arg("worktree")
        .args(args)
        .arg("--json")
        .env("BRAID_HOME", home())
        .env("BRAID_NATIVE_WORKER", "1")
        .env_remove("ANTIGRAVITY_SIDECAR_UI_TOKEN")
        .env_remove("ANTIGRAVITY_CSRF_TOKEN")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|_| unavailable())?;
    let value: Value = serde_json::from_slice(&output.stdout).map_err(|_| unavailable())?;
    if !value.is_object() || (value["ok"] == true && !output.status.success()) {
        return Err(unavailable());
    }
    Ok(value)
}

fn same(a: &Path, b: &Path) -> bool {
    a == b
        || (cfg!(windows)
            && a.to_string_lossy()
                .replace('/', "\\")
                .eq_ignore_ascii_case(&b.to_string_lossy().replace('/', "\\")))
}

fn enrich(root: &Path, worktrees: &mut [Value]) -> Result<(), Error> {
    if worktrees.is_empty() {
        return Ok(());
    }
    let family = Workspace::open(&home(), root, None)
        .and_then(|w| w.resolve_family_trajectories())
        .map_err(|_| fail(400, "Cannot resolve worktree repository family."))?;
    let mut records = vec![];
    for entry in family {
        let dir = &entry.trajectory_dir;
        if dir.is_symlink()
            || dir.join("state.json").is_symlink()
            || !dir.join("state.json").is_file()
        {
            continue;
        }
        let data = state::load_state(dir).map_err(|_| fail(400, "Cannot read worktree state."))?;
        let id = dir
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        records.push((entry, id, data));
    }
    for wt in worktrees {
        let path = Path::new(text(&wt["path"]));
        let branch = text(&wt["branch"]);
        let name = text(&wt["name"]);
        let mut owner = None;
        let mut count = 0;
        let mut running = Vec::new();
        let mut latest = None;
        let mut latest_id = Value::Null;
        let mut latest_at = "";
        let mut latest_status = Value::Null;
        for (entry, id, data) in &records {
            if owner.is_none()
                && (same(path, &entry.workspace_root)
                    || entry.worktree_name.as_deref() == Some(name))
            {
                owner = Some(id);
            }
            for job in list(&data["jobs"]) {
                if job["worktree_name"] != name
                    && !same(Path::new(text(&job["worktree_path"])), path)
                {
                    continue;
                }
                count += 1;
                let status = if matches!(text(&job["status"]), "running" | "queued") {
                    state::inspect_job(job, &json!({"state":worker_state(job)}))
                        .map_err(|_| fail(400, "Unable to inspect worktree job."))?["status"]
                        .clone()
                } else {
                    job["status"].clone()
                };
                if status == "running" {
                    running.push(&job["id"]);
                }
                let at = job["finished_at"]
                    .as_str()
                    .unwrap_or_else(|| text(&job["started_at"]));
                if latest.is_none() || latest_at < at {
                    latest = Some(id);
                    latest_id = job["id"].clone();
                    latest_at = at;
                    latest_status = status;
                }
            }
        }
        let info = json!({"repo_root":root,"trajectory_id":latest.or(owner),"job_count":count,
            "running_count":running.len(),"running_job_ids":running,"latest_job_id":latest_id,
            "latest_job_status":latest_status,"latest_job_at":(!latest_at.is_empty()).then_some(latest_at),
            "merge_diff_cmd":format!("git diff HEAD...{branch}"),"merge_cmd":format!("git merge --no-ff {branch}")});
        wt.as_object_mut()
            .ok_or_else(|| fail(400, "Invalid worktree."))?
            .extend(info.as_object().unwrap().clone());
    }
    Ok(())
}

fn inventory(root: &Path) -> Reply {
    let dir = bucket(root)?;
    if !dir.exists() && !root.join(".git/worktrees").exists() {
        return Ok(json!({"ok":true,"repo_root":root,"worktrees":[]}));
    }
    let mut out = cli(root, &["list"])?;
    if out["ok"] != true {
        return Err((400, out));
    }
    let rows = out["worktrees"]
        .as_array_mut()
        .ok_or_else(|| fail(400, "Invalid worktree inventory."))?;
    enrich(root, rows)?;
    Ok(json!({"ok":true,"repo_root":root,"worktrees":rows}))
}

fn all() -> Value {
    let mut roots = BTreeSet::new();
    let mut rows = vec![];
    let base = home().join("trajectories");
    if !base.is_symlink()
        && let Ok(items) = fs::read_dir(base)
    {
        for item in items.flatten() {
            let dir = item.path();
            if !item.file_type().is_ok_and(|t| t.is_dir()) || dir.join("state.json").is_symlink() {
                continue;
            }
            let Ok(data) = state::load_state(&dir) else {
                continue;
            };
            let Some(ws) = data["workspace_root"].as_str().or_else(|| {
                list(&data["jobs"])
                    .iter()
                    .find_map(|job| job["cwd"].as_str())
            }) else {
                continue;
            };
            let path = Path::new(ws);
            if !path.is_absolute() || !path.is_dir() {
                continue;
            }
            if let Ok(root) = main_root(path)
                && roots.insert(root.clone())
                && let Ok(mut inv) = inventory(&root)
                && let Some(trees) = inv["worktrees"].as_array_mut()
            {
                rows.append(trees);
            }
        }
    }
    json!({"ok":true,"worktrees":rows})
}

fn cleanup(root: &Path, path: &Path, force: bool) -> Reply {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let removed = ManagedRepo::open(&home(), root).and_then(|repo| {
        let plan = repo.plan_worktree_cleanup(path, force)?;
        repo.cleanup(&plan)
    });
    match removed {
        Ok(result) if result.directory_removed => Ok(
            json!({"ok":true,"path":path,"name":name,"branch":format!("braid/{name}"),"branch_deleted":result.branch_deleted}),
        ),
        Err(e) if matches!(e.to_string().as_str(), "active_jobs" | "dirty_worktree") => {
            let active = e.to_string() == "active_jobs";
            let data = inventory(root).unwrap_or_default();
            let wt = list(&data["worktrees"])
                .iter()
                .find(|wt| wt["name"] == name.as_ref())
                .unwrap_or(&Value::Null);
            let body = if active {
                let ids = list(&wt["running_job_ids"]);
                let joined = ids.iter().map(text).collect::<Vec<_>>().join(", ");
                json!({"ok":false,"active_jobs":ids,"error":format!("Cannot remove worktree \"{name}\": running job(s) still active ({joined}).")})
            } else {
                let count = wt["dirty_count"].as_u64().unwrap_or(1);
                json!({"ok":false,"dirty":true,"dirty_count":count,"error":format!("Worktree \"{name}\" has {count} uncommitted change(s); commit/stash them or pass --force to remove.")})
            };
            Err((409, body))
        }
        _ => Err(fail(400, format!("Failed to remove worktree \"{name}\"."))),
    }
}

pub(super) fn execute(ctx: &Control) -> Reply {
    let p = &ctx.payload;
    if ctx.action == "worktree:list" && p["allWorkspaces"] == true {
        return Ok(all());
    }
    let root = main_root(&ctx.workspace)?;
    if ctx.action == "worktree:list" {
        return inventory(&root);
    }
    let target = ["name", "path"]
        .iter()
        .map(|k| text(&p[*k]).trim())
        .find(|s| !s.is_empty())
        .unwrap_or_default();
    let preflight = ctx.action == "worktree:preflight";
    if target.is_empty() {
        return Err(fail(
            400,
            if preflight {
                "Missing worktree name or path."
            } else {
                "Worktree name or path is required."
            },
        ));
    }
    let dir = bucket(&root)?;
    let path = dir.join(target);
    if path.parent().is_none_or(|p| !same(p, &dir))
        || target.starts_with('-')
        || path.components().any(|p| p == Component::ParentDir)
        || dir.is_symlink()
        || dir.parent().is_some_and(Path::is_symlink)
        || path.is_symlink()
    {
        let verb = if preflight { "preflight" } else { "remove" };
        return Err(fail(
            400,
            format!("Refusing to {verb} path outside managed worktree directory: {target}"),
        ));
    }
    if !preflight {
        return cleanup(&root, &path, p["force"] == true);
    }
    let raw = if p["target_ref"].is_null() {
        &p["targetRef"]
    } else {
        &p["target_ref"]
    };
    let reference = text(raw).trim();
    if (!raw.is_null() && !raw.is_string())
        || reference.starts_with('-')
        || reference.chars().any(char::is_control)
    {
        return Err(fail(400, "Invalid target ref."));
    }
    let mut args = vec!["summary", target];
    if !reference.is_empty() {
        args.extend(["--target", reference]);
    }
    let summary = cli(&root, &args)?;
    let mut out = summary["preflight"].clone();
    if !out.is_object() {
        return Err((400, summary));
    }
    out["preflight"] = summary["preflight"].clone();
    out["summary"] = summary["summary"].clone();
    out["ok"] = (summary["ok"] == true && out["ok"] == true).into();
    out["delivery_summary"] = summary;
    if out["ok"] == true {
        Ok(out)
    } else {
        Err((400, out))
    }
}
