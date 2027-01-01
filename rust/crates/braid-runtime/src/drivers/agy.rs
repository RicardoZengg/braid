use super::{
    Invocation, InvocationRequest,
    output::{Reply, text, truthy},
};
use braid_core::lifecycle::is_unlimited_timeout;
use serde_json::{Value, json};

pub(super) fn build(req: &InvocationRequest) -> Invocation {
    let mut args = vec![];
    if let Some(model) = req.model() {
        args.extend(["--model", model]);
    }
    args.extend([
        "--output-format",
        if req.ask() { "json" } else { "stream-json" },
    ]);
    if let Some(timeout) = req.timeout.as_deref().filter(|s| !s.is_empty())
        && !is_unlimited_timeout(&timeout.into())
    {
        args.extend(["--print-timeout", timeout]);
    }
    let workspace = req.workspace.to_string_lossy();
    args.extend(["--add-dir", &workspace]);
    if let Some(id) = req.conversation_id.as_deref().filter(|s| !s.is_empty()) {
        args.extend(["--conversation", id]);
    }
    if req.read_only() {
        args.extend(["--mode", "plan"]);
    }
    args.push(if req.restricted() {
        "--sandbox"
    } else {
        "--dangerously-skip-permissions"
    });
    req.invocation(args)
}

pub(super) fn reply(value: &Value) -> Reply<'_> {
    if truthy(&value["error"]) {
        return Err(text(&value["error"])
            .or_else(|| text(&value["error"]["message"]))
            .map_or_else(|| value["error"].to_string(), str::to_owned));
    }
    if value["status"] == "ERROR" {
        return Err("agy returned status ERROR".into());
    }
    Ok((
        value["response"].as_str().unwrap_or_default(),
        text(&value["conversation_id"]),
    ))
}

// AskOutput has no native metadata slot. Keep bounded diagnostics in stderr_cleaned,
// separate from terminal status: an AGY_ERROR may precede a successful retry.
pub(super) fn diagnostics(stderr: &str) -> String {
    let mut lines = Vec::new();
    let mut records = Vec::new();
    let mut warnings = vec![];
    let mut warn = |message| {
        if !warnings.contains(&message) {
            warnings.push(message);
        }
    };
    for line in stderr.split_inclusive('\n') {
        let Some(raw) = line.trim().strip_prefix("AGY_ERROR:") else {
            lines.push(line.trim_end_matches(['\r', '\n']).to_owned());
            continue;
        };
        if line.len() > 64 * 1024 {
            continue;
        }
        let Ok(Value::Object(obj)) = serde_json::from_str(raw) else {
            warn("Malformed AGY_ERROR record; see original stderr.");
            continue;
        };
        let mut record = json!({});
        for key in ["status", "code_kind", "error_id"] {
            if let Some(field) = obj.get(key).and_then(text) {
                if field.len() > 256 {
                    warn("AGY_ERROR fields truncated; see original stderr.");
                }
                record[key] = field[..field.floor_char_boundary(256)].into();
            }
        }
        if let Some(n) = obj.get("error_code").and_then(Value::as_f64)
            && n.fract() == 0.0
            && n.abs() <= braid_core::MAX_JS_SAFE_INTEGER as f64
        {
            record["error_code"] = (n as i64).into();
        }
        if let Some(flag) = obj.get("retryable").and_then(Value::as_bool) {
            record["retryable"] = flag.into();
        }
        if record == json!({}) {
            continue;
        }
        records.push(format!("AGY_ERROR: {record}"));
        if records.len() > 3 {
            records.remove(0);
            warn("Older AGY_ERROR records omitted; see original stderr.");
        }
    }
    lines.extend(records);
    lines.extend(warnings.into_iter().map(str::to_owned));
    lines.join("\n")
}
