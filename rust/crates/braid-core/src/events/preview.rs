//! Match guardrails.redactSensitiveText followed by observation.redactActivity.
//! Never clip a possible credential before checking its entire match.
use super::json::{Json, cap, whitespace};
use std::borrow::Cow;

const LIMIT: usize = 320;

fn word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn token(s: &str) -> Option<(usize, &'static str)> {
    let bytes = s.as_bytes();
    let (prefix, min, max, extra, tag): (usize, usize, usize, &[u8], _) = match bytes {
        [b'g', b'h', b'p' | b'o' | b'u' | b's' | b'r', b'_', ..] => {
            (4, 20, usize::MAX, b"", "GITHUB_TOKEN")
        }
        [b'g', ..] if s.starts_with("github_pat_") => (11, 22, usize::MAX, b"_", "GITHUB_TOKEN"),
        [b'A', ..] if s.starts_with("AKIA") => (4, 16, 16, b"", "AWS_ACCESS_KEY"),
        [b'A', ..] if s.starts_with("AIza") => (4, 35, 35, b"_-", "GOOGLE_API_KEY"),
        [b'x', b'o', b'x', b'b' | b'a' | b'p' | b'r' | b's', b'-', ..] => {
            (5, 16, usize::MAX, b"-", "SLACK_TOKEN")
        }
        [b's', b'k', b'-', ..] => (3, 20, usize::MAX, b"_-", "API_KEY"),
        _ => return None,
    };
    let mut end = prefix;
    while end - prefix < max
        && bytes
            .get(end)
            .is_some_and(|c| c.is_ascii_alphanumeric() || extra.contains(c))
    {
        if tag == "AWS_ACCESS_KEY" && bytes[end].is_ascii_lowercase() {
            return None;
        }
        end += 1;
    }
    while end >= prefix + min {
        if word(bytes[end - 1]) != bytes.get(end).is_some_and(|&c| word(c)) {
            return Some((end, tag));
        }
        if max != usize::MAX {
            break;
        }
        end -= 1;
    }
    None
}

fn pem_end(s: &str) -> Option<usize> {
    fn label(s: &str) -> Option<&str> {
        let (name, tail) = s.split_once("PRIVATE KEY-----")?;
        name.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ')
            .then_some(tail)
    }
    let body = label(s.strip_prefix("-----BEGIN ")?)?;
    body.match_indices("-----END ")
        .find_map(|(i, m)| label(&body[i + m.len()..]).map(|tail| s.len() - tail.len()))
}

// Multiline replacements must precede the line-based key/value rule.
fn redact_pem(s: &str) -> Cow<'_, str> {
    if !s.contains('-') {
        return Cow::Borrowed(s);
    }
    let mut out = String::new();
    let mut from = 0;
    for (i, _) in s.match_indices("-----BEGIN ") {
        if i >= from
            && let Some(end) = pem_end(&s[i..])
        {
            out.push_str(&s[from..i]);
            out.push_str("[REDACTED:PEM_PRIVATE_KEY]");
            from = i + end;
        }
    }
    if from == 0 {
        return Cow::Borrowed(s);
    }
    out.push_str(&s[from..]);
    Cow::Owned(out)
}

fn activity(s: &str) -> Option<(usize, usize)> {
    // /iu folds long s and Kelvin sign into the ASCII word alphabet.
    let keys: &[&str] = match s.as_bytes().first()?.to_ascii_lowercase() {
        b'a' => &[
            "api_key",
            "api-key",
            "apikey",
            "access_token",
            "access-token",
            "accesstoken",
            "authorization",
        ],
        b'p' => &["password"],
        b't' => &["token"],
        b's' | 0xc5 => &["secret"],
        _ => return None,
    };
    let rest = keys.iter().find_map(|k| {
        if let Some(prefix) = s.get(..k.len())
            && prefix.is_ascii()
        {
            return prefix.eq_ignore_ascii_case(k).then(|| &s[k.len()..]);
        }
        let mut chars = s.chars();
        for expected in k.chars() {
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
    let rest = rest.strip_prefix(['"', '\'']).unwrap_or(rest);
    let trimmed = rest.trim_start_matches(whitespace);
    let value = if let Some(v) = trimmed.strip_prefix(['=', ':']) {
        v.trim_start_matches(whitespace)
    } else if rest.len() != trimmed.len() {
        trimmed
    } else {
        return None;
    };
    let start = s.len() - value.len();
    Some((
        start,
        start
            + value
                .find(['\n', '\r', '\u{2028}', '\u{2029}'])
                .unwrap_or(value.len()),
    ))
}

fn redact(s: &str) -> Cow<'_, str> {
    let bytes = s.as_bytes();
    let mut i = 0;
    let mut from = 0;
    let mut out = String::new();
    let bound = if s.is_ascii() { LIMIT } else { LIMIT * 6 };
    while i < bytes.len() && out.len() + i - from < bound {
        let b = bytes[i];
        if !matches!(
            b.to_ascii_lowercase(),
            b'a' | b'g' | b'x' | b's' | b'p' | b't' | 0xc5
        ) || (i > 0 && word(bytes[i - 1]))
        {
            i += 1;
            continue;
        }
        if let Some((end, tag)) = token(&s[i..]) {
            out.push_str(&s[from..i]);
            out.push_str("[REDACTED:");
            out.push_str(tag);
            out.push(']');
            i += end;
        } else if !s[..i].ends_with(['ſ', 'K'])
            && let Some((start, end)) = activity(&s[i..])
        {
            out.push_str(&s[from..i + start]);
            out.push_str("[REDACTED]");
            i += end;
        } else {
            i += 1;
            continue;
        }
        from = i;
    }
    if from == 0 {
        return Cow::Borrowed(s);
    }
    out.push_str(&s[from..]);
    Cow::Owned(out)
}

pub(super) fn preview_text(text: &str) -> String {
    cap(&redact(&redact_pem(text)), LIMIT, false)
}

pub(super) fn preview(value: &Json<'_>) -> String {
    match value {
        Json::Null => String::new(),
        Json::Str(s) => preview_text(s),
        _ => preview_text(&value.stringify()),
    }
}
