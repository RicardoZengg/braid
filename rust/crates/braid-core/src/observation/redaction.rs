//! guardrails.mjs counts each rule on the original input, but replaces in rule order.
use serde_json::{Value, json};
use std::borrow::Cow;

const RULES: [&str; 7] = [
    "pem_private_key",
    "github_token",
    "aws_access_key",
    "google_api_key",
    "slack_token",
    "api_key",
    "bearer_token",
];

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn pem_label(s: &str) -> Option<&str> {
    let (label, rest) = s.split_once("PRIVATE KEY-----")?;
    label
        .bytes()
        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ')
        .then_some(rest)
}

fn prefix<'a>(s: &'a str, key: &str) -> Option<&'a str> {
    s.get(..key.len())?
        .eq_ignore_ascii_case(key)
        .then(|| &s[key.len()..])
}

// Offsets of the part to mask, relative to the possible match start.
fn spans(s: &str, kind: &str) -> Option<(usize, usize)> {
    if kind == "pem_private_key" {
        let body = pem_label(s.strip_prefix("-----BEGIN ")?)?;
        return body.match_indices("-----END ").find_map(|(i, m)| {
            pem_label(&body[i + m.len()..]).map(|tail| (0, s.len() - tail.len()))
        });
    }
    if kind == "bearer_token" {
        let r = prefix(s, "authorization")?
            .trim_start()
            .strip_prefix(':')?
            .trim_start();
        let rest = prefix(r, "bearer")?;
        let value = rest.trim_start();
        if value.len() == rest.len() {
            return None;
        }
        let n = value
            .bytes()
            .take_while(|b| word(*b) || b".~+/=-".contains(b))
            .count();
        let i = s.len() - value.len();
        return (n >= 16).then_some((i, i + n));
    }
    let bytes = s.as_bytes();
    let (start, min, fixed, extra): (_, _, _, &[u8]) = match (kind, bytes) {
        ("github_token", [b'g', b'h', b'p' | b'o' | b'u' | b's' | b'r', b'_', ..]) => {
            (4, 20, false, b"")
        }
        ("github_token", _) if s.starts_with("github_pat_") => (11, 22, false, b"_"),
        ("aws_access_key", _) if s.starts_with("AKIA") => (4, 16, true, b""),
        ("google_api_key", _) if s.starts_with("AIza") => (4, 35, true, b"_-"),
        ("slack_token", [b'x', b'o', b'x', b'b' | b'a' | b'p' | b'r' | b's', b'-', ..]) => {
            (5, 16, false, b"-")
        }
        ("api_key", _) if s.starts_with("sk-") => (3, 20, false, b"_-"),
        _ => return None,
    };
    let mut end = start;
    while let Some(&b) = bytes.get(end) {
        if (fixed && end == start + min)
            || (!b.is_ascii_alphanumeric() && !extra.contains(&b))
            || (kind == "aws_access_key" && b.is_ascii_lowercase())
        {
            break;
        }
        end += 1;
    }
    while end >= start + min {
        if word(bytes[end - 1]) != bytes.get(end).is_some_and(|&b| word(b)) {
            return Some((0, end));
        }
        if fixed {
            break;
        }
        end -= 1;
    }
    None
}

fn activity(s: &str) -> Option<(usize, usize)> {
    let keys = [
        "api_key",
        "api-key",
        "apikey",
        "access_token",
        "access-token",
        "accesstoken",
        "token",
        "password",
        "secret",
        "authorization",
    ];
    let r = keys.iter().find_map(|key| {
        let mut chars = s.chars();
        for expected in key.chars() {
            let c = match chars.next()? {
                'ſ' => 's',
                'K' => 'k',
                c => c.to_ascii_lowercase(),
            };
            if c != expected {
                return None;
            }
        }
        Some(chars.as_str())
    })?;
    let r = r.strip_prefix(['\'', '"']).unwrap_or(r);
    let t = r.trim_start();
    let value = if let Some(v) = t.strip_prefix([':', '=']) {
        v.trim_start()
    } else if t.len() < r.len() {
        t
    } else {
        return None;
    };
    let i = s.len() - value.len();
    Some((
        i,
        i + value
            .find(['\n', '\r', '\u{2028}', '\u{2029}'])
            .unwrap_or(value.len()),
    ))
}

fn matches<'a>(s: &'a str, kind: &'a str) -> impl Iterator<Item = (usize, usize)> + 'a {
    let mut next = 0;
    s.char_indices().filter_map(move |(i, _)| {
        if i < next || (kind != "pem_private_key" && i > 0 && word(s.as_bytes()[i - 1])) {
            return None;
        }
        let (a, b) = if kind == "activity" {
            if s[..i].ends_with(['ſ', 'K']) {
                return None;
            }
            activity(&s[i..])?
        } else {
            spans(&s[i..], kind)?
        };
        next = i + b;
        Some((i + a, next))
    })
}

pub(super) fn detection(s: &str) -> Value {
    let mut count = 0;
    let mut types = Vec::new();
    for kind in RULES {
        let n = matches(s, kind).count();
        if n > 0 {
            types.push(kind);
            count += n;
        }
    }
    json!({"detected_count":count,"types":types,"has_secrets":count>0})
}

pub(super) fn redact(s: &str, activity: bool) -> String {
    let mut result = Cow::Borrowed(s);
    for kind in RULES.into_iter().chain(activity.then_some("activity")) {
        let mut out = String::new();
        let mut start = 0;
        for (a, b) in matches(&result, kind) {
            out.push_str(&result[start..a]);
            out.push_str("[REDACTED");
            if kind != "activity" {
                out.push(':');
                out.push_str(&kind.to_uppercase());
            }
            out.push(']');
            start = b;
        }
        if start > 0 {
            out.push_str(&result[start..]);
            result = Cow::Owned(out);
        }
    }
    result.into_owned()
}
