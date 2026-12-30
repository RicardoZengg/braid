use super::{Engine, cleanup::active_flows, invalid, load, plain_dir, same_path, text};
use crate::{lock, reader::workspace::workspace_trajectory_dir};
use serde::Serialize;
use serde_json::Value;
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::SystemTime,
};

#[derive(Serialize, Debug, Default)]
pub struct TrajectoryReport {
    pub can_delete: bool,
    pub reason_code: Option<&'static str>,
    pub deleted: bool,
    pub quarantine: Option<PathBuf>,
}

fn check(dir: &Path, state: &Value, confirmed: bool) -> io::Result<()> {
    plain_dir(dir)?;
    let jobs = state["jobs"].as_array().unwrap();
    if !jobs.is_empty() {
        return Err(invalid(if jobs.iter().any(|j| j["status"] == "running") {
            "has_running_jobs"
        } else if !active_flows(jobs).is_empty() {
            "active_workflow"
        } else {
            "not_empty"
        }));
    }
    let mut config = false;
    let mut extra = false;
    for entry in fs::read_dir(dir)? {
        let e = entry?;
        let name = e.file_name();
        match name.to_str() {
            Some("state.json" | "state.lock") => (),
            Some("jobs") => {
                plain_dir(&e.path())?;
                for child in fs::read_dir(e.path())? {
                    if child?.file_name().to_string_lossy().ends_with(".spec.json") {
                        return Err(invalid("launching_job"));
                    }
                    // A skipped/replaced artifact must not be swept up by automatic rmtree.
                    extra = true;
                }
            }
            Some("config.json") => config = true,
            Some(n) if n.starts_with("state.lock.owner-") => {
                return Err(invalid("concurrent_change"));
            }
            _ => extra = true,
        }
    }
    if !confirmed && (config || extra) {
        return Err(invalid(if config {
            "has_config"
        } else {
            "has_extra_files"
        }));
    }
    if state["pending_artifacts"]
        .as_array()
        .is_some_and(|a| !a.is_empty())
    {
        return Err(invalid("pending_artifacts"));
    }
    Ok(())
}

fn reason(error: &io::Error) -> &'static str {
    match error.to_string().as_str() {
        "invalid_id" => "invalid_id",
        "unsafe_path" => "unsafe_path",
        "corrupt_state" => "corrupt_state",
        "active_workspace" => "active_workspace",
        "not_empty" => "not_empty",
        "has_running_jobs" => "has_running_jobs",
        "active_workflow" => "active_workflow",
        "launching_job" => "launching_job",
        "has_config" => "has_config",
        "has_extra_files" => "has_extra_files",
        "pending_artifacts" => "pending_artifacts",
        "concurrent_change" => "concurrent_change",
        "state_locked" => "state_locked",
        "not_found" => "not_found",
        "delete_failed" => "delete_failed",
        _ if error.kind() == io::ErrorKind::NotFound => "no_state",
        _ => "read_error",
    }
}

impl Engine<'_> {
    fn current(&self, dir: &Path, state: &Value, active: &Path) -> io::Result<bool> {
        let active_dir =
            workspace_trajectory_dir(self.home, active).map_err(|_| invalid("active_workspace"))?;
        if same_path(dir, &active_dir) {
            return Ok(true);
        }
        let root = text(&state["workspace_root"]).trim();
        if !root.is_empty() {
            return Ok(same_path(Path::new(root), active));
        }
        let indexes = self.home.join("repo-index");
        if indexes.try_exists()? {
            plain_dir(&indexes)?;
            for item in fs::read_dir(indexes)? {
                let item = item?;
                if !item.file_type()?.is_file()
                    || item.path().extension().is_none_or(|s| s != "json")
                {
                    continue;
                }
                let index: Value = serde_json::from_slice(&fs::read(item.path())?)?;
                if index["trajectories"].as_array().is_some_and(|entries| {
                    entries.iter().any(|row| {
                        same_path(Path::new(text(&row["trajectory_dir"])), dir)
                            && same_path(Path::new(text(&row["workspace_root"])), active)
                    })
                }) {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// Dry runs never acquire a lock (even lock acquisition can reap dead owners).
    pub fn trajectory(
        &self,
        name: &str,
        active: &Path,
        include_extras: bool,
        dry_run: bool,
    ) -> TrajectoryReport {
        let mut report = TrajectoryReport::default();
        let mut run = || -> io::Result<()> {
            let dir = self.dir(name).map_err(|e| {
                if e.kind() == io::ErrorKind::NotFound {
                    invalid("not_found")
                } else {
                    e
                }
            })?;
            if lock::state_lock_path(&dir).try_exists()? {
                return Err(invalid("state_locked"));
            }
            let inspect = |state: &Value| {
                if self.current(&dir, state, active)? {
                    return Err(invalid("active_workspace"));
                }
                check(&dir, state, include_extras)
            };
            inspect(&load(&dir)?)?;
            if dry_run {
                return Ok(());
            }
            let trash = self.locked(name, &dir, |state| {
                inspect(&state)?;
                let stamp = SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_nanos();
                let trash =
                    dir.with_file_name(format!(".trash-{name}-{}-{stamp}", std::process::id()));
                if trash.try_exists()? {
                    return Err(invalid("concurrent_change"));
                }
                fs::rename(&dir, &trash).map_err(|_| invalid("concurrent_change"))?;
                report.quarantine = Some(trash.clone());
                // A spec may have appeared between the last scan and the rename.
                if load(&trash)? != state {
                    return Err(invalid("concurrent_change"));
                }
                check(&trash, &state, include_extras)?;
                Ok(trash)
            })?;
            fs::remove_dir_all(&trash).map_err(|_| invalid("delete_failed"))?;
            report.quarantine = None;
            report.deleted = true;
            Ok(())
        };
        match run() {
            Ok(()) => report.can_delete = true,
            Err(e) => report.reason_code = Some(reason(&e)),
        }
        report
    }
}
