//! Positive deletion evidence only. The host supplies probe facts, never deletion IDs.
use super::{
    Engine, caller,
    cleanup::{active_flows, deletion_blocked},
    encode, id, invalid, plain_dir, same_path, text,
};
use crate::{
    lock,
    reader::{
        policy::{ConfigPaths, load_effective_config, normalize_host_id},
        workspace::workspace_trajectory_dir,
    },
};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

fn safe_session(s: &str) -> bool {
    !matches!(s, "" | "." | "__cli__")
        && s.len() <= 160
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:@-".contains(&b))
}

pub fn deleted_session(host: &str, session: &str, fact: &Value) -> bool {
    if !safe_session(session) || !fact["error"].is_null() && fact["error"] != false {
        return false;
    }
    match host {
        "agy" => fact["status"] == 404 && text(&fact["body"]).contains("not_found"),
        "dsh" => {
            let trusted = fact["list"] == true
                || ["stored_count", "live_count"]
                    .iter()
                    .any(|k| fact[k].as_u64().is_some_and(|n| n > 0));
            let message = text(&fact["message"]).to_lowercase();
            let missing = matches!(text(&fact["stat"]), "empty" | "ENOENT")
                || (fact["stat"] == "error"
                    && (message.contains("not_found") || message.contains("not found")));
            fact["live"] == false && trusted && missing
        }
        "codex" => {
            fact["rollout_exists"] == false
                && fact["rollout_error"] == false
                && fact["databases"].as_array().is_some_and(|rows| {
                    rows.iter().any(|d| d["has_rows"] == true)
                        && rows.iter().all(|d| {
                            d["readable"] == true
                                && d["has_id"] == true
                                && d["contains"] == false
                                && d["has_rows"].is_boolean()
                        })
                })
        }
        _ => false,
    }
}

impl Engine<'_> {
    pub(super) fn sync_ids(&self, name: &str, state: &Value, facts: &Value) -> Vec<String> {
        let root = Path::new(text(&state["workspace_root"]));
        let Some(host) = normalize_host_id(text(&facts["host"])) else {
            return vec![];
        };
        let Some(live) = facts["live"]
            .as_array()
            .filter(|a| a.iter().all(Value::is_string))
        else {
            return vec![];
        };
        if !root.is_absolute()
            || !root.is_dir()
            || !workspace_trajectory_dir(self.home, root)
                .is_ok_and(|p| same_path(&p, &self.home.join("trajectories").join(name)))
        {
            return vec![];
        }
        let paths = ConfigPaths::new(root, Some(self.home), None);
        // Strict mode also rejects corrupt layers that normal read projections skip.
        let Ok(config) = load_effective_config(&paths, Some(root), true) else {
            return vec![];
        };
        if config.config["pruneDeletedHostSessions"] == false
            || config.raw_layers.iter().any(|layer| {
                layer
                    .get("pruneDeletedHostSessions")
                    .is_some_and(|v| !v.is_boolean())
            })
        {
            return vec![];
        }
        let jobs = state["jobs"].as_array().unwrap();
        let flows = active_flows(jobs);
        let mut blocked = HashSet::new();
        let mut owned = Vec::new();
        for j in jobs {
            // Don't splice a partial delegated root together with a different immediate caller.
            let root = &j["root_caller"];
            if !root.is_null()
                && (text(&root["host"]).trim().is_empty()
                    || text(&root["session_id"]).trim().is_empty())
            {
                continue;
            }
            let (owner, session) = caller(j);
            if owner != host || !safe_session(session) {
                continue;
            }
            if deletion_blocked(j, &flows) {
                blocked.insert(session);
            }
            owned.push((session, id(j)));
        }
        let mut probes = HashSet::new();
        let mut gone = HashSet::new();
        for &(session, _) in &owned {
            if probes.len() >= 8 {
                break;
            }
            if !blocked.contains(session)
                && !live.iter().any(|s| s == session)
                && facts["sessions"].get(session).is_some()
                && probes.insert(session)
                && deleted_session(&host, session, &facts["sessions"][session])
            {
                gone.insert(session);
            }
        }
        owned
            .into_iter()
            .filter(|(s, _)| gone.contains(s))
            .map(|(_, k)| k.to_owned())
            .collect()
    }
}

#[derive(Default, Debug, Serialize)]
pub struct RepairReport {
    pub dry_run: bool,
    pub total_fixable: usize,
    pub total_applied: usize,
    pub stale_locks: Vec<PathBuf>,
    pub job_artifacts: Vec<PathBuf>,
    pub empty_trajectories: Vec<String>,
    pub dead_index_entries: usize,
    pub skipped: Vec<Value>,
}

fn stale_owner(path: &Path) -> Option<u32> {
    plain_dir(path).ok()?;
    let mut entries = fs::read_dir(path).ok()?;
    let entry = entries.next()?.ok()?;
    if entries.next().is_some() || !entry.file_type().ok()?.is_file() {
        return None;
    }
    let name = entry.file_name();
    let (pid, token) = name.to_str()?.strip_prefix("owner-")?.split_once('-')?;
    if token.is_empty()
        || !token
            .bytes()
            .all(|b| matches!(b,b'a'..=b'f'|b'0'..=b'9'|b'-'))
    {
        return None;
    }
    pid.parse()
        .ok()
        .filter(|&p| p > 1 && p != std::process::id())
}

impl Engine<'_> {
    fn fix_index(&self, file: &Path, dry_run: bool) -> io::Result<usize> {
        let inspect = || {
            plain_dir(&self.home.join("repo-index"))?;
            if !fs::symlink_metadata(file)?.is_file() {
                return Err(invalid("unsafe_path"));
            }
            let mut data: Value = serde_json::from_slice(&fs::read(file)?)?;
            let rows = data
                .get_mut("trajectories")
                .and_then(Value::as_array_mut)
                .ok_or_else(|| invalid("invalid_index"))?;
            let before = rows.len();
            let root = self.home.join("trajectories");
            rows.retain(|entry| {
                let p = Path::new(text(&entry["trajectory_dir"]));
                p.parent() != Some(&root) || !matches!(fs::symlink_metadata(p), Err(e) if e.kind() == io::ErrorKind::NotFound)
            });
            let dead = before - rows.len();
            if dead > 0 && !dry_run {
                if rows.is_empty() {
                    fs::remove_file(file)?;
                } else {
                    lock::write_atomic(file, &encode(&data)?)?;
                }
            }
            Ok(dead)
        };
        if dry_run {
            inspect()
        } else {
            lock::with_lock(
                &lock::named_lock_path(file),
                lock::LockOptions::default(),
                inspect,
            )
        }
    }

    /// `dead` is a read-only PID observation. P4-01 independently confirms before reaping.
    pub fn doctor(
        &self,
        active: &Path,
        dry_run: bool,
        dead: impl Fn(u32) -> bool,
    ) -> io::Result<RepairReport> {
        let mut report = RepairReport {
            dry_run,
            ..RepairReport::default()
        };
        let trajectories = self.home.join("trajectories");
        if trajectories.try_exists()? {
            plain_dir(&trajectories)?;
            for entry in fs::read_dir(trajectories)? {
                let name = entry?.file_name();
                let Some(name) = name.to_str() else { continue };
                let Ok(dir) = self.dir(name) else { continue };
                let path = lock::state_lock_path(&dir);
                if let Some(pid) = stale_owner(&path).filter(|&pid| dead(pid)) {
                    report.stale_locks.push(path.clone());
                    if !dry_run
                        && stale_owner(&path) == Some(pid)
                        && lock::acquire_lock(
                            &path,
                            lock::LockOptions {
                                timeout: Duration::from_secs(1),
                            },
                        )
                        .is_ok()
                    {
                        report.total_applied += 1;
                    }
                }
                if path.try_exists()? {
                    report
                        .skipped
                        .push(json!({"id":name,"reason":"state_locked"}));
                    continue;
                }
                match self.retry_artifacts(name, dry_run) {
                    Ok(r) => {
                        report.job_artifacts.extend(r.matched);
                        report.total_applied += r.removed.len();
                        if r.bookkeeping_failed || !r.failed.is_empty() {
                            report
                                .skipped
                                .push(json!({"id":name,"reason":"pending_artifacts"}));
                            continue;
                        }
                    }
                    Err(_) => {
                        report
                            .skipped
                            .push(json!({"id":name,"reason":"unreadable_or_busy"}));
                        continue;
                    }
                }
                let r = self.trajectory(name, active, false, dry_run);
                if r.can_delete {
                    report.empty_trajectories.push(name.to_owned());
                    report.total_applied += usize::from(r.deleted);
                } else {
                    report
                        .skipped
                        .push(json!({"id":name,"reason":r.reason_code,"quarantine":r.quarantine}));
                }
            }
        }
        let indexes = self.home.join("repo-index");
        if indexes.try_exists()? {
            plain_dir(&indexes)?;
            for entry in fs::read_dir(indexes)? {
                let entry = entry?;
                let file = entry.path();
                if !entry.file_type()?.is_file() || file.extension().is_none_or(|s| s != "json") {
                    continue;
                }
                match self.fix_index(&file, dry_run) {
                    Ok(n) => {
                        report.dead_index_entries += n;
                        if !dry_run {
                            report.total_applied += n;
                        }
                    }
                    Err(_) => report
                        .skipped
                        .push(json!({"index":file,"reason":"invalid_or_busy"})),
                }
            }
        }
        report.total_fixable = report.stale_locks.len()
            + report.job_artifacts.len()
            + report.empty_trajectories.len()
            + report.dead_index_entries;
        Ok(report)
    }
}
