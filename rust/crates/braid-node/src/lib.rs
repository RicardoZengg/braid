//! Thin N-API binding; business logic stays in `braid-core`.

use braid_core::{
    CORE_CONTRACT_VERSION, CoreError, EffectState, ErrorCategory, Handshake, core_failure_json,
    validate_byte_offset,
};
use serde_json::{Value, json};

/// Return the P2-01 handshake as the exact JSON wire object.
#[napi_derive::napi]
pub fn get_handshake_json() -> String {
    serde_json::to_string(&Handshake::new()).expect("handshake is always serializable")
}

/// Return whether a peer speaks the exact frozen contract version.
#[napi_derive::napi]
pub fn is_compatible_version(version: f64) -> bool {
    version == f64::from(CORE_CONTRACT_VERSION)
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
