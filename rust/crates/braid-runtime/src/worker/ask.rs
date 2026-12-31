use super::{RuntimeError, config_paths, invocation};
use crate::{
    drivers::{self, InvocationKind, InvocationRequest},
    targets,
};
use braid_core::{
    reader::{policy, workspace},
    worker::{Ask, Stop, ask_timeout, run_ask},
};
use serde_json::Value;
use std::io::{self, Read};
use std::path::Path;
use std::time::Instant;
use std::{env, fs};

const LIMIT: usize = 512 * 1024;
const VALUES: [&str; 7] = [
    "--to",
    "--prompt",
    "--prompt-file",
    "--model",
    "--effort",
    "--timeout",
    "--config",
];
const FLAGS: [&str; 3] = ["--stdin", "--restricted", "--unrestricted"];

fn error(message: impl std::fmt::Display) -> RuntimeError {
    RuntimeError::new(1, format!("braid error: {message}"))
}

#[derive(Default)]
struct Options<'a> {
    target: String,
    model: Option<&'a str>,
    effort: Option<&'a str>,
    timeout: Option<&'a str>,
    config: Option<&'a Path>,
    restricted: bool,
    unrestricted: bool,
    prompt: Option<&'a str>,
    file: Option<&'a str>,
    stdin: bool,
}

fn parse(args: &[String]) -> Result<Options<'_>, RuntimeError> {
    let mut opts = Options::default();
    let mut args = args.iter().map(String::as_str);
    while let Some(token) = args.next() {
        let (flag, inline) = token
            .split_once('=')
            .map_or((token, None), |(k, v)| (k, Some(v)));
        let value = if VALUES.contains(&flag) {
            inline
                .or_else(|| {
                    args.next()
                        .filter(|s| *s != "--" && !VALUES.contains(s) && !FLAGS.contains(s))
                })
                .ok_or_else(|| error(format!("{flag} requires a value")))?
        } else if FLAGS.contains(&token) {
            ""
        } else {
            return Err(error(format!(
                "unknown flag \"{token}\" (pass task text via --prompt, --prompt-file, or --stdin)"
            )));
        };
        match flag {
            "--to" => opts.target = value.to_lowercase(),
            "--model" => opts.model = Some(value),
            "--effort" => opts.effort = Some(value),
            "--timeout" => opts.timeout = Some(value),
            "--config" => opts.config = Some(Path::new(value)),
            "--restricted" => opts.restricted = true,
            "--unrestricted" => opts.unrestricted = true,
            "--prompt" => opts.prompt = Some(value),
            "--prompt-file" => opts.file = Some(value),
            "--stdin" => opts.stdin = true,
            _ => unreachable!(),
        }
    }
    if opts.target.is_empty() {
        return Err(error("`ask` requires `--to <agy|codex|claude|dsh|grok>`"));
    }
    if opts.restricted && opts.unrestricted {
        return Err(error("cannot combine `--restricted` and `--unrestricted`"));
    }
    if !drivers::is_valid_target(&opts.target) {
        return Err(error(format!(
            "unknown target \"{}\" (active targets: {})",
            opts.target,
            drivers::TARGET_IDS.join(", ")
        )));
    }
    if let Some(raw) = opts.timeout {
        validate_timeout(raw)?;
    }
    Ok(opts)
}

fn validate_timeout(raw: &str) -> Result<(), RuntimeError> {
    ask_timeout(Some(raw))
        .map(|_| ())
        .map_err(|e| error(format!("invalid --timeout \"{raw}\": {e}")))
}

fn bounded_read(input: impl Read) -> io::Result<String> {
    let mut buf = Vec::new();
    input.take((LIMIT + 1) as u64).read_to_end(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn prompt(opts: &Options<'_>, stdin: impl Read) -> Result<String, RuntimeError> {
    let text = match (opts.prompt, opts.file, opts.stdin) {
        (Some(text), None, false) => text.into(),
        (None, Some(file), false) => fs::File::open(file)
            .and_then(bounded_read)
            .map_err(|e| error(format!("cannot read --prompt-file \"{file}\": {e}")))?,
        (None, None, true) => bounded_read(stdin).map_err(error)?,
        (None, None, false) => {
            return Err(error(
                "task prompt required: pass exactly one of `--prompt <text>`, `--prompt-file <path>`, or `--stdin`",
            ));
        }
        _ => {
            return Err(error(
                "ambiguous prompt source: pass only ONE of `--prompt`, `--prompt-file`, or `--stdin`",
            ));
        }
    };
    if text.len() > LIMIT {
        return Err(error(format!(
            "task prompt exceeds {LIMIT} bytes ceiling; reference files in the workspace instead of inlining them."
        )));
    }
    if text.trim().is_empty() {
        return Err(error("task prompt cannot be empty"));
    }
    Ok(text)
}

/// Execute a foreground read-only ask (`braid ask ...`).
pub fn cmd_ask(args: &[String]) -> Result<i32, RuntimeError> {
    let opts = parse(args)?;
    let prompt = prompt(&opts, io::stdin().lock())?;
    let target = &opts.target;
    let root = workspace::repo_root(&env::current_dir().map_err(error)?, None)
        .map_err(|_| error("invalid workspace"))?;
    let config = policy::load_effective_config(&config_paths(opts.config), Some(&root), false)
        .map_err(|_| error("cannot load Braid configuration"))?
        .config;
    if !policy::is_agent_enabled(&config, target) {
        return Err(error(format!(
            "target \"{target}\" is disabled in Braid settings (re-enable in Braid settings or set agents.{target}.enabled=true)"
        )));
    }
    let timeout = opts
        .timeout
        .or_else(|| config["timeouts"]["ask"].as_str())
        .unwrap_or("2m");
    let budget =
        ask_timeout(Some(timeout)).map_err(|e| error(format!("invalid --timeout: {e}")))?;
    let binary = targets::resolve_target_binary(target).ok_or_else(|| {
        error(format!(
            "target CLI \"{target}\" is not installed or not found on PATH."
        ))
    })?;
    let permissions =
        policy::effective_permissions(&config, target, opts.restricted, opts.unrestricted);
    let (model, effort) = drivers::resolve_model_and_effort(
        target,
        InvocationKind::Ask,
        opts.model,
        opts.effort,
        &config,
    )
    .map_err(error)?;
    let req = InvocationRequest {
        kind: InvocationKind::Ask,
        prompt,
        model,
        effort,
        timeout: Some(timeout.into()),
        workspace: root.clone(),
        readonly: true,
        permissions: permissions.into(),
        ..Default::default()
    };
    let inv = drivers::build_invocation(target, &req).map_err(error)?;
    let start = Instant::now();
    let (spec, input, _cleanup) = invocation::encode(
        &binary,
        inv,
        &root,
        &invocation::environment(),
        &Value::Null,
    );
    // The driver gets the requested timeout; its supervisor allows the JS drain grace.
    let outer = format!("{}ms", (budget.as_millis() + 15000).min(7_200_000));
    let out = run_ask(Ask {
        spec,
        readonly: true,
        input,
        timeout: Some(&outer),
    })
    .map_err(|e| error(format!("failed to launch {target}: {e}")))?;
    if !out.execution.cleanup.confirmed {
        eprintln!(
            "braid warning: process-tree cleanup unconfirmed ({}).",
            out.execution.cleanup.reason.as_deref().unwrap_or("unknown")
        );
    }
    if let Some(stop) = out.execution.stop {
        return Err(error(match stop {
            Stop::HardTimeout => format!("ask timed out after {timeout}"),
            Stop::OutputLimit => "ask output exceeded maxBuffer (33554432 bytes)".into(),
            Stop::InputClosed => format!(
                "failed to write prompt to {target}: stdin did not finish writing before exit"
            ),
            _ => "ask stdout error: stream error".into(),
        }));
    }
    let code = out.execution.exit_code.unwrap_or(1);
    let failed = |msg: String| {
        RuntimeError::new(
            if code == 0 { 1 } else { code },
            format!("braid error: {msg}"),
        )
    };
    let parsed = drivers::parse_ask_output(
        target,
        &String::from_utf8_lossy(&out.stdout),
        &String::from_utf8_lossy(&out.stderr),
        out.execution.exit_code,
    )
    .map_err(failed)?;
    if let Some(message) = parsed.error {
        return Err(failed(message));
    }
    let effort = req
        .effort
        .map_or_else(String::new, |e| format!(" effort={e}"));
    eprintln!(
        "[braid] ask target={target} model={}{} permissions={permissions} duration={:.1}s",
        req.model.as_deref().unwrap_or("default"),
        effort,
        start.elapsed().as_secs_f64()
    );
    println!("{}", parsed.response.trim_end());
    Ok(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ask_keeps_stdin_bytes_and_parses_both_flag_forms() {
        let args = [
            "--to=Codex",
            "--stdin",
            "--model",
            "m",
            "--effort=high",
            "--timeout",
            "120m",
            "--restricted",
            "--config",
            "path with spaces",
        ]
        .map(String::from);
        let opts = parse(&args).unwrap();
        assert_eq!(opts.target, "codex");
        assert_eq!(opts.config, Some(Path::new("path with spaces")));
        assert_eq!((opts.model, opts.effort), (Some("m"), Some("high")));
        assert!(opts.restricted && !opts.unrestricted);
        assert_eq!(prompt(&opts, b" a\n".as_slice()).unwrap(), " a\n");
        assert_eq!(
            prompt(&opts, vec![b'x'; LIMIT].as_slice()).unwrap().len(),
            LIMIT
        );
        assert!(prompt(&opts, io::repeat(b'x')).is_err());
    }
}
