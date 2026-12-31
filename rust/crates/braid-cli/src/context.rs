//! Filesystem and host inputs shared by command adapters. Never derive the home from a job.
use crate::{Args, CliError, CliResult, js_fallback};
use braid_core::ErrorCategory;
use braid_core::reader::{
    policy::{self, ConfigPaths, EffectiveConfig},
    workspace::{self, LocatedJob, Workspace},
};
use std::env;
use std::fs::OpenOptions;
use std::hash::{BuildHasher, RandomState};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn root() -> CliResult<PathBuf> {
    Ok(workspace::repo_root(&env::current_dir()?, None)?)
}

fn env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
}

fn defaults() -> ConfigPaths {
    let mut paths = ConfigPaths::new(
        &env::home_dir().unwrap_or_default(),
        env_path("BRAID_HOME").as_deref(),
        env_path("BRAID_CONFIG_DIR").as_deref(),
    );
    paths.home = std::path::absolute(&paths.home).unwrap_or(paths.home);
    paths
}

pub fn home() -> PathBuf {
    defaults().home
}

pub fn paths(a: &Args) -> ConfigPaths {
    let mut paths = defaults();
    paths.explicit = a
        .get("config")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| env_path("BRAID_CONFIG"))
        .map(|p| std::path::absolute(&p).unwrap_or(p));
    paths
}

pub fn config(a: &Args, root: &Path) -> CliResult<EffectiveConfig> {
    let paths = paths(a);
    policy::load_effective_config(&paths, Some(root), false).map_err(|e| {
        if let Some(path) = paths.explicit {
            return format!("cannot read or parse config file: {}", path.display()).into();
        }
        e.into()
    })
}

pub fn trajectory(root: &Path) -> CliResult<PathBuf> {
    let dir = workspace::workspace_trajectory_dir(&home(), root)?;
    if dir.is_symlink() || dir.join("state.json").is_symlink() || dir.join("jobs").is_symlink() {
        return Err("Invalid trajectory path".into());
    }
    Ok(dir)
}

pub fn locate(a: &Args, id: Option<&str>) -> CliResult<LocatedJob> {
    let ws = Workspace::open(&paths(a).home, &root()?, None)?;
    ws.lookup_job(id).map_err(|e| {
        if e.category != ErrorCategory::NotFound {
            return CliError::from(e);
        }
        match id.filter(|s| !s.is_empty()) {
            Some(id) => format!("no job \"{id}\" recorded in this repository").into(),
            None => "no braid jobs recorded in this repository".into(),
        }
    })
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn timestamp() -> String {
    timestamp_at(now_ms())
}

pub fn timestamp_at(ms: u64) -> String {
    iso_time(ms as i64)
}

pub fn iso_time(ms: i64) -> String {
    // Same March-based calendar as the worker, with signed epochs for prune cutoffs.
    let seconds = ms.div_euclid(1000);
    let days = seconds.div_euclid(86400) + 719468;
    let d = days.rem_euclid(146097);
    let y = (d - d / 1460 + d / 36524 - d / 146096) / 365;
    let ordinal = d - (365 * y + y / 4 - y / 100);
    let m = (5 * ordinal + 2) / 153;
    let day = ordinal - (153 * m + 2) / 5 + 1;
    let year = days.div_euclid(146097) * 400 + y + i64::from(m >= 10);
    let month = (m + 2) % 12 + 1;
    let t = seconds.rem_euclid(86400);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        t / 3600,
        t / 60 % 60,
        t % 60,
        ms.rem_euclid(1000)
    )
}

pub fn new_id() -> String {
    let date: String = timestamp()[2..19]
        .chars()
        .filter(char::is_ascii_digit)
        .collect();
    let suffix = RandomState::new().hash_one(std::process::id()) & 0xffffff;
    format!("{date}-{suffix:06x}")
}

// Redirecting a child's stdio does not stop CreateProcess from also copying the
// original inheritable pipe handles. Those extra writers keep `send`'s caller waiting for EOF.
#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "std does not expose the Windows handle inheritance flag"
)]
fn detach_pipes() -> std::io::Result<()> {
    use std::io;
    use std::os::windows::io::{AsRawHandle, RawHandle};
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetFileType(handle: RawHandle) -> u32;
        fn SetHandleInformation(handle: RawHandle, mask: u32, flags: u32) -> i32;
    }
    for handle in [
        io::stdin().as_raw_handle(),
        io::stdout().as_raw_handle(),
        io::stderr().as_raw_handle(),
    ] {
        // SAFETY: borrowed process std handles; only clear HANDLE_FLAG_INHERIT on FILE_TYPE_PIPE.
        if unsafe { GetFileType(handle) == 3 && SetHandleInformation(handle, 1, 0) == 0 } {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

pub fn spawn_worker(kind: &str, id: &str, root: &Path, log: &Path) -> CliResult<Child> {
    if log.is_symlink() {
        return Err("Invalid worker log path".into());
    }
    let file = OpenOptions::new().create(true).append(true).open(log)?;
    let legacy = env::var("BRAID_NATIVE_WORKER")
        .is_ok_and(|s| s.trim() == "0" || s.trim().eq_ignore_ascii_case("false"));
    let mut cmd = if legacy {
        js_fallback::command()?
    } else {
        Command::new(env::current_exe()?)
    };
    if kind == "_flow_worker" {
        // The runtime transfers dynamic flows to the JS worker with their new owner PID.
        cmd.env("BRAID_CLI_BACKEND", "js");
    }
    // A relative override belongs to the caller, not the worker's new worktree.
    if env_path("BRAID_HOME")
        .or_else(|| env_path("BRAID_CONFIG_DIR"))
        .is_some_and(|p| p.is_relative())
    {
        cmd.env("BRAID_HOME", home());
    }
    cmd.args([kind, id])
        .current_dir(root)
        .stdin(Stdio::null())
        .stdout(file.try_clone()?)
        .stderr(file);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        detach_pipes()?;
        // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP. Do not break out of the parent's Job.
        cmd.creation_flags(0x0800_0200);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    Ok(cmd.spawn()?)
}
