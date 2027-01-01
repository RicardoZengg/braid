//! The worker's declarative subset (braid-runtime/worker/flow.rs). Keep key order:
//! the stage definition hash covers schema and pool order, unlike serde_json::Value.
use braid_core::flow::FlowResult;
use serde_json::Value;
use std::collections::HashSet;

const INVALID: &str = "invalid or unsupported declarative YAML";

fn split(s: &str, delimiter: char) -> Option<(&str, &str)> {
    let mut quote = None;
    let mut escaped = false;
    let mut depth = 0usize;
    for (i, c) in s.char_indices() {
        if escaped {
            escaped = false;
        } else if let Some(q) = quote {
            if c == q {
                quote = None;
            } else if q == '"' && c == '\\' {
                escaped = true;
            }
        } else if c == delimiter && depth == 0 {
            if c != '#' || i == 0 || s[..i].ends_with(char::is_whitespace) {
                return Some((&s[..i], &s[i + 1..]));
            }
        } else if matches!(c, '\'' | '"') && (i == 0 || s[..i].ends_with([' ', '[', '{', ','])) {
            quote = Some(c);
        } else if matches!(c, '{' | '[') {
            depth += 1;
        } else if matches!(c, '}' | ']') {
            depth = depth.saturating_sub(1);
        }
    }
    None
}

fn scalar(raw: &str, depth: usize) -> FlowResult<String> {
    let s = raw.trim();
    if depth > 64 || s.starts_with(['!', '*', '&', '|', '>']) {
        return Err(INVALID);
    }
    if s.starts_with(['[', '{']) {
        let map = s.starts_with('{');
        let mut rest = s[1..]
            .strip_suffix(if map { '}' } else { ']' })
            .ok_or(INVALID)?;
        let mut items = vec![];
        while !rest.trim().is_empty() {
            let (item, next) = split(rest, ',').unwrap_or((rest, ""));
            rest = next;
            items.push(if map {
                let (k, v) = split(item, ':').ok_or(INVALID)?;
                format!("{}:{}", scalar(k, depth + 1)?, scalar(v, depth + 1)?)
            } else {
                scalar(item, depth + 1)?
            });
        }
        let body = items.join(",");
        return Ok(if map {
            format!("{{{body}}}")
        } else {
            format!("[{body}]")
        });
    }
    if let Some(rest) = s.strip_prefix('\'') {
        return Ok(
            Value::from(rest.strip_suffix('\'').ok_or(INVALID)?.replace("''", "'")).to_string(),
        );
    }
    if s.starts_with('"') || serde_json::from_str::<Value>(s).is_ok() {
        return Ok(s.into());
    }
    Ok(match s.to_ascii_lowercase().as_str() {
        "" | "null" | "~" => "null".into(),
        "true" | "false" => s.to_ascii_lowercase(),
        _ => Value::from(s).to_string(),
    })
}

fn block(lines: &mut &[(usize, String)], depth: usize) -> FlowResult<String> {
    if depth > 64 {
        return Err(INVALID);
    }
    let (indent, first) = lines.first().ok_or(INVALID)?;
    let sequence = first == "-";
    let mut fields = HashSet::new();
    let mut items = vec![];
    while let Some((n, s)) = lines.first() {
        if n != indent || sequence != (s == "-") {
            break;
        }
        *lines = &lines[1..];
        let (key, raw) = if sequence {
            (String::new(), "")
        } else if let Some((key, value)) =
            split(s, ':').filter(|(_, v)| v.is_empty() || v.starts_with(' '))
        {
            let key = scalar(key, depth)?;
            if !key.starts_with('"') || !fields.insert(key.clone()) {
                return Err(INVALID);
            }
            (format!("{key}:"), value.trim())
        } else if items.is_empty() {
            return scalar(s, depth);
        } else {
            return Err(INVALID);
        };
        let value = if raw.is_empty()
            && lines
                .first()
                .is_some_and(|(i, t)| i > indent || (!sequence && i == indent && t == "-"))
        {
            block(lines, depth + 1)?
        } else {
            scalar(raw, depth)?
        };
        items.push(key + &value);
    }
    let body = items.join(",");
    Ok(if sequence {
        format!("[{body}]")
    } else {
        format!("{{{body}}}")
    })
}

pub(super) fn to_json(source: &str) -> FlowResult<String> {
    let mut lines = vec![];
    let mut input = source.lines().peekable();
    while let Some(line) = input.next() {
        let mut indent = line.len() - line.trim_start_matches(' ').len();
        let raw = &line[indent..];
        if raw.starts_with('\t') {
            return Err(INVALID);
        }
        let mut s = split(raw, '#').map_or(raw, |(s, _)| s).trim_end();
        if s.is_empty() || (s == "---" && lines.is_empty()) || s == "..." {
            continue;
        }
        if let Some(body) = s.strip_prefix("- ") {
            lines.push((indent, "-".to_owned()));
            let value = body.trim_start();
            indent += s.len() - value.len();
            s = value;
        }
        if let Some((k, marker)) = split(s, ':')
            && matches!(marker.trim(), "|" | "|-" | ">" | ">-")
        {
            let mut block = vec![];
            let mut margin = None;
            while let Some(&next) = input.peek() {
                let width = next.len() - next.trim_start_matches(' ').len();
                if !next.trim().is_empty() && width <= indent {
                    break;
                }
                input.next();
                block.push(if next.trim().is_empty() {
                    ""
                } else {
                    let start = *margin.get_or_insert(width);
                    if width < start {
                        return Err(INVALID);
                    }
                    &next[start..]
                });
            }
            let mut body = block.join(if marker.contains('>') { " " } else { "\n" });
            if !marker.ends_with('-') {
                body.push('\n');
            }
            lines.push((indent, format!("{k}: {}", Value::from(body))));
        } else {
            lines.push((indent, s.to_owned()));
        }
    }
    let mut rest = lines.as_slice();
    let ordered = block(&mut rest, 0)?;
    if !rest.is_empty() {
        return Err(INVALID);
    }
    Ok(ordered)
}
