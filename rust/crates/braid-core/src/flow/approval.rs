//! Approval is based on child execution evidence, not the parent's cached verification.
use super::{
    scheduler::{slot, waiting},
    staged::Definition,
    *,
};
use crate::board::delivery::{freshness, verification_result};

pub(super) fn child<'a>(jobs: &'a [Value], id: &str, t: &Value) -> FlowResult<Option<&'a Value>> {
    if !present(&t["job_id"]) {
        return Ok(None);
    }
    let mut matches = jobs.iter().filter(|j| j["id"] == t["job_id"]);
    let Some(j) = matches.next() else {
        return Ok(None);
    };
    let meta = &j["workflow_task"];
    check(
        matches.next().is_none()
            && j["flow_id"] == id
            && (meta["flow_id"].is_null() || meta["flow_id"] == id)
            && (meta["stage_key"].is_null() || meta["stage_key"] == t["stage_key"])
            && (meta["task_key"].is_null() || meta["task_key"] == t["task_key"])
            && (meta["execution_seq"].is_null() || meta["execution_seq"] == t["execution_seq"]),
        "stale_child",
    )?;
    Ok(Some(j))
}

fn clean(s: &str) -> String {
    redaction::redact(s, false)
}
fn files(j: &Value) -> Vec<String> {
    let mut out = vec![];
    for entry in list(&j["workspace_delta"]) {
        let p = clean(entry.as_str().unwrap_or_else(|| text(&entry["path"])));
        if !p.is_empty() && !out.contains(&p) {
            out.push(p);
        }
    }
    out
}
pub(super) fn current(j: &Value, live: &Value) -> Option<&'static str> {
    freshness(&j["verification"], &live[text(&j["cwd"])])
}

/// `live` is a fresh, trusted cwd → Git fingerprint map, never the recorded baseline.
pub fn evidence(
    def: &Definition,
    job: &Value,
    jobs: &[Value],
    outputs: &Value,
    live: &Value,
) -> Value {
    let w = &job["workflow"];
    let mut approvals = vec![];
    for k in waiting(w) {
        let Some(i) = def.stages().iter().position(|s| s["key"] == k) else {
            continue;
        };
        let gate = &w["stages"][i];
        let required = gate["verify_gate"] == "required";
        let mut sources = staged::deps(def.stages(), i);
        if required {
            for prior in list(&w["stages"]) {
                let name = text(&prior["key"]);
                if def.ancestors(i).contains(name)
                    && prior["phase"] == "done"
                    && !sources.iter().any(|s| s == name)
                {
                    sources.push(name.into());
                }
            }
        }
        let mut blocked = None;
        let mut dependencies = vec![];
        for name in sources {
            let Some(idx) = def.stages().iter().position(|s| s["key"] == name) else {
                continue;
            };
            let st = &w["stages"][idx];
            let s = &def.stages()[idx];
            let mut tasks = vec![];
            let mut changed = vec![];
            if st["phase"] == "done" {
                for task in list(&s["tasks"]) {
                    let key = slot(s, task);
                    let t = &w["tasks"][&key];
                    let j = child(jobs, text(&job["id"]), t)
                        .ok()
                        .flatten()
                        .unwrap_or(&Value::Null);
                    let v = &j["verification"];
                    let fresh = current(j, live);
                    let ok = verification_result(v);
                    let valid = ok == Some(true)
                        && fresh == Some("current")
                        && v["command"] == t["verify"]
                        && j["status"] == "done";
                    if required && present(&t["verify"]) && !valid {
                        blocked.get_or_insert(key);
                    }
                    let verification = if v.is_null() {
                        Value::Null
                    } else {
                        json!({"ok":ok,"command":clean(text(&v["command"])),"exit_code":v["exit_code"],"verified_at":v["verified_at"],"duration_ms":v["duration_ms"],"freshness":fresh})
                    };
                    let value = &outputs[&name][text(&task["key"])];
                    let mut excerpt = if value.is_null() || j.is_null() {
                        String::new()
                    } else {
                        clean(
                            &value
                                .as_str()
                                .map_or_else(|| value.to_string(), str::to_owned),
                        )
                        .split_whitespace()
                        .collect::<Vec<_>>()
                        .join(" ")
                    };
                    excerpt.truncate(excerpt.floor_char_boundary(280));
                    let paths = files(j);
                    for path in &paths {
                        if !changed.contains(path) {
                            changed.push(path.clone());
                        }
                    }
                    let mut item = json!({"task_key":t["task_key"],"job_id":t["job_id"],"execution_seq":t["execution_seq"],"target":first(&[&j["target"],&t["target"]]),
                    "model":j["model"],"status":first(&[&j["status"],&t["phase"]]),"summary_excerpt":excerpt,"changed_files":&paths[..paths.len().min(12)],"verification":verification});
                    let issue = if j.is_null() || fresh == Some("stale") {
                        "stale"
                    } else if ok == Some(false) {
                        "verification_failed"
                    } else if (!v.is_null() && (ok != Some(true) || fresh != Some("current")))
                        || (present(&t["verify"]) && !valid)
                    {
                        "verification_missing"
                    } else if excerpt.is_empty() {
                        "missing"
                    } else {
                        ""
                    };
                    if !issue.is_empty() {
                        item["issue"] = issue.into();
                    }
                    tasks.push(item);
                }
            }
            let mut dep = json!({"key":name,"title":clean(text(&st["title"])),"phase":st["phase"],"tasks":tasks,"changed_files_total":changed.len(),"changed_files":&changed[..changed.len().min(25)]});
            if st["fallback_routed"] == true {
                dep["fallback_routed"] = true.into();
            }
            dependencies.push(dep);
        }
        let mut entry = json!({"waiting_stage":{"key":k,"title":clean(text(&gate["title"]))},"dependencies":dependencies});
        if let Some(issue) = blocked {
            entry["verify_gate_blocked"] = issue.into();
        }
        approvals.push(entry);
    }
    let Some(primary) = approvals.first() else {
        return Value::Null;
    };
    let mut changed = vec![];
    let mut checks = vec![];
    let deps = list(&primary["dependencies"]);
    for dep in deps {
        for path in list(&dep["changed_files"]) {
            if !changed.contains(path) {
                changed.push(path.clone());
            }
        }
        for task in list(&dep["tasks"]) {
            if let Some(mut v) = task["verification"].as_object().cloned() {
                v.insert("stage_key".into(), dep["key"].clone());
                for k in ["task_key", "job_id"] {
                    v.insert(k.into(), task[k].clone());
                }
                checks.push(v);
            }
        }
    }
    json!({"approvals":approvals,"waiting_stage":primary["waiting_stage"],"previous_stage":deps.first(),"changed_files":&changed[..changed.len().min(25)],
        "changed_files_total":if deps.len()==1{deps[0]["changed_files_total"].clone()}else{json!(changed.len())},"verifications":checks})
}

pub(super) fn approve(
    w: &mut Value,
    evidence: &Value,
    requested: Option<&str>,
    at: &str,
) -> FlowResult<()> {
    let pending = list(&evidence["approvals"]);
    let approval = if let Some(k) = requested {
        pending.iter().find(|a| a["waiting_stage"]["key"] == k)
    } else if pending.len() == 1 {
        pending.first()
    } else {
        None
    }
    .ok_or("not_waiting_or_ambiguous")?;
    check(
        !present(&approval["verify_gate_blocked"]),
        "verify_gate_blocked",
    )?;
    for source in list(&approval["dependencies"]) {
        check(
            scheduler::finished(source)
                && list(&source["tasks"])
                    .iter()
                    .all(|t| t["issue"] != "stale" && t["status"] == "done"),
            "stale_evidence",
        )?;
    }
    let k = &approval["waiting_stage"]["key"];
    let st = w["stages"]
        .as_array_mut()
        .and_then(|v| v.iter_mut().find(|s| s["key"] == *k))
        .ok_or("unknown_stage")?;
    st["approved_at"] = at.into();
    st["approved_via"] = "cli".into();
    st["phase"] = "pending".into();
    w["phase"] = "running".into();
    w["waiting_stages"] = waiting(w).into();
    w["waiting_stage"] = w["waiting_stages"][0].clone();
    Ok(())
}
