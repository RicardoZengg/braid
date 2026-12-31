//! Keep option names and the distinction between absent and false in the JS wire format.
use crate::CliResult;
use serde_json::{Value, json};
use std::fs::File;
use std::io::{self, Read};

pub const MAX_INLINE_BYTES: usize = 512 * 1024;

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Bool,
    Value,
    Optional,
}

fn option(token: &str) -> Option<(&str, Kind)> {
    use Kind::{Bool, Optional, Value};
    Some(match token {
        "--help" | "-h" => ("help", Bool),
        "--version" | "-v" => ("version", Bool),
        "--mirror-env" => ("mirrorEnv", Bool),
        "--no-codex-cli" => ("noCodexCli", Bool),
        "--no-open" => ("noOpen", Bool),
        "--dry-run" => ("dryRun", Bool),
        "--empty-workspaces" => ("emptyWorkspaces", Bool),
        "--full-access" | "--unrestricted" => ("unrestricted", Bool),
        "--fail-fast" => ("failFast", Bool),
        "--readonly" | "--writable" | "--foreground" | "--restricted" | "--raw" | "--last"
        | "--stdin" | "--json" | "--wait" | "--markdown" | "--force" | "--init" | "--global"
        | "--workspace" | "--receipt" | "--redact" | "--all" | "--check" | "--ping" | "--fix"
        | "--offline" | "--refresh" | "--fast" | "--execute" => (&token[2..], Bool),
        "--worktree" | "--trajectory" => (&token[2..], Optional),
        "--job" => ("id", Value),
        "--prompt-file" => ("promptFile", Value),
        "--operation-id" => ("operationId", Value),
        "--execution-id" => ("executionId", Value),
        "--older-than" => ("olderThan", Value),
        "--stall-timeout" => ("stallTimeout", Value),
        "--wait-timeout" => ("waitTimeout", Value),
        "--caller-host" => ("callerHost", Value),
        "--caller-session" => ("callerSession", Value),
        "--caller-title" => ("callerTitle", Value),
        "--base-commit" => ("baseCommit", Value),
        "--to" | "--from" | "--id" | "--model" | "--effort" | "--timeout" | "--prompt"
        | "--target" | "--host" | "--config" | "--port" | "--verify" | "--days" | "--scenario"
        | "--files" | "--session" => (&token[2..], Value),
        _ => return None,
    })
}

#[derive(Clone, Debug)]
pub struct Args {
    pub cmd: String,
    pub pos: Vec<String>,
    pub opts: Value,
    pub raw: Vec<String>,
}

impl Args {
    pub fn parse(raw: Vec<String>) -> CliResult<Self> {
        let mut args = raw.iter().map(String::as_str).peekable();
        let cmd = args
            .next_if(|s| !s.starts_with('-'))
            .unwrap_or_default()
            .to_owned();
        let mut pos = Vec::new();
        let mut opts = json!({});
        while let Some(token) = args.next() {
            if token == "--" {
                pos.extend(args.map(str::to_owned));
                break;
            }
            if !token.starts_with('-') {
                pos.push(token.to_owned());
                continue;
            }
            let (name, inline) = token
                .split_once('=')
                .map_or((token, None), |(k, v)| (k, Some(v)));
            let Some((key, kind)) =
                option(name).filter(|(_, k)| *k != Kind::Bool || inline.is_none())
            else {
                return Err(format!("unknown flag \"{token}\" (pass task text via --prompt, --prompt-file, or --stdin)").into());
            };
            let value = match (kind, inline) {
                (_, Some(s)) => Value::from(s),
                (Kind::Bool, _) => Value::Bool(true),
                (Kind::Optional, _) => args
                    .next_if(|s| !s.starts_with('-'))
                    .map_or(Value::Bool(true), Value::from),
                (Kind::Value, _) => args
                    .next_if(|s| *s != "--" && option(s).is_none())
                    .ok_or_else(|| format!("{token} requires a value"))?
                    .into(),
            };
            if key == "files" {
                if let Some(files) = opts[key].as_array_mut() {
                    files.push(value);
                } else {
                    opts[key] = Value::Array(vec![value]);
                }
            } else {
                opts[key] = value;
            }
        }
        if opts["writable"] == true {
            if opts["readonly"] == true {
                return Err("cannot combine `--readonly` and `--writable`".into());
            }
            opts["readonly"] = false.into();
        }
        Ok(Self {
            cmd,
            pos,
            opts,
            raw,
        })
    }

    pub fn get(&self, key: &str) -> Option<&str> {
        self.opts[key].as_str()
    }

    pub fn flag(&self, key: &str) -> bool {
        self.opts[key] == true
    }

    pub fn validate_permissions(&self) -> CliResult<()> {
        if self.flag("restricted") && self.flag("unrestricted") {
            return Err("cannot combine `--restricted` and `--unrestricted`".into());
        }
        Ok(())
    }

    pub fn raw_prompt(&self) -> CliResult<String> {
        fn bounded(input: impl Read) -> io::Result<String> {
            let mut bytes = Vec::new();
            input
                .take(MAX_INLINE_BYTES as u64 + 1)
                .read_to_end(&mut bytes)?;
            Ok(String::from_utf8_lossy(&bytes).into_owned())
        }
        match (self.get("prompt"), self.get("promptFile"), self.flag("stdin")) {
            (Some(text), None, false) => Ok(text.to_owned()),
            (None, Some(path), false) => File::open(path).and_then(bounded)
                .map_err(|err| format!("cannot read --prompt-file \"{path}\": {err}").into()),
            (None, None, true) => Ok(bounded(io::stdin().lock())?),
            (None, None, false) => Err("task prompt required: pass exactly one of `--prompt <text>`, `--prompt-file <path>`, or `--stdin`".into()),
            _ => Err("ambiguous prompt source: pass only ONE of `--prompt`, `--prompt-file`, or `--stdin`".into()),
        }
    }

    pub fn prompt(&self) -> CliResult<String> {
        let text = self.raw_prompt()?;
        if text
            .trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
            .is_empty()
        {
            return Err("task prompt cannot be empty".into());
        }
        if text.len() > MAX_INLINE_BYTES {
            return Err(format!("task prompt exceeds {MAX_INLINE_BYTES} bytes ceiling; reference files in the workspace instead of inlining them.").into());
        }
        Ok(text)
    }
}

pub fn help() {
    print!(
        "braid v{} — {}",
        env!("CARGO_PKG_VERSION"),
        include_str!("help.txt").replace("\r\n", "\n")
    );
}
