//! A pipe-owned process group. The leader survives root exit and signals its *own* group
//! on EOF, including worker crash. No `kill(-saved_pid)` after reaping or identity lookup.
//! Unlike a Windows Job this does not contain descendants that deliberately call setsid().
use super::{CleanupEvidence, ProcessIdentity, SpawnSpec, StdinMode};
use std::io::{self, PipeReader, PipeWriter, Read, Write};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

pub(super) const METHOD: &str = "posix_pgid";
const PROBE_LIMIT: Duration = Duration::from_secs(1);

struct Row {
    pid: u32,
    pgid: u32,
    born: String,
}

// Drain concurrently: on a busy machine ps output can exceed the pipe buffer.
fn snapshot(budget: Duration) -> io::Result<Vec<Row>> {
    let start = Instant::now();
    let mut ps = Command::new("/bin/ps")
        .env_clear()
        .env("LC_ALL", "C")
        .env("TZ", "UTC")
        .args(["-axo", "pid=,pgid=,stat=,lstart="])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdout = ps.stdout.take().expect("piped ps");
    let read = thread::spawn(move || io::read_to_string(stdout.take(8 * 1024 * 1024)));
    let status = loop {
        match ps.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if start.elapsed() < budget => thread::sleep(Duration::from_millis(2)),
            result => {
                let _ = ps.kill();
                let _ = ps.wait();
                break Err(result
                    .err()
                    .unwrap_or_else(|| io::ErrorKind::TimedOut.into()));
            }
        }
    };
    let text = read
        .join()
        .map_err(|_| io::Error::other("ps reader failed"))??;
    if !status?.success() || text.len() == 8 * 1024 * 1024 {
        return Err(io::Error::other("incomplete process table"));
    }
    let mut rows = Vec::new();
    for line in text.lines() {
        let mut fields = line.split_ascii_whitespace();
        let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid ps row");
        let pid = fields
            .next()
            .ok_or_else(invalid)?
            .parse()
            .map_err(|_| invalid())?;
        let pgid = fields
            .next()
            .ok_or_else(invalid)?
            .parse()
            .map_err(|_| invalid())?;
        if fields.next().ok_or_else(invalid)?.starts_with('Z') {
            continue;
        }
        let born = fields.collect::<Vec<_>>().join(" ");
        rows.push(Row { pid, pgid, born });
    }
    if !rows.iter().any(|r| r.pid == std::process::id()) {
        return Err(io::Error::other("process table missing caller"));
    }
    Ok(rows)
}

#[cfg(target_os = "linux")]
fn linux_start(pid: u32) -> io::Result<Option<String>> {
    let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
    let stat = std::fs::read(format!("/proc/{pid}/stat"))?;
    // Field 2 (comm) may contain parentheses, spaces and non-UTF-8 bytes.
    let tail = stat.rsplit(|b| *b == b')').next().unwrap_or_default();
    let ticks = std::str::from_utf8(tail)
        .ok()
        .and_then(|s| s.split_ascii_whitespace().nth(19))
        .ok_or(io::ErrorKind::InvalidData)?;
    Ok(Some(format!("{}:{ticks}", boot.trim())))
}

#[cfg(not(target_os = "linux"))]
fn linux_start(_: u32) -> io::Result<Option<String>> {
    Ok(None)
}

pub(super) fn probe(pid: u32) -> io::Result<Option<ProcessIdentity>> {
    let Some(row) = snapshot(PROBE_LIMIT)?
        .into_iter()
        .find(|row| row.pid == pid)
    else {
        return Ok(None);
    };
    let identity = ProcessIdentity {
        pid,
        born: Some(row.born),
        linux_start: linux_start(pid)?,
    };
    if identity.compare(&identity) != super::IdentityCheckResult::Matched {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(identity))
}

pub(super) struct Process {
    leader: Child,
    root: Child,
}

impl Process {
    pub(super) fn suspend(
        spec: &SpawnSpec,
        input: PipeReader,
        out: Option<PipeWriter>,
        err: Option<PipeWriter>,
    ) -> io::Result<(Self, ProcessIdentity)> {
        // setpgid(0,0) before exec. Only the owner holds the write end of this private pipe.
        let mut leader = Command::new("/bin/sh")
            .process_group(0)
            .env_clear()
            .args(["-c", "read -r stop; kill -KILL 0"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        // The gate consumes exactly one line; exec preserves the registered PID and birth.
        // No user text is interpolated into shell syntax.
        let gate = match spec.stdin_mode {
            StdinMode::Piped => r#"IFS= read -r gate && [ "$gate" = go ] && exec "$@""#,
            StdinMode::Null => r#"IFS= read -r gate && [ "$gate" = go ] && exec "$@" </dev/null"#,
        };
        let mut command = Command::new("/bin/sh");
        command
            .process_group(leader.id() as i32)
            .args(["-c", gate, "braid-gate"])
            .arg(&spec.program)
            .args(&spec.args)
            .stdin(input)
            .stdout(out.map_or_else(Stdio::null, Stdio::from))
            .stderr(err.map_or_else(Stdio::null, Stdio::from));
        if let Some(cwd) = &spec.cwd {
            command.current_dir(cwd);
        }
        for key in &spec.env_remove {
            command.env_remove(key);
        }
        let root = match command.envs(&spec.env_overrides).spawn() {
            Ok(child) => child,
            Err(e) => {
                // wait closes the leader's stdin, triggering the same cleanup as Drop.
                let _ = leader.wait();
                return Err(e);
            }
        };
        let process = Self { leader, root };
        let identity = probe(process.root.id())?.ok_or(io::ErrorKind::NotFound)?;
        Ok((process, identity))
    }

    pub(super) fn resume(&mut self, stdin: &mut PipeWriter) -> io::Result<()> {
        stdin.write_all(b"go\n")
    }

    pub(super) fn reject(&mut self) {
        self.leader.stdin.take();
    }

    pub(super) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.root.try_wait()
    }

    pub(super) fn wait_exit(&mut self) -> io::Result<ExitStatus> {
        self.root.wait()
    }

    pub(super) fn stop(&mut self, timeout: Duration) -> CleanupEvidence {
        let start = Instant::now();
        self.leader.stdin.take();
        // Keep the leader unreaped (pinning the PGID) throughout membership checks.
        let mut remaining = Vec::new();
        while start.elapsed() < timeout {
            let budget = timeout.saturating_sub(start.elapsed()).min(PROBE_LIMIT);
            let Ok(rows) = snapshot(budget) else {
                return CleanupEvidence::new(Some("inspection_unavailable"), remaining);
            };
            remaining = rows
                .into_iter()
                .filter(|row| row.pgid == self.leader.id())
                .map(|r| r.pid)
                .collect();
            if remaining.is_empty()
                && matches!(self.try_wait(), Ok(Some(_)))
                && matches!(self.leader.try_wait(), Ok(Some(_)))
            {
                return CleanupEvidence::new(None, remaining);
            }
            thread::sleep(Duration::from_millis(20).min(timeout.saturating_sub(start.elapsed())));
        }
        CleanupEvidence::new(Some("group_exit_unconfirmed"), remaining)
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        self.leader.stdin.take();
        let _ = self.leader.wait();
        // Direct Child ownership also covers a root which left the group.
        let _ = self.root.kill();
        let _ = self.root.wait();
    }
}
