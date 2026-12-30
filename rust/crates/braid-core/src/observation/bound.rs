use super::{decision, text, truthy};
use serde_json::{Value, json};

// `excerpt` budgets the JSON string, including quotes, escapes and multi-byte scalars.
pub(super) fn excerpt(s: &str, limit: usize, tail: bool) -> &str {
    let mut remaining = limit.saturating_sub(2);
    let mut take = |c: char| {
        let size = match c {
            '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
            '\0'..='\u{1f}' => 6,
            _ => c.len_utf8(),
        };
        if size > remaining {
            return false;
        }
        remaining -= size;
        true
    };
    if tail {
        for (i, c) in s.char_indices().rev() {
            if !take(c) {
                return &s[i + c.len_utf8()..];
            }
        }
    } else {
        for (i, c) in s.char_indices() {
            if !take(c) {
                return &s[..i];
            }
        }
    }
    s
}

fn trim(v: &mut Value, limit: usize, deep: bool) {
    match v {
        Value::String(s) => s.truncate(excerpt(s, limit, false).len()),
        Value::Array(items) if deep => items.iter_mut().for_each(|v| trim(v, limit, true)),
        Value::Object(items) if deep => items.values_mut().for_each(|v| trim(v, limit, true)),
        _ => (),
    }
}

fn fits(out: &Value) -> bool {
    // Stop as soon as the wire buffer fills; leave one byte for the public LF.
    serde_json::to_writer(&mut [0_u8; 8191][..], out).is_ok()
}

/// The observe ladder is applied to the whole envelope, not just its progress fragment.
pub fn bound_snapshot(mut out: Value) -> Value {
    if fits(&out) {
        return out;
    }
    if !out.is_object() {
        return json!({"truncated":true});
    }
    out["truncated"] = json!(true);
    if let Some(Value::Array(mut items)) = out.get_mut("recent_activities").map(Value::take) {
        // Keep the largest suffix that fits, equivalent to shifting the oldest activity.
        out["recent_activities"] = json!([]);
        if fits(&out) {
            let mut remaining = 8191 - out.to_string().len();
            let mut start = items.len();
            for item in items.iter().rev() {
                let n = item.to_string().len() + usize::from(start < items.len());
                if n > remaining {
                    break;
                }
                remaining -= n;
                start -= 1;
            }
            out["recent_activities"] = Value::Array(items.split_off(start));
            return out;
        }
    }
    out["latest_text"] = Value::Null;
    if fits(&out) {
        return out;
    }
    if truthy(&out["active_tool"]) {
        let tool = &out["active_tool"];
        out["active_tool"] = json!({"name":excerpt(text(&tool["name"]),80,false),
            "summary":excerpt(text(&tool["summary"]),64,false)});
        if fits(&out) {
            return out;
        }
    }
    out["active_tool"] = Value::Null;
    if fits(&out) {
        return out;
    }
    if truthy(&out["pending_decision"]) {
        out["pending_decision"] = decision::bound(&out["pending_decision"], "", true);
        if fits(&out) {
            return out;
        }
        if truthy(&out["pending_decision"]) {
            out.as_object_mut().unwrap().remove("pending_decision");
            out["decision_truncated"] = json!(true);
            if fits(&out) {
                return out;
            }
        }
    }
    if truthy(&out["stall_signal"]["evidence"]) {
        out["stall_signal"]
            .as_object_mut()
            .unwrap()
            .remove("evidence");
        if fits(&out) {
            return out;
        }
    }
    for v in out.as_object_mut().unwrap().values_mut() {
        trim(v, 256, false);
    }
    if let Some(Value::Object(details)) = out.get_mut("details") {
        for v in details.values_mut() {
            trim(v, 512, false);
        }
    }
    out["details_truncated"] = json!(true);
    if fits(&out) {
        return out;
    }
    let result = if truthy(&out["result_file"]) {
        &out["result_file"]
    } else {
        &out["details"]["result"]
    };
    let minimal = json!({"job_id":excerpt(text(&out["job_id"]),256,false),
        "target":excerpt(text(&out["target"]),64,false),"status":text(&out["status"]),
        "result_file":excerpt(text(result),512,false),"truncated":true,"details_truncated":true});
    for limit in [256, 128, 64] {
        trim(&mut out, limit, true);
        if fits(&out) {
            return out;
        }
    }
    minimal
}
