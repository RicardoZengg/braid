use braid_core::flow::checkpoint::{Control, Store};
use braid_core::flow::functional::Execution;
use braid_core::flow::{self, FlowResult, loader::Loader, staged::Definition};
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

struct Temp(PathBuf);
impl Temp {
    fn new(name: &str) -> Self {
        let base = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = base.join(format!("p601-{name}-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        fs::create_dir(dir.join("jobs")).unwrap();
        fs::write(
            dir.join("state.json"),
            r#"{"jobs":[{"id":"flow-1","target":"flow","status":"crashed"}]}"#,
        )
        .unwrap();
        Self(dir)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

const OLD: &str =
    r#"{"stages":[{"key":"a","tasks":[{"key":"t","target":"codex","prompt":"test"}]}]}"#;

#[test]
fn old_definition_does_not_acquire_retry_defaults() {
    let def = Definition::parse(OLD).unwrap();
    assert_eq!(def.value()["definitionHash"], "dbd1f222c6b243aa");
    assert!(!def.canonical().contains("retry"));
    let mut raw: Value = serde_json::from_str(OLD).unwrap();
    for (rounds, timeout, valid) in [
        (0, "1s", false),
        (1, "none", true),
        (2, "none", false),
        (5, "1m", true),
        (6, "2m", false),
    ] {
        raw["stages"][0]["tasks"][0]["retry"] = json!({"maxRounds":rounds});
        raw["stages"][0]["tasks"][0]["timeout"] = json!(timeout);
        assert_eq!(Definition::parse(&raw.to_string()).is_ok(), valid);
    }
}

#[test]
fn admission_uses_existing_claims_and_ignores_stale_results() {
    let def = Definition::parse(OLD).unwrap();
    let mut wf = def.initial();
    let tick = |w: &Value, obs: Value| {
        def.reduce(w, &obs, &Value::Null, "2026-12-30T00:00:00Z")
            .unwrap()
    };
    assert_eq!(tick(&wf, json!({}))["toDispatch"][0]["slot"], "a/t");
    let t = &mut wf["tasks"]["a/t"];
    t["phase"] = "claimed".into();
    t["job_id"] = "new".into();
    t["execution_seq"] = 2.into();
    for (id, seq, phase) in [
        ("old", 2, "running"),
        ("new", 1, "running"),
        ("new", 2, "done"),
    ] {
        let result = tick(
            &wf,
            json!({"a/t":{"job_id":id,"execution_seq":seq,"status":"done"}}),
        );
        assert_eq!(result["toDispatch"], json!([]));
        assert_eq!(result["next"]["phase"], phase);
    }
}

#[test]
fn only_one_resume_owns_launch_and_rollback() {
    let dir = Temp::new("race");
    let def = Definition::parse(OLD).unwrap();
    let store = Store::new(&dir.0, "flow-1", &def).unwrap();
    store.init().unwrap();
    let snapshot = store.view().unwrap();
    let results = std::thread::scope(|s| {
        let threads: Vec<_> = (0..8)
            .map(|_| s.spawn(|| store.control(&snapshot, Control::Resume(None))))
            .collect();
        threads
            .into_iter()
            .filter_map(|t| t.join().unwrap().ok())
            .collect::<Vec<_>>()
    });
    assert_eq!(results.len(), 1);
    let claim = &results[0];
    assert_eq!(claim["execution_seq"], 2);
    assert!(
        store
            .release(&json!({"claim_token":"other","execution_seq":2}))
            .is_err()
    );
    store.release(claim).unwrap();
    let next = store
        .control(&store.view().unwrap(), Control::Resume(None))
        .unwrap();
    assert_eq!(next["execution_seq"], 3);
    assert!(store.release(claim).is_err());
}

#[test]
fn schema_continuation_is_one_shot_and_cancellation_is_final() {
    let host = json!({"flowId":"flow-1","cwd":".","permissions":"restricted"});
    let q = json!({"kind":"agent","agent":{"target":"codex","schema":{"type":"integer"}},"prompt":"test"});
    for session in [Value::Null, json!("session")] {
        let mut run = Execution::start(&host, &q).unwrap();
        let a = run.take_actions().pop().unwrap();
        let bad = json!({"jobId":"first","status":"done","sessionId":session,"text":"oops"});
        run.complete(a["callId"].as_str().unwrap(), &bad).unwrap();
        if !session.is_null() {
            let a = run.take_actions().pop().unwrap();
            assert_eq!(a["continuedFrom"], "first");
            run.complete(a["callId"].as_str().unwrap(), &bad).unwrap();
        }
        assert_eq!(run.result()["ok"], false);
        assert!(run.take_actions().is_empty());
    }
    let mut run = Execution::start(&host, &q).unwrap();
    let a = run.take_actions().pop().unwrap();
    run.close("timeout");
    assert!(
        run.complete(a["callId"].as_str().unwrap(), &json!({"text":"1"}))
            .is_err()
    );
    assert_eq!(run.result()["error"], "timeout");
}

#[test]
fn discovery_is_local_first_and_validation_does_not_launch_or_write() {
    let dir = Temp::new("lookup");
    let home = dir.0.join("home");
    let loader = Loader {
        workspace: &dir.0,
        home: &home,
    };
    let before = fs::read(dir.0.join("state.json")).unwrap();
    for global in [true, false] {
        loader
            .init(
                "bugfix-tdd",
                "a",
                global,
                false,
                "export const workflow = {};",
            )
            .unwrap();
    }
    assert!(loader.init("pr-review", "../a", false, true, "").is_err());
    assert!(loader.init("pr-review", "a", false, false, "").is_err());
    fs::write(dir.0.join(".braid/flows/a.mjs"), "").unwrap();
    let entries = loader.list();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[1]["shadowed"], true);
    assert_eq!(loader.resolve("a").unwrap()["scope"], "workspace");
    assert_eq!(
        loader.resolve(".braid/flows/a").unwrap()["filePath"],
        entries[0]["path"]
    );
    assert_eq!(
        flow::loader::validate("staged", OLD, &json!({"codex":{"enabled":false}})).unwrap()["ok"],
        false
    );
    assert_eq!(
        flow::loader::validate("functional", "", &Value::Null).unwrap()["ok"],
        true
    );
    assert_eq!(before, fs::read(dir.0.join("state.json")).unwrap());
    assert_eq!(fs::read_dir(dir.0.join("jobs")).unwrap().count(), 0);
}

#[test]
fn retry_stops_at_duplicate_errors_and_ignores_partial_context() {
    let task = json!({"target":"codex","retry":{"maxRounds":3,"handoffContextPercent":80,"handoffTo":"agy"}});
    let mut obs = json!({"status":"error","error":"Timeout 0x123","conversation_id":"s","context_window":{"percent":92}});
    let decide = |obs: &Value, t: &Value| flow::retry::decide(&task, t, obs).unwrap();
    let first = decide(&obs, &Value::Null);
    assert_eq!(first["mode"], "continue");
    obs["context_window"] = json!({"percent":92,"used_tokens":92,"limit_tokens":100});
    assert_eq!(decide(&obs, &Value::Null)["target"], "agy");
    obs["error"] = "timeout 0x456".into();
    assert_eq!(
        decide(&obs, &json!({"attempts":[first["attempt"]]}))["stop_reason"],
        "duplicate_error"
    );
    assert_eq!(
        decide(&obs, &json!({"round":3}))["stop_reason"],
        "max_rounds_reached"
    );
    obs["stuck_notice"] = json!({"summary":"stuck"});
    assert_eq!(decide(&obs, &Value::Null)["stop_reason"], "stuck_detector");
    obs["status"] = "canceled".into();
    assert_eq!(decide(&obs, &Value::Null)["stop_reason"], "canceled");
}

#[test]
fn artifact_requires_exact_base_and_is_read_back() {
    let dir = Temp::new("repair");
    let artifact = std::path::Path::new("item.json");
    fs::write(dir.0.join(artifact), "abc").unwrap();
    let base = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let repair = |p| flow::checkpoint::repair(&dir.0, p, base, &json!({"new":true}));
    assert!(repair(std::path::Path::new("../item.json")).is_err());
    assert_eq!(repair(artifact).unwrap()["reverify"]["value"]["new"], true);
    assert!(repair(artifact).is_err());
}

#[test]
fn schema_rejects_broken_last_tag_and_unknown_keywords() {
    let schema = json!({"type":"object","additionalProperties":false,"required":["tag"],"properties":{"tag":{"pattern":"^[a-z]+[0-9]{2}$"}}});
    assert!(flow::schema::parse("```json\n{\"tag\":\"test12\"}\n```", &schema).is_ok());
    for bad in [
        "{}",
        r#"{"tag":"a2"}"#,
        r#"{"tag":"a12","other":1}"#,
        r#"<braid-json>{"tag":"a12"}</braid-json><braid-json>"#,
    ] {
        assert!(flow::schema::parse(bad, &schema).is_err());
    }
    assert!(flow::schema::validate_definition(&json!({"items":{"unknown":true}})).is_err());
}

fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn functional(q: &Value) -> FlowResult<Value> {
    let mut host = q["host"].clone();
    if q["request"]["kind"] == "orchestrate" {
        let pid = std::process::id();
        host["ownerPid"] = pid.into();
        host["ownerIdentity"] = json!(
            braid_core::process::ProcessIdentity::probe(pid)
                .unwrap()
                .unwrap()
        );
    }
    let mut run = Execution::start(&host, &q["request"])?;
    let mut actions = run.take_actions();
    let mut spawned = vec![];
    for attempt in q["spawns"].as_array().into_iter().flatten() {
        let file = std::path::Path::new(string(&actions[0]["env"]["BRAID_FLOW_ROSTER"]));
        let mut facts = host.clone();
        match string(&attempt["deny"]) {
            "exit" => facts["flow"]["status"] = "done".into(),
            "cancel" => facts["lead"]["cancel_requested_at"] = "now".into(),
            "outside" => facts["currentRoot"] = host["jobsDir"].clone(),
            "identity" => facts["ownerPid"] = 1.into(),
            _ => (),
        }
        if let Ok(a) = flow::functional::spawn(file, &facts, string(&attempt["name"]), "work") {
            spawned.push(a);
        }
    }
    for event in q["events"].as_array().into_iter().flatten() {
        if let Some(reason) = event["close"].as_str() {
            run.close(reason);
        } else {
            let idx = event["index"].as_u64().unwrap_or(0) as usize;
            let id = actions
                .get(idx)
                .and_then(|a| a["callId"].as_str())
                .ok_or("unexpected_action")?;
            run.complete(id, &event["reply"])?;
        }
        actions.extend(run.take_actions());
    }
    Ok(json!({"actions":actions,"result":run.result(),"trace":run.trace(),"spawned":spawned}))
}

// Test-only adapter: the Node oracle passes the original JSON string, not a sorted Value.
fn request(q: &Value) -> FlowResult<Value> {
    let op = string(&q["op"]);
    if op == "functional" {
        return functional(q);
    }
    let def = Definition::parse(string(&q["source"]))?;
    match op {
        "definition" => {
            return Ok(
                json!({"value":def.value(),"canonical":def.canonical(),"initial":def.initial(),"graph":flow::trace::graph(&def,&Value::Null)}),
            );
        }
        "reduce" => {
            return def.reduce(
                &q["snapshot"],
                &q["obs"],
                &q["options"],
                "2026-12-30T00:00:00Z",
            );
        }
        "retry" => {
            return Ok(
                flow::retry::decide(&def.stages()[0]["tasks"][0], &q["task"], &q["obs"])
                    .unwrap_or_default(),
            );
        }
        _ => (),
    }
    let dir = PathBuf::from(string(&q["dir"]));
    let mut store = Store::new(&dir, string(&q["id"]), &def)?;
    store.live = q["live"].clone();
    let expected = &q["expected"];
    match op {
        "init" => store.init(),
        "view" => store.view(),
        "resume" => store.control(expected, Control::Resume(q["stage"].as_str())),
        "rerun" => store.control(expected, Control::Rerun(string(&q["stage"]))),
        "approve" => store.control(expected, Control::Approve(string(&q["stage"]))),
        "cancel" => store.control(expected, Control::Cancel),
        "release" => store.release(expected),
        "attach" => store.attach(expected, q["pid"].as_u64().unwrap() as u32, &q["identity"]),
        "tick" => store.advance(expected, &q["spec"]),
        "registered" => store.registered(expected, &q["action"]),
        "status" => flow::status::snapshot(&def, &store.view()?),
        "graph" => Ok(flow::trace::graph(&def, &store.view()?["job"]["workflow"])),
        _ => Err("unknown_operation"),
    }
}
#[test]
fn parity() {
    let Some(path) = std::env::var_os("BRAID_P601_CASE") else {
        return;
    };
    let path = PathBuf::from(path);
    let q: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let out = match request(&q) {
        Ok(v) => json!({"data":v}),
        Err(e) => json!({"error":e}),
    };
    fs::write(path.with_added_extension("out"), out.to_string()).unwrap();
}
