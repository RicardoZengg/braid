//! Native Antigravity HTTP/SSE Sidecar server (`braid sidecar`) and 39 control actions.

use std::io::Write;

/// Run the local loopback HTTP/SSE sidecar server.
pub fn run_sidecar(args: &[String]) -> Result<i32, String> {
    let _ = args;
    let _ = (
        axum::http::StatusCode::OK,
        flate2::Compression::default(),
        notify::Config::default(),
        tokio::runtime::Handle::try_current,
        braid_core::CORE_CONTRACT_VERSION,
        braid_runtime::worker::core_contract_version(),
        std::io::sink().flush(),
    );
    Err("braid sidecar is not yet implemented in this skeleton".into())
}
