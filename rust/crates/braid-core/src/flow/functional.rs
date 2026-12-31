//! One in-memory invocation. The host only runs dispatch/wait or a named callback.
use super::*;
use crate::process::{IdentityCheckResult, ProcessIdentity};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
};

fn open(ctx: &Value) -> FlowResult<()> {
    check(
        !["canceled", "timedOut", "closed"]
            .iter()
            .any(|k| ctx[k] == true)
            && !present(&ctx["cancel_requested_at"]),
        "closed",
    )
}

pub fn agent(spec: &str, options: &Value) -> FlowResult<Value> {
    check(options.is_object(), "invalid_preset")?;
    let (id, model) = if let Some((id, model)) = spec.trim().split_once('/') {
        let m = model.trim();
        check(
            !m.is_empty() && options.get("model").is_none_or(|v| v == m),
            "conflicting_model",
        )?;
        (id, json!(m))
    } else {
        (spec, options["model"].clone())
    };
    schema::validate_definition(&options["schema"])?;
    let mut p =
        json!({"target":target(id)?,"model":model,"readonly":present(&options["readonly"])});
    for k in [
        "effort",
        "role",
        "description",
        "instructions",
        "cwd",
        "schema",
    ] {
        p[k] = options[k].clone();
    }
    if !options["timeout"].is_null() {
        p["timeout"] =
            crate::lifecycle::parse_valid_send_timeout(&options["timeout"], "none")?.into();
    }
    Ok(p)
}
fn preset(v: &Value) -> FlowResult<Value> {
    agent(text(&v["target"]), v)
}

fn turn(ctx: &Value, p: &Value, prompt: &str, opts: &Value) -> FlowResult<Value> {
    open(ctx)?;
    check(!prompt.trim().is_empty(), "empty_prompt")?;
    let p = preset(p)?;
    let prior = &opts["priorTurn"];
    if !prior.is_null() {
        check(
            present(&prior["sessionId"])
                && present(&prior["jobId"])
                && prior["target"] == p["target"],
            "missing_session",
        )?;
    }
    let schema = opts.get("schema").unwrap_or(&p["schema"]);
    schema::validate_definition(schema)?;
    let timeout = crate::lifecycle::parse_valid_send_timeout(
        opts.get("timeout").unwrap_or(&p["timeout"]),
        ctx["defaultTimeout"].as_str().unwrap_or("none"),
    )?;
    let ro = ctx["readonly"] == true
        || prior["readonly"] == true
        || present(opts.get("readonly").unwrap_or(&p["readonly"]));
    let instructions = text(&p["instructions"]).trim();
    let base =
        if prior.is_null() && !instructions.is_empty() && opts["inheritInstructions"] != false {
            format!("[Standing Instructions]\n{instructions}\n\n{prompt}")
        } else {
            prompt.into()
        };
    let cwd =
        Path::new(text(&ctx["cwd"])).join(text(first(&[&opts["cwd"], &prior["cwd"], &p["cwd"]])));
    let cwd = std::path::absolute(cwd).map_err(|_| "invalid_cwd")?;
    let role = first(&[&opts["role"], &p["role"], &p["target"]]);
    let stage = opts["stage"].as_str().unwrap_or("agent");
    Ok(
        json!({"kind":"dispatch_wait","prompt":schema::instruct(&base,schema),"target":p["target"],"model":p["model"],"effort":p["effort"],
        "schema":schema,"readonly":ro,"timeout":timeout,"cwd":cwd,"explicitConfigPath":ctx["configPath"],"permissions":ctx["permissions"],
        "conversationId":prior["sessionId"],"continuedFrom":prior["jobId"],"env":opts["stickyEnv"],"groupId":opts["groupId"],
        "flowMeta":{"flowId":ctx["flowId"],"parentJobId":ctx["flowId"],"flowStage":stage,"flowRole":role,"ownerPid":ctx["ownerPid"],"ownerIdentity":ctx["ownerIdentity"]}}),
    )
}

fn owner(ctx: &Value) -> FlowResult<()> {
    let id: ProcessIdentity =
        serde_json::from_value(ctx["ownerIdentity"].clone()).map_err(|_| "invalid_owner")?;
    check(
        ctx["ownerPid"] == id.pid && id.check() == IdentityCheckResult::Matched,
        "inactive_owner",
    )
}

struct Roster {
    path: PathBuf,
    value: Value,
}
impl Drop for Roster {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}
impl Roster {
    fn create(host: &Value, q: &Value, stage: &str) -> FlowResult<Self> {
        owner(host)?;
        let isolation = q["isolation"].as_str().unwrap_or("auto");
        check(
            matches!(isolation, "auto" | "shared" | "worktree"),
            "invalid_isolation",
        )?;
        let workers = q["workers"]
            .as_object()
            .filter(|m| !m.is_empty())
            .ok_or("missing_workers")?;
        let mut map = json!({});
        for (k, v) in workers {
            check(key(k)? == k, "invalid_worker")?;
            let mut p = preset(v.get("agent").unwrap_or(v))?;
            check(p["schema"].is_null(), "worker_schema")?;
            p["name"] = k.clone().into();
            p["description"] = first(&[&v["description"], &p["description"], &p["role"]]).clone();
            remove(&mut p, &["cwd", "schema"]);
            map[k] = p;
        }
        let dir = Path::new(text(&host["jobsDir"]));
        let id = key(text(&host["flowId"]))?;
        check(
            dir.is_absolute() && dir.is_dir() && !dir.is_symlink(),
            "invalid_roster_dir",
        )?;
        let path = dir.join(format!("{id}-{}.roster.json", nonce()));
        let value = json!({"flow_id":id,"repo_root":host["root"],"stage":stage,"isolation":isolation,"permissions":host["permissions"],"explicit_config_path":host["configPath"],
            "owner_pid":host["ownerPid"],"owner_identity":host["ownerIdentity"],"workers":map});
        let mut file = fs::File::create_new(&path).map_err(|_| "roster_create")?;
        let roster = Self { path, value };
        file.write_all(roster.value.to_string().as_bytes())
            .map_err(|_| "roster_write")?;
        Ok(roster)
    }
    fn prompt(&self, bin: &str, prompt: &str) -> String {
        let mut out = String::from(
            "[braid-flow orchestrate]\nDelegate independent work, verify results and summarize.\n\n## Worker Selection Table\n| Worker | Model | Access | Best suited for |\n| --- | --- | --- | --- |\n",
        );
        for (k, v) in self.value["workers"].as_object().unwrap() {
            out.push_str(&format!(
                "| `{k}` | {} | {} | {} |\n",
                text(first(&[&v["model"], &v["target"]])),
                if v["readonly"] == true {
                    "readonly"
                } else {
                    "writable"
                },
                text(&v["description"]).replace(['|', '\n', '\r'], " ")
            ));
        }
        format!(
            "{out}\nWorkspace policy: {}.\nnode \"{bin}\" flow spawn <worker-name> --prompt \"<task>\"\nnode \"{bin}\" wait <job-ids>\n\n## Stage Task\n{prompt}",
            text(&self.value["isolation"])
        )
    }
}

/// Fresh host facts bind the roster to the owning lead and repository family at spawn time.
pub fn spawn(roster_path: &Path, host: &Value, name: &str, prompt: &str) -> FlowResult<Value> {
    open(host)?;
    owner(host)?;
    let dir = Path::new(text(&host["jobsDir"]));
    check(
        dir.is_absolute()
            && !dir.is_symlink()
            && roster_path.parent() == Some(dir)
            && roster_path.to_string_lossy().ends_with(".roster.json"),
        "invalid_roster",
    )?;
    let roster = checkpoint::read_json(roster_path)?;
    let flow = &host["flow"];
    let lead = &host["lead"];
    for j in [flow, lead] {
        open(j)?;
        check(
            j["status"] == "running" && present(&j["id"]),
            "inactive_owner",
        )?;
    }
    check(
        flow["id"] == roster["flow_id"]
            && lead["flow_id"] == flow["id"]
            && lead["flow_role"] == "lead"
            && lead["flow_stage"] == roster["stage"]
            && roster["owner_pid"] == host["ownerPid"]
            && roster["owner_identity"] == host["ownerIdentity"]
            && roster["permissions"] == flow["permissions"]
            && roster["flow_id"] == host["flowId"],
        "invalid_owner",
    )?;
    let current = Path::new(text(&host["currentRoot"]))
        .canonicalize()
        .map_err(|_| "outside_family")?;
    check(
        host["root"] == roster["repo_root"]
            && present(&host["root"])
            && (host["currentRoot"] == host["root"]
                || list(&host["familyRoots"]).contains(&host["currentRoot"]))
            && Path::new(text(&host["cwd"]))
                .canonicalize()
                .is_ok_and(|p| p.starts_with(current)),
        "outside_family",
    )?;
    let worker = roster["workers"].get(name).ok_or("unknown_worker")?;
    check(!prompt.trim().is_empty(), "empty_prompt")?;
    let mut ctx = host.clone();
    ctx["permissions"] = roster["permissions"].clone();
    ctx["configPath"] = roster["explicit_config_path"].clone();
    ctx["readonly"] =
        json!(flow["readonly"] == true || lead["readonly"] == true || host["readonly"] == true);
    let mut action = turn(
        &ctx,
        worker,
        &format!("[Assigned Worker: {name}]\n\n{prompt}"),
        &json!({"stage":roster["stage"],"role":name}),
    )?;
    action["flowMeta"]["parentJobId"] = lead["id"].clone();
    action["kind"] = "dispatch".into();
    Ok(action)
}

enum Step {
    Agent,
    Member(usize),
    Synthesis,
    Lead,
    Evaluation,
    Revision,
}
struct Pending {
    step: Step,
    action: Value,
    repaired: bool,
}
pub struct Execution {
    host: Value,
    q: Value,
    stage: String,
    group: String,
    pending: HashMap<String, Pending>,
    actions: Vec<Value>,
    result: Value,
    members: Vec<Value>,
    cursor: usize,
    limit: usize,
    session: Value,
    evaluator: Value,
    evaluations: Vec<Value>,
    max: u64,
    roster: Option<Roster>,
    trace: Value,
}

impl Execution {
    pub fn start(host: &Value, q: &Value) -> FlowResult<Self> {
        open(host)?;
        let kind = text(&q["kind"]);
        let prompt = text(&q["prompt"]).trim();
        check(kind == "refine" || !prompt.is_empty(), "empty_prompt")?;
        let stage = q["stage"].as_str().unwrap_or(kind);
        let mut run = Self {
            host: host.clone(),
            q: q.clone(),
            stage: stage.into(),
            group: nonce(),
            pending: HashMap::new(),
            actions: vec![],
            result: Value::Null,
            members: vec![],
            cursor: 0,
            limit: 1,
            session: q["session"].clone(),
            evaluator: Value::Null,
            evaluations: vec![],
            max: 2,
            roster: None,
            trace: trace::create(text(&host["flowId"]), stage, &now()),
        };
        match kind {
            "agent" | "runAgentTurn" => run.queue(
                Step::Agent,
                turn(host, &q["agent"], prompt, &q["options"])?,
                false,
            ),
            "synthesize" => {
                let a = list(&q["agents"]);
                check(!a.is_empty(), "missing_members")?;
                for p in a.iter().chain([&q["synthesizer"]]) {
                    preset(p)?;
                }
                run.limit = if q["maxConcurrency"].is_null() {
                    4
                } else {
                    q["maxConcurrency"]
                        .as_u64()
                        .filter(|n| *n > 0)
                        .ok_or("invalid_concurrency")? as usize
                };
                run.members = vec![Value::Null; a.len()];
                run.fill()?;
            }
            "orchestrate" => {
                let roster = Roster::create(host, q, stage)?;
                let lead = roster.prompt(text(&host["braidBin"]), prompt);
                let opts = json!({"stage":stage,"role":"lead","groupId":run.group,"stickyEnv":{"BRAID_FLOW_ROSTER":roster.path}});
                run.queue(Step::Lead, turn(host, &q["lead"], &lead, &opts)?, false);
                run.roster = Some(roster);
            }
            "refine" => {
                if let Some(n) = q.get("maxRounds") {
                    run.max = n
                        .as_u64()
                        .filter(|n| *n <= crate::MAX_JS_SAFE_INTEGER)
                        .ok_or("invalid_max_rounds")?;
                }
                check(
                    matches!(
                        text(&run.session["kind"]),
                        "agent" | "refine" | "orchestrate"
                    ) && (run.max == 0 || present(&run.session["sessionId"])),
                    "invalid_session",
                )?;
                run.evaluate()?;
            }
            _ => return Err("unknown_primitive"),
        }
        Ok(run)
    }
    fn queue(&mut self, step: Step, mut action: Value, repaired: bool) {
        let id = nonce();
        action["callId"] = id.clone().into();
        action["startedAt"] = now().into();
        self.actions.push(action.clone());
        self.pending.insert(
            id,
            Pending {
                step,
                action,
                repaired,
            },
        );
    }
    pub fn take_actions(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.actions)
    }
    pub fn result(&self) -> &Value {
        &self.result
    }
    pub fn trace(&self) -> &Value {
        &self.trace
    }
    pub fn close(&mut self, why: &str) {
        if !self.result.is_null() {
            return;
        }
        self.actions.clear();
        for (id, p) in self.pending.drain() {
            if p.action["kind"] == "dispatch_wait" {
                self.actions.push(json!({"kind":"cancel","callId":id}));
            }
        }
        self.finish(json!({"ok":false,"error":why}));
    }
    fn finish(&mut self, result: Value) {
        self.result = result;
        self.roster = None;
        self.trace["finishedAt"] = now().into();
    }
    fn fill(&mut self) -> FlowResult<()> {
        while self.cursor < self.members.len() && self.pending.len() < self.limit {
            let i = self.cursor;
            let p = &self.q["agents"][i];
            let role = p["role"]
                .as_str()
                .map_or_else(|| format!("analyst-{}", i + 1), str::to_owned);
            let opts = json!({"role":role,"stage":self.stage,"groupId":self.group,"readonly":true,"schema":null});
            self.queue(
                Step::Member(i),
                turn(&self.host, p, text(&self.q["prompt"]), &opts)?,
                false,
            );
            self.cursor += 1;
        }
        if self.pending.is_empty() {
            let (proposals, missing) = self.proposals();
            if proposals.is_empty() {
                self.close("all_failed");
                return Ok(());
            }
            let mut prompt = format!(
                "Align consensus and disagreements.\n## Original Prompt\n{}\n\n## Blind Proposals\n",
                text(&self.q["prompt"])
            );
            for (i, m) in proposals.iter().enumerate() {
                let suffix = if i >= 26 {
                    i.to_string()
                } else {
                    String::new()
                };
                prompt.push_str(&format!(
                    "\n### Proposal {}{suffix}\n{}\n",
                    (b'A' + (i % 26) as u8) as char,
                    text(&m["text"])
                ));
            }
            if !missing.is_empty() {
                prompt.push_str("\n## Missing Analysts\nDo not invent their findings.\n");
                for m in missing {
                    prompt.push_str(&format!("- {}: {}\n", text(&m["role"]), text(&m["error"])));
                }
            }
            let opts = json!({"role":"synthesizer","stage":self.stage,"groupId":self.group,"readonly":true});
            self.queue(
                Step::Synthesis,
                turn(&self.host, &self.q["synthesizer"], &prompt, &opts)?,
                false,
            );
        }
        Ok(())
    }
    fn proposals(&self) -> (Vec<&Value>, Vec<&Value>) {
        self.members.iter().partition(|m| m.get("error").is_none())
    }
    fn evaluate(&mut self) -> FlowResult<()> {
        let round = self.evaluations.len();
        let stage = format!("{}:eval{round}", self.stage);
        let action = if let Some(id) = self.q["callbackId"].as_str().filter(|s| !s.is_empty()) {
            json!({"kind":"evaluate","callbackId":id,"session":self.session,"round":round,"criteria":self.q["criteria"],"stage":self.stage,"groupId":self.group,"target":"js","model":"fn","flowMeta":{"flowStage":stage,"flowRole":"evaluator"}})
        } else {
            let prior = present(&self.evaluator["sessionId"]).then_some(&self.evaluator);
            let opts = json!({"stage":stage,"role":"evaluator","groupId":self.group,"priorTurn":prior,"readonly":true,"cwd":self.session["cwd"],"schema":{"type":"object","required":["verdict","summary"],"properties":{"verdict":{"enum":["pass","revise","blocked"]},"summary":{"type":"string"},"feedback":{"type":"string"}}}});
            let check = if round == 0 {
                "Initial"
            } else {
                "Confirmation"
            };
            let prompt = format!(
                "[Refine Evaluation — {check} Check {round}/{}]\nCriteria: {}\nWorkspace manifest: {}\nAuthor: {}",
                self.max,
                text(&self.q["criteria"]),
                self.session["manifest"],
                text(&self.session["text"])
            );
            turn(&self.host, &self.q["evaluator"], &prompt, &opts)?
        };
        self.queue(Step::Evaluation, action, false);
        Ok(())
    }
    fn verdict(&mut self, raw: &Value) -> FlowResult<()> {
        let verdict = match raw["verdict"].as_str() {
            Some(v @ ("pass" | "revise" | "blocked")) => v,
            None if raw["pass"].is_boolean() => {
                if raw["pass"] == true {
                    "pass"
                } else {
                    "revise"
                }
            }
            _ => return Err("invalid_verdict"),
        };
        let round = self.evaluations.len() as u64;
        let feedback = text(&raw["feedback"]).trim();
        let first = feedback.lines().next().unwrap_or_default();
        let mut summary = text(&raw["summary"]).trim();
        if summary.is_empty() {
            summary = if verdict == "pass" {
                "Passed"
            } else if !first.is_empty() {
                &first[..first.floor_char_boundary(160)]
            } else if verdict == "blocked" {
                "Blocked"
            } else {
                "Revision requested"
            };
        }
        let mut eval =
            json!({"verdict":verdict,"summary":summary,"feedback":feedback,"round":round});
        if present(&self.evaluator["jobId"]) {
            eval["jobId"] = self.evaluator["jobId"].clone();
        }
        self.evaluations.push(eval);
        if verdict != "revise" || round >= self.max {
            let mut out = self.session.clone();
            let fields = json!({"kind":"refine","ok":true,"verdict":verdict,"passed":verdict=="pass","blocked":verdict!="pass","summary":summary,"feedback":feedback,"rounds":round,"evaluations":self.evaluations});
            out.as_object_mut()
                .ok_or("invalid_session")?
                .extend(fields.as_object().unwrap().clone());
            self.finish(out);
            return Ok(());
        }
        let n = round + 1;
        let prompt = format!(
            "[Refine Round {n}/{} — Revision Requested]\nSummary: {summary}\n\nAddress the following evaluation feedback, verify locally, and report what changed:\n{}",
            self.max,
            if feedback.is_empty() {
                summary
            } else {
                feedback
            }
        );
        let opts = json!({"stage":format!("{}:fix{n}",self.stage),"groupId":self.group,"priorTurn":self.session});
        self.queue(
            Step::Revision,
            turn(&self.host, &self.session, &prompt, &opts)?,
            false,
        );
        Ok(())
    }
    pub fn complete(&mut self, id: &str, reply: &Value) -> FlowResult<()> {
        let p = self.pending.remove(id).ok_or("stale_callback")?;
        let result = self.receive(p, reply);
        if let Err(why) = result {
            self.close(why);
        }
        result
    }
    fn receive(&mut self, p: Pending, r: &Value) -> FlowResult<()> {
        let mut a = p.action;
        let callback = a["kind"] == "evaluate";
        let failed =
            present(&r["error"]) || (!callback && (r["status"] != "done" || !present(&r["jobId"])));
        let meta = &a["flowMeta"];
        let mut step = json!({"stage":meta["flowStage"],"role":meta["flowRole"],"target":a["target"],"model":a["model"],"effort":a["effort"],"groupId":a["groupId"],
            "startedAt":a["startedAt"],"finishedAt":now(),"jobId":r["jobId"],"status":if failed{"error"}else{"done"},"summary":r["error"]});
        if failed {
            trace::record(&mut self.trace, &step)?;
            if let Step::Member(i) = p.step
                && self.q["allowPartial"] == true
            {
                self.members[i] = json!({"role":meta["flowRole"],"error":redaction::redact(text(first(&[&r["error"],&r["status"]])),false)});
                return self.fill();
            }
            self.close("turn_failed");
            return Ok(());
        }
        let data = if callback {
            r.clone()
        } else if a["schema"].is_null() {
            Value::Null
        } else {
            match schema::parse(text(&r["text"]), &a["schema"]) {
                Ok(v) => v,
                Err(error) if !p.repaired && present(&r["sessionId"]) => {
                    a["prompt"] = schema::repair_prompt(&a["schema"], error).into();
                    a["continuedFrom"] = r["jobId"].clone();
                    a["conversationId"] = r["sessionId"].clone();
                    self.queue(p.step, a, true);
                    return Ok(());
                }
                Err(e) => {
                    step["status"] = "error".into();
                    trace::record(&mut self.trace, &step)?;
                    self.close(e);
                    return Ok(());
                }
            }
        };
        let mut session = json!({"ok":true,"kind":"agent","jobId":r["jobId"],"sessionId":r["sessionId"],"target":a["target"],"text":r["text"],"data":data,
            "model":first(&[&r["model"],&a["model"]]),"effort":first(&[&r["effort"],&a["effort"]]),"resumable":present(&r["sessionId"]),"cwd":a["cwd"],"readonly":a["readonly"],
            "schema":a["schema"],"timeout":a["timeout"],"manifest":r["manifest"],"touchedFiles":r["touchedFiles"],"baseBaseline":r["baseBaseline"],"rawText":first(&[&r["rawText"],&r["text"]])});
        if matches!(p.step, Step::Evaluation) {
            if !callback {
                self.evaluator = session;
            }
            self.verdict(&data)?;
            let last = self.evaluations.last().unwrap();
            step["verdict"] = last["verdict"].clone();
            step["summary"] = last["summary"].clone();
            return trace::record(&mut self.trace, &step);
        }
        trace::record(&mut self.trace, &step)?;
        match p.step {
            Step::Agent => self.finish(session),
            Step::Lead => {
                session["kind"] = "orchestrate".into();
                self.finish(session);
            }
            Step::Member(i) => {
                self.members[i] = session;
                self.fill()?;
            }
            Step::Synthesis => {
                let (proposals, missing) = self.proposals();
                let mut out = json!({"ok":true,"kind":"synthesize","text":session["text"],"data":data,"proposals":proposals,"synthesizer":session});
                if !missing.is_empty() {
                    out["partial"] = true.into();
                    out["missing"] = json!(missing);
                }
                self.finish(out);
            }
            Step::Revision => {
                self.session = session;
                self.evaluate()?;
            }
            Step::Evaluation => unreachable!(),
        }
        Ok(())
    }
}
