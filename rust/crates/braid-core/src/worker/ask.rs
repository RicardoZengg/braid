use super::{
    CLEANUP, Execution, MAX_EXECUTION, Stop,
    pipes::{self, Pulse},
};
use crate::process::{ManagedProcess, SpawnSpec};
use std::io;
use std::time::{Duration, Instant};

/// The trusted driver must encode this permission into its native invocation.
pub struct Ask<'a> {
    pub spec: SpawnSpec,
    pub readonly: bool,
    pub input: Option<Vec<u8>>,
    pub timeout: Option<&'a str>,
}

#[derive(Debug)]
pub struct Captured {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub execution: Execution,
}

pub fn ask_timeout(raw: Option<&str>) -> io::Result<Duration> {
    let s = raw.unwrap_or("2m").trim().to_ascii_lowercase();
    let (n, unit) = s.split_at(
        s.find(|c: char| !c.is_ascii_digit() && c != '.')
            .unwrap_or(s.len()),
    );
    let invalid = || {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected finite positive timeout up to 120m",
        )
    };
    let scale = match unit.trim() {
        "ms" => 1.,
        "s" | "" => 1000.,
        "m" => 60000.,
        "h" => 3600000.,
        _ => return Err(invalid()),
    };
    if n.starts_with('.') || n.ends_with('.') {
        return Err(invalid());
    }
    let timeout =
        Duration::from_millis((n.parse::<f64>().map_err(|_| invalid())? * scale).round() as u64);
    if timeout.is_zero() || timeout > MAX_EXECUTION {
        return Err(invalid());
    }
    Ok(timeout)
}

pub fn run_ask(ask: Ask<'_>) -> io::Result<Captured> {
    if !ask.readonly {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    capture(
        ask.spec,
        ask.input,
        ask_timeout(ask.timeout)?,
        32 * 1024 * 1024,
    )
}

pub(super) fn capture(
    mut spec: SpawnSpec,
    input: Option<Vec<u8>>,
    timeout: Duration,
    limit: usize,
) -> io::Result<Captured> {
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    pipes::configure(&mut spec, &input);
    let start = Instant::now();
    let child = ManagedProcess::spawn_gated(spec, |_| Ok(true))?;
    let execution = pipes::supervise(child, input, CLEANUP, |pulse| match pulse {
        Pulse::Bytes { stderr: err, data } => {
            let available = limit - stdout.len() - stderr.len();
            let dst = if err { &mut stderr } else { &mut stdout };
            dst.extend_from_slice(&data[..available.min(data.len())]);
            (data.len() > available).then_some(Stop::OutputLimit)
        }
        Pulse::Tick if start.elapsed() >= timeout => Some(Stop::HardTimeout),
        Pulse::Input(_) => Some(Stop::InputClosed),
        _ => None,
    });
    Ok(Captured {
        stdout,
        stderr,
        execution,
    })
}
