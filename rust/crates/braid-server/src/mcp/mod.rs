//! Native stdio MCP server (`braid mcp`) with 14 standard tools + 3 Codex Apps tools.

mod actions;
mod apps;
mod board;
mod catalog;
mod control;
mod exec;
mod flow;
mod jobs;
mod policy;
mod settings;
mod tools;
mod transport;
mod worktree;

// Same wire identities, clock and secret filtering as the native CLI.
#[path = "../../../braid-core/src/store/digest.rs"]
mod digest;
#[allow(dead_code, reason = "only the shared redactor is needed")]
#[path = "../../../braid-core/src/observation/redaction.rs"]
mod redaction;
#[allow(dead_code, reason = "only the shared ISO parser is needed")]
#[path = "../../../braid-core/src/observation/time.rs"]
mod time;

use braid_core::reader::policy::ConfigPaths;
use digest::hash as sha256;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use std::{env, io, thread};
use time::epoch;

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn env_value(key: &str) -> Option<String> {
    env::var(key).ok().filter(|s| !s.is_empty())
}

fn paths() -> ConfigPaths {
    let env_path = |key: &str| {
        env::var_os(key)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .map(|p| std::path::absolute(&p).unwrap_or(p))
    };
    let mut paths = ConfigPaths::new(
        &env::home_dir().unwrap_or_default(),
        env_path("BRAID_HOME").as_deref(),
        env_path("BRAID_CONFIG_DIR").as_deref(),
    );
    paths.explicit = env_path("BRAID_CONFIG");
    paths
}

fn validate_cwd(value: &Value) -> Result<PathBuf, String> {
    let raw = text(value).trim();
    if raw.is_empty() {
        return Err(
            "Missing required `cwd`: pass an existing workspace/repository directory.".into(),
        );
    }
    let path = std::path::absolute(raw).unwrap_or_else(|_| Path::new(raw).to_path_buf());
    match path.metadata() {
        Ok(meta) if meta.is_dir() => Ok(path),
        Ok(_) => Err(format!(
            "Invalid `cwd`: path is not a directory ({}).",
            path.display()
        )),
        Err(_) => Err(format!(
            "Invalid `cwd`: directory does not exist ({}).",
            path.display()
        )),
    }
}

fn core_error(e: braid_core::CoreError) -> String {
    text(&json!(e.category)).to_owned()
}

fn redact(input: &str) -> String {
    redaction::redact(input, false)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn iso_time(ms: i64) -> String {
    let seconds = ms.div_euclid(1000);
    let days = seconds.div_euclid(86400) + 719468;
    let d = days.rem_euclid(146097);
    let y = (d - d / 1460 + d / 36524 - d / 146096) / 365;
    let ordinal = d - (365 * y + y / 4 - y / 100);
    let m = (5 * ordinal + 2) / 153;
    let day = ordinal - (153 * m + 2) / 5 + 1;
    let year = days.div_euclid(146097) * 400 + y + i64::from(m >= 10);
    let month = (m + 2) % 12 + 1;
    let t = seconds.rem_euclid(86400);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        t / 3600,
        t / 60 % 60,
        t % 60,
        ms.rem_euclid(1000)
    )
}

fn update_check() {
    if env_value("BRAID_NO_UPDATE_CHECK")
        .is_some_and(|s| s == "1" || s.eq_ignore_ascii_case("true"))
        || (env_value("BRAID_UPDATE_URL").is_none()
            && (env_value("NODE_TEST_CONTEXT").is_some() || env_value("CI").is_some()))
    {
        return;
    }
    let _ = thread::Builder::new().spawn(|| {
        let Ok(exe) = env::current_exe() else { return };
        let mut cmd = Command::new(exe);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0200);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let _ = cmd
            .arg("_update_check")
            .current_dir(env::temp_dir())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    });
}

#[derive(Default)]
struct Session {
    host: Option<String>,
    apps: Option<apps::Assets>,
    checked: bool,
}

impl Session {
    fn initialize(&mut self, params: &Value) -> Value {
        let name = text(&params["clientInfo"]["name"]).trim();
        if !name.is_empty() {
            self.host = Some(name.to_owned());
        }
        self.apps = apps::supports(name, &params["capabilities"]).then(apps::Assets::default);
        if !self.checked {
            self.checked = true;
            update_check();
        }
        let version = match text(&params["protocolVersion"]) {
            v @ ("2025-03-26" | "2025-06-18" | "2025-11-25") => v,
            _ => "2024-11-05",
        };
        let mut caps = json!({"tools":{}});
        if self.apps.is_some() {
            caps["resources"] = json!({});
        }
        json!({"protocolVersion":version,"capabilities":caps,
            "serverInfo":{"name":"braid","version":env!("CARGO_PKG_VERSION")},
            "instructions":"Delegate with braid_send/braid_wait and always pass your absolute workspace `cwd`."})
    }

    fn resources(&mut self) -> Vec<Value> {
        self.apps.as_mut().map_or_else(Vec::new, apps::Assets::list)
    }

    fn handle(&mut self, method: &str, params: &Value) -> transport::Reply {
        Ok(match method {
            "initialize" => self.initialize(params),
            "ping" | "notifications/initialized" => json!({}),
            "tools/list" => catalog::list(&self.resources()),
            "resources/list" => json!({"resources":self.resources()}),
            "resources/templates/list" if self.apps.is_some() => json!({"resourceTemplates":[]}),
            "resources/read" => self
                .apps
                .as_mut()
                .and_then(|assets| assets.read(text(&params["uri"])))
                .ok_or_else(|| (-32002, "Unknown Braid resource".to_owned()))?,
            _ => return Err((-32601, format!("Method not found: {method}"))),
        })
    }
}

/// Run the stdio MCP JSON-RPC 2.0 server until EOF.
pub fn run_stdio_mcp(_args: &[String]) -> Result<i32, String> {
    serve().map(|()| 0).map_err(|e| e.to_string())
}

fn serve() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut session = Session::default();
    let active = AtomicUsize::new(0);
    thread::scope(|scope| {
        while let Some((frame, request)) = transport::receive(&mut input)? {
            let method = request["method"].as_str().unwrap_or("undefined");
            let params = &request["params"];
            if method != "tools/call" {
                frame.respond(&request["id"], session.handle(method, params))?;
                continue;
            }
            let caller = tools::Caller::new(&session, &params["_meta"]);
            // A pending wait must not prevent a cancel, observe or ping on the same pipe.
            if tools::blocking(params) {
                if active.load(Ordering::Relaxed) >= 32 {
                    frame.respond(
                        &request["id"],
                        Err((-32603, "Too many pending calls".into())),
                    )?;
                    continue;
                }
                let active = &active;
                active.fetch_add(1, Ordering::Relaxed);
                thread::Builder::new().spawn_scoped(scope, move || {
                    let reply = tools::call(&request["params"], &caller);
                    let _ = frame.respond(&request["id"], reply);
                    active.fetch_sub(1, Ordering::Relaxed);
                })?;
            } else {
                frame.respond(&request["id"], tools::call(params, &caller))?;
            }
        }
        Ok(())
    })
}
