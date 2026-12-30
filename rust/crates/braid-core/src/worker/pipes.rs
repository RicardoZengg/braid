use crate::process::{CleanupEvidence, ManagedProcess, SpawnSpec, StdinMode};
use std::io::{self, Read, Write};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    HardTimeout,
    PostCompletionGrace,
    Canceled,
    OutputLimit,
    InputClosed,
    StreamError,
}

#[derive(Debug)]
pub struct Execution {
    pub exit_code: Option<i32>,
    pub stop: Option<Stop>,
    pub stdin_error: Option<io::ErrorKind>,
    pub cleanup: CleanupEvidence,
}

pub(super) fn configure(spec: &mut SpawnSpec, input: &Option<Vec<u8>>) {
    spec.stdout_piped = true;
    spec.stderr_piped = true;
    spec.stdin_mode = if input.is_some() {
        StdinMode::Piped
    } else {
        StdinMode::Null
    };
}

pub(super) enum Pulse {
    Bytes { stderr: bool, data: Vec<u8> },
    Eof { stderr: bool },
    Input(io::ErrorKind),
    Failed,
    Tick,
}

fn readers(
    child: &mut ManagedProcess,
    input: Option<Vec<u8>>,
) -> io::Result<mpsc::Receiver<Pulse>> {
    // Backpressure bounds both a noisy target and a slow progress writer.
    let (tx, rx) = mpsc::sync_channel(16);
    for (stderr, pipe) in [(false, child.stdout.take()), (true, child.stderr.take())] {
        let mut pipe = pipe.expect("configured output pipe");
        let send = tx.clone();
        thread::Builder::new().spawn(move || {
            let mut buf = [0; 32768];
            loop {
                let pulse = match pipe.read(&mut buf) {
                    Ok(0) => Pulse::Eof { stderr },
                    Ok(n) => Pulse::Bytes {
                        stderr,
                        data: buf[..n].to_vec(),
                    },
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => Pulse::Failed,
                };
                let end = !matches!(pulse, Pulse::Bytes { .. });
                if send.send(pulse).is_err() || end {
                    break;
                }
            }
        })?;
    }
    if let (Some(mut pipe), Some(input)) = (child.stdin.take(), input) {
        thread::Builder::new().spawn(move || {
            if let Err(e) = pipe.write_all(&input) {
                let _ = tx.send(Pulse::Input(e.kind()));
            }
        })?;
    }
    Ok(rx)
}

/// A root exit starts cleanup, not delivery. Collect the pipe tail even after a kill.
pub(super) fn supervise(
    mut child: ManagedProcess,
    input: Option<Vec<u8>>,
    cleanup_budget: Duration,
    mut consume: impl FnMut(Pulse) -> Option<Stop>,
) -> Execution {
    let rx = readers(&mut child, input);
    let mut disconnected = rx.is_err();
    let mut stop = disconnected.then_some(Stop::StreamError);
    let mut exit = None;
    let mut stdin_error = None;
    let mut cleanup = None;
    let mut draining = None;
    const TICK: Duration = Duration::from_millis(10);
    loop {
        if cleanup.is_none() {
            match child.try_wait() {
                Ok(status) => exit = status,
                Err(_) => stop = Some(Stop::StreamError),
            }
            if exit.is_none() && stop.is_none() {
                stop = consume(Pulse::Tick);
            }
            if exit.is_some() || stop.is_some() {
                let start = Instant::now();
                cleanup = Some(
                    child.terminate_and_confirm(cleanup_budget.saturating_sub(start.elapsed())),
                );
                draining = Some(start);
                if exit.is_none() {
                    exit = child.try_wait().ok().flatten();
                }
            }
        }
        if disconnected {
            if cleanup.is_some() {
                break;
            }
            thread::sleep(TICK);
            continue;
        }
        // An escaped POSIX process could still hold a pipe. Never join a blocked reader.
        if draining.is_some_and(|t| t.elapsed() >= cleanup_budget.max(Duration::from_millis(500))) {
            stop.get_or_insert(Stop::StreamError);
            break;
        }
        match rx.as_ref().unwrap().recv_timeout(TICK) {
            Ok(Pulse::Failed) => {
                stop.get_or_insert(Stop::StreamError);
            }
            Ok(pulse) => {
                if let Pulse::Input(kind) = pulse {
                    stdin_error = Some(kind);
                }
                if let Some(reason) = consume(pulse) {
                    stop.get_or_insert(reason);
                }
            }
            Err(RecvTimeoutError::Disconnected) => disconnected = true,
            Err(RecvTimeoutError::Timeout) => (),
        }
    }
    Execution {
        exit_code: exit.and_then(|s| s.code()),
        stop,
        stdin_error,
        cleanup: cleanup.unwrap(),
    }
}
