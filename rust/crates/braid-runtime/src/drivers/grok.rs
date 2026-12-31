use super::{
    Invocation, InvocationRequest,
    output::{Reply, exit, first_text, text, truthy},
};
use serde_json::Value;

pub(super) fn build(req: &InvocationRequest) -> Invocation {
    let format = if req.ask() { "json" } else { "streaming-json" };
    let workspace = req.workspace.to_string_lossy();
    let mut args = vec!["--output-format", format, "--cwd", &workspace];
    if let Some(id) = req.resume() {
        args.extend(["--resume", id]);
    }
    if req.read_only() {
        args.extend(["--permission-mode", "dontAsk"]);
        if req.restricted() {
            args.extend(["--sandbox", "read-only"]);
        }
        args.extend([
            "--disallowed-tools",
            "search_replace,task",
            "--deny",
            "Bash(mkdir*)",
            "--deny",
            "Bash(touch*)",
        ]);
    } else if req.restricted() {
        args.extend(["--permission-mode", "acceptEdits", "--sandbox", "workspace"]);
    } else {
        args.push("--always-approve");
    }
    if let Some(model) = req.model() {
        args.extend(["-m", model]);
    }
    if let Some(effort) = req.effort() {
        args.extend(["--reasoning-effort", effort]);
    }
    // Grok consumes an optional prompt after -p, so it must be last.
    args.push("-p");
    req.invocation(args)
}

fn message(value: &Value, fallback: String) -> String {
    let err = &value["error"];
    if let Some(msg) = first_text(&[err, &err["message"], &err["detail"], &value["message"]]) {
        return msg.into();
    }
    if value["type"] == "error"
        && let Some(data) = first_text(&[&value["data"]])
    {
        return data.into();
    }
    if err.is_array() || err.as_object().is_some_and(|o| !o.is_empty()) {
        return err.to_string();
    }
    fallback
}

pub(super) fn reply<'a>(value: &'a Value, stderr: &str, code: Option<i32>) -> Reply<'a> {
    let error = &value["error"];
    let explicit = error
        .as_str()
        .map_or_else(|| truthy(error), |s| !s.trim().is_empty());
    if value["type"] == "error" || value["is_error"] == true || value["isError"] == true || explicit
    {
        return Err(message(value, "Grok Build execution failed.".into()));
    }
    let reason = &value["stopReason"];
    if let Some(stop) = reason.as_str()
        && stop != "end_turn"
    {
        return Err(message(
            value,
            format!("Grok Build turn did not complete normally (stopReason={stop})."),
        ));
    }
    if code != Some(0) {
        let fallback = if stderr.trim().is_empty() {
            format!("grok ask exited with code {}", exit(code))
        } else {
            stderr.trim().to_owned()
        };
        return Err(message(value, fallback));
    }
    if reason != "end_turn" {
        let missing = if reason.is_null() {
            "missing".into()
        } else {
            reason.to_string()
        };
        return Err(message(
            value,
            format!("Grok Build turn ended without end_turn stopReason ({missing})."),
        ));
    }
    Ok((
        value["text"].as_str().unwrap_or_default(),
        text(&value["sessionId"]).or_else(|| text(&value["session_id"])),
    ))
}
