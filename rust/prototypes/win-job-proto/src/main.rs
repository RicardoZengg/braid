mod job;

use std::io::{self, BufRead, Read, Write};
use std::path::Path;
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::Duration;

// CreateProcessW does not split argv. Escape backslashes only before a quote or the closing
// delimiter. For a batch file, keep cmd in quoted context across literal double quotes.
fn quote(value: &str, batch: bool) -> io::Result<String> {
    if batch && value.contains(['%', '\n', '\r']) {
        return Err(io::Error::other(
            "unsupported expansion or newline in batch argument",
        ));
    }
    let mut out = String::from("\"");
    let mut slashes = 0;
    for ch in value.chars() {
        if ch == '"' {
            out.extend(std::iter::repeat_n('\\', slashes));
            out.push(if batch { '"' } else { '\\' });
        }
        out.push(ch);
        slashes = if ch == '\\' { slashes + 1 } else { 0 };
    }
    out.extend(std::iter::repeat_n('\\', slashes));
    out.push('"');
    Ok(out)
}

fn command(args: &[String]) -> io::Result<(String, String)> {
    let Some(binary) = args.first().filter(|s| Path::new(s).is_absolute()) else {
        return Err(io::Error::other("expected an absolute target path"));
    };
    let ext = Path::new(binary)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let batch = ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("bat");
    let line = args
        .iter()
        .map(|s| quote(s, batch))
        .collect::<io::Result<Vec<_>>>()?
        .join(" ");
    if batch {
        let cmd = job::cmd_exe()?;
        Ok((cmd.clone(), format!(r#""{cmd}" /d /s /v:off /c "{line}""#)))
    } else {
        Ok((binary.clone(), line))
    }
}

fn control() -> io::Result<String> {
    let mut line = String::new();
    io::stdin().lock().take(128).read_line(&mut line)?;
    if !line.ends_with('\n') {
        return Ok(String::new()); // EOF or a truncated command never authorizes launch.
    }
    Ok(line.trim_end().to_owned())
}

fn registration(target: &job::Target) -> io::Result<Option<Vec<u8>>> {
    let id = format!("{} {}", target.pid, target.created()?);
    writeln!(io::stdout(), "ready {id}")?;
    let reply = control()?;
    let Some(n) = reply
        .strip_prefix(&format!("allow {id} "))
        .and_then(|n| n.parse::<usize>().ok())
        .filter(|n| *n <= 1024 * 1024)
    else {
        return Ok(None);
    };
    let mut input = vec![0; n];
    io::stdin().read_exact(&mut input)?;
    Ok(Some(input))
}

// Byte frames keep arbitrary target stdout (including forged control lines) out of the protocol.
fn forward(mut pipe: io::PipeReader) -> io::Result<()> {
    let mut data = [0; 8192];
    loop {
        let n = pipe.read(&mut data)?;
        if n == 0 {
            return Ok(());
        }
        let mut output = io::stdout().lock();
        writeln!(output, "out {n}")?;
        output.write_all(&data[..n])?;
        output.flush()?;
    }
}

fn supervise(
    target: Arc<job::Target>,
    mut writer: io::PipeWriter,
    data: Vec<u8>,
    ack: mpsc::Sender<()>,
) -> io::Result<String> {
    target.resume()?;
    thread::spawn(move || {
        let _ = writer.write_all(&data);
    });
    let (tx, rx) = mpsc::channel();
    let commands = tx.clone();
    thread::spawn(move || {
        let cmd = control().unwrap_or_default();
        if cmd == "crash" {
            std::process::exit(91); // No destructors, no TerminateJobObject.
        }
        if matches!(cmd.as_str(), "cancel" | "timeout" | "exit") {
            let _ = commands.send(Ok(cmd));
            let _ = control(); // The observer closes stdin after checking survivors.
        } else {
            let _ = commands.send(Ok("disconnected".into()));
        }
        let _ = ack.send(());
    });
    // Wait on a handle, never re-open (or poll) a numeric PID.
    thread::spawn(move || {
        let _ = tx.send(target.wait().map(|_| "exited".into()));
    });
    rx.recv().map_err(io::Error::other)?
}

fn main() -> io::Result<()> {
    let mut args = std::env::args().skip(1).peekable();
    let inject = args.next_if(|s| s == "--fail-query").is_some();
    let (app, line) = command(&args.collect::<Vec<_>>())?;
    let job = job::Job::new()?;
    let (stdin, writer) = io::pipe()?;
    let (reader, stdout) = io::pipe()?;
    let target = Arc::new(job.suspend(&app, &line, stdin, stdout)?);
    let data = registration(&target)?;
    let output = thread::spawn(move || forward(reader));
    let (ack, observed) = mpsc::channel();
    let reason = match data {
        Some(data) => supervise(target.clone(), writer, data, ack)?,
        None => {
            drop(ack);
            "rejected".into()
        }
    };
    let (status, polls, error) = job.stop(inject);
    if status != "confirmed" {
        drop(job); // Fail closed, but never upgrade an unconfirmed receipt.
    }
    let code = target.wait()?;
    output.join().expect("stdout thread")?;
    writeln!(
        io::stdout(),
        "done {reason} {code} {status} {polls} {error}"
    )?;
    // Do not credit KILL_ON_JOB_CLOSE or owner exit for normal cleanup.
    let _ = observed.recv_timeout(Duration::from_secs(2));
    Ok(())
}
