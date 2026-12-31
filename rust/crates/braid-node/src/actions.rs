use super::*;
use braid_core::dispatch::{self, Entry, Scope};

fn scope(p: &Value) -> ReadResult<Scope> {
    let mut scope = Scope::new(
        Path::new(text(&p["home"])?),
        Path::new(text(&p["root"])?),
        text(&p["now"])?,
        object(&p["facts"])?.clone(),
    )?;
    scope.entry = match p.get("entry") {
        None => Entry::Cli,
        Some(entry) if entry == "control" => Entry::Control,
        Some(entry) if entry == "cli" => Entry::Cli,
        _ => return Err(INVALID),
    };
    Ok(scope)
}

fn dispatch_plan(p: &Value) -> ReadResult<Value> {
    let plan = match text(&p["action"])? {
        "send" => dispatch::dispatch_send,
        "continue" => dispatch::continue_job,
        "restart" => dispatch::dispatch_restart,
        "handoff" => dispatch::dispatch_handoff,
        "fork" => dispatch::dispatch_fork,
        _ => return Err(INVALID),
    }(&scope(p)?, object(&p["request"])?, text(&p["id"])?)?;
    Ok(json!({"spec":plan.spec(),"input":plan.input()}))
}

const ACTIONS: &[(&str, Query)] = &[
    ("install_plan", admin::install_plan),
    ("registration_receipt", admin::registration_receipt),
    ("uninstall_scope", admin::uninstall_scope),
    ("codex_cache_policy", admin::cache_policy),
    ("cli_contract", admin::cli_contract),
    ("dsh_drift", admin::dsh_drift),
    ("update_policy", admin::update_policy),
    ("update_mode", admin::update_mode),
    ("compare_version", admin::compare_version),
    ("dispatch_plan", dispatch_plan),
    ("recovery_selection", |p| {
        dispatch::recovery_selection(&scope(p)?, text(&p["id"])?)
    }),
    ("steer_preview", |p| {
        dispatch::preview_steer(&scope(p)?, object(&p["request"])?)
    }),
    ("callback_retry_policy", |p| {
        let reason = observation::callback_retry_reason(
            object(&p["job"])?,
            object(&p["callbacks"])?,
            text(&p["kind"])?,
            p["attemptId"].as_str(),
        );
        Ok(json!({"reason":reason}))
    }),
];

// Do not advertise plans or management decisions as P3 read-only operations.
#[napi_derive::napi]
pub fn get_action_handshake_json() -> String {
    json!({"version":CORE_CONTRACT_VERSION,"operations":ACTIONS.iter().map(|(op,_)|op).collect::<Vec<_>>()}).to_string()
}

#[napi_derive::napi]
pub fn invoke_core_action_json(request_json: String) -> String {
    query_response(parse_request(&request_json, "action").and_then(|request| {
        let (_, action) = ACTIONS
            .iter()
            .find(|(name, _)| request["operation"] == *name)
            .ok_or(UNAVAILABLE)?;
        action(&request["payload"]).map(|value| value.to_string())
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn invoke(operation: &str, payload: Value) -> Value {
        let request = json!({
            "version": CORE_CONTRACT_VERSION, "kind": "action", "operation": operation,
            "payload": payload,
        });
        serde_json::from_str(&invoke_core_action_json(request.to_string())).unwrap()
    }

    #[test]
    fn handshake_separates_actions_from_readonly_queries() {
        let actions: Value = serde_json::from_str(&get_action_handshake_json()).unwrap();
        let queries: Value = serde_json::from_str(&get_handshake_json()).unwrap();
        assert_eq!(actions["version"], CORE_CONTRACT_VERSION);
        for name in ["install_plan", "update_policy", "dispatch_plan"] {
            assert!(
                actions["operations"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(name))
            );
            assert!(
                !queries["operations"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(name))
            );
        }
        assert_eq!(
            invoke("unknown", json!({}))["error"]["category"],
            "capability_unavailable"
        );
        let rejected = invoke("dispatch_plan", json!({"action":"send"}));
        assert_eq!(rejected["error"]["category"], "invalid_input");
        assert_eq!(rejected["error"]["effect"], "not_applied");
    }

    #[test]
    fn install_filters_targets_and_preserves_manual_recovery() {
        let plan = invoke(
            "install_plan",
            json!({
                "host":"dsh", "hosts":["agy", "dsh"], "targets":[
                    {"id":"agy", "installed":true, "enabled":false, "binary":true},
                    {"id":"codex", "installed":true}, {"id":"claude", "installed":false}
                ]
            }),
        );
        assert_eq!(
            plan["result"],
            json!({
                "hosts":["dsh"], "mount":["codex"], "pin":["agy"], "registerDsh":true
            })
        );
        let receipt = invoke(
            "registration_receipt",
            json!({
                "attempted":true, "ok":false, "nextCommand":"retry"
            }),
        );
        assert_eq!(receipt["result"]["registration_status"], "failed");
        assert_eq!(receipt["result"]["next_command"], "retry");
    }
}
