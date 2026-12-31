use super::{Command, Sender, dir_key, frame, home, now};
use axum::body::Bytes;
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime},
};

type Identity = (Option<SystemTime>, u64, u64);

fn identity(path: &Path) -> Option<Identity> {
    let meta = fs::metadata(path).ok().filter(|m| m.is_dir())?;
    #[cfg(unix)]
    let (dev, ino) = {
        use std::os::unix::fs::MetadataExt;
        (meta.dev(), meta.ino())
    };
    #[cfg(not(unix))]
    let (dev, ino) = (0, 0);
    Some((meta.created().ok(), dev, ino))
}

fn job_id(file: &str) -> Option<&str> {
    let id = file.split('.').next()?;
    let (target, suffix) = id.split_once('-')?;
    (!target.is_empty()
        && target.bytes().all(|c| c.is_ascii_lowercase())
        && !suffix.is_empty()
        && suffix
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c)))
    .then_some(id)
}

struct Batch {
    first: Instant,
    deadline: Instant,
    file: String,
    ids: Vec<String>,
    timeline: bool,
}

impl Batch {
    fn new(at: Instant) -> Self {
        Self {
            first: at,
            deadline: at,
            file: "state".into(),
            ids: vec![],
            timeline: true,
        }
    }

    fn add(&mut self, at: Instant, file: &str, jobs: bool) {
        self.deadline =
            (at + Duration::from_millis(120)).min(self.first + Duration::from_millis(300));
        if !file.is_empty() {
            self.file = file.into();
        }
        let id = job_id(file).filter(|_| jobs);
        self.timeline &= id.is_some() && file.ends_with(".events.jsonl");
        if let Some(id) = id
            && !self.ids.iter().any(|s| s == id)
        {
            self.ids.push(id.into());
        }
    }

    fn frame(self) -> Bytes {
        let mut data = json!({"type":"board_changed", "file":self.file, "ts":now()});
        if self.timeline {
            data["timelineOnly"] = true.into();
        }
        if self.ids.len() == 1 {
            data["jobId"] = self.ids[0].clone().into();
        }
        if !self.ids.is_empty() {
            data["jobIds"] = self.ids.into();
        }
        frame("board_changed", data)
    }
}

pub(super) struct Registry {
    sender: Weak<Sender>,
    overflow: Arc<AtomicBool>,
    watcher: Option<RecommendedWatcher>,
    support: [PathBuf; 2],
    watched: HashMap<PathBuf, Identity>,
    released: HashMap<PathBuf, Identity>,
    pending: HashMap<PathBuf, Batch>,
    refresh: Option<Instant>,
    retry: Option<Instant>,
}

impl Registry {
    pub(super) fn new(sender: Weak<Sender>) -> Self {
        Self {
            sender,
            overflow: Arc::default(),
            watcher: None,
            support: ["trajectories", "repo-index"].map(|dir| dir_key(&home().join(dir))),
            watched: HashMap::new(),
            released: HashMap::new(),
            pending: HashMap::new(),
            refresh: None,
            retry: None,
        }
    }

    fn unwatch(&mut self, path: &Path) {
        self.pending.remove(path);
        if self.watched.remove(path).is_some()
            && let Some(watcher) = &mut self.watcher
        {
            let _ = watcher.unwatch(path);
        }
    }

    pub(super) fn release(&mut self, dir: PathBuf) {
        if self.watcher.is_none() {
            return;
        }
        self.unwatch(&dir.join("jobs"));
        self.unwatch(&dir);
        if let Some(id) = identity(&dir) {
            self.released.insert(dir, id);
            self.retry = Some(Instant::now() + Duration::from_millis(250));
        }
    }

    pub(super) fn restore(&mut self, dir: &Path) {
        self.released.remove(dir);
    }

    fn ensure(&mut self, path: &Path) -> bool {
        let Some(id) = identity(path) else {
            self.unwatch(path);
            return false;
        };
        if self.watched.get(path) == Some(&id) {
            return false;
        }
        self.unwatch(path);
        if let Some(watcher) = &mut self.watcher
            && watcher.watch(path, RecursiveMode::NonRecursive).is_ok()
        {
            self.watched.insert(path.to_owned(), id);
            return true;
        }
        false
    }

    pub(super) fn sync<'a>(&mut self, dirs: impl Iterator<Item = &'a PathBuf>) -> Vec<PathBuf> {
        let roots: HashSet<_> = dirs.map(PathBuf::as_path).collect();
        if roots.is_empty() {
            *self = Self::new(self.sender.clone());
            return vec![];
        }
        if self.watcher.is_none() {
            let sender = self.sender.clone();
            let overflow = self.overflow.clone();
            self.watcher = notify::recommended_watcher(move |event: notify::Result<Event>| {
                if event.as_ref().is_ok_and(|e| e.kind.is_access()) {
                    return;
                }
                // Never block notify callbacks while another thread waits on unwatch().
                if let Some(tx) = sender.upgrade()
                    && tx.try_send(Command::File(event)).is_err()
                {
                    overflow.store(true, Ordering::Release);
                }
            })
            .ok();
        }
        let stale: Vec<_> = self
            .watched
            .keys()
            .filter(|path| {
                let root = if path.ends_with("jobs") {
                    path.parent().unwrap_or(path)
                } else {
                    path.as_path()
                };
                !self.support.contains(path) && !roots.contains(root)
            })
            .cloned()
            .collect();
        for path in stale {
            self.unwatch(&path);
        }
        let mut missing = false;
        for path in self.support.clone() {
            if !path.is_dir() {
                let _ = fs::create_dir_all(&path);
            }
            self.ensure(&path);
            missing |= !self.watched.contains_key(&path);
        }
        self.released.retain(|p, id| identity(p) == Some(*id));
        let mut added = vec![];
        for dir in roots {
            if !self.released.contains_key(dir) {
                let root = self.ensure(dir);
                let jobs = self.ensure(&dir.join("jobs"));
                if root || jobs {
                    added.push(dir.to_owned());
                }
            }
            missing |= !self.watched.contains_key(dir);
        }
        // FSEvents can lose the first mkdir before a newly registered watch takes effect.
        self.retry = missing.then(|| Instant::now() + Duration::from_millis(250));
        added
    }

    pub(super) fn handle(&mut self, event: notify::Result<Event>) -> bool {
        if self.watcher.is_none() {
            return false;
        }
        let at = Instant::now();
        let Ok(event) = event else {
            // A platform watcher may have dropped the OS subscription on failure.
            self.watcher = None;
            self.watched.clear();
            self.refresh = Some(at);
            return true;
        };
        if self.overflow.swap(false, Ordering::AcqRel) || event.need_rescan() {
            self.refresh = Some(at);
            return true;
        }
        for path in event.paths {
            let Some(parent) = path.parent() else {
                continue;
            };
            if event.kind.is_remove() && self.support.iter().any(|dir| dir == parent) {
                // NTFS can preserve a deleted directory's creation time on immediate recreation.
                let key = dir_key(&path);
                self.released.remove(&key);
                self.unwatch(&key);
            }
            if self.support.iter().any(|p| p == parent || *p == path) {
                self.refresh.get_or_insert(at + Duration::from_millis(200));
                continue;
            }
            if !self.watched.contains_key(parent) {
                continue;
            }
            let name = path
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or_default();
            let jobs = parent.ends_with("jobs");
            if name.contains(".tmp-") || (jobs && name == "jobs") {
                continue;
            }
            // Windows also reports directory metadata when the jobs watch opens or
            // a child changes. Only a new or lost watch needs a full board refresh.
            if !jobs && name == "jobs" && !self.ensure(&path) && self.watched.contains_key(&path) {
                continue;
            }
            self.pending
                .entry(parent.to_owned())
                .or_insert_with(|| Batch::new(at))
                .add(at, name, jobs);
        }
        false
    }

    pub(super) fn deadline(&self) -> Option<Instant> {
        self.pending
            .values()
            .map(|batch| batch.deadline)
            .chain(self.refresh)
            .chain(self.retry)
            .min()
    }

    pub(super) fn refresh_due(&mut self, now: Instant) -> bool {
        self.refresh.take_if(|at| *at <= now).is_some()
    }

    pub(super) fn retry_due(&self, now: Instant) -> bool {
        self.retry.is_some_and(|at| at <= now)
    }

    pub(super) fn flush(&mut self, now: Instant) -> Vec<(PathBuf, Bytes)> {
        self.pending
            .extract_if(|_, batch| batch.deadline <= now)
            .map(|(mut path, batch)| {
                if path.ends_with("jobs") {
                    path.pop();
                }
                (path, batch.frame())
            })
            .collect()
    }
}
