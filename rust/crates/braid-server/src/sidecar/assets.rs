use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::SystemTime;

use axum::body::{Body, Bytes};
use axum::extract::Request;
use axum::http::{Method, header};
use axum::response::Response;
use flate2::{Compression, write::GzEncoder};

use super::{digest, error_response};
use crate::ui_assets;

const INDEX: &str = r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Braid</title>
  <link rel="stylesheet" href="/board.css" />
</head>
<body>
  <div id="braid-root" style="height:100vh;width:100vw;overflow:hidden"></div>
  <script src="/board.js"></script>
  <script src="/sidecar-bridge.js"></script>
</body>
</html>
"#;

// Only expose the sidecar's public files. Never join a URL (even a decoded one) onto disk.
pub(super) fn asset_name(path: &str) -> Option<&'static str> {
    match path {
        "/" | "/sidebar" => Some("index.html"),
        "/board.js" => Some("braid-board.js"),
        "/board.css" => Some("braid-board.css"),
        "/sidecar-bridge.js" => Some("sidecar-bridge.js"),
        _ => None,
    }
}

fn accepts_gzip(raw: &str) -> bool {
    raw.to_ascii_lowercase()
        .split(',')
        .find_map(|part| {
            let mut fields = part.split(';').map(str::trim);
            if fields.next()? != "gzip" {
                return None;
            }
            Some(
                fields
                    .find_map(|s| s.strip_prefix("q="))
                    .is_none_or(|q| q.parse::<f64>().is_ok_and(|n| n > 0.)),
            )
        })
        .unwrap_or(false)
}

type Stamp = Option<(PathBuf, SystemTime, u64)>;

fn stamp(name: &str) -> Result<Stamp, ()> {
    if name == "index.html" {
        return Ok(None);
    }
    let Some(ui) = ui_assets::resolve_ui_dir() else {
        return Ok(None);
    };
    let path = if name == "sidecar-bridge.js" {
        let Some(src) = ui.parent() else {
            return Ok(None);
        };
        let bridge = src.join("sidecar");
        if bridge.is_symlink() {
            return Err(());
        }
        bridge.join(name)
    } else {
        ui.join(name)
    };
    if path.is_symlink() {
        return Err(());
    }
    Ok(path
        .metadata()
        .ok()
        .and_then(|m| Some((path, m.modified().ok()?, m.len()))))
}

struct Entry {
    stamp: Stamp,
    raw: Bytes,
    gzip: Option<Bytes>,
    etag: String,
}

impl Entry {
    fn load(name: &str, stamp: Stamp) -> Option<Self> {
        let raw = if name == "index.html" {
            Bytes::from_static(INDEX.as_bytes())
        } else {
            Bytes::from(ui_assets::read_ui_asset(name)?)
        };
        let etag = format!("\"{}\"", &digest::hash(&raw)[..16]);
        let gzip = if ui_assets::is_compressible(name) {
            let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
            encoder
                .write_all(&raw)
                .and_then(|()| encoder.finish())
                .ok()
                .map(Bytes::from)
        } else {
            None
        };
        Some(Self {
            stamp,
            raw,
            gzip,
            etag,
        })
    }
}

#[derive(Default)]
pub(super) struct Cache(Mutex<HashMap<&'static str, Entry>>);

impl Cache {
    pub(super) fn serve(&self, name: &'static str, req: Request) -> Response {
        let Ok(stamp) = stamp(name) else {
            return error_response(404, "Not Found");
        };
        let mut cache = self.0.lock().unwrap();
        if cache.get(name).is_none_or(|e| e.stamp != stamp) {
            let Some(asset) = Entry::load(name, stamp) else {
                return error_response(404, "Not Found");
            };
            cache.insert(name, asset);
        }
        let asset = &cache[name];
        let mut response = Response::builder()
            .header(header::ETAG, &asset.etag)
            .header(header::VARY, "Accept-Encoding")
            .header(header::CACHE_CONTROL, "no-cache");
        let header = |key| {
            req.headers()
                .get(key)
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default()
        };
        if header(header::IF_NONE_MATCH).split(',').any(|tag| {
            let tag = tag.trim();
            let tag = tag.strip_prefix("W/").unwrap_or(tag).trim_matches('"');
            tag == "*" || tag == asset.etag.trim_matches('"')
        }) {
            return response.status(304).body(Body::empty()).unwrap();
        }
        let bytes = if let Some(gz) = &asset.gzip
            && accepts_gzip(header(header::ACCEPT_ENCODING))
        {
            response = response.header(header::CONTENT_ENCODING, "gzip");
            gz
        } else {
            &asset.raw
        };
        response
            .header(header::CONTENT_TYPE, ui_assets::content_type(name))
            .header(header::CONTENT_LENGTH, bytes.len())
            .body(if req.method() == Method::HEAD {
                Body::empty()
            } else {
                Body::from(bytes.clone())
            })
            .unwrap()
    }
}
