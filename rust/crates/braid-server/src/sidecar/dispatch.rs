//! Workbench dispatch: only the request is browser-supplied. Scope, worker and
//! worktree evidence always come from this process and the selected repository.
mod steer;
mod worktree;
pub(super) use worktree::probe as probe_worktree;

use super::{Control, Reply, fail, home, text, timestamp};
use braid_core::{
    CoreError, EffectState, ErrorCategory,
    dispatch::{self, Entry, Plan, Scope, Start},
    lock,
    reader::{policy, state, workspace},
    store::policy_store,
};
use braid_runtime::{drivers, targets};
use serde_json::{Value, json};
use std::{
    env, fs,
    hash::{BuildHasher, RandomState},
    io,
    path::Path,
    process::{Child, Command, Stdio},
};

pub(super) const MAX_CONTROL_PROMPT_BYTES: usize = 32 * 1024;
type Failure = (u16, Value);

fn rejected(err: CoreError) -> Failure {
    let status = match err.category {
        ErrorCategory::InvalidInput => 400,
        ErrorCategory::Unauthorized => 403,
        _ => 409,
    };
    let reason = json!(err.category);
    (
        status,
        json!({"ok":false,"reason":reason,"error":format!("Control action rejected: {}.",text(&reason))}),
    )
}

fn id(target: &str) -> String {
    let date: String = timestamp()[2..19]
        .chars()
        .filter(char::is_ascii_digit)
        .collect();
    let suffix = RandomState::new().hash_one(std::process::id()) & 0xffffff;
    format!("{target}-{date}-{suffix:06x}")
}

pub(super) fn spawn_worker(kind: &str, id: &str, root: &Path, log: &Path) -> io::Result<Child> {
    if log.is_symlink() || !matches!(kind, "_worker" | "_flow_worker") {
        return Err(io::Error::other("Invalid worker launch"));
    }
    let file = fs::OpenOptions::new().create(true).append(true).open(log)?;
    let mut cmd = Command::new(env::current_exe()?);
    cmd.args([kind, id])
        .current_dir(root)
        .env("BRAID_HOME", home())
        .env("BRAID_NATIVE_WORKER", "1")
        .env_remove("ANTIGRAVITY_SIDECAR_UI_TOKEN")
        .env_remove("ANTIGRAVITY_CSRF_TOKEN")
        .stdin(Stdio::null())
        .stdout(file.try_clone()?)
        .stderr(file);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0200); // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn()
}

// Core registered this exact job under state.lock. The native worker records
// its own PID and process identity before it launches the target.
fn start(scope: &Scope, plan: &Plan, job: &Value) -> Start {
    let mut spec = plan.spec().clone();
    let target = text(&plan.spec()["target"]);
    let root = Path::new(text(&plan.spec()["root"]));
    let dir = super::trajectory(root);
    let files = dir.join("jobs");
    let id = text(&job["id"]);
    let file = files.join(format!("{id}.spec.json"));
    if dir.is_symlink()
        || files.is_symlink()
        || file.is_symlink()
        || job["spec_file"] != json!(file)
    {
        return Start::NotStarted;
    }
    if let Ok(Some(common)) = workspace::git_common_dir(root)
        && policy_store::register_repo_trajectory(
            &home(),
            &common,
            root,
            &dir,
            text(&job["started_at"]),
        )
        .is_err()
    {
        return Start::NotStarted;
    }
    spec["binary"] = scope.facts["binary"].clone();
    spec["created_at"] = job["started_at"].clone();
    spec["explicit_config_path"] = scope.facts["explicitConfigPath"].clone();
    if spec["stall_timeout"].is_null() {
        let cfg = &scope.config.config;
        spec["stall_timeout"] = cfg["defaults"][target]["stallTimeout"]
            .as_str()
            .or_else(|| cfg["timeouts"]["stall"].as_str())
            .into();
    }
    if lock::write_atomic(&file, spec.to_string().as_bytes()).is_err() {
        return Start::NotStarted;
    }
    let log = files.join(format!("{id}.log"));
    let Ok(mut child) = spawn_worker("_worker", id, Path::new(text(&spec["cwd"])), &log) else {
        return Start::NotStarted;
    };
    let mut launched = job.clone();
    launched["pid"] = child.id().into();
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Start::Started(launched)
}

fn read_state(dir: &Path) -> Result<Value, Failure> {
    if dir.is_symlink() || dir.join("state.json").is_symlink() || dir.join("jobs").is_symlink() {
        return Err(fail(409, "Invalid trajectory path."));
    }
    state::load_state(dir).map_err(rejected)
}

fn scope(ctx: &Control, root: &Path, target: &str, prior: &Value) -> Result<Scope, Failure> {
    let binary = targets::resolve_target_binary(target)
        .and_then(|p| std::path::absolute(p).ok())
        .filter(|p| targets::is_executable_file(p, true));
    let mut paths = policy::ConfigPaths::new(
        &env::home_dir().unwrap_or_default(),
        env::var_os("BRAID_HOME").as_deref().map(Path::new),
        env::var_os("BRAID_CONFIG_DIR").as_deref().map(Path::new),
    );
    paths.home = home();
    paths.explicit = env::var_os("BRAID_CONFIG")
        .filter(|p| !p.is_empty())
        .and_then(|p| std::path::absolute(p).ok());
    let mut facts = json!({
        "host":"agy", "sessionId":ctx.session, "global":ctx.session.as_deref().is_none_or(str::is_empty),
        "available":binary.as_ref().map(|_| [target]), "binary":binary,
        "explicitConfigPath":paths.explicit,
        "routingDepth":env::var("BRAID_ROUTING_DEPTH").ok().and_then(|s|s.parse::<u64>().ok()),
        "disableDshIsolation":env::var("BRAID_DSH_ISOLATE_SESSIONS").as_deref()==Ok("0"),
    });
    if matches!(ctx.action.as_str(), "send" | "fork") {
        facts["sessionTitle"] = ctx.payload["callerSessionTitle"].as_str().into();
    } else {
        facts["sessionTitle"] = prior["caller_session_title"].clone();
        let local = super::trajectory(root);
        let mut siblings = Vec::new();
        for dir in super::family(root).into_iter().filter(|d| *d != local) {
            let mut other = read_state(&dir)?;
            if let Value::Array(jobs) = other["jobs"].take() {
                siblings.extend(jobs);
            }
        }
        facts["familyJobs"] = Value::Array(siblings);
    }
    probe_worktree(root, prior, &mut facts, ctx.action == "handoff");
    if target == "dsh"
        && prior["target"] == "dsh"
        && ctx.action != "fork"
        && let Some(session) = prior["conversation_id"].as_str()
    {
        let isolated = drivers::try_resolve_dsh_session_isolation(
            root,
            Some(session),
            prior["dsh_session_isolated"].as_bool(),
        )
        .map_err(|_| fail(409, "DSH session isolation unavailable."))?;
        facts["dshStores"][session] = json!({"isolated":isolated,"legacy":!isolated});
    }
    let mut scope = Scope::new(&paths.home, root, &timestamp(), facts).map_err(rejected)?;
    scope.entry = Entry::Control;
    scope.config = policy::load_effective_config(&paths, Some(root), true).map_err(rejected)?;
    Ok(scope)
}

fn request(ctx: &Control, prior: &Value) -> Reply {
    let p = &ctx.payload;
    let mut q = json!({});
    for key in [
        "to",
        "prompt",
        "readonly",
        "restricted",
        "unrestricted",
        "config",
        "explicitConfigPath",
        "verifyCmd",
        "model",
        "effort",
        "timeout",
        "raw",
    ] {
        if let Some(value) = p.get(key) {
            q[key] = value.clone();
        }
    }
    if ctx.action == "send" {
        q["cwd"] = if p["cwd"].is_null() || p["cwd"] == "" {
            json!(ctx.workspace)
        } else {
            p["cwd"].clone()
        };
        if q["verifyCmd"].is_null() {
            q["verifyCmd"] = p["verify"].clone();
        }
    } else {
        q["id"] = ctx.id().into();
        for key in [
            "executionId",
            "recoveryRevision",
            "trajectoryId",
            "permissions",
        ] {
            q[key] = p[key].clone();
        }
        if ctx.action == "continue" {
            let prompt = text(&q["prompt"]).trim();
            if prompt.is_empty() {
                return Err(fail(400, "Continue requires a non-empty prompt."));
            }
        }
        if prior["id"] != ctx.id() || prior["readonly"] == true && p["readonly"] == false {
            return Err(fail(409, "Source execution or permissions changed."));
        }
    }
    Ok(q)
}

fn response(action: &str, prior: &Value, record: Value) -> Value {
    let mut out = json!({"ok":true,"job_id":record["id"],"status":record["status"],"target":record["target"]});
    let fields = match action {
        "send" => "readonly permissions model effort timeout started_at",
        "continue" => "continued_from conversation_id",
        "restart" => "restarted_from",
        "handoff" => "handed_off_from thread_id model effort",
        _ => "forked_from thread_id model effort",
    };
    for k in fields.split_whitespace() {
        out[k] = record[k].clone();
    }
    if matches!(action, "handoff" | "fork") {
        out["from_target"] = prior["target"].clone();
    }
    if matches!(action, "send" | "fork") && record["worktree_path"].is_string() {
        for k in ["worktree_path", "worktree_branch", "worktree_base_commit"] {
            out[k] = record[k].clone();
        }
    }
    if action == "send" {
        out["job"] = record;
    }
    out
}

fn verify_source(ctx: &Control, root: &Path, prior: &Value) -> Result<(), Failure> {
    let dir = workspace::workspace_trajectory_dir(&home(), root).map_err(rejected)?;
    if ctx.pinned.as_ref().is_some_and(|p| p != &dir) {
        return Err(fail(409, "Source workspace changed."));
    }
    if ctx.action != "send" {
        let state = read_state(&dir)?;
        let mut jobs = state["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|j| j["id"] == ctx.id());
        if jobs.next() != Some(prior) || jobs.next().is_some() {
            return Err(fail(409, "Source execution changed. Refresh the task."));
        }
    }
    Ok(())
}

pub(super) fn execute(ctx: &Control) -> Reply {
    let action = ctx.action.as_str();
    if matches!(action, "steer:preview" | "steer:receipt" | "steer") {
        return steer::execute(ctx);
    }
    let planner = match action {
        "send" => dispatch::dispatch_send,
        "continue" => dispatch::continue_job,
        "restart" => dispatch::dispatch_restart,
        "handoff" => dispatch::dispatch_handoff,
        "fork" => dispatch::dispatch_fork,
        _ => return Err(fail(400, "Unknown dispatch action.")),
    };
    let root = workspace::repo_root(&ctx.workspace, None).map_err(rejected)?;
    let prior = match &ctx.expected {
        Some(job) => job,
        None if action == "send" => &Value::Null,
        None => return Err(fail(409, "Source execution changed. Refresh the task.")),
    };
    let mut q = request(ctx, prior)?;
    verify_source(ctx, &root, prior)?;
    let target = match action {
        "continue" | "restart" => text(&prior["target"]),
        "fork" if text(&q["to"]).trim().is_empty() => text(&prior["target"]),
        _ => text(&q["to"]),
    }
    .trim()
    .to_ascii_lowercase();
    let child = id(&target);
    let mut s = scope(ctx, &root, &target, prior)?;
    // Check source, policy and capabilities before creating a Git branch.
    let mut plan = planner(&s, &q, &child).map_err(rejected)?;
    let tree = worktree::create(ctx, &root, plan.spec(), prior, &child)?;
    if let Some(tree) = &tree {
        q["worktree"] = tree.facts["name"].clone();
        q["baseCommit"] = tree.facts["base_commit"].clone();
        s.facts["worktree"] = tree.facts.clone();
        plan = planner(&s, &q, &child).map_err(|err| tree.rollback(rejected(err)))?;
    }
    if let Err(err) = verify_source(ctx, &root, prior) {
        return Err(match tree {
            Some(tree) => tree.rollback(err),
            None => err,
        });
    }
    match dispatch::launch(&s, plan, |plan, job| start(&s, plan, job)) {
        Ok(record) => Ok(response(action, prior, record)),
        Err(err) => {
            if err.effect == EffectState::NotApplied
                && let Some(tree) = tree
            {
                return Err(tree.rollback(rejected(err)));
            }
            Err(rejected(err))
        }
    }
}
