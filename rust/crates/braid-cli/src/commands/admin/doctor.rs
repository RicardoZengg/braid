use super::super::usage_prune::{doctor_fixes, hygiene};
use super::{
    Args, CliResult, config, list, policy, print_stale, probe, profiles, root, stale_overrides,
    targets, text, update, worker,
};
use braid_runtime::drivers::{self, InvocationKind, InvocationRequest};
use serde_json::{Value, json};
use std::{fs, time::Instant};

// The policy registry contains probe deadlines but omits the JS contract flag lists.
fn contract(id: &str, binary: &str) -> Value {
    let checks: &[(&str, &str)] = match id {
        "agy" => &[(
            "--help",
            "--print --model --output-format --print-timeout --add-dir --conversation --mode --dangerously-skip-permissions --sandbox",
        )],
        "codex" => &[
            (
                "exec --help",
                "--json --ephemeral --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox --sandbox --config --model",
            ),
            (
                "exec resume --help",
                "--json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox --config --model",
            ),
        ],
        "claude" => &[(
            "--help",
            "--print --output-format --verbose --add-dir --resume --model --effort --permission-mode --permission-prompts --dangerously-skip-permissions --restricted --disallowed-tools --no-session-persistence",
        )],
        "dsh" => &[
            ("--help", "--profile --patch"),
            (
                "--profile headless --help",
                "--json --session-id --permission-mode --approval-policy --add-dir",
            ),
        ],
        "grok" => &[(
            "--help",
            "--single --output-format --cwd --resume --model --reasoning-effort --permission-mode --always-approve --disallowed-tools --deny --sandbox",
        )],
        _ => unreachable!(),
    };
    let timeout = format!(
        "{}ms",
        policy::registry()["agents"][id]["helpProbeTimeoutMs"]
            .as_u64()
            .unwrap_or(5000)
    );
    let mut verified = 0;
    let mut missing = vec![];
    let mut error = None;
    for (args, flags) in checks {
        match probe(
            binary,
            &args.split_whitespace().collect::<Vec<_>>(),
            &timeout,
        ) {
            Ok(out) => {
                for flag in flags.split_whitespace() {
                    if out.contains(flag) {
                        verified += 1;
                    } else {
                        missing.push(format!("{args}: {flag}"));
                    }
                }
            }
            Err(e) => {
                error = Some(format!("probe `{id} {args}` failed: {e}"));
                break;
            }
        }
    }
    json!({"ok":missing.is_empty() && error.is_none(),"probes_checked":checks.len(),"verified_flags":verified,"missing_flags":missing,"error":error})
}

fn ping(id: &str, binary: &str, cfg: &Value) -> CliResult<Value> {
    let (model, effort) =
        drivers::resolve_model_and_effort(id, InvocationKind::Ask, None, None, cfg)?;
    let req = InvocationRequest {
        kind: InvocationKind::Ask,
        prompt: "Reply with the exact word OK and nothing else.".into(),
        model,
        effort,
        timeout: Some("45s".into()),
        workspace: root()?,
        readonly: true,
        permissions: policy::effective_permissions(cfg, id, false, false).to_string(),
        ..Default::default()
    };
    let inv = drivers::build_invocation(id, &req)?;
    let spec =
        targets::build_spawn_spec(binary, &inv.args, &super::environment(), inv.cwd.as_deref());
    let out = spec.and_then(|spec| {
        worker::run_ask(worker::Ask {
            spec,
            readonly: true,
            input: inv.stdin_text.map(String::into_bytes),
            timeout: Some("45s"),
        })
    });
    for file in inv.cleanup_files {
        let _ = fs::remove_file(file);
    }
    let out = out?;
    if out.execution.stop.is_some() {
        return Err("ping timed out after 45s".into());
    }
    let out = drivers::parse_ask_output(
        id,
        &String::from_utf8_lossy(&out.stdout),
        &String::from_utf8_lossy(&out.stderr),
        out.execution.exit_code,
    )?;
    if let Some(error) = out.error {
        return Err(error.into());
    }
    Ok(
        json!({"ok":true,"model":req.model,"reply":out.response.trim().chars().take(80).collect::<String>()}),
    )
}

fn target_report(id: &str, a: &Args, cfg: &Value) -> CliResult<(Value, Value, Value)> {
    let binary = targets::resolve_target_binary(id)
        .filter(|p| targets::is_executable_file(p.as_ref(), true));
    let version = binary
        .as_deref()
        .and_then(|p| probe(p, &["--version"], "3s").ok())
        .and_then(|s| s.trim().lines().next().map(|x| x.trim().to_string()));
    let row = policy::discover_target(
        id,
        &json!({"env":binary,"executable":[binary],"version":version}),
    )?;
    let mut check = Value::Null;
    let mut reply = Value::Null;
    if let Some(bin) = binary
        && row["driverReady"] == true
    {
        if a.flag("check") {
            check = contract(id, &bin);
        }
        if a.flag("ping") {
            let t = Instant::now();
            reply = ping(id, &bin, cfg).unwrap_or_else(
                |e| json!({"ok":false,"error":e.to_string().chars().take(240).collect::<String>()}),
            );
            reply["latency_ms"] = json!(t.elapsed().as_millis());
        }
    }
    Ok((row, check, reply))
}

fn print_target(id: &str, row: &Value, check: &Value, ping: &Value) {
    let status = if row["installed"] != true {
        "NOT FOUND"
    } else if row["driverReady"] == true {
        "READY"
    } else {
        "DETECTED (Phase 2)"
    };
    let version = row["version"]
        .as_str()
        .map(|s| format!(" ({s})"))
        .unwrap_or_default();
    println!(
        "  {id:<8} {status:<20} {}{version}",
        row["binary"].as_str().unwrap_or("-")
    );
    if !check.is_null() {
        let msg = if check["ok"] == true {
            format!(
                "OK ({} flags across {} --help probe(s))",
                check["verified_flags"], check["probes_checked"]
            )
        } else if let Some(e) = check["error"].as_str() {
            format!("FAILED ({e})")
        } else {
            format!(
                "DRIFT (missing: {})",
                list(&check["missing_flags"])
                    .iter()
                    .map(text)
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        };
        println!("           contract: {msg}");
    }
    if !ping.is_null() {
        let msg = if ping["ok"] == true {
            format!(
                "OK in {}ms [{}] -> \"{}\"",
                ping["latency_ms"],
                ping["model"].as_str().unwrap_or("default"),
                text(&ping["reply"])
            )
        } else {
            format!("FAILED ({})", text(&ping["error"]))
        };
        println!("           ping: {msg}");
    }
}

fn print_fixes(f: &Value) {
    let (verb, field, entries) = if f["dry_run"] == true {
        ("[dry-run] Would fix", "matched", "matched_entries")
    } else {
        ("Fixed", "removed", "removed_entries")
    };
    println!(
        "\n{verb} {} empty trajectories, {} stale locks, {} job artifacts, {} dead repo-index entries.",
        list(&f["empty_trajectories"][field]).len(),
        list(&f["stale_locks"][field]).len(),
        list(&f["job_artifacts"][field]).len(),
        f["dead_repo_indexes"][entries]
    );
    for line in list(&f["manual_guidance"]) {
        println!("  {}", text(line));
    }
}

pub(super) fn run(a: &Args) -> CliResult {
    let cfg = config(a, &root()?)?;
    let stale = stale_overrides(&cfg.overrides);
    let drift = profiles::drift(&cfg.config);
    let mut output = json!({"targets":{},"dsh_config_drift":drift,"stale_overrides":stale});
    if a.flag("fix") {
        output["fixes"] = doctor_fixes(a)?;
    }
    if a.flag("check") {
        output["contracts"] = json!({});
        output["contracts_ok"] = true.into();
    }
    if a.flag("ping") {
        output["pings"] = json!({});
    }
    let reports = std::thread::scope(|scope| {
        let config = &cfg.config;
        let workers = policy::agent_ids()
            .iter()
            .map(|id| scope.spawn(move || target_report(id, a, config)))
            .collect::<Vec<_>>();
        workers
            .into_iter()
            .map(|t| t.join().map_err(|_| "target discovery failed")?)
            .collect::<CliResult<Vec<_>>>()
    })?;
    for (id, (row, contract, ping)) in policy::agent_ids().iter().zip(reports) {
        output["targets"][id] = row;
        if !contract.is_null() {
            if contract["ok"] != true {
                output["contracts_ok"] = false.into();
            }
            output["contracts"][id] = contract;
        }
        if !ping.is_null() {
            output["pings"][id] = ping;
        }
    }
    let code = i32::from(output["contracts_ok"] == false);
    let update = update::check(a, &cfg.config);
    let h = hygiene(a)?;
    if a.flag("json") {
        output["hygiene"] = h;
        output["update"] = update;
        println!("{output:#}");
        return Ok(code);
    }
    println!("braid doctor — Target Harness Inventory\n");
    for id in policy::agent_ids() {
        print_target(
            id,
            &output["targets"][id],
            &output["contracts"][id],
            &output["pings"][id],
        );
    }
    println!("\n  update   {}", update::status(&update));
    if update["update_available"] == true {
        let mode = update::install_mode(a, &update)?;
        println!(
            "           upgrade:  {}\n           releases: {}",
            text(&mode["upgrade_command"]),
            update::RELEASES
        );
    }
    let jobs = &h["jobs"];
    let lock = if h["state_lock"]["stale"] == true {
        "STALE"
    } else {
        "ok"
    };
    let kb = h["trajectory_bytes"].as_f64().unwrap_or_default() / 1024.;
    println!(
        "  hygiene  jobs={} (running={}, crashed={}, archived={}) worktrees={} pending_artifacts={} lock={lock} storage={kb:.1}KB",
        jobs["total"],
        jobs["running"],
        jobs["crashed"],
        jobs["archived"],
        h["managed_worktrees"]["total"],
        h["pending_artifacts"]
    );
    print_stale(&stale);
    if drift["ok"] != true {
        println!("\nWarning: DSH desktop/headless config drift:");
        for finding in list(&drift["findings"]) {
            println!(
                "  - {}\n    {}",
                text(&finding["message"]),
                text(&finding["hint"])
            );
        }
    }
    if let Some(f) = output.get("fixes") {
        print_fixes(f);
    }
    Ok(code)
}
