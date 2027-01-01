//! Private, ordered JSONL stream for the local ESM host. Handles and locks belong to
//! this stdin session, not to a global registry or to a caller-supplied process ID.
mod checkpoint;
mod jobs;
mod sdk;
mod staged;
mod worker;
use crate::{Args, CliResult, text};
use braid_core::{
    CORE_CONTRACT_VERSION, CoreError, CoreFailure, EffectState, ErrorCategory,
    flow::{
        self, FlowResult,
        checkpoint::{Control, Store},
        functional::Execution,
        loader::Loader,
        staged::Definition,
    },
    lock,
    process::ProcessIdentity,
    reader::workspace,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    io::{self, BufRead, Read, Write},
    path::{Path, PathBuf},
};

const MAX_INPUT: u64 = 40 * 1024 * 1024;
const MAX_RESULT: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    version: u32,
    kind: String,
    operation: String,
    payload: Value,
}

#[derive(Default)]
struct Session {
    runs: HashMap<String, Execution>,
    locks: HashMap<PathBuf, lock::LockGuard>,
    host: Option<braid_runtime::worker::FlowHost>,
}

fn required(v: &Value) -> FlowResult<&str> {
    v.as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("invalid_input")
}

fn absolute(v: &Value) -> FlowResult<&Path> {
    let path = Path::new(required(v)?);
    path.is_absolute().then_some(path).ok_or("invalid_input")
}

fn flag(v: &Value, key: &str) -> FlowResult<bool> {
    v.get(key)
        .map_or(Ok(false), |f| f.as_bool().ok_or("invalid_input"))
}

fn loader(p: &Value) -> FlowResult<Loader<'_>> {
    Ok(Loader {
        workspace: Path::new(required(&p["root"])?),
        home: Path::new(required(&p["home"])?),
    })
}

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
    let (scope, base) = if flag(p, "global")? {
        ("global", dirs.home.to_owned())
    } else {
        ("workspace", dirs.workspace.join(".braid"))
    };
    let dir = std::path::absolute(base.join("flows").join(name)).map_err(|_| "invalid_input")?;
    Ok(json!({"scope":scope,"dir":dir,"filePath":dir.join("flow.mjs")}))
}

fn definition(p: &Value) -> FlowResult<Definition> {
    // Schema and pool declaration order is significant for checkpoint hashes.
    Definition::parse(required(&p["source"])?)
}

fn store<'a>(p: &'a Value, def: &'a Definition) -> FlowResult<Store<'a>> {
    let mut store = Store::new(absolute(&p["dir"])?, required(&p["id"])?, def)?;
    if let Some(family) = p.get("family") {
        for dir in family.as_array().ok_or("invalid_trajectory")? {
            store.add_worktree(required(dir)?.into())?;
        }
    }
    store.live = p["live"].clone();
    store.exited = p.get("exited").filter(|v| v.is_object()).cloned();
    Ok(store)
}

fn checkpoint_save(p: &Value) -> FlowResult<Value> {
    // A JS mutator already holds state.lock. Never re-enter a Store transaction here.
    if let Some(current) = p.get("current") {
        let next = p["workflow"]["stages"]
            .as_array()
            .ok_or("invalid_checkpoint")?;
        if p["expectedSeq"] != current["execution_seq"].as_u64().unwrap_or(1) {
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
    if p.get("definitionHash")
        .is_some_and(|hash| *hash != def.value()["definitionHash"])
    {
        return Err("staged_flow_conflict");
    }
    store(p, &def)?.init()
}

fn control(p: &Value) -> FlowResult<Value> {
    let action = required(&p["action"])?;
    if action == "claim"
        && let Some(slot) = p.get("slot")
    {
        let w = &p["workflow"];
        let task = &w["tasks"][required(slot)?];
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
        "attach" => return store.attach(expected, pid(&p["pid"])?, &p["identity"]),
        "release" => return store.release(expected),
        _ => return Err("invalid_action"),
    };
    store.control(expected, command)
}

fn pid(v: &Value) -> FlowResult<u32> {
    v.as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .ok_or("invalid_worker")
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

impl Session {
    fn functional(&mut self, p: &Value) -> FlowResult<Value> {
        if let Some(spec) = p.get("spec") {
            return flow::functional::agent(required(spec)?, &p["options"]);
        }
        let (handle, run, actions) = if let Some(handle) = p.get("handle") {
            let id = required(handle)?;
            let run = self.runs.get_mut(id).ok_or("stale_callback")?;
            if let Some(reason) = p.get("close") {
                run.close(required(reason)?);
            } else if let Err(e) = run.complete(required(&p["callId"])?, &p["reply"]) {
                if !run.result().is_null() {
                    self.runs.remove(id);
                }
                return Err(e);
            }
            let actions = run.take_actions();
            let (key, run) = self.runs.remove_entry(id).ok_or("stale_callback")?;
            (key, run, actions)
        } else {
            let mut run = Execution::start(&p["host"], &p["request"])?;
            let actions = run.take_actions();
            let key = required(&actions.first().ok_or("missing_action")?["callId"])?;
            (key.to_owned(), run, actions)
        };
        let out =
            json!({"handle":handle,"actions":actions,"result":run.result(),"trace":run.trace()});
        if run.result().is_null() {
            self.runs.insert(handle, run);
        }
        Ok(out)
    }

    fn flow(&mut self, op: &str, p: &Value) -> FlowResult<Value> {
        match op {
            "discover" => loader(p)?.resolve(required(&p["name"])?),
            "list" => Ok(json!({"flows":loader(p)?.list()})),
            "init_plan" => init_plan(p),
            "validate_flow" => {
                flow::loader::validate(required(&p["kind"])?, required(&p["source"])?, &p["facts"])
            }
            "validate_schema" => {
                let schema = p.get("schema").ok_or("invalid_schema")?;
                if let Some(raw) = p.get("raw") {
                    Ok(json!({"valid":true,"value":flow::schema::parse(required(raw)?,schema)?}))
                } else {
                    flow::schema::validate_definition(schema)?;
                    Ok(json!({"valid":true}))
                }
            }
            "normalize_staged" => {
                let def = definition(p)?;
                let mut out = json!({"value":def.value(),"canonical":def.canonical(),"initial":def.initial()});
                if let Some(from) = p.get("fromStage") {
                    out["affected"] = def.affected(required(from)?)?.into();
                }
                Ok(out)
            }
            "staged_step" => definition(p)?.reduce(
                &p["snapshot"],
                &p["obs"],
                &p["options"],
                required(&p["now"])?,
            ),
            "staged_retry_decision" => {
                let obs = p
                    .get("obs")
                    .filter(|v| v.is_object())
                    .ok_or("invalid_input")?;
                let context = obs["progress"]
                    .get("context_window")
                    .filter(|v| v.is_object())
                    .unwrap_or(&obs["context_window"]);
                Ok(
                    json!({"decision":flow::retry::decide(&p["task"],&p["state"],obs),
                    "signature":flow::retry::signature(obs),"percent":flow::retry::trusted_percent(context)}),
                )
            }
            "checkpoint_read" => store(p, &definition(p)?)?.view(),
            "checkpoint_save" => checkpoint_save(p),
            "checkpoint_control" => control(p),
            "approval_evidence" => {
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
            }
            "status_snapshot" => flow::status::snapshot(&definition(p)?, &p["view"]),
            "trace_snapshot" => trace(p),
            "functional_step" => self.functional(p),
            "orchestrate_spawn" => flow::functional::spawn(
                Path::new(required(&p["path"])?),
                &p["host"],
                required(&p["name"])?,
                required(&p["prompt"])?,
            ),
            "owner_identity" => {
                let identity = ProcessIdentity::probe(pid(&p["pid"])?)
                    .map_err(|_| "invalid_owner")?
                    .ok_or("invalid_owner")?;
                Ok(json!(identity))
            }
            "dispatch_turn" | "spawn_flow_worker" | "handoff_summary" | "recovery_hint" => {
                staged::run(op, p)
            }
            "checkpoint_evidence" | "checkpoint_job_id" => checkpoint::run(op, p),
            "sdk_catalog" | "target_facts" => sdk::run(op, p),
            "turn_context" => {
                let root = absolute(&p["root"])?;
                let mut args = Args::parse(vec!["flow".into()]).map_err(|_| "invalid_input")?;
                args.opts["config"] = p["configPath"].clone();
                let cfg = crate::config(&args, root).map_err(|_| "invalid_input")?;
                let dir = crate::trajectory(root).map_err(|_| "invalid_trajectory")?;
                Ok(json!({"dir":dir,"timeout":cfg.config["timeouts"]["send"]}))
            }
            _ => Err("unavailable"),
        }
    }

    fn state(&mut self, op: &str, p: &Value) -> FlowResult<Value> {
        match op {
            "worker_register" | "worker_finish" | "settle_descendants" | "worker_cancelled" => {
                worker::run(&mut self.host, op, p)
            }
            "family_dirs"
            | "lookup_job"
            | "same_worker"
            | "has_current_result"
            | "await_job"
            | "cancel_tree"
            | "cancel_descendants"
            | "has_running_descendants"
            | "read_job_text"
            | "strip_footer"
            | "redact_text"
            | "progress_snapshot" => jobs::run(op, p),
            "workspace" => {
                let root = workspace::repo_root(absolute(&p["cwd"])?, None)
                    .map_err(|_| "invalid_input")?;
                let dir = workspace::workspace_trajectory_dir(absolute(&p["home"])?, &root)
                    .map_err(|_| "invalid_trajectory")?;
                Ok(json!({"root":root,"dir":dir}))
            }
            "inspect_job" => {
                let job = p
                    .get("job")
                    .filter(|v| v.is_object())
                    .ok_or("invalid_input")?;
                super::lifecycle::inspect(job).map_err(|_| "state_read")
            }
            "lock_acquire" => {
                let path = absolute(&p["path"])?;
                if self.locks.contains_key(path) {
                    return Err("stale_claim");
                }
                match lock::acquire_lock(path, Default::default()) {
                    Ok(guard) => {
                        self.locks.insert(path.to_owned(), guard);
                        Ok(json!({"acquired":true}))
                    }
                    Err(e) if e.kind() == io::ErrorKind::TimedOut => Ok(json!({"timeout":true})),
                    Err(_) => Err("lock_failed"),
                }
            }
            "lock_release" => {
                drop(
                    self.locks
                        .remove(absolute(&p["path"])?)
                        .ok_or("stale_claim")?,
                );
                Ok(json!({}))
            }
            "atomic_write" => {
                let file = absolute(&p["file"])?;
                let data = p["data"].as_str().ok_or("invalid_input")?;
                lock::write_atomic(file, data.as_bytes()).map_err(|_| "state_write")?;
                Ok(json!({}))
            }
            "state_read" => {
                let file = absolute(&p["dir"])?.join("state.json");
                let raw = match fs::read_to_string(file) {
                    Ok(raw) => raw,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {
                        return Ok(json!({"missing":true,"state":{"jobs":[],"sessions":{}}}));
                    }
                    Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                        return Err("corrupt_state");
                    }
                    Err(_) => return Err("state_read"),
                };
                if flag(p, "raw")? {
                    let result = json!({"raw":raw});
                    return Ok(if result.to_string().len() > MAX_RESULT {
                        json!({"oversize":true})
                    } else {
                        result
                    });
                }
                let state: Value = serde_json::from_str(&raw).map_err(|_| "corrupt_state")?;
                if !state.is_object() {
                    return Err("invalid_input");
                }
                Ok(json!({"state":state}))
            }
            "job_patch" => {
                let dir = absolute(&p["dir"])?;
                if !self.locks.contains_key(&lock::state_lock_path(dir)) {
                    return Err("stale_claim");
                }
                let file = dir.join("state.json");
                let raw = required(&p["snapshot"])?;
                let id = required(&p["id"])?;
                let next: Value = serde_json::from_str(raw).map_err(|_| "invalid_input")?;
                let prior: Value =
                    serde_json::from_slice(&fs::read(&file).map_err(|_| "state_read")?)
                        .map_err(|_| "corrupt_state")?;
                for state in [prior, next] {
                    let jobs = state["jobs"].as_array().ok_or("invalid_input")?;
                    if jobs.iter().filter(|j| j["id"] == id).count() != 1 {
                        return Err("stale_claim");
                    }
                }
                lock::write_atomic(&file, raw.as_bytes()).map_err(|_| "state_write")?;
                Ok(json!({}))
            }
            _ => Err("unavailable"),
        }
    }

    fn request(&mut self, line: &[u8]) -> FlowResult<Value> {
        let q: Request = serde_json::from_slice(line).map_err(|_| "invalid_input")?;
        if !q.payload.is_object() || q.operation.trim().is_empty() {
            return Err("invalid_input");
        }
        if q.version != CORE_CONTRACT_VERSION {
            return Err("unavailable");
        }
        match q.kind.as_str() {
            "flow" => self.flow(&q.operation, &q.payload),
            "state" => self.state(&q.operation, &q.payload),
            _ => Err("invalid_input"),
        }
    }
}

fn failure(reason: &str) -> CoreFailure {
    use ErrorCategory::*;
    let mut effect = EffectState::NotApplied;
    let category = match reason {
        "stale_callback" | "stale_evidence" | "stale_claim" => StaleEvidence,
        "flow_not_found" | "unknown_flow" | "not_waiting" => NotFound,
        "invalid_owner" | "outside_family" | "inactive_owner" | "closed" => Unauthorized,
        "corrupt_state" | "corrupt_spec" => CorruptState,
        "state_write" | "spec_write" | "stale_marker" | "oversize" | "dispatch_failed" => {
            effect = EffectState::Unknown;
            ExecutionFailed
        }
        "lock_failed" | "state_read" | "read_failed" => ExecutionFailed,
        "unavailable" => CapabilityUnavailable,
        _ => InvalidInput,
    };
    CoreFailure::new(CoreError { category, effect })
}

pub fn run() -> CliResult {
    let mut session = Session::default();
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut line = Vec::new();
    loop {
        line.clear();
        if input
            .by_ref()
            .take(MAX_INPUT + 1)
            .read_until(b'\n', &mut line)?
            == 0
        {
            break;
        }
        let result = if line.len() as u64 > MAX_INPUT && !line.ends_with(b"\n") {
            input.skip_until(b'\n')?;
            Err("invalid_input")
        } else {
            session.request(&line)
        };
        let response = result.and_then(|value| {
            let json = value.to_string();
            (json.len() <= MAX_RESULT).then_some(json).ok_or("oversize")
        });
        match response {
            Ok(value) => writeln!(
                output,
                r#"{{"version":{CORE_CONTRACT_VERSION},"ok":true,"result":{value},"reasons":[],"evidenceVersion":null}}"#
            )?,
            Err(reason) => writeln!(output, "{}", json!(failure(reason)))?,
        }
        output.flush()?;
    }
    Ok(0)
}
