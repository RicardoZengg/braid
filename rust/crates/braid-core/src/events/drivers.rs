use super::{
    TEXT_CAP, TimelineState, Update, cap,
    json::Json,
    preview::{preview, preview_text},
};
use serde_json::Value;

fn id(e: &Json<'_>, keys: &[&str], default: &str) -> Value {
    let id = e.or(keys);
    if id.null() {
        Value::from(default)
    } else {
        id.value()
    }
}

fn label(e: &Json<'_>, keys: &[&str]) -> String {
    let name = e.or(keys);
    if name.null() {
        "tool".into()
    } else {
        name.js().into_owned()
    }
}

fn dsh_text<'a>(e: &'a Json<'_>) -> &'a str {
    e.string(&[
        "text",
        "result",
        "response",
        "answer",
        "output",
        "content",
        "data",
        "text_delta",
    ])
}

fn dsh_tool(e: &Json<'_>, state: &mut TimelineState, ts: &Value, call: bool) {
    let key = id(e, &["callId", "id", "toolCallId"], "dsh_tool");
    let update = if call {
        Update {
            label: label(e, &["name", "tool", "toolName"]),
            status: "running",
            input: preview(e.first(&["input", "rawInput", "args", "arguments", "parameters"])),
            ..Update::default()
        }
    } else {
        let error = e.or(&["isError", "is_error", "error"]).truthy();
        Update {
            status: if error { "error" } else { "done" },
            output: preview(e.first(&["error", "output", "rawOutput", "result", "content"])),
            result_only: true,
            ..Update::default()
        }
    };
    state.upsert(key, update, ts);
}

fn codex_input(item: &Json<'_>) -> String {
    let changes = item.get("changes").array();
    if changes.is_empty() {
        return preview(item.first(&["command", "arguments", "prompt", "query"]));
    }
    let list = changes
        .iter()
        .map(|change| {
            let kind = change.get("kind");
            let kind = if kind.truthy() {
                kind.js()
            } else {
                "edit".into()
            };
            let path = change.get("path");
            let path = if path.null() && !change.has("path") {
                "undefined".into()
            } else {
                path.js()
            };
            format!("{kind} {path}")
        })
        .collect::<Vec<_>>();
    preview_text(&list.join(", "))
}

fn codex_output(item: &Json<'_>) -> String {
    let out = item.first(&["aggregated_output", "error", "result"]);
    let exit = item.get("exit_code");
    let has = !out.null() && out.as_str() != Some("");
    if !exit.null() && (!has || exit.num() != Some(0.)) {
        let code = exit.js();
        return if has {
            preview_text(&format!("{}\n[exit {code}]", out.js()))
        } else {
            preview_text(&format!("exit {code}"))
        };
    }
    preview(out)
}

fn codex(e: &Json<'_>, state: &mut TimelineState, ts: &Value, completed: bool) {
    let item = e.get("item");
    let key = id(item, &["id"], "item");
    let inner = item.timestamp();
    let ts = if inner.null() { ts } else { &inner.value() };
    let kind = item.get("type").text();
    let label = match kind {
        "reasoning" => {
            if state.thinking_ids.insert(key) {
                state.thinking(item.string(&["text", "summary", "content"]), ts);
            }
            return;
        }
        "agent_message" => {
            state.text(item.string(&["text", "message"]), ts, false);
            return;
        }
        "mcp_tool_call" if item.get("server").truthy() && item.get("tool").truthy() => {
            format!("mcp:{}/{}", item.get("server").js(), item.get("tool").js())
        }
        "collab_tool_call" => {
            let tool = item.get("tool");
            let name = if tool.truthy() {
                tool.js()
            } else {
                "call".into()
            };
            format!("collab:{name}")
        }
        "mcp_tool_call" | "command_execution" | "file_change" | "web_search" => kind.to_owned(),
        _ => return,
    };
    let raw = item.get("status").text();
    let status = if matches!(raw, "failed" | "declined" | "errored") {
        "error"
    } else if !completed && raw != "completed" {
        "running"
    } else if item.get("exit_code").num().is_some_and(|n| n != 0.) {
        "error"
    } else {
        "done"
    };
    state.upsert(
        key,
        Update {
            label,
            status,
            input: codex_input(item),
            output: codex_output(item),
            result_only: false,
        },
        ts,
    );
}

fn claude(e: &Json<'_>, state: &mut TimelineState, ts: &Value, assistant: bool) {
    for block in e.get("message").get("content").array() {
        match (assistant, block.get("type").text()) {
            (true, "thinking") => state.thinking(block.string(&["thinking", "text"]), ts),
            (true, "text") => state.text(block.get("text").text(), ts, false),
            (true, "tool_use") => state.upsert(
                id(block, &["id"], "tool"),
                Update {
                    label: label(block, &["name"]),
                    status: "running",
                    input: preview(block.get("input")),
                    ..Update::default()
                },
                ts,
            ),
            (false, "tool_result") => state.upsert(
                id(block, &["tool_use_id"], "tool_result"),
                Update {
                    status: if block.get("is_error").truthy() {
                        "error"
                    } else {
                        "done"
                    },
                    output: preview(block.get("content")),
                    result_only: true,
                    ..Update::default()
                },
                ts,
            ),
            _ => {}
        }
    }
}

fn generic(e: &Json<'_>, state: &mut TimelineState, ts: &Value) {
    let kind = e.or(&["type", "event"]).text();
    let step = e.get("step_type").text();
    if matches!(kind, "thinking" | "reasoning") || step == "thinking" {
        state.thinking(e.string(&["text", "thinking", "content"]), ts);
    } else if kind == "error" {
        state.error(e, ts, false);
    } else if matches!(kind, "text" | "assistant" | "delta" | "agent_response")
        || step == "agent_response"
    {
        let delta = kind == "delta" || e.or(&["delta", "text_delta"]).truthy();
        state.text(
            e.string(&["delta", "text_delta", "text", "data"]),
            ts,
            delta,
        );
    } else if matches!(kind, "tool_call" | "tool_call_update" | "tool_result") || step == "tool" {
        let key = id(e, &["toolCallId", "id", "tool_call_id"], "tool");
        let update = if kind == "tool_call" || step == "tool" {
            Update {
                label: label(e, &["toolName", "name", "tool", "tool_name"]),
                status: "running",
                input: preview(e.first(&["rawInput", "input", "arguments", "args", "parameters"])),
                ..Update::default()
            }
        } else {
            let raw = e.get("status").text().to_ascii_lowercase();
            let status = if matches!(raw.as_str(), "failed" | "error" | "cancelled" | "canceled")
                || e.or(&["is_error", "isError", "error"]).truthy()
            {
                "error"
            } else if matches!(raw.as_str(), "completed" | "done") {
                "done"
            } else {
                "running"
            };
            Update {
                status,
                output: preview(e.first(&["rawOutput", "error", "output", "content"])),
                result_only: true,
                ..Update::default()
            }
        };
        state.upsert(key, update, ts);
    }
}

fn agy(su: &Json<'_>, state: &mut TimelineState, ts: &Value) {
    let inner = su.timestamp();
    let ts = if inner.null() { ts } else { &inner.value() };
    let step = su.get("step_type").text();
    if step == "tool" {
        let index = su.first(&["step_index", "step_name"]);
        let index = if index.null() {
            "step".into()
        } else {
            index.js()
        };
        let info = su.get("tool_info");
        let err = info.get("error");
        let err = if err.null() { su.get("error") } else { err };
        let raw = su.get("state").text();
        let upper = raw.to_ascii_uppercase();
        let failed = err.truthy() || upper.contains("ERROR") || upper.contains("FAIL");
        let name = su.get("tool_name");
        let label = if name.truthy() {
            name.js().into_owned()
        } else {
            info.get("name").text().to_owned()
        };
        state.upsert(
            Value::String(format!("agy:{index}")),
            Update {
                label,
                status: if failed {
                    "error"
                } else if raw == "DONE" {
                    "done"
                } else {
                    "running"
                },
                input: preview(info.get("parameters")),
                output: preview(if err.null() { info.get("output") } else { err }),
                result_only: false,
            },
            ts,
        );
    } else {
        let chunk = su.string(&["text_delta", "text", "content"]);
        if chunk.is_empty() {
            return;
        }
        if step == "thinking" {
            state.thinking(chunk, ts);
        } else {
            state.text(chunk, ts, true);
        }
    }
}

pub(super) fn dispatch(e: &Json<'_>, state: &mut TimelineState, ts: &Value) {
    let event = e.get("event").text();
    let kind = e.get("type").text();
    let done = if event == "result" {
        let result = e.get("result");
        matches!(result, Json::Array(_) | Json::Object(_))
            && result.get("status").text() != "ERROR"
            && !result.get("error").truthy()
    } else {
        kind == "turn.completed"
            || (kind == "result" && !e.or(&["error", "is_error"]).truthy())
            || (kind == "end"
                && e.get("stopReason").text() == "end_turn"
                && !e.get("error").truthy())
    };
    if done {
        state.leave("done");
    }
    if event == "step_update" {
        return agy(e.get("step_update"), state, ts);
    }
    match kind {
        "assistant" | "user" => claude(e, state, ts, kind == "assistant"),
        "item.started" | "item.updated" | "item.completed" => {
            codex(e, state, ts, kind == "item.completed")
        }
        "thinking" => state.thinking(dsh_text(e), ts),
        "text" | "message" | "assistant_message" | "assistant/message" => {
            let delta = e
                .get("delta")
                .as_str()
                .or_else(|| e.get("text_delta").as_str())
                .or_else(|| {
                    if kind == "text" {
                        e.get("data").as_str()
                    } else {
                        None
                    }
                });
            let text = delta.unwrap_or_else(|| dsh_text(e));
            if delta.is_some() || !text.is_empty() {
                state.text(text, ts, delta.is_some());
            }
        }
        "tool_call" | "tool/call" => dsh_tool(e, state, ts, true),
        "tool_result" | "tool/result" => dsh_tool(e, state, ts, false),
        "final" | "result" => {
            let text = dsh_text(e);
            if !text.is_empty() {
                state.streaming_text = cap(text, TEXT_CAP, true);
            }
            state.leave(if e.or(&["is_error", "error"]).truthy() {
                "error"
            } else {
                "done"
            });
        }
        "error" => state.error(e, ts, true),
        "session" | "status" => {}
        _ => generic(e, state, ts),
    }
}
