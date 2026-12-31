use super::*;
use crate::{
    lifecycle,
    process::{IdentityCheckResult, ProcessIdentity},
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Send,
    Continue,
    Restart,
    Handoff,
    Fork,
}
use Action::*;

/// An immutable preflight. Only `launch` may consume it; a plan alone is not a claim.
pub struct Plan {
    pub(super) action: Action,
    pub(super) request: Value,
    pub(super) source: Value,
    pub(super) spec: Value,
    pub(super) input: String,
}
impl Plan {
    pub fn spec(&self) -> &Value {
        &self.spec
    }
    pub fn input(&self) -> &str {
        &self.input
    }
}

pub fn dispatch_send(s: &Scope, q: &Value, id: &str) -> StoreResult<Plan> {
    plan(s, Send, q, id)
}
pub fn continue_job(s: &Scope, q: &Value, id: &str) -> StoreResult<Plan> {
    plan(s, Continue, q, id)
}
pub fn dispatch_restart(s: &Scope, q: &Value, id: &str) -> StoreResult<Plan> {
    plan(s, Restart, q, id)
}
pub fn dispatch_handoff(s: &Scope, q: &Value, id: &str) -> StoreResult<Plan> {
    plan(s, Handoff, q, id)
}
pub fn dispatch_fork(s: &Scope, q: &Value, id: &str) -> StoreResult<Plan> {
    plan(s, Fork, q, id)
}

pub(super) fn prompt(v: &Value, control: bool) -> StoreResult<&str> {
    let p = v.as_str().ok_or(INVALID)?;
    let p = if control { p.trim() } else { p };
    require(
        !p.trim().is_empty() && p.len() <= if control { 32768 } else { 524288 },
        INVALID,
    )?;
    Ok(p)
}

fn source<'a>(s: &Scope, state: &'a Value, action: Action, q: &Value) -> StoreResult<&'a Value> {
    if action == Send {
        return Ok(&Value::Null);
    }
    let control = s.entry == Entry::Control;
    if control {
        require(
            q["last"] != true
                && ["id", "trajectoryId", "executionId", "recoveryRevision"]
                    .iter()
                    .all(|k| !text(&q[k]).is_empty()),
            STALE,
        )?;
        require(q["trajectoryId"] == s.trajectory()?, STALE)?;
    }
    let id = if q["last"] == true {
        require(action == Continue && s.entry == Entry::Cli, INVALID)?;
        let filter = text(&q["to"]).to_lowercase();
        let j = list(&state["jobs"])
            .iter()
            .rev()
            .find(|j| {
                terminal(j)
                    && !text(&j["conversation_id"]).is_empty()
                    && (filter.is_empty() || j["target"] == filter)
            })
            .ok_or(MISSING)?;
        text(&j["id"])
    } else {
        text(&q["id"])
    };
    let j = lookup(state, id).map_err(|e| if control { STALE } else { e })?;
    s.authorize(j)?;
    if control {
        let current = selection(s, j)?;
        require(
            current["executionId"] == q["executionId"]
                && current["recoveryRevision"] == q["recoveryRevision"],
            STALE,
        )?;
        require(
            q["permissions"].is_null() || q["permissions"] == j["permissions"],
            DENIED,
        )?;
        require(
            j["routing_failure"].is_null() && j["archived_at"].is_null(),
            STALE,
        )?;
    }
    require(
        j["target"] != "flow"
            && (s.entry == Entry::Flow
                || ["workflow", "workflow_task", "flow_id", "flow_stage"]
                    .iter()
                    .all(|k| j[k].is_null())),
        DENIED,
    )?;
    require(
        terminal(j)
            && j["reason"] != "waiting_approval"
            && j["reason"] != "incomplete_teardown"
            && exited(j),
        STALE,
    )?;
    require(
        j["readonly"].is_boolean()
            && matches!(text(&j["permissions"]), "restricted" | "unrestricted"),
        CORRUPT,
    )?;
    if action == Continue {
        require(valid_id(text(&j["conversation_id"])), UNAVAILABLE)?;
        require(
            policy::registry()["agents"][text(&j["target"])]["capabilities"]["supportsResume"]
                == true,
            UNAVAILABLE,
        )?;
    }
    conflicts(s, state, j, action == Continue)?;
    Ok(j)
}

pub(super) fn exited(j: &Value) -> bool {
    if !terminal(j)
        || (!j["tree_cleanup"].is_null() && j["tree_cleanup"]["confirmed"] != true)
        || j["reason"] == "incomplete_teardown"
    {
        return false;
    }
    if j["target_pid"].is_null()
        && (!j["target_identity"].is_null()
            || (!j["execution_started_at"].is_null() && j["reason"] != "launch_error"))
    {
        return false;
    }
    for (pid, key) in [
        ("pid", "worker_identity"),
        ("target_pid", "target_identity"),
    ] {
        if !j[key].is_null() && j[key]["pid"] != j[pid] {
            return false;
        }
        if !j[pid].is_null()
            && j[pid]
                .as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .filter(|&v| v > 1)
                .is_none()
        {
            return false;
        }
    }
    if (j["status"] == "done" && j["cancel_requested_at"].is_null())
        || (j["tree_cleanup"]["confirmed"] == true && j["worker_check"]["state"] == "reused")
    {
        return true;
    }
    if j["pid"].is_null() {
        return false;
    }
    for (pid, key) in [
        ("pid", "worker_identity"),
        ("target_pid", "target_identity"),
    ] {
        if j[pid].is_null() {
            continue;
        }
        let n = j[pid].as_u64().and_then(|v| u32::try_from(v).ok()).unwrap();
        if let Ok(identity) = serde_json::from_value::<ProcessIdentity>(j[key].clone()) {
            if !matches!(
                identity.check(),
                IdentityCheckResult::Dead | IdentityCheckResult::Reused
            ) {
                return false;
            }
        } else if !matches!(ProcessIdentity::probe(n), Ok(None)) {
            return false;
        }
    }
    true
}

pub(super) fn conflicts(s: &Scope, state: &Value, j: &Value, session: bool) -> StoreResult<()> {
    let all: Vec<_> = list(&state["jobs"])
        .iter()
        .chain(list(&s.facts["familyJobs"]))
        .collect();
    let mut ids = std::collections::HashSet::from([text(&j["id"])]);
    loop {
        let n = ids.len();
        for other in &all {
            if std::ptr::eq(*other, j) {
                continue;
            }
            if ids.contains(text(&other["parent_job_id"]))
                || ids.contains(text(&other["flow_id"]))
                || (session
                    && !j["conversation_id"].is_null()
                    && other["target"] == j["target"]
                    && other["conversation_id"] == j["conversation_id"])
            {
                require(exited(other), STALE)?;
                ids.insert(text(&other["id"]));
            }
        }
        if ids.len() == n {
            break;
        }
    }
    Ok(())
}

fn artifact(s: &Scope, j: &Value, key: &str, suffix: &str) -> StoreResult<Option<String>> {
    let Some(file) = j[key].as_str() else {
        return Ok(None);
    };
    let path = s
        .dir
        .join("jobs")
        .join(format!("{}.{suffix}", text(&j["id"])));
    require(path == Path::new(file) && !path.is_symlink(), DENIED)?;
    match fs::read_to_string(path) {
        Ok(v) => Ok(Some(v)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(FAILED),
    }
}
fn original(s: &Scope, j: &Value, action: Action) -> StoreResult<Value> {
    if !matches!(action, Restart | Handoff | Fork) {
        return Ok(Value::Null);
    }
    let spec = artifact(s, j, "spec_file", "spec.json")?
        .and_then(|v| serde_json::from_str::<Value>(&v).ok())
        .unwrap_or_default();
    if action == Restart {
        require(spec.is_object(), MISSING)?;
        require(
            [
                "id",
                "target",
                "readonly",
                "permissions",
                "cwd",
                "worktree_path",
                "worktree_branch",
                "model",
                "effort",
            ]
            .iter()
            .all(|k| spec.get(k) == j.get(k)),
            STALE,
        )?;
    } else if spec["id"] != j["id"] {
        return Ok(Value::Null);
    }
    Ok(spec)
}

pub(super) fn check_cwd(cwd: &Path, root: &Path) -> StoreResult<()> {
    require(cwd.is_absolute() && cwd.is_dir(), MISSING)?;
    let actual = workspace::repo_root(&cwd.canonicalize().map_err(|_| MISSING)?, None)?;
    require(same_dir(&actual, root), DENIED)
}
fn commit(root: &Path, reference: &str) -> StoreResult<String> {
    require(
        !reference.is_empty()
            && !reference.starts_with('-')
            && !reference.contains(['\0', '\n', '\r']),
        INVALID,
    )?;
    let result = std::process::Command::new("git")
        .current_dir(root)
        .args([
            "--no-optional-locks",
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{reference}^{{commit}}"),
        ])
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|_| UNAVAILABLE)?;
    let sha = String::from_utf8(result.stdout).map_err(|_| INVALID)?;
    let sha = sha.trim();
    require(
        result.status.success()
            && matches!(sha.len(), 40 | 64)
            && sha.bytes().all(|b| b.is_ascii_hexdigit()),
        STALE,
    )?;
    Ok(sha.to_owned())
}

// A host-created worktree must actually be a distinct worktree in the same repository.
pub(super) fn workspace_for(s: &Scope, action: Action, j: &Value, q: &Value) -> StoreResult<Value> {
    let cwd = if action == Send {
        q.get("cwd")
            .and_then(Value::as_str)
            .map_or(s.root.as_path(), Path::new)
    } else {
        Path::new(text(&j["cwd"]))
    };
    check_cwd(cwd, &s.root)?;
    if !j["branch"].is_null() {
        require(j["branch"] == s.facts["branch"], STALE)?;
    }
    if ["worktree_name", "worktree_path", "worktree_branch"]
        .iter()
        .any(|k| !j[k].is_null())
    {
        require(
            same_dir(Path::new(text(&j["worktree_path"])), &s.root)
                && s.facts["worktreeMatch"] == true
                && (j["worktree_branch"].is_null() || j["worktree_branch"] == s.facts["branch"]),
            STALE,
        )?;
    }
    let mut out = json!({"cwd":cwd,"root":s.root});
    let name = match &q["worktree"] {
        Value::Bool(true) => "auto",
        Value::String(v) => v.trim(),
        Value::Null | Value::Bool(false) => "",
        _ => return Err(INVALID),
    };
    if name.is_empty() {
        require(q["baseCommit"].is_null(), INVALID)?;
        if action != Fork {
            for k in [
                "worktree_path",
                "worktree_branch",
                "worktree_name",
                "worktree_base_commit",
            ] {
                if !j[k].is_null() {
                    out[k] = j[k].clone();
                }
            }
        }
        return Ok(out);
    }
    require(matches!(action, Send | Fork) && valid_id(name), INVALID)?;
    let anchor = if !q["baseCommit"].is_null() {
        text(&q["baseCommit"]).trim()
    } else if action == Fork {
        text(first(&j["end_head"], &j["base_head"]))
    } else {
        "HEAD"
    };
    let base = commit(&s.root, anchor)?;
    let tree = &s.facts["worktree"];
    let path = Path::new(text(&tree["path"]));
    require(
        path.is_absolute()
            && path.is_dir()
            && !same_dir(path, &s.root)
            && (name == "auto" || tree["name"] == name)
            && !text(&tree["branch"]).is_empty(),
        STALE,
    )?;
    let common = workspace::git_common_dir(&s.root)?.ok_or(STALE)?;
    require(
        same_dir(&common, &workspace::git_common_dir(path)?.ok_or(STALE)?)
            && commit(path, "HEAD")? == base,
        STALE,
    )?;
    let anchored = path.join(cwd.strip_prefix(&s.root).map_err(|_| DENIED)?);
    let target = if anchored.is_dir() { &anchored } else { path };
    check_cwd(target, path)?;
    Ok(
        json!({"root":path,"cwd":target,"worktree_path":path,"worktree_branch":tree["branch"],"worktree_name":tree["name"],"worktree_base_commit":base}),
    )
}

pub(super) fn settings(
    s: &Scope,
    q: &Value,
    prior: &Value,
    target: &str,
    inherit: bool,
) -> StoreResult<Value> {
    let cfg = &s.config.config;
    let caps = &policy::registry()["agents"][target]["capabilities"];
    require(caps.is_object(), INVALID)?;
    require(policy::is_agent_enabled(cfg, target), DENIED)?;
    require(
        list(&s.facts["available"]).iter().any(|id| id == target),
        UNAVAILABLE,
    )?;
    for k in ["raw", "readonly", "restricted", "unrestricted", "last"] {
        require(q[k].is_null() || q[k].is_boolean(), INVALID)?;
    }
    let restricted = q["restricted"] == true;
    let unrestricted = q["unrestricted"] == true;
    require(
        !(restricted && unrestricted)
            && (!(restricted || unrestricted) || q["permissions"].is_null()),
        INVALID,
    )?;
    let default = policy::effective_permissions(cfg, target, false, false);
    let perm = if restricted || unrestricted {
        policy::effective_permissions(cfg, target, restricted, unrestricted)
    } else {
        first(&q["permissions"], &prior["permissions"])
            .as_str()
            .unwrap_or(default)
    };
    require(
        matches!(perm, "restricted" | "unrestricted")
            && (q["permissions"].is_null() || q["permissions"] == perm),
        INVALID,
    )?;
    let ro = policy::effective_readonly(
        cfg,
        prior.is_object().then_some(prior),
        q["readonly"].as_bool(),
    );
    require(
        (!ro || caps["readonly"] == true)
            && (perm != "restricted" || caps["supportsSandbox"] == true),
        UNAVAILABLE,
    )?;
    for bound in [prior, &s.facts, &s.facts["parent"]] {
        require(
            (ro || bound["readonly"] != true)
                && (perm == "restricted"
                    || (bound["restricted"] != true && bound["permissions"] != "restricted")),
            DENIED,
        )?;
    }
    require(
        perm != "unrestricted"
            || default != "restricted"
            || (prior.is_null() && s.entry == Entry::Cli && unrestricted),
        DENIED,
    )?;
    let mut options = json!({"kind":"send"});
    if inherit {
        options["prior"] = prior.clone();
    }
    for k in ["model", "effort"] {
        if !q[k].is_null() {
            let v = text(&q[k]).trim();
            require(
                !v.is_empty()
                    && !v.starts_with('-')
                    && !v.contains(char::is_whitespace)
                    && !v.contains('\0'),
                INVALID,
            )?;
            options[k] = v.into();
        }
    }
    let model = policy::resolve_model(&s.config, target, &options)?;
    let m = text(&model["model"]);
    require(
        model["model"].is_null()
            || (!m.is_empty()
                && !m.starts_with('-')
                && !m.contains(char::is_whitespace)
                && !m.contains('\0')),
        INVALID,
    )?;
    require(
        model["effort"].is_null()
            || list(&policy::efforts_for_target(target, m)).contains(&model["effort"]),
        INVALID,
    )?;
    let timeout = lifecycle::parse_valid_send_timeout(
        first(&q["timeout"], &prior["timeout"]),
        cfg["timeouts"]["send"].as_str().unwrap_or("none"),
    )
    .map_err(|_| INVALID)?;
    let stall =
        lifecycle::parse_optional_stall_timeout(first(&q["stallTimeout"], &prior["stall_timeout"]))
            .map_err(|_| INVALID)?;
    let mut out = json!({"target":target,"readonly":ro,"permissions":perm,"model":model["model"],"effort":model["effort"],"model_inherit":model["model"].is_null(),"effort_inherit":caps["effortEncodedInModel"]!=true && model["effort"].is_null(),"timeout":timeout,"stall_timeout":stall});
    if target == "dsh" {
        let stores = &s.facts["dshStores"][text(&prior["conversation_id"])];
        out["dsh_session_isolated"] = policy::resolve_dsh_session_isolation(
            cfg,
            inherit
                .then(|| prior["dsh_session_isolated"].as_bool())
                .flatten(),
            inherit && stores["isolated"] == true,
            inherit && stores["legacy"] == true,
            s.facts["disableDshIsolation"] == true,
        )?
        .into();
    }
    if !ro
        && let Some(cmd) = first(&q["verifyCmd"], &prior["verify_cmd"])
            .as_str()
            .filter(|v| !v.trim().is_empty())
    {
        out["verify_cmd"] = cmd.trim().into();
    }
    Ok(out)
}

fn attribution(s: &Scope, spec: &mut Value, j: &Value) {
    let f = &s.facts;
    let host = policy::normalize_host_id(text(&f["host"])).unwrap_or_else(|| "cli".into());
    spec["caller_host"] = host.into();
    spec["caller_session_id"] = f["sessionId"].clone();
    if !f["sessionTitle"].is_null() {
        spec["caller_session_title"] = f["sessionTitle"].clone();
    }
    let (host, session) = owner(j);
    spec["root_caller"] = json!({"host":host.map(Value::from).unwrap_or_else(||spec["caller_host"].clone()),"session_id":if session.is_empty(){spec["caller_session_id"].clone()}else{session.into()}});
    let title = first(
        &j["root_caller"]["title_snapshot"],
        first(&j["caller_session_title"], &f["sessionTitle"]),
    );
    if !title.is_null() {
        spec["root_caller"]["title_snapshot"] = title.clone();
    }
    spec["thread_id"] = first(&j["thread_id"], first(&j["id"], &spec["id"])).clone();
    if !f["parent"]["id"].is_null() {
        spec["parent_job_id"] = f["parent"]["id"].clone();
    }
    if s.entry == Entry::Flow {
        for k in [
            "flow_id",
            "flow_stage",
            "flow_role",
            "workflow_task",
            "owner_pid",
            "owner_identity",
        ] {
            if !f[k].is_null() {
                spec[k] = f[k].clone();
            }
        }
    }
}

pub(super) fn plan(s: &Scope, action: Action, q: &Value, id: &str) -> StoreResult<Plan> {
    require(
        valid_id(id)
            && q.is_object()
            && (q["cwd"].is_null() || q["cwd"].is_string())
            && (q["to"].is_null() || q["to"].is_string()),
        INVALID,
    )?;
    require(
        q["config"].is_null()
            && q["explicitConfigPath"].is_null()
            && (s.entry != Entry::Control || action == Send || q["verifyCmd"].is_null()),
        DENIED,
    )?;
    let state = s.read()?;
    let j = source(s, &state, action, q)?;
    require(!list(&state["jobs"]).iter().any(|j| j["id"] == id), STALE)?;
    let stored = original(s, j, action)?;
    let prior = if action == Restart { &stored } else { j };
    let to = text(&q["to"]).trim().to_lowercase();
    let target = match action {
        Send | Handoff => &to,
        Fork if !to.is_empty() => &to,
        _ => text(&prior["target"]),
    };
    let inherit =
        matches!(action, Continue | Restart) || (action == Handoff && target == j["target"]);
    let mut spec = settings(s, q, prior, target, inherit)?;
    let workspace = workspace_for(s, action, j, q)?;
    spec.as_object_mut()
        .unwrap()
        .extend(workspace.as_object().unwrap().clone());
    spec["id"] = id.into();
    spec["routing_depth"] = s.facts["routingDepth"]
        .as_u64()
        .unwrap_or(0)
        .saturating_add(1)
        .min(crate::MAX_JS_SAFE_INTEGER)
        .into();
    spec["raw"] = match action {
        Fork | Handoff => false,
        Restart => stored["raw"] == true,
        _ if action == Continue && s.entry == Entry::Control => j["raw"] == true,
        _ => q["raw"].as_bool().unwrap_or(j["raw"] == true),
    }
    .into();
    let mut body = match action {
        Restart => prompt(&stored["prompt"], false)?.to_owned(),
        Send | Continue => prompt(
            &q["prompt"],
            s.entry == Entry::Control && action == Continue,
        )?
        .to_owned(),
        Fork | Handoff => {
            let note = text(&q["prompt"]);
            require(
                (q["prompt"].is_null() || q["prompt"].is_string()) && note.len() <= 524288,
                INVALID,
            )?;
            let result = artifact(s, j, "result_file", "result.md")?.unwrap_or_default();
            if action == Handoff {
                envelope::handoff(j, &stored, &result, text(&s.facts["diffStat"]), note)
            } else {
                let name = if q["worktree"] == true {
                    "auto"
                } else {
                    text(&q["worktree"])
                };
                envelope::fork(
                    j,
                    &stored,
                    &result,
                    text(&spec["worktree_base_commit"]),
                    name,
                    note,
                )
            }
        }
    };
    let standing = text(&s.facts["instructions"]).trim();
    if action == Send
        && spec["raw"] != true
        && !standing.is_empty()
        && s.facts["inheritInstructions"] != false
    {
        body = format!("[Standing Instructions]\n{standing}\n\n{body}");
    }
    require(body.len() <= 524288, INVALID)?;
    spec["prompt"] = body.into();
    spec["conversation_id"] = if action == Continue {
        j["conversation_id"].clone()
    } else {
        Value::Null
    };
    spec["continued_from"] = Value::Null;
    spec["restarted_from"] = Value::Null;
    if let Some(k) = match action {
        Send => None,
        Continue => Some("continued_from"),
        Restart => Some("restarted_from"),
        Handoff => Some("handed_off_from"),
        Fork => Some("forked_from"),
    } {
        spec[k] = j["id"].clone();
    }
    attribution(s, &mut spec, if action == Fork { &Value::Null } else { j });
    let input = envelope::wrap(s, &mut spec);
    Ok(Plan {
        action,
        request: q.clone(),
        source: j.clone(),
        spec,
        input,
    })
}
