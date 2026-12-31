//! Staged flows use the core checkpoint reducer. Only ESM requires a Node worker.

use super::{JobContext, RuntimeError, cancelled, post_finish, register_worker, timestamp};
use braid_core::{
    CoreError, DurationSpec, dispatch,
    flow::{FlowResult, checkpoint::Store, staged::Definition},
    lifecycle, lock, observation,
    process::ProcessIdentity,
    reader::{state, workspace},
    retention::worktree::ManagedRepo,
    store::jobs,
};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use std::{env, fs, io, process, thread};

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn js_entrypoint(exe: &Path) -> Option<PathBuf> {
    let package = exe
        .ancestors()
        .find(|p| p.ends_with("native") || p.ends_with("rust/target"))?;
    let root = if package.ends_with("native") {
        package.parent()?
    } else {
        package.parent()?.parent()?
    };
    Some(root.join("bin/braid.mjs"))
}

// FlowHost only accepts a running record owned by the Node worker's PID.
fn transfer(ctx: &JobContext, pid: u32) -> io::Result<bool> {
    lock::update_trajectory_state(&ctx.dir, Default::default(), |state| {
        let Some(job) = state["jobs"].as_array_mut().and_then(|jobs| {
            jobs.iter_mut()
                .find(|j| j["status"] == "running" && jobs::same_worker(j, &ctx.job))
        }) else {
            return Ok(None);
        };
        job["pid"] = pid.into();
        job["worker_identity"] = ProcessIdentity::probe(pid)
            .ok()
            .flatten()
            .map(|id| json!(id))
            .unwrap_or(Value::Null);
        Ok(Some(()))
    })
    .map(|receipt| receipt.is_some())
}

#[cfg(windows)]
#[allow(
    unsafe_code,
    reason = "Windows has no std API to resume a suspended child"
)]
fn exec_node(ctx: &JobContext, cmd: &mut Command) -> io::Result<i32> {
    use std::os::windows::{
        io::AsRawHandle,
        process::{ChildExt, CommandExt},
    };
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn ResumeThread(thread: std::os::windows::io::RawHandle) -> u32;
    }
    // CREATE_SUSPENDED prevents JS from checking the old PID before the commit.
    let mut child = cmd.creation_flags(0x00000004).spawn()?;
    let started = transfer(ctx, child.id()).and_then(|owns| {
        // SAFETY: the owned child keeps its suspended primary thread alive during this call.
        if owns && unsafe { ResumeThread(child.main_thread_handle().as_raw_handle()) } != 1 {
            return Err(io::Error::last_os_error());
        }
        Ok(owns)
    });
    if !matches!(started, Ok(true)) {
        let _ = child.kill();
        let _ = child.wait();
        return started.map(|_| 0);
    }
    Ok(child.wait()?.code().unwrap_or(1))
}

#[cfg(unix)]
fn exec_node(ctx: &JobContext, cmd: &mut Command) -> io::Result<i32> {
    use std::os::unix::process::CommandExt;
    if ctx.job["pid"].is_null() && !transfer(ctx, process::id())? {
        return Ok(0);
    }
    Err(cmd.exec())
}

fn dynamic(ctx: &JobContext, id: &str) -> io::Result<i32> {
    let path = env::var_os("BRAID_BIN")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| js_entrypoint(&env::current_exe().ok()?))
        .filter(|p| p.is_file())
        .ok_or_else(|| io::Error::other("cannot locate bin/braid.mjs; set BRAID_BIN"))?;
    exec_node(
        ctx,
        Command::new("node")
            .arg(std::path::absolute(path)?)
            .args(["_flow_worker", id]),
    )
}

// Translate the declarative YAML subset to ordered JSON: schema and pool key order
// participates in Definition's hash. Do not expand YAML tags, anchors or aliases.
fn yaml_split(s: &str, delimiter: char) -> Option<(&str, &str)> {
    let mut quote = None;
    let mut escaped = false;
    let mut depth = 0usize;
    for (i, c) in s.char_indices() {
        if escaped {
            escaped = false;
        } else if let Some(q) = quote {
            if c == q {
                quote = None;
            } else if q == '"' && c == '\\' {
                escaped = true;
            }
        } else if c == delimiter && depth == 0 {
            if c != '#' || i == 0 || s[..i].ends_with(char::is_whitespace) {
                return Some((&s[..i], &s[i + 1..]));
            }
        } else if matches!(c, '\'' | '"') && (i == 0 || s[..i].ends_with([' ', '[', '{', ','])) {
            quote = Some(c);
        } else if c == '{' || c == '[' {
            depth += 1;
        } else if c == '}' || c == ']' {
            depth = depth.saturating_sub(1);
        }
    }
    None
}

const INVALID_YAML: &str = "invalid or unsupported declarative YAML";

fn yaml_value(raw: &str, depth: usize) -> FlowResult<String> {
    let s = raw.trim();
    if depth > 64 || s.starts_with(['!', '*', '&', '|', '>']) {
        return Err(INVALID_YAML);
    }
    if s.starts_with('[') || s.starts_with('{') {
        let map = s.starts_with('{');
        let mut rest = s[1..]
            .strip_suffix(if map { '}' } else { ']' })
            .ok_or(INVALID_YAML)?;
        let mut items = vec![];
        while !rest.trim().is_empty() {
            let (item, next) = yaml_split(rest, ',').unwrap_or((rest, ""));
            rest = next;
            items.push(if map {
                let (k, v) = yaml_split(item, ':').ok_or(INVALID_YAML)?;
                format!(
                    "{}:{}",
                    yaml_value(k, depth + 1)?,
                    yaml_value(v, depth + 1)?
                )
            } else {
                yaml_value(item, depth + 1)?
            });
        }
        let items = items.join(",");
        return Ok(if map {
            format!("{{{items}}}")
        } else {
            format!("[{items}]")
        });
    }
    if let Some(rest) = s.strip_prefix('\'') {
        return Ok(Value::from(
            rest.strip_suffix('\'')
                .ok_or(INVALID_YAML)?
                .replace("''", "'"),
        )
        .to_string());
    }
    if s.starts_with('"') || serde_json::from_str::<Value>(s).is_ok() {
        return Ok(s.into());
    }
    Ok(match s.to_ascii_lowercase().as_str() {
        "" | "null" | "~" => "null".into(),
        "true" | "false" => s.to_ascii_lowercase(),
        _ => Value::from(s).to_string(),
    })
}

fn yaml_block(lines: &mut &[(usize, String)], depth: usize) -> FlowResult<String> {
    if depth > 64 {
        return Err(INVALID_YAML);
    }
    let (indent, first) = lines.first().ok_or(INVALID_YAML)?;
    let sequence = first == "-";
    let mut fields = HashSet::new();
    let mut items = vec![];
    while let Some((n, s)) = lines.first() {
        if n != indent || sequence != (s == "-") {
            break;
        }
        *lines = &lines[1..];
        let (key, raw) = if sequence {
            (String::new(), "")
        } else if let Some((key, value)) =
            yaml_split(s, ':').filter(|(_, v)| v.is_empty() || v.starts_with(' '))
        {
            let key = yaml_value(key, depth)?;
            if !key.starts_with('"') || !fields.insert(key.clone()) {
                return Err(INVALID_YAML);
            }
            (format!("{key}:"), value.trim())
        } else if items.is_empty() {
            return yaml_value(s, depth);
        } else {
            return Err(INVALID_YAML);
        };
        let value = if raw.is_empty()
            && lines
                .first()
                .is_some_and(|(i, t)| i > indent || (!sequence && i == indent && t == "-"))
        {
            yaml_block(lines, depth + 1)?
        } else {
            yaml_value(raw, depth)?
        };
        items.push(key + &value);
    }
    let body = items.join(",");
    Ok(if sequence {
        format!("[{body}]")
    } else {
        format!("{{{body}}}")
    })
}

fn definition(source: &str, yaml: bool) -> FlowResult<Definition> {
    let source = source.trim_start_matches('\u{feff}');
    if !yaml || source.trim_start().starts_with('{') {
        return Definition::parse(source);
    }
    let mut lines = vec![];
    let mut input = source.lines().peekable();
    while let Some(line) = input.next() {
        let mut indent = line.len() - line.trim_start_matches(' ').len();
        let raw = &line[indent..];
        if raw.starts_with('\t') {
            return Err(INVALID_YAML);
        }
        let mut s = yaml_split(raw, '#').map_or(raw, |(s, _)| s).trim_end();
        if s.is_empty() || (s == "---" && lines.is_empty()) || s == "..." {
            continue;
        }
        if let Some(body) = s.strip_prefix("- ") {
            lines.push((indent, "-".to_owned()));
            let value = body.trim_start();
            indent += s.len() - value.len();
            s = value;
        }
        if let Some((k, marker)) = yaml_split(s, ':')
            && matches!(marker.trim(), "|" | "|-" | ">" | ">-")
        {
            let mut block = vec![];
            let mut margin = None;
            while let Some(&next) = input.peek() {
                let width = next.len() - next.trim_start_matches(' ').len();
                if !next.trim().is_empty() && width <= indent {
                    break;
                }
                input.next();
                block.push(if next.trim().is_empty() {
                    ""
                } else {
                    let start = *margin.get_or_insert(width);
                    if width < start {
                        return Err(INVALID_YAML);
                    }
                    &next[start..]
                });
            }
            let mut body = block.join(if marker.contains('>') { " " } else { "\n" });
            if !marker.ends_with('-') {
                body.push('\n');
            }
            lines.push((indent, format!("{k}: {}", Value::from(body))));
        } else {
            lines.push((indent, s.to_owned()));
        }
    }
    let mut rest = lines.as_slice();
    let ordered = yaml_block(&mut rest, 0)?;
    if !rest.is_empty() {
        return Err(INVALID_YAML);
    }
    Definition::parse(&ordered)
}

fn approval_text(id: &str, evidence: &Value) -> String {
    let mut body = String::new();
    for approval in list(&evidence["approvals"]) {
        let key = text(&approval["waiting_stage"]["key"]);
        body += &format!("Workflow {id} paused before stage \"{key}\" awaiting approval.\n");
        let deps = list(&approval["dependencies"]);
        if deps.is_empty() {
            body += "Prior stage evidence: no completed stage.\n";
        }
        for dep in deps {
            body += &format!(
                "Prior stage: {} ({})\n",
                text(&dep["title"]),
                text(&dep["key"])
            );
            for t in list(&dep["tasks"]) {
                body += &format!(
                    "- {}: {}; {}/{}\n  Output: {}\n",
                    text(&t["task_key"]),
                    text(&t["status"]),
                    text(&t["target"]),
                    t["model"].as_str().unwrap_or("default"),
                    text(&t["summary_excerpt"])
                );
            }
        }
        body += &format!("Approve & resume: braid flow approve {id} {key}\n");
    }
    body
}

fn summary(tick: &Value, parallel: bool) -> String {
    let mut body = "# Staged Workflow Summary (DONE)\n\n".to_owned();
    let stages = list(&tick["job"]["workflow"]["stages"]);
    for s in stages {
        let icon = if s["phase"] == "skipped" {
            "↷"
        } else {
            "✓"
        };
        body += &format!(
            "- {icon} **{}** (`{}`): {}\n",
            text(&s["title"]),
            text(&s["key"]),
            text(&s["phase"])
        );
    }
    let mut branches: Vec<_> = stages
        .iter()
        .filter(|s| tick["outputs"][text(&s["key"])].is_object())
        .collect();
    if parallel {
        body += "\n## Parallel Branch Outputs\n\nEach branch produced its own output; worktrees are not auto-merged.\n";
    } else if branches.len() > 1 {
        branches.drain(..branches.len() - 1);
    }
    for stage in branches {
        let key = text(&stage["key"]);
        let title = if parallel {
            text(&stage["title"])
        } else {
            "Latest Stage Output"
        };
        let heading = if parallel { "###" } else { "##" };
        body += &format!("\n{heading} {title} (`{key}`)\n\n");
        for (k, output) in tick["outputs"][key].as_object().unwrap() {
            let value = output
                .as_str()
                .map_or_else(|| format!("{output:#}"), str::to_owned);
            body += &format!("{heading}# {k}\n\n{value}\n\n");
        }
    }
    body
}

fn core(error: CoreError) -> RuntimeError {
    RuntimeError::new(
        3,
        format!("flow: {:?} ({:?})", error.category, error.effect),
    )
}

fn spawn_worker(job: &Value, spec: &Value) -> io::Result<Child> {
    let log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(text(&job["log_file"]))?;
    let mut command = Command::new(env::current_exe()?);
    if let Some(config) = spec["explicit_config_path"].as_str() {
        command.env("BRAID_CONFIG", config);
    }
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, 0x08000000);
    command
        .args(["_worker", text(&job["id"])])
        .current_dir(text(&job["cwd"]))
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log)
        .spawn()
}

struct Worker {
    child: Child,
    dir: PathBuf,
    job: Value,
}

fn launch(
    ctx: &JobContext,
    store: &mut Store<'_>,
    action: &Value,
    workers: &mut Vec<Worker>,
) -> Result<(), RuntimeError> {
    let target = text(&action["target"]);
    if crate::targets::resolve_target_binary(target).is_none() {
        return Err(RuntimeError::new(3, format!("Target {target} not found")));
    }
    let home = super::config_paths(None).home;
    let mut scope = dispatch::Scope::new(&home, &ctx.root, &timestamp(), json!({
        "available":[target], "parent":ctx.job, "host":ctx.job["caller_host"],
        "sessionId":ctx.job["caller_session_id"], "sessionTitle":ctx.job["caller_session_title"],
        "routingDepth":ctx.spec["routing_depth"]
    })).map_err(core)?;
    scope.config = ctx.config()?;
    let tree = if !action["worktree"].is_null() {
        let repo = ManagedRepo::open(&home, &ctx.root)?;
        let name = action["worktree"]
            .as_str()
            .filter(|v| *v != "auto")
            .unwrap_or(text(&action["jobId"]));
        let relative = Path::new(text(&action["cwd"]))
            .strip_prefix(&ctx.root)
            .map_err(|_| RuntimeError::new(3, "invalid worktree cwd"))?;
        let plan = repo.plan_worktree_create(name, None, relative, action["mirrorEnv"] == true)?;
        scope.facts["worktree"] = json!(plan);
        Some((repo.create(&plan)?, repo))
    } else {
        None
    };
    let mut started = false;
    let result = (|| {
        let plan = store
            .plan(&ctx.job, action, &mut scope)
            .map_err(str::to_owned)?;
        let root = Path::new(text(&plan.spec()["root"]));
        let dir = workspace::workspace_trajectory_dir(&home, root).map_err(core)?;
        store.add_worktree(dir.clone()).map_err(str::to_owned)?;
        dispatch::launch(&scope, plan, |_, job| match spawn_worker(job, &ctx.spec) {
            Ok(child) => {
                started = true;
                workers.push(Worker {
                    child,
                    dir,
                    job: job.clone(),
                });
                dispatch::Start::Started(job.clone())
            }
            Err(_) => dispatch::Start::NotStarted,
        })
        .map_err(core)?;
        store.registered(&ctx.job, action).map_err(str::to_owned)?;
        Ok(())
    })();
    if !started && let Some((created, repo)) = tree {
        repo.rollback_unstarted(&created, true)?;
    }
    result
}

fn reap(workers: &mut Vec<Worker>) -> Result<(), RuntimeError> {
    for i in (0..workers.len()).rev() {
        if workers[i].child.try_wait()?.is_none() {
            continue;
        }
        let w = workers.swap_remove(i);
        let state = state::load_state(&w.dir).map_err(core)?;
        if let Some(job) = list(&state["jobs"])
            .iter()
            .find(|j| jobs::same_execution(j, &w.job))
            && job["status"] == "running"
            && (job["pid"].is_null() || job["pid"] == w.child.id())
        {
            jobs::publish_result(
                &w.dir,
                job,
                &jobs::Report {
                    status: "crashed",
                    reason: Some("worker_exited"),
                    finished_at: &timestamp(),
                    body: "Job failed:\nWorker exited before publishing a result.\n",
                    ..Default::default()
                },
            )
            .map_err(core)?;
        }
    }
    Ok(())
}

fn stop(w: &Worker) -> Result<(), RuntimeError> {
    lifecycle::cancel_job_tree(&[&w.dir], &w.job, Duration::ZERO).map_err(core)?;
    Ok(())
}

type Outcome = (Option<&'static str>, String);

fn run_staged(ctx: &mut JobContext, workers: &mut Vec<Worker>) -> Result<Outcome, RuntimeError> {
    let id = text(&ctx.job["id"]);
    let file = ctx.root.join(text(&ctx.spec["flow_file"]));
    let yaml = !file
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
    let def = definition(&fs::read_to_string(file)?, yaml).map_err(str::to_owned)?;
    let mut store = Store::new(&ctx.dir, id, &def).map_err(str::to_owned)?;
    let initial = store.init().map_err(str::to_owned)?;
    if !jobs::same_worker(&initial, &ctx.job) {
        return Err(RuntimeError::new(3, "stale_worker"));
    }
    if ctx.job["workflow"].is_object() {
        let workspace =
            workspace::Workspace::open(&super::config_paths(None).home, &ctx.root, None)
                .map_err(core)?;
        for t in workspace.resolve_family_trajectories().map_err(core)? {
            store
                .add_worktree(t.trajectory_dir)
                .map_err(str::to_owned)?;
        }
    }
    let DurationSpec::Milliseconds { ms } =
        lifecycle::budget(lifecycle::Budget::Flow, &ctx.spec["timeout"]).map_err(str::to_owned)?
    else {
        return Err(RuntimeError::new(3, "flow requires a finite timeout"));
    };
    let deadline = Instant::now() + Duration::from_millis(ms);
    ctx.spec["defaultTimeout"] = ctx.config()?.config["timeouts"]["send"].clone();
    loop {
        if cancelled(ctx) {
            return Ok((Some("canceled"), "Execution canceled.".into()));
        }
        if Instant::now() >= deadline {
            return Ok((
                Some("hard_timeout"),
                format!("Flow timed out after {}.", text(&ctx.spec["timeout"])),
            ));
        }
        reap(workers)?;
        let tick = store.advance(&ctx.job, &ctx.spec).map_err(str::to_owned)?;
        match text(&tick["phase"]) {
            "done" => return Ok((None, summary(&tick, def.value()["parallelStages"] == true))),
            "waiting_approval" => {
                let view = store.view().map_err(str::to_owned)?;
                return Ok((
                    Some("waiting_approval"),
                    approval_text(id, &view["evidence"]),
                ));
            }
            phase @ ("failed" | "attention") => {
                let reason = if phase == "failed" {
                    "stage_failed"
                } else {
                    "attention"
                };
                let msg = tick["job"]["workflow"]["error"].as_str().unwrap_or(reason);
                return Ok((Some(reason), msg.to_owned()));
            }
            _ => {}
        }
        for w in workers
            .iter()
            .filter(|w| list(&tick["cancelJobIds"]).contains(&w.job["id"]))
        {
            stop(w)?;
        }
        for action in list(&tick["actions"]) {
            if cancelled(ctx) || Instant::now() >= deadline {
                break;
            }
            launch(ctx, &mut store, action, workers)?;
        }
        thread::sleep(
            Duration::from_millis(100).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
}

fn finish(ctx: &JobContext, outcome: (Option<&str>, String)) -> Result<i32, RuntimeError> {
    let state = state::load_state(&ctx.dir).map_err(core)?;
    let Some(current) = list(&state["jobs"])
        .iter()
        .find(|j| jobs::same_worker(j, &ctx.job) && j["status"] == "running")
    else {
        return Ok(0);
    };
    let (mut reason, mut body) = outcome;
    if reason != Some("incomplete_teardown")
        && (!current["cancel_requested_at"].is_null() || cancelled(ctx))
    {
        reason = Some("canceled");
        body = "Execution canceled.".into();
    }
    let (status, code) = match reason {
        None => ("done", 0),
        Some("waiting_approval" | "attention" | "blocked") => ("attention", 5),
        Some("canceled") => ("canceled", 4),
        _ => ("error", 3),
    };
    let job = jobs::publish_result(
        &ctx.dir,
        current,
        &jobs::Report {
            status,
            body: &body,
            reason,
            warnings: reason == Some("blocked"),
            finished_at: &timestamp(),
            failure_certainty: reason
                .filter(|r| !matches!(*r, "waiting_approval" | "blocked"))
                .map(|r| observation::failure_certainty(current, r).into()),
            ..Default::default()
        },
    )
    .map_err(core)?;
    post_finish(ctx, &job, &body);
    if code == 0 {
        let _ = fs::remove_file(
            ctx.dir
                .join("jobs")
                .join(format!("{}.progress.json", text(&job["id"]))),
        );
    }
    Ok(code)
}

/// One registered ESM worker per bridge session. Keep the trusted paths and
/// execution evidence here, never accept replacements from a callback.
pub struct FlowHost(JobContext);

impl FlowHost {
    pub fn register(id: &str, pid: u32) -> Result<Option<Self>, RuntimeError> {
        let mut ctx = JobContext::load(id)?;
        if ctx.job["target"] != "flow"
            || !text(&ctx.spec["flow_file"])
                .to_ascii_lowercase()
                .ends_with(".mjs")
        {
            return Err(RuntimeError::new(3, "not an ESM flow"));
        }
        if ctx.job["status"] != "running"
            || ctx.job["pid"] != pid
            || !ctx.job["worker_started_at"].is_null()
        {
            return Ok(None);
        }
        let identity = ProcessIdentity::probe(pid)?
            .ok_or_else(|| io::Error::other("worker identity unavailable"))?;
        ctx.job = jobs::record_worker(
            &ctx.dir,
            &ctx.job,
            pid.into(),
            &timestamp(),
            json!(identity),
        )?;
        ctx.spec["explicit_config_path"] = json!(ctx.paths.explicit);
        Ok(Some(Self(ctx)))
    }

    pub fn snapshot(&self) -> Value {
        json!({"job": self.0.job, "spec": self.0.spec, "root": self.0.root})
    }

    pub fn cancelled(&self) -> bool {
        cancelled(&self.0)
    }

    pub fn settle(&self) -> Result<lifecycle::CancelReport, RuntimeError> {
        let ctx = &self.0;
        let family = workspace::Workspace::open(&ctx.paths.home, &ctx.root, None)?
            .resolve_family_trajectories()?;
        let dirs: Vec<_> = family.iter().map(|t| t.trajectory_dir.as_path()).collect();
        if dirs.first().copied() != Some(ctx.dir.as_path())
            || dirs.iter().any(|dir| {
                dir.is_symlink()
                    || dir.join("state.json").is_symlink()
                    || dir.join("jobs").is_symlink()
            })
        {
            return Err(RuntimeError::new(3, "invalid trajectory path"));
        }
        Ok(lifecycle::cancel_descendants(
            &dirs,
            &ctx.job,
            Duration::from_millis(lifecycle::CANCEL_GRACE_MS),
        )?)
    }

    pub fn finish(self, reason: Option<&str>, body: &str) -> Result<i32, RuntimeError> {
        let body = match reason {
            None | Some("waiting_approval" | "blocked") => body.to_owned(),
            Some(reason) => {
                let heading = if reason == "attention" {
                    "Job needs attention"
                } else {
                    "Job failed"
                };
                format!("{heading}:\n{}\n", crate::delivery::redact(body))
            }
        };
        finish(&self.0, (reason, body))
    }
}

/// Run an owned staged checkpoint, or hand a JavaScript flow to its ESM host.
pub fn cmd_flow_worker(flow_id: &str) -> Result<i32, RuntimeError> {
    let mut ctx = JobContext::load(flow_id)?;
    if ctx.job["target"] != "flow" {
        return Err(RuntimeError::new(3, "not a flow job"));
    }
    if ctx.job["status"] != "running"
        || (!ctx.job["pid"].is_null() && ctx.job["pid"] != process::id())
    {
        return Ok(0);
    }
    let ext = Path::new(text(&ctx.spec["flow_file"]))
        .extension()
        .and_then(|x| x.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "json" | "yaml" | "yml") {
        return match dynamic(&ctx, flow_id) {
            Ok(code) => Ok(code),
            Err(e) => finish(&ctx, (Some("launch_error"), e.to_string())),
        };
    }
    ctx.job = register_worker(&ctx)?;
    let mut workers = Vec::new();
    let outcome =
        run_staged(&mut ctx, &mut workers).unwrap_or_else(|e| (Some("target_error"), e.message));
    if !workers.is_empty() {
        let state = state::load_state(&ctx.dir).map_err(core)?;
        if !list(&state["jobs"])
            .iter()
            .any(|j| jobs::same_worker(j, &ctx.job))
        {
            return Ok(0);
        }
        let deadline = Instant::now() + Duration::from_millis(lifecycle::CANCEL_GRACE_MS);
        if outcome.0.is_some() && outcome.0 != Some("waiting_approval") {
            for worker in &workers {
                let _ = stop(worker);
            }
        }
        while !workers.is_empty() && Instant::now() < deadline {
            reap(&mut workers)?;
            if !workers.is_empty() {
                thread::sleep(Duration::from_millis(50));
            }
        }
        if !workers.is_empty() {
            return finish(
                &ctx,
                (
                    Some("incomplete_teardown"),
                    "Flow finished with incomplete descendant teardown.".into(),
                ),
            );
        }
    }
    finish(&ctx, outcome)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dynamic_flow_entrypoint_is_the_installed_js_cli_not_the_users_flow() {
        for exe in ["native/win32-x64/braid.exe", "rust/target/debug/braid"] {
            let path = Path::new("pkg").join(exe);
            assert_eq!(
                js_entrypoint(&path),
                Some(PathBuf::from("pkg/bin/braid.mjs"))
            );
        }
        assert_eq!(js_entrypoint(Path::new("repo/artifacts/bin/braid")), None);
    }

    #[test]
    fn approval_is_persisted_without_launching_a_target() {
        let source = "stages:\n  - key: plan\n    requiresApproval: true\n    tasks:\n      - key: review\n        target: codex\n        prompt: 'Review: {{prompt}}'";
        let def = definition(source, true).unwrap();
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let base = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp"));
        let dir = base.join(format!("braid-gate-{}-{nanos}", process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir(dir.join("jobs")).unwrap();
        let job = json!({"id":"flow-1","target":"flow","status":"running","pid":process::id()});
        fs::write(dir.join("state.json"), json!({"jobs":[job]}).to_string()).unwrap();
        let store = Store::new(&dir, "flow-1", &def).unwrap();
        let initial = store.init().unwrap();
        let tick = store.advance(&initial, &json!({})).unwrap();
        assert_eq!(tick["actions"], json!([]));
        assert_eq!(tick["phase"], "waiting_approval");
        let body = approval_text("flow-1", &store.view().unwrap()["evidence"]);
        assert!(body.contains("braid flow approve flow-1 plan"));
        assert!(dir.join("jobs/flow-1.trace.json").is_file());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn yaml_and_json_reach_the_same_staged_definition() {
        let yaml = "\
---
stages:
  - key: a
    tasks:
      - key: t
        target: codex # inline comment
        prompt: |-
          test
";
        let def = definition(yaml, true).unwrap();
        assert_eq!(def.value()["definitionHash"], "dbd1f222c6b243aa");
        assert_eq!(def.value()["stages"][0]["tasks"][0]["prompt"], "test");
        assert!(definition(yaml, false).is_err());
        assert!(definition("stages: *unknown", true).is_err());
        assert!(definition("stages: []\nstages: []", true).is_err());
    }
}
