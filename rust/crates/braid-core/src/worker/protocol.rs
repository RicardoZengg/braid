//! Driver conclusions are separate from P2's bounded timeline: a preview is never a reply.
use super::{Stop, redaction::redact};
use crate::events::{self, TimelineState};
use serde_json::{Value, json};

fn text<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| v[k].as_str())
}

fn message(e: &Value) -> String {
    let candidates = [
        &e["reason"]["error"],
        &e["reason"]["error"]["message"],
        &e["reason"]["message"],
        &e["error"],
        &e["error"]["message"],
        &e["error"]["detail"],
        &e["message"],
        &e["data"],
        &e["text"],
    ];
    candidates
        .iter()
        .filter_map(|v| v.as_str())
        .map(str::trim)
        .find(|s| !s.is_empty())
        .unwrap_or("Target stream error.")
        .to_owned()
}

fn claude_error(e: &Value) -> String {
    if let Some(s) = e["result"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return s.into();
    }
    if let Some(list) = e["errors"].as_array().filter(|a| !a.is_empty()) {
        return list
            .iter()
            .map(|v| {
                v.as_str()
                    .or_else(|| v["message"].as_str())
                    .map_or_else(|| v.to_string(), str::to_owned)
            })
            .collect::<Vec<_>>()
            .join("; ");
    }
    message(e)
}

fn explicit_error(e: &Value) -> bool {
    e["is_error"] == true
        || e["isError"] == true
        || match &e["error"] {
            Value::Null | Value::Bool(false) => false,
            Value::String(s) => !s.trim().is_empty(),
            _ => true,
        }
}

fn retry(e: &Value, kind: &str) -> bool {
    if !matches!(
        kind,
        "error" | "status" | "system" | "retry" | "retrying" | "reconnect" | "reconnecting"
    ) && e["retryable"] != true
        && !e["status"].is_string()
    {
        return false;
    }
    // Isolate this event: an unrelated heartbeat can leave the main timeline reconnecting.
    let mut one = TimelineState::new(1);
    events::normalize_event(e, &mut one);
    one.snapshot().live_state == "reconnecting"
}

const DSH_TEXT: &[&str] = &["text", "result", "response", "answer", "output", "content"];

pub(super) struct Session<'a> {
    pub driver: &'a str,
    pub conversation: Option<String>,
    pub response: String,
    pub usage: Value,
    pub native: Value,
    pub warnings: Vec<String>,
    pub completed: bool,
    failure: Option<String>,
    transient: Option<String>,
    context: Value,
    errors: Vec<Value>,
    pub agy_attempt: u64,
}

impl<'a> Session<'a> {
    pub fn new(driver: &'a str) -> Self {
        Self {
            driver,
            conversation: None,
            response: String::new(),
            usage: Value::Null,
            native: json!({"target":driver}),
            warnings: vec![],
            completed: false,
            failure: None,
            transient: None,
            context: Value::Null,
            errors: vec![],
            agy_attempt: 0,
        }
    }
    pub fn warn(&mut self, s: &str) {
        let warning = redact(s, true).chars().take(256).collect::<String>();
        if !self.warnings.contains(&warning) {
            if self.warnings.len() == 8 {
                self.warnings.remove(0);
            }
            self.warnings.push(warning);
        }
    }
    pub fn terminal(&self) -> bool {
        self.completed || self.failure.is_some()
    }

    pub fn stderr(&mut self, line: &[u8]) {
        let Ok(s) = std::str::from_utf8(line) else {
            return;
        };
        let Some(s) = s.trim().strip_prefix("AGY_ERROR:") else {
            return;
        };
        let Ok(Value::Object(record)) = serde_json::from_str(s) else {
            self.warn("Malformed AGY_ERROR record.");
            return;
        };
        let mut err = json!({});
        for key in ["status", "code_kind", "error_id"] {
            if let Some(s) = record.get(key).and_then(Value::as_str) {
                err[key] = redact(s, true).chars().take(256).collect::<String>().into();
            }
        }
        if let Some(n) = record
            .get("error_code")
            .and_then(Value::as_i64)
            .filter(|n| n.unsigned_abs() <= crate::MAX_JS_SAFE_INTEGER)
        {
            err["error_code"] = n.into();
        }
        if let Some(flag) = record.get("retryable").and_then(Value::as_bool) {
            err["retryable"] = flag.into();
            if flag {
                self.note_retry(format!(
                    "agy reported a retryable {} error",
                    err["status"].as_str().unwrap_or("stream")
                ));
                self.agy_attempt += 1;
            }
        }
        if err != json!({}) {
            if self.errors.len() == 3 {
                self.errors.remove(0);
                self.warn("Older AGY_ERROR records omitted.");
            }
            self.errors.push(err);
        }
    }

    fn note_retry(&mut self, s: String) {
        if self.transient.as_ref() != Some(&s) {
            self.warn(&s);
            self.transient = Some(s);
        }
    }

    /// Capture only validated IDs. A repeated session announcement never rebinds the job.
    pub fn accept(&mut self, e: &Value) -> bool {
        let kind = e["type"].as_str().unwrap_or_default();
        let event = e["event"].as_str().unwrap_or_default();
        let candidate = match self.driver {
            "agy" => e[event]["conversation_id"]
                .as_str()
                .or_else(|| e["conversation_id"].as_str()),
            "codex" if kind == "thread.started" => e["thread_id"].as_str(),
            "claude" => e["session_id"].as_str(),
            "dsh" => text(e, &["sessionId", "session_id"]).or_else(|| e["session"]["id"].as_str()),
            "grok" => text(e, &["sessionId", "session_id"]),
            _ => None,
        };
        if let Some(id) =
            candidate.filter(|id| !id.trim().is_empty() && id.encode_utf16().count() <= 256)
            && self.conversation.as_deref() != Some(id)
        {
            self.conversation = Some(id.to_owned());
        }
        let terminal = matches!(
            (self.driver, kind),
            ("codex", "turn.completed" | "turn.failed")
                | ("claude", "result")
                | ("dsh", "final" | "done" | "turn/end" | "result")
                | ("grok", "end")
        );
        if self.driver != "agy" && !terminal {
            if retry(e, kind) || (kind == "error" && self.driver == "codex") {
                self.note_retry(message(e));
                return false;
            }
            if kind == "error" {
                self.failure.get_or_insert_with(|| {
                    if self.driver == "claude" {
                        claude_error(e)
                    } else {
                        message(e)
                    }
                });
                return true;
            }
        }
        let prior = self.response.len();
        match self.driver {
            "agy" => self.agy(e, event),
            "codex" => self.codex(e, kind),
            "claude" => self.claude(e, kind),
            "dsh" => self.dsh(e, kind, terminal),
            "grok" => self.grok(e, kind),
            _ => unreachable!(),
        }
        let progress = terminal
            || prior != self.response.len()
            || matches!(
                kind,
                "tool_call"
                    | "tool_result"
                    | "tool/call"
                    | "tool/result"
                    | "tool_call_update"
                    | "item.started"
                    | "item.completed"
                    | "user"
            )
            || e["step_update"]["step_type"] == "tool"
            || (kind == "status" && e["phase"] == "step_end");
        if progress {
            self.agy_attempt = 0;
        }
        progress
    }

    fn agy(&mut self, e: &Value, event: &str) {
        let step = &e["step_update"];
        if event == "step_update" && step["step_type"] == "agent_response" {
            self.response
                .push_str(step["text_delta"].as_str().unwrap_or_default());
        }
        let r = &e["result"];
        if event != "result" || !r.is_object() {
            return;
        }
        for key in ["status", "finished_reason"] {
            if let Some(s) = r[key].as_str() {
                self.native[key] = s.chars().take(256).collect::<String>().into();
            }
        }
        if r["status"] == "ERROR" || explicit_error(r) {
            self.failure = Some(message(r));
            return;
        }
        self.completed = true;
        self.response = r["response"].as_str().unwrap_or_default().into();
        self.usage = r
            .get("stats")
            .filter(|v| !v.is_null())
            .unwrap_or(&r["usage"])
            .clone();
    }

    fn codex(&mut self, e: &Value, kind: &str) {
        match kind {
            "turn.completed" => {
                self.completed = true;
                self.usage = e["usage"].clone();
            }
            "turn.failed" => self.failure = Some(message(e)),
            "item.started" | "item.updated" | "item.completed" => {
                let item = &e["item"];
                if item["type"] == "agent_message"
                    && let Some(s) = item["text"].as_str()
                {
                    self.response = s.into();
                }
                if item["type"] == "error"
                    && let Some(s) = item["message"].as_str()
                {
                    self.warn(s);
                    if self.errors.len() < 3 {
                        self.errors.push(
                            json!({"message":redact(s,true).chars().take(256).collect::<String>()}),
                        );
                    }
                }
            }
            _ => (),
        }
    }

    fn claude(&mut self, e: &Value, kind: &str) {
        if kind == "assistant" {
            if e["message"]["usage"].is_object() {
                for k in [
                    "input_tokens",
                    "cache_read_input_tokens",
                    "cache_creation_input_tokens",
                    "output_tokens",
                ] {
                    self.context[k] = e["message"]["usage"][k].as_u64().unwrap_or_default().into();
                }
            }
            for block in e["message"]["content"].as_array().into_iter().flatten() {
                if block["type"] == "text"
                    && let Some(s) = block["text"].as_str()
                {
                    self.response = s.into();
                }
            }
        } else if kind == "result" {
            let subtype = e["subtype"].as_str().unwrap_or_default();
            if !subtype.is_empty() {
                self.native["subtype"] = subtype.chars().take(128).collect::<String>().into();
            }
            if subtype.starts_with("error") || explicit_error(e) {
                self.failure = Some(claude_error(e));
                return;
            }
            self.completed = true;
            if let Some(s) = e["result"].as_str() {
                self.response = s.into();
            }
            if e["usage"].is_object() {
                self.usage = e["usage"].clone();
                if !self.context.is_null() {
                    self.usage["context_usage"] = self.context.clone();
                }
                let models = &e["modelUsage"];
                let entries = models
                    .as_object()
                    .into_iter()
                    .flat_map(|o| o.values())
                    .chain(models.as_array().into_iter().flatten());
                for v in entries {
                    if let Some(n) = v["contextWindow"]
                        .as_u64()
                        .or_else(|| v["context_window"].as_u64())
                        .filter(|n| *n > 0)
                    {
                        self.usage["context_window_limit"] = n.into();
                        break;
                    }
                }
            }
        }
    }

    fn dsh(&mut self, e: &Value, kind: &str, terminal: bool) {
        if kind == "status" && e["phase"] == "step_end" {
            self.step_usage(&e["usage"]);
        }
        if terminal {
            if e["reason"]["kind"] == "error" || explicit_error(e) {
                self.failure = Some(message(e));
                return;
            }
            self.completed = true;
            if let Some(s) = text(e, DSH_TEXT) {
                self.response = s.into();
            }
            if self.usage["steps"].is_null() && !e["usage"].is_null() {
                self.usage = e["usage"].clone();
            }
        } else if !self.completed
            && matches!(
                kind,
                "text" | "message" | "assistant_message" | "assistant/message"
            )
        {
            if let Some(s) = e["delta"].as_str() {
                self.response.push_str(s);
            } else if let Some(s) = text(e, DSH_TEXT) {
                self.response = s.into();
            }
        }
    }

    // P2 counts the entire log. Delivery counts this turn only and honors native totals.
    fn step_usage(&mut self, u: &Value) {
        let count = |keys: &[&str]| {
            keys.iter()
                .find_map(|k| u[k].as_u64())
                .filter(|n| *n <= crate::MAX_JS_SAFE_INTEGER)
        };
        let input = count(&["inputTokens", "input_tokens"]);
        let cached = count(&["cacheReadTokens", "cached_tokens", "cached_input_tokens"]);
        let output = count(&["outputTokens", "output_tokens"]);
        let total = count(&["totalTokens", "total_tokens"]);
        if [input, cached, output, total].iter().all(Option::is_none) {
            return;
        }
        let (input, cached, output) =
            (input.unwrap_or(0), cached.unwrap_or(0), output.unwrap_or(0));
        for (key, n) in [
            ("steps", 1),
            ("input_tokens", input),
            ("cached_tokens", cached),
            ("output_tokens", output),
            ("total_tokens", total.unwrap_or(input + cached + output)),
        ] {
            self.usage[key] = (self.usage[key].as_u64().unwrap_or(0) + n)
                .min(crate::MAX_JS_SAFE_INTEGER)
                .into();
        }
        self.usage["context_usage"] =
            json!({"input_tokens":input,"cached_tokens":cached,"output_tokens":output});
    }

    fn grok(&mut self, e: &Value, kind: &str) {
        if matches!(kind, "usage" | "end") && !e["usage"].is_null() {
            self.usage = e["usage"].clone();
        }
        if !self.completed && kind == "text" {
            self.response
                .push_str(text(e, &["data", "text"]).unwrap_or_default());
        }
        if kind != "end" {
            return;
        }
        let reason = e["stopReason"].as_str().unwrap_or("missing");
        self.native["stop_reason"] = reason.chars().take(128).collect::<String>().into();
        if explicit_error(e) {
            self.failure = Some(message(e));
        } else if reason != "end_turn" {
            self.failure = Some(format!(
                "Grok Build did not complete normally (stopReason={reason})."
            ));
        } else {
            self.completed = true;
            if let Some(s) = e["text"].as_str().filter(|s| !s.is_empty()) {
                self.response = s.into();
            }
        }
    }

    pub fn conclude(
        &mut self,
        exit: Option<i32>,
        stop: Option<Stop>,
        stderr: &str,
    ) -> Option<&'static str> {
        self.native["exit_code"] = json!(exit);
        if !self.errors.is_empty() {
            self.native["errors"] = json!(self.errors);
        }
        let teardown = matches!(stop, Some(Stop::HardTimeout | Stop::PostCompletionGrace));
        let clean = exit == Some(0);
        if let Some(retry) = self.transient.take()
            && self.failure.is_none()
        {
            let recovered = self.completed
                && (clean || self.driver == "agy" || (teardown && self.driver != "grok"));
            if recovered {
                self.native["recovered_stream_error"] = redact(&retry, true)
                    .chars()
                    .take(512)
                    .collect::<String>()
                    .into();
            } else if matches!(self.driver, "codex" | "dsh")
                || (!self.completed
                    && (self.driver == "grok" || (self.driver == "claude" && !clean)))
            {
                self.failure = Some(retry);
            }
        }
        if self.driver == "grok" && !clean && stop.is_none() {
            self.failure.get_or_insert_with(|| {
                format!(
                    "Grok Build exited with code {}: {stderr}",
                    exit.unwrap_or(1)
                )
            });
        }
        if let Some(msg) = &self.failure {
            self.native["stream_error"] = redact(msg, true)
                .chars()
                .take(512)
                .collect::<String>()
                .into();
        }
        if stop == Some(Stop::Canceled) {
            return Some("canceled");
        }
        if stop == Some(Stop::StreamError) {
            return Some("stream_error");
        }
        if self.failure.is_some() {
            return Some("target_error");
        }
        if teardown {
            if !self.completed || self.response.trim().is_empty() {
                return Some(if stop == Some(Stop::HardTimeout) {
                    "hard_timeout"
                } else {
                    "missing_result"
                });
            }
            self.warn(if stop == Some(Stop::HardTimeout) {
                "Hard execution limit reached after final response."
            } else {
                "Target lingered after final response; process tree stopped."
            });
        } else if !self.completed {
            if !clean {
                return Some("target_error");
            }
            if self.response.is_empty() || matches!(self.driver, "agy" | "grok") {
                return Some("missing_result");
            }
        }
        None
    }
}
