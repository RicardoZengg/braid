use super::*;
use braid_core::{lifecycle as life, lock, reader::state, store::jobs, worker::Stop};

// The worker and store share this private core redactor; do not fork its rules in the addon.
#[expect(dead_code, reason = "the worker does not need the detection summary")]
#[path = "../../braid-core/src/observation/redaction.rs"]
mod redaction;

const FAILED: CoreError = failure(ErrorCategory::ExecutionFailed);

fn absolute(value: &Value) -> ReadResult<&Path> {
    let path = Path::new(text(value)?);
    path.is_absolute().then_some(path).ok_or(INVALID)
}

fn strings(value: &Value) -> ReadResult<Vec<&str>> {
    value
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .map(|s| s.as_str().ok_or(INVALID))
        .collect()
}

fn budget_resolve(p: &Value) -> ReadResult<Value> {
    use life::Budget;
    let raw = &p["raw"];
    let default = p["fallback"].as_str().unwrap_or("none");
    let grace = p["graceMs"].as_u64().unwrap_or(life::WAIT_GRACE_MS);
    // Keep validation reasons separate from bridge failures: the CLI owns the public wording.
    let result = match text(&p["kind"])? {
        "duration" => {
            return Ok(
                json!({"ms":life::duration_to_ms(raw),"unlimited":life::is_unlimited_timeout(raw)}),
            );
        }
        "finite" => life::parse_finite_timeout(raw, default, life::MAX_BACKGROUND_MS)
            .map(|value| json!({"value":value})),
        "send_timeout" => {
            life::parse_valid_send_timeout(raw, default).map(|value| json!({"value":value}))
        }
        "stall" => life::parse_optional_stall_timeout(raw).map(|value| json!({"value":value})),
        kind => {
            let duration = match kind {
                "ask" => life::budget(Budget::Ask, raw),
                "flow" => life::budget(Budget::Flow, raw),
                "send" => life::budget(Budget::Send, raw),
                "wait" => life::budget(Budget::Wait, raw),
                "mcp_wait" => life::budget(Budget::McpWait, raw),
                "execution" => life::resolve_send_budget_ms(raw),
                "collection" => life::resolve_wait_budget_ms(raw, grace),
                "wait_override" => life::parse_wait_timeout_override(raw),
                "composite" => p
                    .get("waitOverride")
                    .filter(|v| !v.is_null())
                    .map(life::parse_wait_timeout_override)
                    .transpose()
                    .and_then(|value| life::resolve_composite_wait_budget_ms(raw, value, grace)),
                _ => return Err(INVALID),
            };
            duration.map(|value| json!(value))
        }
    };
    Ok(result.unwrap_or_else(|reason| json!({"error":reason})))
}

fn wait_ids_and_exit(p: &Value) -> ReadResult<Value> {
    let mut out = json!({});
    if let Some(ids) = p.get("ids") {
        out["ids"] = json!(life::unique_wait_ids(&strings(ids)?));
    }
    if let Some(status) = p.get("status") {
        out["exitCode"] = life::job_exit_code(status.as_str().ok_or(INVALID)?).into();
    }
    if let Some(statuses) = p.get("statuses") {
        out["exitCode"] = life::batch_exit_code(strings(statuses)?).into();
    }
    Ok(out)
}

// One filesystem observation per wake. Never sleep on the Node event-loop thread.
fn wait_snapshot(p: &Value, batch: bool) -> ReadResult<Value> {
    let dir = absolute(&p["dir"])?;
    let mut opts = life::WaitOptions::new(life::DurationSpec::Milliseconds { ms: 0 });
    let result = if batch {
        opts.fail_fast = flag(p, "failFast")?;
        opts.stall_ms = p["stallMs"].as_u64();
        life::batch_wait(&[dir], &strings(&p["ids"])?, &opts)?
    } else {
        life::wait_for_job(dir, p["id"].as_str().ok_or(INVALID)?, &opts)?
    };
    Ok(json!({"jobs":result.jobs,"exitCode":result.exit_code,"earlyExit":result.early_exit}))
}

fn cancel_tree(p: &Value) -> ReadResult<Value> {
    let dirs = p["dirs"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .map(absolute)
        .collect::<ReadResult<Vec<_>>>()?;
    let expected = object(&p["expected"])?;
    text(&expected["id"])?;
    // Register under the core's ownership checks. The async host owns the exit barrier.
    let report = life::cancel_job_tree(&dirs, expected, std::time::Duration::ZERO)?;
    Ok(json!({"job":report.job,"requested":report.requested}))
}

fn worker_record_target(p: &Value) -> ReadResult<Value> {
    let expected = object(&p["expected"])?;
    let fields = object(&p["fields"])?;
    let target = jobs::Target {
        pid: fields["target_pid"].as_u64().ok_or(INVALID)?,
        started_at: text(&fields["execution_started_at"])?,
        identity: fields["target_identity"].clone(),
        hard_deadline_at: fields
            .get("hard_deadline_at")
            .unwrap_or(&expected["hard_deadline_at"])
            .as_str(),
        cleanup: fields.get("tree_cleanup").cloned(),
    };
    match jobs::record_target(absolute(&p["dir"])?, expected, &target) {
        Ok(job) => Ok(json!({"accepted":true,"job":job})),
        Err(e) if e.category == ErrorCategory::StaleEvidence => Ok(json!({"accepted":false})),
        Err(e) => Err(e),
    }
}

// Called inside the host's state transaction. The IPC notification is evidence for one
// worker generation only; it never grants ownership of a process by its PID.
fn worker_delivery_recover(p: &Value) -> ReadResult<Value> {
    let expected = object(&p["expected"])?;
    let current = &p["job"];
    if !jobs::same_worker(current, expected) {
        return Ok(json!({"matches":false}));
    }
    let check = object(&p["check"])?;
    if check["state"] != "exited" || check["reason"] != "exit_notification" {
        return Err(INVALID);
    }
    let mut patch = json!({});
    if current["status"] == "running" {
        patch = state::inspect_snapshot(current, expected, check)?;
        let meta = &p["final"];
        if meta["status"] == patch["status"] {
            for key in ["failure_certainty", "warnings", "native", "verification"] {
                if let Some(value) = meta.get(key) {
                    patch[key] = value.clone();
                }
            }
        }
        if patch["finished_at"].is_null() {
            patch["finished_at"] = current
                .get("finished_at")
                .filter(|v| !v.is_null())
                .unwrap_or(&check["checked_at"])
                .clone();
        }
    }
    Ok(json!({"matches":true,"patch":patch}))
}

fn worker_finalize_plan(p: &Value) -> ReadResult<Value> {
    if let Some(message) = p["error"].as_str() {
        return Ok(json!({"error":redaction::redact(message, false)}));
    }
    let mut verification = p["verification"].clone();
    if !verification.is_null() {
        object(&verification)?;
        for key in ["command", "stdout_tail"] {
            if let Some(raw) = verification[key].as_str() {
                verification[key] = redaction::redact(raw, false).into();
            }
        }
    }
    let warnings = flag(p, "warnings")? || (!verification.is_null() && verification["ok"] != true);
    Ok(json!({"status":"done","warnings":warnings,"verification":verification}))
}

fn worker_stream_finalize(p: &Value) -> ReadResult<Value> {
    let stop = match p["reason"].as_str() {
        Some("hard_timeout") => Some(Stop::HardTimeout),
        Some("post_completion_grace") => Some(Stop::PostCompletionGrace),
        Some("canceled") => Some(Stop::Canceled),
        Some("stream_error") => Some(Stop::StreamError),
        None if p["reason"].is_null() => None,
        _ => return Err(INVALID),
    };
    let completed = flag(p, "completed")?;
    let deliver = matches!(stop, Some(Stop::HardTimeout | Stop::PostCompletionGrace))
        && completed
        && flag(p, "hasResponse")?;
    let crash = stop.is_none() && !completed && !flag(p, "cleanExit")?;
    Ok(json!({"deliverAfterStop":deliver,"incompleteCrash":crash}))
}

fn config_load(p: &Value) -> ReadResult<Value> {
    let paths = policy::ConfigPaths {
        home: absolute(&p["home"])?.into(),
        legacy: p.get("legacy").map(absolute).transpose()?.map(Into::into),
        explicit: p.get("explicit").map(absolute).transpose()?.map(Into::into),
    };
    let root = p.get("root").map(absolute).transpose()?;
    let routing = flag(p, "includeRoutingLayers")?;
    let result = match p.get("draft") {
        Some(draft) => policy::load_config_with_draft(
            &paths,
            root,
            routing,
            Some(draft.as_str().ok_or(INVALID)?.as_bytes()),
        ),
        None => policy::load_effective_config(&paths, root, routing),
    }?;
    serde_json::to_value(result).map_err(|_| FAILED)
}

fn probe_cache_write(p: &Value) -> ReadResult<Value> {
    let file = absolute(&p["path"])?;
    let data = text(&p["data"])?;
    // The host owns the cache lock and has merged the most recent probe generation.
    lock::write_atomic(file, data.as_bytes()).map_err(|_| FAILED)?;
    Ok(json!({}))
}

fn win32_process_probe(p: &Value) -> ReadResult<Value> {
    let identity_only = p["identityOnly"].as_bool().unwrap_or(false);
    if let Some(raw_pid) = p.get("pid").filter(|v| !v.is_null()) {
        let pid = raw_pid
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&v| v > 1)
            .ok_or(INVALID)?;
        let born = braid_core::process::windows_process_born(pid).map_err(|e| {
            if e.kind() == std::io::ErrorKind::Unsupported {
                UNAVAILABLE
            } else {
                FAILED
            }
        })?;
        let rows: Vec<Value> = born
            .into_iter()
            .map(|b| json!({"pid": pid, "parent": 0, "group": pid, "born": b}))
            .collect();
        return Ok(json!({"rows": rows}));
    }
    let snapshot = braid_core::process::windows_process_snapshot().map_err(|e| {
        if e.kind() == std::io::ErrorKind::Unsupported {
            UNAVAILABLE
        } else {
            FAILED
        }
    })?;
    let mut rows = Vec::with_capacity(snapshot.len());
    for (pid, parent, born) in snapshot {
        if identity_only {
            if let Some(b) = born {
                rows.push(json!({"pid": pid, "parent": 0, "group": pid, "born": b}));
            }
        } else {
            rows.push(json!({
                "pid": pid,
                "parent": parent,
                "group": pid,
                "born": born.as_deref().unwrap_or("unknown"),
            }));
        }
    }
    Ok(json!({"rows": rows}))
}

#[allow(clippy::type_complexity)]
const RUNTIME_OPS: &[(&str, fn(&Value) -> Result<Value, CoreError>)] = &[
    ("budget_resolve", budget_resolve),
    ("wait_ids_and_exit", wait_ids_and_exit),
    ("wait_job", |p| wait_snapshot(p, false)),
    ("batch_wait", |p| wait_snapshot(p, true)),
    ("cancel_tree", cancel_tree),
    ("worker_record_target", worker_record_target),
    ("worker_delivery_recover", worker_delivery_recover),
    ("worker_finalize_plan", worker_finalize_plan),
    ("worker_stream_finalize", worker_stream_finalize),
    ("config_load", config_load),
    ("probe_cache_write", probe_cache_write),
    ("win32_process_probe", win32_process_probe),
];

#[napi_derive::napi]
pub fn get_runtime_handshake_json() -> String {
    let operations: Vec<_> = RUNTIME_OPS.iter().map(|(op, _)| op).collect();
    json!({"version":CORE_CONTRACT_VERSION,"operations":operations}).to_string()
}

#[napi_derive::napi]
pub fn invoke_runtime_op_json(request_json: String) -> String {
    query_response(parse_request(&request_json, "runtime").and_then(|request| {
        let (_, op) = RUNTIME_OPS
            .iter()
            .find(|(name, _)| request["operation"] == *name)
            .ok_or(UNAVAILABLE)?;
        op(&request["payload"]).map(|value| value.to_string())
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    fn invoke(operation: &str, payload: Value) -> Value {
        let request = json!({"version":CORE_CONTRACT_VERSION,"kind":"runtime","operation":operation,"payload":payload});
        serde_json::from_str(&invoke_runtime_op_json(request.to_string())).unwrap()
    }

    #[test]
    fn runtime_channel_is_scoped_and_writes_exact_cache_bytes() {
        let handshake: Value = serde_json::from_str(&get_runtime_handshake_json()).unwrap();
        assert_eq!(handshake["version"], CORE_CONTRACT_VERSION);
        assert_eq!(
            handshake["operations"].as_array().unwrap().len(),
            RUNTIME_OPS.len()
        );
        let tmp = std::env::var_os("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp"));
        fs::create_dir_all(&tmp).unwrap();
        let file = tmp.join(format!("runtime-cache-{}.json", std::process::id()));
        let data = "{\"targets\":{}}\n";
        assert_eq!(
            invoke("state_read", json!({}))["error"]["category"],
            "capability_unavailable"
        );
        assert_eq!(
            invoke("probe_cache_write", json!({"path":"relative","data":data}))["error"]["category"],
            "invalid_input"
        );
        assert_eq!(
            invoke("probe_cache_write", json!({"path":file,"data":data}))["ok"],
            true
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), data);
        fs::remove_file(file).unwrap();
        #[cfg(windows)]
        {
            let self_pid = std::process::id();
            let one = invoke(
                "win32_process_probe",
                json!({"pid": self_pid, "identityOnly": true}),
            );
            assert_eq!(one["ok"], true);
            let one_rows = one["result"]["rows"].as_array().unwrap();
            assert_eq!(one_rows.len(), 1);
            assert_eq!(one_rows[0]["pid"], self_pid);
            let snap = invoke("win32_process_probe", json!({"identityOnly": false}));
            assert_eq!(snap["ok"], true);
            let snap_rows = snap["result"]["rows"].as_array().unwrap();
            let me = snap_rows.iter().find(|r| r["pid"] == self_pid).unwrap();
            assert_eq!(me["born"], one_rows[0]["born"]);
        }
    }
}
