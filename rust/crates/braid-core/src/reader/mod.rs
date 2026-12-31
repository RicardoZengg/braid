//! Read projections only. All roots and host evidence must come from the trusted caller.
use crate::{CoreError, EffectState, ErrorCategory};
use std::io::{self, ErrorKind};
use std::path::Path;

mod hash;
mod ordered;
pub mod policy;
pub mod state;
pub mod workspace;

pub type ReadResult<T> = Result<T, CoreError>;

fn error(category: ErrorCategory) -> CoreError {
    CoreError {
        category,
        effect: EffectState::NotApplied,
    }
}

fn io_error(err: io::Error) -> CoreError {
    error(match err.kind() {
        ErrorKind::PermissionDenied => ErrorCategory::Unauthorized,
        ErrorKind::NotFound => ErrorCategory::NotFound,
        _ => ErrorCategory::ExecutionFailed,
    })
}

fn optional<T>(mut read: impl FnMut() -> io::Result<T>) -> ReadResult<Option<T>> {
    for attempt in 0..=50 {
        match read() {
            Ok(v) => return Ok(Some(v)),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Err(e)
                if attempt < 50
                    && (matches!(
                        e.kind(),
                        ErrorKind::PermissionDenied | ErrorKind::ResourceBusy
                    ) || cfg!(windows) && e.raw_os_error() == Some(32)) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            Err(e) => return Err(io_error(e)),
        }
    }
    unreachable!()
}

pub fn read_file(path: &Path) -> ReadResult<Option<Vec<u8>>> {
    if !path.is_absolute() {
        return Err(error(ErrorCategory::InvalidInput));
    }
    optional(|| std::fs::read(path))
}
