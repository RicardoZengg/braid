//! ESM turns use the CLI's admission, managed worktree receipts and worker publication.
use super::{absolute, flag, required};
use crate::{
    Args, CliResult,
    commands::{dispatch, flow, worktree},
    text,
};
use braid_core::{
    board::delivery,
    flow::{FlowResult, checkpoint::Store, plan_turn},
    observation,
    reader::workspace::Workspace,
};
use serde_json::{Value, json};

// Only a claimed checkpoint task may use a preallocated child ID.
fn turn_id(args: &Args, p: &Value) -> CliResult<String> {
    let Some(id) = p.get("jobId") else {
        return Ok(format!("{}-{}", text(&p["target"]), crate::new_id()));
    };
    let task = &p["flowMeta"]["workflowTask"];
    let parent = crate::locate(args, Some(required(&task["flow_id"])?))?.job;
    let slot = format!(
        "{}/{}",
        required(&task["stage_key"])?,
        required(&task["task_key"])?
    );
    let workflow = &parent["workflow"];
    let claim = &workflow["tasks"][&slot];
    if parent["status"] != "running"
        || parent["id"] != p["flowMeta"]["flowId"]
        || parent["id"] != p["flowMeta"]["parentJobId"]
        || workflow["execution_seq"] != task["execution_seq"]
        || claim["phase"] != "claimed"
        || claim["job_id"] != *id
    {
        return Err("stale_claim".into());
    }
    Ok(required(id)?.to_owned())
}

fn dispatch_turn(p: &Value) -> CliResult<Value> {
    let root = crate::root()?;
    let prior_id = p["continuedFrom"].as_str().or(p["handedOffFrom"].as_str());
    // Follow-ups also need the live branch and managed worktree identity checks.
    let command = if prior_id.is_some() {
        "continue"
    } else {
        "flow"
    };
    let mut args = Args::parse(vec![command.into()])?;
    args.opts["config"] = p["explicitConfigPath"].clone();
    let id = turn_id(&args, p)?;
    let mut scope = dispatch::scope(&args, &root)?;
    if let Some(id) = prior_id {
        let prior = crate::locate(&args, Some(id))?.job;
        if p["continuedFrom"].is_string()
            && (prior["conversation_id"] != p["conversationId"] || prior["target"] != p["target"])
        {
            return Err("stale_callback".into());
        }
        scope.facts["prior"] = prior;
    }
    let mut turn = p.clone();
    let tree = if let Some(name) = p["worktree"].as_str() {
        dispatch::validate_target(&scope, required(&p["target"])?)?;
        let tree = worktree::create(
            &root,
            absolute(&p["cwd"])?,
            Some(name),
            None,
            flag(p, "mirrorEnv")?,
        )?;
        turn["worktree"] = tree.facts["name"].clone();
        turn["baseCommit"] = tree.facts["base_commit"].clone();
        scope.facts["worktree"] = tree.facts.clone();
        Some(tree)
    } else {
        None
    };
    let result = plan_turn(&mut scope, &turn, &id)
        .map_err(Into::into)
        .and_then(|plan| dispatch::launch(&scope, plan));
    if result.is_err()
        && let Some(tree) = tree
    {
        tree.rollback()?;
    }
    result
}

fn spawn_flow_worker(p: &Value) -> CliResult<Value> {
    let root = absolute(&p["root"])?;
    let id = required(&p["id"])?;
    let dir = crate::trajectory(root)?;
    let found = Workspace::open(&crate::home(), root, None)?.lookup_job(Some(id))?;
    let job = &found.job;
    if found.root != root
        || job["status"] != "running"
        || !job["pid"].is_null()
        || job["workflow"]["resume_claim_token"] != required(&p["claim_token"])?
        || job["workflow"]["execution_seq"] != p["execution_seq"]
    {
        return Err("stale_claim".into());
    }
    let def = flow::frozen(job, &dir)?;
    let store = Store::new(&dir, id, &def)?;
    let mut claim = p.clone();
    claim["job"] = job.clone();
    let pid = flow::control::attach(&store, root, &dir, &claim)?;
    Ok(json!({"pid":pid}))
}

pub(super) fn run(op: &str, p: &Value) -> FlowResult<Value> {
    match op {
        "dispatch_turn" => dispatch_turn(p).map_err(|_| "dispatch_failed"),
        "spawn_flow_worker" => spawn_flow_worker(p).map_err(|_| "dispatch_failed"),
        "handoff_summary" => Ok(delivery::handoff(p, 2048)),
        "recovery_hint" => Ok(observation::recovery_hint(&p["job"])),
        _ => Err("unavailable"),
    }
}
