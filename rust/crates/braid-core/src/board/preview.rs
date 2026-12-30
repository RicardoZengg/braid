//! Text budgets use either UTF-8 bytes (handoff) or JSON string bytes (observation.excerpt).
use std::borrow::Cow;

pub(super) fn excerpt(s: &str, limit: usize, tail: bool) -> &str {
    let mut left = limit.saturating_sub(2);
    let mut fits = |c: char| {
        let len = match c {
            '"' | '\\' | '\n' | '\r' | '\t' | '\u{8}' | '\u{c}' => 2,
            '\0'..='\x1f' => 6,
            _ => c.len_utf8(),
        };
        if left < len {
            false
        } else {
            left -= len;
            true
        }
    };
    if tail {
        for (i, c) in s.char_indices().rev() {
            if !fits(c) {
                return &s[i + c.len_utf8()..];
            }
        }
    } else {
        for (i, c) in s.char_indices() {
            if !fits(c) {
                return &s[..i];
            }
        }
    }
    s
}

pub(super) fn clip(s: &str, limit: usize) -> String {
    if s.len() <= limit {
        return s.to_owned();
    }
    let ellipsis = if limit > 3 { "…" } else { "" };
    let end = s.floor_char_boundary(limit - ellipsis.len());
    if end == 0 {
        String::new()
    } else {
        format!("{}{ellipsis}", &s[..end])
    }
}

pub(super) fn split_prompt(raw: &str) -> (&str, &str) {
    let raw = raw.trim();
    if raw.starts_with("[braid delegation context]") {
        for sep in ["\n\n[Task]\n", "\r\n\r\n[Task]\r\n"] {
            if let Some((env, body)) = raw.split_once(sep) {
                return (body.trim(), env.trim());
            }
        }
    }
    if raw.starts_with("[braid follow-up |")
        && let Some(i) = raw.find(']')
    {
        return (raw[i + 1..].trim(), &raw[..=i]);
    }
    for sep in ["\n## Task\n", "\n## Task\r\n"] {
        if let Some((env, body)) = raw.split_once(sep)
            && env.encode_utf16().count() + 1 < 600
        {
            return (body.trim(), env.trim());
        }
    }
    (raw, "")
}

pub(super) fn strip_footer(raw: &str, warning: bool) -> &str {
    for (i, _) in raw.match_indices("---") {
        if i != 0 && !raw[..i].ends_with('\n') {
            continue;
        }
        let rest = raw[i + 3..].trim_start_matches('\r');
        if let Some(r) = rest.strip_prefix('\n')
            && (r.starts_with("[braid workspace delta]")
                || r.starts_with("[braid verification:")
                || r.starts_with("[braid flow profile:")
                || (warning && r.starts_with("[braid warning]")))
        {
            return raw[..i].trim();
        }
    }
    raw.trim()
}

fn plain_line(mut line: &str) -> &str {
    line = line.trim();
    if line.starts_with("```")
        || line.starts_with("~~~")
        || (line.len() >= 3
            && ['-', '_', '*']
                .iter()
                .any(|&c| line.trim_matches(c).is_empty()))
    {
        return "";
    }
    loop {
        if let Some(rest) = line.strip_prefix('>') {
            line = rest.trim_start();
            continue;
        }
        let hashes = line.trim_start_matches('#');
        let nums = line.trim_start_matches(|c: char| c.is_ascii_digit());
        let rest = if (1..=6).contains(&(line.len() - hashes.len())) {
            Some(hashes)
        } else if nums.len() < line.len() {
            nums.strip_prefix(['.', ')'])
        } else {
            line.strip_prefix(['-', '*', '•'])
        };
        if let Some(s) = rest
            && s.starts_with(char::is_whitespace)
        {
            line = s.trim_start();
        } else {
            break;
        }
    }
    for marker in ["[ ]", "[x]", "[X]"] {
        if let Some(rest) = line.strip_prefix(marker)
            && rest.starts_with(char::is_whitespace)
        {
            return rest.trim_start();
        }
    }
    line
}

pub(super) fn plain(raw: &str) -> String {
    let mut raw = raw;
    let mut s = String::new();
    while let Some((prefix, comment)) = raw.split_once("<!--") {
        s.push_str(prefix);
        s.push(' ');
        raw = comment.split_once("-->").map_or("", |(_, tail)| tail);
    }
    s.push_str(raw);
    let joined = s.lines().map(plain_line).collect::<Vec<_>>().join(" ");
    let mut rest = joined.as_str();
    let mut out = String::new();
    while let Some((prefix, tail)) = rest.split_once('[') {
        out.push_str(prefix);
        if let Some((label, url)) = tail.split_once("](")
            && !label.contains(']')
            && let Some((_, after)) = url.split_once(')')
        {
            out.push_str(label);
            rest = after;
        } else {
            out.push('[');
            rest = tail;
        }
    }
    out.push_str(rest);
    out = out.replace('`', "");
    for delim in ["**", "__"] {
        let mut rest = out.as_str();
        let mut next = String::new();
        while let Some((prefix, tail)) = rest.split_once(delim)
            && let Some((body, after)) = tail.split_once(delim)
        {
            next.push_str(prefix);
            next.push_str(body);
            rest = after;
        }
        next.push_str(rest);
        out = next;
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn word(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_'
}

fn credential(s: &str) -> Option<(usize, &'static str)> {
    let b = s.as_bytes();
    let (start, min, extra, tag): (usize, usize, &[u8], _) = match b {
        [b'g', b'h', b'p' | b'o' | b'u' | b's' | b'r', b'_', ..] => (4, 20, b"", "GITHUB_TOKEN"),
        _ if s.starts_with("github_pat_") => (11, 22, b"_", "GITHUB_TOKEN"),
        _ if s.starts_with("AKIA") => (4, 16, b"", "AWS_ACCESS_KEY"),
        _ if s.starts_with("AIza") => (4, 35, b"_-", "GOOGLE_API_KEY"),
        [b'x', b'o', b'x', b'b' | b'a' | b'p' | b'r' | b's', b'-', ..] => {
            (5, 16, b"-", "SLACK_TOKEN")
        }
        _ if s.starts_with("sk-") => (3, 20, b"_-", "API_KEY"),
        _ => return None,
    };
    let fixed = matches!(tag, "AWS_ACCESS_KEY" | "GOOGLE_API_KEY");
    let mut end = start
        + b[start..]
            .iter()
            .take(if fixed { min } else { usize::MAX })
            .take_while(|c| c.is_ascii_alphanumeric() || extra.contains(c))
            .count();
    if tag == "AWS_ACCESS_KEY" && b[start..end].iter().any(u8::is_ascii_lowercase) {
        return None;
    }
    while end >= start + min {
        if word(b[end - 1]) != b.get(end).is_some_and(|&v| word(v)) {
            return Some((end, tag));
        }
        if fixed {
            break;
        }
        end -= 1;
    }
    None
}

fn private_block(s: &str) -> Option<usize> {
    fn label(s: &str) -> Option<&str> {
        let (kind, tail) = s.split_once("PRIVATE KEY-----")?;
        kind.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b' ')
            .then_some(tail)
    }
    let rest = label(s.strip_prefix("-----BEGIN ")?)?;
    rest.match_indices("-----END ")
        .find_map(|(i, p)| label(&rest[i + p.len()..]).map(|tail| s.len() - tail.len()))
}

fn header(s: &str) -> Option<(usize, usize)> {
    if !s.get(..13)?.eq_ignore_ascii_case("authorization") {
        return None;
    }
    let r = s[13..].trim_start().strip_prefix(':')?.trim_start();
    if !r.get(..6)?.eq_ignore_ascii_case("bearer") || !r[6..].starts_with(char::is_whitespace) {
        return None;
    }
    let r = r[6..].trim_start();
    let n = r
        .bytes()
        .take_while(|&b| word(b) || b".~+/=-".contains(&b))
        .count();
    (n >= 16).then_some((s.len() - r.len(), n))
}

// The timeline preview is capped at 320 characters and also masks command arguments.
// Exports need the entire string, typed markers and a match count before any clipping.
pub(super) fn redact(s: &str, count: &mut usize) -> String {
    let mut out = String::new();
    let mut from = 0;
    for (i, c) in s.char_indices() {
        if i < from {
            continue;
        }
        let rest = &s[i..];
        let (offset, n, tag) = if c == '-'
            && let Some(n) = private_block(rest)
        {
            (0, n, "PEM_PRIVATE_KEY")
        } else if i > 0 && word(s.as_bytes()[i - 1]) {
            continue;
        } else if let Some((n, tag)) = credential(rest) {
            (0, n, tag)
        } else if let Some((offset, n)) = header(rest) {
            (offset, n, "BEARER_TOKEN")
        } else {
            continue;
        };
        out.push_str(&s[from..i + offset]);
        out.push_str("[REDACTED:");
        out.push_str(tag);
        out.push(']');
        *count += 1;
        from = i + offset + n;
    }
    out.push_str(&s[from..]);
    out
}

pub(super) fn clean(s: &str) -> String {
    redact(s, &mut 0)
}

pub(super) fn activity(s: &str) -> String {
    let s = clean(s);
    s.split('\n')
        .map(|line| {
            for (i, _) in line.char_indices() {
                if i > 0 && word(line.as_bytes()[i - 1]) {
                    continue;
                }
                for name in [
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
                ] {
                    if !line[i..]
                        .get(..name.len())
                        .is_some_and(|p| p.eq_ignore_ascii_case(name))
                    {
                        continue;
                    }
                    let rest = line[i + name.len()..].trim_start_matches(['\'', '"']);
                    let tail = rest
                        .trim_start()
                        .strip_prefix(['=', ':'])
                        .map(str::trim_start)
                        .or_else(|| {
                            rest.starts_with(char::is_whitespace)
                                .then(|| rest.trim_start())
                        });
                    if let Some(t) = tail {
                        return Cow::Owned(format!("{}[REDACTED]", &line[..line.len() - t.len()]));
                    }
                }
            }
            Cow::Borrowed(line)
        })
        .collect::<Vec<_>>()
        .join("\n")
}
