//! Verification must compare the current dirty files, not just the HEAD commit.
use super::text;
use braid_core::{
    process::SpawnSpec,
    reader::workspace::repo_root,
    worker::{Ask, run_ask},
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fmt::Write, fs, path::Path};

// Legacy status_fingerprint wire format from braid_core::worker::git (private).
// This is a change detector, not an authentication digest.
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

fn capture(program: &Path, cwd: &Path) -> Option<Value> {
    let root = repo_root(cwd, None).ok()?;
    let read = |args: &[&str]| {
        let mut spec = SpawnSpec::new(program);
        spec.cwd = Some(root.clone());
        spec.args
            .extend(["--no-optional-locks", "-c", "core.fsmonitor=false"].map(str::to_owned));
        spec.args.extend(args.iter().map(|s| s.to_string()));
        spec.env_remove = [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
            "ANTIGRAVITY_SIDECAR_UI_TOKEN",
            "ANTIGRAVITY_CSRF_TOKEN",
        ]
        .map(str::to_owned)
        .into();
        spec.env_overrides
            .insert("GIT_TERMINAL_PROMPT".into(), "0".into());
        let out = run_ask(Ask {
            spec,
            readonly: true,
            input: None,
            timeout: Some("30s"),
        })
        .ok()?;
        (out.execution.exit_code == Some(0)
            && out.execution.stop.is_none()
            && out.execution.cleanup.confirmed)
            .then(|| {
                String::from_utf8_lossy(&out.stdout)
                    .trim_end_matches(['\r', '\n'])
                    .to_owned()
            })
    };
    let head = read(&["rev-parse", "--verify", "HEAD"]);
    let raw = read(&["status", "--porcelain=v1", "-z", "-uall"])?;
    let mut entries = raw.split_terminator('\0');
    let mut files = BTreeMap::new();
    while let Some(entry) = entries.next() {
        let status = entry.get(..2)?;
        let name = entry.get(3..)?;
        if status.contains(['R', 'C']) {
            entries.next()?;
        }
        if !Path::new(name)
            .components()
            .all(|p| matches!(p, std::path::Component::Normal(_)))
        {
            return None;
        }
        let sig = signature(&root.join(name)).unwrap_or_else(|_| "missing".into());
        files.insert(name, (status, sig));
    }
    let mut data = head.as_deref().unwrap_or("no-head").to_owned();
    for (name, (status, sig)) in files {
        write!(data, "\0{name}:{status}:{sig}").unwrap();
    }
    Some(json!({"git_head":head,"status_fingerprint":&sha1(data.as_bytes())[..16]}))
}

pub(in super::super) fn live(jobs: &[Value], id: &str) -> Value {
    let mut result = json!({});
    let Some(program) = braid_runtime::targets::resolve_git_binary() else {
        return result;
    };
    for job in jobs
        .iter()
        .filter(|j| (id.is_empty() || j["flow_id"] == id) && j["verification"].is_object())
    {
        let cwd = text(&job["cwd"]);
        if Path::new(cwd).is_absolute() && result.get(cwd).is_none() {
            result[cwd] = capture(&program, Path::new(cwd)).unwrap_or_default();
        }
    }
    result
}
