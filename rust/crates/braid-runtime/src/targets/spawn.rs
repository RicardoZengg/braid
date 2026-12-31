use super::{PLATFORM, SpawnCommand, is_executable_file, node_script, path_dirs, which_binary};
use braid_core::process::SpawnSpec;
use std::collections::BTreeMap;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::{env, fs};

/// Escape one argument for the cmd.exe `/d /s /c` command string, not for a CRT argv.
#[must_use]
pub fn quote_cmd_arg(value: &str) -> String {
    if !value.is_empty()
        && !value
            .chars()
            .any(|c| c.is_whitespace() || "\u{feff}\"&|<>()^%!;,=".contains(c))
    {
        return value.to_owned();
    }
    let mut out = String::from("\"");
    let mut slashes = 0;
    for ch in value.chars() {
        if matches!(ch, '"' | '%') {
            out.extend(std::iter::repeat_n('\\', slashes));
        }
        match ch {
            '"' => out.push_str("\"\""),
            '%' => out.push_str("\"^%\""),
            _ => out.push(ch),
        }
        slashes = if ch == '\\' { slashes + 1 } else { 0 };
    }
    out.extend(std::iter::repeat_n('\\', slashes));
    out.push('"');
    out
}

fn node_command(script: &str, args: &[String]) -> SpawnCommand {
    SpawnCommand {
        cmd: "node".into(),
        args: std::iter::once(script.to_owned())
            .chain(args.iter().cloned())
            .collect(),
        windows_verbatim_arguments: false,
    }
}

// Even a seemingly harmless prelude or tail may change the environment or exit status.
const NPM_PREFIX: &str = r#"@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\node.exe" (
  SET "_prog=%dp0%\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\"#;

fn shim_uses_current_node(dir: &Path, env: &BTreeMap<String, String>, cwd: Option<&Path>) -> bool {
    let Some(node) = host_node(true).and_then(|p| p.canonicalize().ok()) else {
        return false;
    };
    let same_node = |path: &Path| path.canonicalize().is_ok_and(|real| real == node);
    let local = dir.join("node.exe");
    if local.exists() {
        return same_node(&local);
    }
    let get = |key: &str| {
        env.iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .map(|(_, v)| v.as_str())
    };
    let raw = get("PATHEXT").unwrap_or_default().to_ascii_lowercase();
    let exts: Vec<_> = raw.split(';').filter(|s| !s.is_empty()).collect();
    if !exts.contains(&".exe")
        || !exts.iter().all(|ext| {
            ext.strip_prefix('.')
                .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric()))
        })
    {
        return false;
    }
    let mut dirs = Vec::new();
    if get("NODEFAULTCURRENTDIRECTORYINEXEPATH").is_none() {
        dirs.push(
            cwd.map(Path::to_owned)
                .or_else(|| env::current_dir().ok())
                .unwrap_or_default(),
        );
    }
    dirs.extend(path_dirs(get("PATH").unwrap_or_default(), "win32").map(PathBuf::from));
    for dir in dirs {
        if !dir.is_absolute() {
            return false;
        }
        for ext in &exts {
            let candidate = dir.join(format!("node{ext}"));
            if candidate.exists() {
                return *ext == ".exe" && same_node(&candidate);
            }
        }
    }
    false
}

fn unwrap_shim(
    binary: &Path,
    windows: bool,
    env: &BTreeMap<String, String>,
    cwd: Option<&Path>,
) -> Option<PathBuf> {
    if windows && !binary.is_absolute() || !binary.is_file() {
        return None;
    }
    let mut file = fs::File::open(binary).ok()?;
    let size = file.metadata().ok()?.len();
    if !(1..=4096).contains(&size) {
        return None;
    }
    let mut buf = vec![0; size as usize];
    file.read_exact(&mut buf).ok()?;
    let text = std::str::from_utf8(&buf).ok()?.replace("\r\n", "\n");
    let relative = text
        .strip_suffix('\n')
        .unwrap_or(&text)
        .strip_prefix(NPM_PREFIX)?
        .strip_suffix("\" %*")?;
    let stem = relative.rsplit_once('.')?.0;
    if !node_script(relative)
        || stem.is_empty()
        || stem.starts_with(['/', '\\'])
        || !stem
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.@+ \\/-".contains(&b))
    {
        return None;
    }
    let dir = binary.parent()?;
    let mut script = PathBuf::new();
    for component in std::path::absolute(dir.join(relative.replace('\\', "/")))
        .ok()?
        .components()
    {
        if component == Component::ParentDir {
            script.pop();
        } else {
            script.push(component);
        }
    }
    (script.is_file() && (!windows || shim_uses_current_node(dir, env, cwd))).then_some(script)
}

fn env_node_shebang(binary: &Path) -> bool {
    if !is_executable_file(binary, false) {
        return false;
    }
    let mut prefix = [0; 256];
    let Ok(n) = fs::File::open(binary).and_then(|mut f| f.read(&mut prefix)) else {
        return false;
    };
    if n == prefix.len() && !prefix.contains(&b'\n') {
        return false;
    }
    let line = prefix[..n]
        .split(|b| *b == b'\n')
        .next()
        .unwrap_or_default();
    let Some(rest) = std::str::from_utf8(line)
        .ok()
        .and_then(|s| s.strip_prefix("#!"))
    else {
        return false;
    };
    let mut words = rest.split_whitespace();
    if words.next() != Some("/usr/bin/env") {
        return false;
    }
    let first = words.next();
    let command = if first == Some("-S") {
        words.next()
    } else {
        first
    };
    command == Some("node") && words.next().is_none()
}

/// Translate a target binary + args into a spawnable command (unwrapping `.js`/`.cmd` shims).
#[must_use]
pub fn build_spawn_command(
    binary: &str,
    args: &[String],
    platform: &str,
    env: &BTreeMap<String, String>,
    cwd: Option<&Path>,
) -> SpawnCommand {
    if node_script(binary) {
        return node_command(binary, args);
    }
    let path = Path::new(binary);
    let batch = binary
        .rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat"));
    if batch && let Some(script) = unwrap_shim(path, platform == "win32", env, cwd) {
        return node_command(&script.to_string_lossy(), args);
    }
    if batch && platform == "win32" {
        let line = std::iter::once(binary)
            .chain(args.iter().map(String::as_str))
            .map(quote_cmd_arg)
            .collect::<Vec<_>>()
            .join(" ");
        return SpawnCommand {
            cmd: env::var("ComSpec")
                .ok()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "cmd.exe".into()),
            args: vec!["/d".into(), "/s".into(), "/c".into(), format!("\"{line}\"")],
            windows_verbatim_arguments: true,
        };
    }
    if platform != "win32"
        && path.is_absolute()
        && which_binary("node", env.get("PATH").map_or("", String::as_str), platform).is_none()
        && env_node_shebang(path)
    {
        return node_command(binary, args);
    }
    SpawnCommand {
        cmd: binary.to_owned(),
        args: args.to_vec(),
        windows_verbatim_arguments: false,
    }
}

/// Adapt to core's absolute-program, *unquoted* argv contract. Its Windows supervisor
/// already wraps batch programs; passing the verbatim cmd string would double-quote it.
pub fn build_spawn_spec(
    binary: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    cwd: Option<&Path>,
) -> io::Result<SpawnSpec> {
    let launch = build_spawn_command(binary, args, PLATFORM, env, cwd);
    let (program, argv) = if launch.windows_verbatim_arguments {
        (binary.to_owned(), args.to_vec())
    } else {
        (launch.cmd, launch.args)
    };
    let path = if program == "node" {
        host_node(cfg!(windows)).ok_or(io::ErrorKind::NotFound)?
    } else {
        std::path::absolute(program)?
    };
    let mut spec = SpawnSpec::new(path);
    spec.args = argv;
    spec.cwd = cwd.map(Path::to_owned);
    Ok(spec)
}

// Native braid isn't Node. Resolve the parent's interpreter independently of the
// child's PATH so a wrapper or cwd shadow cannot silently change the selected Node.
fn host_node(windows: bool) -> Option<PathBuf> {
    let name = if windows { "node.exe" } else { "node" };
    env::split_paths(&env::var_os("PATH")?)
        .filter(|p| p.is_absolute())
        .map(|dir| dir.join(name))
        .find(|p| is_executable_file(p, false))
}
