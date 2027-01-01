use super::{
    Invocation, InvocationRequest,
    output::{Turn, first_text, retry, text},
    write_dsh_model_patch_file,
};
use serde_json::Value;

pub(super) fn build(req: &InvocationRequest) -> Result<Invocation, String> {
    let mode = if !req.restricted() {
        "danger-full-access"
    } else if req.read_only() {
        "read-only"
    } else {
        "workspace-write"
    };
    let patch = write_dsh_model_patch_file(req)?;
    let mut args = vec!["--profile", "headless"];
    if let Some(file) = &patch {
        args.extend(["--patch", file.to_str().ok_or("non-UTF-8 patch path")?]);
    }
    args.push("--json");
    if let Some(id) = req.resume() {
        args.extend(["--session-id", id]);
    }
    args.extend(["--permission-mode", mode, "--approval-policy", "never", "-"]);
    let mut inv = req.invocation(args);
    inv.cleanup_files.extend(patch);
    Ok(inv)
}

fn payload(event: &Value) -> Option<&str> {
    ["text", "result", "response", "answer", "output", "content"]
        .iter()
        .find_map(|k| event[k].as_str())
}

fn terminal_error<'a>(event: &'a Value, prior: Option<&'a str>) -> Option<&'a str> {
    let fallback = prior.unwrap_or("DeepSeek Harness turn ended with error.");
    let reason = &event["reason"];
    if reason["kind"] == "error" {
        return Some(
            first_text(&[
                &reason["error"],
                &reason["error"]["message"],
                &reason["message"],
                &event["message"],
                &event["text"],
            ])
            .unwrap_or(fallback),
        );
    }
    if let Some(error) = first_text(&[&event["error"], &event["error"]["message"]]) {
        return Some(error);
    }
    (event["isError"] == true || event["is_error"] == true)
        .then(|| first_text(&[&event["message"], &event["text"]]).unwrap_or(fallback))
}

pub(super) fn accept(event: &Value, turn: &mut Turn) {
    turn.capture(
        text(&event["sessionId"])
            .or_else(|| text(&event["session_id"]))
            .or_else(|| text(&event["session"]["id"])),
    );
    match event["type"].as_str().unwrap_or_default() {
        "thinking" => {}
        "final" | "result" | "done" | "turn/end" => {
            if let Some(error) = terminal_error(event, turn.error.as_deref()) {
                turn.error = Some(error.into());
                return;
            }
            turn.completed = true;
            if let Some(value) = payload(event) {
                turn.final_response = Some(value.into());
            }
        }
        "error" => {
            let message = first_text(&[
                &event["message"],
                &event["error"],
                &event["error"]["message"],
            ])
            .unwrap_or("DeepSeek Harness stream error.");
            if retry(event) {
                turn.retry = Some(message.into());
            } else {
                turn.error = Some(message.into());
            }
        }
        _ if retry(event) => {
            turn.retry = Some(
                text(&event["message"])
                    .unwrap_or("DeepSeek Harness stream retry.")
                    .into(),
            )
        }
        "text" | "message" | "assistant_message" | "assistant/message" => {
            if let Some(delta) = event["delta"].as_str() {
                turn.response.push_str(delta);
            } else if let Some(full) = payload(event) {
                turn.response = full.into();
            }
        }
        _ => {}
    }
}
