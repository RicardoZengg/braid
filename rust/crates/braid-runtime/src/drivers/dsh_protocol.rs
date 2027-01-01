use super::InvocationRequest;
use crate::targets::{
    build_spawn_spec, config_paths, node_script, resolve_target_binary, user_home,
};
use braid_core::reader::{policy, workspace::workspace_trajectory_dir};
use braid_core::worker::{Ask, run_ask};
use serde_json::{Value, json};
use std::hash::{BuildHasher, RandomState};
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use std::{env, fs, process};

fn dsh_home() -> PathBuf {
    env::var_os("DSH_HOME")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| user_home().join(".dsh"))
}

fn workspace_root(workspace: &Path) -> Result<PathBuf, String> {
    if workspace.as_os_str().is_empty() {
        env::current_dir()
    } else {
        std::path::absolute(workspace)
    }
    .map_err(|e| e.to_string())
}

fn config(workspace: &Path) -> Result<Value, String> {
    policy::load_effective_config(&config_paths(), Some(&workspace_root(workspace)?), false)
        .map(|c| c.config)
        .map_err(|_| "cannot load DSH workspace configuration".into())
}

/// Pinned dispatch decisions take precedence over store evidence, then env/config.
pub fn try_resolve_dsh_session_isolation(
    workspace: &Path,
    conversation_id: Option<&str>,
    isolate_sessions: Option<bool>,
) -> Result<bool, String> {
    if let Some(pinned) = isolate_sessions {
        return Ok(pinned);
    }
    let (isolated, legacy) = if let Some(id) = conversation_id.filter(|s| !s.is_empty()) {
        if id.contains(['/', '\\', ':', '\0']) {
            return Err("invalid DSH session id".into());
        }
        let file = format!("{id}.jsonl");
        (
            config_paths()
                .home
                .join("dsh-sessions/sessions")
                .join(&file)
                .exists(),
            dsh_home().join("sessions").join(&file).exists(),
        )
    } else {
        (false, false)
    };
    let disabled = env::var("BRAID_DSH_ISOLATE_SESSIONS").as_deref() == Ok("0");
    let cfg = if isolated || legacy || disabled {
        Value::Null
    } else {
        config(workspace).unwrap_or_default()
    };
    policy::resolve_dsh_session_isolation(&cfg, None, isolated, legacy, disabled).map_err(|_| {
        "ambiguous legacy DSH session in both isolated and legacy DSH session stores — refusing to guess which store to continue".to_owned()
    })
}

type Model = (String, String);

fn scalar(raw: &str) -> Option<&str> {
    let s = raw.trim();
    if s.is_empty() || s.starts_with("!!js") {
        return None;
    }
    if let Some(quote @ ('\'' | '"')) = s.chars().next()
        && let Some((val, tail)) = s[1..].split_once(quote)
        && (tail.is_empty()
            || tail.starts_with(char::is_whitespace) && tail.trim_start().starts_with('#'))
    {
        return Some(val.trim()).filter(|v| !v.is_empty());
    }
    let end = s
        .match_indices('#')
        .find(|(i, _)| s[..*i].ends_with(char::is_whitespace));
    Some(end.map_or(s, |(i, _)| s[..i].trim_end()))
}

// Read just the top-level Cordis list and the agent-default-model config scalars.
// No general YAML evaluation, interpolation, or plugin loading.
fn configured_model(text: &str) -> Option<Model> {
    let text = text.trim();
    if text.starts_with('[')
        && let Ok(entries) = serde_json::from_str::<Vec<Value>>(text)
    {
        return entries.iter().rev().find_map(|entry| {
            if entry["id"] != "agent-default-model" {
                return None;
            }
            let cfg = &entry["config"];
            let provider = cfg["provider"].as_str().filter(|s| !s.is_empty())?;
            let model = cfg["model"].as_str().filter(|s| !s.is_empty())?;
            Some((provider.into(), model.into()))
        });
    }
    let mut result = None;
    let mut active = false;
    let mut target = false;
    let mut config_indent = None;
    let (mut provider, mut model) = (None, None);
    for line in text.lines().chain(["-"]) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let (indent, field) = if let Some(start) = line.strip_prefix('-') {
            if target && let (Some(p), Some(m)) = (provider, model) {
                result = Some((p, m));
            }
            active = true;
            target = false;
            config_indent = None;
            provider = None;
            model = None;
            (2, start.trim())
        } else if active && line.starts_with(char::is_whitespace) {
            (line.len() - line.trim_start().len(), trimmed)
        } else {
            active = false;
            continue;
        };
        if config_indent.is_some_and(|n| indent <= n) {
            config_indent = None;
        }
        let Some((key, raw)) = field.split_once(':') else {
            continue;
        };
        match key {
            "id" if scalar(raw) == Some("agent-default-model") => target = true,
            "config" if raw.trim().is_empty() || raw.trim_start().starts_with('#') => {
                config_indent = Some(indent)
            }
            "provider" if config_indent.is_some() => provider = scalar(raw),
            "model" if config_indent.is_some() => model = scalar(raw),
            _ => {}
        }
    }
    result.map(|(p, m)| (p.to_owned(), m.to_owned()))
}

fn inherited_model(home: &Path) -> Option<Model> {
    let profile = home.join("profiles/headless");
    for dir in [home, &profile] {
        if let Ok(text) = fs::read_to_string(dir.join("cordis.patch.yml"))
            && let Some(pair) = configured_model(&text)
        {
            return Some(pair);
        }
    }
    if !profile.exists() {
        return None;
    }
    let binary = resolve_target_binary("dsh")?;
    if node_script(&binary) {
        return None;
    }
    let args = ["--profile", "headless", "--dump-config"].map(str::to_owned);
    let env = env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    let spec = build_spawn_spec(&binary, &args, &env, None).ok()?;
    let probe = run_ask(Ask {
        spec,
        readonly: true,
        input: None,
        timeout: Some("5s"),
    })
    .ok()?;
    if probe.execution.stop.is_some() || probe.execution.exit_code != Some(0) {
        return None;
    }
    configured_model(std::str::from_utf8(&probe.stdout).ok()?)
}

fn patch_target(req: &InvocationRequest) -> Result<Model, String> {
    if let Some(model) = req.model() {
        if let Some((provider, id)) = model.split_once('/') {
            return Ok((provider.into(), id.into()));
        }
        let cfg = config(&req.workspace)?;
        let provider = cfg["defaults"]["dsh"]["provider"]
            .as_str()
            .filter(|p| !p.is_empty())
            .unwrap_or("deepseek-official");
        return Ok((provider.into(), model.into()));
    }
    let home = dsh_home();
    inherited_model(&home).ok_or_else(|| format!(
        "cannot apply --effort \"{}\" for dsh when model is \"inherit\" because no configured provider/model was found in {home}; configure agent-default-model in {home} or pass an explicit --model (e.g. flash, pro, or <provider>/<model>)",
        req.effort().unwrap_or_default(), home = home.display()
    ))
}

fn prune(dir: &Path, current: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            (name.starts_with("dsh-patch-") && name.ends_with(".json") && entry.path() != current)
                .then(|| entry.path())
        })
        .collect();
    files.sort();
    // Keep the just-written patch even if another filename sorts later in the same ms.
    for path in files.iter().take(files.len().saturating_sub(19)) {
        let _ = fs::remove_file(path);
    }
}

/// Generate a Cordis overlay under the workspace trajectory, never in DSH_HOME.
pub fn write_dsh_model_patch_file(req: &InvocationRequest) -> Result<Option<PathBuf>, String> {
    let mut entries = vec![];
    let home = config_paths().home;
    if try_resolve_dsh_session_isolation(
        &req.workspace,
        req.conversation_id.as_deref(),
        req.isolate_sessions,
    )? {
        for (id, folder) in [
            ("session-persistence-jsonl", "sessions"),
            ("storage-json", "storages"),
        ] {
            let root = home.join("dsh-sessions").join(folder);
            fs::create_dir_all(&root).map_err(|e| e.to_string())?;
            entries.push(json!({"id":id,"config":{"root":root}}));
        }
    }
    if req.model().is_some() || req.effort().is_some() {
        let (provider, model) = patch_target(req)?;
        let mut cfg = json!({"provider":provider,"model":model});
        if let Some(effort) = req.effort() {
            cfg["reasoningEffort"] = effort.into();
        }
        entries.push(json!({"id":"agent-default-model", "config":cfg}));
    }
    if entries.is_empty() {
        return Ok(None);
    }
    let dir = workspace_trajectory_dir(&home, &workspace_root(&req.workspace)?)
        .map_err(|_| "cannot resolve DSH workspace trajectory")?
        .join("patches");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let now = SystemTime::UNIX_EPOCH.elapsed().unwrap_or_default();
    let unique = RandomState::new().hash_one(now);
    let file = dir.join(format!(
        "dsh-patch-{}-{}-{unique:016x}.json",
        now.as_millis(),
        process::id()
    ));
    let mut payload = serde_json::to_vec_pretty(&entries).map_err(|e| e.to_string())?;
    payload.push(b'\n');
    braid_core::lock::write_atomic(&file, &payload).map_err(|e| e.to_string())?;
    prune(&dir, &file);
    Ok(Some(file))
}
