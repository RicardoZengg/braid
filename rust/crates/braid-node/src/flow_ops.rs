use super::*;
use braid_core::flow::{
    self, FlowResult,
    checkpoint::{Control, Store},
    functional::Execution,
    loader::Loader,
    staged::Definition,
};
use std::{cell::RefCell, collections::HashMap};

fn required(v: &Value) -> FlowResult<&str> {
    text(v).map_err(|_| "invalid_input")
}

fn loader(p: &Value) -> FlowResult<Loader<'_>> {
    Ok(Loader {
        workspace: Path::new(required(&p["root"])?),
        home: Path::new(required(&p["home"])?),
    })
}

// Loader::init writes the template. This channel only plans it; the host owns the
// packaged source and the exclusive create (including its public EEXIST error).
fn init_plan(p: &Value) -> FlowResult<Value> {
    let dirs = loader(p)?;
    let name = required(&p["name"])?;
    if !matches!(required(&p["template"])?, "pr-review" | "bugfix-tdd")
        || name.len() > 48
        || !name.as_bytes()[0].is_ascii_alphanumeric()
        || !name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
    {
        return Err("invalid_template");
    }
    let (scope, base) = if flag(p, "global").map_err(|_| "invalid_input")? {
        ("global", dirs.home.to_owned())
    } else {
        ("workspace", dirs.workspace.join(".braid"))
    };
    let dir = std::path::absolute(base.join("flows").join(name)).map_err(|_| "invalid_input")?;
    Ok(json!({"scope":scope,"dir":dir,"filePath":dir.join("flow.mjs")}))
}

fn definition(p: &Value) -> FlowResult<Definition> {
    // Parsing the original text (not a re-serialized Value) preserves schema and pool order.
    Definition::parse(required(&p["source"])?)
}

fn normalize(p: &Value) -> FlowResult<Value> {
    let def = definition(p)?;
    let mut out = json!({"value":def.value(),"canonical":def.canonical(),"initial":def.initial()});
    if let Some(from) = p.get("fromStage") {
        out["affected"] = def.affected(required(from)?)?.into();
    }
    Ok(out)
}

fn retry(p: &Value) -> FlowResult<Value> {
    let obs = p
        .get("obs")
        .filter(|v| v.is_object())
        .ok_or("invalid_input")?;
    let context = obs["progress"]
        .get("context_window")
        .filter(|v| v.is_object())
        .unwrap_or(&obs["context_window"]);
    Ok(json!({
        "decision":flow::retry::decide(&p["task"],&p["state"],obs),
        "signature":flow::retry::signature(obs),"percent":flow::retry::trusted_percent(context)
    }))
}

// The JS worker already owns state.lock when publishing a reducer result or a
// single dispatch intent. Never re-enter Store's transaction from these decisions.
fn checkpoint_save(p: &Value) -> FlowResult<Value> {
    if let Some(current) = p.get("current") {
        let seq = current["execution_seq"].as_u64().unwrap_or(1);
        let next = p["workflow"]["stages"]
            .as_array()
            .ok_or("invalid_checkpoint")?;
        if p["expectedSeq"] != seq {
            return Ok(json!({"stale":true}));
        }
        let changed = current["stages"].as_array().is_some_and(|stages| {
            stages.iter().any(|s| {
                s["approved_at"].is_string()
                    && !next
                        .iter()
                        .any(|n| n["key"] == s["key"] && n["approved_at"].is_string())
            })
        });
        return Ok(json!({"approvalChanged":changed}));
    }
    let def = definition(p)?;
    if let Some(hash) = p.get("definitionHash")
        && *hash != def.value()["definitionHash"]
    {
        return Err("staged_flow_conflict");
    }
    store(p, &def)?.init()
}

fn store<'a>(p: &'a Value, def: &'a Definition) -> FlowResult<Store<'a>> {
    let mut store = Store::new(Path::new(required(&p["dir"])?), required(&p["id"])?, def)?;
    if let Some(family) = p.get("family") {
        for dir in family.as_array().ok_or("invalid_trajectory")? {
            store.add_worktree(required(dir)?.into())?;
        }
    }
    store.live = p["live"].clone();
    store.exited = p.get("exited").filter(|v| v.is_object()).cloned();
    Ok(store)
}

fn control(p: &Value) -> FlowResult<Value> {
    let action = required(&p["action"])?;
    if action == "claim" && p.get("slot").is_some() {
        let w = &p["workflow"];
        let task = &w["tasks"][required(&p["slot"])?];
        if !p["expectedSeq"].is_null()
            && p["expectedSeq"] != w["execution_seq"].as_u64().unwrap_or(1)
        {
            return Ok(json!({"claimed":false,"stale":true}));
        }
        return Ok(json!({"claimed":task["phase"]=="pending"}));
    }
    let def = definition(p)?;
    let store = store(p, &def)?;
    let expected = &p["expected"];
    let command = match action {
        "approve" => Control::Approve(required(&p["stage"])?),
        "claim" | "resume" => Control::Resume(p["stage"].as_str()),
        "rerun" => Control::Rerun(required(&p["stage"])?),
        "cancel" => Control::Cancel,
        "attach" => {
            let pid = p["pid"]
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .ok_or("invalid_worker")?;
            return store.attach(expected, pid, &p["identity"]);
        }
        "release" => return store.release(expected),
        _ => return Err("invalid_action"),
    };
    store.control(expected, command)
}

fn trace(p: &Value) -> FlowResult<Value> {
    if p.get("source").is_some() {
        return Ok(flow::trace::graph(&definition(p)?, &p["workflow"]));
    }
    let mut trace = p["trace"].clone();
    if let Some(step) = p.get("step") {
        flow::trace::record(&mut trace, step)?;
    } else if let Some(jobs) = p.get("jobs") {
        flow::trace::merge_spawned(&mut trace, jobs.as_array().ok_or("invalid_jobs")?)?;
    } else {
        trace = flow::trace::create(
            required(&p["id"])?,
            required(&p["name"])?,
            required(&p["at"])?,
        );
    }
    Ok(json!({"trace":trace}))
}

thread_local! {
    // N-API calls are synchronous on the owning JS thread. Keeping Execution alive
    // across callbacks also keeps its scoped orchestrator roster alive until close.
    static RUNS: RefCell<HashMap<String, Execution>> = RefCell::default();
}

fn functional(p: &Value) -> FlowResult<Value> {
    if let Some(spec) = p.get("spec") {
        return flow::functional::agent(required(spec)?, &p["options"]);
    }
    RUNS.with_borrow_mut(|runs| {
        let (handle, run, actions) = if let Some(handle) = p.get("handle") {
            let id = required(handle)?;
            let run = runs.get_mut(id).ok_or("stale_callback")?;
            if let Some(reason) = p.get("close") {
                run.close(required(reason)?);
            } else if let Err(e) = run.complete(required(&p["callId"])?, &p["reply"]) {
                if !run.result().is_null() {
                    runs.remove(id);
                }
                return Err(e);
            }
            let actions = run.take_actions();
            runs.remove_entry(id)
                .map(|(key, run)| (key, run, actions))
                .ok_or("stale_callback")?
        } else {
            let mut host = p["host"].clone();
            // Only the owning process may supply its own platform-precision birth stamp.
            let pid = std::process::id();
            if p["request"]["kind"] == "orchestrate"
                && host["ownerPid"] == pid
                && host["ownerIdentity"].is_null()
            {
                host["ownerIdentity"] = json!(
                    braid_core::process::ProcessIdentity::probe(pid)
                        .map_err(|_| "invalid_owner")?
                        .ok_or("invalid_owner")?
                );
            }
            let mut run = Execution::start(&host, &p["request"])?;
            let actions = run.take_actions();
            let key = required(&actions.first().ok_or("missing_action")?["callId"])?;
            (key.to_owned(), run, actions)
        };
        let out =
            json!({"handle":handle,"actions":actions,"result":run.result(),"trace":run.trace()});
        if run.result().is_null() {
            runs.insert(handle, run);
        }
        Ok(out)
    })
}

type FlowOp = fn(&Value) -> FlowResult<Value>;
const OPS: &[(&str, FlowOp)] = &[
    ("discover", |p| loader(p)?.resolve(required(&p["name"])?)),
    ("list", |p| Ok(json!({"flows":loader(p)?.list()}))),
    ("init_plan", init_plan),
    ("validate_flow", |p| {
        flow::loader::validate(required(&p["kind"])?, required(&p["source"])?, &p["facts"])
    }),
    ("validate_schema", |p| {
        let schema = p.get("schema").ok_or("invalid_schema")?;
        if let Some(raw) = p.get("raw") {
            Ok(json!({"valid":true,"value":flow::schema::parse(required(raw)?,schema)?}))
        } else {
            flow::schema::validate_definition(schema)?;
            Ok(json!({"valid":true}))
        }
    }),
    ("normalize_staged", normalize),
    ("staged_step", |p| {
        definition(p)?.reduce(
            &p["snapshot"],
            &p["obs"],
            &p["options"],
            required(&p["now"])?,
        )
    }),
    ("staged_retry_decision", retry),
    ("checkpoint_read", |p| store(p, &definition(p)?)?.view()),
    ("checkpoint_save", checkpoint_save),
    ("checkpoint_control", control),
    ("approval_evidence", |p| {
        let v = flow::approval::evidence(
            &definition(p)?,
            &p["job"],
            p["jobs"].as_array().ok_or("invalid_jobs")?,
            &p["outputs"],
            &p["live"],
        );
        if v.is_null() {
            Err("not_waiting")
        } else {
            Ok(v)
        }
    }),
    ("status_snapshot", |p| {
        flow::status::snapshot(&definition(p)?, &p["view"])
    }),
    ("trace_snapshot", trace),
    ("functional_step", functional),
    ("orchestrate_spawn", |p| {
        flow::functional::spawn(
            Path::new(required(&p["path"])?),
            &p["host"],
            required(&p["name"])?,
            required(&p["prompt"])?,
        )
    }),
];

fn flow_error(reason: &str) -> CoreError {
    match reason {
        "stale_callback" | "stale_evidence" | "stale_claim" => {
            failure(ErrorCategory::StaleEvidence)
        }
        "flow_not_found" | "unknown_flow" | "not_waiting" => failure(ErrorCategory::NotFound),
        "invalid_owner" | "outside_family" | "inactive_owner" | "closed" => {
            failure(ErrorCategory::Unauthorized)
        }
        "corrupt_state" | "corrupt_spec" => failure(ErrorCategory::CorruptState),
        "state_write" | "spec_write" | "stale_marker" => CoreError {
            category: ErrorCategory::ExecutionFailed,
            effect: EffectState::Unknown,
        },
        "lock_failed" | "state_read" | "read_failed" => failure(ErrorCategory::ExecutionFailed),
        _ => INVALID,
    }
}

#[napi_derive::napi]
pub fn get_flow_handshake_json() -> String {
    json!({"version":CORE_CONTRACT_VERSION,"operations":OPS.iter().map(|(op,_)|op).collect::<Vec<_>>()}).to_string()
}

#[napi_derive::napi]
pub fn invoke_flow_op_json(request_json: String) -> String {
    query_response(parse_request(&request_json, "flow").and_then(|request| {
        let (_, op) = OPS
            .iter()
            .find(|(name, _)| request["operation"] == *name)
            .ok_or(UNAVAILABLE)?;
        op(&request["payload"])
            .map(|value| value.to_string())
            .map_err(flow_error)
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    const SOURCE: &str =
        r#"{"stages":[{"key":"a","tasks":[{"key":"t","target":"codex","prompt":"test"}]}]}"#;

    fn invoke(operation: &str, payload: &Value) -> Value {
        let q = json!({"version":CORE_CONTRACT_VERSION,"kind":"flow","operation":operation,"payload":payload});
        serde_json::from_str(&invoke_flow_op_json(q.to_string())).unwrap()
    }

    #[test]
    fn flow_only_and_order_sensitive() {
        let h: Value = serde_json::from_str(&get_flow_handshake_json()).unwrap();
        assert_eq!(h["version"], CORE_CONTRACT_VERSION);
        assert_eq!(
            invoke("query.status", &json!({}))["error"]["category"],
            "capability_unavailable"
        );
        let normalized = invoke("normalize_staged", &json!({"source":SOURCE}));
        let initial = &normalized["result"]["initial"];
        assert_eq!(initial["definition_hash"], "dbd1f222c6b243aa");
        let reduced = invoke(
            "staged_step",
            &json!({"source":SOURCE,"snapshot":initial,"now":"2026-12-31T00:00:00Z"}),
        );
        assert_eq!(reduced["result"]["toDispatch"][0]["slot"], "a/t");
        assert_eq!(
            invoke(
                "validate_schema",
                &json!({"schema":{"type":"integer"},"raw":"false"})
            )["error"]["category"],
            "invalid_input"
        );
    }

    #[test]
    fn callback_can_continue_once_and_cannot_replay() {
        let start = invoke(
            "functional_step",
            &json!({"host":{"cwd":"."},"request":{"kind":"agent","agent":{"target":"codex","schema":{"type":"integer"}},"prompt":"number"}}),
        );
        assert_eq!(start["ok"], true);
        let handle = &start["result"]["handle"];
        let mut p = json!({"handle":handle,"callId":start["result"]["actions"][0]["callId"],"reply":{"status":"done","jobId":"j","sessionId":"s","text":"bad"}});
        let repair = invoke("functional_step", &p);
        let action = &repair["result"]["actions"][0];
        assert_eq!(action["continuedFrom"], "j");
        p["callId"] = action["callId"].clone();
        p["reply"]["text"] = "7".into();
        assert_eq!(invoke("functional_step", &p)["result"]["result"]["data"], 7);
        assert_eq!(
            invoke("functional_step", &p)["error"]["category"],
            "stale_evidence"
        );
    }

    fn temp(name: &str) -> PathBuf {
        // Cargo only sets CARGO_TARGET_TMPDIR for integration tests, not lib tests.
        let base = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp"));
        fs::create_dir_all(&base).unwrap();
        let dir = base.join(format!("node-flow-{name}-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        fs::create_dir(dir.join("jobs")).unwrap();
        dir
    }

    #[test]
    fn roster_lives_only_for_its_execution_and_cannot_spawn_after_cancel() {
        let dir = temp("roster");
        let pid = std::process::id();
        let mut host = json!({"root":dir,"currentRoot":dir,"cwd":dir,"jobsDir":dir.join("jobs"),"ownerPid":pid,"flowId":"f",
            "flow":{"id":"f","status":"running"},
            "lead":{"id":"l","status":"running","flow_id":"f","flow_stage":"review","flow_role":"lead"}});
        let request = json!({"kind":"orchestrate","stage":"review","prompt":"check","lead":{"target":"codex"},"workers":{"audit":{"target":"agy"}}});
        let start = invoke("functional_step", &json!({"host":host,"request":request}));
        let action = &start["result"]["actions"][0];
        let path = Path::new(action["env"]["BRAID_FLOW_ROSTER"].as_str().unwrap());
        assert!(path.is_file());
        host["ownerIdentity"] = action["flowMeta"]["ownerIdentity"].clone();
        let mut spawn = json!({"path":path,"host":host,"name":"audit","prompt":"test"});
        assert_eq!(
            invoke("orchestrate_spawn", &spawn)["result"]["flowMeta"]["parentJobId"],
            "l"
        );
        spawn["host"]["lead"]["cancel_requested_at"] = "now".into();
        assert_eq!(
            invoke("orchestrate_spawn", &spawn)["error"]["category"],
            "unauthorized"
        );
        let closed = invoke(
            "functional_step",
            &json!({"handle":start["result"]["handle"],"close":"canceled"}),
        );
        assert_eq!(closed["result"]["actions"][0]["kind"], "cancel");
        assert!(!path.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checkpoint_claim_rejects_a_superseded_view() {
        let dir = temp("claim");
        fs::write(
            dir.join("state.json"),
            r#"{"jobs":[{"id":"f","target":"flow","status":"crashed"}]}"#,
        )
        .unwrap();
        let mut p = json!({"dir":dir,"id":"f","source":SOURCE});
        assert_eq!(
            invoke("checkpoint_save", &p)["result"]["workflow"]["execution_seq"],
            1
        );
        p["expected"] = invoke("checkpoint_read", &p)["result"].clone();
        p["action"] = "claim".into();
        assert_eq!(
            invoke("checkpoint_control", &p)["result"]["execution_seq"],
            2
        );
        assert_eq!(
            invoke("checkpoint_control", &p)["error"]["category"],
            "stale_evidence"
        );
        p["expected"] = invoke("checkpoint_read", &p)["result"].clone();
        p["action"] = "cancel".into();
        assert_eq!(
            invoke("checkpoint_control", &p)["result"]["job"]["workflow"]["phase"],
            "canceled"
        );
        p["expected"] = invoke("checkpoint_read", &p)["result"].clone();
        p["action"] = "rerun".into();
        p["stage"] = "a".into();
        assert_eq!(
            invoke("checkpoint_control", &p)["result"]["reset_stages"],
            json!(["a"])
        );
        fs::remove_dir_all(dir).unwrap();
    }
}
