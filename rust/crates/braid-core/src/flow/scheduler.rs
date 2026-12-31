use super::{
    staged::{Definition, deps},
    *,
};
use std::collections::HashMap;

pub(super) fn slot(s: &Value, t: &Value) -> String {
    format!("{}/{}", text(&s["key"]), text(&t["key"]))
}
pub(super) fn active(t: &Value) -> bool {
    matches!(text(&t["phase"]), "claimed" | "running")
}
pub(super) fn finished(s: &Value) -> bool {
    matches!(text(&s["phase"]), "done" | "skipped")
        || (s["phase"] == "failed" && s["fallback_routed"] == true)
}
pub(super) fn waiting(w: &Value) -> Vec<Value> {
    if matches!(text(&w["phase"]), "done" | "failed" | "canceled") {
        return vec![];
    }
    list(&w["stages"])
        .iter()
        .filter(|s| s["phase"] == "waiting_approval" && s["approved_at"].is_null())
        .map(|s| s["key"].clone())
        .collect()
}
fn stage<'a>(wf: &'a Value, k: &str) -> &'a Value {
    list(&wf["stages"])
        .iter()
        .find(|s| s["key"] == k)
        .unwrap_or(&Value::Null)
}
fn skip(wf: &mut Value, i: usize, s: &Value, why: &str, at: &str) {
    let st = &mut wf["stages"][i];
    st["phase"] = "skipped".into();
    st["skipped_reason"] = why.into();
    st["finished_at"] = at.into();
    for t in list(&s["tasks"]) {
        wf["tasks"][slot(s, t)]["phase"] = "skipped".into();
    }
}
fn when(w: &Value, wf: &Value, outputs: &Value) -> Option<bool> {
    let s = text(&w["stage"]);
    let source = stage(wf, s);
    if !finished(source) && source["phase"] != "failed" {
        return None;
    }
    let (state, val) = if let Some(t) = w["task"].as_str() {
        (&wf["tasks"][format!("{s}/{t}")], &outputs[s][t])
    } else {
        (source, &outputs[s])
    };
    Some(
        state["phase"] == w["status"]
            && w["match"].as_str().is_none_or(|m| {
                !val.is_null()
                    && val
                        .as_str()
                        .map_or_else(|| val.to_string().contains(m), |v| v.contains(m))
            }),
    )
}

fn observe(task: &Value, t: &mut Value, o: &Value, expired: bool) {
    if !present(&t["job_id"])
        || o["job_id"] != t["job_id"]
        || (!o["execution_seq"].is_null() && o["execution_seq"] != t["execution_seq"])
    {
        return;
    }
    if t["phase"] == "done" && o["status"] == "done" && o.get("verification").is_some() {
        t["verification"] = o["verification"].clone();
    }
    if !active(t) {
        return;
    }
    if o["status"] == "done"
        && present(&task["verify"])
        && present(&task["retry"])
        && o["verification"].is_null()
        && !expired
    {
        return;
    }
    if let Some(d) = retry::decide(task, t, o) {
        let mut attempts = list(&t["attempts"]).to_vec();
        attempts.push(d["attempt"].clone());
        t["attempts"] = attempts.into();
        if d["action"] == "stop" {
            t["phase"] = "failed".into();
            t["stop_reason"] = d["stop_reason"].clone();
            t["error"] = d["stop_reason"].clone();
        } else {
            t["round"] = d["next_round"].clone();
            t["retry_mode"] = d["mode"].clone();
            t["active_target"] = d["target"].clone();
            t["retry_reason"] = d["reason"].clone();
            requeue(t, o);
        }
        return;
    }
    match text(&o["status"]) {
        "done" => {
            if !task["schema"].is_null() && !present(&o["result_ref"]) {
                if present(&o["conversation_id"]) && t["schema_repair_attempted"] != true {
                    t["schema_repair_attempted"] = true.into();
                    t["repair_pending"] = true.into();
                    requeue(t, o);
                } else {
                    t["phase"] = "failed".into();
                    t["error"] = "missing structured result".into();
                }
                return;
            }
            t["phase"] = "done".into();
            t["result_ref"] = o["result_ref"].clone();
            if o.get("verification").is_some() {
                t["verification"] = o["verification"].clone();
            }
            if task["retry"].is_object() {
                let mut a = list(&t["attempts"]).to_vec();
                a.push(json!({"round":t["round"].as_u64().unwrap_or(1),"job_id":o["job_id"],"status":"done","target":task["target"],
                    "mode":t["retry_mode"].as_str().unwrap_or("initial"),"verify_ok":o["verification"]["ok"],"error_sig":null,"error":null,"finished_at":o["finished_at"]}));
                t["attempts"] = a.into();
            }
        }
        "running" => t["phase"] = "running".into(),
        "failed" | "error" | "attention" | "crashed" | "canceled" => {
            t["phase"] = if o["status"] == "attention" {
                "attention"
            } else {
                "failed"
            }
            .into();
            t["error"] = first(&[&o["error"], &o["status"]]).clone();
        }
        _ => (),
    }
}
fn requeue(t: &mut Value, o: &Value) {
    t["prior_job_id"] = o["job_id"].clone();
    t["phase"] = "pending".into();
    for k in ["job_id", "result_ref", "verification", "error"] {
        t[k] = Value::Null;
    }
}

impl Definition {
    pub fn initial(&self) -> Value {
        let mut tasks = json!({});
        let mut stages = vec![];
        for (i, s) in self.stages().iter().enumerate() {
            let mut readonly = true;
            let mut trees = vec![];
            let mut max = 1;
            for t in list(&s["tasks"]) {
                let mut entry = json!({"stage_key":s["key"],"task_key":t["key"],"target":t["target"],"pool":t["pool"],"phase":"pending","job_id":null,"result_ref":null,"error":null});
                if present(&t["verify"]) {
                    entry["verify"] = t["verify"].clone();
                }
                tasks[slot(s, t)] = entry;
                max = max.max(t["retry"]["maxRounds"].as_u64().unwrap_or(1));
                if t["readonly"] != true {
                    readonly = false;
                    let name = t["worktree"].as_str().unwrap_or("auto");
                    if present(&t["worktree"]) && !trees.contains(&name) {
                        trees.push(name);
                    }
                }
            }
            let mut st = json!({"key":s["key"],"title":s["title"],"requires_approval":s["requiresApproval"],"verify_gate":s["verifyGate"],
                "depends_on":deps(self.stages(),i),"phase":"pending","approved_at":null,"approved_via":null,"error":null,
                "started_at":null,"finished_at":null,"readonly":readonly,"worktrees":trees});
            if max > 1 {
                st["max_retries"] = max.into();
            }
            stages.push(st);
        }
        json!({"version":1,"definition_hash":self.value()["definitionHash"],"phase":"running","waiting_stage":null,
            "waiting_stages":[],"execution_seq":1,"pools":self.value()["pools"],"stages":stages,"tasks":tasks,"error":null})
    }
    pub(super) fn compatible(&self, w: &Value) -> FlowResult<()> {
        check(
            w["version"] == 1
                && w["definition_hash"] == self.value()["definitionHash"]
                && w["pools"] == self.value()["pools"],
            "staged_flow_conflict",
        )?;
        let initial = self.initial();
        check(
            w["execution_seq"]
                .as_u64()
                .is_some_and(|n| (1..crate::MAX_JS_SAFE_INTEGER).contains(&n))
                && list(&w["stages"]).len() == self.stages().len(),
            "invalid_checkpoint",
        )?;
        for (i, s) in self.stages().iter().enumerate() {
            let st = &w["stages"][i];
            check(
                ["key", "depends_on", "verify_gate", "requires_approval"]
                    .iter()
                    .all(|k| st[k] == initial["stages"][i][k]),
                "invalid_checkpoint",
            )?;
            for t in list(&s["tasks"]) {
                let name = slot(s, t);
                let task = &w["tasks"][&name];
                check(
                    ["stage_key", "task_key", "target", "pool", "verify"]
                        .iter()
                        .all(|k| task[k] == initial["tasks"][&name][k]),
                    "invalid_checkpoint",
                )?;
            }
        }
        check(
            w["tasks"].as_object().map(|m| m.len())
                == initial["tasks"].as_object().map(|m| m.len()),
            "invalid_checkpoint",
        )
    }
    fn gate(&self, i: usize, w: &Value) -> Option<Value> {
        let mut missing = None;
        for (j, s) in self.stages()[..i].iter().enumerate() {
            if !self.ancestors(i).contains(text(&s["key"])) || w["stages"][j]["phase"] != "done" {
                continue;
            }
            for t in list(&s["tasks"]).iter().filter(|t| present(&t["verify"])) {
                let task = &w["tasks"][slot(s, t)];
                let v = &task["verification"];
                if v["command"] == t["verify"]
                    && crate::board::delivery::verification_result(v) == Some(true)
                {
                    continue;
                }
                let mut issue = json!({"code":"verify_gate_blocked","stage":s["key"],"task":t["key"],"target":t["target"],"job_id":task["job_id"],"command":t["verify"],"gate_stage":self.stages()[i]["key"],"reason":"missing"});
                if v["ok"] == false && (!present(&v["command"]) || v["command"] == t["verify"]) {
                    issue["reason"] = "failed".into();
                    return Some(issue);
                }
                missing.get_or_insert(issue);
            }
        }
        missing
    }
    fn fallback(&self, i: usize, w: &mut Value, to: &str, at: &str) {
        let st = &mut w["stages"][i];
        st["fallback_target"] = to.into();
        st["fallback_routed"] = true.into();
        let from = text(&self.stages()[i]["key"]);
        let rec = json!({"from":from,"to":to,"error":st["error"]});
        let mut history = list(&w["recovered_via_fallback"]).to_vec();
        history.push(rec);
        w["recovered_via_fallback"] = history.into();
        for (j, s) in self.stages().iter().enumerate().skip(i + 1) {
            if self.value()["parallelStages"] == true {
                if s["key"] == to
                    || !self.ancestors(j).contains(from)
                    || self.ancestors(j).contains(to)
                {
                    continue;
                }
            } else if s["key"] == to {
                break;
            }
            if matches!(
                text(&w["stages"][j]["phase"]),
                "pending" | "waiting_approval"
            ) {
                skip(w, j, s, &format!("on_fail_goto:{to}"), at);
            }
        }
    }
    /// Pure snapshot reduction. Disk admission commits returned slots before any dispatch.
    pub fn reduce(
        &self,
        snapshot: &Value,
        obs: &Value,
        options: &Value,
        at: &str,
    ) -> FlowResult<Value> {
        self.compatible(snapshot)?;
        check(snapshot["phase"] != "canceled", "closed")?;
        let mut w = snapshot.clone();
        let parallel = self.value()["parallelStages"] == true;
        let expired = options["verificationExpired"] == true;
        let mut usage = HashMap::<String, u64>::new();
        let mut active_ids = vec![];
        for s in self.stages() {
            for t in list(&s["tasks"]) {
                let k = slot(s, t);
                let state = &mut w["tasks"][&k];
                observe(t, state, &obs[&k], expired);
                if active(state) {
                    *usage.entry(text(&t["pool"]).into()).or_default() += 1;
                    active_ids.push(state["job_id"].clone());
                }
            }
        }
        let mut dispatch = vec![];
        let mut failures = vec![];
        let mut entered = vec![];
        let mut verifying = false;
        'stages: for (i, s) in self.stages().iter().enumerate() {
            let st = &w["stages"][i];
            if finished(st) {
                continue;
            }
            if st["phase"] == "failed"
                || (st["phase"] == "attention" && w["gate_blocked"]["gate_stage"] != s["key"])
            {
                failures.push(i);
                if !parallel {
                    break;
                }
                continue;
            }
            for dep in deps(self.stages(), i) {
                let d = stage(&w, &dep);
                if d["phase"] == "failed"
                    && d["fallback_routed"] != true
                    && !(s["when"]["stage"] == dep && s["when"]["status"] == "failed")
                {
                    skip(&mut w, i, s, &format!("upstream_failed:{dep}"), at);
                    continue 'stages;
                }
                if text(&d["skipped_reason"]).starts_with("upstream_failed:") {
                    let why = text(&d["skipped_reason"]).to_owned();
                    skip(&mut w, i, s, &why, at);
                    continue 'stages;
                }
                if !finished(d) && d["phase"] != "failed" {
                    continue 'stages;
                }
            }
            if st["phase"] == "pending" && s.get("when").is_some() {
                match when(&s["when"], &w, &options["stageOutputs"]) {
                    None => continue,
                    Some(false) => {
                        skip(&mut w, i, s, "when_unmet", at);
                        continue;
                    }
                    Some(true) => (),
                }
            }
            if st["phase"] != "running" && s["verifyGate"] == "required" {
                if w["gate_blocked"]["gate_stage"] == s["key"] {
                    remove(&mut w, &["gate_blocked"]);
                    w["stages"][i]["phase"] = "pending".into();
                    w["stages"][i]["error"] = Value::Null;
                }
                if let Some(issue) = self.gate(i, &w) {
                    if issue["reason"] == "missing" && !expired {
                        verifying = true;
                    } else {
                        w["gate_blocked"] = issue;
                        w["stages"][i]["phase"] = "attention".into();
                        w["stages"][i]["error"] = "verify_gate_blocked".into();
                        w["stages"][i]["finished_at"] = at.into();
                        failures.push(i);
                    }
                    if !parallel {
                        break;
                    }
                    continue;
                }
            }
            let st = &mut w["stages"][i];
            if s["requiresApproval"] == true && st["approved_at"].is_null() {
                if st["phase"] != "waiting_approval" {
                    entered.push(s["key"].clone());
                }
                st["phase"] = "waiting_approval".into();
                if !parallel {
                    break;
                }
                continue;
            }
            let tasks = list(&s["tasks"]);
            if let Some(bad) = tasks
                .iter()
                .map(|t| &w["tasks"][slot(s, t)])
                .find(|t| matches!(text(&t["phase"]), "failed" | "attention"))
            {
                let phase = bad["phase"].clone();
                let error = bad["error"].clone();
                let st = &mut w["stages"][i];
                st["phase"] = phase;
                st["error"] = error;
                st["finished_at"] = at.into();
                if st["phase"] == "failed"
                    && let Some(to) = s["onFail"]["goto"].as_str()
                {
                    self.fallback(i, &mut w, to, at);
                    continue;
                }
                failures.push(i);
                if !parallel {
                    break;
                }
                continue;
            }
            if tasks
                .iter()
                .all(|t| w["tasks"][slot(s, t)]["phase"] == "done")
            {
                w["stages"][i]["phase"] = "done".into();
                w["stages"][i]["finished_at"] = at.into();
                continue;
            }
            let st = &mut w["stages"][i];
            st["phase"] = "running".into();
            if st["started_at"].is_null() {
                st["started_at"] = at.into();
            }
            for t in tasks {
                let k = slot(s, t);
                let pool = text(&t["pool"]);
                let used = usage.entry(pool.into()).or_default();
                if w["tasks"][&k]["phase"] != "pending"
                    || w["pools"][pool].as_u64().is_some_and(|cap| *used >= cap)
                {
                    continue;
                }
                *used += 1;
                dispatch.push(json!({"stageKey":s["key"],"slot":k,"task":t}));
            }
            if !parallel {
                break;
            }
        }
        w["phase"] = "running".into();
        w["error"] = Value::Null;
        let mut pending = waiting(&w);
        let mut cancel = vec![];
        let busy = !active_ids.is_empty() || !dispatch.is_empty();
        if !failures.is_empty() && (!busy || self.value()["onBranchFail"] != "settleAll") {
            pending.clear();
            dispatch.clear();
            cancel = active_ids;
            w["error"] = w["stages"][failures[0]]["error"].clone();
            w["phase"] = if !cancel.is_empty() {
                "canceling_siblings"
            } else if failures
                .iter()
                .any(|i| w["stages"][*i]["phase"] == "attention")
            {
                "attention"
            } else {
                "failed"
            }
            .into();
        } else if !busy && !pending.is_empty() {
            w["phase"] = "waiting_approval".into();
        } else if !busy && list(&w["stages"]).iter().all(finished) {
            w["phase"] = "done".into();
        }
        w["waiting_stage"] = pending.first().cloned().unwrap_or_default();
        w["waiting_stages"] = pending.into();
        Ok(
            json!({"next":w,"toDispatch":dispatch,"enteredApproval":entered.first(),"enteredApprovals":entered,"cancelJobIds":cancel,"waitingForVerification":verifying,"gateBlocked":w["gate_blocked"]}),
        )
    }
}
