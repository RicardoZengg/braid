//! Dual-mode Web UI asset loader: dev disk (`BRAID_UI_DIR` or repo `src/ui/`) first,
//! automatic compile-time embedded fallback for standalone native binaries.

use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};

include!(concat!(env!("OUT_DIR"), "/embedded_ui_assets.rs"));

/// Validate and normalize a relative UI asset path (`a/b/c.js`), rejecting traversal or NULs.
#[must_use]
pub fn sanitize_rel_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('\\') {
        return None;
    }
    let mut parts = Vec::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(s) => {
                let text = s.to_str()?;
                if text.is_empty() || text == "." || text == ".." {
                    return None;
                }
                parts.push(text);
            }
            _ => return None,
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// Locate a live development `src/ui` directory (`BRAID_UI_DIR` or relative to `current_exe()`).
#[must_use]
pub fn resolve_ui_dir() -> Option<PathBuf> {
    if let Ok(explicit) = env::var("BRAID_UI_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                return Some(p);
            }
            return None;
        }
    }
    if let Ok(exe) = env::current_exe() {
        for ancestor in exe.ancestors() {
            let candidate = ancestor.join("src").join("ui");
            if candidate.is_dir() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Read a UI asset by relative path (e.g. `sidebar.html`, `parts/ui-store.js`, `sidecar-bridge.js`).
/// Prefers live disk files when a dev `src/ui` directory is active, else serves embedded bytes.
#[must_use]
pub fn read_ui_asset(rel_path: &str) -> Option<Vec<u8>> {
    let clean = sanitize_rel_path(rel_path)?;
    if let Some(ui_dir) = resolve_ui_dir() {
        if clean == "sidecar-bridge.js" {
            let bridge = ui_dir
                .parent()
                .map(|src| src.join("sidecar").join("sidecar-bridge.js"));
            if let Some(path) = bridge
                && path.is_file()
                && let Ok(bytes) = fs::read(path)
            {
                return Some(bytes);
            }
        } else {
            let candidate = ui_dir.join(&clean);
            if candidate.is_file()
                && let Ok(bytes) = fs::read(candidate)
            {
                return Some(bytes);
            }
        }
    }
    EMBEDDED_UI_ASSETS
        .binary_search_by_key(&clean.as_str(), |(name, _)| *name)
        .ok()
        .map(|idx| EMBEDDED_UI_ASSETS[idx].1.to_vec())
}

/// Return a content revision string suitable for `?v=<rev>` cache-busting.
#[must_use]
pub fn ui_revision() -> String {
    if let Some(ui_dir) = resolve_ui_dir()
        && let Ok(meta) = fs::metadata(ui_dir.join("sidebar.html"))
        && let Ok(mtime) = meta.modified()
        && let Ok(dur) = mtime.duration_since(std::time::UNIX_EPOCH)
    {
        return format!("{}-{}", &EMBEDDED_UI_REV[..8], dur.as_secs());
    }
    EMBEDDED_UI_REV[..12].to_owned()
}

/// Map a UI asset path to its HTTP `Content-Type`.
#[must_use]
pub fn content_type(rel_path: &str) -> &'static str {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    match ext.to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" | "cjs" => "application/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Whether the asset type benefits from gzip compression.
#[must_use]
pub fn is_compressible(rel_path: &str) -> bool {
    let ext = Path::new(rel_path)
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "html" | "htm" | "js" | "mjs" | "css" | "json" | "svg" | "txt" | "md"
    )
}
