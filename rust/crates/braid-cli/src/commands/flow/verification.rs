//! Use the worker's exact dirty-file fingerprint; a HEAD-only comparison is unsafe.
use serde_json::{Value, json};
use std::path::Path;

#[allow(
    dead_code,
    reason = "we need the verification baseline but not the delta"
)]
#[path = "../../../../braid-core/src/worker/git.rs"]
mod git;

// The worker's internal capture is private. The public read-only equivalent fails
// closed on oversized output (a missing fingerprint never passes a verify gate).
mod ask {
    use braid_core::{
        process::SpawnSpec,
        worker::{Ask, Captured, run_ask},
    };
    use std::{io, time::Duration};

    pub(super) fn capture(
        spec: SpawnSpec,
        input: Option<Vec<u8>>,
        timeout: Duration,
        _: usize,
    ) -> io::Result<Captured> {
        run_ask(Ask {
            spec,
            readonly: true,
            input,
            timeout: Some(&format!("{}ms", timeout.as_millis())),
        })
    }
}

pub(crate) fn live(jobs: &[Value], id: &str) -> Value {
    let mut result = json!({});
    let Some(program) = braid_runtime::targets::resolve_git_binary() else {
        return result;
    };
    for j in jobs
        .iter()
        .filter(|j| j["flow_id"] == id && j["verification"].is_object())
    {
        let Some(cwd) = j["cwd"].as_str().filter(|s| Path::new(s).is_absolute()) else {
            continue;
        };
        if result.get(cwd).is_some() {
            continue;
        }
        let baseline = git::Git {
            program: &program,
            cwd: Path::new(cwd),
        }
        .capture();
        if baseline.dirty.is_some() {
            result[cwd] =
                json!({"git_head":baseline.head,"status_fingerprint":baseline.fingerprint()});
        }
    }
    result
}
