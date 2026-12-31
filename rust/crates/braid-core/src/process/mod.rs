//! The long-lived worker owns one supervisor per execution.
mod identity;
#[cfg(not(windows))]
mod posix;
#[cfg(windows)]
mod win_job;

pub use identity::{IdentityCheckResult, ProcessIdentity};
#[cfg(not(windows))]
use posix as platform;
#[cfg(windows)]
use win_job as platform;

use std::collections::BTreeMap;
use std::io::{self, PipeReader, PipeWriter};
use std::path::PathBuf;
use std::process::ExitStatus;
use std::time::Duration;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StdinMode {
    Null,
    Piped,
}

/// A resolved executable and unquoted arguments, not a shell command line.
#[derive(Clone)]
pub struct SpawnSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub env_overrides: BTreeMap<String, String>,
    pub env_remove: Vec<String>,
    pub stdin_mode: StdinMode,
    pub stdout_piped: bool,
    pub stderr_piped: bool,
    pub windows_hide: bool,
}

impl SpawnSpec {
    pub fn new(program: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            cwd: None,
            env_overrides: BTreeMap::new(),
            env_remove: Vec::new(),
            stdin_mode: StdinMode::Null,
            stdout_piped: true,
            stderr_piped: true,
            windows_hide: true,
        }
    }

    fn validate(&self) -> io::Result<()> {
        if !self.program.is_absolute()
            || !self.windows_hide
            || self
                .env_remove
                .iter()
                .chain(self.env_overrides.keys())
                .any(|k| k.is_empty() || k.contains(['=', '\0']))
            || self
                .args
                .iter()
                .chain(self.env_overrides.values())
                .any(|v| v.contains('\0'))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid process specification",
            ));
        }
        // A wrapper (cmd or the POSIX gate) can start successfully with no target at all.
        if !std::fs::metadata(&self.program)?.is_file() {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        Ok(())
    }
}

/// Only `confirmed` authorizes a successful cleanup; unknown membership can also yield `[]`.
#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize)]
pub struct CleanupEvidence {
    pub confirmed: bool,
    pub reason: Option<String>,
    pub remaining_pids: Vec<u32>,
    pub method: &'static str,
}

impl CleanupEvidence {
    fn new(reason: Option<&str>, remaining_pids: Vec<u32>) -> Self {
        Self {
            confirmed: reason.is_none() && remaining_pids.is_empty(),
            reason: reason.map(str::to_owned),
            remaining_pids,
            method: platform::METHOD,
        }
    }
}

/// Unique owner. Take the pipes for concurrent IO; dropping this owner stops the job/group.
pub struct ManagedProcess {
    inner: platform::Process,
    identity: ProcessIdentity,
    receipt: Option<CleanupEvidence>,
    pub stdin: Option<PipeWriter>,
    pub stdout: Option<PipeReader>,
    pub stderr: Option<PipeReader>,
}

fn output(piped: bool) -> io::Result<(Option<PipeReader>, Option<PipeWriter>)> {
    if !piped {
        return Ok((None, None));
    }
    let (read, write) = io::pipe()?;
    Ok((Some(read), Some(write)))
}

impl ManagedProcess {
    /// Persist the immutable identity and recheck cancellation before returning `Ok(true)`.
    pub fn spawn_gated(
        spec: SpawnSpec,
        register_gate: impl FnOnce(&ProcessIdentity) -> io::Result<bool>,
    ) -> io::Result<Self> {
        spec.validate()?;
        let (input, mut stdin) = io::pipe()?;
        let (stdout, out) = output(spec.stdout_piped)?;
        let (stderr, err) = output(spec.stderr_piped)?;
        let (mut inner, identity) = platform::Process::suspend(&spec, input, out, err)?;
        let registration = register_gate(&identity);
        if !matches!(registration, Ok(true)) {
            inner.reject();
            registration?;
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "registration_rejected",
            ));
        }
        inner.resume(&mut stdin)?;
        Ok(Self {
            inner,
            identity,
            receipt: None,
            stdin: (spec.stdin_mode == StdinMode::Piped).then_some(stdin),
            stdout,
            stderr,
        })
    }

    pub fn identity(&self) -> &ProcessIdentity {
        &self.identity
    }

    /// Only the root's exit. This is not evidence that descendants have exited.
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.inner.try_wait()
    }

    /// Closes untaken stdin. Drain both output pipes concurrently before blocking here.
    pub fn wait_exit(&mut self) -> io::Result<ExitStatus> {
        self.stdin.take();
        self.inner.wait_exit()
    }

    /// For cancellation requests, authenticate against the pinned execution, not a fresh PID.
    pub fn terminate_if_matches(
        &mut self,
        expected: &ProcessIdentity,
        timeout: Duration,
    ) -> CleanupEvidence {
        let refusal = match expected.compare(&self.identity) {
            IdentityCheckResult::Matched => return self.terminate_and_confirm(timeout),
            IdentityCheckResult::Reused => "identity_reused",
            _ => "identity_unknown",
        };
        CleanupEvidence::new(Some(refusal), Vec::new())
    }

    /// For the owner itself, including after root exit. Never upgrade an inconclusive receipt.
    pub fn terminate_and_confirm(&mut self, timeout: Duration) -> CleanupEvidence {
        self.receipt
            .get_or_insert_with(|| self.inner.stop(timeout))
            .clone()
    }

    /// Parity fixture: make the real Win32 member query fail with a zero-length buffer.
    #[cfg(windows)]
    #[doc(hidden)]
    pub fn inject_job_query_failure(&mut self) {
        self.inner.fail_query = true;
    }
}

/// Native Windows process creation timestamp (microsecond UTC ISO-8601) without spawning PowerShell.
pub fn windows_process_born(pid: u32) -> io::Result<Option<String>> {
    if pid <= 1 {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    #[cfg(windows)]
    {
        win_job::probe_born(pid)
    }
    #[cfg(not(windows))]
    {
        let _ = pid;
        Err(io::ErrorKind::Unsupported.into())
    }
}

/// Native Windows process-table snapshot `(pid, parent_pid, born)` via Toolhelp32 without PowerShell.
pub fn windows_process_snapshot() -> io::Result<Vec<(u32, u32, Option<String>)>> {
    #[cfg(windows)]
    {
        win_job::snapshot()
    }
    #[cfg(not(windows))]
    {
        Err(io::ErrorKind::Unsupported.into())
    }
}
