//! One worker turn: reconcile registered children, reduce, commit intents, then return launches.
use super::{
    checkpoint::{Store, read_json, worker, write},
    scheduler::{active, slot},
    *,
};
use crate::dispatch;

fn render(
    task: &Value,
    w: &Value,
    base: &str,
    outputs: &Value,
    prev: Option<&Value>,
) -> FlowResult<String> {
    let mut prompt = text(&task["prompt"]).replace("{{prompt}}", base);
    let skipped = |k: &str| {
        list(&w["stages"])
            .iter()
            .any(|s| s["key"] == k && s["phase"] == "skipped")
    };
    for input in list(&task["inputs"]) {
        let key = text(&input["stageKey"]);
        if !skipped(key) {
            check(
                outputs.get(key).is_some()
                    && input["taskKey"]
                        .as_str()
                        .is_none_or(|t| outputs[key].get(t).is_some()),
                "missing_input",
            )?;
        }
    }
    let pretty = |v: &Value| serde_json::to_string_pretty(v).expect("JSON value");
    if let Some(k) = prev.map(|s| text(&s["key"])) {
        if skipped(k) {
            prompt = prompt.replace("{{prev}}", "");
        } else if let Some(v) = outputs.get(k) {
            prompt = prompt.replace("{{prev}}", &pretty(v));
        }
    }
    let mut out = String::new();
    let mut rest = prompt.as_str();
    while let Some((before, after)) = rest.split_once("{{stages.") {
        let Some((path, tail)) = after.split_once("}}") else {
            break;
        };
        out.push_str(before);
        rest = tail;
        let (s, t) = path
            .split_once('.')
            .map_or((path, None), |(s, t)| (s, Some(t)));
        if skipped(s) {
            continue;
        }
        if let Some(v) = outputs.get(s).and_then(|v| t.map_or(Some(v), |k| v.get(k))) {
            if t.is_some()
                && let Some(s) = v.as_str()
            {
                out.push_str(s);
            } else {
                out.push_str(&pretty(v));
            }
        } else {
            out.push_str(&format!("{{{{stages.{path}}}}}"));
        }
    }
    out.push_str(rest);
    Ok(schema::instruct(&out, &task["schema"]))
}

impl Store<'_> {
    fn observe(&self, w: &Value, jobs: &[Value], trace: &mut Value) -> FlowResult<(Value, Value)> {
        let mut obs = json!({});
        let mut outputs = self.outputs(w, jobs)?;
        for s in self.def.stages() {
            for task in list(&s["tasks"]) {
                let name = slot(s, task);
                let t = &w["tasks"][&name];
                if !active(t) && t["phase"] != "done" {
                    continue;
                }
                let Some(child) = approval::child(jobs, self.id, t)? else {
                    continue;
                };
                let mut v = child["verification"].clone();
                if !v.is_null() {
                    v["ok"] = json!(crate::board::delivery::verification_result(&v));
                    if v["ok"] == true && approval::current(child, &self.live) != Some("current") {
                        v["ok"] = Value::Null;
                    }
                }
                let mut o = json!({"job_id":child["id"],"execution_seq":child["workflow_task"]["execution_seq"],"status":child["status"],
                "target":child["target"],"error":child["reason"],"verification":v,"context_window":child["context_window"],"stuck_notice":child["stuck_notice"],
                "conversation_id":child["conversation_id"],"finished_at":child["finished_at"]});
                if active(t) && child["status"] != "running" {
                    let mut ok = child["status"] == "done";
                    if ok && retry::decide(task, t, &o).is_none() {
                        let raw = self.body(child).unwrap_or_default();
                        let value = if task["schema"].is_null() {
                            Some(json!(raw))
                        } else {
                            schema::parse(&raw, &task["schema"]).ok()
                        };
                        if let Some(value) = value {
                            if !task["schema"].is_null() {
                                let file = self.dir.join("jobs").join(format!(
                                    "{}.{}.{}.{}.result.json",
                                    self.id,
                                    text(&s["key"]),
                                    text(&task["key"]),
                                    key(text(&child["id"]))?
                                ));
                                write(&file, &value)?;
                                o["result_ref"] = json!(file);
                            }
                            outputs[text(&s["key"])][text(&task["key"])] = value;
                        } else {
                            ok = false;
                            o["error"] = "invalid structured output".into();
                        }
                    } else {
                        ok = false;
                    }
                    let mut step = json!({"stage":s["key"],"role":task["key"],"target":child["target"],"model":first(&[&child["model"],&task["model"]]),
                    "status":if ok{"done"}else{"error"},"jobId":child["id"],"startedAt":child["started_at"],"finishedAt":child["finished_at"],"retryMode":t["retry_mode"],"summary":o["error"]});
                    if task["retry"].is_object() {
                        step["round"] = t["round"].as_u64().unwrap_or(1).into();
                    }
                    trace::record(trace, &step)?;
                }
                obs[name] = o;
            }
        }
        Ok((obs, outputs))
    }

    fn intent(
        &self,
        j: &Value,
        jobs: &[Value],
        item: &Value,
        outputs: &Value,
        spec: &Value,
        at: &str,
    ) -> FlowResult<Value> {
        let w = &j["workflow"];
        let task = &item["task"];
        let t = &w["tasks"][text(&item["slot"])];
        let i = self
            .def
            .stages()
            .iter()
            .position(|s| s["key"] == item["stageKey"])
            .ok_or("unknown_stage")?;
        let prior = jobs
            .iter()
            .find(|c| c["id"] == t["prior_job_id"] && c["flow_id"] == self.id)
            .unwrap_or(&Value::Null);
        let repair = t["repair_pending"] == true;
        let continuation = repair || t["retry_mode"] == "continue";
        if continuation {
            check(present(&prior["conversation_id"]), "missing_session")?;
        }
        let target = first(&[&t["active_target"], &task["target"]]);
        let mut prompt = render(
            task,
            w,
            text(&spec["prompt"]),
            outputs,
            i.checked_sub(1).map(|p| &self.def.stages()[p]),
        )?;
        let mut role = text(&task["key"]).to_owned();
        if repair {
            role.push_str(":schema-repair");
            prompt = schema::repair_prompt(&task["schema"], "invalid JSON payload");
        } else if let Some(last) = list(&t["attempts"]).last() {
            prompt = format!(
                "[Bounded retry {}/{}: {}]\nPrevious job: {}\nFailure: {}\nFix the failure and verify locally.\n\n{prompt}",
                t["round"],
                task["retry"]["maxRounds"],
                text(&t["retry_mode"]),
                text(&prior["id"]),
                text(&last["error"])
            );
        }
        let stamp: String = at
            .chars()
            .filter(char::is_ascii_digit)
            .skip(2)
            .take(12)
            .collect();
        let id = format!("{}-{stamp}-{}", text(target), &nonce()[..6]);
        check(
            !jobs.iter().any(|c| c["id"] == id)
                && !self
                    .dirs()
                    .any(|d| d.join("jobs").join(format!("{id}.spec.json")).exists()),
            "duplicate_job",
        )?;
        let timeout = crate::lifecycle::parse_valid_send_timeout(
            &task["timeout"],
            spec["defaultTimeout"].as_str().unwrap_or("none"),
        )?;
        let meta = json!({"flowId":self.id,"parentJobId":self.id,"flowStage":item["stageKey"],"flowRole":role,"ownerPid":j["pid"],"ownerIdentity":j["worker_identity"],
            "workflowTask":{"flow_id":self.id,"stage_key":item["stageKey"],"task_key":task["key"],"execution_seq":w["execution_seq"]}});
        let mut action = json!({"slot":item["slot"],"jobId":id,"target":target,"prompt":prompt,"readonly":task["readonly"]==true || j["readonly"]==true,
            "permissions":j["permissions"],"explicitConfigPath":spec["explicit_config_path"],"cwd":first(&[&prior["cwd"],&spec["cwd"],&j["cwd"]]),"model":task["model"],"effort":task["effort"],"timeout":timeout,
            "worktree":task["worktree"],"mirrorEnv":task["mirrorEnv"],"verifyCmd":task["verify"],"flowMeta":meta});
        if continuation {
            action["continuedFrom"] = prior["id"].clone();
            action["conversationId"] = prior["conversation_id"].clone();
        }
        if t["retry_mode"] == "handoff" && !repair {
            action["handedOffFrom"] = prior["id"].clone();
        }
        Ok(action)
    }

    /// A committed intent may be launched once. Polls never reset it; only a new owner reconciles.
    pub fn advance(&self, expected: &Value, spec: &Value) -> FlowResult<Value> {
        self.transaction(true,|j,jobs|{
            worker(j,expected)?;
            let at=now();let w=&j["workflow"];
            self.def.compatible(w)?;
            let file=self.dir.join("jobs").join(format!("{}.trace.json",self.id));
            let mut trace=if file.exists(){read_json(&file)?}else{trace::create(self.id,text(&j["flow_name"]),text(&j["started_at"]))};
            check(trace["flowId"]==self.id,"invalid_trace")?;
            let old_trace=trace.clone();
            let (obs,outputs)=self.observe(w,jobs,&mut trace)?;
            let since=time::epoch(&w["verification_wait_at"]);
            let expired=since.zip(time::epoch(&json!(at))).is_some_and(|(s,n)|n-s>=2000);
            let reduced=self.def.reduce(w,&obs,&json!({"stageOutputs":outputs,"verificationExpired":expired}),&at)?;
            let mut next=reduced["next"].clone();
            let grace=reduced["waitingForVerification"]==true || list(&next["stages"]).iter().any(|s|{
                self.def.stages().iter().filter(|d|d["key"]==s["key"]).flat_map(|d|list(&d["tasks"])).any(|t|{
                    let k=slot(s,t);present(&t["retry"]) && present(&t["verify"]) && active(&next["tasks"][&k]) && obs[&k]["status"]=="done" && obs[k]["verification"].is_null()
                })
            });
            if !grace {remove(&mut next,&["verification_wait_at"]);}else if since.is_none(){next["verification_wait_at"]=at.clone().into();}
            j["workflow"]=next;
            let mut actions=vec![];
            for item in list(&reduced["toDispatch"]){
                let action=self.intent(j,jobs,item,&outputs,spec,&at)?;
                let seq=j["workflow"]["execution_seq"].clone();
                let t=&mut j["workflow"]["tasks"][text(&item["slot"])];
                t["phase"]="claimed".into();t["job_id"]=action["jobId"].clone();t["execution_seq"]=seq;t["claimed_at"]=at.clone().into();
                t["intent_hash"]=digest::hash(action.to_string().as_bytes()).into();
                actions.push(action);
            }
            if matches!(text(&j["workflow"]["phase"]),"done"|"failed"|"attention"|"waiting_approval"){trace["finishedAt"]=at.into();}else{trace["finishedAt"]=Value::Null;}
            if trace!=old_trace{write(&file,&trace)?;}
            Ok(json!({"actions":actions,"cancelJobIds":reduced["cancelJobIds"],"outputs":outputs,"trace":trace,"job":j,"phase":j["workflow"]["phase"]}))
        })
    }
    /// Recheck admission against the current generation before handing the plan to P5.
    pub fn plan(
        &self,
        expected: &Value,
        action: &Value,
        scope: &mut dispatch::Scope,
    ) -> FlowResult<dispatch::Plan> {
        self.transaction(false, |j, _| {
            worker(j, expected)?;
            let t = &j["workflow"]["tasks"][text(&action["slot"])];
            check(
                t["phase"] == "claimed"
                    && t["job_id"] == action["jobId"]
                    && t["intent_hash"] == digest::hash(action.to_string().as_bytes()),
                "stale_intent",
            )?;
            Ok(Value::Null)
        })?;
        super::plan_turn(scope, action, text(&action["jobId"]))
    }
    pub fn registered(&self, expected: &Value, action: &Value) -> FlowResult<Value> {
        self.transaction(true, |j, jobs| {
            worker(j, expected)?;
            let t = &mut j["workflow"]["tasks"][text(&action["slot"])];
            check(
                t["phase"] == "claimed"
                    && t["job_id"] == action["jobId"]
                    && approval::child(jobs, self.id, t)?.is_some(),
                "stale_intent",
            )?;
            t["phase"] = "running".into();
            remove(t, &["intent_hash", "repair_pending"]);
            Ok(j.clone())
        })
    }
}
