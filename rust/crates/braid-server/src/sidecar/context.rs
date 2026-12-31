//! Trusted paths and clocks. A historical trajectory without a recorded workspace stays pinned.
use braid_core::reader::{
    policy,
    workspace::{self, Workspace},
};
use serde_json::Value;
use std::{
    env, fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

pub(super) fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .and_then(|p| std::path::absolute(p).ok())
}

pub(super) fn paths() -> policy::ConfigPaths {
    let mut paths = policy::ConfigPaths::new(
        &env::home_dir().unwrap_or_default(),
        env_path("BRAID_HOME").as_deref(),
        env_path("BRAID_CONFIG_DIR").as_deref(),
    );
    paths.explicit = env_path("BRAID_CONFIG");
    paths
}

pub(super) fn home() -> PathBuf {
    paths().home
}

pub(super) fn config(root: &Path) -> Value {
    policy::load_effective_config(&paths(), root.is_absolute().then_some(root), false)
        .map(|v| v.config)
        .unwrap_or_else(|_| policy::registry()["builtin"].clone())
}

pub(super) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

pub(super) fn timestamp() -> String {
    iso_time(now_ms())
}

// Same UTC March-based calendar as the native CLI and worker.
pub(super) fn iso_time(ms: i64) -> String {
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

pub(super) fn trajectory(root: &Path) -> PathBuf {
    workspace::workspace_trajectory_dir(&home(), root).expect("validated control workspace")
}

pub(super) fn family(root: &Path) -> Vec<PathBuf> {
    let home = home();
    Workspace::open(&home, root, None)
        .and_then(|ws| ws.resolve_family_trajectories())
        .map(|members| members.into_iter().map(|m| m.trajectory_dir).collect())
        .unwrap_or_else(|_| {
            workspace::workspace_trajectory_dir(&home, root)
                .into_iter()
                .collect()
        })
}

pub(super) fn same_family(a: &Path, b: &Path) -> bool {
    match (workspace::git_common_dir(a), workspace::git_common_dir(b)) {
        (Ok(Some(a)), Ok(Some(b))) => a == b,
        (Ok(None), Ok(None)) => {
            a == b
                || a.canonicalize()
                    .is_ok_and(|a| b.canonicalize().is_ok_and(|b| a == b))
        }
        _ => false,
    }
}

fn file_url(raw: &str) -> Option<String> {
    let path = raw.strip_prefix("file://")?;
    let path = path
        .strip_prefix("localhost/")
        .map(|s| format!("/{s}"))
        .unwrap_or_else(|| path.to_owned());
    let mut bytes = Vec::new();
    let mut it = path.bytes();
    while let Some(b) = it.next() {
        bytes.push(if b == b'%' {
            let hex = [it.next()?, it.next()?];
            u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?
        } else {
            b
        });
    }
    let s = String::from_utf8(bytes).ok()?;
    if cfg!(windows) && s.starts_with('/') && s.as_bytes().get(2) == Some(&b':') {
        Some(s[1..].to_owned())
    } else {
        Some(s)
    }
}

pub(super) fn root(raw: &str) -> Option<PathBuf> {
    let raw = raw.trim();
    let mut path = if raw.is_empty() {
        env::current_dir().ok()?
    } else {
        let path = if raw.starts_with("file://") {
            file_url(raw)?
        } else {
            raw.to_owned()
        };
        if path.contains('\0') {
            return None;
        }
        std::path::absolute(path).ok()?
    };
    if path.is_file() {
        path.pop();
    }
    let root = workspace::repo_root(&path, None).ok()?;
    workspace::workspace_trajectory_dir(&home(), &root).ok()?;
    Some(root)
}

pub(super) fn index_root(dir: &Path) -> Option<PathBuf> {
    for file in fs::read_dir(home().join("repo-index")).ok()?.flatten() {
        if !file.file_type().is_ok_and(|t| t.is_file())
            || file.path().extension().is_none_or(|s| s != "json")
        {
            continue;
        }
        let Some(index) = fs::read(file.path())
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        else {
            continue;
        };
        for entry in index["trajectories"].as_array().into_iter().flatten() {
            let ws = Path::new(text(&entry["workspace_root"]));
            if ws.is_absolute()
                && Path::new(text(&entry["trajectory_dir"])) == dir
                && workspace::workspace_trajectory_dir(&home(), ws).is_ok_and(|d| d == dir)
            {
                return Some(ws.into());
            }
        }
    }
    None
}

pub(super) fn by_id(id: &str) -> Option<(PathBuf, PathBuf)> {
    if id.len() > 161
        || !id.as_bytes().first()?.is_ascii_alphanumeric()
        || id.ends_with('.')
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return None;
    }
    let base = home().join("trajectories");
    let dir = base.join(id);
    let file = dir.join("state.json");
    if base.is_symlink()
        || dir.is_symlink()
        || file.is_symlink()
        || dir.join("jobs").is_symlink()
        || !file.is_file()
        || dir.canonicalize().ok()?.parent()? != base.canonicalize().ok()?
    {
        return None;
    }
    let state: Value = serde_json::from_slice(&fs::read(file).ok()?).unwrap_or_default();
    let recorded = |v: &Value| {
        let raw = text(v).trim();
        Path::new(raw).is_absolute().then(|| PathBuf::from(raw))
    };
    let ws = recorded(&state["workspace_root"])
        .or_else(|| index_root(&dir))
        .or_else(|| {
            state["jobs"]
                .as_array()?
                .iter()
                .rev()
                .find_map(|job| recorded(&job["cwd"]))
        })
        .and_then(|p| root(p.to_str()?))
        .unwrap_or_default();
    Some((ws, dir))
}

pub(super) fn resolve(
    workspace: &str,
    id: &str,
    action: &str,
) -> Result<(PathBuf, Option<PathBuf>), &'static str> {
    if id.is_empty() {
        return root(workspace)
            .map(|ws| (ws, None))
            .ok_or("Invalid workspace.");
    }
    let (ws, dir) = by_id(id).ok_or("Unknown or invalid trajectoryId.")?;
    let pin = matches!(action, "trajectory:jobs" | "delete" | "archive")
        || ws.as_os_str().is_empty()
        || trajectory(&ws) != dir;
    Ok((ws, pin.then_some(dir)))
}
