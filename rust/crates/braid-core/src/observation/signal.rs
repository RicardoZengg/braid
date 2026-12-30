use super::{
    array, pending_decision, text,
    time::{duration, epoch, seconds},
    truthy,
};
use serde_json::{Value, json};

fn setting(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| text(v).trim().parse().ok())
}

pub fn stall_threshold_ms(j: &Value, s: &Value, f: &Value) -> i64 {
    if let Some(env) = f["env"].get("BRAID_STALL_WARN_MS")
        && env != ""
    {
        return setting(env).unwrap_or(0).max(0);
    }
    if text(&j["stall_timeout"])
        .trim()
        .eq_ignore_ascii_case("none")
    {
        return 0;
    }
    let base = duration(&j["stall_timeout"])
        .filter(|n| *n >= 0)
        .unwrap_or(180000);
    if base == 0 {
        return 0;
    }
    let multiplier = match text(&j["effort"]) {
        "high" => 1.5,
        "xhigh" | "max" => 2.,
        _ => 1.,
    };
    let adjusted = (base as f64 * multiplier).round() as i64;
    let mut samples: Vec<_> = array(&s["step_intervals_ms"])
        .iter()
        .filter_map(Value::as_i64)
        .filter(|n| *n > 0)
        .collect();
    if samples.len() < 2 {
        return adjusted;
    }
    samples.sort_unstable();
    let p75 = samples[(3 * samples.len()).div_ceil(4) - 1];
    adjusted.max((p75 as f64 * 2.5).round().min(1_800_000.) as i64)
}

fn tool_ms(f: &Value) -> i64 {
    setting(&f["tool_stall_ms"])
        .or_else(|| setting(&f["env"]["BRAID_TOOL_STALL_WARN_MS"]))
        .filter(|v| *v != 0)
        .unwrap_or(600000)
}

fn age(f: &Value, stamp: &Value) -> Option<i64> {
    Some((epoch(&f["observed_at"])? - epoch(stamp)?).max(0))
}

fn first(values: &[&Value]) -> Value {
    values
        .iter()
        .find(|v| truthy(v))
        .map_or(Value::Null, |v| (*v).clone())
}

pub fn progress_health(j: &Value, s: &Value, f: &Value) -> Value {
    let tool = s["live_state"] == "tool_running"
        || (s["live_state"] == "stalled" && truthy(&s["active_tool"]));
    let last = first(&[
        &s["last_progress_at"],
        &j["execution_started_at"],
        &j["worker_started_at"],
        &j["started_at"],
    ]);
    let idle = age(f, &last);
    let event = age(f, &s["last_event_at"]);
    let ms = if tool && truthy(&s["last_event_at"]) {
        event
    } else {
        idle
    };
    let base = stall_threshold_ms(j, s, f);
    let threshold = f["threshold_ms"]
        .as_i64()
        .unwrap_or(if tool { tool_ms(f) } else { base });
    let mut out = json!({
        "heartbeat_age_seconds":event.map(seconds),"progress_age_seconds":idle.map(seconds)
    });
    if base > 0
        && threshold > 0
        && s["live_state"] != "waiting_approval"
        && (s["live_state"] == "stalled" || ms.is_some_and(|n| n >= threshold))
    {
        out["stale_busy"] = json!(true);
        out["stale_silence_ms"] = json!(ms);
    }
    out
}

/// Advisory only. Loop and reconnect evidence outrank both the tool and thinking windows.
pub fn classify_stall_signal(j: &Value, s: &Value, f: &Value) -> Value {
    if s.is_null() {
        return Value::Null;
    }
    let anchor = if s.get("last_progress_at").is_some() {
        first(&[
            &s["last_progress_at"],
            &j["execution_started_at"],
            &j["started_at"],
            &s["last_event_at"],
        ])
    } else {
        s["last_event_at"].clone()
    };
    let ms = age(f, &anchor).unwrap_or(0);
    // classifyStallSignal alone takes a resolved threshold. Only its caller scales effort.
    let base = f["stall_ms"]
        .as_i64()
        .filter(|n| *n >= 0)
        .unwrap_or(180_000);
    let tool = f["tool_stall_ms"]
        .as_i64()
        .filter(|n| *n > 0)
        .unwrap_or(600_000);
    let probe = &f["os_probe"];
    let dead = probe["alive"] == false;
    let signal = |kind: &str, severity: &str, threshold: i64, evidence: &str| {
        let mut v = json!({"kind":kind,"severity":severity,"silence_seconds":seconds(ms),
            "threshold_seconds":seconds(threshold),"evidence":evidence});
        if truthy(probe) {
            v["os_probe"] = probe.clone();
        }
        v
    };
    if truthy(&s["stuck_notice"]) {
        let pattern = super::nonempty(&s["stuck_notice"]["pattern"]).unwrap_or("loop");
        return signal(
            "looping",
            "hard",
            if base > 0 { base } else { tool },
            &format!("stuck_notice:{pattern}"),
        );
    }
    let attempt = s["reconnect_attempt"].as_i64().unwrap_or(0);
    let past = base > 0 && ms >= base;
    if s["live_state"] == "reconnecting" && (attempt >= 3 || past) {
        return signal(
            "reconnect_loop",
            "hard",
            base,
            &format!("reconnect_attempt:{attempt}"),
        );
    }
    if truthy(&s["active_tool"]) || s["live_state"] == "tool_running" {
        return if dead {
            signal(
                "silent_suspect",
                "hard",
                tool,
                "active tool, process not alive",
            )
        } else if ms >= tool.saturating_mul(2) {
            signal("waiting_tool", "hard", tool, "tool silent > 2x window")
        } else if ms >= tool {
            signal("waiting_tool", "warning", tool, "tool silent past window")
        } else if past {
            signal(
                "waiting_tool",
                "advisory",
                base,
                "tool silent past thinking window",
            )
        } else {
            Value::Null
        };
    }
    if dead {
        return signal("silent_suspect", "hard", base, "process not alive");
    }
    if past && ms >= base.saturating_mul(3).max(900000) {
        return signal(
            "silent_suspect",
            "hard",
            base,
            "no active tool, no progress",
        );
    }
    if past
        && matches!(
            text(&s["live_state"]),
            "thinking" | "responding" | "stalled"
        )
    {
        return if ms >= base.saturating_mul(2) {
            signal(
                "slow_thinking",
                "warning",
                base,
                "thinking quiet > 2x window",
            )
        } else {
            signal(
                "slow_thinking",
                "advisory",
                base,
                "thinking quiet past window",
            )
        };
    }
    Value::Null
}

pub fn wait_early_exit(job: &Value, s: &Value, f: &Value) -> Value {
    if job.is_null() {
        return Value::Null;
    }
    let decision = pending_decision(job, s);
    if !decision.is_null() {
        return json!({"reason":"pending_decision","exitCode":5,"decision":decision});
    }
    if truthy(&s["stuck_notice"]) {
        return json!({"reason":"stuck_notice","exitCode":5,"decision":null});
    }
    let signal = if truthy(&s["stall_signal"]) {
        s["stall_signal"].clone()
    } else {
        let base = f["stall_ms"]
            .as_i64()
            .unwrap_or_else(|| stall_threshold_ms(job, s, f));
        let facts =
            json!({"observed_at":f["observed_at"],"stall_ms":base,"tool_stall_ms":tool_ms(f)});
        classify_stall_signal(job, s, &facts)
    };
    let reason = match text(&signal["kind"]) {
        kind @ ("reconnect_loop" | "silent_suspect") => kind,
        kind @ ("slow_thinking" | "waiting_tool") if s["live_state"] == "stalled" => {
            if (kind == "waiting_tool" && signal["severity"] == "advisory")
                || (f["owns_worker"] == true && signal["severity"] != "hard")
            {
                return Value::Null;
            }
            "stalled"
        }
        _ => return Value::Null,
    };
    json!({"reason":reason,"exitCode":5,"decision":null,"stall_signal":signal})
}
