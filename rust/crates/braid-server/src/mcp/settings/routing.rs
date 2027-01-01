//! The workbench edits the global routing layer, not the merged preview.
use super::{config, core_error, enabled, invalid, paths, policy, policy_store, text};
use crate::mcp::now_ms;
use serde_json::{Value, json};
use std::{env, path::Path};

fn presets() -> Value {
    let mut out = json!({});
    for (id, candidates) in [
        ("balanced", ["dsh", "codex", "agy", "grok"]),
        ("economy", ["dsh", "agy", "codex", "grok"]),
        ("flagship", ["codex", "agy", "dsh", "grok"]),
        ("speed", ["dsh", "agy", "grok", "codex"]),
    ] {
        out[id] = json!({"candidates":candidates});
        for (name, chain) in [
            ("architect", ["codex", "agy"]),
            ("implement", ["dsh", "codex"]),
            ("debug", ["codex", "dsh"]),
            ("review", ["agy", "codex"]),
            ("research", ["grok", "agy"]),
            ("search", ["grok", "agy"]),
            ("frontend", ["agy", "codex"]),
            ("refactor", ["dsh", "agy"]),
            ("test", ["dsh", "codex"]),
        ] {
            let candidates = match (id, name) {
                ("economy", "review" | "research") => ["dsh", "agy"],
                ("economy" | "speed", "debug") => ["dsh", "codex"],
                ("flagship", "implement" | "debug" | "refactor") => ["codex", "agy"],
                ("flagship", "test") => ["codex", "dsh"],
                ("speed", "architect") => ["agy", "codex"],
                ("speed", "review") => ["agy", "dsh"],
                _ => chain,
            };
            let tree = matches!(name, "implement" | "frontend" | "refactor" | "test");
            let ask = match id {
                "speed" => true,
                "economy" => !matches!(name, "architect" | "debug"),
                "balanced" => matches!(name, "research" | "search" | "refactor" | "test"),
                _ => false,
            };
            let effort = if !ask {
                "high"
            } else if id == "balanced" && matches!(name, "research" | "search") {
                "medium"
            } else {
                "low"
            };
            out[id]["scenarios"][name] = json!({"candidates":candidates,"effort":effort,
                "requireIsolation":if tree {"worktree"} else {"readonly"},"useAskModel":ask});
        }
    }
    out
}

fn effective(raw: &Value) -> Value {
    let mut out = raw.clone();
    let active = text(&raw["activeProfile"]).trim();
    if active.is_empty() {
        return out;
    }
    let profile = &raw["profiles"][active];
    if !profile.is_object() {
        out["activeProfile"] = Value::Null;
        return out;
    }
    for key in [
        "mode",
        "candidates",
        "scenarios",
        "autoSafeScenarios",
        "maxAutoDelegatesPerSession",
    ] {
        if !(profile[key].is_null() || key == "mode" && raw["mode"] == "off") {
            out[key] = profile[key].clone();
        }
    }
    if let Some(fields) = profile["cooldown"].as_object() {
        for (k, v) in fields {
            out["cooldown"][k] = v.clone();
        }
    }
    for key in ["denyPaths", "denyPatterns"] {
        let mut rules = vec![];
        for layer in [raw, profile] {
            for rule in layer[key].as_array().into_iter().flatten() {
                let s = text(rule).trim();
                if !s.is_empty() && !rules.contains(&s) {
                    rules.push(s);
                }
            }
        }
        out[key] = json!(rules);
    }
    out
}

fn add_state(out: &mut Value, now: u64) {
    let state = policy::routing_state(now);
    let mut sessions = Vec::new();
    for (key, entry) in state["sessions"].as_object().into_iter().flatten() {
        sessions.push(json!({
            "session_key":key,"count":entry["count"],"updated_at":entry["updated_at"]
        }));
    }
    let mut cooldowns = Vec::new();
    for (key, entry) in state["cooldowns"].as_object().into_iter().flatten() {
        let (target, model) = key.split_once("::").unwrap_or((key, ""));
        cooldowns.push(json!({
            "key":key,"target":target,"model":model,"last_reason":entry["last_reason"],
            "failures":entry["failures"].as_array().map_or(0, Vec::len),
            "cooled_until":entry["cooled_until"],"updated_at":entry["updated_at"]
        }));
    }
    for (key, mut rows) in [("sessions", sessions), ("cooldowns", cooldowns)] {
        rows.sort_by_key(|row| std::cmp::Reverse(row["updated_at"].as_u64()));
        out[key] = Value::Array(rows);
    }
}

pub(super) fn reset(p: &Value) -> Result<Value, String> {
    let now = now_ms();
    let all = p["all"] == true;
    let sessions = all || p["sessions"] == true;
    let removed = policy_store::reset_routing_state(
        &paths().home,
        p["target"].as_str(),
        p["model"].as_str(),
        sessions,
        all,
        now,
    )
    .map_err(core_error)?;
    let mut out =
        json!({"ok":true,"all":all,"sessions_reset":sessions,"removed_cooldowns":removed});
    add_state(&mut out, now);
    Ok(out)
}

pub(super) fn status(root: Option<&Path>) -> Result<Value, String> {
    let paths = paths();
    let now = now_ms();
    let loaded = match config::load_effective_config(&paths, root, true) {
        Ok(cfg) => cfg,
        Err(e) => return Ok(invalid(&core_error(e))),
    };
    let mut layers = loaded.routing_layers.unwrap_or_default();
    let raw = loaded.routing_layers_json.unwrap_or_default();
    let global_idx = layers.iter().position(|layer| layer["scope"] == "global");
    let (global, routing) = match global_idx {
        Some(i) => (layers.remove(i)["routing"].take(), raw[i].as_str()),
        None => (json!({}), "{}"),
    };
    // Preserve JS insertion order from the very same read as the displayed settings.
    let ui = loaded.global_routing_ui_json.as_deref().unwrap_or("{}");
    let bytes = format!("{{\"routing\":{routing},\"ui\":{ui}}}");
    let rev = policy_store::routing_revision(bytes.as_bytes()).map_err(core_error)?;
    let cfg = &loaded.config;
    let merged = effective(&cfg["routing"]);
    let mut out = json!({
        "ok":true,"now":now,"routing":cfg["routing"],"global_routing":global,
        "routing_presets":presets(),"global_routing_ui":loaded.global_routing_ui,
        "routing_revision":rev,"routing_overrides":layers,"effective_routing":merged,
        "ui":cfg["ui"],"overrides":loaded.overrides,"config_path":paths.home.join("config.json"),
        "enabled_agents":enabled(cfg),"max_auto_delegates_per_session":merged["maxAutoDelegatesPerSession"]
    });
    add_state(&mut out, now);
    Ok(out)
}

fn attempts(loaded: &config::EffectiveConfig, req: &Value, evaluation: &Value) -> Vec<Value> {
    let mut out = vec![];
    let cfg = &loaded.config;
    let merged = effective(&cfg["routing"]);
    let scenario = &merged["scenarios"][text(&evaluation["scenario"])];
    let fallback = json!(config::agent_ids());
    let chain = [&scenario["candidates"], &merged["candidates"], &fallback]
        .into_iter()
        .find_map(|v| v.as_array().filter(|a| !a.is_empty()));
    for value in chain.into_iter().flatten() {
        let id = text(value).trim().to_lowercase();
        if id.is_empty() || out.iter().any(|v: &Value| v["target"] == id) {
            continue;
        }
        let defaults = &cfg["defaults"][&id];
        if !defaults.is_object() {
            out.push(json!({"target":id,"model":null}));
            continue;
        }
        let raw = if scenario["useAskModel"] == true {
            defaults["askModel"].as_str().filter(|s| !s.is_empty())
        } else {
            None
        }
        .unwrap_or_else(|| text(&defaults["model"]));
        let effort = [&req["effort"], &scenario["effort"], &defaults["effort"]]
            .into_iter()
            .map(|v| text(v).trim())
            .find(|s| !s.is_empty());
        let mut model = Value::from(cfg["mappings"][&id][raw].as_str().unwrap_or(raw));
        let excluded = evaluation["excluded"].as_array().into_iter().flatten();
        let unsupported = excluded.filter(|v| v["target"] == id).any(|item| {
            item["reasons"]
                .as_array()
                .is_some_and(|a| a.iter().any(|r| r == "unsupported_effort"))
        });
        if id == "agy"
            && !unsupported
            && let Ok(resolved) =
                config::resolve_model(loaded, &id, &json!({"model":raw,"effort":effort}))
        {
            model = resolved["model"].clone();
        }
        out.push(json!({"target":id,"model":model,"effort":effort}));
    }
    out
}

pub(super) fn preview(
    p: &Value,
    root: Option<&Path>,
    session: Option<&str>,
) -> Result<Value, String> {
    if text(&p["prompt"]).trim().is_empty() {
        return Ok(invalid("Preview requires a task description."));
    }
    let draft = p["source"] == "draft";
    if draft && !p["routing"].is_object() {
        return Ok(invalid("Preview draft must be a routing object."));
    }
    let raw = draft.then(|| p["routing"].to_string());
    let loaded = match config::load_config_with_draft(
        &paths(),
        root,
        true,
        raw.as_deref().map(str::as_bytes),
    ) {
        Ok(layer) => layer,
        Err(e) => return Ok(invalid(&core_error(e))),
    };
    let cwd = env::current_dir().map_err(|e| e.to_string())?;
    let cwd = root.unwrap_or(&cwd);
    let session = session.or_else(|| p["sessionId"].as_str());
    let req = json!({"cwd":cwd,"callerHost":"codex","sessionId":session,
        "scenario":text(&p["scenario"]).trim(),"prompt":p["prompt"],"effort":p["effort"],
        "requireReadonly":p["requireReadonly"]==true,"requireWorktree":p["requireWorktree"]==true,
        "files":p["files"].as_array().map_or(&[][..], Vec::as_slice)});
    let evaluation = policy::preview(&req, cwd, &loaded.config, Some("codex"), session)?;
    let attempts = if ["candidates", "excluded"].iter().any(|k| {
        evaluation[*k]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
    }) {
        attempts(&loaded, &req, &evaluation)
    } else {
        vec![]
    };
    let order: Vec<_> = attempts.iter().map(|item| &item["target"]).collect();
    Ok(
        json!({"ok":true,"source":if draft {"draft"} else {"effective"},
        "effective_mode":evaluation["mode"],"matched_rules":evaluation["matched_rules"],
        "attempt_order":order,"attempts":attempts,"candidates":evaluation["candidates"],
        "exclusions":evaluation["excluded"],"remaining_budget":evaluation["session_budget"]["remaining"],
        "decision":evaluation["decision"],"summary":evaluation["summary"],"evaluation":evaluation}),
    )
}
