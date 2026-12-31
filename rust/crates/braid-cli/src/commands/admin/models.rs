//! Vendor-specific file and probe decoding. Core owns precedence, aliases and cache freshness.
use super::{
    Args, CliResult, background, config, list, paths, policy, policy_store, probe, profiles,
    read_json, root, targets, text,
};
use crate::{now_ms, timestamp};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

const EFFORTS: &[&str] = &[
    "off", "none", "minimal", "low", "medium", "high", "xhigh", "max",
];

pub(super) fn sort_efforts(efforts: &mut Vec<Value>) {
    efforts.sort_by_key(|v| EFFORTS.iter().position(|e| *e == text(v)));
    efforts.dedup();
}

fn home(key: &str, default: &str) -> PathBuf {
    env::var_os(key)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| env::home_dir().unwrap_or_default().join(default))
}

fn codex() -> Value {
    let dir = env::home_dir().unwrap_or_default().join(".codex");
    let source = fs::read_to_string(dir.join("config.toml")).unwrap_or_default();
    let setting = |name: &str| {
        source.lines().find_map(|line| {
            let (k, v) = line.split_once('=')?;
            if k.trim() != name {
                return None;
            }
            Some(v.trim().strip_prefix('"')?.split_once('"')?.0.trim())
        })
    };
    let mut facts = json!({"configured":setting("model")});
    for path in [setting("model_catalog_json"), Some("models_cache.json")]
        .into_iter()
        .flatten()
    {
        let path = dir.join(path);
        let data = read_json(&path);
        let rows = list(&data["models"])
            .iter()
            .filter_map(|m| {
                let id = text(&m["slug"]).trim();
                (!id.is_empty() && m["visibility"] != "hide")
                    .then(|| json!({"id":id,"label":text(&m["display_name"]).trim()}))
            })
            .collect::<Vec<_>>();
        if !rows.is_empty() {
            facts["files"] = json!([{"source":path,"models":rows}]);
            break;
        }
    }
    facts
}

fn claude() -> Value {
    let dir = home("CLAUDE_CONFIG_DIR", ".claude");
    let managed = if cfg!(windows) {
        home("ProgramData", r"C:\ProgramData").join("ClaudeCode/managed-settings.json")
    } else if cfg!(target_os = "macos") {
        PathBuf::from("/Library/Application Support/ClaudeCode/managed-settings.json")
    } else {
        PathBuf::from("/etc/claude-code/managed-settings.json")
    };
    let mut replace = None;
    let mut rows = vec![];
    let mut vars = json!({});
    for file in [
        managed,
        dir.join("settings.local.json"),
        dir.join("settings.json"),
    ] {
        let cfg = read_json(file);
        let picker = &cfg["modelPicker"];
        let opts = list(&picker["options"]);
        if !opts.is_empty() && replace.is_none() {
            replace = picker["replaceBuiltInOptions"].as_bool();
        }
        for v in opts
            .iter()
            .chain(list(&cfg["availableModels"]))
            .chain([&cfg["model"]])
        {
            let id = v
                .as_str()
                .or_else(|| v["model"].as_str())
                .or_else(|| v["id"].as_str())
                .unwrap_or_default()
                .trim();
            if !id.is_empty() {
                rows.push(json!({"id":id,"label":text(&v["label"]).trim()}));
            }
        }
        if let Some(map) = cfg["env"].as_object() {
            for (k, v) in map {
                if (k == "CLAUDE_CODE_MODEL_CAPABILITIES"
                    || k.starts_with("ANTHROPIC_") && k.ends_with("_MODEL"))
                    && vars[k].is_null()
                    && !text(v).trim().is_empty()
                {
                    vars[k] = text(v).trim().into();
                }
            }
        }
    }
    for key in [
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
    ] {
        if vars[key].is_string() {
            rows.push(json!({"id":vars[key]}));
        }
    }
    let mut caps = json!({});
    for entry in text(&vars["CLAUDE_CODE_MODEL_CAPABILITIES"]).split(';') {
        let Some((key, raw)) = entry.split_once('=') else {
            continue;
        };
        let raw = raw.to_lowercase();
        let tokens = raw.split(',').map(str::trim).collect::<Vec<_>>();
        if !tokens
            .iter()
            .any(|t| matches!(*t, "effort" | "xhigh_effort" | "max_effort"))
        {
            continue;
        }
        let mut efforts = vec!["low", "medium", "high"];
        if tokens.contains(&"xhigh_effort") {
            efforts.push("xhigh");
        }
        if tokens.contains(&"max_effort") {
            efforts.push("max");
        }
        caps[key.trim().to_lowercase()] = json!(efforts);
    }
    let mut capabilities = json!({});
    let mapped = policy::registry()["agents"]["claude"]["mappings"]
        .as_object()
        .unwrap();
    for id in rows
        .iter()
        .map(|m| text(&m["id"]))
        .chain(mapped.values().map(text))
    {
        let alias = format!(
            "ANTHROPIC_DEFAULT_{}_MODEL",
            id.split('[').next().unwrap().to_uppercase()
        );
        for candidate in [id, text(&vars[alias])] {
            let lower = candidate.to_lowercase();
            let bare = lower.split('[').next().unwrap();
            if let Some(e) = caps.get(&lower).or_else(|| caps.get(bare)) {
                capabilities[id] = e.clone();
                break;
            }
        }
    }
    json!({"files":[{"models":rows}],"replaceBuiltInOptions":replace,"capabilities":capabilities})
}

fn grok_toml(file: &Path) -> Option<Value> {
    let data = fs::read_to_string(file).ok()?;
    let mut rows = vec![];
    let mut default = None;
    let mut section = "";
    let mut iter = data
        .lines()
        .map(|s| s.split_once(" #").map_or(s, |(s, _)| s).trim())
        .peekable();
    while let Some(line) = iter.next() {
        if line.starts_with('[') {
            section = line;
            if let Some(id) = line
                .strip_prefix("[model.")
                .and_then(|s| s.strip_suffix(']'))
            {
                let id = id.trim_matches(['\'', '"']);
                rows.push(json!({"id":id,"label":id}));
            }
            continue;
        }
        let Some((key, raw)) = line.split_once('=') else {
            continue;
        };
        let value = raw.trim().trim_matches(['\'', '"']);
        if section == "[models]" && key.trim() == "default" && !value.is_empty() {
            default = Some(value);
        }
        if !section.starts_with("[model.") {
            continue;
        }
        let Some(row) = rows.last_mut() else {
            continue;
        };
        match key.trim() {
            "name" => row["label"] = value.into(),
            "reasoning_efforts" if value.starts_with('[') => {
                let mut buf = raw.to_string();
                while !buf.contains(']') && iter.peek().is_some_and(|s| !s.starts_with('[')) {
                    buf.push_str(iter.next().unwrap());
                }
                let mut efforts = buf
                    .split(',')
                    .map(|e| {
                        e.trim_matches(|c: char| c.is_whitespace() || "[]\"'".contains(c))
                            .to_ascii_lowercase()
                    })
                    .filter(|s| EFFORTS.contains(&s.as_str()))
                    .map(Value::String)
                    .collect::<Vec<_>>();
                sort_efforts(&mut efforts);
                if !efforts.is_empty() {
                    row["efforts"] = json!(efforts);
                }
            }
            _ => (),
        }
    }
    Some(json!({"defaultModel":default,"models":rows}))
}

fn grok() -> Value {
    let dir = home("GROK_HOME", ".grok");
    let mut files = vec![dir.join("config.toml"), dir.join("managed_config.toml")];
    if !cfg!(windows) {
        files.push("/etc/grok/managed_config.toml".into());
    }
    let mut files = files
        .iter()
        .filter_map(|f| grok_toml(f))
        .collect::<Vec<_>>();
    for name in ["settings.json", "config.json"] {
        let cfg = read_json(dir.join(name));
        let rows = list(&cfg["availableModels"])
            .iter()
            .chain([&cfg["model"]])
            .map(|v| text(v).trim())
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        if !rows.is_empty() {
            files.push(json!({"defaultModel":cfg["model"].as_str(),"models":rows,"legacy":true}));
        }
    }
    json!({"files":files})
}

fn decode_probe(id: &str, output: &str, facts: &mut Value) {
    let mut rows = vec![];
    let mut available = false;
    let mut chars = output.chars().peekable();
    let mut plain = String::new();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.next_if_eq(&'[').is_some() {
            let _ = chars.by_ref().find(|c| ('@'..='~').contains(c));
        } else {
            plain.push(c);
        }
    }
    for line in plain.lines().map(str::trim) {
        if id == "grok" {
            if line.eq_ignore_ascii_case("Available models:") {
                available = true;
            } else if line.to_lowercase().starts_with("default model:") {
                facts["defaultModel"] = json!(line[14..].split_whitespace().next());
            } else if available
                && let Some(rest) = line.strip_prefix(['-', '*'])
                && let Some(model) = rest.split_whitespace().next()
            {
                rows.push(json!(model));
            }
            continue;
        }
        let Some(split) = line.find(char::is_whitespace) else {
            continue;
        };
        let (name, suffix) = line.split_at(split);
        if !suffix.starts_with('\t') && !suffix.starts_with("  ") {
            continue;
        }
        let effort = |s: &str| {
            matches!(
                s.to_ascii_lowercase().as_str(),
                "low" | "medium" | "high" | "xhigh"
            )
        };
        let (family, efforts) =
            if let Some((family, e)) = name.rsplit_once('-').filter(|(_, e)| effort(e)) {
                (family, json!([e.to_lowercase()]))
            } else {
                (name, policy::efforts_for_target("agy", name))
            };
        let label = suffix.trim();
        let label = label
            .strip_suffix(')')
            .and_then(|s| s.rsplit_once('('))
            .filter(|(_, e)| effort(e))
            .map_or(label, |(s, _)| s.trim_end());
        rows.push(json!({"id":family,"label":label,"efforts":efforts}));
    }
    facts["models"] = json!(rows);
}

fn discover(a: &Args, id: &str, cache: &Value) -> Value {
    let mut facts = match id {
        "codex" => codex(),
        "claude" => claude(),
        "dsh" => profiles::catalog(),
        "grok" => grok(),
        _ => json!({}),
    };
    if !matches!(id, "agy" | "grok") {
        return policy::discover_models(id, &facts, cache, now_ms());
    }
    if !a.flag("refresh") {
        facts["fast"] = a.flag("fast").into();
        let cached = policy::discover_models(id, &facts, cache, now_ms());
        if cached["pending_probe"] == true {
            background(&["models", "--to", id, "--refresh"]);
            return cached;
        }
        if cached["cached"] == true {
            return cached;
        }
    }
    facts["refresh"] = true.into();
    if let Some(binary) = targets::resolve_target_binary(id) {
        facts["binary"] = true.into();
        if let Ok(output) = probe(&binary, &["models"], "20s") {
            decode_probe(id, &output, &mut facts);
        }
    }
    let now = now_ms();
    let result = policy::discover_models(id, &facts, cache, now);
    let _ = policy_store::cache_models(&paths(a).home, id, &result, now, &timestamp());
    result
}

fn print(id: &str, info: &Value) {
    let rows = list(&info["models"]);
    if rows.is_empty() {
        let why = info["error"]
            .as_str()
            .or_else(|| info["warning"].as_str())
            .unwrap_or("no models discovered");
        println!("{id}: unavailable ({why})");
        return;
    }
    let cached = if info["cached"] == true {
        ", cached"
    } else {
        ""
    };
    println!("{id} ({}{cached})", text(&info["source"]));
    for row in rows {
        let name = text(&row["id"]);
        let mut line = format!("  - {name}");
        let label = text(&row["label"]);
        if !label.is_empty() && label != name {
            line.push_str(&format!("  {label}"));
        }
        let efforts = list(&row["efforts"])
            .iter()
            .map(text)
            .collect::<Vec<_>>()
            .join("|");
        if !efforts.is_empty() {
            line.push_str(&format!("  [{efforts}]"));
        }
        println!("{line}");
    }
}

pub(super) fn run(a: &Args) -> CliResult {
    let ids = policy::agent_ids();
    let ids = if let Some(raw) = a.get("to").filter(|s| !s.is_empty()) {
        let target = raw.trim().to_lowercase();
        let id = ids
            .iter()
            .find(|s| **s == target)
            .ok_or_else(|| format!("unknown target \"{raw}\"; expected {}", ids.join(", ")))?;
        std::slice::from_ref(id)
    } else {
        ids
    };
    let cache = read_json(paths(a).home.join("models-cache.json"));
    let rows = std::thread::scope(|s| {
        let cache = &cache;
        let workers = ids
            .iter()
            .map(|id| s.spawn(move || discover(a, id, cache)))
            .collect::<Vec<_>>();
        workers
            .into_iter()
            .map(|t| t.join().map_err(|_| "model discovery failed"))
            .collect::<Result<Vec<_>, _>>()
    })?;
    let mut targets = json!({});
    for (id, row) in ids.iter().zip(rows) {
        if a.flag("json") {
            targets[id] = row;
        } else {
            print(id, &row);
        }
    }
    if a.flag("json") {
        let cfg = config(a, &root()?)?.config;
        println!(
            "{:#}",
            json!({"ok":true,"generatedAt":timestamp(),"targets":targets,"defaults":cfg["defaults"],"mappings":cfg["mappings"]})
        );
    }
    Ok(0)
}
