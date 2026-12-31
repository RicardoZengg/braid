//! The structured-output subset used by both agent turns and staged tasks.
use super::*;

pub fn validate_definition(s: &Value) -> FlowResult<()> {
    if s.is_null() {
        return Ok(());
    }
    definition(s)
}
fn definition(s: &Value) -> FlowResult<()> {
    if s.is_boolean() {
        return Ok(());
    }
    for (k, v) in s.as_object().ok_or("invalid_schema")? {
        match k.as_str() {
            "properties" => {
                for child in v.as_object().ok_or("invalid_schema")?.values() {
                    definition(child)?;
                }
            }
            "items" | "additionalProperties" => definition(v)?,
            "type" | "const" | "enum" | "required" | "minItems" | "maxItems" | "minLength"
            | "maxLength" | "pattern" | "minimum" | "maximum" | "description" | "title"
            | "default" | "examples" | "$schema" | "$id" | "$comment" => (),
            _ => return Err("unsupported_schema_keyword"),
        }
    }
    Ok(())
}

pub fn parse(raw: &str, schema: &Value) -> FlowResult<Value> {
    let lower = raw.to_ascii_lowercase();
    let value = if let Some(i) = lower.rfind("<braid-json>") {
        let p = i + "<braid-json>".len();
        let n = lower[p..].find("</braid-json>").ok_or("missing_json")?;
        serde_json::from_str(&raw[p..p + n]).ok()
    } else {
        let blocks: Vec<_> = raw.split("```").collect();
        blocks
            .as_chunks::<2>()
            .0
            .iter()
            .rev()
            .find_map(|pair| {
                let (head, body) = pair[1].split_once('\n')?;
                (head.trim().is_empty() || head.trim().eq_ignore_ascii_case("json"))
                    .then(|| serde_json::from_str(body).ok())
                    .flatten()
            })
            .or_else(|| serde_json::from_str(raw).ok())
    }
    .ok_or("missing_json")?;
    validate_definition(schema)?;
    validate(&value, schema)?;
    Ok(value)
}

fn bounds(n: f64, s: &Value, min: &str, max: &str) -> FlowResult<()> {
    check(
        s[min].as_f64().is_none_or(|v| n >= v) && s[max].as_f64().is_none_or(|v| n <= v),
        "schema_bounds",
    )
}
fn validate(v: &Value, s: &Value) -> FlowResult<()> {
    check(s != false, "schema_disallowed")?;
    let matches = |kind: &Value| match text(kind) {
        "integer" => v.as_f64().is_some_and(|n| n.fract() == 0.),
        "number" => v.is_number(),
        "object" => v.is_object(),
        "string" => v.is_string(),
        "array" => v.is_array(),
        "null" => v.is_null(),
        "boolean" => v.is_boolean(),
        _ => false,
    };
    check(
        s["type"].is_null() || matches(&s["type"]) || list(&s["type"]).iter().any(matches),
        "schema_type",
    )?;
    check(
        s.get("const").is_none_or(|c| c == v) && s["enum"].as_array().is_none_or(|a| a.contains(v)),
        "schema_value",
    )?;
    if let Some(n) = v.as_f64() {
        bounds(n, s, "minimum", "maximum")?;
    }
    if let Some(string) = v.as_str() {
        bounds(
            string.encode_utf16().count() as f64,
            s,
            "minLength",
            "maxLength",
        )?;
        if let Some(p) = s["pattern"].as_str() {
            check(pattern(p, string)?, "schema_pattern")?;
        }
    }
    if let Some(items) = v.as_array() {
        bounds(items.len() as f64, s, "minItems", "maxItems")?;
        if let Some(child) = s.get("items") {
            for item in items {
                validate(item, child)?;
            }
        }
    }
    if let Some(map) = v.as_object() {
        check(
            list(&s["required"])
                .iter()
                .all(|k| map.contains_key(text(k))),
            "schema_required",
        )?;
        for (k, item) in map {
            if let Some(child) = s["properties"]
                .get(k)
                .or_else(|| s.get("additionalProperties"))
            {
                validate(item, child)?;
            }
        }
    }
    Ok(())
}

// Linear space, no exponential backtracking. Unsupported JS regex constructs fail closed.
fn pattern(p: &str, s: &str) -> FlowResult<bool> {
    let mut chars = p.chars().peekable();
    let anchored = chars.next_if_eq(&'^').is_some();
    let input: Vec<_> = s.chars().collect();
    let mut possible = vec![!anchored; input.len() + 1];
    possible[0] = true;
    while let Some(c) = chars.next() {
        if c == '$' && chars.peek().is_none() {
            return Ok(possible[input.len()]);
        }
        let mut ranges = vec![];
        let mut not = false;
        match c {
            '[' => {
                not = chars.next_if_eq(&'^').is_some();
                loop {
                    let lo = chars.next().ok_or("invalid_pattern")?;
                    if lo == ']' {
                        break;
                    }
                    check(lo != '\\', "unsupported_pattern")?;
                    if chars.next_if_eq(&'-').is_some() {
                        let hi = chars.next().ok_or("invalid_pattern")?;
                        if hi == ']' {
                            ranges.extend([(lo, lo), ('-', '-')]);
                            break;
                        }
                        check(lo <= hi, "invalid_pattern")?;
                        ranges.push((lo, hi));
                    } else {
                        ranges.push((lo, lo));
                    }
                }
            }
            '\\' => match chars.next().ok_or("invalid_pattern")? {
                'd' => ranges.push(('0', '9')),
                'w' => ranges.extend([('a', 'z'), ('A', 'Z'), ('0', '9'), ('_', '_')]),
                's' => ranges.extend([('\t', '\r'), (' ', ' ')]),
                x if x.is_ascii_alphanumeric() => return Err("unsupported_pattern"),
                x => ranges.push((x, x)),
            },
            '.' => {
                not = true;
                ranges.extend([('\n', '\n'), ('\r', '\r'), ('\u{2028}', '\u{2029}')]);
            }
            '(' | ')' | '|' | '{' | '}' | '*' | '+' | '?' | '^' | '$' => {
                return Err("unsupported_pattern");
            }
            x => ranges.push((x, x)),
        }
        let (min, max) = match chars.next_if(|q| "?+*{".contains(*q)) {
            Some('?') => (0, 1),
            Some('*') => (0, usize::MAX),
            Some('+') => (1, usize::MAX),
            Some('{') => {
                let body: String = std::iter::from_fn(|| chars.next_if(|c| *c != '}')).collect();
                check(chars.next() == Some('}'), "invalid_pattern")?;
                let (lo, hi) = body.split_once(',').unwrap_or((&body, &body));
                let min = lo.parse().map_err(|_| "invalid_pattern")?;
                let max = if hi.is_empty() {
                    usize::MAX
                } else {
                    hi.parse().map_err(|_| "invalid_pattern")?
                };
                check(min <= max, "invalid_pattern")?;
                (min, max)
            }
            _ => (1, 1),
        };
        let mut next = vec![false; possible.len()];
        let mut latest = None;
        let mut start = 0;
        for i in 0..possible.len() {
            if i > 0 && ranges.iter().any(|&(a, b)| (a..=b).contains(&input[i - 1])) == not {
                start = i;
            }
            if i >= min && possible[i - min] {
                latest = Some(i - min);
            }
            next[i] = latest.is_some_and(|j| j >= start && i - j <= max);
        }
        possible = next;
    }
    Ok(possible.contains(&true))
}

pub fn instruct(prompt: &str, s: &Value) -> String {
    if s.is_null() {
        return prompt.into();
    }
    format!(
        "{prompt}\n\n[Structured Output Contract]\nConclude your response with a valid JSON value wrapped inside <braid-json> and </braid-json> tags that strictly conforms to this JSON Schema:\n{s}"
    )
}
pub fn repair_prompt(s: &Value, error: &str) -> String {
    format!(
        "Your previous response did not include valid structured JSON ({error}).\nReply ONLY with <braid-json>...</braid-json> conforming to:\n{s}"
    )
}
