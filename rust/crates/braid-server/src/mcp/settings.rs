//! Codex settings use sparse global writes, but display workspace-effective values.
mod routing;

use super::{core_error, paths, policy, text};
use braid_core::reader::policy as config;
use braid_core::{ErrorCategory, board::usage::update_available, store::policy_store};
use serde_json::{Value, json};
use std::{env, fs, path::Path};

fn invalid(message: &str) -> Value {
    json!({"ok":false,"status":400,"error":message})
}

fn enabled(cfg: &Value) -> Value {
    let mut out = json!({});
    for id in config::agent_ids() {
        out[id] = config::is_agent_enabled(cfg, id).into();
    }
    out
}

// Opening the panel only reads the cache. Codex installations always update manually.
pub(super) fn cached_update(cfg: &Value) -> Value {
    let cache: Value = fs::read(paths().home.join("update-check.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let current = env!("CARGO_PKG_VERSION");
    let latest = text(&cache["latestVersion"]);
    let disabled =
        env::var("BRAID_NO_UPDATE_CHECK").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let exe = env::current_exe().unwrap_or_default();
    let git = exe.ancestors().any(|p| p.join(".git").exists());
    let remote = exe
        .to_string_lossy()
        .replace('\\', "/")
        .to_lowercase()
        .contains("/.codex/plugins/cache/braid/");
    let (mode, reason, command) = if git {
        (
            "local-git",
            "git-checkout",
            "git pull && npm run sync:ui && node bin/braid.mjs install".into(),
        )
    } else if remote {
        (
            "codex-remote-cache",
            "codex-remote-plugin",
            "Update Braid from Codex Plugins Manager (or reinstall from marketplace)".into(),
        )
    } else {
        let version = if !latest.is_empty()
            && latest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
        {
            latest
        } else {
            "latest"
        };
        (
            "codex-local-marketplace",
            "codex-local-plugin",
            format!("npm install -g @ricardozengg/braid@{version} && braid install --host codex"),
        )
    };
    json!({
        "current_version":current, "latest_version":cache["latestVersion"],
        "update_available":update_available(current,latest), "checked_at":cache["checkedAt"],
        "error":cache["error"], "update_check_enabled":cfg["updateCheck"]!=false,
        "disabled_by_env":disabled, "releases_url":"https://github.com/RicardoZengg/braid/releases",
        "install_mode":mode, "downgrade_reason":reason, "can_auto_update":false,
        "upgrade_command":command
    })
}

fn describe(loaded: &config::EffectiveConfig) -> Result<Value, String> {
    let mut out = json!({});
    for id in config::agent_ids() {
        let caps = &config::registry()["agents"][id]["capabilities"];
        let encoded = caps["effortEncodedInModel"] == true;
        let source = |key: &str| {
            loaded.overrides[format!("defaults.{id}.{key}")]["scope"]
                .as_str()
                .unwrap_or("builtin")
        };
        out[id] = json!({"efforts":caps["efforts"],"effortEncodedInModel":encoded});
        for (kind, model_key, effort_key) in [
            ("send", "model", "effort"),
            ("ask", "askModel", "askEffort"),
        ] {
            let resolved =
                config::resolve_model(loaded, id, &json!({"kind":kind})).map_err(core_error)?;
            let model = &resolved["model"];
            let effort = &resolved["effort"];
            let mut base = model.clone();
            let mut efforts = caps["efforts"].clone();
            let mut effort_source = source(effort_key);
            if encoded {
                efforts = config::efforts_for_target(id, text(model));
                if model.is_null() {
                    efforts = json!([]);
                } else if effort.is_string()
                    && let Some((s, _)) = text(model).rsplit_once('-')
                {
                    base = s.into();
                }
                let raw = text(&loaded.config["defaults"][id][model_key]);
                if effort_source == "builtin"
                    && raw.rsplit_once('-').is_some_and(|(_, tier)| {
                        matches!(tier, "low" | "medium" | "high" | "xhigh")
                    })
                {
                    effort_source = source(model_key);
                }
            }
            out[id][kind] = json!({"model":model,"baseModel":base,"effort":effort,
                "efforts":efforts,"modelSource":source(model_key),"effortSource":effort_source});
        }
    }
    Ok(out)
}

fn models(p: &Value, root: Option<&Path>) -> Result<Value, String> {
    let loaded = config::load_effective_config(&paths(), root, false).map_err(core_error)?;
    let cfg = &loaded.config;
    let mut args =
        json!({"target":p["target"],"refresh":p["refresh"]==true,"fast":p["fast"]==true});
    if text(&p["target"]).trim().is_empty() && p["refresh"] != true && p["includeDisabled"] != true
    {
        let deferred: Vec<_> = config::agent_ids()
            .iter()
            .filter(|id| {
                !config::is_agent_enabled(cfg, id)
                    || (matches!(id.as_str(), "claude" | "grok")
                        && cfg["ui"]["showSecondaryAgents"] != true)
            })
            .collect();
        args["deferTargets"] = json!(deferred);
    }
    let mut out = policy::models(&args, cfg)?;
    out["effective"] = describe(&loaded)?;
    Ok(out)
}

fn assign(p: &Value, root: Option<&Path>) -> Result<Value, String> {
    let target = text(&p["target"]).trim();
    let key = text(&p["key"]).trim();
    if target.is_empty() || key.is_empty() {
        return Ok(invalid("Config requires both target and key."));
    }
    let Some(value) = p.get("value").filter(|v| *v != "") else {
        return Ok(invalid("Config requires a non-empty value."));
    };
    if !config::agent_ids().iter().any(|id| id == target) {
        return Ok(invalid(&format!(
            "unknown target \"{target}\"; expected {}",
            config::agent_ids().join(", ")
        )));
    }
    let value = match value.as_str().map(str::trim) {
        Some("null") => Value::Null,
        Some(s) => {
            let bare = s.strip_prefix(['\'', '"']).unwrap_or(s);
            let bare = bare.strip_suffix(['\'', '"']).unwrap_or(bare);
            Value::from(if bare.is_empty() { s } else { bare })
        }
        None if value.is_null() => Value::Null,
        None => Value::String(value.to_string()),
    };
    let paths = paths();
    let patch = json!({"defaults":{(target):{(key):value}}});
    if let Err(e) = policy_store::patch_global_config(&paths.home, "global", &patch, None) {
        return Ok(invalid(&core_error(e)));
    }
    let loaded = config::load_effective_config(&paths, root, false).map_err(core_error)?;
    Ok(
        json!({"ok":true,"path":paths.home.join("config.json"),"group":"defaults",
        "target":target,"key":key,"value":value,"effective":describe(&loaded)?,
        "defaults":loaded.config["defaults"],"mappings":loaded.config["mappings"]}),
    )
}

fn settings(p: &Value, root: Option<&Path>, write: bool) -> Result<Value, String> {
    let paths = paths();
    let mut out = json!({"ok":true});
    let path = paths.home.join("config.json");
    if write {
        let patch = p.get("patch").unwrap_or(p);
        if !patch.is_object() {
            return Ok(invalid("settings:patch requires a patch object."));
        }
        if p.get("scope").is_some_and(|v| v != "global") {
            return Ok(invalid("settings:patch only supports global settings."));
        }
        let expected = p.get("routing_revision").map(text);
        match policy_store::patch_global_config(&paths.home, "global", patch, expected) {
            Ok(rev) => {
                if patch.get("routing").is_some() || expected.is_some() {
                    out["routing_revision"] = rev.into();
                }
            }
            Err(e) if e.category == ErrorCategory::StaleEvidence => {
                return Ok(json!({"ok":false,"status":409,"code":"ROUTING_CONFLICT",
                    "error":"Routing configuration changed. Reload and review your changes."}));
            }
            Err(e)
                if e.category == ErrorCategory::InvalidInput
                    && !patch["ui"]["theme"].is_null()
                    && !matches!(text(&patch["ui"]["theme"]), "system" | "light" | "dark") =>
            {
                return Ok(invalid("invalid ui.theme (expected system|light|dark)"));
            }
            Err(e) => return Ok(invalid(&core_error(e))),
        }
        out["path"] = json!(path);
    }
    let loaded = config::load_effective_config(&paths, root, false).map_err(core_error)?;
    if !write {
        out["config_path"] = json!(path);
        out["overrides"] = loaded.overrides;
        out["update"] = cached_update(&loaded.config);
        if p["includeTargets"] == true {
            out["targets"] = policy::targets()?;
        }
    }
    out["enabled_agents"] = enabled(&loaded.config);
    out["config"] = loaded.config;
    Ok(out)
}

pub(super) fn call(
    action: &str,
    payload: &Value,
    root: Option<&Path>,
    session: Option<&str>,
) -> Result<Value, String> {
    match action {
        "settings:get" | "settings:patch" => settings(payload, root, action == "settings:patch"),
        "config" => assign(payload, root),
        "models" => models(payload, root),
        "doctor" => policy::doctor(root),
        "routing:status" => routing::status(root),
        "routing:preview" => routing::preview(payload, root, session),
        "routing:reset" => routing::reset(payload),
        _ => Err("Unknown board action.".into()),
    }
}
