use super::super::{epoch, flow, iso_time, now_ms, redact, sha256, worktree};
use super::{Scope, context, core_error, host_probes, jobs, paths, policy, text, visible};
use braid_core::{board::index::BoardIndex, dispatch, events, observation};
use braid_runtime::{delivery::callbacks::callback_target_fingerprint, targets};
use serde_json::{Value, json};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

fn ui(config: &Value) -> Value {
    let mut ui = json!({});
    for key in [
        "groupThreads",
        "notifyOnFinish",
        "soundOnFinish",
        "palette",
        "theme",
        "showSecondaryAgents",
    ] {
        ui[key] = config["ui"][key].clone();
    }
    ui
}

fn prefs(config: &Value) -> Value {
    let mut agents = json!({});
    for id in policy::agent_ids() {
        agents[id] = json!(policy::is_agent_enabled(config, id));
    }
    json!({"enabled_agents":agents,"ui":ui(config)})
}

pub(super) fn preferences(root: Option<&Path>) -> Result<Value, String> {
    let cfg = policy::load_effective_config(&paths(), root, false).map_err(core_error)?;
    Ok(prefs(&cfg.config))
}

pub(super) fn read_json(path: &Path) -> Value {
    if !path.is_file() || path.is_symlink() {
        return Value::Null;
    }
    fs::read(path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn notes(dir: &Path) -> Value {
    let mut notes = json!({});
    if let Value::Object(map) = read_json(&dir.join("session-notes.json")) {
        for (key, value) in map {
            let key = key.trim();
            let clean = text(&value)
                .split(|c: char| c.is_control() || c.is_whitespace())
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(80)
                .collect::<String>();
            if !key.is_empty()
                && !key.contains('\0')
                && key.encode_utf16().count() <= 256
                && !clean.is_empty()
            {
                notes[key] = json!(clean.trim());
            }
        }
    }
    notes
}

fn sessions(jobs: &[Value]) -> Value {
    let refs = host_probes::extract_session_refs_from_jobs(jobs);
    let options = host_probes::ResolveSessionsOpts {
        current_host: Some("codex".into()),
        ..Default::default()
    };
    let mut out = json!({});
    for (key, s) in host_probes::resolve_host_sessions(&refs, &options).by_key {
        out[key] = json!({"host":s.host,"title":s.title,"session_id":s.session_id,"source":s.source,"has_title":s.has_title});
    }
    out
}

fn bounded(path: &str, limit: u64, tail: bool) -> Option<String> {
    if path.is_empty() || !Path::new(path).is_file() {
        return None;
    }
    let mut file = fs::File::open(path).ok()?;
    if tail {
        let pos = file.metadata().ok()?.len().saturating_sub(limit);
        file.seek(SeekFrom::Start(pos)).ok()?;
    }
    let mut buf = Vec::new();
    file.take(limit).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn compact(raw: &str) -> String {
    let mut quoted = false;
    let mut escaped = false;
    raw.chars()
        .filter(|&c| {
            if c == '"' && !escaped {
                quoted = !quoted;
            }
            escaped = c == '\\' && !escaped;
            quoted || !c.is_ascii_whitespace()
        })
        .collect()
}

fn wire(raw: &str) -> Value {
    let mut result = json!({"callback_receipts":[]});
    for (key, value) in super::fragments(raw) {
        if key == "callback_receipts" {
            let receipts: Vec<_> = super::fragments(value).map(|(_, v)| compact(v)).collect();
            result[key] = json!(receipts);
        } else if value.starts_with(['[', '{']) && key != "native" {
            result[key] = json!(compact(value));
        }
    }
    result
}

fn row(raw: &str, job: &Value, detail: Option<&Value>) -> Result<Value, String> {
    let inspected = jobs::inspect(job)?;
    let mut item = json!({"job":job,"wire":wire(raw),
        "inspection":{"status":inspected["status"],"worker_check":inspected["worker_check"],
            "reason":inspected["reason"],"finished_at":inspected["finished_at"]}});
    for key in ["spec", "progress"] {
        let path = text(&job[format!("{key}_file")]);
        if !path.is_empty() {
            item[key] = read_json(Path::new(path));
        }
    }
    let result = text(&job["result_file"]);
    if !result.is_empty() {
        let meta = format!("{result}.status.json");
        if Path::new(&meta).try_exists().unwrap_or(true) {
            item["final"] = read_json(Path::new(&meta));
        }
        let limit = if detail.is_some() { 262_145 } else { 4096 };
        if let Some(body) = bounded(result, limit, false) {
            item["result"] = Value::String(body);
        }
    }
    if let Some(id) = job["conversation_id"].as_str().filter(|id| !id.is_empty()) {
        let telemetry = match text(&job["target"]) {
            "codex" => host_probes::read_codex_rollout_telemetry(id, None),
            "agy" => host_probes::read_agy_session_telemetry(id, None),
            _ => None,
        };
        if let Some(telemetry) = telemetry {
            item["native_telemetry"] = telemetry;
        }
    }
    if let Some(d) = detail {
        let events = job["events_file"].as_str();
        item["events_size"] = json!(
            events
                .and_then(|file| fs::metadata(file).ok())
                .map(|meta| meta.len())
        );
        item["timeline"] = json!(events::read_job_event_timeline(
            events,
            None,
            d["since_offset"].as_u64()
        ));
        item["log"] = json!(bounded(text(&job["log_file"]), 4096, true).map(|s| redact(&s)));
    }
    Ok(item)
}

pub(super) fn query(
    scope: &Scope,
    session: Option<&str>,
    detail: Option<&Value>,
) -> Result<Value, String> {
    let root = scope.root.as_deref();
    let workspace = root.unwrap_or(Path::new(""));
    let mut query = json!({"workspace":workspace,"trajectory":scope.id(),"session_id":session,
        "caller_host":"codex","now":iso_time(now_ms() as i64)});
    let items: Vec<_> = scope
        .jobs
        .iter()
        .enumerate()
        .filter(|(_, j)| visible(j, session))
        .collect();
    let config = policy::load_effective_config(&paths(), root, false)
        .map_err(core_error)?
        .config;
    let selected = if let Some(p) = detail {
        let id = text(&p["id"]).trim();
        if id.is_empty() {
            return Ok(
                json!({"ok":false,"workspace":workspace,"job_id":null,"error":"Job ID is required."}),
            );
        }
        let Some(&(index, _)) = items.iter().find(|(_, j)| {
            j["id"] == id
                && (p["executionId"].is_null()
                    || p["executionId"] == ""
                    || dispatch::execution_id(j) == p["executionId"])
        }) else {
            return Ok(json!({"ok":false,"workspace":workspace,"job_id":id,
                "error":format!("No job \"{id}\" recorded in this workspace.")}));
        };
        query["detail"] = json!({"id":id,"trajectory_id":scope.id(),"execution_id":p["executionId"],
            "full":p["full"],"since_offset":p["sinceOffset"],"timeline_only":p["timelineOnly"]});
        Some(index)
    } else {
        query["project"] = context::project(root);
        query["preferences"] = prefs(&config);
        query["session_notes"] = notes(&scope.dir);
        None
    };
    let raw_jobs = super::fragments(&scope.raw)
        .filter(|(k, _)| k == "jobs")
        .map(|(_, v)| v)
        .last()
        .ok_or("corrupt_state")?;
    let raw: Vec<_> = super::fragments(raw_jobs).map(|(_, v)| v).collect();
    let mut entries = Vec::new();
    for (index, job) in items {
        let detail = (Some(index) == selected).then_some(&query["detail"]);
        let mut entry = row(raw.get(index).ok_or("corrupt_state")?, job, detail)?;
        if detail.is_some()
            && query["detail"]["timeline_only"] != true
            && query["detail"]["since_offset"].as_u64().unwrap_or_default() == 0
        {
            enrich(&mut entry, scope, session, &config, &query["now"]);
        }
        entries.push(entry);
    }
    if selected.is_none() {
        let callers: Vec<_> = entries
            .iter()
            .map(|row| {
                let mut caller = json!({});
                for key in [
                    "root_caller",
                    "caller_session_id",
                    "caller_session_title",
                    "caller_host",
                ] {
                    caller[key] = if row["job"][key].is_null() {
                        &row["spec"][key]
                    } else {
                        &row["job"][key]
                    }
                    .clone();
                }
                caller
            })
            .collect();
        query["host_sessions"] = sessions(&callers);
    }
    query["entries"] = Value::Array(entries);
    let mut index = BoardIndex::default();
    let mut response = index
        .query(&query)
        .map_err(|e| text(&json!(e)).to_owned())?
        .clone();
    response["ok"] = json!(true);
    if detail.is_none() && session.is_none() && root.is_some() {
        response["ui"] = preferences(None)?["ui"].take();
    }
    Ok(response)
}

fn enrich(row: &mut Value, scope: &Scope, session: Option<&str>, config: &Value, now: &Value) {
    let job = &row["job"];
    let cwd = Path::new(text(&job["cwd"]));
    let target = text(&job["target"]);
    let (branch, managed) = scope
        .root
        .as_deref()
        .map(worktree::checkout)
        .unwrap_or_default();
    let same_workspace = cwd
        .canonicalize()
        .ok()
        .and_then(|path| super::workspace::repo_root(&path, None).ok())
        .is_some_and(|actual| {
            scope
                .root
                .as_ref()
                .is_some_and(|root| root.canonicalize().is_ok_and(|r| r == actual))
        });
    let callbacks = &config["callbacks"];
    let mut channels = json!({"events":callbacks["events"],"fingerprints":{}});
    for (kind, key) in [("command", "command"), ("webhook", "webhookUrl")] {
        let value = text(&callbacks[key]).trim();
        if !value.is_empty()
            && (kind == "command" || value.starts_with("https://") || value.starts_with("http://"))
        {
            channels["fingerprints"][kind] =
                callback_target_fingerprint(kind, value, callbacks["webhookIdempotent"] == true)
                    .into();
        }
    }
    let mut facts = json!({"observed_at":now,"cwd":scope.root,"worker_check":row["inspection"]["worker_check"],
        "result_exists":row["result"].is_string(),"spec":row["spec"],"config":config,"callbacks":channels,
        "workspace_match":same_workspace,"cwd_available":cwd.is_absolute() && cwd.is_dir(),
        "branch":branch,"worktree_match":managed && job["worktree_branch"] == json!(branch),
        "capabilities":policy::registry()["agents"][target]["capabilities"],
        "binary_available":targets::resolve_target_binary(target).is_some(),
        "log_bytes":fs::metadata(text(&job["log_file"])).ok().map(|m|m.len())});
    if let Some(meta) = row.get("final") {
        facts["final"] = meta.clone();
    }
    if target == "flow" {
        let jobs: Vec<_> = scope
            .jobs
            .iter()
            .filter(|j| visible(j, session) && j["flow_id"] == job["id"])
            .cloned()
            .collect();
        let evidence = flow::approval_evidence(job, &scope.dir.join("jobs"), &jobs);
        if !evidence.is_null() {
            facts["approvals"] = evidence["approvals"].clone();
            facts["approval_revision"] =
                sha256(evidence["approvals"].to_string().as_bytes())[..16].into();
            row["workflow_approval_evidence"] = evidence;
        }
        row["flow_trace"] = trace(scope, &row["job"]);
    }
    row["recovery"] = observation::recovery_evidence(&row["job"], &facts);
    row["diagnostics"] = observation::diagnostic_packet(&row["job"], &facts);
}

fn trace(scope: &Scope, job: &Value) -> Value {
    let data = read_json(
        &scope
            .dir
            .join("jobs")
            .join(format!("{}.trace.json", text(&job["id"]))),
    );
    let Some(steps) = data["steps"].as_array().filter(|a| !a.is_empty()) else {
        return Value::Null;
    };
    let origin = epoch(&data["startedAt"])
        .or_else(|| epoch(&job["started_at"]))
        .unwrap_or_default();
    let end = epoch(&data["finishedAt"])
        .or_else(|| epoch(&job["finished_at"]))
        .unwrap_or(origin);
    let mut total = (end - origin).max(1);
    let mut out = Vec::new();
    for s in steps.iter().take(60) {
        let start = epoch(&s["startedAt"]).unwrap_or(origin);
        let end = epoch(&s["finishedAt"]).unwrap_or(start);
        let offset = if origin > 0 {
            (start - origin).max(0)
        } else {
            0
        };
        let duration = s["durationMs"].as_i64().unwrap_or(end - start).max(0);
        total = total.max(end - origin).max(offset.saturating_add(duration));
        out.push(json!({"stage":s["stage"].as_str().or_else(|| s["kind"].as_str()).unwrap_or("step"),
            "role":s["role"],"target":s["target"],"model":s["model"],"status":s["status"].as_str().unwrap_or("done"),
            "job_id":s["jobId"],"offset_ms":offset,"duration_ms":duration}));
    }
    json!({"flow_name":data["flowName"].as_str().or_else(|| job["model"].as_str()).unwrap_or("flow"),"total_ms":total,"steps":out})
}
