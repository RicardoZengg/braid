use super::{Engine, encode, id, invalid, load, plain_dir, safe_name, same_path, text};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::{Path, PathBuf},
};

#[derive(Debug, Default, Serialize)]
pub struct ArtifactReport {
    pub matched: Vec<PathBuf>,
    pub removed: Vec<PathBuf>,
    pub failed: Vec<Value>,
    pub bookkeeping_failed: bool,
}

fn references(j: &Value) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = [
        "spec_file",
        "events_file",
        "progress_file",
        "result_file",
        "log_file",
    ]
    .iter()
    .filter_map(|k| j[k].as_str())
    .filter(|p| !p.is_empty())
    .map(PathBuf::from)
    .collect();
    if let Some(p) = j["spec_file"].as_str().filter(|p| !p.is_empty()) {
        files.push(format!("{p}.cancel").into());
        if let Some(base) = p.strip_suffix(".spec.json") {
            files.push(format!("{base}.trace.json").into());
        }
    }
    if let Some(p) = j["result_file"].as_str().filter(|p| !p.is_empty()) {
        files.push(format!("{p}.status.json").into());
    }
    if let Some(tasks) = j["workflow"]["tasks"].as_object() {
        files.extend(
            tasks
                .values()
                .filter_map(|t| t["result_ref"].as_str())
                .map(PathBuf::from),
        );
    }
    files
}

fn owns(j: &Value, name: &str) -> bool {
    j["target"] == "flow"
        && name.strip_prefix(id(j)).is_some_and(|s| {
            s.starts_with('-') && s.ends_with(".roster.json")
                || s.starts_with('.') && s.ends_with(".result.json")
        })
}

fn key(name: &str) -> String {
    if cfg!(windows) {
        name.to_lowercase()
    } else {
        name.into()
    }
}

// Stable Rust does not expose Windows file_index/change_time. Deny write/delete sharing
// while collecting the platform lstat and until the last check under the state lock.
pub(super) struct Evidence {
    identity: String,
    #[cfg(windows)]
    _pin: fs::File,
}

#[cfg(unix)]
fn unix_id(meta: &fs::Metadata) -> String {
    use std::os::unix::fs::MetadataExt;
    let ns = |s: i64, n: i64| i128::from(s) * 1_000_000_000 + i128::from(n);
    let birth = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    format!(
        "{}:{}:{birth}:{}:{}:{}",
        meta.dev(),
        meta.ino(),
        ns(meta.mtime(), meta.mtime_nsec()),
        ns(meta.ctime(), meta.ctime_nsec()),
        meta.len()
    )
}

impl Evidence {
    fn valid(&self, path: &Path) -> io::Result<bool> {
        plain_dir(path.parent().unwrap())?;
        let metadata = fs::symlink_metadata(path)?;
        if !metadata.is_file() {
            return Ok(false);
        }
        #[cfg(unix)]
        {
            Ok(self.identity == unix_id(&metadata))
        }
        #[cfg(windows)]
        {
            let pinned = self._pin.metadata()?;
            let mut fields = self.identity.split(':').skip(2);
            let ns = |t: std::time::SystemTime| {
                t.duration_since(std::time::UNIX_EPOCH)
                    .ok()
                    .map(|d| d.as_nanos())
            };
            Ok(pinned.created()? == metadata.created()?
                && pinned.modified()? == metadata.modified()?
                && pinned.len() == metadata.len()
                && fields.next().and_then(|s| s.parse().ok()) == ns(pinned.created()?)
                && fields.next().and_then(|s| s.parse().ok()) == ns(pinned.modified()?)
                && fields.nth(1).and_then(|s| s.parse::<u64>().ok()) == Some(pinned.len()))
        }
        #[cfg(not(any(unix, windows)))]
        Ok(false)
    }
}

impl Engine<'_> {
    fn evidence(&self, files: &[PathBuf]) -> io::Result<Vec<Evidence>> {
        if files.is_empty() {
            return Ok(vec![]);
        }
        #[cfg(windows)]
        let mut pins = {
            use std::os::windows::fs::OpenOptionsExt;
            files
                .iter()
                .map(|p| fs::OpenOptions::new().read(true).share_mode(1).open(p))
                .collect::<io::Result<Vec<_>>>()?
                .into_iter()
        };
        let ids = (self.identities)(files)?;
        if ids.len() != files.len()
            || ids.iter().any(|s| {
                s.split(':').count() != 6 || s.split(':').any(|v| v.parse::<i128>().is_err())
            })
        {
            return Err(invalid("missing_file_identity"));
        }
        Ok(ids
            .into_iter()
            .map(|identity| Evidence {
                identity,
                #[cfg(windows)]
                _pin: pins.next().unwrap(),
            })
            .collect())
    }

    pub(super) fn plan_artifacts(
        &self,
        dir: &Path,
        removed: &[&Value],
    ) -> io::Result<Vec<(Value, Evidence)>> {
        let jobs = dir.join("jobs");
        if removed.is_empty() || !jobs.try_exists()? {
            return Ok(vec![]);
        }
        plain_dir(&jobs)?;
        let mut files = Vec::new();
        let mut owners = HashMap::new();
        let mut names = None;
        for &j in removed {
            let mut refs = references(j);
            if j["target"] == "flow" {
                if names.is_none() {
                    let mut list = fs::read_dir(&jobs)?
                        .map(|e| e.map(|e| e.file_name()))
                        .collect::<io::Result<Vec<_>>>()?;
                    list.sort();
                    names = Some(list);
                }
                refs.extend(
                    names
                        .as_ref()
                        .unwrap()
                        .iter()
                        .filter(|n| n.to_str().is_some_and(|s| owns(j, s)))
                        .map(|n| jobs.join(n)),
                );
            }
            for path in refs {
                let Some(name) = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|s| safe_name(s))
                else {
                    continue;
                };
                if !path.is_absolute()
                    || !path
                        .parent()
                        .is_some_and(|p| p == jobs || same_path(p, &jobs))
                {
                    continue;
                }
                let file = jobs.join(name);
                match fs::symlink_metadata(&file) {
                    Ok(m) if m.is_file() => (),
                    Ok(_) => continue,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    Err(e) => return Err(e),
                }
                if owners.insert(key(name), id(j)).is_none() {
                    files.push(file);
                }
            }
        }
        let evidence = self.evidence(&files)?;
        Ok(files
            .iter()
            .zip(evidence)
            .map(|(path, ev)| {
                let name = path.file_name().unwrap().to_str().unwrap();
                (
                    json!({"id":owners[&key(name)],"name":name,"identity":ev.identity}),
                    ev,
                )
            })
            .collect())
    }

    /// A retry is a fresh operation, never a replay of the paths in a preview.
    pub fn retry_artifacts(&self, name: &str, dry_run: bool) -> io::Result<ArtifactReport> {
        let dir = self.dir(name)?;
        let before = load(&dir)?;
        let pending = &before["pending_artifacts"];
        let Some(plan) = pending.as_array().filter(|p| !p.is_empty()) else {
            return Ok(ArtifactReport::default());
        };
        let jobs = dir.join("jobs");
        let mut files = Vec::new();
        let mut seen = HashSet::new();
        let mut busy = HashSet::new();
        if jobs.try_exists()? {
            plain_dir(&jobs)?;
            for item in plan {
                let n = text(&item["name"]);
                if !safe_name(n) || !seen.insert(key(n)) {
                    continue;
                }
                let file = jobs.join(n);
                match fs::symlink_metadata(&file) {
                    Ok(m) if m.is_file() => files.push(file),
                    Ok(_) => (),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                    Err(_) => {
                        busy.insert(file);
                    }
                }
            }
        }
        // A single sharing violation must not block other independent pending files.
        let mut facts: HashMap<_, _> = match self.evidence(&files) {
            Ok(all) => files.iter().zip(all).collect(),
            Err(_) => files
                .iter()
                .filter_map(|file| match self.evidence(std::slice::from_ref(file)) {
                    Ok(mut one) => Some((file, one.pop().unwrap())),
                    Err(_) => {
                        busy.insert(file.clone());
                        None
                    }
                })
                .collect(),
        };
        let mut settle = |mut state: Value| {
            if state["pending_artifacts"] != *pending {
                return Err(invalid("stale_evidence"));
            }
            let kept = state["jobs"].as_array().unwrap();
            let path_key = |p: &Path| {
                key(&fs::canonicalize(p)
                    .unwrap_or_else(|_| p.to_path_buf())
                    .to_string_lossy())
            };
            let refs: HashSet<_> = kept
                .iter()
                .flat_map(references)
                .map(|p| path_key(&p))
                .collect();
            let ids: HashSet<_> = kept.iter().map(id).collect();
            let flows: Vec<_> = kept.iter().filter(|j| j["target"] == "flow").collect();
            let mut report = ArtifactReport::default();
            for item in plan {
                let n = text(&item["name"]);
                if !safe_name(n)
                    || id(item).is_empty()
                    || ids.contains(id(item))
                    || flows.iter().any(|j| owns(j, n))
                {
                    continue;
                }
                let file = jobs.join(n);
                if refs.contains(&path_key(&file)) {
                    continue;
                }
                if busy.contains(&file) {
                    report.failed.push(item.clone());
                    continue;
                }
                if !facts
                    .get(&file)
                    .is_some_and(|ev| item["identity"] == ev.identity)
                {
                    continue;
                }
                let ev = facts.remove(&file).unwrap();
                match ev.valid(&file) {
                    Ok(true) => (),
                    Ok(false) => continue,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                    Err(_) => {
                        report.failed.push(item.clone());
                        continue;
                    }
                }
                report.matched.push(file.clone());
                if dry_run {
                    continue;
                }
                drop(ev);
                match fs::remove_file(&file) {
                    Ok(()) => report.removed.push(file),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                    Err(_) => report.failed.push(item.clone()),
                }
            }
            if !dry_run && report.failed.len() != plan.len() {
                if report.failed.is_empty() {
                    state.as_object_mut().unwrap().remove("pending_artifacts");
                } else {
                    state["pending_artifacts"] = json!(report.failed);
                }
                report.bookkeeping_failed =
                    (self.publish)(&dir.join("state.json"), &encode(&state)?).is_err();
            }
            Ok(report)
        };
        if dry_run {
            settle(load(&dir)?)
        } else {
            self.locked(name, &dir, settle)
        }
    }
}

pub(super) fn verify(dir: &Path, plan: &[(Value, Evidence)]) -> io::Result<()> {
    for (item, ev) in plan {
        if !ev.valid(&dir.join("jobs").join(text(&item["name"])))? {
            return Err(invalid("stale_evidence"));
        }
    }
    Ok(())
}
