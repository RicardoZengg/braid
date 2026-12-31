use super::*;
use braid_core::dispatch::{self, Entry, Scope};
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::mpsc,
    time::{Duration, Instant},
};

fn scope(p: &Value) -> ReadResult<Scope> {
    let mut scope = Scope::new(
        Path::new(text(&p["home"])?),
        Path::new(text(&p["root"])?),
        text(&p["now"])?,
        object(&p["facts"])?.clone(),
    )?;
    scope.entry = match p.get("entry").map(Value::as_str) {
        None | Some(Some("cli")) => Entry::Cli,
        Some(Some("control")) => Entry::Control,
        Some(Some("flow")) => Entry::Flow,
        _ => return Err(INVALID),
    };
    Ok(scope)
}

fn dispatch_plan(p: &Value) -> ReadResult<Value> {
    let s = scope(p)?;
    let plan = match text(&p["action"])? {
        "send" => dispatch::dispatch_send,
        "continue" => dispatch::continue_job,
        "restart" => dispatch::dispatch_restart,
        "handoff" => dispatch::dispatch_handoff,
        "fork" => dispatch::dispatch_fork,
        _ => return Err(INVALID),
    }(&s, object(&p["request"])?, text(&p["id"])?)?;
    Ok(json!({"spec":plan.spec(),"input":plan.input()}))
}

fn dispatch_auto_plan(p: &Value) -> ReadResult<Value> {
    // routing.mjs already evaluated the policy and owns the reservation and rollback.
    // Only plan its isolated send: dispatch_auto would reserve and register it twice.
    if flag(p, "reserved")? {
        let q = object(&p["request"])?;
        if p["action"] != "send" || (q["readonly"] != true && q["worktree"].is_null()) {
            return Err(INVALID);
        }
        return dispatch_plan(p);
    }
    host_call("auto", p, |p, call| {
        let s = scope(p)?;
        dispatch::dispatch_auto(&s, object(&p["request"])?, text(&p["id"])?, |plan, job| {
            let reply = call(json!({"spec":plan.spec(),"input":plan.input(),"job":job}));
            match reply["started"].as_bool() {
                Some(true) => dispatch::Start::Started(reply["job"].clone()),
                Some(false) => dispatch::Start::NotStarted,
                None => dispatch::Start::Unknown,
            }
        })
    })
}

fn ask_timeout_and_run(p: &Value) -> ReadResult<Value> {
    use braid_core::{
        process::SpawnSpec,
        worker::{Ask, Stop, ask_timeout, run_ask},
    };

    let timeout = Some(text(&p["timeout"])?);
    let budget = ask_timeout(timeout).map_err(|_| INVALID)?;
    let Some(program) = p.get("program") else {
        return Ok(json!({"timeoutMs":budget.as_millis()}));
    };
    if !flag(p, "readonly")? {
        return Err(failure(ErrorCategory::Unauthorized));
    }
    let mut spec = SpawnSpec::new(text(program)?);
    spec.cwd = Some(text(&p["cwd"])?.into());
    spec.args = serde_json::from_value(p["args"].clone()).map_err(|_| INVALID)?;
    if let Some(env) = p.get("env") {
        spec.env_overrides = serde_json::from_value(env.clone()).map_err(|_| INVALID)?;
    }
    let input = match &p["stdinText"] {
        Value::Null => None,
        Value::String(s) => Some(s.as_bytes().to_vec()),
        _ => return Err(INVALID),
    };
    let captured = match run_ask(Ask {
        spec,
        readonly: true,
        input,
        timeout,
    }) {
        Ok(output) => output,
        Err(e) => return Ok(json!({"launchError":e.to_string()})),
    };
    let execution = captured.execution;
    if let Some(stop) = execution.stop {
        let reason = match stop {
            Stop::HardTimeout => "timeout",
            Stop::OutputLimit => "output_limit",
            Stop::InputClosed => "input_closed",
            _ => "stream_error",
        };
        return Ok(json!({"stop":reason,"cleanup":execution.cleanup}));
    }
    Ok(json!({
        "stdout":String::from_utf8_lossy(&captured.stdout),
        "stderr":String::from_utf8_lossy(&captured.stderr),
        "exitCode":execution.exit_code.unwrap_or(1),
        "stdinFinished":execution.stdin_error.is_none(),
    }))
}

fn steer_execution_id(p: &Value) -> ReadResult<Value> {
    Ok(json!({"executionId":dispatch::execution_id(object(&p["job"])?) }))
}

fn steer_preview(p: &Value) -> ReadResult<Value> {
    dispatch::preview_steer(&scope(p)?, object(&p["request"])?)
}

fn steer_execute(p: &Value) -> ReadResult<Value> {
    if let Some(row) = p.get("receipt") {
        // A receipt lookup has no prompt. Never replay or attempt delivery on this branch.
        let progress = object(row)?["progress"].as_str().unwrap_or_default();
        let retry = progress == "stopped"
            && row["no_effect"] == true
            && row["continued_job_id"].is_null()
            && row["reserved_job_id"].is_null();
        let code = match progress {
            "continued" | "injected" => 0,
            "stopped" => 3,
            _ => 2,
        };
        return Ok(json!({"canRetry": retry, "exitCode": code}));
    }
    let mut s = scope(p)?;
    // The host has already claimed the operation under its trajectory lock. Replay the
    // durable claim before asynchronous I/O; a missing claim must fail preflight, never start.
    s.facts["stale"] = true.into();
    dispatch::execute_steer(
        &s,
        object(&p["request"])?,
        "",
        |_, _| Value::Null,
        |_, _| dispatch::Start::NotStarted,
    )
}

// P5 holds the claim across a synchronous closure. Yield just the transport request to
// the JS event loop, then resume that very same call (never replay it) on the host ACK.
struct Pending {
    reply: mpsc::Sender<Value>,
    events: mpsc::Receiver<ReadResult<Value>>,
    since: Instant,
}

thread_local! {
    static PENDING: RefCell<HashMap<(&'static str, String), Pending>> = RefCell::default();
}

const LOST: CoreError = CoreError {
    category: ErrorCategory::ExecutionFailed,
    effect: EffectState::Unknown,
};
const ACK_TIMEOUT: Duration = Duration::from_secs(60);

fn host_call(
    channel: &'static str,
    p: &Value,
    run: impl FnOnce(&Value, &dyn Fn(Value) -> Value) -> ReadResult<Value> + Send + 'static,
) -> ReadResult<Value> {
    let key = (channel, text(&p["attemptId"])?.to_owned());
    let pending = PENDING.with_borrow_mut(|calls| {
        calls.retain(|_, v| v.since.elapsed() < ACK_TIMEOUT);
        calls.remove(&key)
    });
    let mut pending = match (p.get("reply"), pending) {
        (Some(reply), Some(call)) => {
            call.reply.send(reply.clone()).map_err(|_| LOST)?;
            call
        }
        (Some(_), None) => return Err(LOST),
        (None, Some(call)) => {
            PENDING.with_borrow_mut(|calls| calls.insert(key, call));
            return Err(failure(ErrorCategory::StaleEvidence));
        }
        (None, None) => {
            let (reply, replies) = mpsc::channel();
            let (send, events) = mpsc::channel();
            let p = p.clone();
            std::thread::Builder::new()
                .spawn(move || {
                    let result = run(&p, &|request| {
                        if send.send(Ok(json!({"send":request}))).is_err() {
                            return Value::Null;
                        }
                        replies.recv_timeout(ACK_TIMEOUT).unwrap_or_default()
                    });
                    let _ = send.send(result.map(|receipt| json!({"receipt":receipt})));
                })
                .map_err(|_| failure(ErrorCategory::ExecutionFailed))?;
            Pending {
                reply,
                events,
                since: Instant::now(),
            }
        }
    };
    let event = pending
        .events
        .recv_timeout(ACK_TIMEOUT)
        .map_err(|_| LOST)??;
    if event.get("send").is_some() {
        pending.since = Instant::now();
        PENDING.with_borrow_mut(|calls| calls.insert(key, pending));
    }
    Ok(event)
}

fn callback_dispatch(p: &Value) -> ReadResult<Value> {
    use dispatch::CallbackResult;
    if let Some(callbacks) = p.get("policy") {
        let reason = observation::callback_retry_reason(
            object(&p["job"])?,
            object(callbacks)?,
            text(&p["kind"])?,
            p["attemptId"].as_str(),
        );
        return Ok(json!({"reason":reason}));
    }
    host_call("callback", p, |p, call| {
        let mut s = scope(p)?;
        // The trusted host also applies explicit --config and injected callback settings.
        if let Some(cfg) = s.facts.get("callbacks") {
            s.config.config["callbacks"] = object(cfg)?.clone();
        }
        dispatch::dispatch_callback(
            &s,
            object(&p["job"])?,
            text(&p["kind"])?,
            text(&p["attemptId"])?,
            p["retryOf"].as_str(),
            p["body"].as_str().unwrap_or_default(),
            |req| {
                let result = call(json!({"payload":req.payload,"timeoutMs":req.timeout_ms,
                    "idempotencyKey":req.idempotency_key}));
                if let Some(code) = result["status_code"]
                    .as_u64()
                    .and_then(|v| v.try_into().ok())
                {
                    CallbackResult::Http(code)
                } else if let Some(code) =
                    result["exit_code"].as_i64().and_then(|v| v.try_into().ok())
                {
                    CallbackResult::Exit(code)
                } else if result["status"] == "failed" && result["outcome_unknown"] != true {
                    CallbackResult::NotStarted
                } else {
                    CallbackResult::Unknown
                }
            },
        )
    })
}

fn dsh_report_queue(p: &Value) -> ReadResult<Value> {
    let mut s = scope(p)?;
    if let Some(enabled) = s.facts.get("dshReportReinject") {
        s.config.config["dshReportReinject"] = enabled.clone();
    }
    dispatch::queue_dsh_report(
        &s,
        object(&p["job"])?,
        p["body"].as_str().unwrap_or_default(),
    )
}

fn dsh_report_reinject(p: &Value) -> ReadResult<Value> {
    host_call("reinject", p, |p, call| {
        dispatch::reinject_dsh(
            &scope(p)?,
            object(&p["job"])?,
            text(&p["sessionId"])?,
            text(&p["attemptId"])?,
            |request| call(request.clone()) == true,
        )
    })
}

#[allow(clippy::type_complexity)]
const DISPATCH_OPS: &[(&str, fn(&Value) -> Result<Value, CoreError>)] = &[
    ("dispatch_plan", dispatch_plan),
    ("dispatch_auto_plan", dispatch_auto_plan),
    ("ask_timeout_and_run", ask_timeout_and_run),
    ("steer_execution_id", steer_execution_id),
    ("steer_preview", steer_preview),
    ("steer_execute", steer_execute),
    ("callback_dispatch", callback_dispatch),
    ("dsh_report_queue", dsh_report_queue),
    ("dsh_report_reinject", dsh_report_reinject),
];

#[napi_derive::napi]
pub fn get_dispatch_handshake_json() -> String {
    json!({"version":CORE_CONTRACT_VERSION,"operations":DISPATCH_OPS.iter().map(|(op,_)|op).collect::<Vec<_>>()}).to_string()
}

#[napi_derive::napi]
pub fn invoke_dispatch_op_json(request_json: String) -> String {
    query_response(
        parse_request(&request_json, "dispatch").and_then(|request| {
            let (_, op) = DISPATCH_OPS
                .iter()
                .find(|(name, _)| request["operation"] == *name)
                .ok_or(UNAVAILABLE)?;
            op(&request["payload"]).map(|value| value.to_string())
        }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    fn invoke(op: &str, payload: Value) -> Value {
        let request = json!({"version":CORE_CONTRACT_VERSION,"kind":"dispatch",
            "operation":op,"payload":payload});
        serde_json::from_str(&invoke_dispatch_op_json(request.to_string())).unwrap()
    }

    #[test]
    fn rejects_unknown_ops_invalid_budgets_and_unmatched_acks() {
        let handshake: Value = serde_json::from_str(&get_dispatch_handshake_json()).unwrap();
        assert_eq!(handshake["version"], CORE_CONTRACT_VERSION);
        assert_eq!(
            handshake["operations"].as_array().unwrap().len(),
            DISPATCH_OPS.len()
        );
        assert_eq!(
            invoke("query.status", json!({}))["error"]["category"],
            "capability_unavailable"
        );
        assert_eq!(
            invoke("ask_timeout_and_run", json!({"timeout":"0"}))["error"]["category"],
            "invalid_input"
        );
        let ack = invoke(
            "callback_dispatch",
            json!({"attemptId":"missing","reply":{}}),
        );
        assert_eq!(ack["error"]["effect"], "unknown");
    }

    #[test]
    fn plan_is_pure_and_auto_reserves_only_until_a_proven_launch_failure() {
        let tmp = std::env::var_os("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp"));
        let home = tmp.join(format!("dispatch-node-{}", std::process::id()));
        fs::create_dir_all(&tmp).unwrap();
        fs::create_dir(&home).unwrap();
        let root = home.join("repo");
        fs::create_dir_all(root.join(".git")).unwrap();
        let mut p = json!({
            "home":home,"root":root,"now":"2026-12-31T12:00:00.000Z", "id":"child",
            "facts":{"available":["codex"],"host":"dsh","sessionId":"owner"},
            "action":"send", "request":{"to":"codex","prompt":"review","readonly":true}
        });
        for entry in ["cli", "control", "flow"] {
            p["entry"] = entry.into();
            let result = invoke("dispatch_plan", p.clone());
            assert_eq!(result["result"]["spec"]["target"], "codex", "{result}");
        }
        assert!(!home.join("trajectories").exists());
        let config = json!({"routing":{"mode":"auto_safe","autoSafeScenarios":["review"],
            "candidates":["codex"],"maxAutoDelegatesPerSession":1}});
        fs::write(home.join("config.json"), config.to_string()).unwrap();
        p["entry"] = "cli".into();
        p["request"] =
            json!({"scenario":"review","execute":true,"prompt":"review","requireReadonly":true});
        p["attemptId"] = "launch".into();
        let pending = invoke("dispatch_auto_plan", p);
        assert_eq!(
            pending["result"]["send"]["job"]["readonly"], true,
            "{pending}"
        );
        let count = || {
            let raw = fs::read(home.join("routing-state.json")).unwrap();
            serde_json::from_slice::<Value>(&raw).unwrap()["sessions"]["owner"]["count"]
                .as_u64()
                .unwrap_or_default()
        };
        assert_eq!(count(), 1);
        let result = invoke(
            "dispatch_auto_plan",
            json!({"attemptId":"launch","reply":{"started":false}}),
        );
        assert_eq!(result["error"]["effect"], "not_applied");
        assert_eq!(count(), 0);
        fs::remove_dir_all(home).unwrap();
    }
}
