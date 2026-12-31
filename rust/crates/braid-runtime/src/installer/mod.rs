//! Native five-host installer, CLI contract checks, and DSH config drift checks.
//!
//! The installer deliberately writes only Braid-owned files and MCP entries. Host
//! configuration that is not marked as Braid-managed is never removed.

use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};

const HOSTS: [&str; 5] = ["agy", "codex", "dsh", "claude", "grok"];
const REPOSITORY: &str = "https://github.com/RicardoZengg/braid";
const PACKAGE_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Options for `braid install` / `braid uninstall`.
#[derive(Debug, Clone, Default)]
pub struct InstallOpts {
    pub host: String,
    pub dry_run: bool,
    pub force: bool,
    pub no_codex_cli: bool,
    pub json: bool,
}

fn home_dir() -> PathBuf {
    env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .or_else(env::home_dir)
        .unwrap_or_default()
}

fn braid_home() -> PathBuf {
    env::var_os("BRAID_HOME")
        .or_else(|| env::var_os("BRAID_CONFIG_DIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".braid"))
}

fn dsh_home() -> PathBuf {
    env::var_os("DSH_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".dsh"))
}

fn native_bin() -> Result<PathBuf, String> {
    if let Some(path) = env::var_os("BRAID_BIN_NATIVE").filter(|p| !p.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    env::current_exe().map_err(|e| format!("cannot locate native braid binary: {e}"))
}

fn path_env(key: &str, fallback: PathBuf) -> PathBuf {
    env::var_os(key)
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .unwrap_or(fallback)
}

fn agy_root() -> PathBuf {
    path_env(
        "BRAID_AGY_PLUGINS_DIR",
        home_dir().join(".gemini/config/plugins"),
    )
    .join("braid")
}

fn codex_root() -> PathBuf {
    path_env(
        "BRAID_CODEX_MARKETPLACE_DIR",
        braid_home().join("codex-marketplace"),
    )
    .join("plugins/braid")
}

fn claude_root() -> PathBuf {
    path_env(
        "BRAID_CLAUDE_PLUGIN_DIR",
        home_dir().join(".claude/plugins/braid"),
    )
}

fn grok_root() -> PathBuf {
    path_env(
        "BRAID_GROK_PLUGIN_DIR",
        home_dir().join(".grok/plugins/braid"),
    )
}

fn dsh_root() -> PathBuf {
    path_env("BRAID_DSH_PLUGIN_DIR", dsh_home().join("plugins/braid"))
}

fn now_string() -> String {
    // The ledger only needs an ISO-like monotonic timestamp; avoid a date crate.
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    format!("{millis}Z")
}

fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("invalid output path {}", path.display()))?;
    fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    let mut bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    fs::write(path, bytes).map_err(|e| format!("{}: {e}", path.display()))
}

fn read_json(path: &Path) -> Option<Value> {
    serde_json::from_slice(&fs::read(path).ok()?).ok()
}

fn managed_manifest(path: &Path) -> bool {
    let Some(value) = read_json(path) else {
        return false;
    };
    value["name"] == "braid"
        && (value["repository"] == REPOSITORY
            || value["homepage"] == REPOSITORY
            || value["x-braid-managed"] == true)
}

fn managed_mcp_entry(value: &Value, bin: &Path) -> bool {
    if value["x-braid-managed"] == true {
        return true;
    }
    let command = value["command"].as_str().unwrap_or_default();
    let args = value["args"].as_array();
    args.is_some_and(|args| args.iter().any(|arg| arg == "mcp"))
        && (command == bin.to_string_lossy()
            || command.ends_with("/braid")
            || command.ends_with("\\braid")
            || command.ends_with("/braid.exe")
            || command.ends_with("\\braid.exe"))
}

fn write_mcp(path: &Path, bin: &Path, dry_run: bool) -> Result<(), String> {
    if dry_run {
        return Ok(());
    }
    let mut root = read_json(path).unwrap_or_else(|| json!({}));
    if !root.is_object() {
        root = json!({});
    }
    let servers = root
        .as_object_mut()
        .expect("object above")
        .entry("mcpServers")
        .or_insert_with(|| json!({}));
    if !servers.is_object() {
        *servers = json!({});
    }
    servers["braid"] = json!({
        "type": "stdio",
        "command": bin.to_string_lossy(),
        "args": ["mcp"]
    });
    if root.get("$schema").is_none() {
        root["$schema"] = json!("https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
    }
    write_json(path, &root)
}

fn remove_mcp(path: &Path, bin: &Path, dry_run: bool) -> bool {
    let Some(mut root) = read_json(path) else {
        return false;
    };
    let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut) else {
        return false;
    };
    if !servers
        .get("braid")
        .is_some_and(|entry| managed_mcp_entry(entry, bin))
    {
        return false;
    }
    if dry_run {
        return true;
    }
    servers.remove("braid");
    if servers.is_empty() {
        if root.as_object().is_some_and(|object| object.len() == 1) {
            let _ = fs::remove_file(path);
        } else {
            let _ = write_json(path, &root);
        }
    } else {
        let _ = write_json(path, &root);
    }
    true
}

fn skill(target: &str, bin: &Path) -> String {
    format!(
        "---\nname: braid-{target}\ndescription: Delegate to {target} through native Braid.\n---\n\n# braid-{target}\n\nUse the native Braid MCP server (`{} mcp`) for headless delegation to `{target}`.\n",
        bin.display()
    )
}

fn write_skills(root: &Path, bin: &Path, dry_run: bool) -> Result<Vec<String>, String> {
    let skills = HOSTS
        .iter()
        .map(|id| format!("braid-{id}"))
        .collect::<Vec<_>>();
    if dry_run {
        return Ok(skills);
    }
    for id in HOSTS {
        write_text(
            &root.join("skills").join(format!("braid-{id}/SKILL.md")),
            &skill(id, bin),
        )?;
    }
    write_text(
        &root.join("skills/braid-jobs/SKILL.md"),
        &format!(
            "---\nname: braid-jobs\nuser-invocable: false\n---\n\nNative Braid job lifecycle via `{} mcp`.\n",
            bin.display()
        ),
    )?;
    Ok(skills)
}

fn write_text(path: &Path, text: &str) -> Result<(), String> {
    fs::create_dir_all(
        path.parent()
            .ok_or_else(|| "invalid output path".to_owned())?,
    )
    .map_err(|e| e.to_string())?;
    fs::write(path, text).map_err(|e| format!("{}: {e}", path.display()))
}

fn receipt(
    dry_run: bool,
    attempted: bool,
    ok: bool,
    error: Option<&str>,
    next: Option<&str>,
) -> Value {
    let status = if dry_run {
        "prepared"
    } else if !attempted {
        "manual_step_required"
    } else if ok {
        "registered"
    } else {
        "failed"
    };
    let mut out = json!({"registration_status": status});
    if status == "failed" {
        out["error"] = json!(
            error
                .filter(|s| !s.is_empty())
                .unwrap_or("registration command failed")
        );
    }
    if matches!(status, "failed" | "manual_step_required")
        && let Some(next) = next.filter(|s| !s.is_empty())
    {
        out["next_command"] = json!(next);
    }
    out
}

fn discovered() -> Value {
    let mut rows = Map::new();
    for id in HOSTS {
        let binary = braid_runtime_binary(id);
        let installed = binary.is_some();
        rows.insert(
            id.to_owned(),
            json!({
                "id": id,
                "installed": installed,
                "driverReady": installed,
                "binary": binary,
                "version": Value::Null,
                "phase": 1
            }),
        );
    }
    Value::Object(rows)
}

fn braid_runtime_binary(id: &str) -> Option<String> {
    crate::targets::resolve_target_binary(id)
        .filter(|path| crate::targets::is_executable_file(Path::new(path), true))
}

fn valid_host(raw: &str) -> Result<&str, String> {
    let host = if raw.trim().is_empty() {
        "all"
    } else {
        raw.trim()
    };
    HOSTS
        .iter()
        .copied()
        .chain(["all"])
        .find(|candidate| candidate.eq_ignore_ascii_case(host))
        .ok_or_else(|| "invalid --host (expected all|agy|codex|dsh|claude|grok)".to_owned())
}

fn selected_hosts(host: &str) -> Result<Vec<&'static str>, String> {
    let host = valid_host(host)?;
    if host.eq_ignore_ascii_case("all") {
        Ok(HOSTS.to_vec())
    } else {
        Ok(HOSTS
            .iter()
            .copied()
            .filter(|id| id.eq_ignore_ascii_case(host))
            .collect())
    }
}

fn install_manifest_path() -> PathBuf {
    braid_home().join("install-manifest.json")
}

fn read_manifest(path: &Path) -> Value {
    read_json(path)
        .filter(|v| v["hosts"].is_object())
        .unwrap_or_else(|| json!({"version": PACKAGE_VERSION, "hosts": {}}))
}

fn save_manifest(path: &Path, value: &Value) -> Result<(), String> {
    let hosts = value["hosts"].clone();
    write_json(
        path,
        &json!({"version": PACKAGE_VERSION, "updatedAt": now_string(), "hosts": hosts}),
    )
}

fn record_manifest(results: &[Value], path: &Path) -> Result<(), String> {
    let mut manifest = read_manifest(path);
    for result in results {
        let host = result["host"].as_str().unwrap_or_default();
        let mut row = json!({
            "installedAt": now_string(),
            "version": PACKAGE_VERSION,
            "registration_status": result["registration_status"]
        });
        for key in [
            "next_command",
            "error",
            "pluginDir",
            "marketplaceRoot",
            "packageRoot",
            "pluginRoot",
        ] {
            if !result[key].is_null() {
                row[key] = result[key].clone();
            }
        }
        manifest["hosts"][host] = row;
    }
    save_manifest(path, &manifest)
}

fn install_agy(bin: &Path, dry_run: bool) -> Result<Value, String> {
    let root = agy_root();
    let sidecar = root.join("sidecars/braid_board/sidecar.json");
    let mcp = root.join(".mcp.json");
    let skills = write_skills(&root, bin, dry_run)?;
    if !dry_run {
        write_json(
            &sidecar,
            &json!({
                "command": bin.to_string_lossy(), "args": ["sidecar"],
                "restart_policy": "always", "display_name": "Braid",
                "description": "Live workspace delegation board for Braid.",
                "has_web_ui": true,
                "agent_permissions": {"allows_user_interactions": false}
            }),
        )?;
        write_mcp(&mcp, bin, false)?;
        write_json(
            &root.join("plugin.json"),
            &json!({"name":"braid","displayName":"Braid","version":PACKAGE_VERSION,
                "description":"Unified orchestration across coding agents.","author":"RicardoZeng",
                "repository":REPOSITORY,"x-braid-managed":true}),
        )?;
        write_text(
            &root.join("README.md"),
            "# Braid\n\nGenerated by `braid install`.\n",
        )?;
    }
    let mut out = json!({"host":"agy","dryRun":dry_run,"pluginDir":root,"sidecar":sidecar,"mcp":mcp,"skills":skills});
    out.as_object_mut().unwrap().extend(
        receipt(dry_run, true, true, None, None)
            .as_object()
            .unwrap()
            .clone(),
    );
    Ok(out)
}

fn command_result(binary: Option<&str>, args: &[&str]) -> (bool, String) {
    let Some(binary) = binary else {
        return (false, "binary not installed".into());
    };
    let Ok(output) = Command::new(binary).args(args).output() else {
        return (false, "could not start host CLI".into());
    };
    if output.status.success() {
        (true, String::new())
    } else {
        let text = String::from_utf8_lossy(&output.stderr);
        (
            false,
            text.lines().next().unwrap_or("host CLI failed").to_owned(),
        )
    }
}

fn install_codex(
    bin: &Path,
    dry_run: bool,
    no_cli: bool,
    discovered: &Value,
) -> Result<Value, String> {
    let root = codex_root();
    let mcp = root.join(".mcp.json");
    let skills = write_skills(&root, bin, dry_run)?;
    let next = format!(
        "codex --enable plugins plugin marketplace add \"{}\" && codex --enable plugins plugin add braid",
        root.parent()
            .unwrap_or(&root)
            .parent()
            .unwrap_or(&root)
            .display()
    );
    let mut attempted = false;
    let mut ok = false;
    let mut error = None;
    if !dry_run && !no_cli {
        attempted = discovered["codex"]["binary"].as_str().is_some();
        if attempted {
            let (add_ok, reason) = command_result(
                discovered["codex"]["binary"].as_str(),
                &[
                    "--enable",
                    "plugins",
                    "plugin",
                    "marketplace",
                    "add",
                    root.parent()
                        .unwrap_or(&root)
                        .parent()
                        .unwrap_or(&root)
                        .to_string_lossy()
                        .as_ref(),
                ],
            );
            ok = add_ok;
            if !add_ok {
                error = Some(reason);
            }
        }
    }
    if !dry_run {
        write_json(
            &root.join(".codex-plugin/plugin.json"),
            &json!({
                "name":"braid","version":PACKAGE_VERSION,"skills":"./skills/","mcpServers":"./.mcp.json",
                "description":"Persona-free cross-harness delegation for Codex.","repository":REPOSITORY,"x-braid-managed":true
            }),
        )?;
        write_mcp(&mcp, bin, false)?;
    }
    let mut out = json!({"host":"codex","dryRun":dry_run,"marketplaceRoot":root.parent().unwrap_or(&root).parent().unwrap_or(&root),"packageRoot":root,"mcp":mcp,"skills":skills});
    out.as_object_mut().unwrap().extend(
        receipt(dry_run, attempted, ok, error.as_deref(), Some(&next))
            .as_object()
            .unwrap()
            .clone(),
    );
    Ok(out)
}

fn install_dsh(
    _bin: &Path,
    dry_run: bool,
    discovered: &Value,
    explicit: bool,
) -> Result<Value, String> {
    let root = dsh_root();
    let package = root.join("package.json");
    let patch = root.join("cordis.patch.yml");
    let index = root.join("index.mjs");
    let next = format!("dsh plugin --profile desktop add \"{}\"", root.display());
    let mut attempted = false;
    let mut ok = false;
    let mut error = None;
    if !dry_run && explicit {
        attempted = discovered["dsh"]["binary"].as_str().is_some();
        if attempted {
            let (result, reason) = command_result(
                discovered["dsh"]["binary"].as_str(),
                &[
                    "plugin",
                    "--profile",
                    "desktop",
                    "add",
                    root.to_string_lossy().as_ref(),
                ],
            );
            ok = result;
            if !result {
                error = Some(reason);
            }
        }
    }
    if !dry_run {
        write_json(
            &package,
            &json!({"name":"@ricardozengg/braid","version":PACKAGE_VERSION,"private":true,"main":"./index.mjs","x-braid-managed":true}),
        )?;
        write_text(
            &patch,
            "- insert:\n    - id: braid\n      name: ./index.mjs\n",
        )?;
        write_text(
            &index,
            "// Braid Cordis bridge managed by the native installer.\n",
        )?;
    }
    let mut out = json!({"host":"dsh","dryRun":dry_run,"pluginRoot":root,"files":[patch,package,index],"installCommands":[next]});
    out.as_object_mut().unwrap().extend(
        receipt(dry_run, attempted, ok, error.as_deref(), Some(&next))
            .as_object()
            .unwrap()
            .clone(),
    );
    Ok(out)
}

fn install_manifest_host(
    host: &str,
    root: &Path,
    bin: &Path,
    dry_run: bool,
) -> Result<Value, String> {
    let plugin = root.join("plugin.json");
    let mcp = root.join(".mcp.json");
    let skills = write_skills(root, bin, dry_run)?;
    let prefix = if host == "claude" {
        "${CLAUDE_PLUGIN_ROOT}"
    } else {
        "${GROK_PLUGIN_ROOT}"
    };
    let next = if host == "claude" {
        "claude plugin marketplace add RicardoZengg/braid && claude plugin install braid@braid"
    } else {
        "grok plugin marketplace add RicardoZengg/braid && grok plugin install braid@braid --trust"
    };
    if !dry_run {
        write_json(
            &plugin,
            &json!({"name":"braid","version":PACKAGE_VERSION,"description":"Unified orchestration across coding agents.","repository":REPOSITORY,"x-braid-managed":true}),
        )?;
        write_mcp(&mcp, bin, false)?;
        let _ = prefix; // The native .mcp.json is intentionally absolute and host-independent.
    }
    let mut out = json!({"host":host,"dryRun":dry_run,"pluginRoot":root,"mcp":mcp,"skills":skills,"installCommands":[next]});
    out.as_object_mut().unwrap().extend(
        receipt(dry_run, false, false, None, Some(next))
            .as_object()
            .unwrap()
            .clone(),
    );
    Ok(out)
}

/// Install Braid manifests & skills for the requested host(s).
pub fn run_install(opts: &InstallOpts) -> Result<Value, String> {
    let selected = selected_hosts(&opts.host)?;
    let bin = native_bin()?;
    let discovered = discovered();
    let mut results = Vec::new();
    for host in &selected {
        results.push(match *host {
            "agy" => install_agy(&bin, opts.dry_run)?,
            "codex" => install_codex(&bin, opts.dry_run, opts.no_codex_cli, &discovered)?,
            "dsh" => install_dsh(
                &bin,
                opts.dry_run,
                &discovered,
                opts.host.eq_ignore_ascii_case("dsh"),
            )?,
            "claude" => install_manifest_host("claude", &claude_root(), &bin, opts.dry_run)?,
            "grok" => install_manifest_host("grok", &grok_root(), &bin, opts.dry_run)?,
            _ => unreachable!(),
        });
    }
    let manifest_path = install_manifest_path();
    let config_path = braid_home().join("config.json");
    let targets_path = braid_home().join("targets.json");
    let config_created = !config_path.exists();
    if !opts.dry_run {
        if config_created {
            write_json(&config_path, &json!({}))?;
        }
        let mut pinned = Map::new();
        for id in HOSTS {
            if let Some(info) = discovered.get(id).filter(|row| row["installed"] == true) {
                pinned.insert(
                    id.to_owned(),
                    json!({
                        "binary": info["binary"],
                        "version": info["version"],
                        "phase": info["phase"]
                    }),
                );
            }
        }
        write_json(&targets_path, &json!({"targets": pinned}))?;
        record_manifest(&results, &manifest_path)?;
    }
    Ok(json!({
        "dryRun": opts.dry_run,
        "configFile": {"path": config_path, "created": config_created},
        "targetsPath": targets_path,
        "manifestPath": manifest_path,
        "discovered": discovered,
        "results": results
    }))
}

fn remove_tree_if_managed(root: &Path, dry_run: bool) -> bool {
    if !managed_manifest(&root.join("plugin.json")) {
        return false;
    }
    if !dry_run {
        for name in ["plugin.json", "README.md", "skills", "sidecars", "assets"] {
            let _ = fs::remove_dir_all(root.join(name));
            let _ = fs::remove_file(root.join(name));
        }
        let _ = fs::remove_dir(root);
    }
    true
}

fn uninstall_host(host: &str, bin: &Path, dry_run: bool) -> Value {
    match host {
        "agy" => {
            let root = agy_root();
            let removed = remove_tree_if_managed(&root, dry_run);
            let mcp_removed = remove_mcp(&root.join(".mcp.json"), bin, dry_run);
            json!({"host":host,"dryRun":dry_run,"path":root,"removed":removed || mcp_removed})
        }
        "codex" => {
            let root = codex_root();
            let removed = remove_tree_if_managed(&root, dry_run)
                || remove_mcp(&root.join(".mcp.json"), bin, dry_run);
            json!({"host":host,"dryRun":dry_run,"path":root,"removed":removed,"cli":{"attempted":false,"ok":false}})
        }
        "dsh" => {
            let root = dsh_root();
            let owned = read_json(&root.join("package.json")).is_some_and(|value| {
                value["x-braid-managed"] == true || value["name"] == "@ricardozengg/braid"
            });
            if owned && !dry_run {
                let _ = fs::remove_dir_all(&root);
            }
            json!({"host":host,"dryRun":dry_run,"removed":owned,"manualCommand":"dsh plugin --profile desktop remove @ricardozengg/braid","cli":{"attempted":false,"ok":false}})
        }
        "claude" | "grok" => {
            let root = if host == "claude" {
                claude_root()
            } else {
                grok_root()
            };
            let removed = remove_tree_if_managed(&root, dry_run)
                || remove_mcp(&root.join(".mcp.json"), bin, dry_run);
            let command = if host == "claude" {
                "claude plugin uninstall braid@braid"
            } else {
                "grok plugin remove braid"
            };
            json!({"host":host,"dryRun":dry_run,"removed":removed,"manualCommand":command})
        }
        _ => unreachable!(),
    }
}

/// Uninstall Braid-managed manifests & skills for the requested host(s).
pub fn run_uninstall(opts: &InstallOpts) -> Result<Value, String> {
    let selected = selected_hosts(&opts.host)?;
    let bin = native_bin()?;
    let manifest_path = install_manifest_path();
    let mut manifest = read_manifest(&manifest_path);
    let results = selected
        .iter()
        .map(|host| uninstall_host(host, &bin, opts.dry_run))
        .collect::<Vec<_>>();
    if !opts.dry_run {
        for result in &results {
            if result["removed"] == true
                && let Some(host) = result["host"].as_str()
            {
                manifest["hosts"]
                    .as_object_mut()
                    .map(|hosts| hosts.remove(host));
            }
        }
        if manifest_path.exists() {
            save_manifest(&manifest_path, &manifest)?;
        }
    }
    Ok(
        json!({"ok":true,"host":opts.host,"dryRun":opts.dry_run,"manifestPath":manifest_path,"results":results}),
    )
}

fn contract_flags(id: &str) -> &'static [&'static [&'static str]] {
    match id {
        "agy" => &[&[
            "--help",
            "--print",
            "--model",
            "--output-format",
            "--print-timeout",
            "--add-dir",
            "--conversation",
            "--mode",
            "--dangerously-skip-permissions",
            "--sandbox",
        ]],
        "codex" => &[
            &[
                "exec",
                "--help",
                "--json",
                "--ephemeral",
                "--skip-git-repo-check",
                "--dangerously-bypass-approvals-and-sandbox",
                "--sandbox",
                "--config",
                "--model",
            ],
            &[
                "exec",
                "resume",
                "--help",
                "--json",
                "--skip-git-repo-check",
                "--dangerously-bypass-approvals-and-sandbox",
                "--config",
                "--model",
            ],
        ],
        "claude" => &[&[
            "--help",
            "--print",
            "--output-format",
            "--verbose",
            "--add-dir",
            "--resume",
            "--model",
            "--effort",
            "--permission-mode",
            "--permission-prompts",
            "--dangerously-skip-permissions",
            "--restricted",
            "--disallowed-tools",
            "--no-session-persistence",
        ]],
        "dsh" => &[
            &["--help", "--profile", "--patch"],
            &[
                "--profile",
                "headless",
                "--help",
                "--json",
                "--session-id",
                "--permission-mode",
                "--approval-policy",
                "--add-dir",
            ],
        ],
        "grok" => &[&[
            "--help",
            "--single",
            "--output-format",
            "--cwd",
            "--resume",
            "--model",
            "--reasoning-effort",
            "--permission-mode",
            "--always-approve",
            "--disallowed-tools",
            "--deny",
            "--sandbox",
        ]],
        _ => &[],
    }
}

fn help_probe(id: &str, binary: &str) -> Value {
    let probes = contract_flags(id);
    if probes.is_empty() {
        return json!({"ok":false,"probes_checked":0,"verified_flags":0,"missing_flags":[],"error":format!("unknown target {id}")});
    }
    let mut verified = 0;
    let mut missing = Vec::new();
    for probe in probes {
        let args = &probe[..1];
        let probe_args = args.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        let environment = env::vars_os()
            .filter_map(|(key, value)| Some((key.into_string().ok()?, value.into_string().ok()?)))
            .collect::<BTreeMap<_, _>>();
        let platform = if cfg!(windows) {
            "win32"
        } else {
            std::env::consts::OS
        };
        let run =
            crate::targets::build_spawn_command(binary, &probe_args, platform, &environment, None);
        let output = Command::new(run.cmd).args(run.args).output();
        let Ok(output) = output else {
            return json!({"ok":false,"probes_checked":probes.len(),"verified_flags":verified,"missing_flags":missing,"error":format!("probe `{id}` failed: could not start")});
        };
        if !output.status.success() {
            return json!({"ok":false,"probes_checked":probes.len(),"verified_flags":verified,"missing_flags":missing,"error":format!("probe `{id}` failed: exit {}", output.status.code().unwrap_or(1))});
        }
        let text = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        for flag in &probe[1..] {
            if text.contains(flag) {
                verified += 1;
            } else {
                missing.push(format!("{}: {flag}", args.join(" ")));
            }
        }
    }
    json!({"ok":missing.is_empty(),"probes_checked":probes.len(),"verified_flags":verified,"missing_flags":missing,"error":Value::Null})
}

/// Run zero-token CLI `--help` contract checks for installed targets.
#[must_use]
pub fn check_contracts() -> Value {
    let mut targets = Map::new();
    let mut all_ok = true;
    for id in HOSTS {
        if let Some(binary) = braid_runtime_binary(id) {
            let report = help_probe(id, &binary);
            all_ok &= report["ok"] == true;
            targets.insert(id.to_owned(), report);
        }
    }
    json!({"ok":all_ok,"allOk":all_ok,"targets":targets.clone(),"contracts":targets})
}

fn indent_width(line: &str) -> usize {
    line.chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .map(|c| if c == '\t' { 2 } else { 1 })
        .sum()
}

fn scalar(raw: &str) -> Option<String> {
    let mut value = raw.trim();
    if value.is_empty() || value.starts_with("!!js") {
        return None;
    }
    if let Some((head, _)) = value.split_once(" #") {
        value = head.trim();
    }
    if value.len() >= 2
        && matches!(value.as_bytes()[0], b'\'' | b'"')
        && value.as_bytes().last() == Some(&value.as_bytes()[0])
    {
        value = &value[1..value.len() - 1];
    }
    (!value.is_empty()).then(|| value.to_owned())
}

fn default_model(text: &str) -> Value {
    let mut target = false;
    let mut config_indent = None;
    let (mut provider, mut model) = (None, None);
    let mut found = Value::Null;
    for line in text.lines().chain(["-"]) {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = indent_width(line);
        if trimmed.starts_with('-') {
            if target && provider.is_some() && model.is_some() {
                found = json!({"provider":provider,"model":model});
            }
            target = false;
            config_indent = None;
            provider = None;
            model = None;
        }
        if config_indent.is_some_and(|n| indent <= n) {
            config_indent = None;
        }
        let body = trimmed.trim_start_matches('-').trim();
        let Some((key, raw)) = body.split_once(':') else {
            continue;
        };
        match key.trim() {
            "id" if scalar(raw).as_deref() == Some("agent-default-model") => target = true,
            "config" if raw.trim().is_empty() => config_indent = Some(indent),
            "provider" if target && config_indent.is_some() => provider = scalar(raw),
            "model" if target && config_indent.is_some() => model = scalar(raw),
            _ => {}
        }
    }
    found
}

fn profile(path: PathBuf) -> Value {
    let exists = path.exists();
    let text = fs::read_to_string(&path).unwrap_or_default();
    let mut providers = Vec::new();
    let mut provider_indent = None;
    let mut entry_indent = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = indent_width(line);
        if trimmed
            .strip_prefix("providers:")
            .is_some_and(|tail| tail.trim_start().starts_with('#') || tail.trim().is_empty())
        {
            provider_indent = Some(indent);
            entry_indent = None;
            continue;
        }
        let Some(base) = provider_indent else {
            continue;
        };
        if indent <= base {
            provider_indent = None;
            entry_indent = None;
            continue;
        }
        let entry = *entry_indent.get_or_insert(indent);
        if indent != entry {
            continue;
        }
        let key = trimmed
            .split_once(':')
            .map(|(key, _)| key.trim())
            .and_then(scalar);
        if let Some(key) = key.filter(|key| key != "providers") {
            providers.push(key);
        }
    }
    json!({"exists":exists,"path":path,"default_model":default_model(&text),"providers":providers})
}

/// Inspect DSH desktop/headless/root `cordis.patch.yml` files for config drift without modifying them.
#[must_use]
pub fn check_dsh_config_drift(dsh_home_path: Option<&Path>, config: Option<&Value>) -> Value {
    let home = dsh_home_path
        .map(Path::to_path_buf)
        .unwrap_or_else(dsh_home);
    let root = profile(home.join("cordis.patch.yml"));
    let desktop = profile(home.join("profiles/desktop/cordis.patch.yml"));
    let headless = profile(home.join("profiles/headless/cordis.patch.yml"));
    let mut available = headless["providers"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    available.extend(root["providers"].as_array().cloned().unwrap_or_default());
    let empty_providers = Vec::new();
    let missing: Vec<_> = desktop["providers"]
        .as_array()
        .unwrap_or(&empty_providers)
        .iter()
        .filter(|id| !available.contains(id))
        .cloned()
        .collect();
    let d = &desktop["default_model"];
    let h = &headless["default_model"];
    let r = &root["default_model"];
    let absent = !d.is_null() && h.is_null() && r.is_null();
    let mismatch = absent
        || (!d.is_null()
            && !h.is_null()
            && (d["provider"] != h["provider"] || d["model"] != h["model"]));
    let hint = format!(
        "Compare {} with {}; shared settings go in {}.",
        desktop["path"].as_str().unwrap_or_default(),
        headless["path"].as_str().unwrap_or_default(),
        root["path"].as_str().unwrap_or_default()
    );
    let mut findings = Vec::new();
    if desktop["exists"] == true {
        if headless["exists"] == true {
            if !missing.is_empty() {
                findings.push(json!({"code":"missing_headless_providers","severity":"warn","message":format!("Custom desktop providers unavailable to dsh --profile headless: {}.", missing.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")),"hint":hint,"details":{"missing_providers":missing}}));
            }
            if mismatch {
                findings.push(json!({"code":"default_model_mismatch","severity":"warn","message":format!("DSH defaults differ: desktop={d}, headless={h}; braid uses --profile headless."),"hint":hint,"details":{"desktop":d,"headless":h,"root":r}}));
            }
        } else if !missing.is_empty() || absent {
            findings.push(json!({"code":"headless_profile_missing","severity":"warn","message":"braid runs dsh --profile headless; desktop-only providers/models are unavailable.","hint":hint,"details":{"missing_providers":missing,"desktop":d}}));
        }
    }
    let provider = config.and_then(|cfg| cfg["defaults"]["dsh"]["provider"].as_str());
    if home.exists() && provider.is_some_and(|id| !id.is_empty() && id != "deepseek-official") {
        let id = provider.unwrap();
        if !available.iter().any(|value| value.as_str() == Some(id)) {
            findings.push(json!({"code":"configured_provider_missing_in_headless","severity":"warn","message":format!("braid defaults.dsh.provider={id} is unavailable to dsh --profile headless."),"hint":format!("Define it in {} or {}; desktop config is {}.",headless["path"],root["path"],desktop["path"]),"details":{"provider":id,"desktop_has_provider":desktop["providers"].as_array().is_some_and(|items| items.iter().any(|value| value.as_str() == Some(id)))}}));
        }
    }
    json!({"ok":findings.is_empty(),"dsh_home":home,"desktop":desktop,"headless":headless,"root":root,"findings":findings})
}

/// Human-readable DSH drift warning lines.
#[must_use]
pub fn format_dsh_config_drift_lines(report: &Value) -> Vec<String> {
    if report["ok"] == true {
        return Vec::new();
    }
    let mut lines = vec!["Warning: DSH desktop/headless config drift:".to_owned()];
    for finding in report["findings"].as_array().into_iter().flatten() {
        lines.push(format!(
            "  - {}",
            finding["message"].as_str().unwrap_or_default()
        ));
        lines.push(format!(
            "    {}",
            finding["hint"].as_str().unwrap_or_default()
        ));
    }
    lines
}
