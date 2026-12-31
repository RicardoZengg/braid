use super::{
    Invocation, InvocationRequest,
    output::{Turn, retry, text},
};
use serde_json::Value;

pub(super) fn build(req: &InvocationRequest) -> Invocation {
    let resume = req.resume();
    let workspace = req.workspace.to_string_lossy();
    let mut args = vec!["exec"];
    if resume.is_some() {
        args.push("resume");
    }
    args.push("--json");
    if req.ask() {
        args.push("--ephemeral");
    }
    // `exec resume` rejects both -C and -s; cwd is still set on the process.
    if resume.is_none() {
        args.extend(["-C", &workspace]);
    }
    args.push("--skip-git-repo-check");
    let sandbox;
    if req.restricted() {
        let mode = if req.read_only() {
            "read-only"
        } else {
            "workspace-write"
        };
        if resume.is_some() {
            sandbox = format!("sandbox_mode=\"{mode}\"");
            args.extend(["-c", &sandbox]);
        } else {
            args.extend(["-s", mode]);
        }
        args.extend(["-c", "approval_policy=\"never\""]);
    } else {
        args.push("--dangerously-bypass-approvals-and-sandbox");
    }
    if let Some(model) = req.model() {
        args.extend(["-m", model]);
    }
    let reasoning;
    if let Some(effort) = req.effort() {
        reasoning = format!("model_reasoning_effort=\"{effort}\"");
        args.extend(["-c", &reasoning]);
    }
    args.extend(resume);
    args.push("-");
    req.invocation(args)
}

pub(super) fn accept(event: &Value, turn: &mut Turn) {
    match event["type"].as_str().unwrap_or_default() {
        "thread.started" => turn.capture(text(&event["thread_id"])),
        "turn.completed" => turn.completed = true,
        "turn.failed" => {
            turn.error = Some(
                text(&event["error"]["message"])
                    .unwrap_or("Codex turn failed.")
                    .into(),
            )
        }
        "error" => {
            turn.retry = Some(
                text(&event["message"])
                    .unwrap_or("Codex stream error.")
                    .into(),
            )
        }
        _ if retry(event) => {
            turn.retry = Some(
                text(&event["message"])
                    .unwrap_or("Codex stream retry.")
                    .into(),
            )
        }
        "item.started" | "item.updated" | "item.completed"
            if event["item"]["type"] == "agent_message" =>
        {
            if let Some(message) = event["item"]["text"].as_str() {
                turn.response = message.to_owned();
            }
        }
        _ => {}
    }
}
