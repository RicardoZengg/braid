//! Routing previews are read-only. Only an explicit, isolated auto_safe launch reserves a slot.
use super::dispatch;
use crate::{
    Args, CliResult, args::MAX_INLINE_BYTES, config, home, now_ms, redact, root, timestamp_at,
    trajectory,
};
use braid_core::{observation::evaluate_route, reader::policy, store::policy_store};
use braid_runtime::targets::{is_executable_file, resolve_target_binary};
use serde_json::{Value, json};
use std::{cmp::Reverse, env, fs, path::Path};

fn rows(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn text(v: &Value) -> &str {
    v.as_str().filter(|s| !s.is_empty()).unwrap_or("-")
}

fn join(v: &Value, sep: &str) -> String {
    rows(v)
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(sep)
}

fn snapshot(now: u64) -> Value {
    let raw: Value = fs::read(home().join("routing-state.json"))
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .unwrap_or_default();
    let mut out = json!({"sessions":{},"cooldowns":{}});
    for (key, limit) in [("sessions", 256), ("cooldowns", 128)] {
        let Some(map) = raw[key].as_object() else {
            continue;
        };
        let mut active: Vec<_> = map
            .iter()
            .filter(|(_, item)| {
                if key == "sessions" {
                    item["updated_at"]
                        .as_u64()
                        .is_some_and(|t| t.saturating_add(86_400_000) > now)
                } else {
                    item["cooled_until"].as_u64().is_some_and(|t| t > now)
                }
            })
            .collect();
        active.sort_by_key(|(_, item)| Reverse(item["updated_at"].as_u64().unwrap_or(0)));
        for (id, row) in active.into_iter().take(limit) {
            out[key][id] = row.clone();
        }
    }
    out
}

fn cooldown(a: &Args, routing: &Value, state: &Value, now: u64) {
    let mut sessions = Vec::new();
    for (id, v) in state["sessions"].as_object().unwrap() {
        sessions.push(json!({"session_key":id,"count":v["count"].as_u64().unwrap_or(0),"updated_at":v["updated_at"]}));
    }
    let mut cooldowns = Vec::new();
    for (key, entry) in state["cooldowns"].as_object().unwrap() {
        let (target, model) = key.split_once("::").unwrap_or((key, ""));
        let reason = entry["last_reason"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .map(|s| {
                redact(s)
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(240)
                    .collect::<String>()
            });
        let failures = rows(&entry["failures"])
            .iter()
            .filter(|v| v.is_number())
            .count()
            .min(16);
        cooldowns.push(json!({"target":target,"model":model,"key":key,"failures":failures,"cooled_until":entry["cooled_until"],"last_reason":reason,"updated_at":entry["updated_at"].as_u64().unwrap_or(now)}));
    }
    for items in [&mut sessions, &mut cooldowns] {
        items.sort_by_key(|v| Reverse(v["updated_at"].as_u64().unwrap_or(0)));
    }
    let profile = &routing["profiles"][routing["activeProfile"].as_str().unwrap_or_default()];
    let limit = profile["maxAutoDelegatesPerSession"]
        .as_u64()
        .or_else(|| routing["maxAutoDelegatesPerSession"].as_u64())
        .unwrap_or(3);
    if a.flag("json") {
        println!(
            "{:#}",
            json!({"now":now,"cooldowns":cooldowns,"sessions":sessions,"max_auto_delegates_per_session":limit})
        );
    } else {
        println!("active cooldowns: {}", cooldowns.len());
        for c in cooldowns {
            let model = c["model"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or("default");
            println!(
                "  - {}::{model} until {} ({})",
                text(&c["target"]),
                timestamp_at(c["cooled_until"].as_u64().unwrap()),
                text(&c["last_reason"])
            );
        }
        println!("session auto-delegates: {}", sessions.len());
        for s in sessions {
            println!("  - {}: {}/{limit}", text(&s["session_key"]), s["count"]);
        }
    }
}

fn print_route(v: &Value) {
    println!("decision: {}", text(&v["decision"]));
    println!(
        "mode: {} | scenario: {} | isolation: {} | caller_host: {}",
        text(&v["mode"]),
        text(&v["scenario"]),
        text(&v["required_isolation"]),
        text(&v["caller_host"])
    );
    let rec = &v["recommended"];
    if rec.is_object() {
        let options = join(&rec["isolation_options"], ",");
        println!(
            "recommended: {} (model: {}, effort: {}) isolation_options: {}",
            text(&rec["target"]),
            text(&rec["model"]),
            text(&rec["effort"]),
            if options.is_empty() { "none" } else { &options }
        );
    } else {
        println!("recommended: (none — keep local)");
    }
    let b = &v["session_budget"];
    println!(
        "routing_depth: {} | session_budget: {}/{} (remaining {})",
        v["routing_depth"], b["used"], b["limit"], b["remaining"]
    );
    if let Some(s) = v["auto_safe_isolation"].as_str() {
        println!("auto_safe_isolation: {s}");
    }
    if let Some(sent) = v["dispatched"].as_bool() {
        let reason = v["reason"]
            .as_str()
            .map(|s| format!(" ({s})"))
            .unwrap_or_default();
        println!("dispatched: {sent}{reason}");
    }
    for key in ["error", "job_id"] {
        if let Some(s) = v[key].as_str() {
            println!("{key}: {s}");
        }
    }
    if !rows(&v["matched_rules"]).is_empty() {
        println!("matched_rules: {}", join(&v["matched_rules"], ", "));
    }
    let redaction = &v["redaction"];
    if redaction["has_secrets"] == true {
        println!(
            "redaction: {} secret(s) detected ({})",
            redaction["detected_count"],
            join(&redaction["types"], ", ")
        );
    }
    if !rows(&v["excluded"]).is_empty() {
        println!("excluded:");
        for entry in rows(&v["excluded"]) {
            println!(
                "  - {}: {}",
                text(&entry["target"]),
                join(&entry["reasons"], ", ")
            );
        }
    }
    println!("summary: {}", text(&v["summary"]));
}

fn execute(
    a: &Args,
    result: &mut Value,
    prompt: &str,
    session: Option<&str>,
    workspace: &str,
) -> CliResult<()> {
    result["dispatched"] = json!(false);
    if prompt.trim().is_empty() || prompt.len() > MAX_INLINE_BYTES {
        result["reason"] = json!("invalid_prompt");
        result["error"] = if prompt.trim().is_empty() {
            json!(
                "route --execute requires a non-empty task via --prompt, --prompt-file, or --stdin"
            )
        } else {
            json!(format!(
                "task prompt exceeds {MAX_INLINE_BYTES} bytes ceiling"
            ))
        };
        return Ok(());
    }
    if result["decision"] != "auto_safe" {
        result["reason"] = json!(if rows(&result["matched_rules"])
            .iter()
            .any(|r| r == "session_budget_exhausted")
        {
            "session_budget_exhausted"
        } else {
            "policy_denied"
        });
        return Ok(());
    }
    let host = result["caller_host"].as_str().unwrap_or("cli");
    let default_key = format!("workspace:{workspace}:{host}");
    let key = session.unwrap_or(&default_key);
    let limit = result["session_budget"]["limit"]
        .as_u64()
        .ok_or("invalid route session budget")?;
    let now = now_ms();
    let slot = policy_store::reserve_session_slot(&home(), key, limit, now)?;
    if slot["ok"] != true {
        result["reason"] = json!("session_budget_exhausted");
        result["session_budget"] = json!({"used":slot["count"], "limit":limit,"remaining":0});
        return Ok(());
    }
    let rec = &result["recommended"];
    let readonly = result["auto_safe_isolation"] == "readonly"
        || text(&result["required_isolation"]).contains("readonly");
    let worktree = result["auto_safe_isolation"] == "worktree";
    // Do not pass through unrelated send flags such as --raw or --writable.
    let mut opts = json!({"to":rec["target"],"model":rec["model"],"effort":rec["effort"],"config":a.get("config"),"callerHost":result["caller_host"],"callerSession":session});
    if readonly {
        opts["readonly"] = json!(true);
    }
    if worktree {
        opts["worktree"] = a
            .get("worktree")
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("auto"))
            .map_or(json!(true), Value::from);
    }
    let args = Args {
        cmd: "send".to_owned(),
        opts,
        pos: vec![],
        raw: vec![],
    };
    let failure = match dispatch::send(&args, prompt) {
        Ok(job) if readonly && job["readonly"] != true => (
            "isolation_failed",
            "readonly isolation was not applied to the dispatched job".into(),
        ),
        Ok(job) if worktree && job["worktree_path"].is_null() => (
            "isolation_failed",
            "worktree isolation was not created for the dispatched job".into(),
        ),
        Ok(job) => {
            result["dispatched"] = json!(true);
            result["job_id"] = job["id"].clone();
            result["job"] = job;
            return Ok(());
        }
        Err(e) => {
            policy_store::release_reservation(&home(), key, now)?;
            let message = e.to_string();
            let reason = if worktree && message.contains("worktree") {
                "isolation_failed"
            } else {
                "launch_failed"
            };
            (reason, message)
        }
    };
    result["reason"] = json!(failure.0);
    result["error"] = json!(redact(&failure.1));
    Ok(())
}

fn env_text(key: &str) -> Option<String> {
    env::var(key)
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

pub fn run(a: &Args) -> CliResult {
    let action = a.pos.first().map(String::as_str);
    let now = now_ms();
    if action == Some("reset") {
        let all = a.flag("all");
        let removed = policy_store::reset_routing_state(
            &home(),
            a.get("target"),
            a.get("model"),
            all,
            all,
            now,
        )?;
        if a.flag("json") {
            println!(
                "{:#}",
                json!({"ok":true,"all":all,"sessions_reset":all,"removed_cooldowns":removed})
            );
        } else {
            println!(
                "routing state reset: {removed} cooldown(s), sessions {}",
                if all { "cleared" } else { "kept" }
            );
        }
        return Ok(0);
    }
    let cwd = env::current_dir()?;
    let cfg = config(a, &cwd)?.config;
    let state = snapshot(now);
    if action == Some("cooldown") {
        cooldown(a, &cfg["routing"], &state, now);
        return Ok(0);
    }
    let prompt = if let Some(s) = a.get("prompt") {
        s.to_owned()
    } else if a.get("promptFile").is_some() || a.flag("stdin") {
        a.raw_prompt()?
    } else {
        String::new()
    };
    if !a.flag("execute") && prompt.len() > MAX_INLINE_BYTES {
        return Err(format!("task prompt exceeds {MAX_INLINE_BYTES} bytes ceiling; reference files in the workspace instead of inlining them.").into());
    }
    let files = rows(&a.opts["files"])
        .iter()
        .filter_map(Value::as_str)
        .flat_map(|s| s.split(','))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    let mut host = a
        .get("callerHost")
        .and_then(policy::normalize_host_id)
        .or_else(|| env_text("BRAID_CALLER_HOST").and_then(|s| policy::normalize_host_id(&s)));
    let explicit = a.get("session").map(str::trim).filter(|s| !s.is_empty());
    let mut session = explicit
        .map(str::to_owned)
        .or_else(|| env_text("BRAID_CALLER_SESSION_ID"));
    if session.is_none()
        && matches!(host.as_deref(), None | Some("agy"))
        && let Some(id) = env_text("ANTIGRAVITY_CONVERSATION_ID")
    {
        host = Some("agy".into());
        session = Some(id);
    }
    let dir = trajectory(&root()?)?;
    let workspace = dir
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.rsplit('-').next())
        .ok_or("invalid workspace key")?;
    let git = cwd.ancestors().take(64).any(|p| {
        p.join(".git").exists()
            || ["HEAD", "objects", "refs"]
                .iter()
                .all(|k| p.join(k).exists())
    });
    let available = policy::agent_ids()
        .iter()
        .filter(|id| {
            resolve_target_binary(id).is_some_and(|s| {
                let path = Path::new(&s);
                !path.is_absolute() || is_executable_file(path, true)
            })
        })
        .collect::<Vec<_>>();
    let worktree = a.flag("worktree") || a.get("worktree").is_some_and(|s| !s.is_empty());
    let request = json!({"cwd":cwd,"scenario":a.get("scenario").or(action).unwrap_or("default"),"prompt":prompt,"callerHost":host,"sessionId":explicit,
        "requireReadonly":a.flag("readonly"),"requireWorktree":worktree,"worktree":a.opts["worktree"],"effort":a.get("effort"),"files":files});
    let facts = json!({"cwd":cwd,"config":cfg,"agentSpecs":policy::registry()["agents"],"targetOrder":policy::agent_ids(),"available":available,
        "routingState":state,"now":now,"isGitRepo":git,"workspaceKey":workspace,"env":{"BRAID_CALLER_SESSION_ID":session,"BRAID_ROUTING_DEPTH":env_text("BRAID_ROUTING_DEPTH")}});
    let mut result = evaluate_route(&request, &facts);
    if a.flag("execute") {
        execute(a, &mut result, &prompt, session.as_deref(), workspace)?;
    }
    if a.flag("json") {
        println!("{result:#}");
    } else {
        print_route(&result);
    }
    Ok(i32::from(!result["error"].is_null()))
}
