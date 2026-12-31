//! File-backed model facts. The core merges these with aliases and versioned probe caches.
use super::{list, policy, profiles, read_json, text};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

const EFFORTS: &[&str] = &[
    "off", "none", "minimal", "low", "medium", "high", "xhigh", "max",
];

pub(super) fn sort_efforts(values: &mut Vec<Value>) {
    values.sort_by_key(|v| EFFORTS.iter().position(|e| *e == text(v)));
    values.dedup();
}

fn home(key: &str, default: &str) -> PathBuf {
    env::var_os(key)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| env::home_dir().unwrap_or_default().join(default))
}

fn codex() -> Value {
    let dir = home("CODEX_HOME", ".codex");
    let source = fs::read_to_string(dir.join("config.toml")).unwrap_or_default();
    let setting = |name: &str| {
        source.lines().find_map(|line| {
            let (key, raw) = line.split_once('=')?;
            if key.trim() != name {
                return None;
            }
            Some(raw.trim().strip_prefix('"')?.split_once('"')?.0.trim())
        })
    };
    let mut facts = json!({"configured":setting("model")});
    for path in [setting("model_catalog_json"), Some("models_cache.json")]
        .into_iter()
        .flatten()
    {
        let path = dir.join(path);
        let data = read_json(&path);
        let models: Vec<_> = list(&data["models"])
            .iter()
            .filter_map(|row| {
                let id = text(&row["slug"]).trim();
                (!id.is_empty() && row["visibility"] != "hide")
                    .then(|| json!({"id":id,"label":text(&row["display_name"]).trim()}))
            })
            .collect();
        if !models.is_empty() {
            facts["files"] = json!([{"source":path,"models":models}]);
            break;
        }
    }
    facts
}

fn claude_capabilities(vars: &Value, models: &[Value]) -> Value {
    let mut by_id = json!({});
    for entry in text(&vars["CLAUDE_CODE_MODEL_CAPABILITIES"]).split(';') {
        let Some((id, raw)) = entry.split_once('=') else {
            continue;
        };
        let raw = raw.to_lowercase();
        let flags: Vec<_> = raw.split(',').map(str::trim).collect();
        let xhigh = flags.contains(&"xhigh_effort");
        let max = flags.contains(&"max_effort");
        if id.trim().is_empty() || !(xhigh || max || flags.contains(&"effort")) {
            continue;
        }
        let mut efforts = vec!["low", "medium", "high"];
        if xhigh {
            efforts.push("xhigh");
        }
        if max {
            efforts.push("max");
        }
        by_id[id.trim().to_lowercase()] = json!(efforts);
    }
    let mut caps = json!({});
    let mapped = policy::registry()["agents"]["claude"]["mappings"]
        .as_object()
        .unwrap();
    for id in models
        .iter()
        .map(|row| text(&row["id"]))
        .chain(mapped.values().map(text))
    {
        let alias = id.split('[').next().unwrap().to_uppercase();
        let key = format!("ANTHROPIC_DEFAULT_{alias}_MODEL");
        for candidate in [id, text(&vars[key])] {
            let lower = candidate.to_lowercase();
            let bare = lower.split('[').next().unwrap();
            if let Some(efforts) = by_id.get(&lower).or_else(|| by_id.get(bare)) {
                caps[id] = efforts.clone();
                break;
            }
        }
    }
    caps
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
    let keys = [
        "ANTHROPIC_MODEL",
        "ANTHROPIC_DEFAULT_OPUS_MODEL",
        "ANTHROPIC_DEFAULT_SONNET_MODEL",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL",
        "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL",
    ];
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
        let options = list(&picker["options"]);
        if !options.is_empty() && replace.is_none() {
            replace = picker["replaceBuiltInOptions"].as_bool();
        }
        for row in options
            .iter()
            .chain(list(&cfg["availableModels"]))
            .chain([&cfg["model"]])
        {
            let id = [row, &row["model"], &row["id"]]
                .into_iter()
                .map(|v| text(v).trim())
                .find(|s| !s.is_empty());
            if let Some(id) = id {
                rows.push(json!({"id":id,"label":text(&row["label"]).trim()}));
            }
        }
        for key in keys.into_iter().chain(["CLAUDE_CODE_MODEL_CAPABILITIES"]) {
            let value = text(&cfg["env"][key]).trim();
            if vars[key].is_null() && !value.is_empty() {
                vars[key] = value.into();
            }
        }
    }
    for key in keys {
        if vars[key].is_string() {
            rows.push(json!({"id":vars[key]}));
        }
    }
    json!({"files":[{"models":rows}],"replaceBuiltInOptions":replace,
        "capabilities":claude_capabilities(&vars, &rows)})
}

fn toml_line(raw: &str) -> &str {
    let mut quote = None;
    let mut chars = raw.char_indices();
    while let Some((i, ch)) = chars.next() {
        match quote {
            Some('"') if ch == '\\' => {
                chars.next();
            }
            Some(q) if ch == q => quote = None,
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch == '#' => return raw[..i].trim(),
            _ => (),
        }
    }
    raw.trim()
}

fn grok_toml(file: &Path) -> Option<Value> {
    let source = fs::read_to_string(file).ok()?;
    let mut lines = source.lines().map(toml_line).peekable();
    let mut rows = vec![];
    let mut default = None;
    let mut section = "";
    while let Some(line) = lines.next() {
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
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value = value.trim().trim_matches(['\'', '"']);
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
                let mut raw = value.to_owned();
                while !raw.contains(']') && lines.peek().is_some_and(|s| !s.starts_with('[')) {
                    raw.push_str(lines.next().unwrap());
                }
                let mut efforts: Vec<_> = raw
                    .split(',')
                    .map(|v| v.trim_matches(|c: char| c.is_whitespace() || "[]\"'".contains(c)))
                    .map(str::to_lowercase)
                    .filter(|s| EFFORTS.contains(&s.as_str()))
                    .map(Value::String)
                    .collect();
                if !efforts.is_empty() && raw.contains(']') {
                    sort_efforts(&mut efforts);
                    row["efforts"] = Value::Array(efforts);
                }
            }
            _ => (),
        }
    }
    Some(json!({"defaultModel":default,"models":rows}))
}

fn grok() -> Value {
    let dir = home("GROK_HOME", ".grok");
    let mut paths = vec![dir.join("config.toml"), dir.join("managed_config.toml")];
    if !cfg!(windows) {
        paths.push("/etc/grok/managed_config.toml".into());
    }
    let mut files: Vec<_> = paths.iter().filter_map(|path| grok_toml(path)).collect();
    for filename in ["settings.json", "config.json"] {
        let cfg = read_json(dir.join(filename));
        let rows: Vec<_> = list(&cfg["availableModels"])
            .iter()
            .chain([&cfg["model"]])
            .map(|v| text(v).trim())
            .filter(|s| !s.is_empty())
            .collect();
        if !rows.is_empty() {
            files.push(json!({"defaultModel":cfg["model"].as_str(),"models":rows,"legacy":true}));
        }
    }
    json!({"files":files})
}

pub(super) fn facts(id: &str) -> Value {
    match id {
        "codex" => codex(),
        "claude" => claude(),
        "dsh" => profiles::catalog(),
        "grok" => grok(),
        _ => json!({}),
    }
}
