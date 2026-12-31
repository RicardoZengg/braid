use super::{
    Invocation, InvocationRequest,
    output::{Reply, text, truthy},
};
use serde_json::Value;

pub(super) fn build(req: &InvocationRequest) -> Invocation {
    let mut args = vec!["-p", "--output-format"];
    args.extend(if req.ask() {
        ["json", "--no-session-persistence"]
    } else {
        ["stream-json", "--verbose"]
    });
    let workspace = req.workspace.to_string_lossy();
    args.extend(["--add-dir", &workspace]);
    if let Some(id) = req.resume() {
        args.extend(["--resume", id]);
    }
    match (req.restricted(), req.read_only()) {
        (false, false) => args.push("--dangerously-skip-permissions"),
        (false, true) => args.extend([
            "--dangerously-skip-permissions",
            "--disallowed-tools",
            "Edit,Write,NotebookEdit",
        ]),
        (true, true) => args.extend([
            "--restricted",
            "--permission-mode",
            "plan",
            "--permission-prompts",
            "none",
        ]),
        (true, false) => args.extend([
            "--permission-mode",
            "acceptEdits",
            "--permission-prompts",
            "none",
        ]),
    }
    if let Some(model) = req.model() {
        args.extend(["--model", model]);
    }
    if let Some(effort) = req.effort() {
        args.extend(["--effort", effort]);
    }
    req.invocation(args)
}

fn message(value: &Value) -> String {
    if let Some(result) = value["result"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return result.to_owned();
    }
    if let Some(errors) = value["errors"].as_array() {
        let joined = errors
            .iter()
            .map(|e| {
                e.as_str()
                    .or_else(|| text(&e["message"]))
                    .map_or_else(|| e.to_string(), str::to_owned)
            })
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("; ");
        if !joined.is_empty() {
            return joined;
        }
    }
    text(&value["error"])
        .or_else(|| text(&value["error"]["message"]))
        .or_else(|| text(&value["message"]))
        .unwrap_or("Claude Code execution failed.")
        .into()
}

pub(super) fn reply(value: &Value) -> Reply<'_> {
    if value["is_error"] == true
        || truthy(&value["error"])
        || text(&value["subtype"]).is_some_and(|s| s.starts_with("error"))
    {
        return Err(message(value));
    }
    Ok((
        value["result"].as_str().unwrap_or_default(),
        text(&value["session_id"]),
    ))
}
