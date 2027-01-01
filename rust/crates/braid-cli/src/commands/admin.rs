//! Configuration, local harness inventory, and release management.
mod doctor;
mod models;
mod profiles;
mod update;

use crate::{Args, CliResult, config, paths, root, text, trajectory};
use braid_core::{lock, reader::policy, store::policy_store, worker};
use braid_runtime::{installer, targets};
use serde_json::{Value, json};
use std::{env, fs, io::Write, path::Path};
pub use update::notify;

pub fn run(a: &Args) -> CliResult {
    match a.cmd.as_str() {
        "config" => cmd_config(a),
        "install" => cmd_install(a),
        "uninstall" => cmd_uninstall(a),
        "ui" => cmd_ui(a),
        "models" => models::run(a),
        "doctor" => doctor::run(a),
        "update" | "_update_check" => update::run(a),
        _ => unreachable!(),
    }
}

const INSTALL_HOSTS: &[&str] = &["all", "agy", "codex", "dsh", "claude", "grok"];

fn install_opts(a: &Args) -> CliResult<installer::InstallOpts> {
    let host = a.get("host").unwrap_or("all").trim().to_ascii_lowercase();
    if !INSTALL_HOSTS.contains(&host.as_str()) {
        return Err(
            format!("invalid --host \"{host}\" (expected all|agy|codex|dsh|claude|grok)").into(),
        );
    }
    Ok(installer::InstallOpts {
        host,
        dry_run: a.flag("dryRun"),
        force: a.flag("force"),
        no_codex_cli: a.flag("noCodexCli"),
        json: a.flag("json"),
    })
}

fn print_installer_result(value: &Value, json_output: bool) {
    if json_output {
        println!("{value:#}");
    } else if value["results"].is_array() {
        let mut next_steps = Vec::new();
        println!("braid installer");
        for result in list(&value["results"]) {
            let host = text(&result["host"]);
            let status = text(&result["registration_status"]);
            if status.is_empty() {
                println!(
                    "  {host}: {}",
                    if result["removed"] == true {
                        "removed"
                    } else {
                        "unchanged"
                    }
                );
            } else {
                let label = if status == "prepared" {
                    "prepared (dry-run)"
                } else {
                    status
                };
                println!("  {host}:\n    registration: {label}");
            }
            if matches!(status, "manual" | "failed")
                && let Some(next) = result["next_command"].as_str()
            {
                next_steps.push((host, next, result["registration_error"].as_str()));
            }
        }
        if !next_steps.is_empty() {
            println!("\n--- Next step commands (registration not complete) ---");
            for (host, cmd, err) in next_steps {
                println!("  {host}: {cmd}");
                if let Some(reason) = err {
                    println!("    reason: {reason}");
                }
            }
        }
    } else {
        println!("{value}");
    }
}

fn cmd_install(a: &Args) -> CliResult {
    let opts = install_opts(a)?;
    let value = installer::run_install(&opts)?;
    print_installer_result(&value, opts.json);
    Ok(0)
}

fn cmd_uninstall(a: &Args) -> CliResult {
    let opts = install_opts(a)?;
    let value = installer::run_uninstall(&opts)?;
    print_installer_result(&value, opts.json);
    Ok(0)
}

fn cmd_ui(a: &Args) -> CliResult {
    let mut sidecar_args = Vec::new();
    if let Some(port) = a.get("port").filter(|s| !s.is_empty()) {
        let port = port
            .parse::<u16>()
            .map_err(|_| format!("invalid --port \"{port}\""))?;
        sidecar_args.extend(["--port".to_owned(), port.to_string()]);
    }
    sidecar_args.extend([
        "--workspace".to_owned(),
        root()?.to_string_lossy().into_owned(),
    ]);
    braid_server::sidecar::run_sidecar(&sidecar_args).map_err(Into::into)
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn read_json(file: impl AsRef<Path>) -> Value {
    fs::read(file)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn background(args: &[&str]) {
    use std::process::{Command, Stdio};
    if let Ok(exe) = env::current_exe() {
        let mut cmd = Command::new(exe);
        #[cfg(windows)]
        std::os::windows::process::CommandExt::creation_flags(&mut cmd, 0x08000200);
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
        let _ = cmd
            .args(args)
            .current_dir(env::temp_dir())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
}

fn environment() -> std::collections::BTreeMap<String, String> {
    env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect()
}

// Use the same supervisor as `ask` so deadlines include descendant cleanup on Windows.
fn probe(binary: &str, args: &[&str], timeout: &str) -> Result<String, String> {
    let args: Vec<_> = args.iter().map(|v| v.to_string()).collect();
    let spec = targets::build_spawn_spec(binary, &args, &environment(), None)
        .map_err(|e| e.to_string())?;
    let out = worker::run_ask(worker::Ask {
        spec,
        readonly: true,
        input: None,
        timeout: Some(timeout),
    })
    .map_err(|e| e.to_string())?;
    if let Some(stop) = out.execution.stop {
        return Err(format!("{stop:?}"));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if out.execution.exit_code != Some(0) {
        let raw = if stderr.trim().is_empty() {
            &stdout
        } else {
            &stderr
        };
        let mut msg = format!("exit {}", out.execution.exit_code.unwrap_or(1));
        if !raw.trim().is_empty() {
            msg.push_str(": ");
            msg.extend(
                raw.split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(240),
            );
        }
        return Err(msg);
    }
    Ok(if args == ["models"] {
        stdout.into_owned()
    } else {
        format!("{stdout}\n{stderr}")
    })
}

fn stale_overrides(overrides: &Value) -> Vec<Value> {
    ["mappings.codex.astra", "mappings.codex.sol", "defaults.codex.model", "defaults.codex.askModel"]
        .into_iter().filter_map(|key| {
            let info = &overrides[key];
            let v = text(&info["value"]);
            let legacy = if key.ends_with(".astra") { matches!(v,"gpt-6-astra"|"gpt-6.1-astra") } else { v=="gpt-6.1-sol" };
            let builtin = key.split('.').fold(&policy::registry()["builtin"], |cfg,k| &cfg[k]);
            (legacy && !builtin.is_null() && builtin!=v).then(|| json!({"key":key,"current_value":v,"builtin_value":builtin,"scope":info["scope"],"source":info["source"]}))
        }).collect()
}

fn print_stale(stale: &[Value]) {
    if stale.is_empty() {
        return;
    }
    println!(
        "\nWarning: global/repo config pins legacy model defaults that override newer built-ins:"
    );
    for x in stale {
        println!(
            "  - {} = {} (builtin: {}; from {})",
            text(&x["key"]),
            x["current_value"],
            x["builtin_value"],
            text(&x["source"])
        );
    }
    println!("  Reset global config to sparse `{{}}` with: braid config --init --global --force");
}

fn set_value(home: &Path, assignment: &str) -> CliResult<Value> {
    const DEFAULTS: &[&str] = &[
        "model",
        "askModel",
        "effort",
        "askEffort",
        "provider",
        "permissions",
        "stallTimeout",
    ];
    let raw = assignment.trim();
    let Some((dotted, value)) = raw.split_once('=').filter(|(k, _)| !k.is_empty()) else {
        return Err(format!(
            "invalid assignment \"{raw}\"; expected <group>.<target>.<key>=<value>"
        )
        .into());
    };
    let dotted = dotted.trim();
    let parts = dotted.split('.').collect::<Vec<_>>();
    let &[group, target, key] = parts.as_slice() else {
        return Err(
            format!("invalid config key \"{dotted}\"; expected <group>.<target>.<key>").into(),
        );
    };
    if !matches!(group, "agents" | "defaults" | "mappings") {
        return Err(format!(
            "invalid config group \"{group}\"; expected \"defaults\", \"mappings\", or \"agents\""
        )
        .into());
    }
    if !policy::agent_ids().iter().any(|id| id == target) {
        return Err(format!(
            "unknown target \"{target}\"; expected {}",
            policy::agent_ids().join(", ")
        )
        .into());
    }
    if key.is_empty() {
        return Err("config key cannot be empty".into());
    }
    if group == "agents" && key != "enabled" {
        return Err(format!("invalid agents key \"{key}\"; expected enabled").into());
    }
    if group == "defaults" && !DEFAULTS.contains(&key) {
        return Err(format!(
            "invalid defaults key \"{key}\"; expected {}",
            DEFAULTS.join(", ")
        )
        .into());
    }
    let value = match value.trim() {
        "null" => Value::Null,
        s if group == "agents" => s.parse::<bool>().map(Value::Bool).map_err(|_| {
            format!("invalid boolean \"{s}\" for agents.<target>.enabled (expected true|false)")
        })?,
        s => {
            let unquoted = s.strip_prefix(['"', '\'']).unwrap_or(s);
            let unquoted = unquoted.strip_suffix(['"', '\'']).unwrap_or(unquoted);
            Value::from(if unquoted.is_empty() { s } else { unquoted })
        }
    };
    policy_store::patch_global_config(
        home,
        "global",
        &json!({(group):{(target):{(key):value}}}),
        None,
    )?;
    Ok(
        json!({"path":home.join("config.json"),"group":group,"target":target,"key":key,"value":value}),
    )
}

fn init(a: &Args, root: &Path) -> CliResult {
    let traj = a.flag("trajectory") || a.get("trajectory").is_some_and(|s| !s.is_empty());
    if [a.flag("workspace"), a.flag("global"), traj]
        .into_iter()
        .filter(|v| *v)
        .count()
        > 1
    {
        return Err(
            "cannot combine `--global`, `--workspace`, and `--trajectory` in `braid config --init`"
                .into(),
        );
    }
    let dir = if a.flag("workspace") {
        root.join(".braid")
    } else if traj {
        trajectory(root)?
    } else {
        paths(a).home
    };
    fs::create_dir_all(&dir)?;
    let file = dir.join("config.json");
    if a.flag("force") {
        lock::write_atomic(&file, b"{}\n")?;
    } else {
        match fs::File::create_new(&file) {
            Ok(mut f) => f.write_all(b"{}\n")?,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(format!(
                    "config file already exists at {} (pass --force to overwrite)",
                    file.display()
                )
                .into());
            }
            Err(e) => return Err(e.into()),
        }
    }
    if a.flag("json") {
        println!("{:#}", json!({"initialized":file}));
    } else {
        println!("Initialized sparse braid config -> {}", file.display());
    }
    Ok(0)
}

fn cmd_config(a: &Args) -> CliResult {
    let root = root()?;
    let home = paths(a).home;
    if a.pos.first().is_some_and(|s| s == "set") {
        if a.pos.len() == 1 {
            return Err("config set needs <group>.<target>.<key>=<value>".into());
        }
        let applied = a.pos[1..]
            .iter()
            .map(|s| set_value(&home, s))
            .collect::<CliResult<Vec<_>>>()?;
        if a.flag("json") {
            println!("{:#}", json!({"ok":true,"applied":applied}));
        } else {
            for e in &applied {
                let shown = match &e["value"] {
                    Value::Null => "(deleted)".into(),
                    Value::String(s) => s.clone(),
                    v => v.to_string(),
                };
                println!(
                    "{}.{}.{} = {shown}  -> {}",
                    text(&e["group"]),
                    text(&e["target"]),
                    text(&e["key"]),
                    text(&e["path"])
                );
            }
        }
        return Ok(0);
    }
    if a.flag("init") {
        return init(a, &root);
    }
    let cfg = config(a, &root)?;
    let stale = stale_overrides(&cfg.overrides);
    let dir = trajectory(&root)?;
    if a.flag("json") {
        println!(
            "{:#}",
            json!({"home_dir":home,"trajectory_dir":dir,"loaded_files":cfg.loaded_files,"sources":cfg.sources,"provenance":cfg.provenance,"overrides":cfg.overrides,"stale_overrides":stale,"effective_config":cfg.config})
        );
        return Ok(0);
    }
    println!(
        "braid home:       {}\ntrajectory dir:    {}",
        home.display(),
        dir.display()
    );
    let loaded = cfg
        .loaded_files
        .iter()
        .map(|p| p.to_string_lossy())
        .collect::<Vec<_>>()
        .join(" -> ");
    println!(
        "loaded configs:    {}",
        if loaded.is_empty() {
            "(built-in defaults only)"
        } else {
            &loaded
        }
    );
    if let Some(entries) = cfg.overrides.as_object().filter(|m| !m.is_empty()) {
        println!("active overrides:");
        for (key, i) in entries {
            println!(
                "  - {key} = {} ({}: {})",
                i["value"],
                text(&i["scope"]),
                text(&i["source"])
            );
        }
    } else {
        println!("active overrides:  none (all effective values from builtin)");
    }
    print_stale(&stale);
    println!(
        "init / reset:      braid config --init [--global | --workspace | --trajectory] --force\n\n{:#}",
        cfg.config
    );
    Ok(0)
}
