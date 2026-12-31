mod admin;
pub mod bridge;
mod dispatch;
mod flow;
mod flow_inspect;
mod handoff_fork;
mod lifecycle;
mod route;
mod steer;
mod usage_prune;
mod worktree;

use crate::{Args, CliResult, config, js_fallback, root};
use braid_core::{lifecycle::parse_finite_timeout, reader::policy};
use braid_runtime::{drivers, targets, worker};

pub fn run(a: &Args) -> CliResult {
    match a.cmd.as_str() {
        "_worker" => Ok(worker::cmd_worker(
            a.pos.first().ok_or("braid _worker: missing <job-id>")?,
        )?),
        "_flow_worker" => Ok(worker::cmd_flow_worker(
            a.pos
                .first()
                .ok_or("braid _flow_worker: missing <flow-id>")?,
        )?),
        "ask" => ask(a),
        "send" | "continue" | "restart" => dispatch::run(a),
        "steer" => steer::run(a),
        "fork" | "handoff" => handoff_fork::run(a),
        "wait" | "observe" | "result" | "cancel" | "callback" | "status" => lifecycle::run(a),
        "flow" => flow::run(a),
        "worktree" => worktree::run(a),
        "route" => route::run(a),
        "models" | "config" | "doctor" | "update" | "_update_check" => admin::run(a),
        "usage" | "prune" => usage_prune::run(a),
        "install" | "uninstall" | "ui" => js_fallback::run(a),
        other => Err(format!("unknown subcommand \"{other}\" (run `braid --help`)").into()),
    }
}

// The runtime's ask parser only accepts ask-specific flags. Normalize aliases and drop
// unrelated global flags, but don't read --stdin twice or pass its contents on argv.
fn ask(a: &Args) -> CliResult {
    let to = a
        .get("to")
        .filter(|s| !s.is_empty())
        .ok_or("`ask` requires `--to <agy|codex|claude|dsh|grok>`")?;
    a.validate_permissions()?;
    let target = to.to_ascii_lowercase();
    if !drivers::is_valid_target(&target) {
        return Err(format!(
            "unknown target \"{to}\" (active targets: {})",
            drivers::TARGET_IDS.join(", ")
        )
        .into());
    }
    let cfg = config(a, &root()?)?.config;
    if !policy::is_agent_enabled(&cfg, &target) {
        return Err(format!("target \"{target}\" is disabled in Braid settings (re-enable in Braid settings or set agents.{target}.enabled=true)").into());
    }
    if targets::resolve_target_binary(&target).is_none() {
        return Err(dispatch::missing_target(&target).into());
    }
    let prompt = a.prompt()?;
    let timeout = a
        .get("timeout")
        .filter(|s| !s.is_empty())
        .or_else(|| cfg["timeouts"]["ask"].as_str())
        .unwrap_or("2m");
    let timeout = parse_finite_timeout(
        &timeout.into(),
        "2m",
        braid_core::lifecycle::MAX_BACKGROUND_MS,
    )
    .map_err(|e| match e {
        "finite_required" => {
            format!("--timeout \"{timeout}\" is not allowed here (expected a finite duration)")
        }
        "timeout_ceiling" => format!("--timeout \"{timeout}\" exceeds maximum 120m ceiling"),
        _ => format!("invalid --timeout \"{timeout}\" (examples: 100s, 2m, 120m)"),
    })?;
    let mut argv = vec![
        format!("--to={target}"),
        format!("--prompt={prompt}"),
        format!("--timeout={timeout}"),
    ];
    for key in ["model", "effort", "config"] {
        if let Some(value) = a.get(key).filter(|v| key != "config" || !v.is_empty()) {
            argv.push(format!("--{key}={value}"));
        }
    }
    for key in ["restricted", "unrestricted"] {
        if a.flag(key) {
            argv.push(format!("--{key}"));
        }
    }
    let code = worker::cmd_ask(&argv)?;
    admin::notify(a, &cfg);
    Ok(code)
}
