//! Single native `braid` binary entrypoint.

mod args;
mod commands;
mod context;
mod error;
mod js_fallback;
use args::Args;
use braid_core::{MAX_JS_SAFE_INTEGER, process, reader};
use context::*;
use error::{CliError, CliResult};
use std::process::ExitCode;

// Keep wire identity, dates, secret filtering and ordered JSON identical to the store.
#[path = "../../braid-core/src/store/digest.rs"]
mod digest;
#[allow(dead_code, reason = "read-only presentation needs no Order::push")]
#[path = "../../braid-core/src/store/order.rs"]
mod order;
#[allow(dead_code, reason = "only the shared redactor is needed")]
#[path = "../../braid-core/src/observation/redaction.rs"]
mod redaction;
#[allow(dead_code, reason = "the lifecycle adapter parses its own budgets")]
#[path = "../../braid-core/src/observation/time.rs"]
mod time;
use digest::hash as sha256;
use time::epoch;

fn text(v: &serde_json::Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn redact(input: &str) -> String {
    redaction::redact(input, false)
}

fn run() -> CliResult {
    let raw: Vec<String> = std::env::args().skip(1).collect();
    if let Some(first) = raw.first().map(String::as_str) {
        if first == "_bridge" {
            return commands::bridge::run();
        }
        if first == "mcp" {
            return braid_server::mcp::run_stdio_mcp(&raw[1..]).map_err(CliError::from);
        }
        if first == "sidecar" {
            return braid_server::sidecar::run_sidecar(&raw[1..]).map_err(CliError::from);
        }
    }
    let a = Args::parse(raw)?;
    if a.flag("version") {
        println!("braid {}", env!("CARGO_PKG_VERSION"));
        return Ok(0);
    }
    if a.cmd.is_empty() || a.cmd == "help" || a.flag("help") {
        args::help();
        return Ok(0);
    }
    commands::run(&a)
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
        Err(err) => {
            if !err.message.is_empty() {
                eprintln!("braid error: {err}");
            }
            ExitCode::from(u8::try_from(err.exit_code).unwrap_or(1))
        }
    }
}
