//! Synchronous, side-effect-free host bridge. Dispatch planning stays in `braid-core`.

mod actions;
mod admin;
mod dispatch_ops;
mod flow_ops;
mod runtime_ops;
mod state_ops;

use braid_core::{
    CORE_CONTRACT_VERSION, CoreError, EffectState, ErrorCategory, Handshake,
    board::{delivery, index::BoardIndex, usage},
    core_failure_json,
    events::{read_job_event_timeline, read_job_event_timeline_delta},
    observation,
    reader::{ReadResult, policy, workspace::Workspace},
    validate_byte_offset, validate_timestamp,
};
use serde_json::{Value, json};
use std::{borrow::Cow, path::Path};

const TIMELINE_OP: &str = "readJobEventTimeline";
const INVALID: CoreError = failure(ErrorCategory::InvalidInput);
const UNAVAILABLE: CoreError = failure(ErrorCategory::CapabilityUnavailable);

const fn failure(category: ErrorCategory) -> CoreError {
    CoreError {
        category,
        effect: EffectState::NotApplied,
    }
}

fn text(value: &Value) -> ReadResult<&str> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or(INVALID)
}

fn object(value: &Value) -> ReadResult<&Value> {
    value.is_object().then_some(value).ok_or(INVALID)
}

fn flag(p: &Value, key: &str) -> ReadResult<bool> {
    p.get(key).map_or(Ok(false), |v| v.as_bool().ok_or(INVALID))
}

fn workspace(p: &Value) -> ReadResult<Workspace> {
    Workspace::open(
        Path::new(text(&p["home"])?),
        Path::new(text(&p["root"])?),
        None,
    )
}

fn check_job(job: &Value) -> ReadResult<()> {
    text(&job["id"])?;
    text(&job["target"])?;
    match job["status"].as_str() {
        Some("queued" | "running" | "done" | "error" | "crashed" | "canceled" | "attention") => {
            Ok(())
        }
        _ => Err(INVALID),
    }
}

// A trusted fixed snapshot and a live workspace lookup are mutually exclusive.
fn job(p: &Value) -> ReadResult<Cow<'_, Value>> {
    if let Some(job) = p.get("job") {
        if ["home", "root", "id", "trajectory"]
            .iter()
            .any(|k| p.get(k).is_some())
        {
            return Err(INVALID);
        }
        check_job(job)?;
        return Ok(Cow::Borrowed(job));
    }
    let id = p.get("id").map(text).transpose()?;
    let ws = workspace(p)?;
    let found = match p.get("trajectory") {
        Some(dir) => ws.lookup_pinned(Path::new(text(dir)?), id.ok_or(INVALID)?)?,
        None => ws.lookup_job(id)?,
    };
    Ok(Cow::Owned(found.job))
}

fn board(p: &Value, detail: bool) -> ReadResult<Value> {
    if detail != p.get("detail").is_some() {
        return Err(INVALID);
    }
    // ETag projection assumes non-empty trajectory keys and structured worker evidence.
    for row in p["entries"].as_array().ok_or(INVALID)? {
        if !row["trajectory"].is_null() {
            text(&row["trajectory"])?;
        }
        for worker in [
            &row["job"]["worker_check"],
            &row["inspection"]["worker_check"],
        ] {
            if !worker.is_null() {
                object(worker)?;
            }
        }
    }
    if detail {
        object(&p["detail"])?;
        if let Some(offset) = p["detail"].get("since_offset") {
            validate_byte_offset(i128::from(offset.as_u64().ok_or(INVALID)?))?;
        }
    }
    BoardIndex::default().query(p).cloned().map_err(failure)
}

fn effective_config(p: &Value) -> ReadResult<Value> {
    let paths = policy::ConfigPaths {
        home: text(&p["home"])?.into(),
        legacy: p.get("legacy").map(text).transpose()?.map(Into::into),
        explicit: p.get("explicit").map(text).transpose()?.map(Into::into),
    };
    let root = Path::new(text(&p["root"])?);
    let config =
        policy::load_effective_config(&paths, Some(root), flag(p, "includeRoutingLayers")?)?;
    serde_json::to_value(config).map_err(|_| failure(ErrorCategory::ExecutionFailed))
}

// Advertise the dispatch table itself, never the full contract or the wire probe.
type Query = fn(&Value) -> ReadResult<Value>;
const QUERIES: &[(&str, Query)] = &[
    ("query.status", |p| {
        Ok(observation::job_status(
            job(p)?.as_ref(),
            &p["facts"],
            flag(p, "compact")?,
        ))
    }),
    ("query.observe", |p| {
        Ok(observation::observe(job(p)?.as_ref(), object(&p["facts"])?))
    }),
    ("query.result", |p| {
        let facts = object(&p["facts"])?;
        let view = observation::job_status(job(p)?.as_ref(), facts, false);
        Ok(json!({"result_available": observation::has_current_result(&view, facts)}))
    }),
    ("query.board", |p| board(p, false)),
    ("query.detail", |p| board(p, true)),
    ("query.context", |p| {
        let window = observation::context_window(
            text(&p["target"])?,
            p["model"].as_str().ok_or(INVALID)?,
            &p["usage"],
            &p["officialContext"],
        );
        Ok(json!({"context_window":window}))
    }),
    ("query.trajectories", |p| {
        Ok(json!({"trajectories": workspace(p)?.resolve_family_trajectories()?}))
    }),
    ("query.diff", |p| {
        check_job(&p["row"]["job"])?;
        let mode = text(&p["mode"])?;
        if !matches!(mode, "workspace" | "branch" | "turn") {
            return Err(INVALID);
        }
        Ok(delivery::diff(&p["row"], object(&p["facts"])?, mode))
    }),
    ("query.export", |p| {
        let rows = p["entries"].as_array().ok_or(INVALID)?;
        for row in rows {
            check_job(&row["job"])?;
        }
        let result = delivery::export_evidence(rows, text(&p["id"])?, flag(p, "thread")?);
        if result["ok"] == false {
            return Err(failure(ErrorCategory::NotFound));
        }
        Ok(result)
    }),
    ("query.handoff", |p| {
        check_job(&p["row"]["job"])?;
        let limit = p
            .get("limit")
            .map_or(Ok(0), |v| v.as_u64().ok_or(INVALID))?;
        Ok(delivery::handoff(
            &p["row"],
            usize::try_from(limit).map_err(|_| INVALID)?,
        ))
    }),
    ("query.usage", |p| {
        let jobs = p["jobs"].as_array().ok_or(INVALID)?;
        for job in jobs {
            text(&job["id"])?;
        }
        let all = flag(p, "all")?;
        let workspace = p.get("workspace").map(text).transpose()?;
        if !all && workspace.is_none() {
            return Err(INVALID);
        }
        let days = p
            .get("days")
            .map(|v| v.as_f64().filter(|n| *n >= 0.).ok_or(INVALID))
            .transpose()?;
        Ok(usage::ledger(jobs, workspace, all, days, text(&p["now"])?))
    }),
    ("policy.effective", effective_config),
    ("policy.models", |p| {
        let now = validate_timestamp(i128::from(p["now"].as_u64().ok_or(INVALID)?))?;
        Ok(policy::discover_models(
            text(&p["target"])?,
            object(&p["facts"])?,
            &p["cache"],
            now,
        ))
    }),
    ("policy.route", |p| {
        Ok(observation::evaluate_route(
            object(&p["request"])?,
            object(&p["facts"])?,
        ))
    }),
    ("workspace.preflight", |p| {
        text(&p["name"])?;
        Ok(usage::preflight(p))
    }),
    ("recovery.preview", |p| {
        Ok(observation::recovery_evidence(
            job(p)?.as_ref(),
            object(&p["facts"])?,
        ))
    }),
    ("admin.diagnose", |p| {
        for job in p["jobs"].as_array().ok_or(INVALID)? {
            object(job)?;
        }
        Ok(usage::doctor(p))
    }),
];

/// Return the active backend handshake as the exact JSON wire object.
#[napi_derive::napi]
pub fn get_handshake_json() -> String {
    let handshake = Handshake {
        version: CORE_CONTRACT_VERSION,
        operations: std::iter::once(TIMELINE_OP)
            .chain(QUERIES.iter().map(|(name, _)| *name))
            .map(str::to_owned)
            .collect(),
    };
    serde_json::to_string(&handshake).expect("handshake is always serializable")
}

/// Return whether a peer speaks the exact frozen contract version.
#[napi_derive::napi]
pub fn is_compatible_version(version: f64) -> bool {
    version == f64::from(CORE_CONTRACT_VERSION)
}

/// Synchronous queries over host-scoped paths or trusted replay facts only.
#[napi_derive::napi]
pub fn invoke_readonly_query_json(request_json: String) -> String {
    let result = parse_request(&request_json, "query").and_then(|request| {
        let op = &request["operation"];
        let payload = &request["payload"];
        if op == TIMELINE_OP {
            return timeline_result(payload);
        }
        let (_, query) = QUERIES
            .iter()
            .find(|(name, _)| op == *name)
            .ok_or(UNAVAILABLE)?;
        if let Some(facts) = payload.get("facts") {
            object(facts)?;
        }
        query(payload).map(|value| value.to_string())
    });
    query_response(result)
}

fn query_response(result: ReadResult<String>) -> String {
    match result {
        Ok(result_json) => format!(
            r#"{{"version":{CORE_CONTRACT_VERSION},"ok":true,"result":{result_json},"reasons":[],"evidenceVersion":null}}"#
        ),
        Err(error) => core_failure_json(error).expect("core errors are always serializable"),
    }
}

/// Execute the frozen v1 `readJobEventTimeline` read-only query in `braid-core`.
#[napi_derive::napi]
pub fn read_job_event_timeline_json(request_json: String) -> String {
    query_response(parse_request(&request_json, "query").and_then(|request| {
        if request["operation"] != TIMELINE_OP {
            return Err(UNAVAILABLE);
        }
        timeline_result(&request["payload"])
    }))
}

/// Fast delta wire path for cached full-timeline reads (`byteOffset == 0`).
#[napi_derive::napi]
pub fn read_job_event_timeline_delta_json(
    events_file: String,
    max_items: u32,
    known_version: f64,
) -> String {
    if events_file.trim().is_empty()
        || max_items == 0
        || !known_version.is_finite()
        || known_version < 0.0
        || known_version.fract() != 0.0
    {
        return core_failure_json(CoreError {
            category: ErrorCategory::InvalidInput,
            effect: EffectState::NotApplied,
        })
        .expect("core errors are always serializable");
    }
    let known = known_version as u64;
    let delta = read_job_event_timeline_delta(Some(&events_file), Some(max_items as usize), known);
    match delta.to_json() {
        Ok(delta_json) => {
            format!(r#"{{"version":{CORE_CONTRACT_VERSION},"ok":true,"delta":{delta_json}}}"#)
        }
        Err(_) => core_failure_json(CoreError {
            category: ErrorCategory::ExecutionFailed,
            effect: EffectState::NotApplied,
        })
        .expect("core errors are always serializable"),
    }
}

/// Exercise wire conversion only. This is not an advertised business operation.
#[napi_derive::napi]
pub fn echo_query_probe_json(request_json: String) -> String {
    match probe_offset(&request_json) {
        Ok(offset) => json!({
            "version": CORE_CONTRACT_VERSION,
            "ok": true,
            "result": { "byteOffset": offset },
            "reasons": [],
            "evidenceVersion": null,
        })
        .to_string(),
        Err(error) => core_failure_json(error).expect("core errors are always serializable"),
    }
}

fn parse_request(input: &str, kind: &str) -> ReadResult<Value> {
    let request: Value = serde_json::from_str(input).map_err(|_| INVALID)?;
    text(&request["operation"])?;
    object(&request["payload"])?;
    if request.as_object().ok_or(INVALID)?.len() != 4
        || request.get("version").is_none()
        || request["kind"] != kind
    {
        return Err(INVALID);
    }
    if request["version"] != CORE_CONTRACT_VERSION {
        return Err(UNAVAILABLE);
    }
    Ok(request)
}

fn timeline_result(p: &Value) -> ReadResult<String> {
    let payload = p.as_object().ok_or(INVALID)?;
    if payload.len() != 3 {
        return Err(INVALID);
    }
    let events_file = text(&p["eventsFile"])?;
    let max_items_u64 = p["maxItems"].as_u64().filter(|&v| v >= 1).ok_or(INVALID)?;
    let max_items = usize::try_from(max_items_u64).map_err(|_| INVALID)?;
    let raw_offset = p["byteOffset"].as_u64().ok_or(INVALID)?;
    let byte_offset = validate_byte_offset(i128::from(raw_offset))?;
    read_job_event_timeline(Some(events_file), Some(max_items), Some(byte_offset))
        .to_json()
        .map_err(|_| failure(ErrorCategory::ExecutionFailed))
}

fn probe_offset(input: &str) -> ReadResult<u64> {
    let request = parse_request(input, "query")?;
    if request["operation"] != "echoQueryProbe" {
        return Err(UNAVAILABLE);
    }
    let payload = request["payload"].as_object().ok_or(INVALID)?;
    if payload.len() != 1 {
        return Err(INVALID);
    }
    let offset = request["payload"]["byteOffset"].as_u64().ok_or(INVALID)?;
    validate_byte_offset(i128::from(offset))
}
