use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, ChildStdout, Command, Stdio},
};

struct Bridge(Child, BufReader<ChildStdout>);

impl Bridge {
    fn open() -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_braid"))
            .arg("_bridge")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let reader = BufReader::new(child.stdout.take().unwrap());
        Self(child, reader)
    }

    fn send(&mut self, line: &str) -> Value {
        writeln!(self.0.stdin.as_mut().unwrap(), "{line}").unwrap();
        let mut response = String::new();
        self.1.read_line(&mut response).unwrap();
        let v: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(v["version"], 1);
        v
    }

    fn request(&mut self, kind: &str, op: &str, payload: Value) -> Value {
        self.send(&json!({"version":1,"kind":kind,"operation":op,"payload":payload}).to_string())
    }

    fn flow(&mut self, op: &str, p: Value) -> Value {
        self.request("flow", op, p)
    }
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.0.stdin.take();
        assert!(self.0.wait().unwrap().success());
    }
}

#[test]
fn rejects_bad_frames_without_losing_the_stream() {
    let mut b = Bridge::open();
    let invalid = json!({"category":"invalid_input","effect":"not_applied"});
    assert_eq!(b.send("not json")["error"], invalid);
    assert_eq!(b.flow("list", json!([]))["error"], invalid);
    assert_eq!(
        b.flow(
            "init_plan",
            json!({"root":".","home":".","name":"","template":"pr-review"})
        )["error"],
        invalid
    );
    assert_eq!(
        b.flow("state_read", json!({}))["error"]["category"],
        "capability_unavailable"
    );
    assert_eq!(
        b.send(r#"{"version":9,"kind":"flow","operation":"list","payload":{}}"#)["error"]["category"],
        "capability_unavailable"
    );
    let v = b.flow(
        "validate_schema",
        json!({"schema":{"type":"integer"},"raw":"7"}),
    );
    assert_eq!(v["result"]["value"], 7);
    assert_eq!(v["reasons"], json!([]));
}

#[test]
fn callbacks_are_session_scoped_and_single_use() {
    let mut b = Bridge::open();
    let start = b.flow("functional_step", json!({"host":{"cwd":"."},"request":{"kind":"agent","agent":{"target":"codex","schema":{"type":"integer"}},"prompt":"一\n二"}}));
    let action = &start["result"]["actions"][0];
    assert!(action["prompt"].as_str().unwrap().contains("一\n二"));
    let mut reply = json!({"handle":start["result"]["handle"],"callId":action["callId"],"reply":{"status":"done","jobId":"j","sessionId":"s","text":"bad"}});
    assert_eq!(
        Bridge::open().flow("functional_step", reply.clone())["error"]["category"],
        "stale_evidence"
    );
    let repair = b.flow("functional_step", reply.clone());
    assert_eq!(repair["result"]["actions"][0]["continuedFrom"], "j");
    reply["callId"] = repair["result"]["actions"][0]["callId"].clone();
    reply["reply"]["text"] = "7".into();
    assert_eq!(
        b.flow("functional_step", reply.clone())["result"]["result"]["data"],
        7
    );
    assert_eq!(
        b.flow("functional_step", reply)["error"]["category"],
        "stale_evidence"
    );
}

#[test]
fn checkpoint_and_state_are_guarded_by_generation_and_lock() {
    let mut b = Bridge::open();
    let dir =
        Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("bridge-state-{}", std::process::id()));
    fs::create_dir_all(dir.join("jobs")).unwrap();
    let raw = r#"{"jobs":[{"id":"f","target":"flow","status":"crashed"}]}"#;
    fs::write(dir.join("state.json"), raw).unwrap();
    let lock = json!({"path":braid_core::lock::state_lock_path(&dir)});
    let patch = json!({"dir":dir,"snapshot":raw,"id":"f"});
    assert_eq!(
        b.request("state", "job_patch", patch.clone())["error"]["category"],
        "stale_evidence"
    );
    assert_eq!(
        b.request("state", "lock_acquire", lock.clone())["result"]["acquired"],
        true
    );
    assert_eq!(b.request("state", "job_patch", patch)["ok"], true);
    assert_eq!(b.request("state", "lock_release", lock)["ok"], true);
    let source =
        r#"{"stages":[{"key":"a","tasks":[{"key":"t","target":"codex","prompt":"test"}]}]}"#;
    let mut p = json!({"dir":dir,"source":source,"id":"f"});
    let saved = b.flow("checkpoint_save", p.clone());
    let w = &saved["result"]["workflow"];
    assert_eq!(w["definition_hash"], "dbd1f222c6b243aa");
    let step = b.flow(
        "staged_step",
        json!({"source":source,"snapshot":w,"now":"2026-12-31T00:00:00Z"}),
    );
    assert_eq!(step["result"]["toDispatch"][0]["slot"], "a/t");
    p["expected"] = b.flow("checkpoint_read", p.clone())["result"].clone();
    p["action"] = "claim".into();
    assert_eq!(
        b.flow("checkpoint_control", p.clone())["result"]["execution_seq"],
        2
    );
    assert_eq!(
        b.flow("checkpoint_control", p)["error"]["category"],
        "stale_evidence"
    );
    fs::remove_dir_all(dir).unwrap();
}

#[test]
fn roster_checks_ownership_and_is_removed_on_eof() {
    let mut b = Bridge::open();
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("bridge-roster-{}", std::process::id()));
    fs::create_dir_all(dir.join("jobs")).unwrap();
    let pid = std::process::id();
    let owner = b.flow("owner_identity", json!({"pid":pid}));
    let mut host = json!({"root":dir,"currentRoot":dir,"cwd":dir,"jobsDir":dir.join("jobs"),"ownerPid":pid,"ownerIdentity":owner["result"],"flowId":"f", "flow":{"id":"f","status":"running"},"lead":{"id":"l","status":"running","flow_id":"f","flow_stage":"review","flow_role":"lead"}});
    let request = json!({"kind":"orchestrate","stage":"review","prompt":"check","lead":{"target":"codex"},"workers":{"audit":{"target":"agy"}}});
    let start = b.flow("functional_step", json!({"host":host,"request":request}));
    let path = Path::new(
        start["result"]["actions"][0]["env"]["BRAID_FLOW_ROSTER"]
            .as_str()
            .unwrap(),
    );
    assert!(path.is_file());
    let spawn = |host: &Value| json!({"path":path,"host":host,"name":"audit","prompt":"test"});
    assert_eq!(
        b.flow("orchestrate_spawn", spawn(&host))["result"]["flowMeta"]["parentJobId"],
        "l"
    );
    host["lead"]["cancel_requested_at"] = "now".into();
    assert_eq!(
        b.flow("orchestrate_spawn", spawn(&host))["error"]["category"],
        "unauthorized"
    );
    drop(b);
    assert!(!path.exists());
    fs::remove_dir_all(dir).unwrap();
}
