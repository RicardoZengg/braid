//! Host facts for read-only policy queries. Never reserve a slot or execute a harness.
use super::{core_error, iso_time, now_ms, paths, redact, text};
use braid_core::{
    board::usage,
    observation::evaluate_route,
    reader::{policy, state, workspace},
};
use braid_runtime::targets::{is_executable_file, resolve_target_binary};
use serde_json::{Value, json};
use std::{
    cmp::Reverse,
    collections::BTreeMap,
    env, fs,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};

mod models;
// Share the CLI's data-only Cordis parser, not its binary/network probes.
#[path = "../../../braid-cli/src/commands/admin/profiles.rs"]
mod profiles;

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn read_json(path: impl AsRef<Path>) -> Value {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn binary(id: &str) -> Option<String> {
    // Like routing.mjs, cache PATH misses but recheck executable files and explicit overrides.
    if let Ok(path) = env::var(text(&policy::registry()["agents"][id]["binary"]["envVar"]))
        && !path.is_empty()
    {
        return Some(path);
    }
    type Cache = BTreeMap<String, (Instant, Option<String>)>;
    static CACHE: Mutex<Cache> = Mutex::new(BTreeMap::new());
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, path)) = cache.get(id)
        && at.elapsed() < Duration::from_secs(30)
        && path
            .as_ref()
            .is_none_or(|p| is_executable_file(p.as_ref(), true))
    {
        return path.clone();
    }
    let found = resolve_target_binary(id);
    cache.insert(id.into(), (Instant::now(), found.clone()));
    found
}

pub(super) fn routing_state(now: u64) -> Value {
    let raw = read_json(paths().home.join("routing-state.json"));
    let mut out = json!({"sessions":{},"cooldowns":{}});
    for (key, limit) in [("sessions", 256), ("cooldowns", 128)] {
        let Some(map) = raw[key].as_object() else {
            continue;
        };
        let mut rows: Vec<_> = map
            .iter()
            .filter(|(_, row)| {
                if key == "sessions" {
                    row["updated_at"]
                        .as_u64()
                        .is_some_and(|t| t.saturating_add(86_400_000) > now)
                } else {
                    row["cooled_until"].as_u64().is_some_and(|t| t > now)
                }
            })
            .collect();
        rows.sort_by_key(|(_, row)| Reverse(row["updated_at"].as_u64().unwrap_or_default()));
        for (id, row) in rows.into_iter().take(limit) {
            let at = row["updated_at"].as_u64().unwrap_or(now);
            out[key][id] = if key == "sessions" {
                json!({"count":row["count"].as_u64().unwrap_or_default(),"updated_at":at})
            } else {
                let reason = row["last_reason"]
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
                let mut failures: Vec<_> = list(&row["failures"])
                    .iter()
                    .filter(|v| v.is_number())
                    .rev()
                    .take(16)
                    .collect();
                failures.reverse();
                json!({"failures":failures,"cooled_until":row["cooled_until"],"last_reason":reason,"updated_at":at})
            };
        }
    }
    out
}

pub(super) fn preview(
    request: &Value,
    cwd: &Path,
    config: &Value,
    host: Option<&str>,
    session: Option<&str>,
) -> Result<Value, String> {
    let now = now_ms();
    let root = workspace::repo_root(cwd, None).map_err(core_error)?;
    let dir = workspace::workspace_trajectory_dir(&paths().home, &root).map_err(core_error)?;
    let key = dir
        .file_name()
        .and_then(|s| s.to_str())
        .and_then(|s| s.rsplit('-').next());
    let available: Vec<_> = policy::agent_ids()
        .iter()
        .filter(|id| {
            binary(id).is_some_and(|p| {
                let path = Path::new(&p);
                !path.is_absolute() || is_executable_file(path, true)
            })
        })
        .collect();
    let git = cwd.ancestors().take(64).any(|p| {
        p.join(".git").exists()
            || ["HEAD", "objects", "refs"]
                .iter()
                .all(|k| p.join(k).exists())
    });
    let caller = host
        .map(str::to_owned)
        .or_else(|| env::var("BRAID_CALLER_HOST").ok());
    let session = session
        .map(str::to_owned)
        .or_else(|| env::var("BRAID_CALLER_SESSION_ID").ok());
    let facts = json!({
        "config":config, "agentSpecs":policy::registry()["agents"], "targetOrder":policy::agent_ids(),
        "now":now, "routingState":routing_state(now), "available":available,
        "cwd":cwd, "isGitRepo":git, "workspaceKey":key,
        "env":{
            "BRAID_CALLER_HOST":caller.as_deref().and_then(policy::normalize_host_id),
            "BRAID_CALLER_SESSION_ID":session,
            "ANTIGRAVITY_CONVERSATION_ID":env::var("ANTIGRAVITY_CONVERSATION_ID").ok(),
            "BRAID_ROUTING_DEPTH":env::var("BRAID_ROUTING_DEPTH").ok()
        }
    });
    Ok(evaluate_route(request, &facts))
}

pub(super) fn route(
    args: &Value,
    cwd: &Path,
    host: Option<&str>,
    session: Option<&str>,
) -> Result<Value, String> {
    let config = policy::load_effective_config(&paths(), Some(cwd), false).map_err(core_error)?;
    let worktree = args["worktree"] == true || !text(&args["worktree"]).trim().is_empty();
    let files = match &args["files"] {
        Value::String(path) => json!([path]),
        value => json!(list(value)),
    };
    let request = json!({
        "cwd":cwd, "scenario":args["scenario"], "prompt":text(&args["prompt"]),
        "callerHost":policy::normalize_host_id(text(&args["caller_host"])),
        "requireReadonly":args["readonly"] == true, "requireWorktree":worktree,
        "effort":args["effort"], "sessionId":args["session"], "files":files
    });
    preview(&request, cwd, &config.config, host, session)
}

pub(super) fn targets() -> Result<Value, String> {
    let mut out = json!({});
    for id in policy::agent_ids() {
        let path = binary(id).filter(|p| is_executable_file(p.as_ref(), true));
        out[id] = policy::discover_target(id, &json!({"env":path,"executable":[path]}))
            .map_err(core_error)?;
    }
    Ok(out)
}

pub(super) fn models(args: &Value, config: &Value) -> Result<Value, String> {
    let target = text(&args["target"]).trim().to_lowercase();
    let ids = policy::agent_ids();
    if !target.is_empty() && !ids.contains(&target) {
        return Err(format!(
            "unknown target \"{target}\"; expected {}",
            ids.join(", ")
        ));
    }
    let cache = if matches!(target.as_str(), "" | "agy" | "grok") {
        read_json(paths().home.join("models-cache.json"))
    } else {
        Value::Null
    };
    let mut out = json!({});
    for id in ids.iter().filter(|id| target.is_empty() || **id == target) {
        let mut facts = models::facts(id);
        if matches!(id.as_str(), "agy" | "grok") {
            // No probe subprocesses on stdio: refresh re-reads files, then uses the core fallback.
            if args["refresh"] == true || args["fast"] == false {
                facts["refresh"] = json!(args["refresh"] == true);
                facts["binary"] = json!(binary(id).is_some());
            } else {
                facts["fast"] = true.into();
            }
            facts["deferProbe"] = json!(list(&args["deferTargets"]).iter().any(|v| v == id));
        }
        out[id] = policy::discover_models(id, &facts, &cache, now_ms());
    }
    Ok(json!({
        "ok":true, "generatedAt":iso_time(now_ms() as i64), "targets":out,
        "defaults":config["defaults"], "mappings":config["mappings"]
    }))
}

fn stale_overrides(overrides: &Value) -> Vec<Value> {
    [
        "mappings.codex.astra",
        "mappings.codex.sol",
        "defaults.codex.model",
        "defaults.codex.askModel",
    ]
    .into_iter()
    .filter_map(|key| {
        let info = &overrides[key];
        let current = text(&info["value"]);
        let stale = if key.ends_with(".astra") {
            matches!(current, "gpt-6-astra" | "gpt-6.1-astra")
        } else {
            current == "gpt-6.1-sol"
        };
        let builtin = key
            .split('.')
            .fold(&policy::registry()["builtin"], |v, k| &v[k]);
        (stale && !builtin.is_null() && builtin != current).then(|| {
            json!({"key":key,"current_value":current,"builtin_value":builtin,
                "scope":info["scope"],"source":info["source"]})
        })
    })
    .collect()
}

fn ledger(home: &Path, root: &Path, args: &Value) -> Result<Value, String> {
    let all = args["all"] == true || args["allWorkspaces"] == true;
    let days = args["days"]
        .as_f64()
        .or_else(|| text(&args["days"]).trim().parse().ok())
        .filter(|n| n.is_finite() && *n >= 0.0);
    let active = workspace::workspace_trajectory_dir(home, root).map_err(core_error)?;
    let parent = home.join("trajectories");
    if parent.is_symlink() {
        return Err("unauthorized".into());
    }
    let mut dirs = vec![];
    if all {
        match fs::read_dir(parent) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry.map_err(|e| e.to_string())?;
                    if entry.file_type().map_err(|e| e.to_string())?.is_dir()
                        && !entry.file_name().to_string_lossy().starts_with('.')
                    {
                        dirs.push(entry.path());
                    }
                }
                dirs.sort();
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.to_string()),
        }
    } else {
        let family = workspace::Workspace::open(home, root, None)
            .and_then(|ws| ws.resolve_family_trajectories())
            .map_err(core_error)?;
        dirs.extend(family.into_iter().map(|item| item.trajectory_dir));
    }
    let mut groups = vec![];
    for dir in dirs {
        if dir.is_symlink() || dir.join("state.json").is_symlink() {
            return Err("unauthorized".into());
        }
        let mut data = state::load_state(&dir).map_err(core_error)?;
        let current = dir == active || data["workspace_root"].as_str().map(Path::new) == Some(root);
        let Value::Array(mut jobs) = data["jobs"].take() else {
            return Err("corrupt_state".into());
        };
        let mut last = String::new();
        if all {
            // The ledger deduplicates IDs in insertion order: active first, then newest.
            last = jobs
                .iter()
                .filter_map(|j| {
                    j["finished_at"]
                        .as_str()
                        .or_else(|| j["started_at"].as_str())
                })
                .max()
                .unwrap_or_default()
                .to_owned();
        } else {
            for job in &mut jobs {
                job["workspace"] = json!(root);
            }
        }
        groups.push(((current, last), jobs));
    }
    if all {
        groups.sort_by(|a, b| b.0.cmp(&a.0));
    }
    let jobs: Vec<_> = groups.into_iter().flat_map(|(_, jobs)| jobs).collect();
    Ok(usage::ledger(
        &jobs,
        root.to_str(),
        all,
        days,
        &iso_time(now_ms() as i64),
    ))
}

pub(super) fn doctor(root: Option<&Path>) -> Result<Value, String> {
    let cwd;
    let root = match root {
        Some(root) => root,
        None => {
            cwd = workspace::repo_root(&env::current_dir().map_err(|e| e.to_string())?, None)
                .map_err(core_error)?;
            &cwd
        }
    };
    let cfg = policy::load_effective_config(&paths(), Some(root), false).map_err(core_error)?;
    let targets = targets()?;
    let mut contracts = json!({});
    for id in policy::agent_ids() {
        if targets[id]["installed"] == true && targets[id]["driverReady"] == true {
            contracts[id] = json!({"ok":false,"probes_checked":0,"verified_flags":0,"missing_flags":[],
                "error":"CLI contract not checked in read-only MCP; run `braid doctor --check`."});
        }
    }
    Ok(
        json!({"ok":true,"targets":targets,"checked_at":iso_time(now_ms() as i64),
        "all_contracts_ok":contracts == json!({}),"contracts":contracts,"dsh_config_drift":profiles::drift(&cfg.config)}),
    )
}

fn disk_usage(dir: &Path) -> u64 {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => disk_usage(&entry.path()),
            Ok(kind) if kind.is_file() => entry.metadata().map_or(0, |m| m.len()),
            _ => 0,
        })
        .sum()
}

fn lock_owner(dir: &Path) -> Option<u32> {
    if !fs::symlink_metadata(dir).ok()?.is_dir() {
        return None;
    }
    let mut entries = fs::read_dir(dir).ok()?;
    let first = entries.next()?.ok()?;
    if entries.next().is_some() || !first.file_type().ok()?.is_file() {
        return None;
    }
    let name = first.file_name();
    let (pid, tail) = name.to_str()?.strip_prefix("owner-")?.split_once('-')?;
    if !pid.bytes().all(|b| b.is_ascii_digit())
        || tail.is_empty()
        || !tail
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
    {
        return None;
    }
    pid.parse().ok()
}

fn hygiene(home: &Path, root: &Path, dir: &Path) -> Result<Value, String> {
    if dir.is_symlink() || dir.join("state.json").is_symlink() {
        return Err("unauthorized".into());
    }
    let mut data = workspace::Workspace::open(home, root, None)
        .and_then(|ws| ws.load_state())
        .map_err(core_error)?;
    for job in data["jobs"].as_array_mut().into_iter().flatten() {
        if matches!(text(&job["status"]), "running" | "queued") {
            *job = super::jobs::inspect(job)?;
        }
    }
    let lock = braid_core::lock::state_lock_path(dir);
    let owner = lock_owner(&lock);
    let alive = owner
        .and_then(|pid| super::jobs::probe(pid).ok())
        .map(|id| id.is_some());
    let trees = super::worktree::query(&json!({"action":"list"}), root).unwrap_or_default();
    data["workspace"] = json!(root);
    data["trajectory_bytes"] = disk_usage(dir).into();
    data["worktrees"] = trees["worktrees"].clone();
    data["lock"] = json!({"present":lock.exists(),"owner_pid":owner,"alive":alive});
    let mut out = usage::doctor(&data);
    if let Some(map) = out.as_object_mut() {
        map.remove("advice");
        map.remove("total_applied");
    }
    Ok(out)
}

fn cached_update(home: &Path, config: &Value) -> Value {
    const VERSION: &str = env!("CARGO_PKG_VERSION");
    let disabled = config["updateCheck"] == false
        || env::var("BRAID_NO_UPDATE_CHECK")
            .is_ok_and(|s| s == "1" || s.eq_ignore_ascii_case("true"));
    let cache = if disabled {
        Value::Null
    } else {
        read_json(home.join("update-check.json"))
    };
    let latest = cache["latestVersion"].as_str();
    let mut out = json!({
        "ok":false, "skipped":true, "reason":if disabled { "disabled" } else { "offline" },
        "current_version":VERSION,"latest_version":latest,"cached":latest.is_some(),
        "releases_url":"https://github.com/RicardoZengg/braid/releases",
        "update_available":usage::update_available(VERSION, latest.unwrap_or_default())
    });
    if cache["checkedAt"].is_string() {
        out["checked_at"] = cache["checkedAt"].clone();
    }
    out
}

pub(super) fn query(
    name: &str,
    args: &Value,
    root: &Path,
    host: Option<&str>,
) -> Result<Value, String> {
    let paths = paths();
    if name == "braid_route" {
        return route(args, root, host, None);
    }
    if name == "braid_usage" {
        return ledger(&paths.home, root, args);
    }
    let cfg = policy::load_effective_config(&paths, Some(root), false).map_err(core_error)?;
    if name == "braid_models" {
        return models(args, &cfg.config);
    }
    let dir = workspace::workspace_trajectory_dir(&paths.home, root).map_err(core_error)?;
    let stale = stale_overrides(&cfg.overrides);
    match name {
        "braid_config" => Ok(json!({
            "home_dir":paths.home, "trajectory_dir":dir, "loaded_files":cfg.loaded_files,
            "sources":cfg.sources, "provenance":cfg.provenance, "overrides":cfg.overrides,
            "stale_overrides":stale, "effective_config":cfg.config
        })),
        "braid_doctor" => Ok(json!({
            "targets":targets()?, "dsh_config_drift":profiles::drift(&cfg.config), "stale_overrides":stale,
            "hygiene":hygiene(&paths.home,root,&dir)?, "update":cached_update(&paths.home,&cfg.config)
        })),
        _ => Err(format!("Unknown tool: {name}")),
    }
}
