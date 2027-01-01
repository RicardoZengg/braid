use super::{Args, CliResult, list, paths, read_json, text};
use crate::{epoch, js_fallback, now_ms, timestamp};
use braid_core::{
    board::usage::update_available,
    lock,
    reader::{policy, state},
};
use braid_runtime::delivery::http_agent;
use serde_json::{Value, json};
use std::{
    env, fs,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_URL: &str = "https://api.github.com/repos/RicardoZengg/braid/releases/latest";
pub(super) const RELEASES: &str = "https://github.com/RicardoZengg/braid/releases";

fn var(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| !s.is_empty())
}

fn endpoint() -> String {
    var("BRAID_UPDATE_URL").unwrap_or_else(|| DEFAULT_URL.to_string())
}

fn skip(cfg: &Value, manual: bool, offline: bool) -> Option<&'static str> {
    if var("BRAID_NO_UPDATE_CHECK").is_some_and(|s| s == "1" || s.eq_ignore_ascii_case("true"))
        || (!manual && cfg["updateCheck"] == false)
    {
        Some("disabled")
    } else if offline {
        Some("offline")
    } else if (var("NODE_TEST_CONTEXT").is_some() || var("CI").is_some())
        && endpoint() == DEFAULT_URL
    {
        Some("test-env")
    } else {
        None
    }
}

fn fresh(cache: &Value) -> bool {
    let ttl = var("BRAID_UPDATE_TTL_MS")
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|&n| n >= 0)
        .unwrap_or(86_400_000);
    let ttl = if cache["error"].is_string() {
        ttl.min(600_000)
    } else {
        ttl
    };
    epoch(&cache["checkedAt"]).is_some_and(|t| now_ms() as i64 - t < ttl)
}

fn write_cache(path: &Path, cache: &Value) {
    if let Some(dir) = path.parent()
        && fs::create_dir_all(dir).is_ok()
    {
        let _ = lock::write_atomic(path, format!("{cache:#}\n").as_bytes());
    }
}

pub fn notify(a: &Args, cfg: &Value) {
    let reason = skip(cfg, false, false);
    if reason == Some("disabled") {
        return;
    }
    let file = paths(a).home.join("update-check.json");
    let mut cache = read_json(&file);
    let latest = text(&cache["latestVersion"]).to_owned();
    if update_available(VERSION, &latest)
        && !(cache["lastNotifiedVersion"] == latest
            && epoch(&cache["lastNotifiedAt"]).is_some_and(|t| now_ms() as i64 - t < 43_200_000))
    {
        cache["lastNotifiedVersion"] = json!(latest);
        cache["lastNotifiedAt"] = json!(timestamp());
        write_cache(&file, &cache);
        eprintln!(
            "[braid] update available: {VERSION} -> {latest}. Run `braid doctor` for upgrade steps."
        );
    }
    if reason.is_none() && !fresh(&cache) {
        super::background(&["_update_check"]);
    }
}

// Release metadata is untrusted. Only a strict semver can become an npm argument.
fn valid_version(v: &str) -> bool {
    let base = match v.split_once('-') {
        Some((n, pre))
            if !pre.is_empty()
                && pre
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b)) =>
        {
            n
        }
        Some(_) => return false,
        None => v,
    };
    base.split('.').count() == 3
        && base
            .split('.')
            .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
}

fn fetch(ms: u64) -> Result<String, String> {
    let mut res = http_agent(Duration::from_millis(ms))
        .get(endpoint().as_str())
        .header("Accept", "application/vnd.github+json, application/json")
        .header("User-Agent", format!("braid/{VERSION}"))
        .call()
        .map_err(|e| {
            if e.to_string().to_lowercase().contains("tim") {
                format!("timed out after {ms}ms")
            } else {
                "fetch failed".to_string()
            }
        })?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status().as_u16()));
    }
    let bytes = res.body_mut().read_to_vec().map_err(|e| e.to_string())?;
    let data: Value = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let tag = text(&data["tag_name"]).trim();
    let raw = if tag.is_empty() {
        text(&data["version"]).trim()
    } else if data["draft"] == true {
        ""
    } else {
        tag
    };
    let v = raw.strip_prefix(['v', 'V']).unwrap_or(raw);
    if !valid_version(v) {
        return Err("missing valid version in remote release metadata".into());
    }
    Ok(v.to_string())
}

pub(super) fn check(a: &Args, cfg: &Value) -> Value {
    let manual = a.cmd == "update";
    let offline = a.cmd == "doctor" && (a.flag("offline") || (a.flag("fix") && a.flag("dryRun")));
    let reason = skip(cfg, manual, offline);
    let mut info = json!({"ok":false,"current_version":VERSION,"latest_version":null,"update_available":false,"releases_url":RELEASES,"skipped":reason.is_some(),"cached":false});
    let file = paths(a).home.join("update-check.json");
    let mut cache = read_json(&file);
    if !cache.is_object() {
        cache = json!({});
    }
    if let Some(reason) = reason {
        info["reason"] = reason.into();
        if reason == "disabled" {
            return info;
        }
        info["cached"] = json!(cache["latestVersion"].is_string());
    } else {
        if !manual && fresh(&cache) {
            info["cached"] = true.into();
        } else {
            let ms = if manual {
                4000
            } else {
                var("BRAID_UPDATE_TIMEOUT_MS")
                    .and_then(|s| s.parse().ok())
                    .filter(|&ms| ms > 0)
                    .unwrap_or(1500)
            };
            cache["checkedAt"] = json!(timestamp());
            match fetch(ms) {
                Ok(v) => {
                    cache["latestVersion"] = v.into();
                    cache["error"] = Value::Null;
                }
                Err(e) => {
                    cache["error"] = e.into();
                    cache
                        .as_object_mut()
                        .unwrap()
                        .entry("latestVersion")
                        .or_insert(Value::Null);
                }
            }
            write_cache(&file, &cache);
        }
        info["ok"] = json!(cache["error"].is_null());
        if cache["error"].is_string() {
            info["error"] = cache["error"].clone();
        }
    }
    if cache["checkedAt"].is_string() {
        info["checked_at"] = cache["checkedAt"].clone();
    }
    info["latest_version"] = cache["latestVersion"].clone();
    info["update_available"] = json!(update_available(VERSION, text(&cache["latestVersion"])));
    info
}

pub(super) fn status(info: &Value) -> String {
    let latest = text(&info["latest_version"]);
    if info["update_available"] == true {
        let suffix = if info["skipped"] == true {
            " (cached)".into()
        } else if info["ok"] == false {
            format!(" (cached; error: {})", text(&info["error"]))
        } else {
            String::new()
        };
        format!("AVAILABLE {VERSION} -> {latest}{suffix}")
    } else if let Some(reason) = info["reason"].as_str() {
        format!("skipped ({reason})")
    } else if info["ok"] == false {
        format!(
            "check failed ({})",
            info["error"].as_str().unwrap_or("offline")
        )
    } else {
        format!("UP TO DATE ({VERSION})")
    }
}

fn host(a: &Args) -> String {
    a.get("host")
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| var("BRAID_HOST"))
        .unwrap_or_else(|| "agy".into())
        .to_ascii_lowercase()
}

pub(super) fn install_mode(a: &Args, info: &Value) -> CliResult<Value> {
    let package = js_fallback::package_root()?;
    let mut path = package.to_string_lossy().replace('\\', "/");
    if cfg!(windows) {
        path.make_ascii_lowercase();
    }
    let host = host(a);
    let (mode, reason) = match host.as_str() {
        _ if package.join(".git").exists() => ("local-git", Some("git-checkout")),
        "codex" if path.contains("/.codex/plugins/cache/braid/") => {
            ("codex-remote-cache", Some("codex-remote-plugin"))
        }
        "codex" => ("codex-local-marketplace", Some("codex-local-plugin")),
        "dsh" if path.contains("/.dsh/profiles/") && path.contains("/node_modules/") => {
            ("dsh-remote-plugin", Some("dsh-inprocess-plugin"))
        }
        "dsh" => ("dsh-local-path", Some("dsh-inprocess-plugin")),
        _ => {
            let writable = package
                .parent()
                .and_then(|p| p.metadata().ok())
                .is_some_and(|m| !m.permissions().readonly());
            ("global-npm", (!writable).then_some("readonly-prefix"))
        }
    };
    let version = info["latest_version"]
        .as_str()
        .filter(|v| valid_version(v))
        .unwrap_or("latest");
    let host = if host == "cli" { "agy" } else { &host };
    let cmd = match mode {
        "local-git" => "git pull && npm run sync:ui && node bin/braid.mjs install".into(),
        "codex-remote-cache" => {
            "Update Braid from Codex Plugins Manager (or reinstall from marketplace)".into()
        }
        "dsh-remote-plugin" => {
            "Update Braid from DSH Plugin Manager and restart DSH Desktop".into()
        }
        _ => format!("npm install -g @ricardozengg/braid@{version} && braid install --host {host}"),
    };
    Ok(
        json!({"install_mode":mode,"downgrade_reason":reason,"can_auto_update":reason.is_none(),"upgrade_command":cmd}),
    )
}

fn running_jobs(home: &Path) -> CliResult<Vec<Value>> {
    let mut active = Vec::new();
    let base = home.join("trajectories");
    if !base.try_exists()? {
        return Ok(active);
    }
    for dir in fs::read_dir(base)? {
        let dir = dir?;
        if !dir.file_type()?.is_dir() {
            continue;
        }
        let path = dir.path();
        for job in list(&state::load_state(&path)?["jobs"]) {
            if matches!(text(&job["status"]), "running" | "queued") {
                active.push(json!({"id":job["id"],"status":job["status"],"trajectory_dir":path}));
            }
        }
    }
    Ok(active)
}

fn apply(a: &Args, mode: &Value, v: &str) -> CliResult<Value> {
    let mut result = json!({"ok":false,"applied":false});
    if !valid_version(v) {
        result["error"] = "Invalid target version.".into();
        return Ok(result);
    }
    let active = running_jobs(&paths(a).home)?;
    if !active.is_empty() || mode["can_auto_update"] != true {
        result["downgraded"] = true.into();
        if active.is_empty() {
            result["reason"] = mode["downgrade_reason"].clone();
            result["message"] = format!(
                "Automatic update is unavailable ({}).",
                text(&mode["install_mode"])
            )
            .into();
        } else {
            result["reason"] = "running-jobs".into();
            result["running_jobs"] = json!(active);
            result["message"] =
                "Cannot auto-update while delegated jobs are running or queued.".into();
        }
        return Ok(result);
    }
    let host = host(a);
    let host = if host == "cli" { "agy" } else { &host };
    let mut npm = Command::new(if cfg!(windows) { "npm.cmd" } else { "npm" });
    npm.args(["install", "-g", &format!("@ricardozengg/braid@{v}")]);
    let mut reinstall = js_fallback::command()?;
    reinstall.args(["install", "--host", host]);
    let mut steps = vec![];
    for (step, mut command, fallback) in [
        ("npm-install", npm, "npm install failed."),
        ("host-reinstall", reinstall, "Host reinstall failed."),
    ] {
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut command, 0x08000000);
        let output = command.stdin(Stdio::null()).output();
        let ok = output.as_ref().is_ok_and(|o| o.status.success());
        steps.push(json!({"step":step,"ok":ok}));
        if !ok {
            let detail = match output {
                Ok(o) => String::from_utf8_lossy(&o.stderr).trim().to_owned(),
                Err(e) => e.to_string(),
            };
            if ["eacces", "eperm", "erofs", "permission denied"]
                .iter()
                .any(|s| detail.to_lowercase().contains(s))
            {
                result["downgraded"] = true.into();
                result["reason"] = "readonly-prefix".into();
            }
            result["error"] = Value::from(if detail.is_empty() { fallback } else { &detail });
            result["steps"] = json!(steps);
            return Ok(result);
        }
    }
    Ok(
        json!({"ok":true,"applied":true,"previous_version":VERSION,"target_version":v,"host":host,"restart_required":true,"steps":steps}),
    )
}

pub(super) fn run(a: &Args) -> CliResult {
    let cfg = policy::load_effective_config(&paths(a), None, false)?;
    let info = check(a, &cfg.config);
    if a.cmd == "_update_check" {
        return Ok(0);
    }
    let mode = install_mode(a, &info)?;
    let command = text(&mode["upgrade_command"]);
    let latest = info["latest_version"].as_str().unwrap_or("(unknown)");
    let mut snapshot = json!({"ok":info["ok"],"current_version":VERSION,"latest_version":info["latest_version"],"update_available":info["update_available"],"install_mode":mode["install_mode"],"can_auto_update":mode["can_auto_update"],"upgrade_command":command,"releases_url":RELEASES});
    if let Some(error) = info.get("error") {
        snapshot["error"] = error.clone();
    }
    if a.flag("check") {
        if !a.flag("json") {
            let status = if info["update_available"] == true {
                "update available"
            } else if info["ok"] == true {
                "up to date"
            } else {
                info["error"].as_str().unwrap_or("check failed")
            };
            println!(
                "braid update — current v{VERSION}\n  latest:   {latest}\n  status:   {status}\n  mode:     {}\n  upgrade:  {command}\n  releases: {RELEASES}",
                text(&mode["install_mode"])
            );
        }
    } else if info["ok"] != true || info["update_available"] != true {
        snapshot["applied"] = false.into();
        if !a.flag("json") {
            if info["ok"] == true {
                println!("braid is up to date (v{VERSION}).");
            } else {
                println!(
                    "update check failed: {}",
                    info["error"].as_str().unwrap_or("offline")
                );
            }
        }
    } else {
        let result = apply(a, &mode, latest)?;
        if a.flag("json") {
            snapshot
                .as_object_mut()
                .unwrap()
                .extend(result.as_object().unwrap().clone());
        } else if result["ok"] == true {
            println!(
                "Updated braid {VERSION} -> {latest} ({}).\nRestart your host to load the new version.",
                text(&result["host"])
            );
        } else if result["downgraded"] == true {
            println!(
                "Automatic update unavailable ({}).\nRun manually:\n  {command}\nReleases: {RELEASES}",
                text(&result["reason"])
            );
        } else {
            println!(
                "Update failed: {}",
                result["error"].as_str().unwrap_or("unknown error")
            );
        }
    }
    if a.flag("json") {
        println!("{snapshot:#}");
    }
    Ok(0)
}
