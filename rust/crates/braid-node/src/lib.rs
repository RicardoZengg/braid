//! Thin N-API handshake binding; business logic stays in `braid-core`.

use braid_core::{CORE_CONTRACT_VERSION, Handshake};

/// Return the P2-01 handshake as the exact JSON wire object.
#[napi_derive::napi]
pub fn get_handshake_json() -> String {
    serde_json::to_string(&Handshake::new()).expect("handshake is always serializable")
}

/// Return whether a peer speaks the exact frozen contract version.
#[napi_derive::napi]
pub fn is_compatible_version(version: f64) -> bool {
    version == f64::from(CORE_CONTRACT_VERSION)
}
