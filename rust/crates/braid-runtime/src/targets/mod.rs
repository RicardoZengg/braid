//! Target binary discovery, pinned targets, and cross-platform spawn command construction.

use braid_core::reader::policy::{ConfigPaths, registry};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::{env, fs};

mod spawn;
pub use spawn::{build_spawn_command, build_spawn_spec, quote_cmd_arg};

pub(crate) const PLATFORM: &str = if cfg!(windows) {
    "win32"
} else {
    std::env::consts::OS
};

fn env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

pub(crate) fn user_home() -> PathBuf {
    env::home_dir().unwrap_or_default()
}

pub(crate) fn config_paths() -> ConfigPaths {
    let mut paths = ConfigPaths::new(
        &user_home(),
        env_path("BRAID_HOME").as_deref(),
        env_path("BRAID_CONFIG_DIR").as_deref(),
    );
    paths.home = std::path::absolute(&paths.home).unwrap_or(paths.home);
    paths.explicit = env_path("BRAID_CONFIG").and_then(|p| std::path::absolute(p).ok());
    paths
}

#[must_use]
pub fn load_pinned_targets() -> Value {
    fs::read(config_paths().home.join("targets.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|mut data| data.get_mut("targets").map(Value::take))
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

pub(crate) fn node_script(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| {
        ["js", "mjs", "cjs"]
            .iter()
            .any(|s| ext.eq_ignore_ascii_case(s))
    })
}

/// Platform-normalized command ready to pass to `braid_core::process::SpawnSpec`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnCommand {
    pub cmd: String,
    pub args: Vec<String>,
    pub windows_verbatim_arguments: bool,
}

/// Check whether `path` is a runnable file (or a JS script when `allow_node_script` is true).
#[must_use]
pub fn is_executable_file(path: &Path, allow_node_script: bool) -> bool {
    let Ok(meta) = path.metadata() else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    if allow_node_script && node_script(&path.to_string_lossy()) {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    true
}

fn resolve_with_exts(stem: PathBuf, platform: &str) -> Option<PathBuf> {
    if platform == "win32" {
        for ext in ["exe", "cmd", "bat"] {
            let path = stem.with_added_extension(ext);
            if is_executable_file(&path, true) {
                return Some(path);
            }
        }
    }
    is_executable_file(&stem, true).then_some(stem)
}

fn path_dirs<'a>(path: &'a str, platform: &str) -> impl Iterator<Item = &'a str> {
    path.split(if platform == "win32" { ';' } else { ':' })
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_matches('"'))
}

#[must_use]
pub fn which_binary(name: &str, path: &str, platform: &str) -> Option<PathBuf> {
    path_dirs(path, platform).find_map(|dir| resolve_with_exts(Path::new(dir).join(name), platform))
}

// Only the OS-specific paths are absent from braid-core's registry snapshot.
fn fallbacks(name: &str) -> Vec<PathBuf> {
    let home = user_home();
    let local = home.join(".local").join("bin").join(name);
    let grok = home.join(".grok").join("bin").join("grok");
    if cfg!(windows) {
        let app = env_path("APPDATA").unwrap_or_else(|| home.join("AppData/Roaming"));
        let programs = env_path("LOCALAPPDATA").unwrap_or_else(|| home.join("AppData/Local"));
        let subdir = match name {
            "agy" => "Antigravity/bin",
            "codex" => "Codex/bin",
            "claude" => "claude/bin",
            "dsh" => "DeepSeek Harness/resources/runtime/cli/bin",
            "grok" => "Grok/bin",
            _ => return vec![],
        };
        let mut paths = vec![
            app.join("npm").join(name),
            local,
            programs.join("Programs").join(subdir).join(name),
        ];
        if name == "grok" {
            paths.insert(0, grok);
        }
        return paths;
    }
    let brew = Path::new("/opt/homebrew/bin").join(name);
    let usr = Path::new("/usr/local/bin").join(name);
    match name {
        "agy" => vec![local, brew, usr],
        "codex" => vec![
            brew,
            local,
            usr,
            "/Applications/Codex.app/Contents/Resources/codex".into(),
        ],
        "claude" => vec![brew, local, usr],
        "dsh" => vec![
            "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh".into(),
            local,
            brew,
        ],
        "grok" => vec![grok, local, brew, usr],
        _ => vec![],
    }
}

/// Resolve the binary path for one of the five supported target harnesses.
#[must_use]
pub fn resolve_target_binary(target_id: &str) -> Option<String> {
    let spec = &registry()["agents"][target_id]["binary"];
    let name = spec["binName"].as_str()?;
    if let Ok(path) = env::var(spec["envVar"].as_str()?)
        && !path.is_empty()
    {
        return Some(path);
    }
    which_binary(name, &env::var("PATH").unwrap_or_default(), PLATFORM)
        .or_else(|| {
            let path = PathBuf::from(load_pinned_targets()[target_id]["binary"].as_str()?);
            is_executable_file(&path, true).then_some(path)
        })
        .or_else(|| {
            fallbacks(name)
                .into_iter()
                .find_map(|p| resolve_with_exts(p, PLATFORM))
        })
        .map(|p| p.to_string_lossy().into_owned())
}

/// Resolve a `git` executable on PATH (used by `braid_core::worker::Delivery`).
#[must_use]
pub fn resolve_git_binary() -> Option<PathBuf> {
    let path = env::var("PATH").unwrap_or_default();
    for dir in path_dirs(&path, PLATFORM) {
        let git = Path::new(dir).join("git");
        if cfg!(windows) && is_executable_file(&git.with_extension("exe"), false) {
            return Some(git.with_extension("exe"));
        }
        if is_executable_file(&git, false) {
            return Some(git);
        }
    }
    if cfg!(windows) {
        for base in [
            env_path("ProgramFiles").unwrap_or_else(|| r"C:\Program Files".into()),
            env_path("ProgramFiles(x86)").unwrap_or_else(|| r"C:\Program Files (x86)".into()),
            env_path("LOCALAPPDATA")
                .unwrap_or_else(|| user_home().join("AppData/Local"))
                .join("Programs"),
        ] {
            for entry in ["Git/cmd/git.exe", "Git/bin/git.exe"] {
                let git = base.join(entry);
                if is_executable_file(&git, false) {
                    return Some(git);
                }
            }
        }
    }
    None
}
