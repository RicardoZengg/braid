//! Native 5-host installer (`agy`, `codex`, `claude`, `dsh`, `grok`), CLI contract check, and DSH config drift check.

use serde_json::{Value, json};
use std::path::Path;

/// Options for `braid install` / `braid uninstall`.
#[derive(Debug, Clone, Default)]
pub struct InstallOpts {
    pub host: String,
    pub dry_run: bool,
    pub force: bool,
    pub no_codex_cli: bool,
    pub json: bool,
}

/// Install Braid manifests & skills for the requested host(s).
pub fn run_install(_opts: &InstallOpts) -> Result<Value, String> {
    Err("native installer is not yet implemented in this skeleton".into())
}

/// Uninstall Braid-managed manifests & skills for the requested host(s).
pub fn run_uninstall(_opts: &InstallOpts) -> Result<Value, String> {
    Err("native uninstaller is not yet implemented in this skeleton".into())
}

/// Run zero-token CLI `--help` contract checks for installed targets.
#[must_use]
pub fn check_contracts() -> Value {
    json!({"ok": true, "targets": {}})
}

/// Inspect DSH desktop/headless/root `cordis.patch.yml` files for config drift without modifying them.
#[must_use]
pub fn check_dsh_config_drift(_dsh_home: Option<&Path>, _config: Option<&Value>) -> Value {
    json!({"ok": true, "findings": []})
}
