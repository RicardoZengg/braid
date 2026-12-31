use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

fn collect_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files(root, &path, out);
        } else if path.is_file() {
            let Ok(rel) = path.strip_prefix(root) else {
                continue;
            };
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if rel_str == "sync-dsh-client.mjs" || rel_str.ends_with(".map") {
                continue;
            }
            out.push((rel_str, path));
        }
    }
}

fn fnv1a_update(mut hash: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn main() {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").unwrap());
    let repo_root = manifest_dir.join("../../..");
    let ui_dir = repo_root.join("src/ui");
    let bridge_file = repo_root.join("src/sidecar/sidecar-bridge.js");

    println!("cargo:rerun-if-changed={}", ui_dir.display());
    println!("cargo:rerun-if-changed={}", bridge_file.display());

    let mut files = Vec::new();
    collect_files(&ui_dir, &ui_dir, &mut files);
    if bridge_file.is_file() {
        files.push(("sidecar-bridge.js".to_owned(), bridge_file));
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));

    let out_dir = PathBuf::from(env::var("OUT_DIR").unwrap());
    let dest = out_dir.join("embedded_ui_assets.rs");
    let mut f = fs::File::create(&dest).unwrap();

    let mut rev: u64 = 0xcbf2_9ce4_8422_2325;
    writeln!(f, "pub static EMBEDDED_UI_ASSETS: &[(&str, &[u8])] = &[").unwrap();
    for (rel, path) in &files {
        println!("cargo:rerun-if-changed={}", path.display());
        let data = fs::read(path).unwrap_or_default();
        rev = fnv1a_update(rev, rel.as_bytes());
        rev = fnv1a_update(rev, &[0]);
        rev = fnv1a_update(rev, &data);
        let abs = fs::canonicalize(path).unwrap_or_else(|_| path.clone());
        let abs_str = abs.to_string_lossy().replace('\\', "/");
        let abs_clean = abs_str.strip_prefix("//?/").unwrap_or(&abs_str);
        writeln!(f, "    ({rel:?}, include_bytes!({abs_clean:?})),").unwrap();
    }
    writeln!(f, "];").unwrap();
    writeln!(f, "pub const EMBEDDED_UI_REV: &str = \"{rev:016x}\";").unwrap();
}
