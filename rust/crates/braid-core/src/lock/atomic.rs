use super::{LockOptions, retry, state_lock_path, token, with_lock};
use serde_json::{Value, json};
use std::io::{self, Write};
use std::path::Path;
use std::time::Duration;
use std::{fs, process};

// Same 50 retries as replaceFile/readTextRetry, ramping up to the JS 10 ms pause.
fn retry_io<T>(op: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    retry(50, Duration::from_millis(1), op)
}

/// Sync a new sibling, then publish it in a single rename. Never truncate the destination.
pub fn write_atomic(file: &Path, data: &[u8]) -> io::Result<()> {
    let temp = file.with_added_extension(format!("tmp-{}-{}", process::id(), token()));
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut output = retry_io(|| options.open(&temp))?;
    let written = output.write_all(data).and_then(|()| output.sync_all());
    drop(output);
    let result = written.and_then(|()| retry_io(|| fs::rename(&temp, file)));
    if result.is_err() {
        let _ = retry_io(|| fs::remove_file(&temp));
    }
    result
}

fn require_object(value: &Value) -> io::Result<()> {
    if !value.is_object() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "expected JSON object",
        ));
    }
    Ok(())
}

/// Re-read under the specified lock. Only a missing file starts as `{}`. Return
/// `Ok(Some(result))` to commit or `Ok(None)` to skip publication (even after edits).
pub fn read_modify_write_json<T>(
    file: &Path,
    lock: &Path,
    options: LockOptions,
    change: impl FnOnce(&mut Value) -> io::Result<Option<T>>,
) -> io::Result<Option<T>> {
    with_lock(lock, options, || {
        let mut value = match retry_io(|| fs::read(file)) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => json!({}),
            Err(e) => return Err(e),
        };
        require_object(&value)?;
        let result = change(&mut value)?;
        if result.is_some() {
            require_object(&value)?;
            let mut bytes = serde_json::to_vec_pretty(&value)?;
            bytes.push(b'\n');
            write_atomic(file, &bytes)?;
        }
        Ok(result)
    })
}

/// The storage part of updateTrajectoryState: never infer a workspace or change cwd.
/// Retention, execution identity and workspace_root policy belong to the caller.
pub fn update_trajectory_state<T>(
    trajectory: &Path,
    options: LockOptions,
    change: impl FnOnce(&mut Value) -> io::Result<Option<T>>,
) -> io::Result<Option<T>> {
    if !trajectory.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected absolute trajectory directory",
        ));
    }
    read_modify_write_json(
        &trajectory.join("state.json"),
        &state_lock_path(trajectory),
        options,
        |state| {
            if state["jobs"].is_null() {
                state["jobs"] = json!([]);
            }
            if state["sessions"].is_null() {
                state["sessions"] = json!({});
            }
            change(state)
        },
    )
}
