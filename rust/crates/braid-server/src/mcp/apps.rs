use super::sha256;
use crate::ui_assets::{read_ui_asset, resolve_ui_dir};
use serde_json::{Value, json};
use std::time::SystemTime;

const MIME: &str = "text/html;profile=mcp-app";
const VIEW: &str = include_str!("../../../../../src/mcp/codex-view.mjs");
const FILES: [&str; 2] = ["braid-board.js", "braid-board.css"];

pub(super) fn supports(name: &str, caps: &Value) -> bool {
    let name = name.to_ascii_lowercase();
    let extensions = if caps["extensions"].is_object() {
        &caps["extensions"]
    } else {
        &caps["experimental"]
    };
    let ui = &extensions["io.modelcontextprotocol/ui"];
    name.contains("codex")
        || name.contains("chatgpt")
        || !(ui.is_null() || ui == false || ui == 0 || ui == "")
}

#[derive(Default)]
pub(super) struct Assets {
    signature: [Option<(SystemTime, u64)>; 2],
    rev: String,
    script: String,
    css: String,
}

impl Assets {
    fn refresh(&mut self) {
        let dir = resolve_ui_dir();
        let signature = FILES.map(|file| {
            let meta = dir.as_ref()?.join(file).metadata().ok()?;
            Some((meta.modified().ok()?, meta.len()))
        });
        if !self.rev.is_empty() && self.signature == signature {
            return;
        }
        let [js, css] = FILES.map(|file| read_ui_asset(file).unwrap_or_default());
        let hash = sha256(&[&js[..], &css[..], VIEW.as_bytes()].concat());
        self.rev = hash[..8].to_owned();
        self.signature = signature;
        self.css = String::from_utf8_lossy(&css).into_owned();
        let script = format!("{}\n{VIEW}", String::from_utf8_lossy(&js));
        self.script.clear();
        let mut rest = script.as_str();
        while let Some((before, after)) = rest.split_once("</") {
            self.script.push_str(before);
            if after
                .get(..6)
                .is_some_and(|s| s.eq_ignore_ascii_case("script"))
            {
                self.script.push_str(r"<\/script");
                rest = &after[6..];
            } else {
                self.script.push_str("</");
                rest = after;
            }
        }
        self.script.push_str(rest);
    }

    pub(super) fn list(&mut self) -> Vec<Value> {
        self.refresh();
        ["global", "thread"]
            .into_iter()
            .map(|surface| {
                json!({"uri":format!("ui://braid/{surface}?v={}",self.rev),
                "name":format!("Braid {surface}"),"mimeType":MIME})
            })
            .collect()
    }

    pub(super) fn read(&mut self, uri: &str) -> Option<Value> {
        let surface = match uri.split('?').next()? {
            "ui://braid/global" => "global",
            "ui://braid/thread" => "thread",
            _ => return None,
        };
        self.refresh();
        let page = format!(
            r#"<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Braid</title>
<style>{}
{}</style></head><body data-surface="{surface}">
<div id="notice" role="status"></div><div id="board"></div>
<script>{}</script></body></html>"#,
            self.css,
            include_str!("app.css"),
            self.script
        );
        Some(json!({"contents":[{"uri":uri,"mimeType":MIME,"text":page}]}))
    }
}
