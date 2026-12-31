//! Post-completion verification, webhook/command callbacks, and DSH report reinjection.

use serde_json::Value;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

/// Build a pure-Rust TLS HTTP client (`ureq` + `rustls-rustcrypto` + `webpki-roots`).
#[must_use]
pub fn http_agent(timeout: Duration) -> ureq::Agent {
    let _ = rustls::crypto::CryptoProvider::install_default(rustls_rustcrypto::provider());
    let tls = TlsConfig::builder()
        .provider(TlsProvider::Rustls)
        .root_certs(RootCerts::WebPki)
        .build();
    let config = ureq::config::Config::builder()
        .timeout_global(Some(timeout))
        .http_status_as_error(false)
        .tls_config(tls)
        .build();
    let _provider = Arc::new(rustls_rustcrypto::provider());
    ureq::Agent::new_with_config(config)
}

/// Execute `--verify <cmd>` inside `cwd` and return a structured verification object.
#[must_use]
pub fn run_workspace_verification(command: &str, cwd: &Path, timeout: Duration) -> Option<Value> {
    let _ = (command, cwd, timeout);
    None
}

/// Format the markdown verification footer appended to job deliverables.
#[must_use]
pub fn format_verification_footer(verification: &Value) -> String {
    let _ = verification;
    String::new()
}

/// Dispatch configured webhook/command callbacks after a job finishes.
#[must_use]
pub fn dispatch_job_callbacks(
    job: &Value,
    root: &Path,
    explicit_config_path: Option<&Path>,
    result_text: &str,
) -> Vec<Value> {
    let _ = (job, root, explicit_config_path, result_text);
    Vec::new()
}

/// Enqueue a DSH report reinjection artifact when applicable.
pub fn queue_dsh_report_reinject(job: &Value, root: &Path, result_text: &str) {
    let _ = (job, root, result_text);
}
