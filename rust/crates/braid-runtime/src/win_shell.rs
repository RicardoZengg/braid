//! Windows Git Bash detection and delegated shell environment construction.

use braid_core::process::SpawnSpec;
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

type Env = BTreeMap<String, String>;

fn key<'a>(env: &'a Env, name: &'a str) -> &'a str {
    env.keys()
        .find(|k| k.eq_ignore_ascii_case(name))
        .map_or(name, String::as_str)
}

fn value<'a>(env: &'a Env, name: &str) -> &'a str {
    env.get(key(env, name)).map_or("", |v| v.trim())
}

fn paths(path: &str) -> impl Iterator<Item = &str> {
    path.split(';')
        .map(|entry| entry.trim().trim_matches('"'))
        .filter(|entry| !entry.is_empty())
}

fn from_git(git: &Path) -> Option<PathBuf> {
    let root = git.parent()?.parent()?;
    [root.join("bin"), root.join("usr").join("bin")]
        .map(|dir| dir.join("bash.exe"))
        .into_iter()
        .find(|path| path.is_file())
}

#[cfg(windows)]
fn from_where(env: &Env) -> Option<PathBuf> {
    use braid_core::worker::{Ask, run_ask};

    let mut spec = SpawnSpec::new(
        PathBuf::from(std::env::var_os("SystemRoot")?)
            .join("System32")
            .join("where.exe"),
    );
    spec.args.push("git".into());
    // An injected environment must not inherit the caller's PATH.
    spec.env_remove = std::env::vars_os()
        .filter_map(|(k, _)| k.into_string().ok())
        .filter(|k| !env.contains_key(k) && !k.contains('='))
        .collect();
    spec.env_overrides = env.clone();
    let out = run_ask(Ask {
        spec,
        readonly: true,
        input: None,
        timeout: Some("2s"),
    })
    .ok()?;
    if out.execution.exit_code != Some(0) || out.execution.stop.is_some() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .find_map(|line| from_git(Path::new(line.trim())))
}

/// Probe the supplied environment, not a process-wide cached PATH.
#[must_use]
pub fn resolve_windows_git_bash(platform: &str, env: &Env) -> Option<PathBuf> {
    if !matches!(platform, "win32" | "windows")
        || value(env, "BRAID_WINDOWS_SHELL").eq_ignore_ascii_case("default")
    {
        return None;
    }
    for name in ["BRAID_GIT_BASH", "CLAUDE_CODE_GIT_BASH_PATH", "SHELL"] {
        let path = value(env, name);
        let basename = path.rsplit(['/', '\\']).next().unwrap_or_default();
        if name == "SHELL"
            && !basename.eq_ignore_ascii_case("bash.exe")
            && !basename.eq_ignore_ascii_case("sh.exe")
        {
            continue;
        }
        if Path::new(path).is_file() {
            return Some(path.into());
        }
    }
    for dir in paths(value(env, "PATH")) {
        let git = Path::new(dir).join("git.exe");
        if git.is_file()
            && let Some(bash) = from_git(&git)
        {
            return Some(bash);
        }
    }
    #[cfg(windows)]
    if let Some(bash) = from_where(env) {
        return Some(bash);
    }
    [
        ("ProgramFiles", "Git/bin/bash.exe"),
        ("ProgramFiles", "Git/usr/bin/bash.exe"),
        ("ProgramFiles(x86)", "Git/bin/bash.exe"),
        ("LOCALAPPDATA", "Programs/Git/bin/bash.exe"),
    ]
    .into_iter()
    .filter_map(|(name, suffix)| {
        let dir = value(env, name);
        (!dir.is_empty()).then(|| Path::new(dir).join(PathBuf::from_iter(suffix.split('/'))))
    })
    .find(|path| path.is_file())
}

fn augment(env: &mut Env, bash: &Path) {
    let shell = value(env, "SHELL");
    let basename = shell
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let replace_shell = shell.is_empty()
        || matches!(
            basename.strip_suffix(".exe").unwrap_or(&basename),
            "pwsh" | "powershell" | "cmd"
        );
    for name in ["SHELL", "CLAUDE_CODE_GIT_BASH_PATH", "BRAID_GIT_BASH"] {
        if value(env, name).is_empty() || (name == "SHELL" && replace_shell) {
            env.insert(key(env, name).into(), bash.to_string_lossy().into_owned());
        }
    }
    let Some(bin) = bash.parent() else { return };
    let mut root = bin.parent().unwrap_or(bin);
    if root
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|s| s.eq_ignore_ascii_case("usr"))
    {
        root = root.parent().unwrap_or(root);
    }
    let usr = root.join("usr").join("bin");
    let mut path = value(env, "PATH").to_owned();
    for dir in [bin, usr.as_path()] {
        let entry = dir.to_string_lossy();
        if entry.is_empty()
            || (dir != bin && !dir.is_dir())
            || paths(&path).any(|s| s.eq_ignore_ascii_case(&entry))
        {
            continue;
        }
        if !path.is_empty() {
            path.push(';');
        }
        path.push_str(&entry);
    }
    if path != value(env, "PATH") {
        env.insert(key(env, "PATH").into(), path);
    }
}

/// Preserve shell overrides and the existing Windows spelling of `Path`.
#[must_use]
pub fn build_delegation_shell_env(platform: &str, base: &Env) -> Env {
    let mut env = base.clone();
    if let Some(bash) = resolve_windows_git_bash(platform, base) {
        augment(&mut env, &bash);
    }
    env
}

#[must_use]
pub fn resolve_shell_command(platform: &str, env: &Env) -> (PathBuf, &'static str) {
    if let Some(bash) = resolve_windows_git_bash(platform, env) {
        (bash, "-c")
    } else if matches!(platform, "win32" | "windows") {
        ("cmd.exe".into(), "/c")
    } else {
        ("/bin/sh".into(), "-c")
    }
}

pub(crate) struct ShellCleanup(Option<PathBuf>);

impl Drop for ShellCleanup {
    fn drop(&mut self) {
        if let Some(path) = &self.0 {
            let _ = std::fs::remove_file(path);
        }
    }
}

// SpawnSpec quotes every argument, including `/c`. Its batch path supplies the
// unquoted switches; delayed expansion keeps the command out of the temp file
// and lets the inner cmd parse quotes, redirects and %variables% exactly once.
fn cmd_spec(command: &str) -> io::Result<(SpawnSpec, ShellCleanup)> {
    use std::io::Write;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let path = std::path::absolute(std::env::temp_dir())?.join(format!(
        "braid-shell-{}-{}.cmd",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let mut file = std::fs::File::create_new(&path)?;
    let guard = ShellCleanup(Some(path.clone()));
    let written = file.write_all(
        b"@setlocal EnableDelayedExpansion\r\n@\"%SystemRoot%\\System32\\cmd.exe\" /d /s /v:off /c \"!BRAID_SHELL_COMMAND!\"\r\n",
    );
    drop(file);
    written?;
    let mut spec = SpawnSpec::new(path);
    spec.env_overrides
        .insert("BRAID_SHELL_COMMAND".into(), command.into());
    Ok((spec, guard))
}

/// Keep the cleanup guard alive through execution, including gated spawn failures.
pub(crate) fn shell_spec(command: &str, cwd: &Path) -> io::Result<(SpawnSpec, ShellCleanup)> {
    let mut env = Env::new();
    if cfg!(windows) {
        env.extend(std::env::vars_os().filter_map(|(key, val)| {
            let key = key.into_string().ok()?;
            if key.contains('=') {
                return None;
            }
            Some((key, val.into_string().ok()?))
        }));
    }
    let (shell, flag) = resolve_shell_command(std::env::consts::OS, &env);
    let (mut spec, guard) = if flag == "/c" {
        cmd_spec(command)?
    } else {
        let mut spec = SpawnSpec::new(std::path::absolute(&shell)?);
        spec.args = vec![flag.into(), command.into()];
        if cfg!(windows) {
            augment(&mut env, &shell);
            spec.env_overrides = env;
        }
        (spec, ShellCleanup(None))
    };
    spec.cwd = Some(std::path::absolute(cwd)?);
    Ok((spec, guard))
}
