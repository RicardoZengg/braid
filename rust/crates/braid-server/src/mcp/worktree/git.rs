//! Read-only evidence for ordinary Git checkouts. No git subprocesses, filters or hooks.
use flate2::read::ZlibDecoder;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;

fn regular(path: &Path) -> Option<File> {
    if !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    File::open(path).ok()
}

pub(super) fn metadata(path: &Path) -> Option<String> {
    let mut s = String::new();
    regular(path)?.take(16_385).read_to_string(&mut s).ok()?;
    (s.len() <= 16_384).then(|| s.trim().to_owned())
}

fn oid(s: &str) -> Option<String> {
    (matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| s.to_ascii_lowercase())
}

fn reference(common: &Path, name: &str) -> Option<String> {
    if !name.starts_with("refs/")
        || name.contains(['\\', ':'])
        || name.chars().any(char::is_control)
    {
        return None;
    }
    let mut path = common.to_owned();
    for part in name.split('/') {
        if part.is_empty() || part.starts_with('.') || part.ends_with(['.', ' ']) {
            return None;
        }
        path.push(part);
        if path.is_symlink() {
            return None;
        }
    }
    if path.try_exists().ok()? {
        return oid(&metadata(&path)?);
    }
    metadata(&common.join("packed-refs"))?
        .lines()
        .find_map(|line| {
            let (hash, key) = line.split_once(' ')?;
            (key == name).then(|| oid(hash))?
        })
}

pub(super) fn head(common: &Path, admin: &Path) -> (Option<String>, Option<String>) {
    let raw = metadata(&admin.join("HEAD")).unwrap_or_default();
    match raw.strip_prefix("ref: ") {
        Some(name) => (
            name.strip_prefix("refs/heads/").map(str::to_owned),
            reference(common, name),
        ),
        None => (None, oid(&raw)),
    }
}

pub(super) fn target(common: &Path, label: &str) -> Option<String> {
    if label == "HEAD" {
        return head(common, common).1;
    }
    if label.starts_with('-') {
        return None;
    }
    oid(label)
        .filter(|hash| commit(common, hash).is_some())
        .or_else(|| reference(common, label))
        .or_else(|| {
            ["heads", "tags", "remotes"]
                .into_iter()
                .find_map(|kind| reference(common, &format!("refs/{kind}/{label}")))
        })
}

// Limit expansion of untrusted loose objects and the amount of work per status read.
fn object(common: &Path, hash: &str, kind: &str, remaining: &mut u64) -> Option<Vec<u8>> {
    let objects = common.join("objects");
    let dir = objects.join(&hash[..2]);
    if objects.is_symlink() || dir.is_symlink() {
        return None;
    }
    let file = regular(&dir.join(&hash[2..]))?;
    let mut raw = Vec::new();
    ZlibDecoder::new(file)
        .take(*remaining + 1)
        .read_to_end(&mut raw)
        .ok()?;
    *remaining = remaining.checked_sub(raw.len() as u64)?;
    let i = raw.iter().position(|b| *b == 0)?;
    if &raw[..i] != format!("{kind} {}", raw.len() - i - 1).as_bytes() {
        return None;
    }
    raw.drain(..=i);
    Some(raw)
}

pub(super) struct Commit {
    pub tree: String,
    pub parents: Vec<String>,
    pub time: Option<u64>,
    pub subject: String,
}

pub(super) fn commit(common: &Path, hash: &str) -> Option<Commit> {
    let bytes = object(common, hash, "commit", &mut 1_048_576)?;
    let raw = String::from_utf8_lossy(&bytes);
    let (header, message) = raw.split_once("\n\n").unwrap_or((&raw, ""));
    let mut lines = header.lines();
    let tree = oid(lines.next()?.strip_prefix("tree ")?)?;
    let mut parents = Vec::new();
    let mut time = None;
    for line in lines {
        if let Some(parent) = line.strip_prefix("parent ") {
            parents.push(oid(parent)?);
        } else if line.starts_with("committer ") {
            time = line
                .split_whitespace()
                .rev()
                .nth(1)
                .and_then(|v| v.parse().ok());
        }
    }
    Some(Commit {
        tree,
        parents,
        time,
        subject: message.lines().next().unwrap_or_default().into(),
    })
}

type Entries = BTreeMap<String, (u32, String)>;

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut hash = String::new();
    for byte in bytes {
        write!(hash, "{byte:02x}").unwrap();
    }
    hash
}

fn tree(
    common: &Path,
    hash: &str,
    prefix: &str,
    files: &mut Entries,
    remaining: &mut u64,
) -> Option<()> {
    if prefix.matches('/').count() > 64 {
        return None;
    }
    let raw = object(common, hash, "tree", remaining)?;
    let mut data = raw.as_slice();
    while !data.is_empty() {
        let i = data.iter().position(|b| *b == 0)?;
        let (mode, name) = std::str::from_utf8(&data[..i]).ok()?.split_once(' ')?;
        let mode = u32::from_str_radix(mode, 8).ok()?;
        if name.is_empty() || name.contains('/') || matches!(name, "." | ".." | ".git") {
            return None;
        }
        let (id, tail) = data[i + 1..].split_at_checked(hash.len() / 2)?;
        data = tail;
        let key = format!("{prefix}{name}");
        if mode == 0o040000 {
            tree(common, &hex(id), &format!("{key}/"), files, remaining)?;
        } else if files.insert(key, (mode, hex(id))).is_some() {
            return None;
        }
    }
    Some(())
}

fn index(admin: &Path, width: usize) -> Option<(Entries, BTreeMap<String, u32>)> {
    let mut raw = Vec::new();
    regular(&admin.join("index"))?
        .take(16 * 1024 * 1024 + 1)
        .read_to_end(&mut raw)
        .ok()?;
    if raw.len() > 16 * 1024 * 1024 || raw.get(..4)? != b"DIRC" {
        return None;
    }
    let mut data = raw.get(..raw.len().checked_sub(width)?)?;
    let word = |bytes: &[u8]| Some(u32::from_be_bytes(bytes.try_into().ok()?));
    if !matches!(word(data.get(4..8)?)?, 2 | 3) {
        return None;
    }
    let count = word(data.get(8..12)?)?;
    data = &data[12..];
    let mut files = BTreeMap::new();
    let mut sizes = BTreeMap::new();
    for _ in 0..count {
        let flags = 40 + width;
        if data.get(flags)? & 0x70 != 0 {
            return None; // Extended or unmerged entries require a full Git reader.
        }
        let name = data.get(flags + 2..)?.split(|b| *b == 0).next()?;
        let key = std::str::from_utf8(name).ok()?;
        let mode = word(&data[24..28])?;
        sizes.insert(key.to_owned(), word(&data[36..40])?);
        if key.is_empty()
            || files
                .insert(key.into(), (mode, hex(&data[40..flags])))
                .is_some()
        {
            return None;
        }
        data = data.get((flags + 3 + name.len()).next_multiple_of(8)..)?;
    }
    while !data.is_empty() {
        if !data[0].is_ascii_uppercase() {
            return None; // Reject unknown mandatory extensions such as split indexes.
        }
        let length = word(data.get(4..8)?)? as usize;
        data = data.get(8_usize.checked_add(length)?..)?;
    }
    Some((files, sizes))
}

// Enumerate from disk, never use repository-controlled tree or index names as OS paths.
fn compare(
    common: &Path,
    path: &Path,
    prefix: &str,
    files: &mut Entries,
    sizes: &BTreeMap<String, u32>,
    untracked: &mut BTreeSet<String>,
    remaining: &mut u64,
) -> Option<()> {
    if prefix.matches('/').count() > 64 {
        return None;
    }
    for entry in fs::read_dir(path).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name().into_string().ok()?;
        if name == ".git" && prefix.is_empty() {
            continue;
        }
        let key = format!("{prefix}{name}");
        let path = entry.path();
        let kind = entry.file_type().ok()?;
        if let Some((mode, id)) = files.get(&key) {
            if !kind.is_file() || !matches!(*mode, 0o100644 | 0o100755) {
                return None;
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if entry.metadata().ok()?.permissions().mode() & 0o100 != mode & 0o100 {
                    continue;
                }
            }
            let blob = object(common, id, "blob", remaining)?;
            let mut data = Vec::new();
            regular(&path)?
                .take(2 * blob.len() as u64 + 1)
                .read_to_end(&mut data)
                .ok()?;
            // A Windows checkout can expand LF to CRLF. Require the on-disk size
            // recorded by Git itself before accepting that conversion.
            let crlf = data.len() > blob.len()
                && data.len() == sizes[&key] as usize
                && !data.contains(&0)
                && data
                    .iter()
                    .enumerate()
                    .filter(|(i, b)| **b != b'\r' || data.get(i + 1) != Some(&b'\n'))
                    .map(|(_, b)| b)
                    .eq(&blob);
            if data == blob || crlf {
                files.remove(&key);
            }
        } else if kind.is_dir() {
            let dir = format!("{key}/");
            if files
                .range(dir.clone()..)
                .next()
                .is_some_and(|(s, _)| s.starts_with(&dir))
            {
                compare(common, &path, &dir, files, sizes, untracked, remaining)?;
            } else if fs::read_dir(path).ok()?.next().is_some() {
                untracked.insert(dir);
            }
        } else {
            untracked.insert(key);
        }
    }
    Some(())
}

pub(super) fn dirty(common: &Path, admin: &Path, path: &Path, commit: &Commit) -> Option<Value> {
    let mut budget = 32 * 1024 * 1024;
    let mut base = Entries::new();
    tree(common, &commit.tree, "", &mut base, &mut budget)?;
    let (mut staged, sizes) = index(admin, commit.tree.len() / 2)?;
    let changed: BTreeSet<_> = base
        .keys()
        .chain(staged.keys())
        .filter(|key| base.get(*key) != staged.get(*key))
        .cloned()
        .collect();
    let mut untracked = BTreeSet::new();
    compare(
        common,
        path,
        "",
        &mut staged,
        &sizes,
        &mut untracked,
        &mut budget,
    )?;
    let unstaged: BTreeSet<_> = staged.into_keys().collect();
    let names: Vec<_> = changed.union(&unstaged).chain(&untracked).collect();
    Some(json!({"dirty_files": names, "dirty_breakdown": {
        "staged": changed, "unstaged": unstaged, "untracked": untracked
    }}))
}
