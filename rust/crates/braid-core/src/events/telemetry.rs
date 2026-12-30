use super::json::Json;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};

// Epoch conversion is only for arithmetic. Event and step timestamps on the
// wire retain their original type and spelling, even if Date.parse would fail.
fn iso_ms(s: &str) -> Option<i64> {
    fn number(s: &str) -> Option<i64> {
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse().ok()
    }
    let s = s.trim().strip_suffix(['Z', 'z']).unwrap_or(s.trim());
    let (date, time) = s
        .split_once(['T', 't', ' '])
        .map_or((s, None), |(d, t)| (d, Some(t)));
    let mut parts = date.split('-');
    let year = parts.next()?;
    if year.len() != 4 {
        return None;
    }
    let year = number(year)?;
    let month = number(parts.next().unwrap_or("01"))?;
    let day = number(parts.next().unwrap_or("01"))?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // March-based Gregorian years put leap day at the end of the year.
    let y = year - i64::from(month <= 2);
    let m = if month <= 2 { month + 9 } else { month - 3 };
    let days =
        365 * y + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) + (153 * m + 2) / 5 + day
            - 719469;
    let mut ms = days * 86_400_000;
    if let Some(mut time) = time {
        if let Some(i) = time.find(['+', '-']) {
            let zone = &time[i + 1..];
            let h = number(zone.get(..2)?)?;
            let minutes = zone[2..].strip_prefix(':').unwrap_or(&zone[2..]);
            let m = number(minutes)?;
            if minutes.len() != 2 || h >= 24 || m >= 60 {
                return None;
            }
            let sign = if time.as_bytes()[i] == b'+' { 1 } else { -1 };
            ms -= sign * (h * 60 + m) * 60000;
            time = &time[..i];
        }
        let mut parts = time.split(':');
        let h = number(parts.next()?)?;
        let min = number(parts.next()?)?;
        let sec = parts.next().unwrap_or("00");
        let (sec, frac) = sec.split_once('.').unwrap_or((sec, "0"));
        if !frac.is_ascii() || !frac.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let len = frac.len().min(3);
        let sub = number(&frac[..len])? * 10i64.pow((3 - len) as u32);
        let sec = number(sec)?;
        if parts.next().is_some()
            || h > 24
            || min >= 60
            || sec >= 60
            || (h == 24 && min + sec + sub != 0)
        {
            return None;
        }
        ms += ((h * 60 + min) * 60 + sec) * 1000 + sub;
    }
    Some(ms)
}

pub(super) fn epoch(ts: &Value) -> Option<i64> {
    match ts {
        Value::Number(n) => n.as_f64().map(|n| n as i64),
        Value::String(s) => iso_ms(s),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct ToolTiming {
    pub tool_ms: u64,
    pub tool_samples: u64,
}

#[derive(Default)]
pub(super) struct Spans {
    union: BTreeMap<i64, i64>,
    pub summary: ToolTiming,
}

#[derive(Default)]
pub(super) struct Span {
    start: Option<i64>,
    end: Option<i64>,
}

impl Spans {
    // Earliest start and first close are monotonic: a replay can extend a
    // finished span, never retract it. No re-sort on hit or single append.
    pub fn note(&mut self, span: &mut Span, running: bool, at: i64) {
        let counted = matches!((span.start, span.end), (Some(a), Some(b)) if a <= b);
        if running && span.start.is_none_or(|start| at < start) {
            span.start = Some(at);
        } else if !running && span.start.is_some() && span.end.is_none() {
            span.end = Some(at);
        } else {
            return;
        }
        let (Some(mut a), Some(mut b)) = (span.start, span.end) else {
            return;
        };
        if b < a {
            return;
        }
        if !counted {
            self.summary.tool_samples += 1;
        }
        if let Some((&start, &end)) = self.union.range(..=a).next_back()
            && end >= a
        {
            a = start;
        }
        while let Some((&start, &end)) = self.union.range(a..=b).next() {
            self.summary.tool_ms -= end.abs_diff(start);
            self.union.remove(&start);
            b = b.max(end);
        }
        self.summary.tool_ms += b.abs_diff(a);
        self.union.insert(a, b);
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Usage {
    pub input_tokens: f64,
    pub cached_tokens: f64,
    pub output_tokens: f64,
    pub total_tokens: f64,
    pub steps: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ContextUsage {
    pub input_tokens: f64,
    pub cached_tokens: f64,
    pub output_tokens: f64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub input_includes_cache: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Step {
    pub step: usize,
    pub ts: Value,
    pub input_tokens: f64,
    pub cached_tokens: f64,
    pub output_tokens: f64,
    pub cache_hit_pct: Option<f64>,
    pub duration_ms: Option<u64>,
    pub tok_per_s: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Speed {
    pub avg_tps: Option<f64>,
    pub peak_tps: Option<f64>,
    pub latest_tps: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Timing {
    #[serde(flatten)]
    pub tools: ToolTiming,
    pub model_ms: u64,
    pub ttft_ms: Option<u64>,
    pub has_timing: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Telemetry {
    pub usage: Option<Usage>,
    pub context_usage: Option<ContextUsage>,
    pub step_metrics: VecDeque<Step>,
    pub speed: Speed,
    pub timing_ms: Timing,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
}

fn rounded(x: f64) -> f64 {
    let floor = x.floor();
    (floor + f64::from(x - floor >= 0.5)) / 10.
}

#[derive(Default)]
pub(super) struct UsageState {
    data: Telemetry,
    last: Option<i64>,
    pub(super) change_seq: u64,
}

impl UsageState {
    pub fn ingest(&mut self, e: &Json<'_>, ts: &Value) {
        let u = match e.get("type").text() {
            "status" if e.get("phase").text() == "step_end" => e.get("usage"),
            "assistant" => e.get("message").get("usage"),
            "usage" if !e.get("usage").truthy() => e,
            "usage" => e.get("usage"),
            _ => return,
        };
        let finite = |keys: &[&str]| keys.iter().find_map(|key| u.get(key).num());
        let input = finite(&["input_tokens", "inputTokens", "prompt_tokens"]);
        let output = finite(&["output_tokens", "outputTokens", "completion_tokens"]);
        let generic = finite(&[
            "cached_input_tokens",
            "cached_tokens",
            "cache_read_input_tokens",
            "cachedTokens",
            "cacheReadTokens",
        ]);
        if input.is_none() && output.is_none() && generic.is_none() {
            return;
        }
        let input = input.unwrap_or_default();
        let output = output.unwrap_or_default();
        let read = finite(&["cache_read_input_tokens", "cacheReadInputTokens"]);
        let write = finite(&["cache_creation_input_tokens", "cacheCreationInputTokens"]);
        let cached = write.map_or(generic.unwrap_or_default(), |w| {
            w + read.unwrap_or_default()
        });
        let hit = read.or(generic).unwrap_or_default();
        let includes = match u.get("input_includes_cache") {
            Json::Bool(b) => *b,
            _ => finite(&[
                "cached_input_tokens",
                "cachedInputTokens",
                "cache_write_input_tokens",
            ])
            .is_some(),
        };
        let total = if includes { input } else { input + hit };
        let at = epoch(ts);
        let duration = at
            .zip(self.last)
            .and_then(|(a, b)| (a > b).then(|| a.abs_diff(b)))
            .filter(|&d| d <= 900_000);
        self.last = at.or(self.last);
        let usage = self.data.usage.get_or_insert_default();
        usage.steps += 1;
        usage.input_tokens += input;
        usage.cached_tokens += cached;
        usage.output_tokens += output;
        usage.total_tokens += if includes {
            input + output
        } else {
            input + cached + output
        };
        self.data.context_usage = Some(ContextUsage {
            input_tokens: input,
            cached_tokens: cached,
            output_tokens: output,
            input_includes_cache: includes,
        });
        let steps = &mut self.data.step_metrics;
        // JS numbers the incoming step before shifting the 60-entry window.
        steps.push_back(Step {
            step: steps.len() + 1,
            ts: ts.clone(),
            input_tokens: input,
            cached_tokens: cached,
            output_tokens: output,
            cache_hit_pct: (total > 0.).then(|| rounded(hit / total * 1000.).min(100.)),
            duration_ms: duration,
            tok_per_s: duration.map(|d| rounded(output / (d as f64 / 1000.) * 10.)),
        });
        if steps.len() > 60 {
            steps.pop_front();
        }
        self.change_seq += 1;
    }

    pub fn summary(&self, tools: ToolTiming, partial: bool) -> Telemetry {
        let mut result = self.data.clone();
        result.partial = partial;
        let mut count = 0;
        let mut sum = 0.;
        let mut model_ms = 0;
        for step in &result.step_metrics {
            model_ms += step.duration_ms.unwrap_or_default();
            if let Some(v) = step.tok_per_s.filter(|n| n.is_finite()) {
                count += 1;
                sum += v;
                result.speed.latest_tps = Some(v);
                result.speed.peak_tps = Some(result.speed.peak_tps.map_or(v, |p| p.max(v)));
            }
        }
        if count > 0 {
            result.speed.avg_tps = Some(rounded(sum / f64::from(count) * 10.));
        }
        result.timing_ms = Timing {
            tools,
            model_ms,
            ttft_ms: None,
            has_timing: model_ms > 0,
        };
        result
    }
}
