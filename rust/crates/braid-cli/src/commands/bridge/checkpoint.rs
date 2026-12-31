use super::{FlowResult, Value, json, required, text};
use crate::commands::flow::verification;
use braid_core::{board::delivery, reader::policy::agent_ids};
use braid_runtime::delivery::format_verification_footer;

pub(super) fn run(op: &str, p: &Value) -> FlowResult<Value> {
    match op {
        "checkpoint_job_id" => {
            let target = required(&p["target"])?;
            if !agent_ids().iter().any(|id| id == target) {
                return Err("invalid_input");
            }
            Ok(json!({"jobId":format!("{target}-{}", crate::new_id())}))
        }
        "checkpoint_evidence" => {
            let job = p
                .get("job")
                .filter(|j| j.is_object())
                .ok_or("invalid_input")?;
            let v = &job["verification"];
            let cwd = text(&job["cwd"]);
            let mut live = p["live"].clone();
            if live.is_null() && !cwd.is_empty() && v["verified_at"].is_string() {
                let snapshots =
                    verification::live(std::slice::from_ref(job), text(&job["flow_id"]));
                live = snapshots[cwd].clone();
            }
            let paths: Vec<_> = delivery::paths(p, None)
                .iter()
                .map(|s| crate::redact(s))
                .collect();
            Ok(json!({
                "live": live,
                "ok": delivery::verification_result(v),
                "freshness": delivery::freshness(v, &live),
                "footer": format_verification_footer(v),
                "paths": paths,
            }))
        }
        _ => Err("unavailable"),
    }
}
