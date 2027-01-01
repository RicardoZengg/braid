//! Native stdio MCP server (`braid mcp`) and Antigravity HTTP/SSE Sidecar (`braid sidecar`).

fn text(v: &serde_json::Value) -> &str {
    v.as_str().unwrap_or_default()
}

#[allow(dead_code, reason = "shared core SHA-256 digest helper")]
#[path = "../../braid-core/src/store/digest.rs"]
pub(crate) mod digest;
#[allow(dead_code, reason = "shared core secret redactor")]
#[path = "../../braid-core/src/observation/redaction.rs"]
pub(crate) mod redaction;
#[allow(dead_code, reason = "shared core UTC ISO parser")]
#[path = "../../braid-core/src/observation/time.rs"]
pub(crate) mod time;

pub mod mcp;
pub mod sidecar;
pub mod ui_assets;
