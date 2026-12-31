//! Single native `braid` binary entrypoint.

use std::env;
use std::process::ExitCode;

fn run() -> Result<i32, braid_runtime::worker::RuntimeError> {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version" | "-v") => {
            println!("braid {}", env!("CARGO_PKG_VERSION"));
            Ok(0)
        }
        Some("_worker") => {
            let job_id = args.get(1).ok_or_else(|| {
                braid_runtime::worker::RuntimeError::new(1, "braid _worker: missing <job-id>")
            })?;
            braid_runtime::worker::cmd_worker(job_id)
        }
        Some("_flow_worker") => {
            let flow_id = args.get(1).ok_or_else(|| {
                braid_runtime::worker::RuntimeError::new(1, "braid _flow_worker: missing <flow-id>")
            })?;
            braid_runtime::worker::cmd_flow_worker(flow_id)
        }
        Some("ask") => braid_runtime::worker::cmd_ask(&args[1..]),
        Some(other) => Err(braid_runtime::worker::RuntimeError::new(
            1,
            format!("braid error: unsupported native subcommand \"{other}\" (R1 skeleton)"),
        )),
        None => Err(braid_runtime::worker::RuntimeError::new(
            1,
            "braid error: missing command",
        )),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
        Err(err) => {
            if !err.message.is_empty() {
                eprintln!("{}", err.message);
            }
            ExitCode::from(u8::try_from(err.exit_code).unwrap_or(1))
        }
    }
}
