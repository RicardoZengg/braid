//! Only commands that own a worker, a long wait or a mutation cross the CLI boundary.
use super::{
    env_value, paths, text,
    tools::{Caller, outcome},
};
use serde_json::{Value, json};
use std::{
    env,
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
};

fn option(argv: &mut Vec<String>, key: &str, value: &Value) {
    if let Some(s) = value.as_str().filter(|s| !s.is_empty()) {
        argv.push(format!("--{key}={s}"));
    }
}

fn caller_flags(argv: &mut Vec<String>, args: &Value, caller: &Caller) {
    if caller.apps || caller.session.is_some() {
        return;
    }
    let id = text(&args["caller_session"]).trim();
    if !id.is_empty()
        && id.len() <= 160
        && id != "."
        && !id.contains("..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:@-".contains(&b))
    {
        argv.push(format!("--caller-session={id}"));
    }
    if env_value("BRAID_CALLER_SESSION_TITLE").is_none() {
        let cleaned = text(&args["caller_title"])
            .split(|c: char| c.is_control() || c.is_whitespace())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        let title = String::from_utf16_lossy(&cleaned.encode_utf16().take(160).collect::<Vec<_>>());
        if !title.trim().is_empty() {
            argv.push(format!("--caller-title={}", title.trim()));
        }
    }
}

fn arguments(name: &str, args: &Value, caller: &Caller) -> Result<(Vec<String>, bool), String> {
    let command = name.strip_prefix("braid_").ok_or("Unknown command")?;
    let mut argv = vec![command.to_owned()];
    let mut positional = vec![];
    let mut stdin = false;
    let id = text(&args["id"]).trim();
    match command {
        "send" | "continue" | "ask" | "handoff" | "fork" => {
            stdin = !matches!(command, "handoff" | "fork") || !text(&args["prompt"]).is_empty();
            if command == "continue" {
                if args["last"] == true {
                    argv.push("--last".into());
                    option(&mut argv, "to", &args["to"]);
                } else {
                    argv.push(format!("--id={id}"));
                }
            } else {
                option(&mut argv, "to", &args["to"]);
            }
            if matches!(command, "handoff" | "fork") {
                positional.push(id);
            }
            if matches!(command, "send" | "fork" | "handoff")
                && let Some(ro) = args["readonly"].as_bool()
            {
                argv.push(if ro { "--readonly" } else { "--writable" }.into());
            }
            if matches!(command, "send" | "fork") {
                let tree = &args["worktree"];
                if tree == true || tree == "auto" || !text(tree).is_empty() {
                    if tree == true || tree == "auto" {
                        argv.push("--worktree".into());
                    } else {
                        option(&mut argv, "worktree", tree);
                    }
                    if args["mirror_env"] == true {
                        argv.push("--mirror-env".into());
                    }
                }
            }
            if command == "send" {
                if args["raw"] == true {
                    argv.push("--raw".into());
                }
                option(&mut argv, "verify", &args["verify"]);
            } else if command == "fork" {
                option(&mut argv, "base-commit", &args["base_commit"]);
            }
            if let Some(restricted) = args["restricted"].as_bool() {
                argv.push(
                    if restricted {
                        "--restricted"
                    } else {
                        "--unrestricted"
                    }
                    .into(),
                );
            }
            for k in ["model", "effort", "timeout"] {
                option(&mut argv, k, &args[k]);
            }
            if matches!(command, "send" | "continue") {
                caller_flags(&mut argv, args, caller);
            }
        }
        "wait" => {
            let timeout = args["timeout"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("20m");
            argv.push(format!("--timeout={timeout}"));
            if args["fail_fast"] == true {
                argv.push("--fail-fast".into());
            }
            if !id.is_empty() {
                positional.push(id);
            }
            positional.extend(
                args["ids"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|v| text(v).trim())
                    .filter(|s| !s.is_empty()),
            );
        }
        "restart" | "cancel" => {
            positional.push(id);
            if command == "restart" {
                option(&mut argv, "timeout", &args["timeout"]);
            }
        }
        "steer" => {
            positional.push(id);
            for (key, flag) in [
                ("operation_id", "operation-id"),
                ("execution_id", "execution-id"),
                ("trajectory_id", "trajectory"),
            ] {
                option(&mut argv, flag, &args[key]);
            }
            if args["receipt"] == true {
                argv.push("--receipt".into());
            } else {
                stdin = true;
                if args["dry_run"] == true {
                    argv.push("--dry-run".into());
                }
            }
        }
        "flow" => {
            let action = text(&args["action"]).trim();
            let stage = text(&args["stage"]).trim();
            positional.extend([action, id]);
            match action {
                "approve" if !stage.is_empty() => positional.push(stage),
                "rerun" if !stage.is_empty() => argv.push(format!("--from={stage}")),
                "approve" | "cancel" => (),
                _ => return Err("Invalid flow action or stage".into()),
            }
        }
        "worktree" if args["action"] == "cleanup" => {
            positional.extend(["cleanup", text(&args["name"]).trim()]);
            if args["force"] == true {
                argv.push("--force".into());
            }
        }
        "callback" => positional.extend(["retry", id, text(&args["kind"])]),
        "update" => {
            argv.push("--host=codex".into());
            if args["check"] == true {
                argv.push("--check".into());
            }
        }
        _ => return Err("Unknown command".into()),
    }
    if stdin {
        argv.push("--stdin".into());
    }
    if !matches!(command, "wait" | "ask" | "cancel") {
        argv.push("--json".into());
    }
    // Never parse an untrusted id, stage or worktree name as a CLI option.
    if !positional.is_empty() {
        argv.push("--".into());
        argv.extend(positional.into_iter().map(str::to_owned));
    }
    Ok((argv, stdin))
}

pub(super) fn run(name: &str, args: &Value, cwd: &Path, caller: &Caller) -> Result<Output, String> {
    let (argv, stdin) = arguments(name, args, caller)?;
    let mut cmd = Command::new(env::current_exe().map_err(|e| e.to_string())?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let cfg = paths();
    if env_value("BRAID_HOME").is_some() || env_value("BRAID_CONFIG_DIR").is_some() {
        cmd.env("BRAID_HOME", cfg.home);
    }
    if let Some(path) = cfg.explicit {
        cmd.env("BRAID_CONFIG", path);
    }
    if let Some(host) = &caller.host {
        cmd.env("BRAID_CALLER_HOST", host);
    }
    if let Some(session) = &caller.session {
        cmd.env("BRAID_CALLER_SESSION_ID", session);
    } else if caller.apps {
        cmd.env_remove("BRAID_CALLER_SESSION_ID");
    }
    let mut child = cmd
        .args(argv)
        .current_dir(cwd)
        .stdin(if stdin { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(mut pipe) = child.stdin.take() {
        // A CLI validation error may close stdin early; preserve its stderr and exit code.
        let _ = pipe.write_all(text(&args["prompt"]).as_bytes());
    }
    child.wait_with_output().map_err(|e| e.to_string())
}

pub(super) fn tool(name: &str, args: &Value, cwd: &Path, caller: &Caller) -> Result<Value, String> {
    let output = run(name, args, cwd, caller)?;
    let code = output.status.code().unwrap_or(1);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let body = if stdout.is_empty() { &stderr } else { &stdout };
    if name == "braid_wait" {
        let status = match code {
            0 => "done",
            2 => "running",
            4 => "canceled",
            5 => "attention",
            _ => "error",
        };
        return Ok(outcome(
            &format!(
                "[braid_wait exit_code={code} status={status}]\n{}",
                body.trim()
            ),
            matches!(code, 1 | 3),
        ));
    }
    let mut reply = outcome(body, code != 0);
    if !stdout.is_empty()
        && let Some(notice) = stderr
            .lines()
            .find(|line| line.starts_with("[braid] update available:"))
    {
        reply["content"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":"text","text":notice.trim()}));
    }
    Ok(reply)
}
