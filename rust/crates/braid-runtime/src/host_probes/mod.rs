//! Pure-Rust read-only host probes (AGY SQLite protobuf, Codex state DB & rollout, DSH titles, deleted-session sync).

mod agy_db;
mod codex_rollout;
mod sessions;
pub mod sqlite;
mod sync;

pub use agy_db::read_agy_session_telemetry;
pub use codex_rollout::read_codex_rollout_telemetry;
pub use sessions::*;
pub use sync::*;

use serde_json::{Value, json};
use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

/// Reference to a caller/root host session extracted from job metadata.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionRef {
    pub host: Option<String>,
    pub session_id: String,
    pub title_snapshot: Option<String>,
}

/// Resolved title and provenance for one host session.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedSession {
    pub title: Option<String>,
    pub source: String,
    pub host: Option<String>,
    pub session_id: String,
    pub has_title: bool,
}

/// Result map returned by [`resolve_host_sessions`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResolvedSessions {
    pub by_key: BTreeMap<String, ResolvedSession>,
    pub flat: BTreeMap<String, String>,
}

/// Options for [`resolve_host_sessions`].
#[derive(Debug, Clone, Default)]
pub struct ResolveSessionsOpts {
    pub live_titles: BTreeMap<String, String>,
    pub dsh_home: Option<PathBuf>,
    pub agy_dir: Option<PathBuf>,
    pub codex_home: Option<PathBuf>,
    pub fresh: bool,
    pub current_host: Option<String>,
}

type Stamp = (SystemTime, u64);

fn stamp(path: &Path) -> std::io::Result<Stamp> {
    let meta = fs::metadata(path)?;
    if !meta.is_file() {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    Ok((meta.modified()?, meta.len()))
}

fn default_dir(var: &str, relative: &str) -> Option<PathBuf> {
    std::env::var_os(var)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::home_dir().map(|home| home.join(relative)))
}

// Keep I/O outside the lock: independent board polls need not wait for a slow host.
struct Cache<K, V>(Mutex<VecDeque<(K, V)>>);

impl<K: Eq, V: Clone> Cache<K, V> {
    const fn new() -> Self {
        Self(Mutex::new(VecDeque::new()))
    }

    fn get(&self, key: &K) -> Option<V> {
        let mut entries = self.0.lock().ok()?;
        let i = entries.iter().position(|(k, _)| k == key)?;
        let entry = entries.remove(i)?;
        let value = entry.1.clone();
        entries.push_back(entry);
        Some(value)
    }

    fn put(&self, key: K, value: V) {
        if let Ok(mut entries) = self.0.lock() {
            entries.retain(|(k, _)| k != &key);
            entries.push_back((key, value));
            if entries.len() > 64 {
                entries.pop_front();
            }
        }
    }
}

const STEP_LIMIT: usize = 60;

fn number(n: f64) -> Value {
    if n.fract() == 0. && n.abs() < i64::MAX as f64 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

fn tenths(n: f64) -> Value {
    number((n * 10.).round() / 10.)
}

fn step_metrics(input: i64, cached: i64, output: i64, duration: Option<f64>) -> Value {
    let hit = (input > 0).then(|| tenths((cached as f64 / input as f64 * 100.).min(100.)));
    let rate = duration
        .filter(|&ms| ms > 0.)
        .map(|ms| tenths(output as f64 / (ms / 1000.)));
    json!({"input_tokens":input,"cached_tokens":cached,"output_tokens":output,
        "cache_hit_pct":hit,"duration_ms":duration.map(number),"tok_per_s":rate})
}

fn speed(steps: &[Value]) -> Value {
    let rates: Vec<_> = steps
        .iter()
        .filter_map(|s| s["tok_per_s"].as_f64())
        .collect();
    let avg = (!rates.is_empty()).then(|| tenths(rates.iter().sum::<f64>() / rates.len() as f64));
    json!({"avg_tps":avg,"peak_tps":rates.iter().copied().reduce(f64::max).map(number),
        "latest_tps":rates.last().copied().map(number)})
}

fn resolve_codex_home(home: Option<&Path>) -> Option<PathBuf> {
    home.filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_owned)
        .or_else(|| default_dir("CODEX_HOME", ".codex"))
}
