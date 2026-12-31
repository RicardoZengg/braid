use super::{Repo, Workspace, core_error, jobs, paths, same_path, state, summary, text};
use braid_core::retention::worktree::ManagedRepo;
use serde_json::{Value, json};
use std::path::Path;

fn enrich(repo: &Repo, rows: &mut [Value]) -> Result<(), String> {
    if rows.is_empty() {
        return Ok(());
    }
    for row in rows.iter_mut() {
        let branch = text(&row["branch"]);
        let mut extra = json!({"repo_root":repo.main,"trajectory_id":null,"job_count":0,"running_count":0,
            "running_job_ids":[],"latest_job_id":null,"latest_job_at":null,"latest_job_status":null,
            "merge_diff_cmd":format!("git diff HEAD...{branch}"),"merge_cmd":format!("git merge --no-ff {branch}")});
        row.as_object_mut()
            .unwrap()
            .append(extra.as_object_mut().unwrap());
    }
    let family = Workspace::open(&paths().home, &repo.main, None)
        .and_then(|ws| ws.resolve_family_trajectories())
        .map_err(core_error)?;
    for item in family {
        let dir = item.trajectory_dir;
        if dir.is_symlink() || dir.join("state.json").is_symlink() {
            return Err("unsafe trajectory path".into());
        }
        if !dir.join("state.json").is_file() {
            continue;
        }
        let state = state::load_state(&dir).map_err(core_error)?;
        let trajectory = dir.file_name().and_then(|s| s.to_str());
        for row in rows.iter_mut() {
            let path = Path::new(text(&row["path"])).to_owned();
            if row["trajectory_id"].is_null() && same_path(&item.workspace_root, &path) {
                row["trajectory_id"] = json!(trajectory);
            }
            for job in state["jobs"].as_array().into_iter().flatten() {
                if job["worktree_name"] != row["name"]
                    && !same_path(Path::new(text(&job["worktree_path"])), &path)
                {
                    continue;
                }
                let live = jobs::inspect(job)?;
                row["job_count"] = (row["job_count"].as_u64().unwrap() + 1).into();
                if live["status"] == "running" {
                    let running = row["running_job_ids"].as_array_mut().unwrap();
                    running.push(job["id"].clone());
                    row["running_count"] = running.len().into();
                }
                let at = job["finished_at"]
                    .as_str()
                    .unwrap_or_else(|| text(&job["started_at"]));
                if row["latest_job_id"].is_null() || at > text(&row["latest_job_at"]) {
                    row["trajectory_id"] = json!(trajectory);
                    row["latest_job_id"] = job["id"].clone();
                    row["latest_job_status"] = live["status"].clone();
                    row["latest_job_at"] = (!at.is_empty()).then_some(at).into();
                }
            }
        }
    }
    Ok(())
}

pub(in crate::mcp) fn inventory(root: Option<&Path>) -> Result<Value, String> {
    let mut all = Vec::new();
    let mut seen = Vec::new();
    let mut add = |root: &Path| -> Result<(), String> {
        let repo = Repo::open(root)?;
        if seen.contains(&repo.main) {
            return Ok(());
        }
        let mut list = repo.list()?;
        let rows = list["worktrees"].as_array_mut().unwrap();
        enrich(&repo, rows)?;
        all.append(rows);
        seen.push(repo.main);
        Ok(())
    };
    if let Some(root) = root {
        add(root)?;
        return Ok(json!({"ok":true,"repo_root":seen.first(),"worktrees":all}));
    }
    for trajectory in crate::mcp::board::trajectories()? {
        if trajectory["workspace_exists"] == true {
            // A stale workspace must not hide the rest of the global inventory.
            let _ = add(Path::new(text(&trajectory["workspace_root"])));
        }
    }
    Ok(json!({"ok":true,"worktrees":all}))
}

pub(in crate::mcp) fn control(action: &str, p: &Value, root: &Path) -> Result<Value, String> {
    let target = ["name", "path"]
        .iter()
        .map(|&k| text(&p[k]).trim())
        .find(|s| !s.is_empty());
    let Some(target) = target else {
        return Ok(json!({"ok":false,"status":400,"error":"Missing worktree name or path."}));
    };
    let repo = Repo::open(root)?;
    if action == "worktree:preflight" {
        let label = if p["target_ref"].is_null() {
            &p["targetRef"]
        } else {
            &p["target_ref"]
        };
        if !label.is_null() && !label.is_string() {
            return Ok(json!({"ok":false,"status":400,"error":"Invalid target ref."}));
        }
        let mut out = repo.preflight(target, text(label).trim())?;
        let report = summary(&repo, out.clone())?;
        out["preflight"] = out.clone();
        out["summary"] = report["summary"].clone();
        out["delivery_summary"] = report;
        if out["ok"] != true {
            out["status"] = 400.into();
        }
        return Ok(out);
    }
    let path = super::normalize(&repo.bucket.join(target));
    if !repo.inside(&path) {
        return Ok(
            json!({"ok":false,"status":400,"error":"Refusing to remove path outside managed worktree directory."}),
        );
    }
    let name = path.file_name().unwrap().to_string_lossy();
    let mut row = json!({"path":path,"name":name});
    enrich(&repo, std::slice::from_mut(&mut row))?;
    if row["running_count"] != 0 {
        return Ok(
            json!({"ok":false,"status":409,"active_jobs":row["running_job_ids"],"error":"Running jobs still active."}),
        );
    }
    let result = ManagedRepo::open(&paths().home, root).and_then(|managed| {
        let plan = managed.plan_worktree_cleanup(&path, p["force"] == true)?;
        managed.cleanup(&plan)
    });
    Ok(match result {
        Ok(r) if r.directory_removed => {
            json!({"ok":true,"name":name,"path":path,"branch":format!("braid/{name}"),"branch_deleted":r.branch_deleted})
        }
        Ok(_) => json!({"ok":false,"status":400,"error":"Failed to remove worktree."}),
        Err(e) => {
            let message = e.to_string();
            let conflict = matches!(
                message.as_str(),
                "dirty_worktree" | "active_jobs" | "state_locked"
            );
            json!({"ok":false,"status":if conflict {409} else {400},"dirty":message=="dirty_worktree","error":message})
        }
    })
}
