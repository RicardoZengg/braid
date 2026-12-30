use super::{EffectiveConfig, permission, registry};
use crate::{
    ErrorCategory::InvalidInput,
    reader::{ReadResult, error},
};
use serde_json::{Value, json};

pub fn normalize_host_id(input: &str) -> Option<String> {
    let id = input.trim().to_lowercase();
    if id.is_empty() {
        return None;
    }
    if id == "__cli__" {
        return Some("cli".into());
    }
    for (name, host) in registry()["hosts"].as_object().unwrap() {
        if host["aliases"].as_array().unwrap().iter().any(|v| v == &id) {
            return Some(name.clone());
        }
    }
    Some(id)
}

pub fn effective_permissions<'a>(
    config: &'a Value,
    id: &str,
    restricted: bool,
    unrestricted: bool,
) -> &'a str {
    if restricted {
        return "restricted";
    }
    if unrestricted {
        return "unrestricted";
    }
    [
        &config["defaults"][id]["permissions"],
        &config["permissions"],
    ]
    .into_iter()
    .find(|v| permission(v))
    .and_then(Value::as_str)
    .unwrap_or("unrestricted")
}

pub fn effective_readonly(config: &Value, prior: Option<&Value>, requested: Option<bool>) -> bool {
    requested.unwrap_or_else(|| {
        prior.map_or(config["defaultReadonly"] == true, |p| p["readonly"] == true)
    })
}

/// Store existence is host evidence, not inferred from user-supplied conversation paths.
pub fn resolve_dsh_session_isolation(
    config: &Value,
    pinned: Option<bool>,
    isolated: bool,
    legacy: bool,
    env_disabled: bool,
) -> ReadResult<bool> {
    if let Some(v) = pinned {
        return Ok(v);
    }
    match (isolated, legacy) {
        (true, true) => Err(error(InvalidInput)),
        (true, false) => Ok(true),
        (false, true) => Ok(false),
        _ => Ok(!env_disabled && config["defaults"]["dsh"]["isolateSessions"] != false),
    }
}

fn string(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

fn executable(facts: &Value, path: &str) -> bool {
    facts["executable"]
        .as_array()
        .is_some_and(|a| a.iter().any(|p| p == path))
}

/// PATH and fallback lists are in host search order, including platform extensions.
pub fn resolve_target_binary<'a>(id: &str, facts: &'a Value) -> Option<&'a str> {
    if registry()["agents"][id].is_null() {
        return None;
    }
    if let Some(env) = string(&facts["env"]) {
        return Some(env);
    }
    let paths = |k: &str| facts[k].as_array().into_iter().flatten().filter_map(string);
    paths("path")
        .chain(string(&facts["pinned"]))
        .chain(paths("fallback"))
        .find(|p| executable(facts, p))
}

pub fn discover_target(id: &str, facts: &Value) -> ReadResult<Value> {
    let phase = &registry()["agents"][id]["binary"]["phase"];
    if phase.is_null() {
        return Err(error(InvalidInput));
    }
    let binary = resolve_target_binary(id, facts).filter(|p| executable(facts, p));
    Ok(
        json!({"id":id,"phase":phase,"driverReady":phase==1,"installed":binary.is_some(),
        "binary":binary,"version":binary.map(|_|&facts["version"])}),
    )
}

fn suffix(s: &str) -> Option<(&str, &str)> {
    let (base, end) = s.rsplit_once('-')?;
    matches!(
        end.to_ascii_lowercase().as_str(),
        "low" | "medium" | "high" | "xhigh"
    )
    .then_some((base, end))
}

fn agy_family(s: &str) -> bool {
    let s = s.to_ascii_lowercase();
    s.strip_prefix("gemini-")
        .is_some_and(|v| v.as_bytes().first().is_some_and(u8::is_ascii_digit))
        || ["claude-opus-", "claude-sonnet-", "claude-haiku-"]
            .iter()
            .any(|p| s.starts_with(p))
}

fn xhigh(s: &str) -> bool {
    let s = s.to_ascii_lowercase();
    s.starts_with("gemini-")
        && !matches!(
            s.as_str(),
            "gemini-4-carbon"
                | "gemini-4-argon"
                | "gemini-3.8-flash"
                | "gemini-3.7-flash"
                | "gemini-3.6-flash"
                | "gemini-3.5-flash"
        )
}

pub(super) fn agy_base(s: &str) -> &str {
    suffix(s)
        .filter(|(base, _)| agy_family(base))
        .map_or(s, |(base, _)| base)
}

pub fn efforts_for_target(id: &str, model: &str) -> Value {
    let all = &registry()["agents"][id]["capabilities"]["efforts"];
    if id == "agy" {
        let raw = model.trim();
        let mappings = &registry()["agents"][id]["mappings"];
        let mapped = string(&mappings[raw])
            .or_else(|| string(&mappings[raw.to_lowercase()]))
            .unwrap_or(raw);
        let base = agy_base(mapped);
        if !raw.is_empty() && !agy_family(base) {
            return json!([]);
        }
        if !xhigh(base) {
            return json!(["low", "medium", "high"]);
        }
    }
    if all.is_array() {
        all.clone()
    } else {
        json!([])
    }
}

fn resolve_agy(
    cfg: &EffectiveConfig,
    model: Option<&str>,
    effort: Option<&str>,
    mapped: &str,
    key: &str,
) -> ReadResult<Value> {
    let default = string(&cfg.config["defaults"]["agy"][key]).filter(|s| *s != "inherit");
    let parts = suffix(mapped);
    let explicit = parts.is_some()
        && model.is_some_and(|m| {
            suffix(m).is_some() || cfg.overrides.get(format!("mappings.agy.{m}")).is_some()
        });
    let selected = match effort {
        Some("inherit") => None,
        Some(e) => Some(e),
        None if explicit || cfg.overrides.get(format!("defaults.agy.{key}")).is_none() => None,
        _ => default,
    };
    let base = parts.map_or(mapped, |(b, _)| b);
    if !agy_family(base) {
        return Ok(json!({"model":mapped,"effort":null}));
    }
    if let Some((_, e)) = parts
        && selected.is_none()
    {
        return Ok(json!({"model":mapped,"effort":e.to_lowercase()}));
    }
    let e = match selected.map(str::to_lowercase).as_deref() {
        Some(e @ ("low" | "medium" | "high")) => e.to_owned(),
        Some("xhigh" | "max") => if xhigh(base) { "xhigh" } else { "high" }.into(),
        None => default.unwrap_or("medium").to_owned(),
        _ => return Err(error(InvalidInput)),
    };
    let resolved = format!("{base}-{e}");
    Ok(json!({"model":resolved,"effort":suffix(&resolved).map(|(_,e)|e.to_lowercase())}))
}

fn normalize_effort(id: &str, e: &str) -> ReadResult<Value> {
    let lower = if id == "grok" { e.trim() } else { e }.to_lowercase();
    let e = match (id, lower.as_str()) {
        (_, "inherit") | ("grok", "") => return Ok(Value::Null),
        ("dsh", "none" | "minimal") => "off",
        ("dsh", "medium") => "high",
        ("dsh", "xhigh") => "max",
        ("codex", "max") => "xhigh",
        ("grok", e @ ("none" | "minimal")) => e,
        (_, e)
            if efforts_for_target(id, "")
                .as_array()
                .is_some_and(|a| a.iter().any(|v| v == e)) =>
        {
            e
        }
        _ => return Err(error(InvalidInput)),
    };
    Ok(e.into())
}

fn context_suffix(s: &str) -> (&str, &str) {
    if let Some((base, end)) = s.rsplit_once('[')
        && !base.is_empty()
        && let Some(inner) = end
            .strip_suffix(']')
            .and_then(|v| v.strip_suffix(['m', 'k', 'M', 'K']))
        && !inner.is_empty()
        && inner.bytes().all(|b| b.is_ascii_digit())
    {
        return (base, &s[base.len()..]);
    }
    (s, "")
}

/// Request fields: kind (send/ask), optional model, effort and prior. Presence matters.
pub fn resolve_model(cfg: &EffectiveConfig, id: &str, request: &Value) -> ReadResult<Value> {
    let builtin = &registry()["agents"][id]["defaults"];
    if builtin.is_null() {
        return Err(error(InvalidInput));
    }
    let prior = &request["prior"];
    let ask = prior.is_null() && request["kind"] == "ask";
    let mut model = string(&request["model"]);
    let mut effort = string(&request["effort"]);
    let mut keep_model = false;
    if !prior.is_null() {
        match (request.get("model"), request.get("effort")) {
            (None, None) => return Ok(json!({"model":prior["model"],"effort":prior["effort"]})),
            (Some(_), None) => {
                if id != "agy" || model.and_then(|m| suffix(m.trim())).is_none() {
                    let inherit = prior["effort_inherit"]
                        .as_bool()
                        .unwrap_or(id != "agy" && prior["effort"].is_null());
                    effort = if inherit {
                        Some("inherit")
                    } else {
                        string(&prior["effort"])
                    };
                }
            }
            (None, Some(_)) => {
                let inherit = prior["model_inherit"]
                    .as_bool()
                    .unwrap_or(prior["model"].is_null());
                if id == "agy" {
                    if !inherit {
                        model = string(&prior["model"]);
                    }
                } else {
                    model = Some("inherit");
                    keep_model = !inherit;
                }
            }
            _ => {}
        }
    }
    let defaults = &cfg.config["defaults"][id];
    let effort_key = if ask { "askEffort" } else { "effort" };
    let raw = model
        .or_else(|| ask.then(|| string(&defaults["askModel"])).flatten())
        .or_else(|| string(&defaults["model"]))
        .or_else(|| string(&defaults["sendModel"]))
        .unwrap_or(builtin["model"].as_str().unwrap());
    let (base, context) = if id == "claude" {
        context_suffix(raw)
    } else {
        (raw, "")
    };
    let mapped = cfg.config["mappings"][id][base].as_str().unwrap_or(base);
    if id == "agy" {
        if raw == "inherit" {
            return Ok(json!({"model":null,"effort":null}));
        }
        return resolve_agy(cfg, model, effort, mapped, effort_key);
    }
    let resolved = if keep_model {
        prior["model"].clone()
    } else if base == "inherit" {
        Value::Null
    } else if id == "dsh"
        && !mapped.contains('/')
        && let Some(provider) = string(&defaults["provider"])
        && provider != "deepseek-official"
    {
        format!("{provider}/{mapped}").into()
    } else {
        format!("{mapped}{context}").into()
    };
    let default = string(&defaults[effort_key])
        .or_else(|| {
            if ask {
                None
            } else {
                string(&defaults["sendEffort"])
            }
        })
        .unwrap_or(builtin[effort_key].as_str().unwrap());
    let effort = match effort {
        Some(e) => normalize_effort(id, e)?,
        None if id == "grok" => normalize_effort(id, default)?,
        None if default == "inherit" => Value::Null,
        _ => default.into(),
    };
    Ok(json!({"model":resolved,"effort":effort}))
}
