use braid_runtime::installer::{
    InstallOpts, check_contracts, check_dsh_config_drift, run_install, run_uninstall,
};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn isolated(name: &str, check: impl FnOnce(&Path)) {
    if let Some(root) = std::env::var_os("BRAID_TEST_INSTALLER_ROOT") {
        check(Path::new(&root));
        return;
    }
    let base = option_env!("CARGO_TARGET_TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    fs::create_dir_all(&base).unwrap();
    let root = base.join(format!("braid-installer-{}-{name}", std::process::id()));
    fs::create_dir_all(&root).unwrap();
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", name, "--nocapture"])
        .env("BRAID_TEST_INSTALLER_ROOT", &root)
        .env("BRAID_HOME", root.join("braid"))
        .env("BRAID_CONFIG_DIR", root.join("braid"))
        .env("BRAID_AGY_PLUGINS_DIR", root.join("agy"))
        .env("BRAID_CODEX_MARKETPLACE_DIR", root.join("codex-market"))
        .env("BRAID_CLAUDE_PLUGIN_DIR", root.join("claude"))
        .env("BRAID_GROK_PLUGIN_DIR", root.join("grok"))
        .env("BRAID_DSH_PLUGIN_DIR", root.join("dsh-plugin"))
        .env("DSH_HOME", root.join("dsh"))
        .env("CODEX_HOME", root.join("codex"))
        .env("HOME", &root)
        .env("USERPROFILE", &root)
        .env("BRAID_BIN_NATIVE", std::env::current_exe().unwrap())
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    fs::remove_dir_all(&root).unwrap();
    assert!(
        output.status.success() && stdout.contains("1 passed"),
        "{stdout}{stderr}"
    );
}

fn opts(host: &str, dry_run: bool) -> InstallOpts {
    InstallOpts {
        host: host.into(),
        dry_run,
        force: false,
        no_codex_cli: true,
        json: true,
    }
}

#[test]
fn install_dry_run_all_hosts_has_no_side_effects() {
    isolated("install_dry_run_all_hosts_has_no_side_effects", |root| {
        let output = run_install(&opts("all", true)).unwrap();
        assert_eq!(output["dryRun"], true);
        let hosts: Vec<_> = output["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["host"].as_str().unwrap())
            .collect();
        assert_eq!(hosts, ["agy", "codex", "dsh", "claude", "grok"]);
        assert!(
            output["results"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["registration_status"] == "prepared")
        );
        assert!(!root.join("braid").exists());
        assert!(!root.join("agy").exists());
        assert!(!root.join("codex-market").exists());
    });
}

#[test]
fn install_writes_native_manifests_and_uninstall_preserves_user_mcp() {
    isolated(
        "install_writes_native_manifests_and_uninstall_preserves_user_mcp",
        |root| {
            let agy = root.join("agy/braid");
            fs::create_dir_all(&agy).unwrap();
            fs::write(
                agy.join(".mcp.json"),
                serde_json::to_vec_pretty(&json!({
                    "mcpServers": {"user": {"command": "user-mcp"}}
                }))
                .unwrap(),
            )
            .unwrap();
            let output = run_install(&opts("all", false)).unwrap();
            assert_eq!(output["results"].as_array().unwrap().len(), 5);

            let sidecar: serde_json::Value = serde_json::from_slice(
                &fs::read(agy.join("sidecars/braid_board/sidecar.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(sidecar["args"], json!(["sidecar"]));
            assert_eq!(
                sidecar["command"].as_str(),
                Some(std::env::current_exe().unwrap().to_string_lossy().as_ref())
            );
            let mcp: serde_json::Value =
                serde_json::from_slice(&fs::read(agy.join(".mcp.json")).unwrap()).unwrap();
            assert_eq!(mcp["mcpServers"]["user"]["command"], "user-mcp");
            assert_eq!(mcp["mcpServers"]["braid"]["args"], json!(["mcp"]));

            let uninstall = run_uninstall(&opts("all", false)).unwrap();
            assert_eq!(uninstall["ok"], true);
            assert_eq!(mcp["mcpServers"]["user"]["command"], "user-mcp");
            assert!(agy.join(".mcp.json").exists());
            let after: serde_json::Value =
                serde_json::from_slice(&fs::read(agy.join(".mcp.json")).unwrap()).unwrap();
            assert_eq!(after["mcpServers"]["user"]["command"], "user-mcp");
            assert!(after["mcpServers"]["braid"].is_null());
        },
    );
}

#[test]
fn installer_rejects_unknown_host_and_dsh_drift_is_read_only() {
    isolated(
        "installer_rejects_unknown_host_and_dsh_drift_is_read_only",
        |root| {
            assert!(run_install(&opts("unknown", true)).is_err());
            let dsh = root.join("dsh");
            let desktop = dsh.join("profiles/desktop/cordis.patch.yml");
            fs::create_dir_all(desktop.parent().unwrap()).unwrap();
            fs::write(&desktop, "providers:\n  custom: {}\n").unwrap();
            let report = check_dsh_config_drift(
                Some(&dsh),
                Some(&json!({
                    "defaults": {"dsh": {"provider": "custom"}}
                })),
            );
            assert_eq!(report["ok"], false);
            assert_eq!(report["findings"][0]["code"], "headless_profile_missing");
            assert_eq!(
                fs::read_to_string(desktop).unwrap(),
                "providers:\n  custom: {}\n"
            );
            assert!(check_contracts().is_object());
        },
    );
}
