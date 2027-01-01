use super::{AskOutput, agy, claude, codex, dsh, grok};
use braid_core::events::{TimelineState, normalize_event};
use serde_json::Value;

pub(super) fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}

pub(super) fn first_text<'a>(values: &[&'a Value]) -> Option<&'a str> {
    values
        .iter()
        .filter_map(|v| v.as_str())
        .map(str::trim)
        .find(|s| !s.is_empty())
}

pub(super) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub(super) fn exit(code: Option<i32>) -> String {
    code.map_or_else(|| "null".to_owned(), |n| n.to_string())
}

fn json_payload(id: &str, stdout: &str) -> Option<Value> {
    let input = stdout.trim();
    let object = |v: &Value| v.is_object() || (id != "grok" && v.is_array());
    if let Ok(value) = serde_json::from_str::<Value>(input) {
        if id == "claude"
            && let Value::Array(mut entries) = value
        {
            let index = entries.iter().rposition(|v| v["type"] == "result");
            return match index {
                Some(i) => Some(entries.swap_remove(i)),
                None => entries.pop().filter(object),
            };
        }
        if object(&value) {
            return Some(value);
        }
    }
    let mut last = input
        .lines()
        .rev()
        .filter_map(|s| serde_json::from_str::<Value>(s).ok())
        .find(object)?;
    if id == "agy" && truthy(&last["result"]) {
        return Some(last["result"].take()).filter(object);
    }
    Some(last)
}

pub(super) type Reply<'a> = Result<(&'a str, Option<&'a str>), String>;

pub(super) fn json(id: &str, stdout: &str, stderr: &str, code: Option<i32>) -> AskOutput {
    let stderr_cleaned = if id == "agy" {
        agy::diagnostics(stderr)
    } else {
        stderr.to_owned()
    };
    let payload = json_payload(id, stdout);
    let reply = match &payload {
        Some(value) => match id {
            "agy" => agy::reply(value),
            "claude" => claude::reply(value),
            _ => grok::reply(value, stderr, code),
        },
        None => {
            let detail = if stderr_cleaned.is_empty() {
                stdout
            } else {
                &stderr_cleaned
            };
            let detail = if id == "agy" { detail } else { detail.trim() };
            Err(format!(
                "{id} ask did not return parseable JSON (exit {}): {detail}",
                exit(code)
            ))
        }
    };
    match reply {
        Ok((response, session)) => AskOutput {
            response: response.into(),
            conversation_id: session.map(str::to_owned),
            error: None,
            stderr_cleaned,
        },
        Err(message) => AskOutput {
            response: String::new(),
            conversation_id: None,
            error: Some(message),
            stderr_cleaned,
        },
    }
}

// Codex and DSH use NDJSON even in foreground mode. The timeline is bounded, so
// retain the actual response separately from any preview in braid-core::events.
#[derive(Default)]
pub(super) struct Turn {
    pub response: String,
    pub final_response: Option<String>,
    pub completed: bool,
    pub error: Option<String>,
    pub retry: Option<String>,
    conversation: Option<String>,
}

impl Turn {
    pub fn capture(&mut self, id: Option<&str>) {
        if let Some(id) = id.filter(|id| !id.is_empty() && id.encode_utf16().count() <= 256) {
            self.conversation = Some(id.to_owned());
        }
    }
}

pub(super) fn retry(event: &Value) -> bool {
    if event["retryable"] == true {
        return true;
    }
    if !event["status"].is_string()
        && !matches!(
            event["type"]
                .as_str()
                .unwrap_or_default()
                .to_ascii_lowercase()
                .as_str(),
            "error" | "status" | "system" | "retry" | "retrying" | "reconnect" | "reconnecting"
        )
    {
        return false;
    }
    // An unrelated heartbeat may leave a persistent timeline reconnecting.
    let mut state = TimelineState::new(1);
    normalize_event(event, &mut state);
    state.snapshot().live_state == "reconnecting"
}

pub(super) fn stream(id: &str, stdout: &str, stderr: &str, code: Option<i32>) -> AskOutput {
    let omit = if id == "codex" {
        "WARNING: proceeding, even though we could not update PATH:"
    } else {
        "dsh: reasoning:"
    };
    let stderr_cleaned = stderr
        .lines()
        .map(str::trim_end)
        .filter(|s| !s.is_empty() && !s.starts_with(omit))
        .collect::<Vec<_>>()
        .join("\n");
    let mut turn = Turn::default();
    for line in stdout
        .split_terminator('\n')
        .filter(|s| s.len() < 8 * 1024 * 1024)
    {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if id == "codex" {
            codex::accept(&event, &mut turn);
        } else {
            dsh::accept(&event, &mut turn);
        }
    }
    if !turn.completed || code != Some(0) {
        turn.error = turn.error.or(turn.retry);
    }
    let mut response = turn.final_response.unwrap_or(turn.response);
    if !turn.completed && (code != Some(0) || response.is_empty()) {
        turn.error.get_or_insert_with(|| {
            let detail = if stderr_cleaned.is_empty() {
                stdout
            } else {
                &stderr_cleaned
            };
            format!(
                "{id} ask did not return a completed turn (exit {}): {detail}",
                exit(code)
            )
        });
    }
    if turn.error.is_some() {
        response.clear();
    }
    AskOutput {
        response,
        conversation_id: turn.conversation,
        error: turn.error,
        stderr_cleaned,
    }
}
