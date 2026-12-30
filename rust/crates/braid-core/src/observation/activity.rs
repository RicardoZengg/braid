//! Fold a finite driver trace into a progress snapshot. Raw comparison data stays local.
use super::{
    bound::excerpt, context::normalize_usage, parse_decision_block, redaction::redact, text,
    truthy, utf16_prefix,
};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};

fn render(v: &Value) -> String {
    v.as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v.to_string())
}

fn canonical(v: &Value) -> String {
    if v.is_null() {
        return String::new();
    }
    render(v)
        .replace('\\', "/")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(PartialEq)]
struct Call {
    name: String,
    failed: bool,
    input: String,
    output: String,
}

impl Call {
    fn comparable(&self) -> bool {
        self.failed || (!self.input.is_empty() && !self.output.is_empty())
    }
}

#[derive(Default)]
struct Detector<'a> {
    inputs: VecDeque<(Option<&'a Value>, &'a Value)>,
    keys: VecDeque<String>,
    calls: VecDeque<Call>,
}

impl<'a> Detector<'a> {
    fn pattern(&self) -> Option<(&'static str, usize)> {
        let calls = &self.calls;
        let last = calls.back()?;
        if !last.comparable() {
            return None;
        }
        let n = calls.iter().rev().take_while(|v| *v == last).count();
        if last.failed && n >= 3 {
            return Some(("repeated_error", n));
        }
        if n >= 4 {
            return Some(("repeated_result", n));
        }
        let len = calls.len();
        if len >= 6
            && n == 1
            && calls.iter().rev().take(6).all(Call::comparable)
            && (len - 4..len).all(|i| calls[i] == calls[i - 2])
        {
            return Some(("ping_pong", 6));
        }
        None
    }

    fn record(&mut self, s: &mut Value, e: &'a Value) {
        let key = e.get("key");
        let mut input = e.get("input");
        let i = self.inputs.iter().position(|(k, _)| *k == key);
        if !matches!(text(&e["status"]), "done" | "error") {
            if key.is_some()
                && let Some(v) = input
            {
                if let Some(i) = i {
                    self.inputs[i].1 = v;
                } else {
                    self.inputs.push_back((key, v));
                }
                if self.inputs.len() > 512 {
                    self.inputs.pop_front();
                }
            }
            return;
        }
        if let Some(i) = i {
            input = input.or(self.inputs.remove(i).map(|(_, v)| v));
        }
        if let Some(k) = key.filter(|v| !v.is_null() && *v != "") {
            let id = render(k);
            if self.keys.contains(&id) {
                return;
            }
            self.keys.push_back(id);
            if self.keys.len() > 512 {
                self.keys.pop_front();
            }
        }
        // Compare the full canonical data in the 12-call window, not the clipped previews.
        self.calls.push_back(Call {
            name: utf16_prefix(&canonical(&e["tool"]), 160).into(),
            failed: e["status"] == "error",
            input: input.map(canonical).unwrap_or_default(),
            output: canonical(&e["output"]),
        });
        if self.calls.len() > 12 {
            self.calls.pop_front();
        }
        let Some((pattern, count)) = self.pattern() else {
            s["stuck_notice"] = Value::Null;
            return;
        };
        if s["stuck_notice"]["pattern"] == pattern {
            s["stuck_notice"]["count"] = json!(count);
            return;
        }
        let tool = utf16_prefix(&self.calls.back().unwrap().name, 60);
        s["stuck_notice"] =
            json!({"pattern":pattern,"count":count,"tool":tool,"detected_at":e["at"]});
        warn(
            s,
            &format!(
                "Possible loop detected ({pattern}, {count}x on {tool}); \
            inspect timeline or cancel if stuck."
            ),
        );
    }
}

fn warn(s: &mut Value, msg: &str) {
    let list = s["warnings"].as_array_mut().unwrap();
    if !msg.is_empty() && list.len() < 5 && !list.iter().any(|v| v == msg) {
        list.push(json!(msg));
    }
}

fn touch_file(s: &mut Value, file: &Value) {
    let path = excerpt(text(file), 200, false);
    let files = s["touched_files"].as_array_mut().unwrap();
    if !path.is_empty() && files.len() < 25 && !files.iter().any(|v| v == path) {
        files.push(json!(path));
    }
}

fn phase(tool: &str, input: &str) -> &'static str {
    let t = tool.to_lowercase();
    if matches!(t.as_str(), "write" | "edit" | "delete")
        || [
            "file_change",
            "write_file",
            "edit_file",
            "patch",
            "multiedit",
            "notebookedit",
            "editnotebook",
            "search_replace",
            "hashline_edit",
            "strreplace",
        ]
        .iter()
        .any(|k| t.contains(k))
    {
        return "editing";
    }
    if ["command", "run_terminal_cmd", "bash", "shell"]
        .iter()
        .any(|k| t.contains(k))
        && input
            .to_ascii_lowercase()
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .any(|word| {
                matches!(
                    word,
                    "test"
                        | "tests"
                        | "lint"
                        | "build"
                        | "typecheck"
                        | "check"
                        | "verify"
                        | "validate"
                        | "pytest"
                        | "jest"
                        | "vitest"
                        | "tsc"
                        | "eslint"
                        | "ruff"
                )
            })
    {
        return "verifying";
    }
    "investigating"
}

fn resume(s: &mut Value, state: &str) {
    s["live_state"] = json!(state);
    if matches!(state, "thinking" | "tool_running" | "responding" | "done") {
        s["reconnect_attempt"] = json!(0);
    }
}

fn update_item(item: &mut Value, e: &Value) {
    let tool = if truthy(&e["tool"]) {
        text(&e["tool"])
    } else {
        item["tool"].as_str().unwrap_or("unknown")
    };
    let name = excerpt(tool, 100, false);
    let clipped = name != tool || item["tool_truncated"] == true;
    item["tool"] = json!(name);
    item["tool_truncated"] = json!(clipped);
    item["updated_at"] = e["at"].clone();
    if truthy(&e["status"]) {
        item["status"] = e["status"].clone();
    }
    if !truthy(&item["status"]) {
        item["status"] = json!("running");
    }
    for k in ["input", "output"] {
        if let Some(v) = e.get(k) {
            let raw = redact(&render(v), true);
            let short = excerpt(&raw, 240, false);
            item[format!("{k}_preview")] = json!(short);
            item[format!("{k}_truncated")] = json!(raw != short);
        }
    }
    item["truncated"] = json!(
        ["tool_truncated", "input_truncated", "output_truncated"]
            .iter()
            .any(|&k| item[k] == true)
    );
    if item.to_string().len() > 1024 {
        item["input_preview"] = json!("");
        item["output_preview"] = json!("");
        item["truncated"] = json!(true);
    }
}

fn stale(e: &Value, item: &Value) -> bool {
    e["stepIndex"]
        .as_i64()
        .zip(item["step_index"].as_i64())
        .is_some_and(|(n, prev)| n < prev)
}

#[derive(Default)]
struct Tracker<'a> {
    items: VecDeque<(Option<&'a Value>, Value)>,
    seen: HashSet<Option<&'a Value>>,
    active: Option<Option<&'a Value>>,
    latest: Option<Option<&'a Value>>,
    probe: String,
}

impl<'a> Tracker<'a> {
    fn tool(&mut self, s: &mut Value, e: &'a Value) -> bool {
        for file in super::array(&e["touchedFiles"]) {
            touch_file(s, file);
        }
        let key = e.get("key");
        self.seen.insert(key);
        let item = if let Some(i) = self.items.iter().position(|(k, _)| *k == key) {
            &mut self.items[i].1
        } else {
            if self.items.len() == 5 {
                if stale(e, &self.items[0].1) {
                    return false;
                }
                self.items.pop_front();
            }
            let mut v = json!({"started_at":e["at"]});
            if !e["stepIndex"].is_null() {
                v["step_index"] = e["stepIndex"].clone();
            }
            self.items.push_back((key, v));
            &mut self.items.back_mut().unwrap().1
        };
        update_item(item, e);
        let name = text(&item["tool"]);
        let input = text(&item["input_preview"]);
        s["phase"] = json!(phase(name, input));
        if item["status"] == "running" {
            self.active = Some(key);
            s["active_tool"] =
                json!({"name":excerpt(name,80,false),"summary":excerpt(input,120,false)});
            resume(s, "tool_running");
        } else if self.active == Some(key) && key.is_none_or(|k| !k.is_null()) {
            self.active = None;
            s["active_tool"] = Value::Null;
            resume(s, "thinking");
        } else if s["live_state"] == "reconnecting" {
            resume(s, "thinking");
        }
        if item["status"] == "error" {
            warn(s, "Tool reported an explicit error; see raw output.");
        }
        true
    }

    fn message(&mut self, s: &mut Value, e: &'a Value) -> bool {
        s["phase"] = json!("responding");
        s["stuck_notice"] = Value::Null;
        let delta = e["delta"] == true;
        let msg = text(&e["text"]);
        if s["pending_decision"].is_null() && e["text"].is_string() {
            if !delta {
                self.probe.clear();
            }
            self.probe.push_str(msg);
            let mut remaining = 12000;
            for (i, c) in self.probe.char_indices().rev() {
                if remaining < c.len_utf16() {
                    self.probe.drain(..i + c.len_utf8());
                    break;
                }
                remaining -= c.len_utf16();
            }
            s["pending_decision"] = parse_decision_block(&self.probe, false);
        }
        let latest = &mut s["latest_text"];
        if stale(e, latest) {
            return false;
        }
        let key = e.get("key");
        let same = self.latest == Some(key);
        let status = e["status"].as_str().unwrap_or("running");
        if !msg.is_empty() {
            let mut raw = if delta && same {
                text(&latest["text"]).to_owned()
            } else {
                String::new()
            };
            raw += msg;
            let short = excerpt(&raw, 1700, true);
            let clipped = (same && latest["truncated"] == true) || raw != short;
            *latest = json!({"text":short,"truncated":clipped});
            if !e["stepIndex"].is_null() {
                latest["step_index"] = e["stepIndex"].clone();
            }
            self.latest = Some(key);
        }
        if !msg.is_empty() || same {
            latest["incomplete"] = json!(status != "done");
            latest["status"] = json!(status);
            latest["updated_at"] = e["at"].clone();
        }
        self.active = None;
        s["active_tool"] = Value::Null;
        resume(
            s,
            if status == "done" {
                "done"
            } else {
                "responding"
            },
        );
        true
    }
}

/// `at` is supplied by the trace. A reconnect touches only transport, never progress.
pub fn replay_activity(events: &[Value]) -> Value {
    let mut s = json!({"phase":"starting","live_state":"initializing","turn_seq":0,
        "active_tool":null,"reconnect_attempt":0,"total_tool_calls":0,"usage":null,
        "last_event_at":null,"last_progress_at":null,"stuck_notice":null,"pending_decision":null,
        "recent_activities":[],"touched_files":[],"latest_text":null,"warnings":[]});
    let mut tracker = Tracker::default();
    let mut detector = Detector::default();
    for e in events {
        let op = text(&e["op"]);
        let mut touch = true;
        let bump = match op {
            "tool" => {
                let accepted = tracker.tool(&mut s, e);
                detector.record(&mut s, e);
                accepted
            }
            "text" => tracker.message(&mut s, e),
            "file" => {
                touch_file(&mut s, &e["path"]);
                s["stuck_notice"] = Value::Null;
                false
            }
            "touch" => false,
            "warn" => {
                warn(&mut s, text(&e["message"]));
                continue;
            }
            "usage" => {
                let usage = normalize_usage(&e["usage"]);
                if !usage.is_null() {
                    s["usage"] = usage;
                }
                continue;
            }
            "phase" => {
                let phase = text(&e["phase"]);
                if phase.is_empty() {
                    continue;
                }
                let changed = s["phase"] != phase;
                s["phase"] = json!(phase);
                if phase == "thinking" {
                    s["active_tool"] = Value::Null;
                    tracker.active = None;
                    resume(&mut s, phase);
                }
                changed || phase == "thinking"
            }
            "reconnect" => {
                let n = e["attempt"]
                    .as_f64()
                    .filter(|n| *n > 0.)
                    .map(|n| n as u64)
                    .unwrap_or_else(|| {
                        s["reconnect_attempt"]
                            .as_u64()
                            .unwrap_or(0)
                            .saturating_add(1)
                    });
                s["live_state"] = json!("reconnecting");
                s["reconnect_attempt"] = json!(n);
                warn(&mut s, excerpt(text(&e["detail"]), 200, false));
                true
            }
            "clearStalled" if s["live_state"] == "stalled" => {
                let state = if truthy(&s["active_tool"]) {
                    "tool_running"
                } else {
                    "thinking"
                };
                resume(&mut s, state);
                true
            }
            "state" => {
                let state = text(&e["state"]);
                if !matches!(
                    state,
                    "initializing"
                        | "thinking"
                        | "tool_running"
                        | "reconnecting"
                        | "stalled"
                        | "waiting_approval"
                        | "responding"
                        | "done"
                        | "error"
                ) {
                    continue;
                }
                resume(&mut s, state);
                touch = state != "stalled";
                super::copy_fields(&mut s, e, &["active_tool"]);
                warn(&mut s, text(&e["warning"]));
                true
            }
            _ => continue,
        };
        if bump {
            s["turn_seq"] = json!(s["turn_seq"].as_u64().unwrap() + 1);
        }
        if touch {
            s["last_event_at"] = e["at"].clone();
        }
        if matches!(op, "text" | "tool" | "file") {
            s["last_progress_at"] = e["at"].clone();
        }
    }
    s["recent_activities"] = Value::Array(tracker.items.into_iter().map(|(_, v)| v).collect());
    s["total_tool_calls"] = json!(tracker.seen.len());
    s
}
