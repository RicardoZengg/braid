//! Detached `_worker`, `_flow_worker`, and foreground `ask` execution entrypoints.

use braid_core::CORE_CONTRACT_VERSION;
use std::fmt;

/// Exit outcome returned by runtime CLI entrypoints.
#[derive(Debug)]
pub struct RuntimeError {
    pub exit_code: i32,
    pub message: String,
}

impl RuntimeError {
    #[must_use]
    pub fn new(exit_code: i32, message: impl Into<String>) -> Self {
        Self {
            exit_code,
            message: message.into(),
        }
    }
}

impl fmt::Display for RuntimeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for RuntimeError {}

/// Return the core contract version linked into `braid-runtime`.
#[must_use]
pub const fn core_contract_version() -> u32 {
    CORE_CONTRACT_VERSION
}

/// Execute a detached job worker (`braid _worker <job-id>`).
pub fn cmd_worker(_job_id: &str) -> Result<i32, RuntimeError> {
    Err(RuntimeError::new(
        3,
        "braid _worker is not yet implemented in this skeleton",
    ))
}

/// Execute a detached flow worker (`braid _flow_worker <flow-id>`).
pub fn cmd_flow_worker(_flow_id: &str) -> Result<i32, RuntimeError> {
    Err(RuntimeError::new(
        3,
        "braid _flow_worker is not yet implemented in this skeleton",
    ))
}

/// Execute a foreground read-only ask (`braid ask ...`).
pub fn cmd_ask(_args: &[String]) -> Result<i32, RuntimeError> {
    Err(RuntimeError::new(
        3,
        "braid ask is not yet implemented in this skeleton",
    ))
}
