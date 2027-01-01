//! Doctor first inspects without writing. Recovery then rechecks each item under
//! its own lock; a stale preview is never sufficient authority to remove a file.

use super::{
    Args, CliResult, Engine, entries, file_ids, paths, read_state, root, trajectories, trajectory,
};
use crate::commands::{lifecycle, worktree};
use braid_core::{lock, process::ProcessIdentity, retention::ArtifactReport};
use serde_json::{Value, json};
use std::{fs, path::Path, time::Duration};

fn bytes(dir: &Path) -> u64 {
    entries(dir)
        .unwrap_or_default()
        .iter()
        .map(|item| match item.file_type() {
            Ok(t) if t.is_dir() => bytes(&item.path()),
            Ok(t) if t.is_file() => item.metadata().map_or(0, |m| m.len()),
            _ => 0,
        })
        .sum()
}

fn dead(pid: u32) -> bool {
    pid != std::process::id() && matches!(ProcessIdentity::probe(pid), Ok(None))
}

fn owner(path: &Path) -> Option<u32> {
    if !fs::symlink_metadata(path).ok()?.is_dir() {
        return None;
    }
    let items = entries(path).ok()?;
    let [item] = items.as_slice() else {
        return None;
    };
    if !item.file_type().ok()?.is_file() {
        return None;
    }
    let name = item.file_name();
    let (pid, token) = name.to_str()?.strip_prefix("owner-")?.split_once('-')?;
    if !pid.bytes().all(|b| b.is_ascii_digit())
        || token.is_empty()
        || !token
            .bytes()
            .all(|b| matches!(b, b'a'..=b'f'|b'0'..=b'9'|b'-'))
    {
        return None;
    }
    pid.parse().ok()
}

pub fn hygiene(_a: &Args) -> CliResult<Value> {
    let workspace = root()?;
    let dir = trajectory(&workspace)?;
    let state = read_state(&dir)?;
    let jobs = state["jobs"].as_array().unwrap();
    let (mut running, mut crashed, mut archived) = (0, 0, 0);
    for job in jobs {
        match lifecycle::inspect(job)?["status"].as_str() {
            Some("running") => running += 1,
            Some("crashed") => crashed += 1,
            _ => (),
        }
        if job["archived_at"].as_str().is_some_and(|s| !s.is_empty()) {
            archived += 1;
        }
    }
    let lock = lock::state_lock_path(&dir);
    let pid = owner(&lock);
    let list = worktree::list(&workspace).unwrap_or_default();
    let trees = list["worktrees"].as_array().map_or(&[][..], Vec::as_slice);
    Ok(json!({
        "workspace": workspace, "trajectory_bytes": bytes(&dir),
        "pending_artifacts": state["pending_artifacts"].as_array().map_or(0, Vec::len),
        "jobs": {"total":jobs.len(), "running":running, "crashed":crashed, "archived":archived},
        "state_lock": {"present":lock.exists(), "stale":pid.is_some_and(dead), "owner_pid":pid},
        "managed_worktrees": {"total":trees.len(), "dirty":trees.iter().filter(|t| t["dirty"] == true).count(),
            "missing":trees.iter().filter(|t| t["exists"] != true).count()}
    }))
}

pub fn doctor_fixes(a: &Args) -> CliResult<Value> {
    let workspace = root()?;
    let dry = a.flag("dryRun");
    let home = paths(a).home;
    let engine = Engine::new(&home, file_ids::identities);
    let mut plan = engine.doctor(&workspace, true, dead)?;
    let mut locks = vec![];
    let mut reaped = vec![];
    for path in &plan.stale_locks {
        let Some(pid) = owner(path).filter(|&p| dead(p)) else {
            continue;
        };
        locks.push(json!({"path":path,"owner_pid":pid}));
        if !dry
            && owner(path) == Some(pid)
            && lock::acquire_lock(
                path,
                lock::LockOptions {
                    timeout: Duration::from_secs(1),
                },
            )
            .is_ok()
        {
            reaped.push(path.clone());
        }
    }
    let dirs = entries(&home.join("trajectories"))?;
    let mut artifacts = ArtifactReport::default();
    for dir in &dirs {
        if !dir.file_type()?.is_dir() || lock::state_lock_path(&dir.path()).exists() {
            continue;
        }
        if let Ok(items) = engine.retry_artifacts(&dir.file_name().to_string_lossy(), dry) {
            artifacts.matched.extend(items.matched);
            artifacts.removed.extend(items.removed);
            artifacts.failed.extend(items.failed);
        }
    }
    if !reaped.is_empty() || !artifacts.removed.is_empty() {
        plan = engine.doctor(&workspace, true, dead)?;
    }
    let mut matched = vec![];
    let mut removed = vec![];
    let mut skipped = vec![];
    for entry in dirs {
        let kind = entry.file_type()?;
        if !(kind.is_dir() || kind.is_symlink()) {
            continue;
        }
        let id = entry.file_name().to_string_lossy().into_owned();
        let check = trajectories::inspect(&engine, &home, &workspace, &id, false);
        if let Some(reason) = check.reason {
            let mut item = check.meta;
            item["id"] = json!(id);
            item["reason"] = json!(reason);
            if matches!(
                reason,
                "unsafe_path" | "invalid_id" | "state_locked" | "not_found"
            ) {
                let message = if reason == "state_locked" {
                    "Trajectory has a state.lock; skipped."
                } else {
                    &check.error
                };
                item = json!({"id":id,"reason":reason,"error":message});
            } else {
                item.as_object_mut().unwrap().remove("trajectory_dir");
                item["is_active"] = json!(reason == "active_workspace");
                item["can_delete"] = json!(false);
                item["delete_block_reason"] = json!(reason);
                item["can_delete_with_extras"] =
                    json!(engine.trajectory(&id, &workspace, true, true).can_delete);
            }
            skipped.push(item);
            continue;
        }
        if !plan.empty_trajectories.contains(&id) {
            skipped.push(json!({"id":id,"reason":"concurrent_change"}));
            continue;
        }
        matched.push(json!({"id":id,"workspace_root":check.meta["workspace_root"]}));
        if !dry {
            let applied = engine.trajectory(&id, &workspace, false, false);
            if applied.deleted {
                removed.push(id);
            } else {
                let reason = applied.reason_code.unwrap_or("delete_failed");
                skipped.push(json!({"id":id,"reason":reason,"error":format!("Cannot remove trajectory \"{id}\": {reason}.")}));
            }
        }
    }
    // Index pruning intentionally runs last, so this pass includes just-removed trajectories.
    let indexes = trajectories::repair_indexes(&home, None, dry);
    Ok(json!({
        "ok":true,"dry_run":dry,"workspace":workspace,
        "stale_locks":{"matched":locks,"removed":reaped},
        "job_artifacts":{"matched":artifacts.matched,"removed":artifacts.removed,"failed":artifacts.failed},
        "empty_trajectories":{"matched":matched,"removed":removed,"skipped":skipped},
        "dead_repo_indexes":indexes,
        "total_fixable":locks.len()+artifacts.matched.len()+matched.len()+indexes.matched_entries,
        "total_applied":reaped.len()+artifacts.removed.len()+removed.len()+indexes.removed_entries,
        "manual_guidance":[
            "Managed worktrees (including dirty worktrees) require manual review and removal.",
            "Trajectory config.json and unknown extra files are preserved; review skipped records.",
            "Stale global model overrides require manual config changes; doctor never rewrites them."
        ]
    }))
}
