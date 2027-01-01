//! Trusted host evidence is separate from request JSON. Planning has no side effects.
mod delivery;
mod envelope;
mod launch;
mod plan;
mod steer;
pub use delivery::*;
pub use envelope::strip as strip_deliverable_footer;
pub use launch::*;
pub use plan::*;
pub use steer::*;

// Private P3/P4 helpers: keep exactly the disk writer's wire order, clock and redaction.
#[allow(clippy::duplicate_mod)]
#[path = "../store/digest.rs"]
mod digest;
#[allow(clippy::duplicate_mod, dead_code)]
#[path = "../store/order.rs"]
mod order;
#[allow(clippy::duplicate_mod, dead_code)]
#[path = "../observation/redaction.rs"]
mod redaction;
#[allow(clippy::duplicate_mod, dead_code)]
#[path = "../observation/time.rs"]
mod time;

use crate::{
    CoreError, EffectState, ErrorCategory,
    board::index::BoardIndex,
    reader::{policy, state, workspace},
    store::StoreResult,
};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

const fn error(category: ErrorCategory) -> CoreError {
    CoreError {
        category,
        effect: EffectState::NotApplied,
    }
}
const INVALID: CoreError = error(ErrorCategory::InvalidInput);
const DENIED: CoreError = error(ErrorCategory::Unauthorized);
const STALE: CoreError = error(ErrorCategory::StaleEvidence);
const CORRUPT: CoreError = error(ErrorCategory::CorruptState);
const MISSING: CoreError = error(ErrorCategory::NotFound);
const UNAVAILABLE: CoreError = error(ErrorCategory::CapabilityUnavailable);
const FAILED: CoreError = error(ErrorCategory::ExecutionFailed);
const UNKNOWN: CoreError = CoreError {
    effect: EffectState::Unknown,
    ..FAILED
};
fn require(ok: bool, err: CoreError) -> StoreResult<()> {
    ok.then_some(()).ok_or(err)
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn first<'a>(a: &'a Value, b: &'a Value) -> &'a Value {
    if a.is_null() || a == "" { b } else { a }
}
fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 160
        && s != "."
        && !s.contains("..")
        && !s.starts_with('-')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
fn terminal(job: &Value) -> bool {
    matches!(
        text(&job["status"]),
        "done" | "error" | "crashed" | "canceled" | "attention"
    )
}
fn hash(v: &Value) -> String {
    digest::hash(v.to_string().as_bytes())
}
pub fn execution_id(j: &Value) -> String {
    hash(&json!([
        j["id"],
        j["started_at"],
        j["spec_file"],
        j["workflow"]["execution_seq"].as_u64().unwrap_or(1)
    ]))
}
fn lookup<'a>(state: &'a Value, id: &str) -> StoreResult<&'a Value> {
    require(valid_id(id), INVALID)?;
    let mut jobs = list(&state["jobs"]).iter().filter(|j| j["id"] == id);
    let j = jobs.next().ok_or(MISSING)?;
    require(jobs.next().is_none(), CORRUPT)?;
    Ok(j)
}
fn owner(j: &Value) -> (Option<String>, &str) {
    let rc = &j["root_caller"];
    (
        policy::normalize_host_id(text(first(&rc["host"], &j["caller_host"]))),
        text(first(&rc["session_id"], &j["caller_session_id"])).trim(),
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Entry {
    Cli,
    Control,
    Flow,
}

/// Created by the adapter, never deserialized from an action. `facts` contains host probes,
/// caller/parent identity and authorized worktree evidence, not command-line overrides.
pub struct Scope {
    pub entry: Entry,
    pub config: policy::EffectiveConfig,
    pub facts: Value,
    home: PathBuf,
    root: PathBuf,
    dir: PathBuf,
    at: String,
}
impl Scope {
    pub fn new(home: &Path, root: &Path, at: &str, facts: Value) -> StoreResult<Self> {
        require(
            root.is_dir() && time::epoch(&json!(at)).is_some_and(|t| t >= 0) && facts.is_object(),
            INVALID,
        )?;
        let dir = workspace::workspace_trajectory_dir(home, root)?;
        let config = policy::load_effective_config(
            &policy::ConfigPaths::new(home, Some(home), None),
            Some(root),
            true,
        )?;
        Ok(Self {
            entry: Entry::Cli,
            config,
            facts,
            home: home.into(),
            root: root.into(),
            dir,
            at: at.into(),
        })
    }
    fn trajectory(&self) -> StoreResult<&str> {
        self.dir.file_name().and_then(|s| s.to_str()).ok_or(INVALID)
    }
    fn read(&self) -> StoreResult<Value> {
        require(
            !self.dir.is_symlink()
                && !self.dir.join("state.json").is_symlink()
                && !self.dir.join("jobs").is_symlink(),
            DENIED,
        )?;
        let state = state::load_state(&self.dir)?;
        if !state["workspace_root"].is_null() {
            require(
                same_dir(Path::new(text(&state["workspace_root"])), &self.root),
                STALE,
            )?;
        }
        Ok(state)
    }
    fn authorize(&self, job: &Value) -> StoreResult<()> {
        if self.entry == Entry::Control {
            let (host, session) = owner(job);
            let requested = policy::normalize_host_id(text(&self.facts["host"]));
            let sid = text(&self.facts["sessionId"]);
            let host_visible = match requested.as_deref() {
                None => true,
                Some(req) => match host.as_deref() {
                    None | Some("cli") => true,
                    Some(owner_host) => owner_host == req,
                },
            };
            let session_visible = if sid.is_empty() {
                self.facts["global"] == true
            } else {
                sid == session
            };
            require(host_visible && session_visible, DENIED)?;
        }
        Ok(())
    }
}
fn same_dir(a: &Path, b: &Path) -> bool {
    a.is_absolute()
        && b.is_absolute()
        && a.is_dir()
        && a.canonicalize()
            .is_ok_and(|x| b.canonicalize().is_ok_and(|y| x == y))
}

/// Recompute the board selection from the original state bytes. Object order inside
/// worker identities, verification and callbacks is significant to JS JSON.stringify.
fn selection(s: &Scope, j: &Value) -> StoreResult<Value> {
    let bytes = fs::read(s.dir.join("state.json")).map_err(|_| STALE)?;
    let (raw, order) = order::Order::parse(&bytes).map_err(|_| CORRUPT)?;
    let i = list(&raw["jobs"])
        .iter()
        .position(|v| v["id"] == j["id"])
        .ok_or(STALE)?;
    require(state::decode_state(&bytes)?["jobs"][i] == *j, STALE)?;
    let job = &raw["jobs"][i];
    let mut wire = json!({"callback_receipts":[]});
    let fragment = |v: &Value, path: &str| {
        serde_json::to_string(&order::Wire(v, &order, path)).map_err(|_| CORRUPT)
    };
    for (key, v) in job.as_object().ok_or(CORRUPT)? {
        if key == "callback_receipts" {
            for (n, row) in list(v).iter().enumerate() {
                let part = fragment(row, &format!("jobs.{i}.{key}.{n}"))?;
                wire[key].as_array_mut().ok_or(CORRUPT)?.push(part.into());
            }
        } else if v.is_object() || v.is_array() {
            wire[key] = fragment(v, &format!("jobs.{i}.{key}"))?.into();
        }
    }
    let mut board = BoardIndex::default();
    let q = json!({"trajectory":s.trajectory()?,"workspace":s.root,"now":s.at,"entries":[{"job":job,"wire":wire}]});
    let card = &board.query(&q).map_err(error)?["jobs"][0];
    require(card["recovery"]["revision"].is_string(), STALE)?;
    Ok(
        json!({"id":j["id"],"trajectoryId":s.trajectory()?,"executionId":card["execution_id"],"recoveryRevision":card["recovery"]["revision"]}),
    )
}
pub fn recovery_selection(s: &Scope, id: &str) -> StoreResult<Value> {
    let state = s.read()?;
    let j = lookup(&state, id)?;
    s.authorize(j)?;
    selection(s, j)
}
