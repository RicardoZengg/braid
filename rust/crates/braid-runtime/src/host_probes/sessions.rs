use super::{
    ResolveSessionsOpts, ResolvedSession, ResolvedSessions, SessionRef, Stamp,
    codex_rollout::find_rollout, default_dir, resolve_codex_home, stamp,
};
use braid_core::reader::policy::normalize_host_id;
use serde_json::Value;
use std::{
    collections::HashMap,
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

pub fn list_codex_state_dbs(home: &Path) -> Vec<PathBuf> {
    fn list(home: &Path) -> io::Result<Vec<PathBuf>> {
        let mut dbs = Vec::new();
        for entry in fs::read_dir(home)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let version = if name == "state.sqlite" {
                0
            } else if let Some(s) = name
                .strip_prefix("state_")
                .and_then(|s| s.strip_suffix(".sqlite"))
                && !s.is_empty()
                && s.bytes().all(|b| b.is_ascii_digit())
            {
                s.parse::<u64>().unwrap_or(u64::MAX)
            } else {
                continue;
            };
            if entry.file_type()?.is_file() {
                dbs.push((version, entry.metadata()?.modified()?, entry.path()));
            }
        }
        dbs.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
        Ok(dbs.into_iter().map(|(_, _, path)| path).collect())
    }
    list(home).unwrap_or_default()
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct RolloutPresence {
    pub exists: bool,
    pub error: bool,
}

/// Deliberately bypass the telemetry lookup cache when absence is used for cleanup.
pub fn has_codex_rollout_file(session_id: &str, home: &Path) -> RolloutPresence {
    for dir in ["sessions", "archived_sessions"] {
        match find_rollout(&home.join(dir), session_id) {
            Ok(Some(_)) => {
                return RolloutPresence {
                    exists: true,
                    error: false,
                };
            }
            Err(_) => {
                return RolloutPresence {
                    exists: false,
                    error: true,
                };
            }
            Ok(None) => {}
        }
    }
    RolloutPresence::default()
}

pub fn is_safe_session_id(raw: &str) -> bool {
    let s = raw.trim();
    (1..=160).contains(&s.len())
        && s != "."
        && !s.contains("..")
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:@-".contains(&b))
}

pub fn is_job_visible_to_host(job: &Value, current_host: Option<&str>) -> bool {
    let Some(scope) = current_host.and_then(normalize_host_id) else {
        return true;
    };
    let host = job["root_caller"]["host"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| job["caller_host"].as_str())
        .and_then(normalize_host_id);
    host.is_none_or(|host| host == "cli" || host == scope)
}

pub fn make_parent_session_key(host: Option<&str>, session_id: &str) -> String {
    match (
        host.and_then(normalize_host_id).as_deref(),
        session_id.trim(),
    ) {
        (Some("cli"), "") => "__cli__".into(),
        (Some(host), "") => format!("__unidentified:{host}__"),
        (Some(host), sid) => format!("{host}:{sid}"),
        (None, "") => "__legacy__".into(),
        (None, sid) => format!("unknown:{sid}"),
    }
}

/// Include the delegated root first, then a distinct immediate caller for nested jobs.
pub fn extract_session_refs_from_jobs(jobs: &[Value]) -> Vec<SessionRef> {
    fn field(v: &Value) -> Option<&str> {
        v.as_str().filter(|s| !s.is_empty())
    }
    let mut refs = Vec::new();
    for job in jobs {
        let root = &job["root_caller"];
        let caller = field(&job["caller_session_id"]);
        let caller_host = field(&job["caller_host"]);
        let caller_title = field(&job["caller_session_title"]);
        let host = field(&root["host"]).or(caller_host);
        let Some(id) = field(&root["session_id"]).or(caller) else {
            continue;
        };
        refs.push(SessionRef {
            host: host.map(str::to_owned),
            session_id: id.to_owned(),
            title_snapshot: field(&root["title_snapshot"])
                .or(caller_title)
                .map(str::to_owned),
        });
        if let Some(nested) = caller.filter(|s| *s != id) {
            refs.push(SessionRef {
                host: caller_host.or(host).map(str::to_owned),
                session_id: nested.to_owned(),
                title_snapshot: caller_title.map(str::to_owned),
            });
        }
    }
    refs
}

fn clean_title(raw: &str) -> Option<String> {
    let clean = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.is_empty() {
        return None;
    }
    let units: Vec<_> = clean.encode_utf16().take(160).collect();
    Some(String::from_utf16_lossy(&units))
}

/// Adjacent protobuf literals can split a UTF-8 character across byte escapes.
pub fn decode_pbtxt_title(text: &str) -> Option<String> {
    let mut src = text.match_indices("title").find_map(|(pos, _)| {
        if text[..pos]
            .chars()
            .next_back()
            .is_some_and(|c| !c.is_whitespace() && !matches!(c, '{' | ','))
        {
            return None;
        }
        text[pos + 5..].trim_start().strip_prefix(':')
    })?;
    let mut bytes = Vec::new();
    loop {
        let mut chars = src.trim_start().chars();
        let Some(quote @ ('\'' | '"')) = chars.next() else {
            break;
        };
        loop {
            let mut ch = chars.next()?;
            if ch == quote {
                break;
            }
            if ch == '\\' {
                ch = chars.next()?;
                if let Some(mut value) = ch.to_digit(8) {
                    for _ in 0..2 {
                        let Some(n) = chars.clone().next().and_then(|c| c.to_digit(8)) else {
                            break;
                        };
                        value = value * 8 + n;
                        chars.next();
                    }
                    bytes.push(value as u8);
                    continue;
                }
                if matches!(ch, 'x' | 'X')
                    && let Some(hex) = chars.as_str().get(..2)
                    && hex.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    bytes.push(u8::from_str_radix(hex, 16).ok()?);
                    chars.nth(1);
                    continue;
                }
                ch = match ch {
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    c => c,
                };
            }
            bytes.extend_from_slice(ch.encode_utf8(&mut [0; 4]).as_bytes());
        }
        src = chars.as_str();
    }
    clean_title(&String::from_utf8_lossy(&bytes))
}

type Titles = HashMap<String, String>;
struct Cached {
    stamp: Stamp,
    at: Instant,
    titles: Arc<Titles>,
}
static FILES: LazyLock<Mutex<HashMap<PathBuf, Cached>>> = LazyLock::new(Mutex::default);

pub fn clear_host_sessions_cache() {
    if let Ok(mut cache) = FILES.lock() {
        cache.clear();
    }
}

fn cached(
    path: PathBuf,
    fresh: bool,
    aggregate: bool,
    parse: impl FnOnce(&str) -> Titles,
) -> Arc<Titles> {
    let Ok(revision) = stamp(&path) else {
        if let Ok(mut cache) = FILES.lock() {
            cache.remove(&path);
        }
        return Arc::default();
    };
    if !fresh
        && let Ok(cache) = FILES.lock()
        && let Some(hit) = cache.get(&path)
        && hit.stamp == revision
        && (!aggregate || hit.at.elapsed() < Duration::from_secs(15))
    {
        return hit.titles.clone();
    }
    let titles = Arc::new(
        fs::read(&path)
            .map(|bytes| parse(&String::from_utf8_lossy(&bytes)))
            .unwrap_or_default(),
    );
    if let Ok(mut cache) = FILES.lock() {
        if cache.len() >= 400 {
            cache.clear();
        }
        cache.insert(
            path,
            Cached {
                stamp: revision,
                at: Instant::now(),
                titles: titles.clone(),
            },
        );
    }
    titles
}

fn dsh_title(record: &Value) -> Option<String> {
    clean_title(record["rows"]["title"]["val"].as_str()?)
}

fn aggregate_titles(raw: &str) -> Titles {
    let Ok(data) = serde_json::from_str::<Value>(raw) else {
        return Titles::new();
    };
    data["tables"]["sessions"]
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(id, record)| Some((id.clone(), dsh_title(record)?)))
        .collect()
}

fn codex_titles(raw: &str) -> Titles {
    raw.lines()
        .filter_map(|line| {
            let row: Value = serde_json::from_str(line).ok()?;
            Some((
                row["id"].as_str()?.to_owned(),
                clean_title(row["thread_name"].as_str()?)?,
            ))
        })
        .collect()
}

struct Probes {
    dsh: Option<PathBuf>,
    agy: Option<PathBuf>,
    codex: Option<PathBuf>,
    aggregate: Option<Arc<Titles>>,
    index: Option<Arc<Titles>>,
    fresh: bool,
}

impl Probes {
    fn title(&mut self, host: &str, sid: &str) -> Option<(String, &'static str)> {
        let fresh = self.fresh;
        match host {
            "dsh" => {
                let root = self.dsh.as_ref()?;
                if is_safe_session_id(sid) {
                    let file = root.join(format!("storages/session_projcache/sessions/{sid}.json"));
                    let single = cached(file, fresh, false, |raw| {
                        serde_json::from_str::<Value>(raw)
                            .ok()
                            .and_then(|v| dsh_title(&v["record"]))
                            .map(|s| (sid.to_owned(), s))
                            .into_iter()
                            .collect()
                    });
                    if let Some(title) = single.get(sid) {
                        return Some((title.clone(), "dsh_projcache"));
                    }
                }
                let map = self.aggregate.get_or_insert_with(|| {
                    cached(
                        root.join("storages/session_projcache.json"),
                        fresh,
                        true,
                        aggregate_titles,
                    )
                });
                Some((map.get(sid)?.clone(), "dsh_projcache_agg"))
            }
            "agy" if is_safe_session_id(sid) => {
                let file = self.agy.as_ref()?.join(format!("annotations/{sid}.pbtxt"));
                let titles = cached(file, fresh, false, |raw| {
                    decode_pbtxt_title(raw)
                        .map(|s| (sid.to_owned(), s))
                        .into_iter()
                        .collect()
                });
                Some((titles.get(sid)?.clone(), "agy_annotation"))
            }
            "codex" => {
                let root = self.codex.as_ref()?;
                let map = self.index.get_or_insert_with(|| {
                    cached(root.join("session_index.jsonl"), fresh, false, codex_titles)
                });
                Some((map.get(sid)?.clone(), "codex_index"))
            }
            _ => None,
        }
    }
}

/// Resolve human-readable titles for host sessions across AGY, Codex, and DSH.
#[must_use]
pub fn resolve_host_sessions(refs: &[SessionRef], opts: &ResolveSessionsOpts) -> ResolvedSessions {
    let mut probes = Probes {
        dsh: opts
            .dsh_home
            .clone()
            .or_else(|| default_dir("DSH_HOME", ".dsh")),
        agy: opts
            .agy_dir
            .clone()
            .or_else(|| default_dir("ANTIGRAVITY_APP_DATA_DIR", ".gemini/antigravity")),
        codex: resolve_codex_home(opts.codex_home.as_deref()),
        aggregate: None,
        index: None,
        fresh: opts.fresh,
    };
    let mut result = ResolvedSessions::default();
    let current = opts.current_host.as_deref().and_then(normalize_host_id);
    let live = |key: &str| clean_title(opts.live_titles.get(key)?);
    for r in refs {
        let sid = r.session_id.trim();
        let key = make_parent_session_key(r.host.as_deref(), sid);
        if sid.is_empty() || result.by_key.get(&key).is_some_and(|s| s.has_title) {
            continue;
        }
        let host = r.host.as_deref().and_then(normalize_host_id);
        let live_host = host.as_ref().or(current.as_ref());
        let live_title = live_host
            .and_then(|h| live(&format!("{h}:{sid}")))
            .or_else(|| live(sid));
        let hosts: &[&str] = match host.as_deref() {
            Some(h) => &[h],
            None => &["dsh", "agy"],
        };
        let (title, source, resolved_host) = if let Some(s) = live_title {
            (Some(s), "live", live_host.cloned())
        } else if let Some((s, source, h)) = hosts.iter().find_map(|&h| {
            let (s, source) = probes.title(h, sid)?;
            Some((s, source, h.to_owned()))
        }) {
            (Some(s), source, Some(h))
        } else if let Some(s) = r.title_snapshot.as_deref().and_then(clean_title) {
            (Some(s), "snapshot", host)
        } else {
            (None, "none", host)
        };
        let resolved_key = make_parent_session_key(resolved_host.as_deref(), sid);
        if let Some(title) = &title {
            result.flat.insert(key.clone(), title.clone());
            result
                .flat
                .entry(resolved_key.clone())
                .or_insert_with(|| title.clone());
            result
                .flat
                .entry(sid.to_owned())
                .or_insert_with(|| title.clone());
        }
        let item = ResolvedSession {
            has_title: title.is_some(),
            title,
            source: source.into(),
            host: resolved_host,
            session_id: sid.into(),
        };
        if resolved_key != key
            && !result
                .by_key
                .get(&resolved_key)
                .is_some_and(|s| s.has_title)
        {
            result.by_key.insert(resolved_key, item.clone());
        }
        result.by_key.insert(key, item);
    }
    result
}
