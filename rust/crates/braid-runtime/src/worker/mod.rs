//! Detached `_worker`, `_flow_worker`, and foreground `ask` execution entrypoints.

use braid_core::CORE_CONTRACT_VERSION;
use std::fmt;

mod ask;
mod context;
mod flow;
mod invocation;
mod run;
pub use ask::cmd_ask;
use braid_core::process::SpawnSpec;
use braid_core::worker::{Ask, run_ask};
pub use context::JobContext;
pub(crate) use context::{config_paths, timestamp};
pub use flow::{FlowHost, cmd_flow_worker};
pub use run::cmd_worker;
use run::{cancelled, post_finish, register_worker};
use std::path::Path;
#[path = "../../../braid-core/src/store/digest.rs"]
mod digest;

pub(crate) fn sha256(bytes: &[u8]) -> String {
    digest::hash(bytes)
}

pub(crate) fn git_output(git: &Path, cwd: &Path, args: &[&str]) -> Option<String> {
    let mut spec = SpawnSpec::new(git);
    spec.cwd = Some(cwd.to_owned());
    spec.args.push("--no-optional-locks".into());
    spec.args.extend(args.iter().map(|arg| (*arg).to_owned()));
    spec.env_overrides
        .insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    let out = run_ask(Ask {
        spec,
        readonly: true,
        input: None,
        timeout: Some("30s"),
    })
    .ok()?;
    (out.execution.exit_code == Some(0)
        && out.execution.stop.is_none()
        && out.execution.cleanup.confirmed)
        .then(|| String::from_utf8_lossy(&out.stdout).trim_end().to_owned())
}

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

impl From<String> for RuntimeError {
    fn from(message: String) -> Self {
        Self::new(3, message)
    }
}

impl From<std::io::Error> for RuntimeError {
    fn from(error: std::io::Error) -> Self {
        error.to_string().into()
    }
}

impl From<braid_core::CoreError> for RuntimeError {
    fn from(error: braid_core::CoreError) -> Self {
        format!("braid worker: {:?} ({:?})", error.category, error.effect).into()
    }
}

/// Return the core contract version linked into `braid-runtime`.
#[must_use]
pub const fn core_contract_version() -> u32 {
    CORE_CONTRACT_VERSION
}
