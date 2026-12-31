//! Host policy over bounded, non-secret facts. No shell, environment or filesystem access.
use super::*;

fn strings(v: &Value) -> ReadResult<Vec<&str>> {
    v.as_array().ok_or(INVALID)?.iter().map(text).collect()
}

pub(super) fn install_plan(p: &Value) -> ReadResult<Value> {
    let mut hosts = strings(&p["hosts"])?;
    let host = text(&p["host"])?;
    if host != "all" {
        hosts.retain(|id| *id == host);
        if hosts.is_empty() {
            return Err(INVALID);
        }
    }
    let force = flag(p, "force")?;
    let mut mount = Vec::new();
    let mut pin = Vec::new();
    for row in p["targets"].as_array().ok_or(INVALID)? {
        let id = text(&row["id"])?;
        let installed = flag(row, "installed")?;
        if installed && flag(row, "binary")? {
            pin.push(id);
        }
        if force || (installed && row["enabled"] != false) {
            mount.push(id);
        }
    }
    Ok(json!({"hosts":hosts,"mount":mount,"pin":pin,"registerDsh":host=="dsh"}))
}

pub(super) fn registration_receipt(p: &Value) -> ReadResult<Value> {
    let status = if flag(p, "dryRun")? {
        "prepared"
    } else if !flag(p, "attempted")? {
        "manual_step_required"
    } else if flag(p, "ok")? {
        "registered"
    } else {
        "failed"
    };
    let mut out = json!({"registration_status":status});
    if status == "failed" {
        out["error"] = p["error"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("registration command failed")
            .into();
    }
    if matches!(status, "failed" | "manual_step_required")
        && let Some(cmd) = p["nextCommand"].as_str().filter(|s| !s.is_empty())
    {
        out["next_command"] = cmd.into();
    }
    Ok(out)
}

pub(super) fn uninstall_scope(p: &Value) -> ReadResult<Value> {
    let owned = p["plugin"]["name"] == "braid"
        && match text(&p["host"])? {
            "agy" => p["plugin"]["repository"] == "https://github.com/RicardoZengg/braid",
            "codex" => {
                p["market"]["name"] == "braid-local"
                    && p["market"]["plugins"].as_array().is_some_and(|list| {
                        list.iter().any(|r| {
                            r["name"] == "braid" && r["source"]["path"] == "./plugins/braid"
                        })
                    })
            }
            _ => return Err(INVALID),
        };
    Ok(json!({"owned":owned}))
}

pub(super) fn cache_policy(p: &Value) -> ReadResult<Value> {
    let version = text(&p["version"])?;
    let managed = strings(&p["changed"])?.into_iter().all(|name| {
        name == ".mcp.json"
            || name.split_once(['/', '\\']).is_some_and(|(dir, _)| {
                matches!(dir, ".codex-plugin" | "assets" | "mcp" | "skills" | "ui")
            })
    });
    let allow = managed
        && ["bundle", "cache"]
            .iter()
            .all(|key| p[*key]["name"] == "braid" && p[*key]["version"] == version);
    Ok(json!({"allow":allow}))
}

pub(super) fn cli_contract(p: &Value) -> ReadResult<Value> {
    let output = p["output"].as_str().ok_or(INVALID)?;
    let missing: Vec<_> = strings(&p["requiredFlags"])?
        .into_iter()
        .filter(|flag| !output.contains(flag))
        .collect();
    Ok(json!({"missing":missing}))
}

pub(super) fn dsh_drift(p: &Value) -> ReadResult<Value> {
    let desktop = object(&p["desktop"])?;
    let headless = object(&p["headless"])?;
    let root = object(&p["root"])?;
    let mut available = strings(&headless["providers"])?;
    available.extend(strings(&root["providers"])?);
    let missing: Vec<_> = strings(&desktop["providers"])?
        .into_iter()
        .filter(|id| !available.contains(id))
        .collect();
    let a = &desktop["default_model"];
    let b = &headless["default_model"];
    let absent = !a.is_null() && b.is_null() && root["default_model"].is_null();
    let mismatch = absent
        || (!a.is_null()
            && !b.is_null()
            && (a["provider"] != b["provider"] || a["model"] != b["model"]));
    let mut codes = Vec::new();
    if flag(desktop, "exists")? {
        if flag(headless, "exists")? {
            if !missing.is_empty() {
                codes.push("missing_headless_providers");
            }
            if mismatch {
                codes.push("default_model_mismatch");
            }
        } else if !missing.is_empty() || absent {
            codes.push("headless_profile_missing");
        }
    }
    if flag(p, "homeExists")?
        && let Some(id) = p["provider"].as_str()
        && !id.is_empty()
        && id != "deepseek-official"
        && !available.contains(&id)
    {
        codes.push("configured_provider_missing_in_headless");
    }
    Ok(json!({"codes":codes,"missing":missing}))
}

pub(super) fn update_policy(p: &Value) -> ReadResult<Value> {
    let disabled = matches!(p["env"].as_str(), Some("1" | "true"))
        || (p["enabled"] == false && p["manual"] != true);
    let skip = if disabled {
        Some("disabled")
    } else if flag(p, "offline")? {
        Some("offline")
    } else if flag(p, "testEnv")? && !flag(p, "customUrl")? {
        Some("test-env")
    } else if p["fetch"] == false {
        Some("no-fetch")
    } else {
        None
    };
    let mut ttl = p["ttl"].as_f64().unwrap_or_default();
    if flag(p, "failed")? {
        ttl = ttl.min(600_000.0);
    }
    let cached = !flag(p, "force")? && p["age"].as_f64().is_some_and(|age| age < ttl);
    Ok(json!({"skip":skip,"cached":cached}))
}

pub(super) fn update_mode(p: &Value) -> ReadResult<Value> {
    let root = text(&p["root"])?;
    let (mode, reason) = match text(&p["host"])? {
        _ if flag(p, "git")? => ("local-git", Some("git-checkout")),
        "codex" if root.contains("/.codex/plugins/cache/braid/") => {
            ("codex-remote-cache", Some("codex-remote-plugin"))
        }
        "codex" => ("codex-local-marketplace", Some("codex-local-plugin")),
        "dsh" if root.contains("/.dsh/profiles/") && root.contains("/node_modules/") => {
            ("dsh-remote-plugin", Some("dsh-inprocess-plugin"))
        }
        "dsh" => ("dsh-local-path", Some("dsh-inprocess-plugin")),
        _ => (
            "global-npm",
            (!flag(p, "writable")?).then_some("readonly-prefix"),
        ),
    };
    Ok(json!({"install_mode":mode,"downgrade_reason":reason,"can_auto_update":reason.is_none()}))
}

// Version extraction is part of decoding the upstream release format in JS.
pub(super) fn compare_version(p: &Value) -> ReadResult<Value> {
    let key = |v: &Value| -> ReadResult<_> {
        let parts = v["parts"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .map(|n| n.as_u64().ok_or(INVALID))
            .collect::<ReadResult<Vec<_>>>()?;
        if parts.len() != 3 {
            return Err(INVALID);
        }
        let pre = v["pre"].as_str().ok_or(INVALID)?;
        Ok((parts, pre.is_empty(), pre.to_owned()))
    };
    let order = key(&p["a"])?.cmp(&key(&p["b"])?);
    Ok(json!({"order":order as i8}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn custom_release_url_respects_opt_out_offline_and_failure_backoff() {
        let mut facts = json!({
            "testEnv":true, "customUrl":true, "fetch":true, "age":null, "ttl":86400000
        });
        let policy = |p: &Value| update_policy(p).unwrap();
        assert_eq!(policy(&facts), json!({"skip":null,"cached":false}));
        facts["age"] = json!(600000);
        assert_eq!(policy(&facts)["cached"], true);
        facts["failed"] = json!(true);
        assert_eq!(policy(&facts)["cached"], false);
        facts["customUrl"] = json!(false);
        assert_eq!(policy(&facts)["skip"], "test-env");
        facts["offline"] = json!(true);
        assert_eq!(policy(&facts)["skip"], "offline");
        facts["manual"] = json!(true);
        facts["env"] = json!("1");
        assert_eq!(policy(&facts)["skip"], "disabled");
    }

    #[test]
    fn compare_release_parts_before_prerelease_labels() {
        let a = json!({"parts":[9,9,9],"pre":""});
        for (b, order) in [
            (json!({"parts":[9,9,9],"pre":"rc.1"}), 1),
            (json!({"parts":[10,0,0],"pre":"beta"}), -1),
        ] {
            assert_eq!(
                compare_version(&json!({"a":a,"b":b})).unwrap()["order"],
                order
            );
        }
        assert!(compare_version(&json!({"a":a,"b":{"parts":[1],"pre":""}})).is_err());
    }
}
