use std::io;
use std::path::Path;
use std::process::{self, Command, Stdio};
use std::time::{Duration, Instant};
use std::{fs, thread};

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

// No unsafe kill/OpenProcess calls. Only positive evidence of absence allows removal;
// permission denial, missing tools and timeouts all leave the marker in place.
fn confirmed_dead(pid: u32, remaining: Duration) -> bool {
    #[cfg(windows)]
    let mut probe = {
        use std::os::windows::process::CommandExt;
        let Some(root) = std::env::var_os("SystemRoot") else {
            return false;
        };
        let mut cmd = Command::new(Path::new(&root).join("System32/tasklist.exe"));
        cmd.creation_flags(0x08000000) // CREATE_NO_WINDOW
            .args(["/NH", "/FO", "CSV", "/FI", &format!("PID eq {pid}")]);
        cmd
    };
    #[cfg(not(windows))]
    let mut probe = {
        let mut cmd = Command::new("/bin/kill");
        cmd.env("LC_ALL", "C").args(["-0", &pid.to_string()]);
        cmd
    };
    let Some(out) = run_probe(&mut probe, remaining) else {
        return false;
    };
    #[cfg(windows)]
    {
        // A live match is a quoted CSV row; no match is a localized, unquoted notice.
        out.status.success()
            && out.stderr.is_empty()
            && !out.stdout.is_empty()
            && !out.stdout.contains(&b'"')
    }
    #[cfg(not(windows))]
    {
        !out.status.success() && String::from_utf8_lossy(&out.stderr).contains("No such process")
    }
}

// Both probes return at most one row. Bound even a wedged tasklist by the acquisition budget.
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
