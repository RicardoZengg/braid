//! Thin N-API binding; business logic stays in `braid-core`.

use braid_core::{
    CORE_CONTRACT_VERSION, CoreError, EffectState, ErrorCategory, Handshake, core_failure_json,
    events::{read_job_event_timeline, read_job_event_timeline_delta},
    validate_byte_offset,
};
use serde_json::{Value, json};

const TIMELINE_OP: &str = "readJobEventTimeline";

/// Return the active backend handshake as the exact JSON wire object.
#[napi_derive::napi]
pub fn get_handshake_json() -> String {
    let handshake = Handshake {
        version: CORE_CONTRACT_VERSION,
        operations: vec![TIMELINE_OP.to_owned()],
    };
    serde_json::to_string(&handshake).expect("handshake is always serializable")
}

/// Return whether a peer speaks the exact frozen contract version.
#[napi_derive::napi]
pub fn is_compatible_version(version: f64) -> bool {
    version == f64::from(CORE_CONTRACT_VERSION)
}

/// Execute the frozen v1 `readJobEventTimeline` read-only query in `braid-core`.
#[napi_derive::napi]
pub fn read_job_event_timeline_json(request_json: String) -> String {
    match parse_timeline_request(&request_json) {
        Ok((events_file, max_items, byte_offset)) => {
            let output =
                read_job_event_timeline(Some(&events_file), Some(max_items), Some(byte_offset));
            match output.to_json() {
                Ok(result_json) => format!(
                    r#"{{"version":{CORE_CONTRACT_VERSION},"ok":true,"result":{result_json},"reasons":[],"evidenceVersion":null}}"#
                ),
                Err(_) => core_failure_json(CoreError {
                    category: ErrorCategory::ExecutionFailed,
                    effect: EffectState::NotApplied,
                })
                .expect("core errors are always serializable"),
            }
        }
        Err(error) => core_failure_json(error).expect("core errors are always serializable"),
    }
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

fn parse_timeline_request(text: &str) -> Result<(String, usize, u64), CoreError> {
    let invalid = CoreError {
        category: ErrorCategory::InvalidInput,
        effect: EffectState::NotApplied,
    };
    let request: Value = serde_json::from_str(text).map_err(|_| invalid)?;
    let operation = request["operation"].as_str().ok_or(invalid)?;
    let payload = request["payload"].as_object().ok_or(invalid)?;
    if request.as_object().ok_or(invalid)?.len() != 4
        || request.get("version").is_none()
        || request["kind"] != "query"
        || operation.trim().is_empty()
    {
        return Err(invalid);
    }
    if request["version"] != CORE_CONTRACT_VERSION || operation != TIMELINE_OP {
        return Err(CoreError {
            category: ErrorCategory::CapabilityUnavailable,
            effect: EffectState::NotApplied,
        });
    }
    if payload.len() != 3 {
        return Err(invalid);
    }
    let events_file = payload
        .get("eventsFile")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(invalid)?
        .to_owned();
    let max_items_u64 = payload
        .get("maxItems")
        .and_then(Value::as_u64)
        .filter(|&v| v >= 1)
        .ok_or(invalid)?;
    let max_items = usize::try_from(max_items_u64).map_err(|_| invalid)?;
    let raw_offset = payload
        .get("byteOffset")
        .and_then(Value::as_u64)
        .ok_or(invalid)?;
    let byte_offset = validate_byte_offset(i128::from(raw_offset))?;
    Ok((events_file, max_items, byte_offset))
}

fn probe_offset(text: &str) -> Result<u64, CoreError> {
    let invalid = CoreError {
        category: ErrorCategory::InvalidInput,
        effect: EffectState::NotApplied,
    };
    let request: Value = serde_json::from_str(text).map_err(|_| invalid)?;
    let operation = request["operation"].as_str().ok_or(invalid)?;
    let payload = request["payload"].as_object().ok_or(invalid)?;
    if request.as_object().ok_or(invalid)?.len() != 4
        || request.get("version").is_none()
        || request["kind"] != "query"
        || operation.trim().is_empty()
    {
        return Err(invalid);
    }
    if request["version"] != CORE_CONTRACT_VERSION || operation != "echoQueryProbe" {
        return Err(CoreError {
            category: ErrorCategory::CapabilityUnavailable,
            effect: EffectState::NotApplied,
        });
    }
    if payload.len() != 1 {
        return Err(invalid);
    }
    let offset = payload
        .get("byteOffset")
        .and_then(Value::as_u64)
        .ok_or(invalid)?;
    validate_byte_offset(i128::from(offset))
}
