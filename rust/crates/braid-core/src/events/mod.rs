//! Read-only job timeline. Use [`TimelineOutput::to_json`] at the JS boundary.
mod drivers;
mod json;
mod preview;
mod reader;
mod reconnect;
mod telemetry;

use json::{Json, cap};
pub use reader::{
    TimelineCache, read_job_event_timeline, read_job_event_timeline_delta,
    read_job_event_timeline_in_cache,
};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
pub use telemetry::{ContextUsage, Speed, Step, Telemetry, Timing, ToolTiming, Usage};
use telemetry::{Span, Spans, UsageState, epoch};

const DEFAULT_MAX_ITEMS: usize = 250;
const THINKING_CAP: usize = 1200;
const TEXT_CAP: usize = 2000;
const ACTIVE_TOOL_NAME_CAP: usize = 80;
const ACTIVE_TOOL_SUMMARY_CAP: usize = 120;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ActiveTool {
    pub name: String,
    pub summary: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Tool {
    pub id: Value,
    pub tool: String,
    pub status: &'static str,
    pub input_preview: String,
    pub output_preview: String,
    pub ts: Value,
    #[serde(skip)]
    visible: bool,
    #[serde(skip)]
    dirty_rev: u64,
}

impl Tool {
    fn active(&self) -> ActiveTool {
        ActiveTool {
            name: cap(&self.tool, ACTIVE_TOOL_NAME_CAP, false),
            summary: cap(&self.input_preview, ACTIVE_TOOL_SUMMARY_CAP, false),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum TimelineItem {
    Thinking { text: String, ts: Value },
    Text { text: String, ts: Value },
    Error { text: String, ts: Value },
    Tool(Tool),
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TimelineOutput {
    pub items: Vec<TimelineItem>,
    pub total_tool_calls: u64,
    pub total_thinking: u64,
    pub streaming_text: String,
    pub byte_offset: u64,
    pub truncated: bool,
    pub live_state: String,
    pub active_tool: Option<ActiveTool>,
    pub reconnect_attempt: u64,
    /// Parsed timestamp for Rust consumers. JS noteTs stores the original value.
    #[serde(skip)]
    pub last_event_ts: Option<i64>,
    #[serde(rename = "last_event_ts")]
    pub last_event_ts_raw: Value,
    pub timing_ms: ToolTiming,
    pub telemetry: Telemetry,
}

impl TimelineOutput {
    /// JSON.stringify-compatible encoding, including isolated UTF-16 units.
    pub fn to_json(&self) -> Result<String, serde_json::Error> {
        json::wire(self)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct TimelinePatch {
    pub popped: usize,
    pub updated: Vec<(usize, TimelineItem)>,
    pub appended: Vec<TimelineItem>,
    pub total_tool_calls: u64,
    pub total_thinking: u64,
    pub streaming_text: String,
    pub byte_offset: u64,
    pub truncated: bool,
    pub live_state: String,
    pub active_tool: Option<ActiveTool>,
    pub reconnect_attempt: u64,
    #[serde(rename = "last_event_ts")]
    pub last_event_ts_raw: Value,
    pub timing_ms: ToolTiming,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<Telemetry>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum TimelineDelta {
    Unchanged {
        evidence_version: u64,
    },
    Patch {
        evidence_version: u64,
        patch: TimelinePatch,
    },
    Full {
        evidence_version: u64,
        result: TimelineOutput,
    },
}

impl TimelineDelta {
    /// JSON.stringify-compatible encoding, including isolated UTF-16 units.
    pub fn to_json(&self) -> Result<String, serde_json::Error> {
        json::wire(self)
    }
}

impl Default for TimelineOutput {
    fn default() -> Self {
        TimelineState::default().snapshot()
    }
}

#[derive(Default)]
struct Record {
    span: Span,
    retired: Option<Box<(ActiveTool, Value)>>,
}

enum Slot {
    Item { item: TimelineItem, dirty_rev: u64 },
    Tool(Value),
}

/// State for a single window. Only full reads resume from the last confirmed LF.
pub struct TimelineState {
    max_items: usize,
    items: VecDeque<Slot>,
    pushed_total: u64,
    current_rev: u64,
    truncated: bool,
    tool_index: HashMap<Value, Tool>,
    ledger: HashMap<Value, Record>,
    thinking_ids: HashSet<Value>,
    total_thinking: u64,
    streaming_text: String,
    live_state: &'static str,
    active: Option<Value>,
    reconnect_attempt: u64,
    last_ts: Value,
    spans: Spans,
    telemetry: UsageState,
    offset: u64,
    partial: bool,
}

impl Default for TimelineState {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_ITEMS)
    }
}

impl TimelineState {
    pub fn new(max_items: usize) -> Self {
        Self {
            max_items: if max_items == 0 {
                DEFAULT_MAX_ITEMS
            } else {
                max_items
            },
            items: VecDeque::new(),
            pushed_total: 0,
            current_rev: 0,
            truncated: false,
            tool_index: HashMap::new(),
            ledger: HashMap::new(),
            thinking_ids: HashSet::new(),
            total_thinking: 0,
            streaming_text: String::new(),
            live_state: "initializing",
            active: None,
            reconnect_attempt: 0,
            last_ts: Value::Null,
            spans: Spans::default(),
            telemetry: UsageState::default(),
            offset: 0,
            partial: false,
        }
    }

    pub fn tool_index_len(&self) -> usize {
        self.tool_index.len()
    }

    fn head_seq(&self) -> u64 {
        self.pushed_total.saturating_sub(self.items.len() as u64)
    }

    fn slot_item(&self, slot: &Slot) -> TimelineItem {
        match slot {
            Slot::Item { item, .. } => item.clone(),
            Slot::Tool(id) => {
                let mut tool = self.tool_index[id].clone();
                tool.dirty_rev = 0;
                TimelineItem::Tool(tool)
            }
        }
    }

    fn slot_dirty_rev(&self, slot: &Slot) -> u64 {
        match slot {
            Slot::Item { dirty_rev, .. } => *dirty_rev,
            Slot::Tool(id) => self.tool_index[id].dirty_rev,
        }
    }

    pub(crate) fn telemetry_sig(&self) -> (u64, ToolTiming) {
        (self.telemetry.change_seq, self.spans.summary)
    }

    pub(crate) fn snapshot_delta(
        &self,
        prev_head_seq: u64,
        prev_len: usize,
        prev_tel_sig: (u64, ToolTiming),
        rev: u64,
    ) -> TimelineDelta {
        let cur_head = self.head_seq();
        let popped_u64 = cur_head.saturating_sub(prev_head_seq);
        let popped = usize::try_from(popped_u64).unwrap_or(prev_len);
        let kept = prev_len.saturating_sub(popped);
        if kept == 0 || kept > self.items.len() {
            return TimelineDelta::Full {
                evidence_version: rev,
                result: self.snapshot(),
            };
        }
        let mut updated = Vec::new();
        for idx in 0..kept {
            if let Some(slot) = self.items.get(idx)
                && self.slot_dirty_rev(slot) == rev
            {
                updated.push((idx, self.slot_item(slot)));
            }
        }
        let appended = (kept..self.items.len())
            .filter_map(|idx| self.items.get(idx).map(|slot| self.slot_item(slot)))
            .collect();
        let timing_ms = if self.partial {
            ToolTiming::default()
        } else {
            self.spans.summary
        };
        let telemetry = if self.telemetry_sig() == prev_tel_sig {
            None
        } else {
            Some(self.telemetry.summary(timing_ms, self.partial))
        };
        TimelineDelta::Patch {
            evidence_version: rev,
            patch: TimelinePatch {
                popped,
                updated,
                appended,
                total_tool_calls: self.ledger.len() as u64,
                total_thinking: self.total_thinking,
                streaming_text: self.streaming_text.clone(),
                byte_offset: self.offset,
                truncated: self.truncated,
                live_state: self.live_state.into(),
                active_tool: self.active.as_ref().map(|id| self.tool_index[id].active()),
                reconnect_attempt: self.reconnect_attempt,
                last_event_ts_raw: self.last_ts.clone(),
                timing_ms,
                telemetry,
            },
        }
    }

    pub fn snapshot(&self) -> TimelineOutput {
        let timing_ms = if self.partial {
            ToolTiming::default()
        } else {
            self.spans.summary
        };
        TimelineOutput {
            items: self.items.iter().map(|slot| self.slot_item(slot)).collect(),
            total_tool_calls: self.ledger.len() as u64,
            total_thinking: self.total_thinking,
            streaming_text: self.streaming_text.clone(),
            byte_offset: self.offset,
            truncated: self.truncated,
            live_state: self.live_state.into(),
            active_tool: self.active.as_ref().map(|id| self.tool_index[id].active()),
            reconnect_attempt: self.reconnect_attempt,
            last_event_ts: epoch(&self.last_ts),
            last_event_ts_raw: self.last_ts.clone(),
            timing_ms,
            telemetry: self.telemetry.summary(timing_ms, self.partial),
        }
    }

    fn leave(&mut self, next: &'static str) {
        self.live_state = next;
        self.active = None;
        if matches!(next, "thinking" | "tool_running" | "responding" | "done") {
            self.reconnect_attempt = 0;
        }
    }

    fn retire(&mut self, id: &Value) {
        let tool = self.tool_index.remove(id).unwrap();
        self.ledger.get_mut(id).unwrap().retired = Some(Box::new((tool.active(), tool.ts)));
    }

    fn push(&mut self, item: Slot) {
        if self.items.len() == self.max_items {
            self.truncated = true;
            if let Some(Slot::Tool(id)) = self.items.pop_front() {
                let old = self.tool_index.get_mut(&id).unwrap();
                if old.status == "running" {
                    old.visible = false;
                    let active = old.active();
                    old.tool = active.name;
                    old.input_preview = active.summary;
                    old.output_preview = String::new();
                } else {
                    self.retire(&id);
                }
            }
        }
        self.items.push_back(item);
        self.pushed_total += 1;
    }

    fn note(&mut self, ts: &Value) {
        if !ts.is_null() {
            self.last_ts.clone_from(ts);
        }
    }

    fn thinking(&mut self, s: &str, ts: &Value) {
        let rev = self.current_rev;
        self.push(Slot::Item {
            item: TimelineItem::Thinking {
                text: cap(s, THINKING_CAP, false),
                ts: ts.clone(),
            },
            dirty_rev: rev,
        });
        self.total_thinking += 1;
        self.note(ts);
        self.leave("thinking");
    }

    fn text(&mut self, s: &str, ts: &Value, delta: bool) {
        let rev = self.current_rev;
        if delta
            && let Some(Slot::Item {
                item: TimelineItem::Text { text, .. },
                dirty_rev,
            }) = self.items.back_mut()
        {
            text.push_str(s);
            if text.len() > TEXT_CAP {
                *text = cap(text, TEXT_CAP, false);
            }
            *dirty_rev = rev;
            self.streaming_text.push_str(s);
            if self.streaming_text.len() > TEXT_CAP {
                self.streaming_text = cap(&self.streaming_text, TEXT_CAP, true);
            }
            return;
        }
        self.push(Slot::Item {
            item: TimelineItem::Text {
                text: cap(s, TEXT_CAP, false),
                ts: ts.clone(),
            },
            dirty_rev: rev,
        });
        self.streaming_text = cap(s, TEXT_CAP, true);
        self.note(ts);
        self.leave("responding");
    }

    fn error(&mut self, e: &Json<'_>, ts: &Value, dsh: bool) {
        let message = e.string(&["message", "error"]);
        let nested = e.get("error").get("message").text();
        let data = e.get("data").text();
        let s = if !message.is_empty() {
            message
        } else if !nested.is_empty() {
            nested
        } else if dsh && !data.is_empty() {
            data
        } else {
            "error"
        };
        let rev = self.current_rev;
        self.push(Slot::Item {
            item: TimelineItem::Error {
                text: cap(s, TEXT_CAP, false),
                ts: ts.clone(),
            },
            dirty_rev: rev,
        });
        self.leave("error");
    }

    fn upsert(&mut self, id: Value, fields: Update, ts: &Value) {
        if !self.tool_index.contains_key(&id) {
            let prior = self.ledger.get_mut(&id).and_then(|r| r.retired.take());
            let visible = prior.is_none();
            let (tool, input_preview, original) = if let Some(prior) = prior {
                let (active, ts) = *prior;
                (active.name, active.summary, ts)
            } else {
                self.push(Slot::Tool(id.clone()));
                self.ledger.insert(id.clone(), Record::default());
                (String::new(), String::new(), Value::Null)
            };
            let rev = self.current_rev;
            self.tool_index.insert(
                id.clone(),
                Tool {
                    id: id.clone(),
                    tool,
                    status: "running",
                    input_preview,
                    output_preview: String::new(),
                    ts: original,
                    visible,
                    dirty_rev: rev,
                },
            );
        }
        let rev = self.current_rev;
        let tool = self.tool_index.get_mut(&id).unwrap();
        tool.dirty_rev = rev;
        if !fields.label.is_empty() {
            tool.tool = if tool.visible {
                fields.label
            } else {
                cap(&fields.label, ACTIVE_TOOL_NAME_CAP, false)
            };
        }
        if tool.tool.is_empty() {
            tool.tool = "tool".into();
        }
        if !fields.input.is_empty() {
            tool.input_preview = if tool.visible {
                fields.input
            } else {
                cap(&fields.input, ACTIVE_TOOL_SUMMARY_CAP, false)
            };
        }
        if tool.visible && !fields.output.is_empty() {
            tool.output_preview = fields.output;
        }
        if !fields.result_only && !ts.is_null() && ts != "" {
            tool.ts.clone_from(ts);
        }
        tool.status = fields.status;
        let running = tool.status == "running";
        let visible = tool.visible;
        if !self.partial
            && let Some(at) = epoch(if ts.is_null() { &tool.ts } else { ts })
        {
            self.spans
                .note(&mut self.ledger.get_mut(&id).unwrap().span, running, at);
        }
        if running {
            self.leave("tool_running");
            self.active = Some(id);
        } else {
            if self.active.as_ref() == Some(&id) {
                self.leave("thinking");
            }
            if !visible {
                self.retire(&id);
            }
        }
    }
}

#[derive(Default)]
struct Update {
    label: String,
    status: &'static str,
    input: String,
    output: String,
    // DSH / Claude results carry a close time, not a replacement item.ts.
    result_only: bool,
}

fn apply(e: &Json<'_>, state: &mut TimelineState, ingest: bool) {
    if !matches!(e, Json::Object(_)) {
        return;
    }
    let ts = e.timestamp().value();
    if ingest {
        state.telemetry.ingest(e, &ts);
    }
    state.note(&ts);
    if let Some(attempt) = reconnect::reconnect(e, state.reconnect_attempt) {
        state.leave("reconnecting");
        state.reconnect_attempt = attempt;
        return;
    }
    drivers::dispatch(e, state, &ts);
}

/// Like normalizeEvent: dispatch a parsed event without ingesting usage twice.
pub fn normalize_event(event: &Value, state: &mut TimelineState) {
    let line = event.to_string();
    if let Ok(e) = serde_json::from_str(&json::prepare(&line)) {
        apply(&e, state, false);
    }
}

/// Consume one complete record, including telemetry. The file reader owns LF offsets.
pub fn consume_line(line: impl AsRef<[u8]>, state: &mut TimelineState) {
    let bytes = line.as_ref();
    let repaired;
    let line = match std::str::from_utf8(bytes) {
        Ok(line) => line,
        Err(_) => {
            repaired = String::from_utf8_lossy(bytes);
            &repaired
        }
    };
    let s = line.trim_matches(json::whitespace);
    if !s.starts_with('{') {
        return;
    }
    let s = json::prepare(s);
    if let Ok(e) = serde_json::from_str(&s) {
        apply(&e, state, true);
    }
}
