//! The ESM bridge is one-way. Never resolve a JS entrypoint relative to the user's cwd.
use crate::{Args, CliResult};
use std::{env, path::PathBuf, process::Command};

pub fn package_root() -> CliResult<PathBuf> {
    let exe = env::current_exe()?;
    for path in exe.ancestors() {
        let root = if path.ends_with("native") {
            path.parent()
        } else if path.ends_with("rust/target") {
            path.parent().and_then(|p| p.parent())
        } else {
            None
        };
        if let Some(root) = root
            && root.join("bin/braid.mjs").is_file()
        {
            return Ok(root.to_owned());
        }
    }
    if let Some(entry) = env::var_os("BRAID_BIN") {
        let path = PathBuf::from(entry);
        if path.is_absolute()
            && path.ends_with("bin/braid.mjs")
            && path.is_file()
            && let Some(root) = path.parent().and_then(|p| p.parent())
        {
            return Ok(root.to_owned());
        }
    }
    Err("cannot locate bin/braid.mjs; set BRAID_BIN".into())
}

pub fn command() -> CliResult<Command> {
    let mut cmd = Command::new("node");
    cmd.arg(package_root()?.join("bin/braid.mjs"))
        .env("BRAID_CLI_BACKEND", "js");
    Ok(cmd)
}

pub fn run(a: &Args) -> CliResult {
    let mut cmd = command()?;
    cmd.args(&a.raw);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        Err(cmd.exec().into())
    }
    #[cfg(not(unix))]
    Ok(cmd.status()?.code().unwrap_or(1))
}
