use braid_core::CoreError;
use braid_runtime::worker::RuntimeError;
use std::{fmt, io};

pub type CliResult<T = i32> = Result<T, CliError>;

#[derive(Debug)]
pub struct CliError {
    pub exit_code: i32,
    pub message: String,
}

impl fmt::Display for CliError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl From<String> for CliError {
    fn from(message: String) -> Self {
        Self {
            exit_code: 1,
            message,
        }
    }
}

impl From<&str> for CliError {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

impl From<io::Error> for CliError {
    fn from(e: io::Error) -> Self {
        e.to_string().into()
    }
}

impl From<serde_json::Error> for CliError {
    fn from(e: serde_json::Error) -> Self {
        e.to_string().into()
    }
}

impl From<CoreError> for CliError {
    fn from(e: CoreError) -> Self {
        format!("{:?} ({:?})", e.category, e.effect).into()
    }
}

impl From<RuntimeError> for CliError {
    fn from(e: RuntimeError) -> Self {
        Self {
            exit_code: e.exit_code,
            message: e.message.trim_start_matches("braid error: ").into(),
        }
    }
}
