use super::{DEFAULT_MAX_ITEMS, TimelineDelta, TimelineOutput, TimelineState, consume_line};
use std::collections::VecDeque;
use std::fs::{File, Metadata};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

const CHUNK: usize = 64 * 1024;
const LIMIT: usize = 8;

static NEXT_VERSION: AtomicU64 = AtomicU64::new(1);
static PROCESS_CACHE: LazyLock<Mutex<TimelineCache>> =
    LazyLock::new(|| Mutex::new(TimelineCache::default()));

fn next_version() -> u64 {
    NEXT_VERSION.fetch_add(1, Ordering::Relaxed)
}

#[cfg(not(unix))]
const HEAD_PREFIX: usize = 512;

struct Stamp {
    size: u64,
    modified: SystemTime,
    #[cfg(unix)]
    identity: (u64, u64),
    #[cfg(unix)]
    changed: (i64, i64),
    #[cfg(not(unix))]
    created: Option<SystemTime>,
    #[cfg(not(unix))]
    head_len: usize,
    #[cfg(not(unix))]
    head: [u8; HEAD_PREFIX],
    #[cfg(not(unix))]
    fingerprint: u64,
}

impl Stamp {
    fn new(meta: &Metadata, _file: &mut File) -> io::Result<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        // Stable Rust on Windows exposes creation/write FILETIMEs but not
        // file_index/change_time. Sample both ends without caching raw content,
        // and keep a small head prefix so NTFS creation-time tunneling on
        // rename+create rotation still invalidates append resumption.
        #[cfg(not(unix))]
        let (head_len, head, fingerprint) = {
            use std::hash::{DefaultHasher, Hasher};
            let mut h = DefaultHasher::new();
            let mut bytes = [0; 2048];
            let n = meta.len().min(2048) as usize;
            _file.read_exact(&mut bytes[..n])?;
            let head_len = n.min(HEAD_PREFIX);
            let mut head = [0; HEAD_PREFIX];
            head[..head_len].copy_from_slice(&bytes[..head_len]);
            h.write(&bytes[..n]);
            if meta.len() > 2048 {
                _file.seek(SeekFrom::Start(meta.len() - 2048))?;
                _file.read_exact(&mut bytes)?;
                h.write(&bytes);
            }
            (head_len, head, h.finish())
        };
        Ok(Self {
            size: meta.len(),
            modified: meta.modified()?,
            #[cfg(unix)]
            identity: (meta.dev(), meta.ino()),
            #[cfg(unix)]
            changed: (meta.ctime(), meta.ctime_nsec()),
            #[cfg(not(unix))]
            created: meta.created().ok(),
            #[cfg(not(unix))]
            head_len,
            #[cfg(not(unix))]
            head,
            #[cfg(not(unix))]
            fingerprint,
        })
    }
    fn resumes(&self, prior: &Self) -> bool {
        #[cfg(unix)]
        let (same, changed) = (
            self.identity == prior.identity,
            self.changed != prior.changed,
        );
        #[cfg(not(unix))]
        // Verify head prefix across growth so NTFS creation-time tunneling on
        // rename+create rotation does not masquerade as an append.
        let (same, changed) = (
            self.created == prior.created
                && self.head_len >= prior.head_len
                && self.head[..prior.head_len] == prior.head[..prior.head_len],
            self.fingerprint != prior.fingerprint,
        );
        same && (self.size > prior.size
            || self.size == prior.size && !changed && self.modified == prior.modified)
    }
}

struct Entry {
    path: String,
    stamp: Stamp,
    state: TimelineState,
    version: u64,
}

/// Eight independent `(path, max_items)` entries, least-recently used first.
#[derive(Default)]
pub struct TimelineCache {
    entries: VecDeque<Box<Entry>>,
}

impl TimelineCache {
    pub fn new() -> Self {
        Self::default()
    }
    fn take(&mut self, path: &str, cap: usize) -> Option<Box<Entry>> {
        let pos = self
            .entries
            .iter()
            .position(|e| e.path == path && e.state.max_items == cap)?;
        self.entries.remove(pos)
    }
    fn remember(&mut self, entry: Box<Entry>) {
        if self.entries.len() == LIMIT {
            self.entries.pop_front();
        }
        self.entries.push_back(entry);
    }
}

fn consume(reader: impl Read, size: u64, state: &mut TimelineState) -> io::Result<()> {
    let remaining = size.saturating_sub(state.offset);
    if remaining == 0 {
        return Ok(());
    }
    let cap = (remaining as usize).min(CHUNK);
    let mut reader = BufReader::with_capacity(cap, reader.take(remaining));
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = reader.read_until(b'\n', &mut line)?;
        if line.last() != Some(&b'\n') {
            if reader.get_ref().limit() != 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            return Ok(());
        }
        consume_line(&line, state);
        state.offset += n as u64;
    }
}

fn read(
    cache: &mut TimelineCache,
    path: &str,
    cap: usize,
    requested: u64,
) -> io::Result<TimelineOutput> {
    // Take ownership before opening. Any error, even after a successful first
    // chunk, drops the partially updated entry rather than publishing it.
    let cached = if requested == 0 {
        cache.take(path, cap)
    } else {
        None
    };
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    let size = meta.len();
    if requested > 0 {
        let mut state = TimelineState::new(cap);
        state.partial = true;
        state.offset = requested;
        if requested < size {
            file.seek(SeekFrom::Start(requested))?;
            consume(file, size, &mut state)?;
        }
        return Ok(state.snapshot());
    }
    let stamp = Stamp::new(&meta, &mut file)?;
    let entry = if let Some(mut entry) = cached.filter(|e| stamp.resumes(&e.stamp)) {
        entry.stamp = stamp;
        entry
    } else {
        Box::new(Entry {
            path: path.to_owned(),
            stamp,
            state: TimelineState::new(cap),
            version: next_version(),
        })
    };
    if entry.state.offset < size {
        file.seek(SeekFrom::Start(entry.state.offset))?;
    }
    refresh(cache, entry, file)
}

fn read_delta(
    cache: &mut TimelineCache,
    path: &str,
    cap: usize,
    known_version: u64,
) -> io::Result<TimelineDelta> {
    let cached = cache.take(path, cap);
    let mut file = File::open(path)?;
    let meta = file.metadata()?;
    let size = meta.len();
    let stamp = Stamp::new(&meta, &mut file)?;
    let (mut entry, resumed) = if let Some(mut entry) = cached.filter(|e| stamp.resumes(&e.stamp)) {
        entry.stamp = stamp;
        (entry, true)
    } else {
        (
            Box::new(Entry {
                path: path.to_owned(),
                stamp,
                state: TimelineState::new(cap),
                version: next_version(),
            }),
            false,
        )
    };
    let can_diff = resumed && known_version != 0 && entry.version == known_version;
    if can_diff && entry.state.offset >= size {
        let version = entry.version;
        cache.remember(entry);
        return Ok(TimelineDelta::Unchanged {
            evidence_version: version,
        });
    }
    let prev_offset = entry.state.offset;
    let prev_head_seq = entry.state.head_seq();
    let prev_len = entry.state.items.len();
    let prev_tel_sig = entry.state.telemetry_sig();
    let next_ver = if resumed {
        next_version()
    } else {
        entry.version
    };
    entry.state.current_rev = next_ver;
    if entry.state.offset < size {
        file.seek(SeekFrom::Start(entry.state.offset))?;
        consume(file, size, &mut entry.state)?;
    }
    let delta = if can_diff && entry.state.offset == prev_offset {
        TimelineDelta::Unchanged {
            evidence_version: entry.version,
        }
    } else if can_diff {
        entry.version = next_ver;
        entry
            .state
            .snapshot_delta(prev_head_seq, prev_len, prev_tel_sig, next_ver)
    } else {
        entry.version = next_ver;
        TimelineDelta::Full {
            evidence_version: next_ver,
            result: entry.state.snapshot(),
        }
    };
    cache.remember(entry);
    Ok(delta)
}

fn refresh(
    cache: &mut TimelineCache,
    mut entry: Box<Entry>,
    reader: impl Read,
) -> io::Result<TimelineOutput> {
    let prev_offset = entry.state.offset;
    let next_ver = next_version();
    entry.state.current_rev = next_ver;
    consume(reader, entry.stamp.size, &mut entry.state)?;
    if entry.state.offset != prev_offset {
        entry.version = next_ver;
    }
    let output = entry.state.snapshot();
    cache.remember(entry);
    Ok(output)
}

/// Read using a caller-owned LRU. An unreadable file produces the empty shape.
pub fn read_job_event_timeline_in_cache(
    cache: &mut TimelineCache,
    events_file: Option<&str>,
    max_items: Option<usize>,
    byte_offset: Option<u64>,
) -> TimelineOutput {
    let Some(path) = events_file.filter(|p| !p.is_empty()) else {
        return TimelineOutput::default();
    };
    let cap = max_items.filter(|&v| v > 0).unwrap_or(DEFAULT_MAX_ITEMS);
    read(cache, path, cap, byte_offset.unwrap_or(0)).unwrap_or_default()
}

/// Read using the process cache, returning an unchanged/patch/full wire delta when possible.
pub fn read_job_event_timeline_delta(
    events_file: Option<&str>,
    max_items: Option<usize>,
    known_version: u64,
) -> TimelineDelta {
    let Some(path) = events_file.filter(|p| !p.is_empty()) else {
        return TimelineDelta::Full {
            evidence_version: 0,
            result: TimelineOutput::default(),
        };
    };
    let cap = max_items.filter(|&v| v > 0).unwrap_or(DEFAULT_MAX_ITEMS);
    let mut cache = PROCESS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    read_delta(&mut cache, path, cap, known_version).unwrap_or_else(|_| TimelineDelta::Full {
        evidence_version: 0,
        result: TimelineOutput::default(),
    })
}

/// Read using the process cache, or an isolated delta for a nonzero offset.
pub fn read_job_event_timeline(
    events_file: Option<&str>,
    max_items: Option<usize>,
    byte_offset: Option<u64>,
) -> TimelineOutput {
    if byte_offset.unwrap_or_default() > 0 {
        return read_job_event_timeline_in_cache(
            &mut TimelineCache::new(),
            events_file,
            max_items,
            byte_offset,
        );
    }
    let mut cache = PROCESS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    read_job_event_timeline_in_cache(&mut cache, events_file, max_items, byte_offset)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_reads_and_midstream_failure() {
        struct Interrupted;
        impl Read for Interrupted {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("read failed"))
            }
        }
        let mut cache = TimelineCache::new();
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
        let original = read(&mut cache, path, 1, 0).unwrap();
        let mut entry = cache.take(path, 1).unwrap();
        entry.stamp.size += CHUNK as u64 * 2;
        let line = b"{\"type\":\"thinking\"}\n";
        let result = refresh(&mut cache, entry, line.as_slice().chain(Interrupted));
        assert!(result.is_err());
        assert!(cache.entries.is_empty());
        assert_eq!(read(&mut cache, path, 1, 0).unwrap(), original);
        assert!(consume(io::empty(), 1, &mut TimelineState::default()).is_err());
    }

    #[test]
    fn lru_hits_promote_but_suffixes_do_not() {
        let mut cache = TimelineCache::new();
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/Cargo.toml");
        for cap in (1..=8).chain([1, 9]) {
            read(&mut cache, path, cap, 0).unwrap();
        }
        read(&mut cache, path, 3, 1).unwrap();
        assert_eq!(
            cache
                .entries
                .iter()
                .map(|e| e.state.max_items)
                .collect::<Vec<_>>(),
            [3, 4, 5, 6, 7, 8, 1, 9]
        );
    }
}
