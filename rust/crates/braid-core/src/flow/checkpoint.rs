//! State transitions share the legacy trajectory lock. A claim is not an attached worker.
use super::{
    scheduler::{active, finished, waiting},
    staged::Definition,
    *,
};
use crate::{lock, reader::state::same_worker};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub enum Control<'a> {
    Approve(&'a str),
    Resume(Option<&'a str>),
    Rerun(&'a str),
    Cancel,
}

/// Construct from trusted workspace resolution, not from a user's action payload.
pub struct Store<'a> {
    pub(super) dir: &'a Path,
    pub(super) id: &'a str,
    pub(super) def: &'a Definition,
    pub(super) family: Vec<PathBuf>,
    /// Fresh host observations keyed by cwd. Missing data cannot pass verification.
    pub live: Value,
    /// Identity-checked dead parent snapshot, for a crash still marked running on disk.
    pub exited: Option<Value>,
}

fn bump(j: &mut Value) -> u64 {
    let seq = j["workflow"]["execution_seq"].as_u64().unwrap_or(1);
    for (key, history, limit) in [
        ("callback_receipts", "callback_receipt_history", 50),
        ("report_reinject", "report_reinject_history", 20),
    ] {
        let mut entries = if key == "callback_receipts" {
            list(&j[key]).to_vec()
        } else if present(&j[key]["status"]) {
            vec![j[key].clone()]
        } else {
            vec![]
        };
        if entries.is_empty() {
            continue;
        }
        for item in &mut entries {
            if item.is_object() && item["execution_seq"].is_null() {
                item["execution_seq"] = seq.into();
            }
        }
        let mut old = list(&j[history]).to_vec();
        old.extend(entries);
        old.drain(..old.len().saturating_sub(limit));
        j[history] = old.into();
    }
    remove(
        j,
        &["callback_receipts", "callback_summary", "report_reinject"],
    );
    j["workflow"]["execution_seq"] = (seq + 1).into();
    seq + 1
}

fn fresh(w: &Value, at: &str) -> bool {
    present(&w["resume_claim_token"])
        && time::epoch(&w["resume_claimed_at"])
            .zip(time::epoch(&json!(at)))
            .is_some_and(|(then, now)| now - then < 15_000)
}
pub(super) fn worker(j: &Value, expected: &Value) -> FlowResult<()> {
    check(
        same_worker(j, expected)
            && j["status"] == "running"
            && !present(&j["cancel_requested_at"])
            && !present(&j["workflow"]["resume_claim_token"])
            && !matches!(
                text(&j["workflow"]["phase"]),
                "done" | "failed" | "canceled"
            ),
        "stale_worker",
    )
}
pub(super) fn safe_file(path: &Path) -> bool {
    path.is_file() && !path.is_symlink()
}
pub(super) fn read_json(path: &Path) -> FlowResult<Value> {
    check(safe_file(path), "missing_file")?;
    serde_json::from_slice(&fs::read(path).map_err(|_| "read_failed")?).map_err(|_| "invalid_json")
}
pub(super) fn write(path: &Path, v: &Value) -> FlowResult<()> {
    check(!path.is_symlink(), "invalid_path")?;
    lock::write_atomic(
        path,
        &serde_json::to_vec_pretty(v).map_err(|_| "invalid_json")?,
    )
    .map_err(|_| "write_failed")
}

impl<'a> Store<'a> {
    pub fn new(dir: &'a Path, id: &'a str, def: &'a Definition) -> FlowResult<Self> {
        check(
            dir.is_absolute()
                && !dir.is_symlink()
                && !dir.join("jobs").is_symlink()
                && key(id)? == id,
            "invalid_trajectory",
        )?;
        Ok(Self {
            dir,
            id,
            def,
            family: vec![],
            live: Value::Null,
            exited: None,
        })
    }
    pub fn add_worktree(&mut self, dir: PathBuf) -> FlowResult<()> {
        check(
            dir.is_absolute() && !dir.is_symlink() && !dir.join("jobs").is_symlink(),
            "invalid_trajectory",
        )?;
        if dir != self.dir && !self.family.contains(&dir) {
            self.family.push(dir);
        }
        Ok(())
    }
    pub(super) fn dirs(&self) -> impl Iterator<Item = &Path> {
        std::iter::once(self.dir).chain(self.family.iter().map(PathBuf::as_path))
    }
    pub(super) fn transaction(
        &self,
        save: bool,
        change: impl FnOnce(&mut Value, &[Value]) -> FlowResult<Value>,
    ) -> FlowResult<Value> {
        let _lock = lock::acquire_lock(&lock::state_lock_path(self.dir), Default::default())
            .map_err(|_| "lock_failed")?;
        let file = self.dir.join("state.json");
        check(safe_file(&file), "missing_state")?;
        let (mut state, mut order) =
            order::Order::parse(&fs::read(&file).map_err(|_| "state_read")?)
                .map_err(|_| "corrupt_state")?;
        let mut jobs = list(&state["jobs"]).to_vec();
        let idx = jobs
            .iter()
            .position(|j| j["id"] == self.id)
            .ok_or("unknown_flow")?;
        for dir in &self.family {
            let f = dir.join("state.json");
            if f.try_exists().map_err(|_| "state_read")? {
                let s = read_json(&f)?;
                jobs.extend_from_slice(s["jobs"].as_array().ok_or("corrupt_state")?);
            }
        }
        check(
            jobs.iter().filter(|j| j["id"] == self.id).count() == 1,
            "ambiguous_flow",
        )?;
        let j = &mut state["jobs"][idx];
        check(
            j["target"] == "flow" && j["archived_at"].is_null(),
            "not_flow",
        )?;
        if !j["workflow"].is_null() {
            self.def.compatible(&j["workflow"])?;
        }
        let result = change(j, &jobs)?;
        if save && *j != jobs[idx] {
            for s in self.def.stages() {
                for t in list(&s["tasks"]) {
                    order.push(
                        &format!("jobs.{idx}.workflow.tasks"),
                        &scheduler::slot(s, t),
                    );
                }
            }
            let bytes = serde_json::to_vec_pretty(&order::Wire(&state, &order, ""))
                .map_err(|_| "corrupt_state")?;
            lock::write_atomic(&file, &bytes).map_err(|_| "state_write")?;
        }
        Ok(result)
    }
    pub fn init(&self) -> FlowResult<Value> {
        self.transaction(true, |j, _| {
            let spec = self.dir.join("jobs").join(format!("{}.spec.json", self.id));
            if present(&j["spec_file"]) {
                check(
                    Path::new(text(&j["spec_file"])) == spec,
                    "invalid_spec_path",
                )?;
                let mut value = read_json(&spec)?;
                if let Some(frozen) = value.get("workflow_definition").filter(|v| !v.is_null()) {
                    check(frozen == self.def.value(), "staged_flow_conflict")?;
                } else {
                    // Preserve schema/pool order even when the host later revalidates this spec.
                    remove(&mut value, &["workflow_definition"]);
                    check(value.is_object(), "corrupt_spec")?;
                    let mut bytes = value.to_string();
                    bytes.pop();
                    if bytes.len() > 1 {
                        bytes.push(',');
                    }
                    bytes.push_str("\"workflow_definition\":");
                    bytes.push_str(self.def.canonical());
                    bytes.pop();
                    bytes.push_str(&format!(
                        ",\"definitionHash\":{}}}}}",
                        self.def.value()["definitionHash"]
                    ));
                    lock::write_atomic(&spec, bytes.as_bytes()).map_err(|_| "spec_write")?;
                }
            }
            if j["workflow"].is_null() {
                j["workflow"] = self.def.initial();
            }
            Ok(j.clone())
        })
    }
    pub(super) fn body(&self, j: &Value) -> Option<String> {
        let file = Path::new(j["result_file"].as_str()?);
        if !self
            .dirs()
            .any(|d| file.parent() == Some(d.join("jobs").as_path()))
            || !safe_file(file)
        {
            return None;
        }
        let raw = fs::read_to_string(file).ok()?.replace("\r\n", "\n");
        let end = [
            "workspace delta]",
            "warning]",
            "verification:",
            "flow profile:",
        ]
        .iter()
        .filter_map(|p| raw.find(&format!("\n---\n[braid {p}")))
        .min()
        .unwrap_or(raw.len());
        Some(raw[..end].trim().to_owned())
    }
    pub(super) fn outputs(&self, w: &Value, jobs: &[Value]) -> FlowResult<Value> {
        let mut output = json!({});
        for t in w["tasks"]
            .as_object()
            .ok_or("invalid_checkpoint")?
            .values()
            .filter(|t| t["phase"] == "done")
        {
            let s = text(&t["stage_key"]);
            let k = text(&t["task_key"]);
            let child = approval::child(jobs, self.id, t)?;
            if let Some(path) = t["result_ref"].as_str() {
                let file = Path::new(path);
                check(
                    file.parent() == Some(self.dir.join("jobs").as_path()),
                    "invalid_artifact",
                )?;
                output[s][k] = read_json(file)?;
            } else if let Some(body) = child.and_then(|j| self.body(j)) {
                output[s][k] = body.into();
            }
        }
        Ok(output)
    }
    fn snapshot(&self, j: &Value, jobs: &[Value]) -> FlowResult<Value> {
        let w = &j["workflow"];
        self.def.compatible(w)?;
        let outputs = self.outputs(w, jobs).unwrap_or_default();
        let evidence = approval::evidence(self.def, j, jobs, &outputs, &self.live);
        let children: Vec<_> = jobs.iter().filter(|c| c["flow_id"] == self.id).collect();
        let version = digest::hash(
            json!([j, children, outputs, evidence])
                .to_string()
                .as_bytes(),
        );
        Ok(json!({"job":j,"evidence":evidence,"version":version}))
    }
    pub fn view(&self) -> FlowResult<Value> {
        self.transaction(false, |j, jobs| self.snapshot(j, jobs))
    }
    fn reconcile(&self, w: &mut Value, jobs: &[Value]) -> FlowResult<()> {
        for t in w["tasks"]
            .as_object_mut()
            .ok_or("invalid_checkpoint")?
            .values_mut()
            .filter(|t| active(t))
        {
            let child = approval::child(jobs, self.id, t)?;
            if child.is_some() {
                t["phase"] = "running".into();
                continue;
            }
            let id = key(text(&t["job_id"]))?;
            let mut launched = t["phase"] == "running";
            for dir in self.dirs() {
                launched |= dir
                    .join("jobs")
                    .join(format!("{id}.spec.json"))
                    .try_exists()
                    .map_err(|_| "spec_read")?;
            }
            if launched {
                t["phase"] = "attention".into();
                t["error"] = "interrupted during launch; refusing blind re-dispatch".into();
            } else {
                t["phase"] = "pending".into();
                t["job_id"] = Value::Null;
                remove(t, &["claimed_at"]);
            }
        }
        Ok(())
    }
    fn reset(&self, w: &mut Value, from: &str, jobs: &[Value]) -> FlowResult<Vec<String>> {
        check(
            !jobs.iter().any(|j| {
                j["flow_id"] == self.id
                    && (j["status"] == "running" || j["reason"] == "incomplete_teardown")
            }),
            "children_running",
        )?;
        let reset = self.def.affected(from)?;
        let initial = self.def.initial();
        for (i, s) in self.def.stages().iter().enumerate() {
            if !reset.contains(&text(&s["key"]).to_owned()) {
                continue;
            }
            for dep in staged::deps(self.def.stages(), i) {
                check(
                    reset.contains(&dep)
                        || list(&w["stages"])
                            .iter()
                            .any(|v| v["key"] == dep && finished(v)),
                    "incomplete_prerequisite",
                )?;
            }
            w["stages"][i] = initial["stages"][i].clone();
            for t in list(&s["tasks"]) {
                let k = scheduler::slot(s, t);
                w["tasks"][&k] = initial["tasks"][&k].clone();
            }
        }
        if let Some(a) = w
            .get_mut("recovered_via_fallback")
            .and_then(Value::as_array_mut)
        {
            a.retain(|v| !reset.iter().any(|k| v["from"] == *k));
            if a.is_empty() {
                remove(w, &["recovered_via_fallback"]);
            }
        }
        remove(w, &["gate_blocked"]);
        w["phase"] = "running".into();
        w["error"] = Value::Null;
        w["waiting_stages"] = waiting(w).into();
        w["waiting_stage"] = w["waiting_stages"][0].clone();
        Ok(reset)
    }
    pub fn control(&self, expected: &Value, action: Control<'_>) -> FlowResult<Value> {
        self.transaction(true,|j,jobs|{
            let at=now();let view=self.snapshot(j,jobs)?;
            check(same_worker(j,&expected["job"]) && view["version"]==expected["version"],"stale_evidence")?;
            let w=&j["workflow"];
            let busy=j["status"]=="running" && if present(&w["resume_claim_token"]) && j["pid"].is_null(){fresh(w,&at)}else{!self.exited.as_ref().is_some_and(|old|same_worker(j,old))};
            if matches!(action,Control::Cancel){return cancel(j,&at);}
            if let Control::Approve(name)=action{
                approval::approve(&mut j["workflow"],&view["evidence"],Some(name),&at)?;
                if !busy{bump(j);}return Ok(j.clone());
            }
            check(!busy && j["reason"]!="incomplete_teardown","already_running")?;
            let w=&mut j["workflow"];
            let reset=match action {
                Control::Rerun(from)=>self.reset(w,from,jobs)?,
                Control::Resume(stage)=>{
                    check(w["phase"]!="done" && w["phase"]!="canceled","terminal_flow")?;
                    if stage.is_some() || w["phase"]=="waiting_approval"{approval::approve(w,&view["evidence"],stage,&at)?;}
                    self.reconcile(w,jobs)?;vec![]
                }
                _=>unreachable!()
            };
            let seq=bump(j);let token=nonce();
            let w=&mut j["workflow"];w["phase"]="running".into();w["resume_claim_token"]=token.clone().into();w["resume_claimed_at"]=at.clone().into();
            for k in ["pid","finished_at","reason","cancel_requested_at","worker_identity","worker_started_at"]{j[k]=Value::Null;}
            remove(j,&["worker_check","warnings","failure_certainty"]);
            j["status"]="running".into();j["execution_started_at"]=at.into();
            for suffix in ["spec.json.cancel","result.md.status.json"]{
                let file=self.dir.join("jobs").join(format!("{}.{suffix}",self.id));
                if safe_file(&file){fs::remove_file(&file).map_err(|_|"stale_marker")?;}
            }
            Ok(json!({"claimed":true,"claim_token":token,"execution_seq":seq,"job":j,"reset_stages":reset}))
        })
    }
    pub fn attach(&self, claim: &Value, pid: u32, identity: &Value) -> FlowResult<Value> {
        check(pid > 1 && identity["pid"] == pid, "invalid_worker")?;
        self.settle_claim(claim, Some(identity))
    }
    pub fn release(&self, claim: &Value) -> FlowResult<Value> {
        self.settle_claim(claim, None)
    }
    fn settle_claim(&self, claim: &Value, identity: Option<&Value>) -> FlowResult<Value> {
        self.transaction(true, |j, _| {
            let w = &mut j["workflow"];
            check(
                present(&claim["claim_token"])
                    && w["resume_claim_token"] == claim["claim_token"]
                    && w["execution_seq"] == claim["execution_seq"]
                    && fresh(w, &now()),
                "stale_claim",
            )?;
            remove(w, &["resume_claim_token", "resume_claimed_at"]);
            if let Some(identity) = identity {
                j["pid"] = identity["pid"].clone();
                j["worker_identity"] = identity.clone();
            } else {
                w["phase"] = "failed".into();
                w["error"] = "resume failed".into();
                j["status"] = "error".into();
                j["reason"] = "resume failed".into();
                j["finished_at"] = now().into();
            }
            Ok(j.clone())
        })
    }
}

fn cancel(j: &mut Value, at: &str) -> FlowResult<Value> {
    check(
        !matches!(text(&j["workflow"]["phase"]), "done" | "canceled"),
        "terminal_flow",
    )?;
    let seq = bump(j);
    let w = &mut j["workflow"];
    remove(
        w,
        &["resume_claim_token", "resume_claimed_at", "gate_blocked"],
    );
    w["phase"] = "canceled".into();
    w["error"] = "Canceled by user.".into();
    w["waiting_stage"] = Value::Null;
    w["waiting_stages"] = json!([]);
    let mut ids = vec![];
    for t in w["tasks"]
        .as_object_mut()
        .ok_or("invalid_checkpoint")?
        .values_mut()
        .filter(|t| active(t))
    {
        t["phase"] = "canceled".into();
        ids.push(t["job_id"].clone());
    }
    for s in w["stages"].as_array_mut().ok_or("invalid_checkpoint")? {
        if active(s) || s["phase"] == "waiting_approval" {
            s["phase"] = "canceled".into();
            s["finished_at"] = at.into();
        }
    }
    j["cancel_requested_at"] = at.into();
    if j["pid"].is_null() || j["status"] != "running" {
        j["status"] = "canceled".into();
        j["finished_at"] = at.into();
    }
    Ok(json!({"execution_seq":seq,"cancelJobIds":ids,"job":j}))
}

/// Compare the actual bytes under an artifact lock and read back the published JSON.
pub fn repair(root: &Path, artifact: &Path, base: &str, value: &Value) -> FlowResult<Value> {
    let root = root.canonicalize().map_err(|_| "invalid_workspace")?;
    let path = root.join(artifact);
    check(
        !base.is_empty()
            && safe_file(&path)
            && !path
                .components()
                .any(|c| c == std::path::Component::ParentDir),
        "invalid_artifact",
    )?;
    let file = path.canonicalize().map_err(|_| "missing_artifact")?;
    check(file.starts_with(&root), "invalid_artifact")?;
    let _lock = lock::acquire_lock(&lock::named_lock_path(&file), Default::default())
        .map_err(|_| "lock_failed")?;
    let bytes = || fs::read(&file).map_err(|_| "read_failed");
    check(
        digest::hash(&bytes()?) == base,
        "artifact_checksum_mismatch",
    )?;
    write(&file, value)?;
    let actual = bytes()?;
    check(
        serde_json::from_slice::<Value>(&actual).as_ref().ok() == Some(value),
        "repair_incomplete",
    )?;
    Ok(
        json!({"ok":true,"code":"repaired","artifact":file.strip_prefix(&root).unwrap(),"checksum":base,"reverify":{"ok":true,"bytes":actual.len(),"checksum":digest::hash(&actual),"value":value}}),
    )
}
