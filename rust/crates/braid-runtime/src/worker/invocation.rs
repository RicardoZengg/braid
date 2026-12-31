use crate::{drivers::Invocation, targets, win_shell};
use braid_core::{MAX_JS_SAFE_INTEGER, process::SpawnSpec};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::{env, fs};

pub(super) const PLATFORM: &str = if cfg!(windows) {
    "win32"
} else if cfg!(target_os = "macos") {
    "darwin"
} else {
    env::consts::OS
};
pub(super) type Env = BTreeMap<String, String>;

pub(super) fn environment() -> Env {
    env::vars_os()
        .filter_map(|(k, v)| {
            let key = k.into_string().ok()?;
            if key.contains('=') {
                return None;
            }
            Some((key, v.into_string().ok()?))
        })
        .collect()
}

fn target_env(base: &Env, spec: &Value) -> Env {
    let mut env = win_shell::build_delegation_shell_env(PLATFORM, base);
    if let Some(flow) = spec["flow_id"].as_str().filter(|s| !s.is_empty()) {
        env.insert("BRAID_FLOW_ID".into(), flow.into());
        env.insert(
            "BRAID_PARENT_JOB_ID".into(),
            spec["id"].as_str().unwrap_or_default().into(),
        );
    }
    if let Some(overrides) = spec["env"].as_object() {
        for (key, value) in overrides {
            if cfg!(windows) {
                env.retain(|k, _| !k.eq_ignore_ascii_case(key));
            }
            env.insert(
                key.clone(),
                value
                    .as_str()
                    .map_or_else(|| value.to_string(), str::to_owned),
            );
        }
    }
    // Routing depth always comes from the parent, not from a per-job override.
    let raw = base.get("BRAID_ROUTING_DEPTH").map_or("", |s| s.trim());
    let depth = if raw.is_empty() || !raw.bytes().all(|c| c.is_ascii_digit()) {
        0
    } else {
        raw.parse::<u64>().unwrap_or(MAX_JS_SAFE_INTEGER)
    };
    if cfg!(windows) {
        env.retain(|k, _| !k.eq_ignore_ascii_case("BRAID_ROUTING_DEPTH"));
    }
    env.insert(
        "BRAID_ROUTING_DEPTH".into(),
        depth.saturating_add(1).min(MAX_JS_SAFE_INTEGER).to_string(),
    );
    env
}

pub(super) struct Cleanup(pub Vec<PathBuf>);

impl Drop for Cleanup {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = fs::remove_file(path);
        }
    }
}

pub(super) fn encode(
    binary: &str,
    inv: Invocation,
    cwd: &Path,
    base: &Env,
    job: &Value,
) -> (SpawnSpec, Option<Vec<u8>>, Cleanup) {
    let guard = Cleanup(inv.cleanup_files);
    let cwd = inv.cwd.as_deref().unwrap_or(cwd);
    let env = target_env(base, job);
    let command = targets::build_spawn_command(binary, &inv.args, PLATFORM, &env, Some(cwd));
    // Windows Job supervision quotes arguments itself. Passing the encoded /c string
    // through it a second time would corrupt batch arguments and metacharacters.
    let (program, args) = if command.windows_verbatim_arguments {
        (binary.to_owned(), inv.args)
    } else {
        (command.cmd, command.args)
    };
    let mut spec = SpawnSpec::new(program);
    spec.cwd = Some(cwd.into());
    spec.args = args;
    spec.env_overrides = env
        .into_iter()
        .filter(|(k, v)| base.get(k) != Some(v))
        .collect();
    (spec, inv.stdin_text.map(String::into_bytes), guard)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn overrides_flow_context_but_not_routing_depth() {
        let mut base = Env::from([
            ("BRAID_ROUTING_DEPTH".into(), "4".into()),
            ("BRAID_WINDOWS_SHELL".into(), "default".into()),
        ]);
        let spec =
            json!({"id":"child","flow_id":"flow", "env":{"BRAID_ROUTING_DEPTH":"0","X":"test"}});
        let env = target_env(&base, &spec);
        assert_eq!(env["BRAID_PARENT_JOB_ID"], "child");
        assert_eq!(env["BRAID_FLOW_ID"], "flow");
        assert_eq!(env["BRAID_ROUTING_DEPTH"], "5");
        assert_eq!(env["X"], "test");
        base.insert("BRAID_ROUTING_DEPTH".into(), "9".repeat(30));
        assert_eq!(
            target_env(&base, &spec)["BRAID_ROUTING_DEPTH"],
            MAX_JS_SAFE_INTEGER.to_string()
        );
    }
}
