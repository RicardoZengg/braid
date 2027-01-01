use super::{
    CHANGED, CHOOSE, check_paths, core_error, host_probes, jobs, paths, projection, text, visible,
    workspace,
};
use braid_core::reader::state;
use host_probes::{ResolveSessionsOpts, SessionRef, sqlite};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

pub(super) struct Scope {
    pub root: Option<PathBuf>,
    pub dir: PathBuf,
    pub jobs: Vec<Value>,
    pub raw: String,
}

impl Scope {
    pub fn id(&self) -> &str {
        self.dir.file_name().and_then(|s| s.to_str()).unwrap_or("")
    }

    pub fn global(id: &str) -> Result<Self, String> {
        if id.is_empty() {
            return Err(CHOOSE.into());
        }
        let dir = paths().home.join("trajectories").join(id);
        if id.len() > 161
            || !id.as_bytes()[0].is_ascii_alphanumeric()
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            || !dir.join("state.json").is_file()
        {
            return Err("Unknown or invalid trajectoryId.".into());
        }
        Self::load(dir, None)
    }

    pub fn load(dir: PathBuf, pinned: Option<PathBuf>) -> Result<Self, String> {
        if dir.is_symlink() || dir.join("state.json").is_symlink() || dir.join("jobs").is_symlink()
        {
            return Err("Invalid trajectory path".into());
        }
        // Use the same validated snapshot and original JS key order as dispatch::recovery_selection.
        let raw = match fs::read_to_string(dir.join("state.json")) {
            Ok(data) => data,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound && pinned.is_some() => {
                "{\"jobs\":[]}".into()
            }
            Err(_) => return Err("Could not read trajectory state.".into()),
        };
        state::decode_state(raw.as_bytes()).map_err(core_error)?;
        let mut data: Value = serde_json::from_str(&raw).map_err(|_| "corrupt_state")?;
        let jobs = data["jobs"]
            .as_array_mut()
            .ok_or("corrupt_state")
            .map(std::mem::take)?;
        let mut seen = HashSet::new();
        for job in &jobs {
            if !seen.insert(text(&job["id"])) {
                return Err("corrupt_state".into());
            }
            check_paths(job, &dir)?;
        }
        let saved = Path::new(text(&data["workspace_root"]).trim());
        if pinned.is_some()
            && !saved.as_os_str().is_empty()
            && (!saved.is_absolute()
                || workspace::workspace_trajectory_dir(&paths().home, saved).map_err(core_error)?
                    != dir)
        {
            return Err(CHANGED.into());
        }
        let root = pinned
            .or_else(|| saved.is_absolute().then(|| saved.to_owned()))
            .or_else(|| indexed_root(&dir))
            .or_else(|| {
                jobs.iter()
                    .rev()
                    .map(|job| PathBuf::from(text(&job["cwd"])))
                    .find(|p| p.is_absolute())
            });
        Ok(Self {
            root,
            dir,
            jobs,
            raw,
        })
    }

    fn summary(&self) -> Result<Option<Value>, String> {
        let mut counts = json!({"total":0,"running":0,"done":0,"error":0,"canceled":0,"attention":0,"archived":0});
        let mut last = String::new();
        let mut running = false;
        for job in &self.jobs {
            let current = jobs::inspect(job)?;
            running |= current["status"] == "running";
            if !visible(job, None) {
                continue;
            }
            let status = match text(&current["status"]) {
                s @ ("running" | "done" | "attention" | "canceled") => s,
                _ => "error",
            };
            for k in [status, "total", "archived"] {
                if k != "archived" || !job["archived_at"].is_null() {
                    counts[k] = json!(counts[k].as_u64().unwrap_or_default() + 1);
                }
            }
            let stamp = current["finished_at"]
                .as_str()
                .unwrap_or_else(|| text(&current["started_at"]));
            if stamp > last.as_str() {
                last = stamp.to_owned();
            }
        }
        if !self.jobs.is_empty() && counts["total"] == 0 {
            return Ok(None);
        }
        let mut extras: Vec<_> = children(&self.dir)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|s| {
                !matches!(s.as_str(), "state.json" | "state.lock" | "jobs")
                    && !s.starts_with("state.json.tmp-")
                    && !s.starts_with("state.lock.")
            })
            .collect();
        extras.sort();
        let config = extras.iter().any(|name| name == "config.json");
        let blocked = if running {
            Some("has_running_jobs")
        } else if self.jobs.iter().any(|j| {
            matches!(
                text(&j["workflow"]["phase"]),
                "waiting_approval" | "running"
            )
        }) {
            Some("active_workflow")
        } else if !self.jobs.is_empty() {
            Some("not_empty")
        } else if children(&self.dir.join("jobs"))
            .any(|entry| entry.file_name().to_string_lossy().ends_with(".spec.json"))
        {
            Some("launching_job")
        } else {
            None
        };
        let reason = blocked.or_else(|| {
            if config {
                Some("has_config")
            } else {
                (!extras.is_empty()).then_some("has_extra_files")
            }
        });
        let mut row = json!({"id":self.id(),"trajectory_dir":self.dir,"workspace_root":self.root,
            "workspace_exists":self.root.as_deref().map(Path::is_dir),"project":project(self.root.as_deref()),
            "is_active":false,"has_config":config,"extra_files":extras,"can_delete":reason.is_none(),
            "can_delete_with_extras":blocked.is_none(),"delete_block_reason":reason,
            "bytes":bytes(&self.dir),"last_activity_at":(!last.is_empty()).then_some(last)});
        row.as_object_mut()
            .unwrap()
            .append(counts.as_object_mut().unwrap());
        Ok(Some(row))
    }
}

fn children(dir: &Path) -> impl Iterator<Item = fs::DirEntry> {
    fs::read_dir(dir).into_iter().flatten().flatten()
}

fn indexed_root(dir: &Path) -> Option<PathBuf> {
    for file in children(&paths().home.join("repo-index")) {
        if !file.file_type().is_ok_and(|t| t.is_file())
            || file.path().extension().is_none_or(|s| s != "json")
        {
            continue;
        }
        let data = projection::read_json(&file.path());
        for row in data["trajectories"].as_array().into_iter().flatten() {
            let root = Path::new(text(&row["workspace_root"]));
            if Path::new(text(&row["trajectory_dir"])) == dir
                && root.is_absolute()
                && workspace::workspace_trajectory_dir(&paths().home, root)
                    .ok()
                    .as_deref()
                    == Some(dir)
            {
                return Some(root.to_owned());
            }
        }
    }
    None
}

fn bytes(dir: &Path) -> u64 {
    let mut pending = vec![dir.to_owned()];
    let mut total = 0u64;
    while let Some(dir) = pending.pop() {
        for entry in children(&dir) {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() {
                pending.push(entry.path());
            }
        }
    }
    total
}

pub(super) fn project(root: Option<&Path>) -> Value {
    let Some(root) = root else {
        return json!({"key":"__unknown_project__","name":"Workspace","root":null});
    };
    let common = workspace::git_common_dir(root).ok().flatten();
    let anchor = common.as_deref().and_then(Path::parent).unwrap_or(root);
    let mut key = anchor.to_string_lossy().into_owned();
    if cfg!(windows) {
        key = key.to_lowercase();
    }
    let mut name = anchor
        .file_name()
        .unwrap_or(anchor.as_os_str())
        .to_string_lossy();
    if name == "repo"
        && let Some(parent) = anchor
            .parent()
            .and_then(Path::file_name)
            .and_then(|s| s.to_str())
    {
        name = parent.strip_prefix('.').unwrap_or(parent).into();
    }
    json!({"key":key,"name":name,"root":anchor})
}

pub(super) fn list(session: Option<&str>) -> Result<(Vec<Value>, Vec<PathBuf>), String> {
    let mut items = Vec::new();
    for entry in children(&paths().home.join("trajectories")) {
        let dir = entry.path();
        if !entry.file_type().is_ok_and(|ty| ty.is_dir())
            || entry.file_name().to_string_lossy().starts_with('.')
            || !dir.join("state.json").is_file()
        {
            continue;
        }
        let scope = Scope::load(dir, None)?;
        if let Some(summary) = scope.summary()? {
            let matches = session.is_some() && scope.jobs.iter().any(|job| visible(job, session));
            items.push((summary, matches));
        }
    }
    items.sort_by(|(a, _), (b, _)| {
        text(&b["last_activity_at"])
            .cmp(text(&a["last_activity_at"]))
            .then_with(|| text(&a["id"]).cmp(text(&b["id"])))
    });
    let mut roots = Vec::new();
    let mut rows = Vec::new();
    for (summary, matches) in items {
        if matches && summary["workspace_exists"] == true {
            let root = PathBuf::from(text(&summary["workspace_root"]));
            if !roots.contains(&root) {
                roots.push(root);
            }
        }
        rows.push(summary);
    }
    Ok((rows, roots))
}

pub(super) fn get(thread: bool, session: Option<&str>) -> Result<Value, String> {
    if thread && session.is_none() {
        return Ok(json!({"identified":false}));
    }
    let (rows, mut roots) = list(session)?;
    let Some(id) = session else {
        let mut result = json!({"trajectories":rows,"primaryBoard":null});
        if let Some(primary) = rows.iter().find(|r| r["total"] != 0) {
            result["primary"] = primary["id"].clone();
            if let Ok(board) =
                Scope::global(text(&primary["id"])).and_then(|s| projection::query(&s, None, None))
            {
                result["primaryBoard"] = board;
            }
        }
        return Ok(result);
    };
    let workspace = match roots.len() {
        0 => codex_workspace(id),
        1 => roots.first().cloned(),
        _ => None,
    };
    if roots.is_empty() {
        if let Some(root) = &workspace {
            roots.push(root.clone());
        } else {
            for row in rows.iter().filter(|r| r["workspace_exists"] == true) {
                let root = PathBuf::from(text(&row["workspace_root"]));
                if !roots.contains(&root) {
                    roots.push(root);
                }
            }
        }
    }
    let refs = [SessionRef {
        host: Some("codex".into()),
        session_id: id.into(),
        title_snapshot: None,
    }];
    let titles = host_probes::resolve_host_sessions(&refs, &ResolveSessionsOpts::default());
    Ok(
        json!({"identified":true,"sessionId":id,"sessionTitle":titles.flat.get(id),"workspace":workspace,"roots":roots}),
    )
}

fn codex_root(raw: &str) -> Option<PathBuf> {
    let s = raw.trim();
    let cwd = if s
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(r"\\?\UNC\"))
    {
        PathBuf::from(format!(r"\\{}", &s[8..]))
    } else {
        PathBuf::from(s.strip_prefix(r"\\?\").unwrap_or(s))
    };
    if !cwd.is_absolute() || !cwd.is_dir() {
        return None;
    }
    workspace::repo_root(&cwd, None).ok()
}

fn codex_workspace(id: &str) -> Option<PathBuf> {
    if id.is_empty()
        || id.encode_utf16().count() > 256
        || id.contains(['/', '\\', '\0'])
        || id.contains("..")
    {
        return None;
    }
    let home = std::env::var_os("CODEX_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|d| d.join(".codex")))?;
    for file in host_probes::list_codex_state_dbs(&home) {
        let Some(db) = sqlite::read_table(&file, "threads") else {
            continue;
        };
        let col = |k: &str| db.columns.iter().position(|s| s == k);
        let (Some(key), Some(cwd)) = (col("id"), col("cwd")) else {
            continue;
        };
        for row in db.rows {
            if matches!(row.get(key), Some(sqlite::Value::Text(v)) if v == id)
                && let Some(sqlite::Value::Text(s)) = row.get(cwd)
                && let Some(root) = codex_root(s)
            {
                return Some(root);
            }
        }
    }
    let suffix = format!("-{id}.jsonl");
    for name in ["sessions", "archived_sessions"] {
        let mut pending = vec![home.join(name)];
        while let Some(dir) = pending.pop() {
            for entry in children(&dir) {
                let Ok(kind) = entry.file_type() else {
                    continue;
                };
                if kind.is_dir() {
                    pending.push(entry.path());
                    continue;
                }
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if kind.is_file()
                    && name.starts_with("rollout-")
                    && name.ends_with(&suffix)
                    && let Some(root) = rollout_root(&entry.path(), id)
                {
                    return Some(root);
                }
            }
        }
    }
    None
}

fn rollout_root(path: &Path, id: &str) -> Option<PathBuf> {
    let mut head = String::new();
    BufReader::new(fs::File::open(path).ok()?)
        .take(1024 * 1024)
        .read_line(&mut head)
        .ok()?;
    let row: Value = serde_json::from_str(head.trim_start_matches('\u{feff}').trim()).ok()?;
    let field = |k: &str| row["payload"][k].as_str().or_else(|| row[k].as_str());
    if field("id").is_some_and(|s| !s.is_empty() && s != id) {
        return None;
    }
    codex_root(field("cwd")?)
}
