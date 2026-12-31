use super::{
    has_codex_rollout_file, is_safe_session_id, list_codex_state_dbs, resolve_codex_home, sqlite,
};
use braid_core::{
    reader::{
        policy::{ConfigPaths, load_effective_config, normalize_host_id},
        state::load_state,
        workspace::{Workspace, workspace_trajectory_dir},
    },
    retention::{Engine, FileIds, cleanup::Change, sync_repair::deleted_session},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

fn safe_id(id: &str) -> bool {
    is_safe_session_id(id) && id == id.trim() && id != "__cli__"
}

fn codex_fact(session: &str, home: Option<&Path>) -> Option<Value> {
    if !safe_id(session) {
        return None;
    }
    let root = resolve_codex_home(home)?;
    let paths = list_codex_state_dbs(&root);
    let mut databases = Vec::new();
    let mut stamps = Vec::new();
    let mut populated = false;
    for path in &paths {
        stamps.push(sqlite::db_stamp(path)?);
        let table = sqlite::snapshot(path, "threads", true)?;
        let id = table.columns.iter().position(|s| s == "id")?;
        for row in &table.rows {
            match row.get(id)? {
                sqlite::Value::Text(s) if s != session => {}
                sqlite::Value::Int(n) if n.to_string() != session => {}
                _ => return None,
            }
        }
        let rows = !table.rows.is_empty();
        populated |= rows;
        databases.push(json!({"readable":true,"has_id":true,"has_rows":rows,"contains":false}));
    }
    if !populated {
        return None;
    }
    let rollout = has_codex_rollout_file(session, &root);
    // A migration, checkpoint or append during a slow recursive walk invalidates absence.
    if list_codex_state_dbs(&root) != paths
        || paths
            .iter()
            .zip(stamps)
            .any(|(p, old)| sqlite::db_stamp(p) != Some(old))
    {
        return None;
    }
    Some(
        json!({"databases":databases,"rollout_exists":rollout.exists,"rollout_error":rollout.error}),
    )
}

/// Return true only when Codex state DBs and rollout directories prove `session_id` was deleted.
#[must_use]
pub fn probe_codex_deleted(session_id: &str, codex_home: Option<&Path>) -> bool {
    codex_fact(session_id, codex_home).is_some_and(|f| deleted_session("codex", session_id, &f))
}

fn agy_fact(
    session: &str,
    ls_addr: Option<&str>,
    csrf: Option<&str>,
    timeout: Duration,
) -> Option<Value> {
    if !safe_id(session) || timeout.is_zero() {
        return None;
    }
    let address = ls_addr
        .map(str::to_owned)
        .or_else(|| std::env::var("ANTIGRAVITY_LS_ADDRESS").ok())?;
    let addr = address.trim();
    let token = csrf
        .map(str::to_owned)
        .or_else(|| std::env::var("ANTIGRAVITY_CSRF_TOKEN").ok())?;
    // The LS token is local-only. Never forward it through a redirect or to an arbitrary URL.
    if token.trim().is_empty()
        || !(addr
            .parse::<SocketAddr>()
            .is_ok_and(|a| a.ip().is_loopback())
            || addr
                .strip_prefix("localhost:")
                .is_some_and(|port| port.parse::<u16>().is_ok()))
    {
        return None;
    }
    let url = format!("http://{addr}/product.v1.ConversationService/GetConversation");
    let mut response = crate::delivery::http_agent(timeout)
        .post(url)
        .config()
        .max_redirects(0)
        .build()
        .header("Content-Type", "application/json")
        .header("Connect-Protocol-Version", "1")
        .header("x-antigravity-csrf-token", token.trim())
        .send(json!({"conversationId":session}).to_string().as_bytes())
        .ok()?;
    if response.status().as_u16() != 404 {
        return None;
    }
    let text = response
        .body_mut()
        .with_config()
        .limit(64 * 1024)
        .read_to_string()
        .ok()?;
    let body = if serde_json::from_str::<Value>(&text).is_ok_and(|v| v["code"] == "not_found") {
        "not_found"
    } else {
        text.trim()
    };
    Some(json!({"status":404,"body":body}))
}

/// Return true only when AGY local LS returns 404 `not_found` for `session_id`.
#[must_use]
pub fn probe_agy_deleted(
    session_id: &str,
    ls_addr: Option<&str>,
    csrf: Option<&str>,
    timeout: Duration,
) -> bool {
    agy_fact(session_id, ls_addr, csrf, timeout)
        .is_some_and(|f| deleted_session("agy", session_id, &f))
}

/// The DSH host owns sessionPersistence; it supplies stat/list facts, never job IDs.
pub enum HostProbe<'a> {
    Codex(Option<&'a Path>),
    Agy {
        ls_addr: Option<&'a str>,
        csrf: Option<&'a str>,
        timeout: Duration,
    },
    Dsh(&'a dyn Fn(&str) -> Option<Value>),
}

impl HostProbe<'_> {
    fn host(&self) -> &'static str {
        match self {
            Self::Codex(_) => "codex",
            Self::Agy { .. } => "agy",
            Self::Dsh(_) => "dsh",
        }
    }

    fn fact(&self, id: &str) -> Option<Value> {
        match self {
            Self::Codex(home) => codex_fact(id, *home),
            Self::Agy {
                ls_addr,
                csrf,
                timeout,
            } => agy_fact(id, *ls_addr, *csrf, *timeout),
            Self::Dsh(probe) => probe(id),
        }
    }
}

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
pub enum SyncScope<'a> {
    All,
    Workspace(&'a Path),
    Trajectory(&'a Path),
}

pub struct SyncOptions<'a> {
    pub live_session_ids: &'a [&'a str],
    pub min_interval: Duration,
    pub dry_run: bool,
}

impl Default for SyncOptions<'_> {
    fn default() -> Self {
        Self {
            live_session_ids: &[],
            min_interval: Duration::from_secs(15),
            dry_run: false,
        }
    }
}

#[derive(Default, Debug)]
pub struct SyncReport {
    pub skipped: bool,
    pub throttled: bool,
    pub sessions: Vec<String>,
    pub matched: Vec<String>,
    pub deleted: Vec<String>,
    pub failed_trajectories: Vec<String>,
    pub cleanup_pending: bool,
}

#[derive(Default)]
struct HostScans {
    last: HashMap<Option<PathBuf>, Arc<Mutex<Option<Instant>>>>,
    live: Arc<Mutex<HashMap<String, Instant>>>,
}

type Scans = HashMap<(PathBuf, &'static str), HostScans>;
static SCANS: LazyLock<Mutex<Scans>> = LazyLock::new(Mutex::default);

pub fn clear_host_session_sync_cache() {
    if let Ok(mut scans) = SCANS.lock() {
        scans.clear();
    }
}

fn targets(home: &Path, scope: SyncScope<'_>) -> Vec<PathBuf> {
    match scope {
        SyncScope::All => fs::read_dir(home.join("trajectories"))
            .into_iter()
            .flatten()
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .collect(),
        SyncScope::Workspace(root) => Workspace::open(home, root, None)
            .and_then(|w| w.resolve_family_trajectories())
            .unwrap_or_default()
            .into_iter()
            .map(|t| t.trajectory_dir)
            .collect(),
        SyncScope::Trajectory(dir) => vec![dir.to_owned()],
    }
}

// Check every effective layer before probing. Engine::apply repeats authorization under state.lock.
fn allowed_state(home: &Path, dir: &Path) -> Option<Value> {
    if dir.parent()? != home.join("trajectories")
        || !fs::symlink_metadata(dir).ok()?.is_dir()
        || !fs::symlink_metadata(dir.join("state.json")).ok()?.is_file()
    {
        return None;
    }
    let state = load_state(dir).ok()?;
    let root = Path::new(state["workspace_root"].as_str()?);
    if !root.is_absolute() || !root.is_dir() || workspace_trajectory_dir(home, root).ok()? != dir {
        return None;
    }
    let mut paths = crate::worker::config_paths(None);
    if paths.home != home {
        paths = ConfigPaths::new(root, Some(home), None);
    }
    let config = load_effective_config(&paths, Some(root), true).ok()?;
    if config.config["pruneDeletedHostSessions"] == false
        || config.raw_layers.iter().any(|v| {
            v.get("pruneDeletedHostSessions")
                .is_some_and(|flag| !flag.is_boolean())
        })
    {
        return None;
    }
    Some(state)
}

fn owner<'a>(job: &'a Value, host: &str) -> Option<&'a str> {
    let root = &job["root_caller"];
    let (h, id) = if root.is_null() {
        (&job["caller_host"], &job["caller_session_id"])
    } else {
        (&root["host"], &root["session_id"])
    };
    let id = id.as_str()?.trim();
    (normalize_host_id(h.as_str()?)? == host && safe_id(id)).then_some(id)
}

/// Probe once per root session, then let core reselect and clean only authorized Braid jobs.
/// `home` is the absolute Braid home, and `identities` is the retention engine's file-ID adapter.
#[must_use]
pub fn sync_deleted_host_sessions(
    home: &Path,
    identities: FileIds,
    scope: SyncScope<'_>,
    probe: HostProbe<'_>,
    opts: &SyncOptions<'_>,
) -> SyncReport {
    let host = probe.host();
    let mut report = SyncReport::default();
    let key = match scope {
        SyncScope::All => None,
        SyncScope::Workspace(p) | SyncScope::Trajectory(p) => Some(p.to_owned()),
    };
    let mut scans = SCANS.lock().unwrap_or_else(|e| e.into_inner());
    let host_scans = scans.entry((home.to_owned(), host)).or_default();
    let slot = host_scans.last.entry(key).or_default().clone();
    let live = host_scans.live.clone();
    drop(scans);
    let now = Instant::now();
    {
        let mut known = live.lock().unwrap_or_else(|e| e.into_inner());
        known.retain(|_, at| now.duration_since(*at) < Duration::from_secs(30));
        for id in opts.live_session_ids {
            known.insert((*id).to_owned(), now);
        }
    }
    let Ok(mut last) = slot.try_lock() else {
        report.throttled = true;
        return report;
    };
    if !opts.dry_run && last.is_some_and(|last| now.duration_since(last) < opts.min_interval) {
        report.throttled = true;
        return report;
    }
    if !opts.dry_run {
        *last = Some(now);
    }

    let mut groups = Vec::new();
    let mut sessions = Vec::new();
    let mut seen = HashSet::new();
    for dir in targets(home, scope) {
        let Some(state) = allowed_state(home, &dir) else {
            continue;
        };
        let Some(name) = dir.file_name().and_then(|s| s.to_str()) else {
            continue;
        };
        let mut ids = HashSet::new();
        for job in state["jobs"].as_array().into_iter().flatten() {
            if let Some(id) = owner(job, host)
                && !matches!(job["status"].as_str(), Some("running" | "queued"))
            {
                ids.insert(id.to_owned());
                if seen.insert(id.to_owned()) {
                    sessions.push(id.to_owned());
                }
            }
        }
        groups.push((name.to_owned(), ids));
    }
    report.skipped = groups.is_empty();
    let mut facts = json!({"host":host,"sessions":{}});
    let mut probed = 0;
    for id in sessions {
        if live
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(&id)
        {
            continue;
        }
        if probed == 8 {
            break;
        }
        probed += 1;
        if let Some(fact) = probe.fact(&id).filter(|f| deleted_session(host, &id, f)) {
            facts["sessions"][&id] = fact;
            report.sessions.push(id);
        } else {
            live.lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id, now);
        }
    }
    let engine = Engine::new(home, identities);
    for (name, ids) in groups {
        if !report.sessions.iter().any(|id| ids.contains(id)) {
            continue;
        }
        // A concurrent scan may have observed a live session while the probe was in flight.
        let known = live.lock().unwrap_or_else(|e| e.into_inner());
        facts["live"] = json!(
            report
                .sessions
                .iter()
                .filter(|id| known.contains_key(*id))
                .collect::<Vec<_>>()
        );
        drop(known);
        match engine.apply(&name, &Change::Sync(&facts), opts.dry_run) {
            Ok(result) => {
                report.matched.extend(result.matched_ids);
                report.deleted.extend(result.deleted_ids);
                report.cleanup_pending |= result.cleanup_pending;
            }
            Err(_) => report.failed_trajectories.push(name),
        }
    }
    report
}
