//! Read only the DSH profile fields needed for inventory. Never evaluate Cordis tags.
use super::{list, policy, text};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
};

fn home() -> PathBuf {
    env::var_os("DSH_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| env::home_dir().unwrap_or_default().join(".dsh"))
}

fn scalar(v: &str) -> &str {
    let s = v.split_once(" #").map_or(v, |(s, _)| s).trim();
    if s.starts_with("!!js") || s.starts_with('#') {
        ""
    } else {
        s.trim_matches(['\'', '"']).trim()
    }
}

fn default_model(source: &str) -> Value {
    if let Ok(entries) = serde_json::from_str::<Vec<Value>>(source) {
        for e in entries.iter().rev() {
            let c = &e["config"];
            if e["id"] == "agent-default-model"
                && !text(&c["provider"]).is_empty()
                && !text(&c["model"]).is_empty()
            {
                return json!({"provider":c["provider"],"model":c["model"]});
            }
        }
    }
    let mut found = Value::Null;
    let (mut target, mut provider, mut model) = (false, "", "");
    let mut config = None;
    for line in source.trim().lines().chain(["-"]) {
        if line.trim().is_empty() || line.trim().starts_with('#') {
            continue;
        }
        let (indent, body) = if let Some(item) = line.strip_prefix('-') {
            if target && !provider.is_empty() && !model.is_empty() {
                found = json!({"provider":provider,"model":model});
            }
            (target, provider, model, config) = (false, "", "", None);
            (2, item.trim())
        } else {
            (line.len() - line.trim_start().len(), line.trim())
        };
        config = config.filter(|&n| indent > n);
        if let Some((key, v)) = body.split_once(':') {
            match key {
                "id" if scalar(v) == "agent-default-model" => target = true,
                "config" if scalar(v).is_empty() => config = Some(indent),
                "provider" if config.is_some() => provider = scalar(v),
                "model" if config.is_some() => model = scalar(v),
                _ => (),
            }
        }
    }
    found
}

fn lines(source: &str) -> impl Iterator<Item = (usize, &str, &str)> {
    source.lines().filter_map(|line| {
        let body = line.trim();
        if body.starts_with('#') {
            return None;
        }
        let (key, raw) = body.split_once(':')?;
        Some((
            line.len() - line.trim_start().len(),
            scalar(key),
            scalar(raw),
        ))
    })
}

fn profile(dir: &Path) -> Value {
    let file = dir.join("cordis.patch.yml");
    let source = fs::read_to_string(&file).unwrap_or_default();
    let mut providers = vec![];
    let mut block = None;
    let mut depth = None;
    for (indent, key, val) in lines(&source) {
        if key == "providers" && val.is_empty() {
            block = Some(indent);
            depth = None;
            continue;
        }
        block = block.filter(|&n| indent > n);
        if block.is_some()
            && *depth.get_or_insert(indent) == indent
            && !key.is_empty()
            && !providers.contains(&key)
        {
            providers.push(key);
        }
    }
    json!({"exists":file.exists(),"path":file,"providers":providers,"default_model":default_model(&source)})
}

pub(super) fn drift(cfg: &Value) -> Value {
    let dir = home();
    let root = profile(&dir);
    let desktop = profile(&dir.join("profiles/desktop"));
    let headless = profile(&dir.join("profiles/headless"));
    let available = |p: &Value| {
        list(&root["providers"]).contains(p) || list(&headless["providers"]).contains(p)
    };
    let missing: Vec<_> = list(&desktop["providers"])
        .iter()
        .filter(|p| !available(p))
        .map(text)
        .collect();
    let a = &desktop["default_model"];
    let b = &headless["default_model"];
    let absent = !a.is_null() && b.is_null() && root["default_model"].is_null();
    let mut findings = vec![];
    let (d, h, r) = (
        text(&desktop["path"]),
        text(&headless["path"]),
        text(&root["path"]),
    );
    let hint = format!("Compare {d} with {h}; shared settings go in {r}.");
    if desktop["exists"] == true {
        if headless["exists"] == true {
            if !missing.is_empty() {
                findings.push(json!({"code":"missing_headless_providers","severity":"warn","message":format!("Custom desktop providers unavailable to dsh --profile headless: {}.",missing.join(", ")),"hint":hint,"details":{"missing_providers":missing}}));
            }
            if absent || (!a.is_null() && !b.is_null() && a != b) {
                findings.push(json!({"code":"default_model_mismatch","severity":"warn","message":format!("DSH defaults differ: desktop={a}, headless={b}; braid uses --profile headless."),"hint":hint,"details":{"desktop":a,"headless":b,"root":root["default_model"]}}));
            }
        } else if absent || !missing.is_empty() {
            findings.push(json!({"code":"headless_profile_missing","severity":"warn","message":"braid runs dsh --profile headless; desktop-only providers/models are unavailable.","hint":hint,"details":{"missing_providers":missing,"desktop":a}}));
        }
    }
    let provider = &cfg["defaults"]["dsh"]["provider"];
    if dir.exists() && !matches!(text(provider), "" | "deepseek-official") && !available(provider) {
        findings.push(json!({"code":"configured_provider_missing_in_headless","severity":"warn","message":format!("braid defaults.dsh.provider={} is unavailable to dsh --profile headless.",text(provider)),"hint":format!("Define it in {h} or {r}; desktop config is {d}."),"details":{"provider":provider,"desktop_has_provider":list(&desktop["providers"]).contains(provider)}}));
    }
    json!({"ok":findings.is_empty(),"dsh_home":dir,"desktop":desktop,"headless":headless,"root":root,"findings":findings})
}

fn models(source: &str) -> Vec<Value> {
    let default = lines(source)
        .find(|(_, k, v)| *k == "provider" && !v.is_empty())
        .map_or("", |(_, _, v)| v);
    let (mut providers, mut models, mut effort) = (None, None, None);
    let mut provider = default;
    let mut rows = Vec::new();
    let mut current: Option<usize> = None;
    for (depth, key, val) in lines(source) {
        if providers.is_some_and(|n| depth <= n) {
            provider = default;
            providers = None;
        }
        if models.is_some_and(|n| depth <= n) {
            models = None;
            current = None;
        }
        effort = effort.filter(|&n| depth > n);
        if key == "providers" && val.is_empty() {
            providers = Some(depth);
        } else if providers.is_some_and(|n| depth == n + 2) && val.is_empty() {
            provider = key;
        } else if key == "models" && val.is_empty() {
            models = Some(depth);
            current = None;
        } else if models.is_some() {
            if key == "- id" && !val.is_empty() {
                let id = if provider.is_empty() || val.starts_with(&format!("{provider}/")) {
                    val.to_string()
                } else {
                    format!("{provider}/{val}")
                };
                current = Some(rows.len());
                rows.push(json!({"id":id,"label":val,"efforts":[]}));
                effort = None;
            } else if let Some(i) = current {
                let row = &mut rows[i];
                if effort.is_some() {
                    row["efforts"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!(key.to_lowercase()));
                } else if key == "reasoningEfforts" {
                    effort = Some(depth);
                } else if key == "name" && !val.is_empty() {
                    row["label"] = val.into();
                }
            }
        }
    }
    for row in &mut rows {
        if list(&row["efforts"]).is_empty() {
            row["efforts"] = policy::efforts_for_target("dsh", text(&row["id"]));
        } else {
            super::models::sort_efforts(row["efforts"].as_array_mut().unwrap());
        }
    }
    rows
}

pub(super) fn catalog() -> Value {
    let dir = home();
    let mut profiles = fs::read_dir(dir.join("profiles"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_name() != "node_modules" && e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.path())
        .collect::<Vec<_>>();
    profiles.sort();
    let files = std::iter::once(dir)
        .chain(profiles)
        .filter_map(|p| {
            let file = p.join("cordis.patch.yml");
            let rows = models(&fs::read_to_string(&file).ok()?);
            (!rows.is_empty()).then(|| json!({"source":file,"models":rows}))
        })
        .collect::<Vec<_>>();
    json!({"files":files})
}
