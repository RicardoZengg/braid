use super::RuntimeError;
use braid_core::reader::policy::{self, ConfigPaths, EffectiveConfig};
use braid_core::reader::{state, workspace};
use braid_core::{dispatch, lock};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{env, fs, thread};

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(crate) fn timestamp() -> String {
    let ms = now_ms();
    let seconds = ms / 1000;
    // March-based Gregorian calendar: split Unix days into 400-year eras.
    let days = seconds / 86400 + 719468;
    let d = days % 146097;
    let y = (d - d / 1460 + d / 36524 - d / 146096) / 365;
    let ordinal = d - (365 * y + y / 4 - y / 100);
    let m = (5 * ordinal + 2) / 153;
    let day = ordinal - (153 * m + 2) / 5 + 1;
    let year = days / 146097 * 400 + y + u64::from(m >= 10);
    let month = (m + 2) % 12 + 1;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        seconds / 3600 % 24,
        seconds / 60 % 60,
        seconds % 60,
        ms % 1000
    )
}

pub(crate) fn config_paths(explicit: Option<&Path>) -> ConfigPaths {
    let path = |key| {
        env::var_os(key)
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
    };
    let mut paths = ConfigPaths::new(
        &env::home_dir().unwrap_or_default(),
        path("BRAID_HOME").as_deref(),
        path("BRAID_CONFIG_DIR").as_deref(),
    );
    paths.home = std::path::absolute(&paths.home).unwrap_or(paths.home);
    paths.explicit = explicit
        .map(PathBuf::from)
        .or_else(|| path("BRAID_CONFIG"))
        .map(|p| std::path::absolute(&p).unwrap_or(p));
    paths
}

/// A launch record and its bound spec. Never take an artifact path from the CLI.
pub struct JobContext {
    pub(super) root: PathBuf,
    pub(super) dir: PathBuf,
    pub(super) job: Value,
    pub(super) spec_file: PathBuf,
    pub(super) spec: Value,
    pub(super) paths: ConfigPaths,
}

impl JobContext {
    pub(super) fn load(id: &str) -> Result<Self, RuntimeError> {
        let root = workspace::repo_root(&env::current_dir()?, None)?;
        Self::locate(config_paths(None), &root, id, Duration::from_secs(10))
    }

    pub fn load_from(home: &Path, root: &Path, id: &str) -> Result<Self, RuntimeError> {
        Self::locate(
            ConfigPaths::new(home, Some(home), None),
            root,
            id,
            Duration::ZERO,
        )
    }

    fn locate(
        mut paths: ConfigPaths,
        root: &Path,
        id: &str,
        wait: Duration,
    ) -> Result<Self, RuntimeError> {
        if id.is_empty()
            || !id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        {
            return Err("Invalid job id".to_string().into());
        }
        let dir = workspace::workspace_trajectory_dir(&paths.home, root)?;
        let jobs = dir.join("jobs");
        let spec_file = jobs.join(format!("{id}.spec.json"));
        let deadline = Instant::now() + wait;
        // The JS dispatcher spawns first, then publishes the record under state.lock.
        let job = loop {
            if dir.is_symlink() || jobs.is_symlink() || dir.join("state.json").is_symlink() {
                return Err("Invalid trajectory path".to_string().into());
            }
            let state = state::load_state(&dir)?;
            if let Some(bound) = state["workspace_root"].as_str()
                && fs::canonicalize(bound)? != fs::canonicalize(root)?
            {
                return Err("Worker workspace changed".to_string().into());
            }
            let mut rows = state["jobs"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|j| j["id"] == id);
            if let Some(job) = rows.next()
                && job["workflow"]["resume_claim_token"].is_null()
            {
                if rows.next().is_some()
                    || job["spec_file"].as_str().map(Path::new) != Some(&spec_file)
                    || spec_file.is_symlink()
                {
                    return Err(format!("Invalid spec path or duplicate job: {id}").into());
                }
                break job.clone();
            }
            if Instant::now() >= deadline {
                return Err(format!("Worker could not find job \"{id}\" in state.").into());
            }
            thread::sleep(Duration::from_millis(20));
        };
        let spec: Value = serde_json::from_slice(&fs::read(&spec_file)?)
            .map_err(|e| format!("Invalid worker specification: {e}"))?;
        if spec["id"] != id
            || spec["target"] != job["target"]
            || spec["cwd"] != job["cwd"]
            || !spec["cwd"]
                .as_str()
                .is_some_and(|s| Path::new(s).is_absolute())
            || !spec["root"].as_str().is_some_and(|s| {
                Path::new(s).is_absolute()
                    && fs::canonicalize(s).is_ok_and(|p| root.canonicalize().is_ok_and(|r| r == p))
            })
        {
            return Err(format!("Worker specification does not match job {id}").into());
        }
        if let Some(file) = spec["explicit_config_path"]
            .as_str()
            .filter(|p| !p.is_empty())
        {
            paths.explicit = Some(std::path::absolute(file)?);
        }
        Ok(Self {
            root: root.into(),
            dir,
            job,
            spec_file,
            spec,
            paths,
        })
    }

    pub(super) fn config(&self) -> Result<EffectiveConfig, RuntimeError> {
        Ok(policy::load_effective_config(
            &self.paths,
            Some(&self.root),
            true,
        )?)
    }

    /// Use the public, side-effect-free dispatch plan to reach core's private envelope writer.
    pub fn prepare_prompt(&self, mut facts: Value) -> Result<String, RuntimeError> {
        let spec = &self.spec;
        let prompt = spec["prompt"]
            .as_str()
            .ok_or_else(|| "Missing worker prompt".to_owned())?;
        if spec["raw"] == true {
            return Ok(prompt.into());
        }
        let continuation = spec["conversation_id"]
            .as_str()
            .is_some_and(|v| !v.is_empty());
        let header = if continuation {
            // A registered continuation already owns the session: planning a second one is stale.
            follow_up(spec["readonly"] == true, &self.config()?.config["ui"])
        } else {
            if !facts.is_object() {
                return Err("Invalid envelope facts".to_owned().into());
            }
            facts["available"] = json!([spec["target"]]);
            if spec["target"] == "dsh" {
                facts["windowsGitBash"] = Value::Null;
            }
            let mut scope =
                dispatch::Scope::new(&self.paths.home, &self.root, &timestamp(), facts)?;
            scope.config = self.config()?;
            let query = json!({"to":spec["target"],"prompt":prompt,"cwd":spec["cwd"],"readonly":spec["readonly"] == true});
            let plan = dispatch::dispatch_send(&scope, &query, &dispatch::execution_id(&self.job))?;
            plan.spec()["envelope"]
                .as_str()
                .ok_or_else(|| "Missing worker envelope".to_owned())?
                .to_owned()
        };
        let mut saved = spec.clone();
        saved["envelope"] = json!(header);
        lock::write_atomic(&self.spec_file, format!("{saved:#}\n").as_bytes())?;
        let separator = if continuation { "\n\n" } else { "\n\n[Task]\n" };
        Ok(format!("{header}{separator}{prompt}"))
    }
}

fn follow_up(readonly: bool, ui: &Value) -> String {
    let mode = if readonly {
        "readonly — do not create, edit, or delete files"
    } else {
        "writable — never run git commit/push/reset/checkout unless explicitly asked"
    };
    let mut header = format!(
        "[braid follow-up | mode: {mode}]\n(Headless turn: never wait on stdin; to hand a decision back, emit one <braid-decision> block with its options and end your turn cleanly.)"
    );
    let language = match ui["responseLanguage"].as_str() {
        Some(s @ ("zh" | "en" | "off")) => Some(s),
        _ => ui["lang"].as_str(),
    };
    match language {
        Some("zh") => header.push_str("\n\nreply in Simplified Chinese."),
        Some("en") => header.push_str("\n\nreply in English."),
        _ => (),
    }
    header
}
