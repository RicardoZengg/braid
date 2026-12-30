//! Core-only operations. Paths and expected snapshots come from the trusted caller.
use crate::{CoreError, EffectState, ErrorCategory, lock, reader::state::decode_state};
use serde_json::Value;
use std::{io, path::Path};

pub mod claims;
mod digest;
pub mod jobs;
mod order;
pub mod policy_store;
#[expect(
    dead_code,
    reason = "only the shared redactor, not the detection summary, is needed here"
)]
#[allow(
    clippy::duplicate_mod,
    reason = "P4-02 cannot change visibility of observation's private redactor"
)]
#[path = "../observation/redaction.rs"]
mod redaction;
use redaction::redact;

pub type StoreResult<T> = Result<T, CoreError>;
const fn error(category: ErrorCategory) -> CoreError {
    CoreError {
        category,
        effect: EffectState::NotApplied,
    }
}
const INVALID: CoreError = error(ErrorCategory::InvalidInput);
const CORRUPT: CoreError = error(ErrorCategory::CorruptState);
const STALE: CoreError = error(ErrorCategory::StaleEvidence);
const FAILED: CoreError = error(ErrorCategory::ExecutionFailed);
fn io_error(e: io::Error) -> CoreError {
    match e.kind() {
        io::ErrorKind::InvalidData => CORRUPT,
        io::ErrorKind::InvalidInput => INVALID,
        _ => FAILED,
    }
}
fn require(condition: bool, error: CoreError) -> StoreResult<()> {
    condition.then_some(()).ok_or(error)
}
fn text(v: &Value) -> StoreResult<&str> {
    v.as_str().filter(|s| !s.trim().is_empty()).ok_or(INVALID)
}
fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && !matches!(id, "." | "..")
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
fn rows<'a>(object: &'a mut Value, key: &str) -> StoreResult<&'a mut Vec<Value>> {
    require(object.is_object() || object.is_null(), CORRUPT)?;
    if object[key].is_null() {
        object[key] = Value::Array(vec![]);
    }
    object[key].as_array_mut().ok_or(CORRUPT)
}

// A duplicate can return an existing receipt without rewriting even one byte.
enum Change<T> {
    Write(T),
    Keep(T),
}
fn transaction<T>(
    dir: &Path,
    action: impl FnOnce(&mut Value) -> StoreResult<Change<T>>,
) -> StoreResult<T> {
    let mut result = Err(FAILED);
    lock::update_trajectory_state(dir, Default::default(), |state| {
        // Validate on a disposable projection. Never write its defaults back.
        let bytes = serde_json::to_vec(state)?;
        let change = decode_state(&bytes).and_then(|_| action(state));
        let write = matches!(change, Ok(Change::Write(_)));
        result = change.map(|change| match change {
            Change::Write(v) | Change::Keep(v) => v,
        });
        Ok(write.then_some(()))
    })
    .map_err(io_error)?;
    result
}
