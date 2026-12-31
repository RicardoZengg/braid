//! CLI admission and presentation for detached turns. Only the host supplies dispatch facts.
mod launch;

use super::{admin, lifecycle, worktree};
use crate::{
    Args, CliResult, MAX_JS_SAFE_INTEGER, config, home, locate, new_id, paths, root, text,
    timestamp,
};
use braid_core::{
    DurationSpec, ErrorCategory,
    dispatch::{self, Entry, Plan, Scope},
    lifecycle::{self as budget, WAIT_GRACE_MS},
    reader::{
        policy,
        workspace::{self, LocatedJob, Workspace},
    },
};
use braid_runtime::{drivers, targets};
pub(super) use launch::{launch, launch_steer};
use serde_json::{Value, json};
use std::{env, path::Path};

const SEND_TARGET: &str = "`send` requires `--to <agy|codex|claude|dsh|grok>`";

pub(super) fn missing_target(target: &str) -> String {
    let hint = match target {
        "agy" => {
            "AGY CLI was not found. Install it from https://antigravity.google/docs/cli/install and verify with `agy --version`."
        }
        "codex" => {
            "Codex CLI was not found. Install `@openai/codex` or Codex.app and verify with `codex --version`."
        }
        "claude" => {
            "Claude Code CLI was not found. Install `@anthropic-ai/claude-code` or `brew install claude` and verify with `claude --version`."
        }
        "dsh" => {
            "DeepSeek Harness CLI (`dsh`) was not found. Install DeepSeek Harness and verify with `dsh --version`."
        }
        "grok" => {
            "Grok Build CLI (`grok`) was not found. Install from https://x.ai/cli and verify with `grok --version`."
        }
        _ => "",
    };
    format!("target CLI \"{target}\" is not installed or not found on PATH.\n{hint}")
}

pub(super) fn validate_target(s: &Scope, target: &str) -> CliResult<()> {
    if !drivers::is_valid_target(target) {
        return Err(format!(
            "unknown target \"{target}\" (active targets: {})",
            drivers::TARGET_IDS.join(", ")
        )
        .into());
    }
    if !policy::is_agent_enabled(&s.config.config, target) {
        return Err(format!("target \"{target}\" is disabled in Braid settings (re-enable in Braid settings or set agents.{target}.enabled=true)").into());
    }
    if !s.facts["binaries"][target].is_string() {
        return Err(missing_target(target).into());
    }
    Ok(())
}

fn env_value(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| !s.is_empty())
}

pub(super) fn scope(a: &Args, root: &Path) -> CliResult<Scope> {
    let paths = paths(a);
    let cfg = config(a, root)?;
    let caller = |key, var| {
        a.get(key)
            .filter(|v| a.cmd != "restart" && !v.is_empty())
            .map(str::to_owned)
            .or_else(|| env_value(var))
    };
    let mut host = caller("callerHost", "BRAID_CALLER_HOST");
    let mut session = caller("callerSession", "BRAID_CALLER_SESSION_ID");
    if session.is_none() {
        session = env_value("ANTIGRAVITY_CONVERSATION_ID");
        host.get_or_insert_with(|| if session.is_some() { "agy" } else { "cli" }.into());
    }
    let depth = env_value("BRAID_ROUTING_DEPTH").unwrap_or_default();
    let depth = depth.trim();
    let depth = if !depth.is_empty() && depth.bytes().all(|c| c.is_ascii_digit()) {
        depth.parse::<u64>().unwrap_or(MAX_JS_SAFE_INTEGER)
    } else {
        0
    };
    let mut binaries = json!({});
    let mut available = vec![];
    for &id in &drivers::TARGET_IDS {
        if a.cmd == "send"
            && !a
                .get("to")
                .is_some_and(|to| to.trim().eq_ignore_ascii_case(id))
        {
            continue;
        }
        if let Some(path) = targets::resolve_target_binary(id) {
            binaries[id] = path.into();
            available.push(id);
        }
    }
    let mut facts = json!({
        "available":available,"binaries":binaries,"explicitConfigPath":paths.explicit,
        "routingDepth":depth,"host":host,"sessionId":session,
        "sessionTitle":caller("callerTitle", "BRAID_CALLER_SESSION_TITLE"),
        "parent":{"id":env_value("BRAID_PARENT_JOB_ID")},"flow_id":env_value("BRAID_FLOW_ID"),
        "disableDshIsolation":env::var("BRAID_DSH_ISOLATE_SESSIONS").as_deref() == Ok("0"),
    });
    if !matches!(a.cmd.as_str(), "send" | "flow") {
        let branch = worktree::read_git(root, &["rev-parse", "--abbrev-ref", "HEAD"]);
        facts["worktreeMatch"] = json!(
            branch
                .as_deref()
                .is_some_and(|b| b.starts_with("braid/") && worktree::matches(root, b))
        );
        facts["branch"] = json!(branch);
    }
    let mut scope = Scope::new(&paths.home, root, &timestamp(), facts)?;
    scope.config = cfg;
    Ok(scope)
}

pub(super) fn wait_override(a: &Args) -> CliResult<Option<DurationSpec>> {
    if a.flag("wait") && a.flag("json") {
        return Err("cannot combine `--wait` and `--json`".into());
    }
    let Some(raw) = a.get("waitTimeout") else {
        return Ok(None);
    };
    budget::parse_wait_timeout_override(&a.opts["waitTimeout"])
        .map(Some)
        .map_err(|_| format!("invalid --wait-timeout \"{raw}\" (examples: none, 100s, 20m)").into())
}

fn timeout_error(raw: &str, reason: &str) -> String {
    if reason == "timeout_ceiling" {
        format!("--timeout \"{raw}\" exceeds maximum 120m ceiling")
    } else {
        format!("invalid --timeout \"{raw}\" (examples: none, 10m, 60m, 300s)")
    }
}

fn request(a: &Args, default_timeout: &Value) -> CliResult<Value> {
    let mut q = json!({});
    // An omitted restart timeout comes from the bound spec, not the status projection.
    let raw = a.opts.get("timeout").filter(|v| *v != "");
    if a.cmd != "restart" || raw.is_some() {
        let raw = raw.unwrap_or(default_timeout);
        q["timeout"] = budget::parse_valid_send_timeout(raw, "none")
            .map_err(|e| timeout_error(text(raw), e))?
            .into();
    }
    if let Some(stall) = a
        .get("stallTimeout")
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        q["stallTimeout"] = stall.into();
    }
    for k in ["model", "effort", "restricted", "unrestricted"] {
        if let Some(value) = a.opts.get(k) {
            q[k] = value.clone();
        }
    }
    if a.cmd != "restart" {
        q["readonly"] = a.opts["readonly"].clone();
        q["raw"] = a.opts["raw"].clone();
    }
    Ok(q)
}

fn checked_plan(
    s: &Scope,
    target: &str,
    q: &Value,
    result: Result<Plan, braid_core::CoreError>,
) -> CliResult<Plan> {
    if let Err(err) = &result
        && err.category == ErrorCategory::InvalidInput
    {
        // Keep the driver's actionable effort diagnostic rather than the policy category.
        drivers::resolve_model_and_effort(
            target,
            drivers::InvocationKind::Send,
            q["model"].as_str(),
            q["effort"].as_str(),
            &json!(s.config),
        )?;
    }
    Ok(result?)
}

pub(super) fn send(a: &Args, prompt: &str) -> CliResult<Value> {
    let target = a
        .get("to")
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or(SEND_TARGET)?
        .to_ascii_lowercase();
    for k in ["model", "effort"] {
        if a.get(k).is_some_and(|v| v.trim().is_empty()) {
            return Err(format!("Invalid {k}").into());
        }
    }
    let root = root()?;
    let cwd = env::current_dir()?;
    let mut s = scope(a, &root)?;
    let mut q = request(a, &s.config.config["timeouts"]["send"])?;
    validate_target(&s, &target)?;
    q["to"] = json!(target);
    q["prompt"] = prompt.into();
    q["cwd"] = json!(cwd);
    q["verifyCmd"] = a.opts["verify"].clone();
    let name = a.get("worktree").filter(|v| !v.is_empty());
    let tree = if a.flag("worktree") || name.is_some() {
        let tree = worktree::create(&root, &cwd, name, None, a.flag("mirrorEnv"))?;
        q["worktree"] = tree.facts["name"].clone();
        q["baseCommit"] = tree.facts["base_commit"].clone();
        s.facts["worktree"] = tree.facts.clone();
        Some(tree)
    } else {
        None
    };
    let id = format!("{target}-{}", new_id());
    let result = checked_plan(&s, &target, &q, dispatch::dispatch_send(&s, &q, &id))
        .and_then(|plan| launch(&s, plan));
    if result.is_err()
        && let Some(tree) = tree
    {
        tree.rollback()?;
    }
    result
}

fn source(a: &Args) -> CliResult<LocatedJob> {
    let positional = a.pos.first().map(String::as_str).filter(|s| !s.is_empty());
    let id = a.get("id").filter(|s| !s.is_empty());
    if a.cmd == "restart" {
        return locate(
            a,
            Some(positional.or(id).ok_or("`restart` requires `<job-id>`")?),
        );
    }
    if !a.flag("last") {
        return locate(
            a,
            Some(
                id.or(positional)
                    .ok_or("`continue` requires `--id <job-id>` or `--last`")?,
            ),
        );
    }
    // Unlike an explicit id, --last never crosses repository/worktree boundaries.
    let root = root()?;
    let state = Workspace::open(&home(), &root, None)?.load_state()?;
    let to = a.get("to").filter(|v| !v.is_empty());
    for job in state["jobs"].as_array().unwrap().iter().rev() {
        if !text(&job["conversation_id"]).is_empty()
            && to.is_none_or(|id| text(&job["target"]).eq_ignore_ascii_case(id))
            && lifecycle::inspect(job)?["status"] != "running"
        {
            return Ok(LocatedJob {
                root,
                job: job.clone(),
            });
        }
    }
    let label = to.map_or_else(|| "braid".into(), |t| format!("\"{t}\""));
    Err(format!("no previous resumable {label} job found in this workspace").into())
}

fn followup(a: &Args) -> CliResult<Value> {
    let LocatedJob { root, job } = source(a)?;
    let restart = a.cmd == "restart";
    let id = text(&job["id"]);
    let target = text(&job["target"]);
    if restart && target == "flow" {
        let name = ["flow_specifier", "model"]
            .into_iter()
            .find_map(|k| job[k].as_str().filter(|s| !s.is_empty()))
            .unwrap_or("<flow-name>");
        let name = if name.contains(char::is_whitespace) {
            json!(name).to_string()
        } else {
            name.to_owned()
        };
        return Err(format!(
            "cannot `restart` flow job {id}; rerun with `braid flow {name} --prompt \"...\"`"
        )
        .into());
    }
    if lifecycle::inspect(&job)?["status"] == "running" {
        let hint = if restart {
            "cancel it before restarting"
        } else {
            "wait for it or cancel it before continuing"
        };
        return Err(format!("job {id} is still running — {hint}").into());
    }
    if restart {
        if !Path::new(text(&job["spec_file"])).is_file() {
            return Err(format!("job {id} has no stored spec_file to restart").into());
        }
    } else {
        let cleanup = &job["tree_cleanup"];
        if !cleanup.is_null() && cleanup["confirmed"] != true {
            let reason = text(&cleanup["reason"]);
            let reason = if reason.len() <= 64
                && reason.starts_with(|c: char| c.is_ascii_lowercase())
                && reason
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
            {
                reason
            } else {
                "cleanup_unconfirmed"
            };
            return Err(format!(
                "job {id} cleanup unconfirmed ({reason}); cannot continue this session"
            )
            .into());
        }
        if text(&job["conversation_id"]).is_empty() {
            return Err(format!("job {id} has no recorded session/conversation ID to continue (use `restart {id}` instead)").into());
        }
    }
    let cwd = job["cwd"].as_str().map_or(root.as_path(), Path::new);
    if !cwd.is_dir() {
        return Err(format!(
            "recorded working directory \"{}\" for job {id} no longer exists",
            cwd.display()
        )
        .into());
    }
    let prompt = (!restart).then(|| a.prompt()).transpose()?;
    let mut s = scope(a, &root)?;
    validate_target(&s, target)?;
    if !job["flow_id"].is_null() || !job["workflow_task"].is_null() {
        s.entry = Entry::Flow;
    }
    let mut q = request(a, &job["timeout"])?;
    q["id"] = id.into();
    if let Some(prompt) = prompt {
        q["prompt"] = prompt.into();
        if a.flag("writable") && job["readonly"] == true {
            // Preserve the source access evidence; the CLI override applies only to the new turn.
            q["readonly"] = true.into();
            s.facts["explicitWritable"] = true.into();
        }
    }
    s.facts["prior"] = job.clone();
    let child = format!("{target}-{}", new_id());
    let planner = if restart {
        dispatch::dispatch_restart
    } else {
        dispatch::continue_job
    };
    let plan = checked_plan(&s, target, &q, planner(&s, &q, &child))?;
    launch(&s, plan)
}

fn payload(record: &Value) -> Value {
    let mut out = json!({"job_id":record["id"]});
    for key in [
        "target",
        "status",
        "readonly",
        "permissions",
        "model",
        "effort",
    ] {
        out[key] = record[key].clone();
    }
    if record["continued_from"].is_string() {
        out["continued_from"] = record["continued_from"].clone();
        out["conversation_id"] = record["conversation_id"].clone();
    } else if record["restarted_from"].is_string() {
        out["restarted_from"] = record["restarted_from"].clone();
    } else {
        for key in [
            "timeout",
            "worktree_path",
            "worktree_branch",
            "worktree_base_commit",
            "started_at",
        ] {
            if let Some(v) = record.get(key) {
                out[key] = v.clone();
            }
        }
    }
    out
}

fn detail(job: &Value) -> String {
    let target = text(&job["target"]);
    if let Some(id) = job["continued_from"].as_str() {
        return format!(
            "continuing {id} on {target}, session={}",
            text(&job["conversation_id"])
        );
    }
    if let Some(id) = job["restarted_from"].as_str() {
        return format!("restarted {id} on {target}");
    }
    let access = if job["readonly"] == true {
        "readonly"
    } else {
        "writable"
    };
    let model = job["model"].as_str().unwrap_or("default");
    let effort = job["effort"]
        .as_str()
        .map(|s| format!(", effort={s}"))
        .unwrap_or_default();
    format!(
        "target={target}, access={access}, permissions={}, model={model}{effort}",
        text(&job["permissions"])
    )
}

pub(super) fn run(a: &Args) -> CliResult {
    if a.cmd == "send" && a.get("to").is_none_or(str::is_empty) {
        return Err(SEND_TARGET.into());
    }
    a.validate_permissions()?;
    let wait = wait_override(a)?;
    budget::parse_optional_stall_timeout(&a.opts["stallTimeout"])
        .map_err(|why| timeout_error(text(&a.opts["stallTimeout"]).trim(), why))?;
    let job = if a.cmd == "send" {
        send(a, &a.prompt()?)?
    } else {
        followup(a)?
    };
    let id = text(&job["id"]);
    let root = workspace::repo_root(Path::new(text(&job["cwd"])), None)?;
    if a.cmd != "restart" {
        admin::notify(a, &config(a, &root)?.config);
    }
    if a.flag("wait") {
        eprintln!("[braid] job {id} started ({})", detail(&job));
        let budget =
            budget::resolve_composite_wait_budget_ms(&job["timeout"], wait, WAIT_GRACE_MS)?;
        return lifecycle::wait_single(&root, id, budget, true);
    }
    if a.flag("json") {
        println!("{}", payload(&job));
    } else {
        if let Some(prev) = job["restarted_from"].as_str() {
            println!(
                "Restarted {prev} as new job {id} ({}).",
                text(&job["target"])
            );
        } else {
            println!("Job {id} started ({}).", detail(&job));
        }
        println!("Collect with: braid wait {id}");
    }
    Ok(0)
}
