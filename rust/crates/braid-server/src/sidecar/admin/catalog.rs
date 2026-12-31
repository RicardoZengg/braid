//! Settings inventory, environment diagnostics and the model picker share native target discovery.
use super::super::{Control, Reply, home, now_ms, redaction, text, timestamp};
use braid_core::{
    reader::policy::{self, EffectiveConfig},
    store::policy_store,
    worker,
};
use braid_runtime::targets;
use serde_json::{Value, json};
use std::{
    env,
    sync::{Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

fn agy_base(model: &str) -> Option<&str> {
    let (base, suffix) = model.trim().rsplit_once('-')?;
    (matches!(
        suffix.to_ascii_lowercase().as_str(),
        "low" | "medium" | "high" | "xhigh"
    ) && policy::efforts_for_target("agy", model)[0].is_string())
    .then_some(base)
}

fn effective_model(config: &EffectiveConfig, id: &str, kind: &str) -> Value {
    // Passing defaults as explicit CLI overrides would discard AGY's model-encoded effort.
    let resolved = policy::resolve_model(config, id, &json!({"kind":kind})).unwrap_or_default();
    let (model_key, effort_key) = if kind == "ask" {
        ("askModel", "askEffort")
    } else {
        ("model", "effort")
    };
    let scope = |key| {
        config.overrides[format!("defaults.{id}.{key}")]["scope"]
            .as_str()
            .unwrap_or("builtin")
    };
    let mut effort_source = scope(effort_key);
    let mut base = resolved["model"].as_str();
    let mut efforts = policy::efforts_for_target(id, base.unwrap_or_default());
    if id == "agy" {
        if let Some(model) = base {
            base = Some(agy_base(model).unwrap_or(model));
        } else {
            efforts = json!([]);
        }
        if agy_base(text(&config.config["defaults"][id][model_key])).is_some()
            && config
                .overrides
                .get(format!("defaults.{id}.{effort_key}"))
                .is_none()
        {
            effort_source = scope(model_key);
        }
    }
    json!({"model": resolved["model"], "baseModel":base, "effort":resolved["effort"],
        "efforts":efforts, "modelSource":scope(model_key), "effortSource":effort_source})
}

pub(super) fn effective_models(config: &EffectiveConfig) -> Value {
    let mut effective = json!({});
    for id in policy::agent_ids() {
        let capabilities = &policy::registry()["agents"][id]["capabilities"];
        effective[id] = json!({
            "efforts":capabilities["efforts"], "effortEncodedInModel":capabilities["effortEncodedInModel"],
            "send":effective_model(config,id,"send"), "ask":effective_model(config,id,"ask")
        });
    }
    effective
}

fn parallel_rows(ids: &[String], row: impl Fn(&str) -> Value + Sync) -> Value {
    thread::scope(|scope| {
        let row = &row;
        let workers = ids
            .iter()
            .map(|id| (id, scope.spawn(move || row(id))))
            .collect::<Vec<_>>();
        let mut rows = json!({});
        for (id, worker) in workers {
            rows[id] = worker.join().expect("target discovery");
        }
        rows
    })
}

fn probe(binary: &str, args: &[&str], timeout: &str) -> Result<String, String> {
    let env = env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    let argv: Vec<_> = args.iter().map(|arg| arg.to_string()).collect();
    let mut spec =
        targets::build_spawn_spec(binary, &argv, &env, None).map_err(|e| e.to_string())?;
    spec.env_remove.extend([
        "ANTIGRAVITY_SIDECAR_UI_TOKEN".into(),
        "ANTIGRAVITY_CSRF_TOKEN".into(),
    ]);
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
        let mut error = format!("exit {}", out.execution.exit_code.unwrap_or(1));
        if !raw.trim().is_empty() {
            let clean = redaction::redact(raw, true);
            error.push_str(": ");
            error.extend(
                clean
                    .split_whitespace()
                    .take(240)
                    .collect::<Vec<_>>()
                    .join(" ")
                    .chars()
                    .take(240),
            );
        }
        return Err(error);
    }
    if args == ["models"] {
        Ok(stdout.into_owned())
    } else {
        Ok(format!("{stdout}\n{stderr}"))
    }
}

// The registry snapshot has help deadlines but not the flag lists in agent-registry.mjs.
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
        _ => &[],
    };
    let deadline = policy::registry()["agents"][id]["helpProbeTimeoutMs"]
        .as_u64()
        .unwrap_or(5000);
    let mut error = checks.is_empty().then(|| format!("unknown target {id}"));
    let mut missing = Vec::new();
    let mut verified = 0;
    for (args, flags) in checks {
        let output = match probe(
            binary,
            &args.split_whitespace().collect::<Vec<_>>(),
            &format!("{deadline}ms"),
        ) {
            Ok(output) => output,
            Err(reason) => {
                error = Some(format!("probe `{id} {args}` failed: {reason}"));
                break;
            }
        };
        for flag in flags.split_whitespace() {
            if output.contains(flag) {
                verified += 1;
            } else {
                missing.push(format!("{args}: {flag}"));
            }
        }
    }
    json!({"ok":missing.is_empty() && error.is_none(),"probes_checked":checks.len(),
        "verified_flags":verified,"missing_flags":missing,"error":error})
}

fn inventory() -> Value {
    parallel_rows(policy::agent_ids(), |id| {
        let binary = targets::resolve_target_binary(id)
            .filter(|file| targets::is_executable_file(file.as_ref(), true));
        let version = binary
            .as_deref()
            .and_then(|file| probe(file, &["--version"], "3s").ok())
            .and_then(|out| out.trim().lines().next().map(|s| s.trim().to_owned()));
        policy::discover_target(
            id,
            &json!({"env":binary,"executable":[binary],"version":version}),
        )
        .expect("registered target")
    })
}

pub(super) fn targets() -> Value {
    static CACHE: Mutex<Option<(Instant, Value)>> = Mutex::new(None);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((at, value)) = cache.as_ref()
        && at.elapsed() < Duration::from_secs(30)
    {
        return value.clone();
    }
    let value = inventory();
    *cache = Some((Instant::now(), value.clone()));
    value
}

pub(super) fn doctor() -> Value {
    // Unlike Settings, doctor must re-check the current installation, even inside the cache TTL.
    let targets = inventory();
    let installed: Vec<_> = policy::agent_ids()
        .iter()
        .filter(|id| targets[*id]["installed"] == true && targets[*id]["driverReady"] == true)
        .cloned()
        .collect();
    let contracts = parallel_rows(&installed, |id| contract(id, text(&targets[id]["binary"])));
    let ok = installed.iter().all(|id| contracts[id]["ok"] == true);
    json!({"ok":true, "all_contracts_ok":ok, "checked_at":timestamp(),
        "targets":targets, "contracts":contracts, "dsh_config_drift":{}})
}

fn decode_probe(id: &str, output: &str, facts: &mut Value) {
    let mut rows = Vec::new();
    let mut available = false;
    let mut chars = output.chars().peekable();
    let mut plain = String::new();
    while let Some(c) = chars.next() {
        if c == '\x1b' && chars.next_if_eq(&'[').is_some() {
            let _ = chars.by_ref().find(|c| ('@'..='~').contains(c));
        } else {
            plain.push(c);
        }
    }
    for line in plain.lines().map(str::trim) {
        if id == "grok" {
            if line.eq_ignore_ascii_case("Available models:") {
                available = true;
            } else if line.to_ascii_lowercase().starts_with("default model:") {
                facts["defaultModel"] = json!(line[14..].split_whitespace().next());
            } else if available
                && let Some(rest) = line.strip_prefix(['-', '*'])
                && let Some(model) = rest.split_whitespace().next()
            {
                rows.push(json!(model));
            }
        } else if let Some((name, label)) = line.split_once('\t').or_else(|| line.split_once("  "))
        {
            let (base, efforts) = match agy_base(name) {
                Some(base) => (base, json!([name[base.len() + 1..].to_ascii_lowercase()])),
                None => (name, policy::efforts_for_target("agy", name)),
            };
            let label = label.trim();
            let label = label
                .strip_suffix(')')
                .and_then(|s| s.rsplit_once('('))
                .filter(|(_, e)| {
                    matches!(
                        e.to_ascii_lowercase().as_str(),
                        "low" | "medium" | "high" | "xhigh"
                    )
                })
                .map_or(label, |(s, _)| s.trim_end());
            rows.push(json!({"id":base,"label":label,"efforts":efforts}));
        }
    }
    facts["models"] = rows.into();
}

struct Flight {
    started: u64,
    result: OnceLock<Value>,
}

fn discover(
    id: &str,
    configured: &Value,
    cache: &Value,
    refresh: bool,
    fast: bool,
    defer: bool,
) -> Value {
    static AGY: Mutex<Option<Arc<Flight>>> = Mutex::new(None);
    static GROK: Mutex<Option<Arc<Flight>>> = Mutex::new(None);
    let mut facts = json!({"configured":configured, "defaultModel":configured});
    let now = now_ms().max(0) as u64;
    let (id, slot) = match id {
        "agy" => ("agy", &AGY),
        "grok" => ("grok", &GROK),
        _ => return policy::discover_models(id, &facts, cache, now),
    };
    let mut pending = None;
    if !refresh {
        facts["fast"] = fast.into();
        facts["deferProbe"] = defer.into();
        let row = policy::discover_models(id, &facts, cache, now);
        if row["pending_probe"] == true {
            pending = Some(row);
        } else if row["cached"] == true || row["deferred"] == true {
            return row;
        }
    }

    // A foreground query joins a fast warm-up; a later explicit refresh supersedes it.
    let mut active = slot.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(prior) = active.as_ref()
        && (!refresh || now <= prior.started)
    {
        if let Some(row) = pending {
            return row;
        }
    } else {
        *active = Some(Arc::new(Flight {
            started: now,
            result: OnceLock::new(),
        }));
    }
    let flight = Arc::clone(active.as_ref().unwrap());
    drop(active);
    let run = move || {
        let mut facts = facts;
        flight
            .result
            .get_or_init(|| {
                facts["refresh"] = true.into();
                if let Some(binary) = targets::resolve_target_binary(id)
                    .filter(|file| targets::is_executable_file(file.as_ref(), true))
                {
                    facts["binary"] = true.into();
                    if let Ok(output) = probe(&binary, &["models"], "20s") {
                        decode_probe(id, &output, &mut facts);
                    }
                }
                let now = now_ms().max(0) as u64;
                let row = policy::discover_models(id, &facts, &Value::Null, now);
                let mut active = slot.lock().unwrap_or_else(|e| e.into_inner());
                if active
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &flight))
                {
                    let _ = policy_store::cache_models(&home(), id, &row, now, &timestamp());
                    *active = None;
                }
                row
            })
            .clone()
    };
    if let Some(row) = pending {
        thread::spawn(run);
        row
    } else {
        run()
    }
}

pub(super) fn models(ctx: &Control) -> Reply {
    let config = super::load(ctx, false)?;
    let requested = text(&ctx.payload["target"]).trim().to_lowercase();
    if !requested.is_empty() && !policy::agent_ids().contains(&requested) {
        return Err(super::super::fail(
            400,
            format!("unknown target \"{requested}\""),
        ));
    }
    let ids = if requested.is_empty() {
        policy::agent_ids()
    } else {
        std::slice::from_ref(&requested)
    };
    let flag = |key: &str| {
        let v = &ctx.payload[key];
        !v.is_null() && v != false && v.as_f64() != Some(0.0) && v != ""
    };
    let refresh = flag("refresh");
    let fast = flag("fast");
    let defer_hidden = requested.is_empty() && !refresh && ctx.payload["includeDisabled"] != true;
    let cache = super::read_json(&home().join("models-cache.json"));
    let targets = parallel_rows(ids, |id| {
        let defer = defer_hidden
            && (!policy::is_agent_enabled(&config.config, id)
                || matches!(id, "claude" | "grok")
                    && config.config["ui"]["showSecondaryAgents"] != true);
        discover(
            id,
            &config.config["defaults"][id]["model"],
            &cache,
            refresh,
            fast,
            defer,
        )
    });
    Ok(
        json!({"ok":true,"generatedAt":timestamp(),"targets":targets,"defaults":config.config["defaults"],
        "mappings":config.config["mappings"],"effective":effective_models(&config)}),
    )
}
