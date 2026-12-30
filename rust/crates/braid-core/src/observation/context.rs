use super::truthy;
use serde_json::{Value, json};

const INPUT: &[&str] = &["input_tokens", "inputTokens", "prompt_tokens"];
const OUTPUT: &[&str] = &["output_tokens", "outputTokens", "completion_tokens"];
const CACHED: &[&str] = &[
    "cached_input_tokens",
    "cached_tokens",
    "cache_read_input_tokens",
    "cachedTokens",
    "cacheReadTokens",
];

fn first(v: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter().find_map(|&k| v[k].as_i64())
}

pub(super) fn normalize_usage(v: &Value) -> Value {
    let mut out = Value::Null;
    for (k, keys) in [
        ("input_tokens", INPUT),
        ("output_tokens", OUTPUT),
        ("cached_tokens", CACHED),
    ] {
        if let Some(n) = first(v, keys) {
            out[k] = json!(n);
        }
    }
    out
}

fn limit(target: &str, model: &str) -> i64 {
    let name = model.to_lowercase();
    for (_, tail) in name.match_indices('[').map(|(i, c)| (c, &name[i + 1..])) {
        let n = tail.bytes().take_while(u8::is_ascii_digit).count();
        let unit = match tail.get(n..n + 2) {
            Some("k]") => 1000,
            Some("m]") => 1_000_000,
            _ => continue,
        };
        if let Ok(size) = tail[..n].parse::<i64>() {
            if size > 0 {
                return size.saturating_mul(unit);
            }
            break;
        }
    }
    match target {
        "agy" if !name.contains("claude") => 1_000_000,
        "agy" | "claude" => 200_000,
        "dsh" if name.contains("deepseek-v4") || name.contains("flash") => 1_048_576,
        "dsh" => 128_000,
        "grok" => 256_000,
        "codex" => {
            let large = name.split("gpt-5.").skip(1).any(|v| {
                matches!(
                    v.as_bytes(),
                    [b'4'..=b'9', ..] | [b'0'..=b'9', b'0'..=b'9', ..]
                )
            });
            if large || name.contains("gpt-6") {
                400_000
            } else if name.contains("gpt-5") || matches!(name.as_bytes(), [b'o', b'0'..=b'9', ..]) {
                272_000
            } else {
                200_000
            }
        }
        _ => 0,
    }
}

fn watermark(used: i64, limit: i64) -> Value {
    let ratio = used as f64 / limit as f64;
    let tenths = (ratio * 1000.).round().min(1000.) as i64;
    let pct = if tenths % 10 == 0 {
        json!(tenths / 10)
    } else {
        json!(tenths as f64 / 10.)
    };
    json!({"used_tokens":used,"limit_tokens":limit,"percent":pct,"suggest_handoff":ratio>=0.8})
}

fn usage_watermark(target: &str, u: &Value, limit: i64, step: bool) -> Value {
    if limit == 0 {
        return Value::Null;
    }
    let input = first(u, INPUT).unwrap_or(0);
    let cached = first(u, CACHED).unwrap_or(0);
    let total = first(u, &["total_tokens", "totalTokens"]).unwrap_or(0);
    let read = first(u, &["cache_read_input_tokens", "cacheReadInputTokens"]);
    let write = first(
        u,
        &["cache_creation_input_tokens", "cacheCreationInputTokens"],
    );
    let split = read.is_some() || write.is_some();
    let sum = read.unwrap_or(0).saturating_add(write.unwrap_or(0));
    let additive =
        matches!(target, "agy" | "dsh" | "claude" | "grok") && u["input_includes_cache"] != true;
    let used = if additive {
        let n = input.saturating_add(if target == "claude" && split {
            sum
        } else {
            cached
        });
        if n > 0 { n } else { total }
    } else if input <= 0 {
        total
    } else if cached > input {
        input.saturating_add(cached)
    } else {
        input
    };
    if used <= 0
        || (!step
            && target == "codex"
            && (u["is_cumulative"] == true || used as f64 > limit as f64 * 1.05))
    {
        return Value::Null;
    }
    let mut out = watermark(used, limit);
    if step {
        let includes = u["input_includes_cache"].as_bool().unwrap_or_else(|| {
            matches!(target, "codex" | "openai")
                || [
                    "cached_input_tokens",
                    "cachedInputTokens",
                    "cache_write_input_tokens",
                ]
                .iter()
                .any(|&k| u[k].is_number())
        });
        let cache = if split && (write.is_some() || target == "claude") {
            sum
        } else {
            cached
        };
        out["cached_tokens"] = json!(if includes { input.min(cache) } else { cache });
        out["uncached_tokens"] = json!(if includes {
            input.saturating_sub(cache).max(0)
        } else {
            input
        });
    }
    out
}

/// Official context beats per-step usage; terminal cumulative usage is not a Codex window.
pub fn context_window(target: &str, model: &str, usage: &Value, official: &Value) -> Value {
    let used = official["used_tokens"].as_i64().unwrap_or(0);
    let max = official["limit_tokens"].as_i64().unwrap_or(0);
    if used > 0 && max > 0 {
        let mut out = watermark(used, max);
        let cached = official["cached_tokens"].as_i64().unwrap_or(0).min(used);
        out["cached_tokens"] = json!(cached);
        out["uncached_tokens"] = json!(used.saturating_sub(cached));
        for k in ["uncached_tokens", "percent", "suggest_handoff"] {
            if !official[k].is_null() {
                out[k] = official[k].clone();
            }
        }
        for k in ["categories", "source"] {
            if truthy(&official[k]) {
                out[k] = official[k].clone();
            }
        }
        return out;
    }
    let target = target.to_lowercase();
    let max = limit(&target, model);
    if usage["context_usage"].is_object() {
        let n = usage["context_window_limit"]
            .as_i64()
            .filter(|v| *v != 0)
            .unwrap_or(max);
        let live = usage_watermark(&target, &usage["context_usage"], n, true);
        if !live.is_null() {
            return live;
        }
    }
    usage_watermark(&target, usage, max, false)
}
