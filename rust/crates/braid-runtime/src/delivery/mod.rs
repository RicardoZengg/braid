//! Post-completion verification, webhook/command callbacks, and DSH report reinjection.

use std::time::Duration;
use ureq::tls::{RootCerts, TlsConfig, TlsProvider};

pub mod callbacks;
pub mod dsh_reinject;
pub mod file_ids;
mod verify;
pub use callbacks::dispatch_job_callbacks;
pub use dsh_reinject::queue_dsh_report_reinject;
pub use verify::{format_verification_footer, run_workspace_verification};

// These wire helpers are private in core. Share the source, as core::dispatch does.
#[allow(dead_code)]
#[path = "../../../braid-core/src/observation/redaction.rs"]
mod redaction;
#[allow(dead_code)]
#[path = "../../../braid-core/src/observation/time.rs"]
mod time;

fn text(v: &serde_json::Value) -> &str {
    v.as_str().unwrap_or_default()
}

pub(crate) fn redact(s: &str) -> String {
    redaction::redact(s, false)
}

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
        .proxy(None)
        .http_status_as_error(false)
        .tls_config(tls)
        .build();
    ureq::Agent::new_with_config(config)
}
