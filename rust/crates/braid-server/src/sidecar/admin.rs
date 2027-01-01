//! Native implementations of the sidecar's session-independent control actions.
//!
//! Settings read the cached update snapshot; only an explicit check contacts the release service.

mod catalog;

use braid_core::reader::policy::{self, EffectiveConfig};
use braid_core::{board, observation, reader, store};
use serde_json::{Value, json};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

fn error_reply(error: braid_core::CoreError) -> (u16, Value) {
    let category = format!("{:?}", error.category);
    let status = match error.category {
        braid_core::ErrorCategory::InvalidInput => 400,
        braid_core::ErrorCategory::Unauthorized => 403,
        braid_core::ErrorCategory::NotFound => 404,
        braid_core::ErrorCategory::StaleEvidence => 409,
        braid_core::ErrorCategory::CorruptState | braid_core::ErrorCategory::ExecutionFailed => 500,
        braid_core::ErrorCategory::CapabilityUnavailable => 501,
    };
    (
        status,
        json!({"ok":false,"error":category.to_ascii_lowercase()}),
    )
}

fn read_json(path: &Path) -> Value {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

fn load(ctx: &super::Control, include_routing: bool) -> Result<EffectiveConfig, (u16, Value)> {
    policy::load_effective_config(&super::paths(), Some(&ctx.workspace), include_routing)
        .map_err(error_reply)
}

fn enabled_agents(config: &Value) -> Value {
    let mut out = serde_json::Map::new();
    for id in policy::agent_ids() {
        out.insert(id.clone(), policy::is_agent_enabled(config, id).into());
    }
    out.into()
}

fn config_path() -> PathBuf {
    super::home().join("config.json")
}

fn target_ids() -> Vec<&'static str> {
    policy::agent_ids().iter().map(String::as_str).collect()
}

fn settings_get(ctx: &super::Control) -> super::Reply {
    let loaded = load(ctx, false)?;
    let mut body = json!({
        "ok": true,
        "config": loaded.config,
        "overrides": loaded.overrides,
        "enabled_agents": enabled_agents(&loaded.config),
        "config_path": config_path(),
    });
    body["update"] = update_snapshot(
        &read_json(&super::home().join("update-check.json")),
        true,
        ctx.host,
    );
    if ctx.payload["includeTargets"] == true {
        body["targets"] = catalog::targets();
    }
    Ok(body)
}

fn update_snapshot(cache: &Value, skipped: bool, host: &str) -> Value {
    let current = env!("CARGO_PKG_VERSION");
    let latest = cache["latestVersion"]
        .as_str()
        .or_else(|| cache["latest_version"].as_str());
    let mode = install_mode(latest, host);
    json!({
        "ok": cache["error"].is_null(),
        "current_version": current,
        "latest_version": latest,
        "update_available": latest.is_some_and(|v| board::usage::update_available(current, v)),
        "releases_url": "https://github.com/RicardoZengg/braid/releases",
        "cached": latest.is_some(),
        "skipped": skipped,
        "checked_at": cache["checkedAt"].as_str().or_else(|| cache["checked_at"].as_str()),
        "install_mode": mode["install_mode"],
        "can_auto_update": mode["can_auto_update"],
        "upgrade_command": mode["upgrade_command"],
    })
}

fn settings_patch(ctx: &super::Control) -> super::Reply {
    if ctx
        .payload
        .get("scope")
        .is_some_and(|scope| scope != "global")
    {
        return Err(super::fail(
            400,
            "settings:patch only supports global settings.",
        ));
    }
    let patch = ctx.payload.get("patch").unwrap_or(&ctx.payload);
    if !patch.is_object() {
        return Err(super::fail(400, "settings:patch requires a patch object."));
    }
    let expected = ctx.payload.get("routing_revision").map(super::text);
    let revision =
        store::policy_store::patch_global_config(&super::home(), "global", patch, expected)
            .map_err(|err| match err.category {
                braid_core::ErrorCategory::StaleEvidence => (
                    409,
                    json!({
                        "ok":false, "code":"ROUTING_CONFLICT",
                        "error":"Routing configuration changed. Reload and review your changes."
                    }),
                ),
                _ => error_reply(err),
            })?;
    let loaded = load(ctx, false)?;
    let mut body = json!({
        "ok": true,
        "path": config_path(),
        "config": loaded.config,
        "enabled_agents": enabled_agents(&loaded.config),
    });
    if patch.get("routing").is_some() || ctx.payload.get("routing_revision").is_some() {
        body["routing_revision"] = revision.into();
    }
    Ok(body)
}

fn config_set(ctx: &super::Control) -> super::Reply {
    let target = super::text(&ctx.payload["target"]).trim();
    let key = super::text(&ctx.payload["key"]).trim();
    if target.is_empty() || key.is_empty() {
        return Err(super::fail(400, "Config requires both target and key."));
    }
    let Some(value) = ctx.payload.get("value") else {
        return Err(super::fail(400, "Config requires a non-empty value."));
    };
    if value == "" {
        return Err(super::fail(400, "Config requires a non-empty value."));
    }
    let patch = json!({"defaults": {target: {key: value}}});
    let revision = store::policy_store::patch_global_config(&super::home(), "global", &patch, None)
        .map_err(error_reply)?;
    let loaded = load(ctx, false)?;
    Ok(json!({
        "ok": true,
        "path": config_path(),
        "target": target,
        "key": key,
        "value": value,
        "routing_revision": revision,
        "config": loaded.config,
        "enabled_agents": enabled_agents(&loaded.config),
        "effective": catalog::effective_models(&loaded),
        "defaults": loaded.config["defaults"],
        "mappings": loaded.config["mappings"],
    }))
}

fn routing_state() -> Value {
    read_json(&super::home().join("routing-state.json"))
}

fn active_cooldowns(state: &Value, now: u64) -> Value {
    let mut out = serde_json::Map::new();
    if let Some(map) = state["cooldowns"].as_object() {
        for (key, row) in map {
            if row["cooled_until"]
                .as_u64()
                .is_some_and(|until| until > now)
            {
                out.insert(key.clone(), row.clone());
            }
        }
    }
    out.into()
}

fn session_rows(state: &Value) -> Value {
    let mut out = Vec::new();
    if let Some(map) = state["sessions"].as_object() {
        for (key, row) in map {
            out.push(
                json!({"session_key":key,"count":row["count"],"updated_at":row["updated_at"]}),
            );
        }
    }
    out.into()
}

fn routing_revision() -> String {
    let path = config_path();
    let bytes = fs::read(path).unwrap_or_else(|_| b"{}".to_vec());
    store::policy_store::routing_revision(&bytes).unwrap_or_default()
}

fn is_git_workspace(path: &Path) -> bool {
    let mut cur = path.to_path_buf();
    for _ in 0..64 {
        if cur.join(".git").exists() {
            return true;
        }
        if !cur.pop() {
            break;
        }
    }
    false
}

fn routing_status(ctx: &super::Control) -> super::Reply {
    let loaded = load(ctx, true)?;
    let global = loaded
        .routing_layers
        .as_ref()
        .and_then(|layers| layers.iter().find(|v| v["scope"] == "global"))
        .map(|v| v["routing"].clone())
        .unwrap_or_else(|| json!({}));
    let state = routing_state();
    let now = super::now_ms().max(0) as u64;
    let mut overrides = loaded.routing_layers.clone().unwrap_or_default();
    overrides.retain(|v| v["scope"] != "global");
    let mut effective = loaded.config["routing"].clone();
    if !effective.is_object() {
        effective = json!({});
    }
    Ok(json!({
        "ok": true,
        "now": now,
        "routing": loaded.config["routing"],
        "global_routing": global,
        "routing_presets": [],
        "global_routing_ui": loaded.global_routing_ui.unwrap_or_else(|| json!({})),
        "routing_revision": routing_revision(),
        "routing_overrides": overrides,
        "effective_routing": effective,
        "ui": loaded.config["ui"],
        "overrides": loaded.overrides,
        "config_path": config_path(),
        "enabled_agents": enabled_agents(&loaded.config),
        "max_auto_delegates_per_session": loaded.config["routing"]["maxAutoDelegatesPerSession"].as_i64().unwrap_or(3),
        "cooldowns": active_cooldowns(&state, now),
        "sessions": session_rows(&state),
    }))
}

fn routing_preview(ctx: &super::Control) -> super::Reply {
    let source = if ctx.payload["source"] == "draft" {
        "draft"
    } else {
        "effective"
    };
    let prompt = super::text(&ctx.payload["prompt"]);
    if prompt.trim().is_empty() {
        return Err(super::fail(400, "Preview requires a task description."));
    }
    if source == "draft" && !ctx.payload["routing"].is_object() {
        return Err(super::fail(400, "Preview draft must be a routing object."));
    }
    let paths = super::paths();
    let draft = (source == "draft").then(|| ctx.payload["routing"].to_string());
    let loaded = policy::load_config_with_draft(
        &paths,
        Some(&ctx.workspace),
        true,
        draft.as_deref().map(str::as_bytes),
    )
    .map_err(error_reply)?;
    let available: Vec<&str> = target_ids()
        .into_iter()
        .filter(|id| braid_runtime::targets::resolve_target_binary(id).is_some())
        .collect();
    let req = json!({
        "cwd": ctx.workspace,
        "scenario": super::text(&ctx.payload["scenario"]).trim().if_empty_then("default"),
        "prompt": prompt,
        "callerHost": super::text(&ctx.payload["callerHost"]),
        "sessionId": super::text(&ctx.payload["sessionId"]),
        "requireReadonly": ctx.payload["requireReadonly"] == true,
        "requireWorktree": ctx.payload["requireWorktree"] == true,
        "effort": ctx.payload["effort"],
        "files": ctx.payload["files"].as_array().cloned().unwrap_or_default(),
    });
    let facts = json!({
        "cwd": ctx.workspace,
        "now": super::now_ms().max(0),
        "agentSpecs": policy::registry()["agents"],
        "targetOrder": target_ids(),
        "available": available,
        "isGitRepo": is_git_workspace(&ctx.workspace),
        "config": loaded.config,
        "routingState": routing_state(),
        "env": {"BRAID_ROUTING_DEPTH": 0, "BRAID_CALLER_HOST": Value::Null, "BRAID_CALLER_SESSION_ID": Value::Null},
    });
    let evaluation = observation::evaluate_route(&req, &facts);
    let attempts = evaluation["candidates"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let order: Vec<Value> = attempts
        .iter()
        .filter_map(|v| v["target"].as_str().map(Value::from))
        .collect();
    Ok(json!({
        "ok": true,
        "source": source,
        "effective_mode": evaluation["mode"],
        "matched_rules": evaluation["matched_rules"],
        "attempt_order": order,
        "attempts": attempts,
        "candidates": evaluation["candidates"],
        "exclusions": evaluation["excluded"],
        "remaining_budget": evaluation["session_budget"]["remaining"],
        "decision": evaluation["decision"],
        "summary": evaluation["summary"],
        "evaluation": evaluation,
    }))
}

fn routing_reset(ctx: &super::Control) -> super::Reply {
    let all = ctx.payload["all"] == true;
    let target = super::text(&ctx.payload["target"]).trim();
    let model = super::text(&ctx.payload["model"]).trim();
    let sessions = all || ctx.payload["sessions"] == true;
    let removed = store::policy_store::reset_routing_state(
        &super::home(),
        (!target.is_empty()).then_some(target),
        (!model.is_empty()).then_some(model),
        sessions,
        all,
        super::now_ms().max(0) as u64,
    )
    .map_err(error_reply)?;
    let state = routing_state();
    let now = super::now_ms().max(0) as u64;
    Ok(json!({
        "ok": true,
        "all": all,
        "sessions_reset": sessions,
        "removed_cooldowns": removed,
        "cooldowns": active_cooldowns(&state, now),
        "sessions": session_rows(&state),
    }))
}

fn directory_bytes(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    entries
        .flatten()
        .map(|entry| {
            let p = entry.path();
            let Ok(kind) = entry.file_type() else {
                return 0;
            };
            if kind.is_dir() {
                directory_bytes(&p)
            } else if kind.is_file() {
                entry.metadata().map(|m| m.len()).unwrap_or(0)
            } else {
                0
            }
        })
        .sum()
}

fn trajectory_dirs(ctx: &super::Control, all: bool) -> Vec<PathBuf> {
    if !all {
        return super::family(&ctx.workspace);
    }
    all_trajectories()
}

pub(super) fn all_trajectories() -> Vec<PathBuf> {
    let root = super::home().join("trajectories");
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            entry
                .file_type()
                .ok()
                .filter(|kind| kind.is_dir())
                .map(|_| entry.path())
        })
        .collect()
}

fn doctor(ctx: &super::Control) -> super::Reply {
    let dir = super::trajectory(&ctx.workspace);
    let state = reader::state::load_state(&dir).map_err(error_reply)?;
    let facts = json!({
        "workspace": ctx.workspace,
        "trajectory_bytes": directory_bytes(&dir),
        "pending_artifacts": state["pending_artifacts"],
        "jobs": state["jobs"],
        "worktrees": [],
        "lock": {"present": dir.join("state.lock").exists(), "symlink": false},
        "can_delete": false,
        "has_config": dir.join("config.json").exists(),
        "extra_files": [],
        "dead_repo_entries": 0,
    });
    let mut report = catalog::doctor();
    report["hygiene"] = board::usage::doctor(&facts);
    Ok(report)
}

fn usage(ctx: &super::Control) -> super::Reply {
    let all = ctx.payload["allWorkspaces"] == true || ctx.payload["all"] == true;
    let days = ctx.payload["days"]
        .as_f64()
        .or_else(|| ctx.payload["days"].as_u64().map(|n| n as f64))
        .unwrap_or(30.0);
    let mut jobs = Vec::new();
    for dir in trajectory_dirs(ctx, all) {
        if let Ok(state) = reader::state::load_state(&dir) {
            let root = state["workspace_root"]
                .as_str()
                .unwrap_or_else(|| ctx.workspace.to_str().unwrap_or_default());
            for job in state["jobs"].as_array().into_iter().flatten() {
                let mut row = job.clone();
                if row["workspace"].is_null() {
                    row["workspace"] = root.into();
                }
                jobs.push(row);
            }
        }
    }
    Ok(board::usage::ledger(
        &jobs,
        (!all).then(|| ctx.workspace.to_str().unwrap_or_default()),
        all,
        Some(days),
        &super::timestamp(),
    ))
}

fn open_config(ctx: &super::Control) -> super::Reply {
    let path = config_path();
    if !path.exists() {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| super::fail(500, e.to_string()))?;
        }
        fs::write(&path, b"{}\n").map_err(|e| super::fail(500, e.to_string()))?;
    }
    if ctx.payload["dryRun"] == true {
        Ok(json!({"ok":true,"path":path,"dry_run":true}))
    } else {
        // The native sidecar has no host-specific GUI process to invoke.  Returning the path
        // mirrors the JS fallback and lets the bridge open it in the owning host.
        Ok(json!({"ok":true,"path":path}))
    }
}

fn update_endpoint() -> String {
    env::var("BRAID_UPDATE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "https://api.github.com/repos/RicardoZengg/braid/releases/latest".into())
}

fn valid_version(raw: &str) -> bool {
    let raw = raw.trim().trim_start_matches(['v', 'V']);
    let (base, pre) = raw.split_once('-').map_or((raw, ""), |(a, b)| (a, b));
    base.split('.').count() == 3
        && base
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        && pre
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

fn install_mode(latest: Option<&str>, host: &str) -> Value {
    let exe = env::current_exe().unwrap_or_default();
    let root = exe
        .ancestors()
        .find(|candidate| candidate.join(".git").exists())
        .or_else(|| exe.parent())
        .unwrap_or_else(|| Path::new("."));
    let (mode, downgrade_reason, command) = if root.join(".git").exists() {
        (
            "local-git",
            Some("git-checkout"),
            "git pull && npm run sync:ui && node bin/braid.mjs install".to_owned(),
        )
    } else {
        let writable = root
            .metadata()
            .map(|m| !m.permissions().readonly())
            .unwrap_or(false);
        let version = latest.filter(|v| valid_version(v)).unwrap_or("latest");
        (
            "global-npm",
            (!writable).then_some("readonly-prefix"),
            format!("npm install -g @ricardozengg/braid@{version} && braid install --host {host}"),
        )
    };
    json!({
        "install_mode": mode,
        "downgrade_reason": downgrade_reason,
        "can_auto_update": downgrade_reason.is_none(),
        "upgrade_command": command,
    })
}

fn update_check(host: &str) -> super::Reply {
    let mut cache = read_json(&super::home().join("update-check.json"));
    let current = env!("CARGO_PKG_VERSION");
    let offline = env::var("BRAID_NO_UPDATE_CHECK")
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    if !offline {
        let endpoint = update_endpoint();
        let fetch = braid_runtime::delivery::http_agent(Duration::from_millis(4000))
            .get(endpoint.as_str())
            .header("Accept", "application/vnd.github+json, application/json")
            .header("User-Agent", format!("braid/{current}"))
            .call();
        if let Ok(mut response) = fetch
            && response.status().is_success()
            && let Ok(bytes) = response.body_mut().read_to_vec()
            && let Ok(remote) = serde_json::from_slice::<Value>(&bytes)
        {
            let raw = remote["tag_name"]
                .as_str()
                .filter(|_| remote["draft"] != true)
                .or_else(|| remote["version"].as_str())
                .unwrap_or_default()
                .trim()
                .trim_start_matches(['v', 'V']);
            if valid_version(raw) {
                cache["latestVersion"] = raw.into();
                cache["error"] = Value::Null;
                cache["checkedAt"] = super::timestamp().into();
                let _ = fs::create_dir_all(super::home());
                let _ = fs::write(
                    super::home().join("update-check.json"),
                    serde_json::to_vec_pretty(&cache).unwrap_or_default(),
                );
            }
        }
    }
    let mut update = update_snapshot(&cache, offline, host);
    update["reason"] = json!(offline.then_some("disabled"));
    Ok(json!({"ok":true,"update":update}))
}

fn update_apply(ctx: &super::Control) -> super::Reply {
    let cache = read_json(&super::home().join("update-check.json"));
    let latest = ctx
        .payload
        .get("version")
        .and_then(Value::as_str)
        .or_else(|| cache["latestVersion"].as_str());
    let Some(version) = latest.filter(|v| valid_version(v)) else {
        return Ok(json!({"ok":false,"applied":false,"error":"Invalid target version."}));
    };
    let mode = install_mode(Some(version), ctx.host);
    let running = trajectory_dirs(ctx, true)
        .into_iter()
        .filter_map(|dir| reader::state::load_state(&dir).ok())
        .flat_map(|state| state["jobs"].as_array().cloned().unwrap_or_default())
        .filter(|job| matches!(job["status"].as_str(), Some("running" | "queued")))
        .collect::<Vec<_>>();
    let mut result = json!({
        "ok": false,
        "applied": false,
        "downgraded": true,
        "target_version": version,
        "install_mode": mode["install_mode"],
        "upgrade_command": mode["upgrade_command"],
    });
    if !running.is_empty() {
        result["reason"] = "running-jobs".into();
        result["running_jobs"] = running.into();
        result["message"] = "Cannot auto-update while delegated jobs are running or queued.".into();
    } else {
        result["reason"] = mode["downgrade_reason"].clone().take();
        if result["reason"].is_null() {
            result["reason"] = "native-update-disabled".into();
        }
        result["message"] =
            "Automatic update is unavailable; run the documented upgrade command manually.".into();
    }
    Ok(result)
}

pub(super) fn execute(ctx: &super::Control) -> super::Reply {
    match ctx.action.as_str() {
        "settings:get" => settings_get(ctx),
        "settings:patch" => settings_patch(ctx),
        "config" => config_set(ctx),
        "models" => catalog::models(ctx),
        "routing:status" => routing_status(ctx),
        "routing:preview" => routing_preview(ctx),
        "routing:reset" => routing_reset(ctx),
        "doctor" => doctor(ctx),
        "usage" => usage(ctx),
        "open-config" => open_config(ctx),
        "update:check" => update_check(ctx.host),
        "update:apply" => update_apply(ctx),
        _ => Err(super::fail(
            400,
            format!("Unknown administrative action \"{}\"", ctx.action),
        )),
    }
}

trait IfEmptyThen {
    fn if_empty_then(self, fallback: &str) -> String;
}

impl IfEmptyThen for &str {
    fn if_empty_then(self, fallback: &str) -> String {
        if self.is_empty() {
            fallback.into()
        } else {
            self.into()
        }
    }
}
