use super::json::{Json, whitespace};

fn word(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

fn attempt(text: &str) -> Option<u64> {
    let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
    for (i, m) in text.match_indices("(attempt") {
        let rest = &text[i + m.len()..];
        let n = rest.trim_start_matches(whitespace);
        if n.len() < rest.len() && digits(n) > 0 {
            return n[..digits(n)].parse().ok();
        }
    }
    for (i, c) in text.bytes().enumerate() {
        if !c.is_ascii_digit() || (i > 0 && word(text.as_bytes()[i - 1])) {
            continue;
        }
        let rest = &text[i..];
        let len = digits(rest);
        if len > 3 {
            continue;
        }
        let Some(max) = rest[len..].trim_start_matches(whitespace).strip_prefix('/') else {
            continue;
        };
        let max = max.trim_start_matches(whitespace);
        let end = digits(max);
        if !(1..=3).contains(&end) || max.as_bytes().get(end).is_some_and(|&c| word(c)) {
            continue;
        }
        let n = rest[..len].parse().ok()?;
        return (n <= max[..end].parse::<u64>().ok()?).then_some(n);
    }
    None
}

pub(super) fn reconnect(e: &Json<'_>, previous: u64) -> Option<u64> {
    let kind = e.get("type").text();
    let status = e.get("status").text();
    let explicit = matches!(e.get("retryable"), Json::Bool(true))
        || ["reconnecting", "retry", "reconnect", "retrying"]
            .iter()
            .any(|k| kind.eq_ignore_ascii_case(k))
        || status.eq_ignore_ascii_case("reconnecting")
        || status.eq_ignore_ascii_case("retrying");
    if !explicit
        && !["error", "status", "system"]
            .iter()
            .any(|k| kind.eq_ignore_ascii_case(k))
    {
        return None;
    }
    let msg = ["message", "error", "detail", "data", "text", "reason"]
        .iter()
        .find_map(|k| {
            let v = e.get(k);
            v.as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| v.get("message").as_str())
        })
        .unwrap_or("")
        .to_ascii_lowercase();
    if !explicit
        && ![
            "reconnect",
            "retry",
            "overloaded",
            "rate limit",
            "429",
            "502",
            "503",
            "529",
            "econnreset",
            "etimedout",
            "socket hang up",
            "temporarily unavailable",
            "stream disconnected",
        ]
        .iter()
        .any(|s| msg.contains(s))
    {
        return None;
    }
    let numeric = ["attempt", "retry_attempt", "retryCount", "retry_count"]
        .iter()
        .find_map(|k| {
            let v = e.get(k);
            let n = match v {
                Json::Bool(true) => 1.,
                Json::Num(n) => *n,
                Json::Str(_) | Json::Array(_) => {
                    let raw = v.js();
                    let s = raw.trim_matches(whitespace);
                    match s.get(..2) {
                        Some("0x" | "0X") => u64::from_str_radix(&s[2..], 16).ok()? as f64,
                        Some("0o" | "0O") => u64::from_str_radix(&s[2..], 8).ok()? as f64,
                        Some("0b" | "0B") => u64::from_str_radix(&s[2..], 2).ok()? as f64,
                        _ => s.parse().ok()?,
                    }
                }
                _ => return None,
            };
            (n.is_finite() && n > 0.).then_some(n as u64)
        });
    Some(
        numeric
            .or_else(|| attempt(&msg))
            .filter(|&n| n > 0)
            .unwrap_or_else(|| previous.saturating_add(1)),
    )
}
