use super::{
    Session, board, core_error, env_value, exec, flow, jobs, policy, text, transport::Reply,
    validate_cwd, worktree,
};
use braid_core::reader::workspace::repo_root;
use serde_json::{Value, json};
use std::path::Path;

pub(super) struct Caller {
    pub host: Option<String>,
    pub session: Option<String>,
    pub apps: bool,
}

impl Caller {
    pub fn new(client: &Session, meta: &Value) -> Self {
        let apps = client.apps.is_some();
        let fallback = env_value("BRAID_CALLER_SESSION_ID");
        let session = if apps {
            [
                meta["threadId"].as_str(),
                meta["openai/session"].as_str(),
                fallback.as_deref(),
            ]
            .into_iter()
            .flatten()
            .map(str::trim)
            .find(|s| !s.is_empty() && s.encode_utf16().count() <= 256 && !s.contains('\0'))
            .map(str::to_owned)
        } else {
            fallback
        };
        let host = if apps && session.is_some() {
            Some("codex".into())
        } else {
            env_value("BRAID_CALLER_HOST")
                .or_else(|| client.host.clone())
                .or_else(|| apps.then(|| "codex".into()))
        };
        Self {
            host,
            session,
            apps,
        }
    }
}

pub(super) fn blocking(params: &Value) -> bool {
    let action = text(&params["arguments"]["action"]).trim();
    match text(&params["name"]) {
        "braid_wait" | "braid_ask" | "braid_send" | "braid_continue" | "braid_restart"
        | "braid_cancel" | "braid_handoff" | "braid_fork" | "braid_steer" => true,
        "braid_flow" => matches!(action, "approve" | "cancel" | "rerun"),
        "braid_worktree" => action == "cleanup",
        "braid_board" => matches!(
            action,
            "send"
                | "continue"
                | "handoff"
                | "restart"
                | "cancel"
                | "fork"
                | "diff"
                | "steer"
                | "steer:preview"
                | "steer:receipt"
                | "callback:retry"
                | "worktree:cleanup"
                | "flow:approve"
                | "flow:cancel"
                | "flow:rerun"
                | "update:apply"
                | "update:check"
        ),
        _ => false,
    }
}

pub(super) fn outcome(body: &str, error: bool) -> Value {
    json!({"isError":error,"content":[{"type":"text","text":body.trim()}]})
}

pub(super) fn call(params: &Value, caller: &Caller) -> Reply {
    let name = params["name"].as_str().unwrap_or("undefined");
    let args = &params["arguments"];
    match name {
        "braid_global" | "braid_thread" if caller.apps => {
            return Ok(json!({"content":[],"structuredContent":{"surface":&name[6..]}}));
        }
        "braid_board" if caller.apps => return Ok(board::call(args, caller.session.as_deref())),
        "braid_send" | "braid_wait" | "braid_observe" | "braid_continue" | "braid_result"
        | "braid_cancel" | "braid_status" | "braid_ask" | "braid_handoff" | "braid_models"
        | "braid_worktree" | "braid_restart" | "braid_route" | "braid_flow" | "braid_steer"
        | "braid_fork" | "braid_config" | "braid_usage" | "braid_doctor" => (),
        _ => return Err((-32601, format!("Unknown tool: {name}"))),
    }
    let cwd = match validate_cwd(&args["cwd"]) {
        Ok(cwd) => cwd,
        Err(message) => return Ok(outcome(&message, true)),
    };
    if let Err(message) = validate(name, args) {
        return Ok(outcome(&message, true));
    }
    Ok(dispatch(name, args, &cwd, caller)
        .unwrap_or_else(|error| outcome(&format!("braid error: {error}"), true)))
}

fn validate(name: &str, args: &Value) -> Result<(), String> {
    let action = text(&args["action"]);
    let id = text(&args["id"]).trim();
    match name {
        "braid_wait" if args.get("ids").is_some() => {
            let ids = args["ids"]
                .as_array()
                .ok_or("braid_wait: `ids` must be an array of job IDs")?;
            if id.is_empty() && ids.iter().all(|v| text(v).trim().is_empty()) {
                return Err("braid_wait: `ids` must contain at least one job ID".into());
            }
        }
        "braid_restart" if id.is_empty() => return Err("braid_restart: `id` is required.".into()),
        "braid_flow" => match action.trim() {
            "trace" | "list" | "validate" => (),
            "status" | "approve" | "cancel" | "rerun" if id.is_empty() => {
                return Err("braid_flow: `id` is required.".into());
            }
            "rerun" if text(&args["stage"]).trim().is_empty() => {
                return Err("braid_flow rerun: `stage` is required.".into());
            }
            "status" | "approve" | "cancel" | "rerun" => (),
            _ => return Err("braid_flow: invalid `action`.".into()),
        },
        "braid_worktree" => match action {
            "list" => (),
            "preflight" | "cleanup" | "summary" => {
                if text(&args["name"]).trim().is_empty() {
                    return Err(format!("braid_worktree {action}: `name` is required."));
                }
            }
            _ => {
                return Err(
                    "braid_worktree: `action` must be \"list\", \"cleanup\" or \"preflight\"."
                        .into(),
                );
            }
        },
        _ => (),
    }
    Ok(())
}

fn dispatch(name: &str, args: &Value, cwd: &Path, caller: &Caller) -> Result<Value, String> {
    let root = || repo_root(cwd, None).map_err(core_error);
    let host = caller.host.as_deref();
    let result = match name {
        "braid_status" | "braid_result" | "braid_observe" => {
            let (body, error) = jobs::query(name, args, &root()?)?;
            return Ok(outcome(&body, error));
        }
        "braid_route" => policy::route(args, cwd, host, caller.session.as_deref())?,
        "braid_models" | "braid_config" | "braid_usage" | "braid_doctor" => {
            policy::query(name, args, &root()?, host)?
        }
        "braid_worktree" if args["action"] != "cleanup" => {
            let result = worktree::query(args, &root()?)?;
            return Ok(outcome(&result.to_string(), result["ok"] == false));
        }
        "braid_flow"
            if matches!(
                text(&args["action"]).trim(),
                "status" | "trace" | "list" | "validate"
            ) =>
        {
            flow::query(args, &root()?)?
        }
        _ => return exec::tool(name, args, cwd, caller),
    };
    Ok(outcome(
        &format!("{result:#}"),
        name == "braid_flow" && result["ok"] == false,
    ))
}
