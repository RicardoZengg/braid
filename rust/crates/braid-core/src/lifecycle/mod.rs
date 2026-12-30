//! Execution, collection and cancellation have independent clocks.
mod batch;
mod budget;
mod cancel;
mod wait;

use crate::{CoreError, EffectState, ErrorCategory, process::ProcessIdentity};
use serde_json::Value;
use std::time::SystemTime;

pub use crate::DurationSpec;
pub use batch::*;
pub use budget::*;
pub use cancel::*;
pub use wait::*;

fn error(category: ErrorCategory) -> CoreError {
    CoreError {
        category,
        effect: EffectState::NotApplied,
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn identity(job: &Value, pid: &str, field: &str) -> Option<ProcessIdentity> {
    let id: ProcessIdentity = serde_json::from_value(job[field].clone()).ok()?;
    (id.pid > 1 && job[pid] == id.pid).then_some(id)
}

// Wall time is only for disk timestamps and progress ages, never for a deadline.
fn now() -> String {
    let elapsed = SystemTime::UNIX_EPOCH.elapsed().unwrap_or_default();
    let seconds = elapsed.as_secs();
    let mut days = seconds / 86400;
    let mut year = 1970_u64;
    let feb = loop {
        let leap =
            year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
        let len = if leap { 366 } else { 365 };
        if days < len {
            break if leap { 29 } else { 28 };
        }
        days -= len;
        year += 1;
    };
    let mut month = 1;
    for len in [31, feb, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] {
        if days < len {
            break;
        }
        days -= len;
        month += 1;
    }
    format!(
        "{year:04}-{month:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        days + 1,
        seconds / 3600 % 24,
        seconds / 60 % 60,
        seconds % 60,
        elapsed.subsec_millis()
    )
}
