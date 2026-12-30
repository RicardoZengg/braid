//! Read-only projections. All clocks, process probes and file contents belong to the caller.
pub mod delivery;
mod digest;
pub mod index;
mod preview;
mod projection;
mod threads;
pub mod usage;

use serde_json::Value;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn seq(v: &Value) -> u64 {
    v["execution_seq"].as_u64().unwrap_or(1)
}

fn current<'a>(job: &Value, v: &'a Value) -> &'a Value {
    if seq(&job["workflow"]) == seq(v) {
        v
    } else {
        &Value::Null
    }
}

fn terminal(status: &str) -> bool {
    matches!(
        status,
        "done" | "canceled" | "error" | "crashed" | "attention"
    )
}

fn result<'a>(row: &'a Value, status: &str) -> Option<&'a str> {
    let job = &row["job"];
    let wf = &job["workflow"];
    let meta = current(job, &row["final"]);
    if !present(wf)
        || (terminal(status)
            && (meta["status"] == status || (seq(wf) == 1 && row.get("final").is_none())))
    {
        row["result"].as_str()
    } else {
        None
    }
}

fn present(v: &Value) -> bool {
    !v.is_null() && v != false && v != "" && v.as_f64() != Some(0.)
}

fn first<'a>(values: &[&'a Value]) -> &'a Value {
    values
        .iter()
        .copied()
        .find(|v| present(v))
        .unwrap_or(&Value::Null)
}

fn pick(v: &Value, fields: &str) -> Value {
    fields
        .split_whitespace()
        .filter_map(|key| v.get(key).map(|value| (key.to_owned(), value.clone())))
        .collect::<serde_json::Map<_, _>>()
        .into()
}

fn merge(v: &mut Value, other: Value) {
    if let Value::Object(map) = other {
        v.as_object_mut().unwrap().extend(map);
    }
}

fn optional(s: &str) -> Value {
    if s.is_empty() {
        Value::Null
    } else {
        Value::String(s.into())
    }
}

// Stored dates are ISO 8601. Never use the machine's current date or local time zone.
fn millis(raw: &str) -> Option<i64> {
    fn digits(s: &str, len: usize) -> Option<i64> {
        (s.len() == len && s.bytes().all(|b| b.is_ascii_digit())).then(|| s.parse().ok())?
    }
    let s = raw.trim().trim_end_matches(['Z', 'z']);
    let (date, clock) = s.split_once(['T', 't', ' ']).unwrap_or((s, "00:00"));
    let mut d = date.split('-');
    let year = digits(d.next()?, 4)?;
    let month = digits(d.next()?, 2)?;
    let day = digits(d.next()?, 2)?;
    if d.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = year - i64::from(month <= 2);
    let m = (month + 9) % 12;
    let days =
        365 * y + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) + (153 * m + 2) / 5 + day
            - 719469;
    let mut offset = 0;
    let mut clock = clock;
    if let Some(i) = clock.find(['+', '-']) {
        let zone = &clock[i + 1..];
        let h = digits(zone.get(..2)?, 2)?;
        let min = digits(zone[2..].trim_start_matches(':'), 2)?;
        if h >= 24 || min >= 60 {
            return None;
        }
        offset = (h * 60 + min) * if clock.as_bytes()[i] == b'+' { 1 } else { -1 };
        clock = &clock[..i];
    }
    let mut t = clock.split(':');
    let h = digits(t.next()?, 2)?;
    let min = digits(t.next()?, 2)?;
    let sec = t.next().unwrap_or("00");
    let (sec, frac) = sec.split_once('.').unwrap_or((sec, "0"));
    let sec = digits(sec, 2)?;
    if t.next().is_some() || frac.is_empty() || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = frac.len().min(3);
    let ms = digits(&frac[..n], n)? * 10_i64.pow(3 - n as u32);
    if h > 24 || min >= 60 || sec >= 60 || (h == 24 && min + sec + ms > 0) {
        return None;
    }
    Some((((days * 24 + h) * 60 + min - offset) * 60 + sec) * 1000 + ms)
}
