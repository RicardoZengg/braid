//! Host adapters parse vendor formats. This module only merges those facts, never probes or writes.
use super::{REGISTRY, drivers::agy_base, efforts_for_target, registry};
use serde_json::{Value, json};
use std::collections::HashMap;

const EFFORTS: [&str; 8] = [
    "off", "none", "minimal", "low", "medium", "high", "xhigh", "max",
];
pub const MODELS_CACHE_VERSION: u64 = 3;
pub const MODELS_CACHE_TTL_MS: u64 = 6 * 60 * 60 * 1000;
pub const MODELS_DEGRADED_CACHE_TTL_MS: u64 = 60000;

fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn merged_efforts(first: &Value, more: &Value) -> Vec<String> {
    let mut result = Vec::new();
    for v in array(first).iter().chain(array(more)) {
        if let Some(e) = v.as_str().filter(|s| !s.is_empty()) {
            let lower = e.to_lowercase();
            if !result.contains(&lower) {
                result.push(lower);
            }
        }
    }
    result.sort_by_key(|s| EFFORTS.iter().position(|k| k == s).map_or(0, |i| i + 1));
    result
}

fn model(target: &str, id: &str) -> Value {
    json!({"id":id,"label":id,"efforts":efforts_for_target(target,id)})
}

fn builtin(target: &str) -> Vec<Value> {
    let spec = &registry()["agents"][target];
    let mut rows: Vec<Value> = Vec::new();
    for k in REGISTRY.1.keys(&format!("agents.{target}.mappings")) {
        let id = spec["mappings"][k].as_str().unwrap();
        let label = if target == "agy" { agy_base(id) } else { id };
        let mut row = model(target, label);
        if target == "dsh" {
            if id.contains('/') {
                continue;
            }
            row["id"] = format!("{}/{id}", spec["defaults"]["provider"].as_str().unwrap()).into();
        }
        if !rows.iter().any(|r| r["id"] == row["id"]) {
            rows.push(row);
        }
    }
    rows
}

/// The first list owns position and label. Grok's file capabilities override the CLI wholesale.
pub fn merge_model_lists(target: &str, lists: &[&[Value]]) -> Vec<Value> {
    let mut rows: Vec<Value> = Vec::new();
    let mut positions: HashMap<&str, usize> = HashMap::new();
    for &list in lists {
        for item in list {
            let Some(id) = item
                .as_str()
                .or_else(|| item["id"].as_str())
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if item["visibility"] == "hide" {
                continue;
            }
            let mut row = model(target, id);
            if let Some(label) = item["label"].as_str().filter(|s| !s.is_empty()) {
                row["label"] = label.into();
            }
            if item["efforts"].is_array()
                && (target != "grok" || !array(&item["efforts"]).is_empty())
            {
                row["efforts"] = item["efforts"].clone();
            }
            if let Some(&pos) = positions.get(id) {
                let prior = &mut rows[pos];
                if matches!(target, "claude" | "grok") {
                    if target == "claude" && prior["label"] == id {
                        prior["label"] = row["label"].take();
                    }
                } else {
                    prior["efforts"] = json!(merged_efforts(&prior["efforts"], &row["efforts"]));
                }
            } else {
                positions.insert(id, rows.len());
                rows.push(row);
            }
        }
    }
    rows
}

fn local_models(target: &str, facts: &Value) -> Value {
    let builtin = builtin(target);
    let files: Vec<_> = array(&facts["files"])
        .iter()
        .filter(|f| !array(&f["models"]).is_empty())
        .collect();
    let mut lists: Vec<_> = files.iter().map(|f| array(&f["models"])).collect();
    match target {
        "codex" => {
            let current = facts["configured"].as_str().map(|id| model(target, id));
            if let Some(file) = files.first() {
                let models = merge_model_lists(target, &[lists[0], current.as_slice()]);
                json!({"source":file["source"],"models":models})
            } else {
                let models = merge_model_lists(target, &[current.as_slice(), &builtin]);
                json!({"source":"codex aliases","models":models,
                    "warning":"no codex model catalog found"})
            }
        }
        "claude" => {
            if facts["replaceBuiltInOptions"] != true {
                lists.push(&builtin);
            }
            let mut models = merge_model_lists(target, &lists);
            for m in &mut models {
                let caps = &facts["capabilities"][m["id"].as_str().unwrap()];
                if caps.is_array() {
                    m["efforts"] = caps.clone();
                }
            }
            let source = if files.is_empty() {
                "claude aliases"
            } else {
                "claude settings"
            };
            json!({"source":source,"models":models})
        }
        "dsh" => {
            lists.push(&builtin);
            let models = merge_model_lists(target, &lists);
            match files.len() {
                0 => json!({"source":"dsh builtin defaults","models":models,
                    "warning":"no dsh profile models found; using builtin provider defaults"}),
                1 => json!({"source":files[0]["source"],"models":models}),
                n => json!({"source":format!("dsh profiles ({n} files)"),"models":models}),
            }
        }
        _ => {
            json!({"source":"unknown","models":[],"warning":format!("unknown target \"{target}\"")})
        }
    }
}

fn prioritize(models: &mut Vec<Value>, default: &Value) {
    if let Some(id) = default.as_str().filter(|s| !s.is_empty()) {
        let first = models
            .iter()
            .position(|m| m["id"] == id)
            .map(|i| models.remove(i))
            .unwrap_or_else(|| model("grok", id));
        models.insert(0, first);
    }
}

fn grok_files(facts: &Value) -> (&'static str, Vec<Value>) {
    let mut default = &Value::Null;
    let mut source = "grok aliases";
    let mut merged: Vec<Value> = Vec::new();
    for file in array(&facts["files"]) {
        if default.is_null() {
            default = &file["defaultModel"];
        }
        if !file["defaultModel"].is_null() || !array(&file["models"]).is_empty() {
            if file["legacy"] != true {
                source = "grok config";
            } else if source == "grok aliases" {
                source = "grok settings";
            }
        }
        for m in array(&file["models"]) {
            let id = m
                .as_str()
                .unwrap_or_else(|| m["id"].as_str().unwrap_or_default());
            if id.is_empty() {
                continue;
            }
            if let Some(prior) = merged.iter_mut().find(|v| v["id"] == id) {
                if prior["label"] == id && m["label"].is_string() {
                    prior["label"] = m["label"].clone();
                }
                if prior["efforts"].is_null() {
                    prior["efforts"] = m["efforts"].clone();
                }
            } else if m.is_string() {
                merged.push(json!({"id":id,"label":id}));
            } else {
                merged.push(m.clone());
            }
        }
    }
    prioritize(&mut merged, default);
    (source, merge_model_lists("grok", &[&merged]))
}

fn fallback(target: &str, source: &str, files: &[Value]) -> Value {
    let models = merge_model_lists(target, &[files, &builtin(target)]);
    json!({"source":source,"models":models})
}

fn hydrate(target: &str, hit: &Value, source: &str, files: &[Value]) -> Option<Value> {
    let mut result = hit.clone();
    if target == "grok" {
        if hit["source"] != "grok models" {
            let rebuilt = fallback(target, source, files);
            result["source"] = rebuilt["source"].clone();
            result["models"] = rebuilt["models"].clone();
        } else if array(&hit["config_model_ids"])
            .iter()
            .any(|id| !files.iter().any(|m| m["id"] == *id))
        {
            return None;
        } else if !files.is_empty() {
            result["models"] =
                Value::Array(merge_model_lists(target, &[files, array(&hit["models"])]));
        }
    }
    result["cached"] = true.into();
    Some(result)
}

fn remote_models(target: &str, facts: &Value, cache: &Value, now: u64) -> Value {
    let (source, files) = if target == "grok" {
        grok_files(facts)
    } else {
        ("agy aliases", vec![])
    };
    if facts["refresh"] != true {
        let hit = &cache["targets"][target];
        let deferred = facts["deferProbe"] == true;
        let fast = deferred || facts["fast"] == true;
        let valid = cache["version"] == MODELS_CACHE_VERSION && hit.is_object();
        let ttl = if hit["warning"].as_str().is_some_and(|s| !s.is_empty()) {
            MODELS_DEGRADED_CACHE_TTL_MS
        } else {
            MODELS_CACHE_TTL_MS
        };
        let fresh = now.saturating_sub(hit["fetched_at"].as_u64().unwrap_or(0)) < ttl;
        let hydrated = if valid && (fast || fresh) {
            hydrate(target, hit, source, &files)
        } else {
            None
        };
        if fresh && let Some(v) = &hydrated {
            return v.clone();
        }
        if fast {
            let mut result = hydrated.unwrap_or_else(|| fallback(target, source, &files));
            result["cached"] = (result["cached"] == true).into();
            result[if deferred {
                "deferred"
            } else {
                "pending_probe"
            }] = true.into();
            return result;
        }
    }
    let mut live = merge_model_lists(target, &[array(&facts["models"])]);
    if live.is_empty() {
        let mut result = fallback(target, source, &files);
        if facts["binary"] == true {
            result["warning"] = format!("{target} models failed").into();
            result["retryable"] = true.into();
        } else {
            result["warning"] = format!("{target} binary not found").into();
        }
        return result;
    }
    if target == "agy" {
        return json!({"source":"agy models","models":live});
    }
    prioritize(&mut live, &facts["defaultModel"]);
    let models = merge_model_lists(target, &[&files, &live]);
    let ids: Vec<_> = files.iter().map(|m| &m["id"]).collect();
    json!({"source":"grok models","models":models,"config_model_ids":ids})
}

/// Return ordered rows, not a serde_json map (which sorts target names alphabetically).
pub fn discover_all_models(
    targets: &[String],
    facts: &Value,
    cache: &Value,
    now: u64,
) -> Vec<Value> {
    targets
        .iter()
        .map(|id| discover_models(id, &facts[id], cache, now))
        .collect()
}

/// One target at a time so a partial failure cannot discard successful probes.
pub fn discover_models(target: &str, facts: &Value, cache: &Value, now: u64) -> Value {
    let mut result = if matches!(target, "agy" | "grok") {
        remote_models(target, facts, cache, now)
    } else {
        local_models(target, facts)
    };
    if result.get("cached").is_none() {
        if facts["probeError"] == true {
            result =
                json!({"source":"error","models":[],"warning":"probe failed","retryable":true});
        }
        result["cached"] = false.into();
        result["fetched_at"] = now.into();
    }
    result["target"] = target.into();
    result
}
