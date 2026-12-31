use super::{Cache, STEP_LIMIT, Stamp, number, resolve_codex_home, speed, stamp, step_metrics};
use braid_core::observation::context_window;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    fs, io,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

// Use the same UTC calendar validation as the core observation and delivery paths.
#[allow(
    clippy::duplicate_mod,
    dead_code,
    reason = "core and delivery keep the UTC parser private"
)]
#[path = "../../../braid-core/src/observation/time.rs"]
mod time;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

const MAX_DURATION_MS: f64 = 15. * 60_000.;
type Lookup = Cache<(PathBuf, String), (Instant, Option<PathBuf>)>;
static LOOKUP: Lookup = Cache::new();
static CACHE: Cache<(PathBuf, Stamp), Option<Value>> = Cache::new();

pub(super) fn find_rollout(root: &Path, id: &str) -> io::Result<Option<PathBuf>> {
    let suffix = format!("-{id}.jsonl");
    let mut dirs = VecDeque::from([root.to_owned()]);
    while let Some(dir) = dirs.pop_front() {
        let entries = match fs::read_dir(&dir) {
            Err(e) if dir == root && e.kind() == io::ErrorKind::NotFound => continue,
            other => other?,
        };
        let mut entries = entries.collect::<io::Result<Vec<_>>>()?;
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("rollout-") && name.ends_with(&suffix) {
                return Ok(Some(entry.path()));
            }
            if entry.file_type()?.is_dir() {
                dirs.push_back(entry.path());
            }
        }
    }
    Ok(None)
}

fn rollout_path(root: PathBuf, id: &str) -> Option<PathBuf> {
    let key = (root, id.to_owned());
    if let Some((at, path)) = LOOKUP.get(&key)
        && (path.is_some() || at.elapsed() < Duration::from_secs(5))
    {
        return path;
    }
    let path = find_rollout(&key.0, id).ok().flatten();
    LOOKUP.put(key, (Instant::now(), path.clone()));
    path
}

fn epoch(ts: &Value) -> Option<f64> {
    if let Some(n) = ts.as_f64() {
        return Some(n);
    }
    if let Some(n) = time::epoch(ts) {
        return Some(n as f64);
    }
    let s = ts.as_str()?.trim();
    if !s.is_ascii() {
        return None;
    }
    let (date, offset) = match s.get(19..)?.find(['+', '-']) {
        Some(i) => {
            let (date, zone) = s.split_at(19 + i);
            let digits = zone[1..].replace(':', "");
            if digits.len() != 4 || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let hours = digits[..2].parse::<i64>().ok()?;
            let mins = digits[2..].parse::<i64>().ok()?;
            if hours >= 24 || mins >= 60 {
                return None;
            }
            (
                date,
                (60 * hours + mins) * if zone.starts_with('-') { -60000 } else { 60000 },
            )
        }
        None => (s.strip_suffix(['Z', 'z']).unwrap_or(s), 0),
    };
    let mut utc = date.get(..19)?.to_owned();
    if date.len() > 19 {
        let frac = date[19..].strip_prefix('.')?;
        if frac.is_empty() || !frac.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        utc.push_str(&format!(".{:0<3}", &frac[..frac.len().min(3)]));
    }
    utc.push('Z');
    Some((time::epoch(&Value::String(utc))? - offset) as f64)
}

fn tokens(v: &Value) -> i64 {
    v.as_i64()
        .or_else(|| v.as_f64().map(|n| n as i64))
        .or_else(|| text(v).trim().parse().ok())
        .unwrap_or(0)
}

fn parse(file: &Path) -> Option<Value> {
    let bytes = fs::read(file).ok()?;
    let mut steps = VecDeque::new();
    let mut previous = None;
    let mut count = 0;
    let mut valid = false;
    let mut context = Value::Null;
    let mut usage = Value::Null;
    for line in String::from_utf8_lossy(&bytes).lines() {
        let Ok(event) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        let payload = &event["payload"];
        if payload["type"] != "token_count" && event["type"] != "token_count" {
            continue;
        }
        let info = payload
            .get("info")
            .filter(|v| !v.is_null())
            .unwrap_or(&event["info"]);
        if !info.is_object() && !info.is_array() {
            continue;
        }
        let timestamp = event
            .get("timestamp")
            .filter(|v| !v.is_null())
            .unwrap_or(&payload["timestamp"]);
        let last = &info["last_token_usage"];
        let total = &info["total_token_usage"];
        valid |= last.is_object() || total.is_object();
        if total.is_object() {
            usage = json!({"input_tokens":tokens(&total["input_tokens"]),
                "cached_tokens":tokens(&total["cached_input_tokens"]),"output_tokens":tokens(&total["output_tokens"]),
                "reasoning_tokens":tokens(&total["reasoning_output_tokens"]),
                "total_tokens":tokens(&total["total_tokens"]),"input_includes_cache":true});
        }
        let input = tokens(&last["input_tokens"]);
        let cached = tokens(&last["cached_input_tokens"]);
        let output = tokens(&last["output_tokens"]);
        if input > 0 {
            let window = json!({"context_usage":{"input_tokens":input,"cached_input_tokens":cached.min(input)},
                "context_window_limit":tokens(&info["model_context_window"])});
            context = context_window("codex", "", &window, &Value::Null);
            context["source"] = json!("codex_rollout");
        }
        if let Some(ts) = epoch(timestamp).filter(|&t| t != 0.) {
            let delta = previous.replace(ts).map(|prev| ts - prev);
            if input > 0 || output > 0 {
                let duration = delta.filter(|&ms| ms > 0. && ms <= MAX_DURATION_MS);
                let mut step = step_metrics(input, cached, output, duration);
                count += 1;
                step["step"] = json!(count);
                step["ts"] = timestamp.clone();
                steps.push_back(step);
                if steps.len() > STEP_LIMIT {
                    steps.pop_front();
                }
            }
        }
    }
    if !valid {
        return None;
    }
    let steps = steps.make_contiguous();
    let model = steps
        .iter()
        .filter_map(|step| step["duration_ms"].as_f64())
        .sum::<f64>();
    Some(
        json!({"context_window":context,"usage":usage,"step_metrics":steps,"speed":speed(steps),
        "timing_ms":{"model_ms":number(model),"ttft_ms":null,"has_timing":model > 0.}}),
    )
}

/// Read Codex CLI official rollout JSONL telemetry for a thread ID.
#[must_use]
pub fn read_codex_rollout_telemetry(thread_id: &str, codex_home: Option<&Path>) -> Option<Value> {
    if thread_id.is_empty()
        || thread_id.encode_utf16().count() > 128
        || thread_id.contains(['/', '\\', '\0'])
        || thread_id.contains("..")
    {
        return None;
    }
    let path = rollout_path(resolve_codex_home(codex_home)?.join("sessions"), thread_id)?;
    let key = (path.clone(), stamp(&path).ok()?);
    if let Some(hit) = CACHE.get(&key) {
        return hit;
    }
    let value = parse(&path);
    CACHE.put(key, value.clone());
    value
}
