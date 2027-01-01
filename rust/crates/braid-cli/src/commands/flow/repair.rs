//! `flow repair` without a replacement value is strictly a read/hash/re-read.
//! core::checkpoint::repair also writes the replacement; do not use that here.
use crate::{Args, CliResult, root, sha256};
use serde_json::{Value, json};
use std::{fs, path::Component};

fn failure(a: &Args, code: &str, why: String, expected: &str, next: &str) -> CliResult {
    if a.flag("json") {
        println!(
            "{:#}",
            json!({"ok":false,"error":{"code":code,"why":why,"expected":expected,"nextSteps":[next]}})
        );
    } else {
        eprintln!("braid error: {why} [{code}]");
    }
    Ok(if code.starts_with("invalid_stage_output:") {
        2
    } else {
        1
    })
}

pub(super) fn run(a: &Args) -> CliResult {
    let path = a
        .pos
        .get(1)
        .filter(|s| !s.is_empty())
        .ok_or("`flow repair` requires `<artifact-path> <base-checksum>`")?;
    let workspace = root()?;
    let file = workspace.join(path);
    let Some(relative) = file.strip_prefix(&workspace).ok().filter(|s| {
        !s.as_os_str().is_empty() && !s.components().any(|c| c == Component::ParentDir)
    }) else {
        return failure(
            a,
            "invalid_stage_output:artifact",
            format!("Artifact path escapes the workspace: {path}"),
            "a path inside the flow workspace",
            "pass the artifact path exactly as written in the flow checkpoint",
        );
    };
    if !file.try_exists()? {
        return failure(
            a,
            "invalid_stage_output:missing",
            format!("Artifact is missing: {}", file.display()),
            "an artifact written by the flow run",
            "restore the artifact or re-run the stage",
        );
    }
    let real = file.canonicalize()?;
    if !real.starts_with(workspace.canonicalize()?) {
        return failure(
            a,
            "invalid_stage_output:artifact",
            format!("Artifact path escapes the workspace through a symlink: {path}"),
            "a path inside the flow workspace",
            "write the artifact inside the workspace instead of through a symlink",
        );
    }
    let rel = relative.to_string_lossy().replace('\\', "/");
    let current = sha256(&fs::read(&real)?);
    let next = format!("braid flow repair {rel} {current}");
    let Some(base) = a.pos.get(2).filter(|s| !s.is_empty()) else {
        return failure(
            a,
            "repair_base_checksum_required",
            format!(
                "repairArtifact requires base_checksum (the checksum being repaired); current is {current}."
            ),
            &current,
            &next,
        );
    };
    if base != &current {
        return failure(
            a,
            "artifact_checksum_mismatch",
            format!(
                "Artifact checksum mismatch for {rel}: caller expected {base}, file is {current}."
            ),
            base,
            &next,
        );
    }
    let bytes = fs::read(&real)?;
    let checksum = sha256(&bytes);
    let mut reverify = json!({"checksum":checksum,"bytes":bytes.len()});
    let ok = match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) => {
            reverify["value"] = value;
            true
        }
        Err(e) => {
            reverify["error"] = e.to_string().into();
            false
        }
    };
    reverify["ok"] = ok.into();
    if a.flag("json") {
        println!(
            "{:#}",
            json!({"ok":true,"code":"repaired","artifact":rel,"checksum":current,"reverify":reverify})
        );
    } else {
        println!("Artifact {rel} verified (sha256 {checksum}).");
    }
    Ok(i32::from(!ok))
}
