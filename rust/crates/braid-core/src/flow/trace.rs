use super::{scheduler::slot, staged::Definition, *};

pub fn graph(def: &Definition, w: &Value) -> Value {
    let base = def.initial();
    let mut stages = vec![];
    for (i, s) in def.stages().iter().enumerate() {
        let st = &w["stages"][i];
        let iso = &base["stages"][i];
        let mut row = json!({"key":s["key"],"title":s["title"],"dependsOn":iso["depends_on"],"requiresApproval":s["requiresApproval"],
            "phase":st["phase"].as_str().unwrap_or(if w.is_null(){"planned"}else{"pending"})});
        if def.value()["parallelStages"] == true
            && def.stages().iter().enumerate().any(|(j, other)| {
                i != j
                    && !def.ancestors(i).contains(text(&other["key"]))
                    && !def.ancestors(j).contains(text(&s["key"]))
            })
        {
            row["parallel"] = true.into();
        }
        for (k, v) in [
            ("readonly", &iso["readonly"]),
            ("worktrees", &iso["worktrees"]),
            ("maxRetryRounds", &iso["max_retries"]),
            ("when", &s["when"]),
            ("onFail", &s["onFail"]),
            ("skippedReason", &st["skipped_reason"]),
            ("fallbackTarget", &st["fallback_target"]),
        ] {
            if present(v) && v != &json!([]) {
                row[k] = v.clone();
            }
        }
        let n = list(&s["tasks"])
            .iter()
            .map(|t| status::rounds(&w["tasks"][slot(s, t)]))
            .max()
            .unwrap_or(0);
        if n > 1 {
            row["rounds"] = n.into();
        }
        stages.push(row);
    }
    let mut graph = json!({"stages":stages,"waitingStages":list(&w["waiting_stages"]),"recoveredViaFallback":list(&w["recovered_via_fallback"])});
    for k in ["parallelStages", "onBranchFail"] {
        if let Some(v) = def.value().get(k) {
            graph[k] = v.clone();
        }
    }
    graph
}

pub fn create(id: &str, name: &str, at: &str) -> Value {
    json!({"version":1,"flowId":id,"flowName":name,"startedAt":at,"finishedAt":null,"steps":[]})
}
fn duration(v: &Value) -> Option<i64> {
    time::epoch(&v["finishedAt"])?
        .checked_sub(time::epoch(&v["startedAt"])?)
        .filter(|n| *n >= 0)
}
pub fn record(trace: &mut Value, raw: &Value) -> FlowResult<()> {
    let steps = trace
        .get_mut("steps")
        .and_then(Value::as_array_mut)
        .ok_or("invalid_trace")?;
    let stage = raw["stage"].as_str().unwrap_or("step");
    let mut step = json!({"stage":stage,"group":stage.split(':').next(),"groupId":raw["groupId"],"role":raw["role"],"target":raw["target"],"model":raw["model"],"effort":raw["effort"],
        "jobId":raw["jobId"],"status":raw["status"].as_str().unwrap_or("done"),"startedAt":raw["startedAt"],"finishedAt":raw["finishedAt"],
        "durationMs":raw["durationMs"].as_i64().or_else(||duration(raw)).unwrap_or_default().max(0),"verdict":raw["verdict"],"summary":redaction::redact(text(&raw["summary"]).trim(),false)});
    for k in ["round", "retryMode"] {
        if !raw[k].is_null() {
            step[k] = raw[k].clone();
        }
    }
    if let Some(old) = steps
        .iter_mut()
        .find(|v| present(&step["jobId"]) && v["jobId"] == step["jobId"])
    {
        *old = step;
    } else {
        steps.push(step);
    }
    Ok(())
}
pub fn merge_spawned(trace: &mut Value, jobs: &[Value]) -> FlowResult<()> {
    for j in jobs {
        if j["flow_id"] != trace["flowId"]
            || !present(&j["parent_job_id"])
            || j["parent_job_id"] == trace["flowId"]
        {
            continue;
        }
        let steps = list(&trace["steps"]);
        if steps.iter().any(|s| s["jobId"] == j["id"]) {
            continue;
        }
        let group = steps
            .iter()
            .find(|s| s["jobId"] == j["parent_job_id"])
            .map(|s| s["groupId"].clone());
        let role = first(&[&j["flow_role"], &j["target"]]);
        let stage = format!(
            "{}:{}",
            j["flow_stage"].as_str().unwrap_or("orchestrate"),
            text(role)
        );
        record(
            trace,
            &json!({"stage":stage,"groupId":group,"role":role,"target":j["target"],"model":j["model"],"effort":j["effort"],"jobId":j["id"],"status":j["status"],"startedAt":j["started_at"],"finishedAt":j["finished_at"]}),
        )?;
    }
    trace
        .get_mut("steps")
        .and_then(Value::as_array_mut)
        .ok_or("invalid_trace")?
        .sort_by_key(|s| time::epoch(&s["startedAt"]));
    Ok(())
}
