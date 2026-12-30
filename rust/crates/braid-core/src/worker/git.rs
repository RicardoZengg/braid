//! Git evidence for the target delta and verification freshness (src/flow/git-delta.mjs).
use super::ask::capture;
use crate::{process::SpawnSpec, reader::workspace::repo_root};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;
use std::fs;
use std::path::Path;
use std::time::Duration;

// SHA-1 is the legacy status_fingerprint wire format, not an authentication check.
fn sha1(bytes: &[u8]) -> String {
    let mut h = [
        0x67452301_u32,
        0xefcdab89,
        0x98badcfe,
        0x10325476,
        0xc3d2e1f0,
    ];
    let (blocks, rem) = bytes.as_chunks::<64>();
    let mut tail = [0_u8; 128];
    let len = if rem.len() < 56 { 64 } else { 128 };
    tail[..rem.len()].copy_from_slice(rem);
    tail[rem.len()] = 128;
    tail[len - 8..len].copy_from_slice(&(bytes.len() as u64 * 8).to_be_bytes());
    for block in blocks.iter().chain(tail[..len].as_chunks::<64>().0) {
        let mut w = [0; 80];
        for (i, b) in block.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*b);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, word) in w.into_iter().enumerate() {
            let (f, k) = match i {
                0..20 => ((b & c) | (!b & d), 0x5a827999),
                20..40 => (b ^ c ^ d, 0x6ed9eba1),
                40..60 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdc),
                _ => (b ^ c ^ d, 0xca62c1d6),
            };
            let next = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(word);
            [a, b, c, d, e] = [next, a, b.rotate_left(30), c, d];
        }
        for (v, n) in h.iter_mut().zip([a, b, c, d, e]) {
            *v = v.wrapping_add(n);
        }
    }
    let mut hex = String::new();
    for v in h {
        write!(hex, "{v:08x}").unwrap();
    }
    hex
}

fn signature(path: &Path) -> std::io::Result<String> {
    let meta = fs::symlink_metadata(path)?;
    if meta.is_symlink() {
        return Ok(format!("lnk:{}", fs::read_link(path)?.display()));
    }
    #[cfg(unix)]
    let mode = std::os::unix::fs::MetadataExt::mode(&meta);
    #[cfg(windows)]
    let mode = (if meta.is_file() { 0o100000 } else { 0o040000 })
        | if meta.permissions().readonly() {
            0o444
        } else {
            0o666
        };
    if meta.is_file() && meta.len() <= 16 * 1024 * 1024 {
        return Ok(format!("sha1:{mode}:{}", sha1(&fs::read(path)?)));
    }
    let ns = meta
        .modified()?
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    Ok(if meta.is_file() {
        format!("stat:{mode}:{}:{ns}", meta.len())
    } else {
        format!("dir:{mode}:{ns}")
    })
}

fn quote(s: &str) -> String {
    if s.starts_with('\'')
        || s.ends_with('\'')
        || s.contains(|c: char| c.is_whitespace() || c.is_control() || matches!(c, '"' | '\\'))
    {
        serde_json::to_string(s).unwrap()
    } else {
        s.into()
    }
}

type Dirty = BTreeMap<String, (String, String)>;
pub(super) struct Baseline {
    pub head: Option<String>,
    pub dirty: Option<bool>,
    files: Option<Dirty>,
}
impl Baseline {
    pub fn fingerprint(&self) -> String {
        let mut data = self.head.as_deref().unwrap_or("no-head").to_owned();
        if let Some(files) = &self.files {
            for (file, (status, sig)) in files {
                write!(data, "\0{file}:{status}:{sig}").unwrap();
            }
        }
        sha1(data.as_bytes())[..16].to_owned()
    }
}

pub(super) struct Git<'a> {
    pub program: &'a Path,
    pub cwd: &'a Path,
}
impl Git<'_> {
    pub fn read(&self, args: &[&str]) -> Option<String> {
        let mut spec = SpawnSpec::new(self.program);
        spec.cwd = Some(repo_root(self.cwd, None).ok()?);
        spec.args.push("--no-optional-locks".into());
        spec.args.extend(args.iter().map(|s| s.to_string()));
        spec.env_overrides
            .insert("GIT_TERMINAL_PROMPT".into(), "0".into());
        let out = capture(spec, None, Duration::from_secs(30), 64 * 1024 * 1024).ok()?;
        if out.execution.exit_code != Some(0)
            || out.execution.stop.is_some()
            || !out.execution.cleanup.confirmed
        {
            return None;
        }
        Some(
            String::from_utf8_lossy(&out.stdout)
                .trim_end_matches(['\r', '\n'])
                .to_owned(),
        )
    }
    pub fn capture(&self) -> Baseline {
        let head = self.read(&["rev-parse", "--verify", "HEAD"]);
        let files = self
            .read(&["status", "--porcelain=v1", "-z", "-uall"])
            .and_then(|raw| {
                let root = repo_root(self.cwd, None).ok()?;
                let mut files = Dirty::new();
                let mut entries = raw.split_terminator('\0');
                while let Some(entry) = entries.next() {
                    let status = entry.get(..2)?;
                    let file = entry.get(3..)?;
                    if status.contains(['R', 'C']) {
                        entries.next()?;
                    }
                    let sig = signature(&root.join(file)).unwrap_or_else(|_| "missing".into());
                    files.insert(file.into(), (status.into(), sig));
                }
                Some(files)
            });
        Baseline {
            head,
            dirty: files.as_ref().map(|m| !m.is_empty()),
            files,
        }
    }

    pub fn delta(&self, before: &Baseline, after: &Baseline) -> Vec<String> {
        let mut changed = BTreeSet::new();
        if let (Some(a), Some(b)) = (&before.head, &after.head)
            && a != b
            && let Some(raw) = self.read(&["diff", "--name-only", "-z", a, b, "--"])
        {
            changed.extend(raw.split_terminator('\0').map(str::to_owned));
        }
        let mut out = Vec::new();
        if let (Some(a), Some(b)) = (&before.files, &after.files) {
            for (file, (status, sig)) in b {
                match a.get(file) {
                    Some((prior, old)) if prior == status => {
                        if sig != old {
                            changed.insert(file.clone());
                        }
                    }
                    _ => {
                        out.push(format!("{} {}", status.trim(), quote(file)));
                        changed.remove(file);
                    }
                }
            }
            for file in a.keys().filter(|f| !b.contains_key(*f)) {
                out.push(format!("reverted/cleaned {}", quote(file)));
                changed.remove(file);
            }
        }
        out.extend(changed.iter().map(|file| format!("M  {}", quote(file))));
        out
    }
}
