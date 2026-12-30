use super::{array, nonempty, text, truthy};
use serde_json::{Value, json};

pub(super) fn bound(v: &Value, resume: &str, byte_limit: bool) -> Value {
    if !v.is_object() {
        return Value::Null;
    }
    let options = array(&v["options"]);
    let mut clipped = options.len() > 6;
    let mut clip = |s: &str, n: usize| {
        let mut out: String = s.chars().take(n).collect();
        if byte_limit && n != 24 {
            out.truncate(out.floor_char_boundary(n));
        }
        clipped |= out != s;
        out
    };
    let summary = clip(text(&v["summary"]), 300);
    let summary = summary.trim();
    if summary.is_empty() {
        return Value::Null;
    }
    let kind = clip(text(&v["kind"]), 24);
    let kind = if kind.trim().is_empty() {
        "option"
    } else {
        kind.trim()
    };
    let opts: Vec<_> = options
        .iter()
        .take(6)
        .map(|o| {
            let s = o
                .as_str()
                .or_else(|| o["text"].as_str())
                .unwrap_or(text(&o["label"]));
            clip(s.trim(), 160)
        })
        .filter(|s| !s.is_empty())
        .collect();
    let mut out = json!({"kind":kind,"summary":summary,"options":opts});
    let resume = v["resume"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(resume);
    if !resume.is_empty() {
        out["resume"] = json!(resume.chars().take(160).collect::<String>());
    }
    if clipped {
        out["truncated"] = json!(true);
    }
    out
}

pub fn parse_decision_block(s: &str, strict: bool) -> Value {
    let Some((inner, _)) = s
        .split_once("<braid-decision>")
        .and_then(|(_, tail)| tail.split_once("</braid-decision>"))
    else {
        return Value::Null;
    };
    let raw = inner.trim();
    match serde_json::from_str::<Value>(raw) {
        Ok(v) if v.is_object() => {
            if !v["kind"].is_null() && !matches!(text(&v["kind"]), "option" | "plan") {
                return Value::Null;
            }
            bound(&v, "", false)
        }
        _ if strict => Value::Null,
        _ => bound(&json!({"summary":raw}), "", false),
    }
}

pub fn pending_decision(job: &Value, snapshot: &Value) -> Value {
    if job.is_null() {
        return Value::Null;
    }
    let id = text(&job["id"]);
    let wf = &job["workflow"];
    if wf["phase"] == "waiting_approval" {
        let stage = nonempty(&wf["waiting_stage"]);
        let name = stage.unwrap_or("unknown");
        let mut summary =
            format!("Workflow paused before stage \"{name}\" and awaits an approval decision.");
        if truthy(&wf["error"]) {
            summary += &format!(" {}", text(&wf["error"]));
        }
        let mut options = vec![];
        let mut cmd = format!("braid flow approve {id}");
        if let Some(stage) = stage {
            options.push(format!("approve: resume at \"{stage}\""));
            options.push("reject: stop this flow".into());
            cmd += &format!(" {stage}");
        }
        return bound(
            &json!({"kind":"approval","summary":summary,"options":options}),
            if id.is_empty() { "" } else { &cmd },
            false,
        );
    }
    let cmd = if id.is_empty() {
        String::new()
    } else {
        format!("braid continue --id {id}")
    };
    let stored = bound(&snapshot["pending_decision"], &cmd, false);
    if !stored.is_null() {
        return stored;
    }
    let latest = text(&snapshot["latest_text"]["text"]);
    if snapshot["live_state"] == "waiting_approval" {
        let summary = if latest.is_empty() {
            "The delegated agent is waiting for a confirmation."
        } else {
            latest
        };
        return bound(&json!({"kind":"confirm","summary":summary}), &cmd, false);
    }
    bound(&parse_decision_block(latest, false), &cmd, false)
}
