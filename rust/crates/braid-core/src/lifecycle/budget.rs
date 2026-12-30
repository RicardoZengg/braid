use crate::{DurationSpec, MAX_JS_SAFE_INTEGER};
use serde_json::Value;

pub const MAX_BACKGROUND_MS: u64 = 7_200_000;
pub const WAIT_GRACE_MS: u64 = 30_000;
pub const CANCEL_GRACE_MS: u64 = if cfg!(windows) { 10_000 } else { 3_000 };
pub const CANCEL_WAIT_MS: u64 = CANCEL_GRACE_MS + if cfg!(windows) { 5_000 } else { 0 };
pub const SIGNAL_CANCEL_MS: u64 = CANCEL_GRACE_MS + 5_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Budget {
    Ask,
    Flow,
    Send,
    Wait,
    McpWait,
}

fn space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

pub(super) fn trim(s: &str) -> &str {
    s.trim_matches(space)
}

/// JS numbers are already milliseconds. Unitless strings are seconds, rounded after scaling.
pub fn duration_to_ms(raw: &Value) -> Option<f64> {
    if let Some(n) = raw.as_f64() {
        return Some(n);
    }
    let raw = trim(raw.as_str()?);
    let end = raw
        .find(|c: char| !c.is_ascii_digit() && c != '.')
        .unwrap_or(raw.len());
    let (digits, unit) = raw.split_at(end);
    if digits.starts_with('.') || digits.ends_with('.') {
        return None;
    }
    let factor = match unit.trim_start_matches(space).to_ascii_lowercase().as_str() {
        "ms" => 1.,
        "" | "s" => 1000.,
        "m" => 60_000.,
        "h" => 3_600_000.,
        _ => return None,
    };
    let n = (digits.parse::<f64>().ok()? * factor).round();
    n.is_finite().then_some(n)
}

pub fn is_unlimited_timeout(raw: &Value) -> bool {
    raw.as_str()
        .is_some_and(|v| trim(v).eq_ignore_ascii_case("none"))
}

fn finite(ms: f64) -> Result<DurationSpec, &'static str> {
    if !(0.0..=MAX_JS_SAFE_INTEGER as f64).contains(&ms) || ms.fract() != 0.0 {
        return Err("invalid_duration");
    }
    Ok(DurationSpec::Milliseconds { ms: ms as u64 })
}

pub fn parse_finite_timeout(
    raw: &Value,
    fallback: &str,
    max_ms: u64,
) -> Result<String, &'static str> {
    let default;
    let raw = if raw.is_null() {
        default = fallback.into();
        &default
    } else {
        raw
    };
    if is_unlimited_timeout(raw) {
        return Err("finite_required");
    }
    let ms = duration_to_ms(raw)
        .filter(|&n| n > 0.)
        .ok_or("invalid_timeout")?;
    if ms > max_ms as f64 {
        return Err("timeout_ceiling");
    }
    Ok(match raw.as_str() {
        Some(s) => trim(s).to_owned(),
        None => format!("{ms}ms"),
    })
}

pub fn parse_valid_send_timeout(raw: &Value, fallback: &str) -> Result<String, &'static str> {
    if is_unlimited_timeout(raw) || (raw.is_null() && trim(fallback).eq_ignore_ascii_case("none")) {
        Ok("none".into())
    } else {
        parse_finite_timeout(raw, fallback, MAX_BACKGROUND_MS)
    }
}

pub fn parse_optional_stall_timeout(raw: &Value) -> Result<Option<String>, &'static str> {
    if raw.is_null() || raw.as_str().is_some_and(|s| trim(s).is_empty()) {
        return Ok(None);
    }
    // Unlike --timeout, JS coerces an optional stall value to text before parsing.
    let value = raw.as_f64().map(|n| Value::from(n.to_string()));
    parse_valid_send_timeout(value.as_ref().unwrap_or(raw), "none").map(Some)
}

pub fn parse_wait_timeout_override(raw: &Value) -> Result<DurationSpec, &'static str> {
    if is_unlimited_timeout(raw) {
        return Ok(DurationSpec::Infinite);
    }
    finite(
        duration_to_ms(raw)
            .filter(|&n| n > 0.)
            .ok_or("invalid_wait_timeout")?,
    )
}

/// Raw resolvers do not impose the CLI execution ceiling; validate at dispatch first.
pub fn resolve_send_budget_ms(raw: &Value) -> Result<DurationSpec, &'static str> {
    if is_unlimited_timeout(raw) {
        return Ok(DurationSpec::Infinite);
    }
    finite(duration_to_ms(raw).ok_or("invalid_timeout")?)
}

pub fn resolve_wait_budget_ms(worker: &Value, grace_ms: u64) -> Result<DurationSpec, &'static str> {
    if is_unlimited_timeout(worker) {
        return Ok(DurationSpec::Milliseconds { ms: 1_200_000 });
    }
    finite(duration_to_ms(worker).ok_or("invalid_timeout")? + grace_ms as f64)
}

pub fn resolve_composite_wait_budget_ms(
    worker: &Value,
    wait_override: Option<DurationSpec>,
    grace_ms: u64,
) -> Result<DurationSpec, &'static str> {
    if let Some(explicit) = wait_override {
        return Ok(explicit);
    }
    if is_unlimited_timeout(worker) {
        return Ok(DurationSpec::Infinite);
    }
    resolve_wait_budget_ms(worker, grace_ms)
}

/// `null` means omitted, not an explicit `none`.
pub fn budget(kind: Budget, raw: &Value) -> Result<DurationSpec, &'static str> {
    let execution = match kind {
        Budget::Ask => parse_finite_timeout(raw, "2m", MAX_BACKGROUND_MS)?,
        Budget::Flow => parse_finite_timeout(raw, "120m", MAX_BACKGROUND_MS)?,
        Budget::Send => parse_valid_send_timeout(raw, "none")?,
        Budget::Wait | Budget::McpWait => {
            if raw.is_null() || raw == "" {
                return finite(if kind == Budget::Wait {
                    100_000.
                } else {
                    1_200_000.
                });
            }
            return finite(duration_to_ms(raw).ok_or("invalid_wait_timeout")?);
        }
    };
    resolve_send_budget_ms(&execution.into())
}
