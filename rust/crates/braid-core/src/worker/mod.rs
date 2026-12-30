//! Execution owned by the foreground caller or the long-lived worker, never by a waiter.
mod ask;
mod finalize;
mod git;
mod pipes;
mod protocol;
mod stream;

// P3 keeps this module private. Use exactly the same redaction rules as P4-02.
#[expect(dead_code, reason = "only the shared redactor is needed")]
#[allow(clippy::duplicate_mod, reason = "private P3 redactor")]
#[path = "../observation/redaction.rs"]
mod redaction;

pub use ask::{Ask, Captured, ask_timeout, run_ask};
pub use finalize::{Delivery, Verify, run_worker};
pub use pipes::{Execution, Stop};
pub use stream::{Run, Stream, run_streaming};

use std::time::{Duration, SystemTime, UNIX_EPOCH};

const CLEANUP: Duration = Duration::from_secs(if cfg!(windows) { 10 } else { 3 });
const MAX_EXECUTION: Duration = Duration::from_secs(120 * 60);

fn now() -> Duration {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
}

// Persistence uses UTC millisecond ISO strings, deadlines use monotonic Instants.
fn stamp(at: Duration) -> String {
    let mut days = at.as_secs() / 86400;
    let mut year = 1970_u64;
    let leap = |y: u64| y.is_multiple_of(4) && (!y.is_multiple_of(100) || y.is_multiple_of(400));
    while days >= 365 + u64::from(leap(year)) {
        days -= 365 + u64::from(leap(year));
        year += 1;
    }
    let mut month = 1;
    for n in [
        31,
        28 + u64::from(leap(year)),
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ] {
        if days < n {
            break;
        }
        month += 1;
        days -= n;
    }
    let t = at.as_secs();
    format!(
        "{year:04}-{month:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        days + 1,
        t / 3600 % 24,
        t / 60 % 60,
        t % 60,
        at.subsec_millis()
    )
}

fn tail(s: &str, bytes: usize) -> &str {
    &s[s.ceil_char_boundary(s.len().saturating_sub(bytes))..]
}
