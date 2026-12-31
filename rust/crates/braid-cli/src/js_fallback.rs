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
    cmd.arg(package_root()?.join("bin/braid.mjs"));
    Ok(cmd)
}

pub fn validate_flow(a: &Args) -> CliResult<serde_json::Value> {
    let output = Command::new("node")
        .arg(package_root()?.join("src/flow/validate-host.mjs"))
        .args(&a.raw)
        .env("BRAID_BIN_NATIVE", env::current_exe()?)
        .stderr(std::process::Stdio::inherit())
        .output()?;
    if !output.status.success() {
        return Err("Flow validation host failed".into());
    }
    Ok(serde_json::from_slice(&output.stdout)?)
}
