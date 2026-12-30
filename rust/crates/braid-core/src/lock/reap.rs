use std::fs;
use std::io;
use std::path::Path;
use std::process;
#[cfg(not(windows))]
use std::process::{Command, Stdio};
#[cfg(not(windows))]
use std::thread;
use std::time::Duration;
#[cfg(not(windows))]
use std::time::Instant;

// JS accepts older, shorter tokens too: /^owner-(\d+)-[a-f0-9-]+$/.
fn owner_pid(name: &str) -> Option<u32> {
    let (digits, token) = name.strip_prefix("owner-")?.split_once('-')?;
    if !digits.bytes().all(|b| b.is_ascii_digit())
        || token.is_empty()
        || !token
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
    {
        return None;
    }
    digits.parse().ok()
}

pub(super) fn inspect(lock: &Path, remaining: Duration) -> io::Result<()> {
    if !fs::symlink_metadata(lock)?.is_dir() {
        return Ok(());
    }
    // Close the directory handle before probing or removing anything on NTFS.
    let entries = fs::read_dir(lock)?
        .take(2)
        .map(|entry| entry.map(|e| e.file_name()))
        .collect::<io::Result<Vec<_>>>()?;
    if entries.is_empty() {
        return fs::remove_dir(lock);
    }
    if let [name] = entries.as_slice()
        && let Some(pid) = name.to_str().and_then(owner_pid)
        && pid > 1
        && pid != process::id()
        && confirmed_dead(pid, remaining)
    {
        // Another reaper may have won while we checked the PID. Never remove recursively.
        fs::remove_file(lock.join(name))?;
        fs::remove_dir(lock)?;
    }
    Ok(())
}

// Only positive evidence of absence allows removal; permission denial (including
// Low-IL querying a Medium-IL holder), missing tools and timeouts leave the marker intact.
#[cfg(windows)]
#[allow(unsafe_code)]
fn confirmed_dead(pid: u32, _remaining: Duration) -> bool {
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    const ERROR_INVALID_PARAMETER: u32 = 87;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit_handle: i32, process_id: u32) -> isize;
        fn GetExitCodeProcess(process: isize, exit_code: *mut u32) -> i32;
        fn CloseHandle(handle: isize) -> i32;
        fn GetLastError() -> u32;
    }

    // SAFETY: Win32 handle-scoped query; handle is closed immediately before returning.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle == 0 {
            return GetLastError() == ERROR_INVALID_PARAMETER;
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut code);
        CloseHandle(handle);
        ok != 0 && code != STILL_ACTIVE
    }
}

#[cfg(not(windows))]
fn confirmed_dead(pid: u32, remaining: Duration) -> bool {
    let mut probe = Command::new("/bin/kill");
    probe.env("LC_ALL", "C").args(["-0", &pid.to_string()]);
    let Some(out) = run_probe(&mut probe, remaining) else {
        return false;
    };
    !out.status.success() && String::from_utf8_lossy(&out.stderr).contains("No such process")
}

// Bound even a wedged Unix kill probe by the acquisition budget.
#[cfg(not(windows))]
fn run_probe(probe: &mut Command, remaining: Duration) -> Option<process::Output> {
    if remaining.is_zero() {
        return None;
    }
    let start = Instant::now();
    let mut child = probe
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    while start.elapsed() < remaining {
        match child.try_wait() {
            Ok(Some(_)) => return child.wait_with_output().ok(),
            Ok(None) => thread::sleep(super::POLL.min(remaining.saturating_sub(start.elapsed()))),
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    None
}
