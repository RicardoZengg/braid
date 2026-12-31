use super::{FlowResult, pid, required};
use braid_runtime::worker::FlowHost;
use serde_json::{Value, json};

pub(super) fn run(host: &mut Option<FlowHost>, op: &str, p: &Value) -> FlowResult<Value> {
    match op {
        "worker_register" => {
            if host.is_some() {
                return Err("stale_claim");
            }
            *host = FlowHost::register(required(&p["id"])?, pid(&p["pid"])?)
                .map_err(|_| "state_write")?;
            Ok(host
                .as_ref()
                .map_or_else(|| json!({"stale":true}), FlowHost::snapshot))
        }
        "worker_cancelled" => {
            Ok(json!({"cancelled":host.as_ref().ok_or("stale_claim")?.cancelled()}))
        }
        "settle_descendants" => {
            let settled = host
                .as_ref()
                .ok_or("stale_claim")?
                .settle()
                .map_err(|_| "state_write")?;
            Ok(json!({"ok":settled.ok,"remaining":settled.remaining}))
        }
        "worker_finish" => {
            let reason = p
                .get("reason")
                .filter(|v| !v.is_null())
                .map(required)
                .transpose()?;
            let body = p["body"].as_str().ok_or("invalid_input")?;
            let code = host
                .take()
                .ok_or("stale_claim")?
                .finish(reason, body)
                .map_err(|_| "state_write")?;
            Ok(json!({"code":code}))
        }
        _ => Err("unavailable"),
    }
}
