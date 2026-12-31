//! Read-only flow discovery, static validation, checkpoint inspection and trace export.
use super::lifecycle::inspect;
use crate::{Args, CliResult, config, js_fallback, paths, root, trajectory};
use braid_core::{
    ErrorCategory,
    flow::{
        checkpoint::Store,
        loader::{self, Loader},
        staged::Definition,
        status, trace,
    },
    reader::{
        policy, state,
        workspace::{LocatedJob, Workspace},
    },
};
use braid_runtime::targets::resolve_target_binary;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

use crate::order;
mod render;
mod yaml;
pub(crate) use render::{duration, label, trace_markdown};

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}
fn join(v: &Value, separator: &str) -> String {
    list(v).iter().map(text).collect::<Vec<_>>().join(separator)
}

pub fn run(a: &Args) -> CliResult {
    let workspace = root()?;
    let loader = Loader {
        workspace: &workspace,
        home: &paths(a).home,
    };
    match a.pos.first().map(String::as_str) {
        Some("init") => init(a, &loader),
        Some("list") => {
            let flows = discover(&loader);
            if a.flag("json") {
                println!("{:#}", json!({"workspace":workspace,"flows":flows}));
            } else if flows.is_empty() {
                println!(
                    "No flows found in {} or ~/.braid/flows.",
                    workspace.join(".braid").join("flows").display()
                );
            } else {
                for f in flows {
                    let note = if f["shadowed"] == true {
                        " (shadowed by workspace)"
                    } else {
                        ""
                    };
                    println!(
                        "{} [{}] -> {}{note}",
                        text(&f["name"]),
                        text(&f["scope"]),
                        text(&f["path"])
                    );
                }
            }
            Ok(0)
        }
        Some("validate") => validate(a, &loader),
        Some("status") => show_status(a, &loader),
        Some("trace") => show_trace(a, &loader),
        _ => Err("unknown flow inspection command".into()),
    }
}

fn init(a: &Args, loader: &Loader<'_>) -> CliResult {
    let templates = [
        (
            "pr-review",
            "functional",
            "Parallel read-only cross-model review with ranked, cited findings.",
            "const PR_REVIEW_SOURCE = `",
        ),
        (
            "bugfix-tdd",
            "staged",
            "Diagnosis, approved fix with npm test, and read-only cross-model review.",
            "const BUGFIX_TDD_SOURCE = `",
        ),
    ];
    let Some(id) = a.pos.get(1).filter(|s| !s.is_empty()) else {
        if a.flag("json") {
            println!("{:#}", Value::Array(templates.iter().map(|(id,kind,description,_)| json!({"id":id,"kind":kind,"description":description})).collect()));
        } else {
            for (id, kind, description, _) in templates {
                println!("{id} ({kind}): {description}");
            }
        }
        return Ok(0);
    };
    let (_, _, _, prefix) = templates.into_iter().find(|t| t.0 == id).ok_or_else(|| {
        format!("Unknown flow template \"{id}\". Available: pr-review, bugfix-tdd.")
    })?;
    // Embed the package's literal templates rather than maintaining a second set of prompts.
    let source = include_str!("../../../../../src/flow/templates.mjs")
        .split_once(prefix)
        .and_then(|(_, s)| s.split_once("`;"))
        .ok_or("invalid packaged flow template")?
        .0
        .replace("\r\n", "\n");
    let name = a.pos.get(2).unwrap_or(id);
    if name.is_empty()
        || name.len() > 48
        || !name.as_bytes()[0].is_ascii_alphanumeric()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    {
        return Err(
            "Invalid flow name: use 1-48 letters, digits, _ or -, starting with a letter/digit."
                .into(),
        );
    }
    let result = loader
        .init(id, name, a.flag("global"), a.flag("force"), &source)
        .map_err(|e| {
            if e == "flow_exists" {
                let path = if a.flag("global") {
                    loader.home.join("flows")
                } else {
                    loader.workspace.join(".braid").join("flows")
                }
                .join(name)
                .join("flow.mjs");
                format!(
                    "Flow already exists: {}. Use --force to overwrite.",
                    path.display()
                )
            } else {
                e.to_owned()
            }
        })?;
    if a.flag("json") {
        println!("{result}");
    } else {
        println!(
            "Created {}\nRun: braid flow {name} --wait --prompt \"...\"",
            text(&result["filePath"])
        );
    }
    Ok(0)
}

const FORMATS: [&str; 4] = ["mjs", "json", "yaml", "yml"];

fn scopes(loader: &Loader<'_>) -> [(&'static str, PathBuf); 2] {
    [
        ("workspace", loader.workspace.join(".braid").join("flows")),
        ("global", loader.home.join("flows")),
    ]
}

fn discover(loader: &Loader<'_>) -> Vec<Value> {
    let mut flows = vec![];
    let mut seen = std::collections::HashSet::new();
    for (scope, dir) in scopes(loader) {
        let mut entries = BTreeMap::new();
        for item in fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = item.path();
            let Some(name) = path.file_stem().and_then(|v| v.to_str()) else {
                continue;
            };
            if path.is_dir() {
                if let Some(file) = entry(&path)
                    && let Some(id) = path.file_name().and_then(|v| v.to_str())
                {
                    entries.insert(id.to_owned(), (0, file));
                }
            } else if path.is_file()
                && let Some(rank) = FORMATS
                    .iter()
                    .position(|ext| path.extension().is_some_and(|e| e == *ext))
                && entries.get(name).is_none_or(|(prev, _)| *prev > rank + 1)
            {
                entries.insert(name.to_owned(), (rank + 1, path));
            }
        }
        for (name, (_, path)) in entries {
            flows.push(json!({"name":name,"scope":scope,"path":path,"shadowed":!seen.insert(name.clone())}));
        }
    }
    flows.sort_by_key(|f| (f["scope"] == "global", text(&f["name"]).to_lowercase()));
    flows
}

fn entry(dir: &Path) -> Option<PathBuf> {
    FORMATS
        .iter()
        .map(|ext| dir.join(format!("flow.{ext}")))
        .find(|p| p.is_file())
}

fn resolve_in(loader: &Loader<'_>, raw: &str) -> Result<Value, String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("Flow name or `.mjs` file/directory path is required.".into());
    }
    if raw.starts_with('.')
        || raw.contains(['/', '\\'])
        || Path::new(raw)
            .extension()
            .is_some_and(|e| FORMATS.iter().any(|ext| e.eq_ignore_ascii_case(ext)))
    {
        let joined = loader.workspace.join(raw);
        let path = std::path::absolute(&joined).unwrap_or(joined);
        let file = if path.is_dir() {
            entry(&path).ok_or_else(|| {
                format!("Flow directory \"{}\" is missing flow.mjs.", path.display())
            })?
        } else if path.is_file() {
            path
        } else {
            return Err(format!("Flow script not found: {}", path.display()));
        };
        let name = if file.file_stem().is_some_and(|s| s == "flow") {
            file.parent().and_then(Path::file_name)
        } else {
            file.file_stem()
        };
        return Ok(
            json!({"name":name.and_then(|n|n.to_str()).unwrap_or("flow"),"filePath":file,"scope":"explicit"}),
        );
    }
    let mut checked = format!("Flow \"{raw}\" not found. Checked:");
    for (scope, dir) in scopes(loader) {
        let packaged = dir.join(raw);
        let flat = |ext: &str| dir.join(format!("{raw}.{ext}"));
        if let Some(file) =
            entry(&packaged).or_else(|| FORMATS.into_iter().map(flat).find(|path| path.is_file()))
        {
            return Ok(json!({"name":raw,"filePath":file,"scope":scope}));
        }
        checked += &format!(
            "\n  - {}\n  - {}",
            packaged.join("flow.mjs").display(),
            flat("mjs").display()
        );
    }
    Err(checked)
}

pub fn resolve(a: &Args, specifier: &str) -> CliResult<Value> {
    Ok(resolve_in(
        &Loader {
            workspace: &root()?,
            home: &paths(a).home,
        },
        specifier,
    )?)
}

fn source(file: &Path) -> CliResult<String> {
    let raw = fs::read_to_string(file)?;
    let raw = raw.trim_start_matches('\u{feff}');
    if file
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("json"))
        || raw.trim_start().starts_with('{')
    {
        return Ok(raw.to_owned());
    }
    Ok(yaml::to_json(raw)?)
}

fn validate(a: &Args, loader: &Loader<'_>) -> CliResult {
    let specifier = a
        .pos
        .get(1)
        .filter(|s| !s.is_empty())
        .ok_or("`flow validate` requires `<flow-name-or-path.mjs>`")?;
    let resolved = match resolve_in(loader, specifier) {
        Ok(v) => v,
        Err(e) => {
            return report(
                a,
                specifier,
                json!({"ok":false,"specifier":specifier,"errors":[{"code":"flow_not_found","message":e}],"warnings":[]}),
            );
        }
    };
    let file = Path::new(text(&resolved["filePath"]));
    if file
        .extension()
        .is_some_and(|e| e.eq_ignore_ascii_case("mjs"))
    {
        return report(a, specifier, js_fallback::validate_flow(a)?);
    }
    let mut result = match source(file) {
        Err(e) => {
            json!({"ok":false,"errors":[{"code":"flow_load_error","message":e.message}],"warnings":[]})
        }
        Ok(raw) => match Definition::parse(&raw) {
            Err(code) => {
                let mut error = json!({"code":code,"message":code,"expected":null,"next_steps":[]});
                if code == "invalid_stage:shape" {
                    error = json!({"code":code,"message":"Staged workflow requires a non-empty `stages` array.","expected":"at least one stage","next_steps":["add a stage to the workflow"]});
                }
                json!({"ok":false,"kind":"staged","errors":[error],"warnings":[]})
            }
            Ok(def) => {
                let cfg = config(a, loader.workspace);
                let mut facts = json!({});
                for task in def.stages().iter().flat_map(|s| list(&s["tasks"])) {
                    for id in [&task["target"], &task["retry"]["handoffTo"]]
                        .into_iter()
                        .filter_map(Value::as_str)
                    {
                        if facts[id].is_null() {
                            let enabled = cfg
                                .as_ref()
                                .ok()
                                .is_none_or(|c| policy::is_agent_enabled(&c.config, id));
                            facts[id] = json!({"enabled":enabled,"binary_found":resolve_target_binary(id).is_some()});
                        }
                    }
                }
                let mut v = loader::validate("staged", &raw, &facts)?;
                for k in ["errors", "warnings"] {
                    for issue in v[k].as_array_mut().unwrap() {
                        let id = text(&issue["target"]);
                        issue["message"] = if k == "errors" {
                            format!("Target \"{id}\" is disabled in Braid config.")
                        } else {
                            format!("Target CLI \"{id}\" not found on PATH.")
                        }
                        .into();
                    }
                }
                if let Err(e) = cfg {
                    v["errors"].as_array_mut().unwrap().insert(0,json!({"code":"config_load_error","message":e.message,"expected":null,"next_steps":[]}));
                    v["ok"] = false.into();
                }
                v["mermaid"] = render::dag(&trace::graph(&def, &Value::Null), &[], true).into();
                v
            }
        },
    };
    for key in ["name", "scope"] {
        result[key] = resolved[key].clone();
    }
    result["path"] = resolved["filePath"].clone();
    report(a, specifier, result)
}

fn report(a: &Args, specifier: &str, r: Value) -> CliResult {
    let ok = r["ok"] == true;
    if a.flag("json") {
        println!("{r:#}");
    } else {
        println!(
            "Flow {} ({}): {}",
            r["name"].as_str().unwrap_or(specifier),
            r["kind"].as_str().unwrap_or("unknown"),
            if ok { "VALID" } else { "INVALID" }
        );
        if let Some(n) = r["stage_count"].as_u64() {
            println!(
                "Stages: {n} · Tasks: {}\nDefinition hash: {}",
                r["task_count"],
                text(&r["definition_hash"])
            );
            if !list(&r["targets"]).is_empty() {
                println!("Targets:");
            }
            for t in list(&r["targets"]) {
                let mut notes = vec![];
                if t["enabled"] == false {
                    notes.push("disabled");
                }
                if t["binary_found"] == false {
                    notes.push("binary missing");
                }
                let suffix = if notes.is_empty() {
                    String::new()
                } else {
                    format!(" ({})", notes.join(", "))
                };
                println!("  - {}{suffix}", text(&t["id"]));
            }
            println!("\n{}", render::dag(&r, &[], false));
        }
        if let Some(note) = r["note"].as_str() {
            println!("Note: {note}");
        }
        for k in ["warning", "error"] {
            for issue in list(&r[format!("{k}s")]) {
                let target = issue["target"]
                    .as_str()
                    .map(|s| format!(" {s}"))
                    .unwrap_or_default();
                println!(
                    "{k} [{}]{target}: {}",
                    text(&issue["code"]),
                    text(&issue["message"])
                );
            }
        }
    }
    Ok(i32::from(!ok))
}

pub fn unknown_flow(a: &Args, id: &str) -> CliResult {
    let why = format!("Flow job \"{id}\" not found.");
    if a.flag("json") {
        println!(
            "{:#}",
            json!({"ok":false,"error":{"code":"unknown_flow","why":why,"expected":"an existing flow id","nextSteps":["braid flow list"]}})
        );
    } else {
        eprintln!("braid error: {why} [unknown_flow]");
    }
    Ok(3)
}

fn frozen(job: &Value) -> Option<Definition> {
    let spec = Path::new(job["spec_file"].as_str()?);
    if spec.is_symlink() || !spec.is_file() {
        return None;
    }
    let (value, keys) = order::Order::parse(&fs::read(spec).ok()?).ok()?;
    let source = serde_json::to_string(&order::Wire(
        &value["workflow_definition"],
        &keys,
        "workflow_definition",
    ))
    .ok()?;
    Definition::parse(&source).ok()
}

fn waiting(w: &Value) -> Vec<&str> {
    if matches!(text(&w["phase"]), "done" | "failed" | "canceled") {
        return vec![];
    }
    let mut pending: Vec<_> = list(&w["stages"])
        .iter()
        .filter(|s| s["phase"] == "waiting_approval" && s["approved_at"].is_null())
        .map(|s| text(&s["key"]))
        .collect();
    if pending.is_empty() {
        for key in list(&w["waiting_stages"]).iter().filter_map(Value::as_str) {
            if !key.is_empty() && !pending.contains(&key) {
                pending.push(key);
            }
        }
        if pending.is_empty()
            && let Some(key) = w["waiting_stage"].as_str()
        {
            pending.push(key);
        }
    }
    pending
}

// Older JS checkpoints may have no frozen definition. Only expose public display fields.
fn legacy_stages(w: &Value) -> Vec<Value> {
    let mut stages = vec![];
    for (i, s) in list(&w["stages"]).iter().enumerate() {
        let key = text(&s["key"]);
        let mut tasks = vec![];
        let mut rounds = 0;
        for (slot, t) in w["tasks"].as_object().into_iter().flatten() {
            if let Some(task) = slot.strip_prefix(&format!("{key}/")) {
                let n = t["round"]
                    .as_u64()
                    .unwrap_or(0)
                    .max(list(&t["attempts"]).len() as u64);
                rounds = rounds.max(n);
                let mut task = json!({"key":task,"phase":t["phase"].as_str().unwrap_or("pending"),"job_id":t["job_id"]});
                if n > 1 {
                    task["rounds"] = n.into();
                }
                tasks.push(task);
            }
        }
        let deps = s
            .get("dependsOn")
            .or_else(|| s.get("depends_on"))
            .cloned()
            .unwrap_or_else(|| {
                if i == 0 {
                    json!([])
                } else {
                    json!([w["stages"][i - 1]["key"]])
                }
            });
        let mut row = json!({"key":key,"title":s["title"].as_str().unwrap_or(key),"phase":s["phase"].as_str().unwrap_or("pending"),"requires_approval":s["requires_approval"]==true || s["requiresApproval"]==true,"depends_on":deps,"approved_at":s["approved_at"],"started_at":s["started_at"],"finished_at":s["finished_at"],"tasks":tasks});
        for k in [
            "error",
            "readonly",
            "worktrees",
            "skipped_reason",
            "max_retries",
        ] {
            if !s[k].is_null() && s[k] != false && s[k] != json!([]) {
                row[k] = s[k].clone();
            }
        }
        if rounds > 0 {
            row["rounds"] = rounds.into();
        }
        stages.push(row);
    }
    stages
}

fn show_status(a: &Args, loader: &Loader<'_>) -> CliResult {
    let id = a
        .pos
        .get(1)
        .map(String::as_str)
        .or_else(|| a.get("id"))
        .filter(|s| !s.is_empty())
        .ok_or("`flow status` requires `<flow-id>`")?;
    let ws = Workspace::open(loader.home, loader.workspace, None)?;
    let found = match ws.lookup_job(Some(id)) {
        Ok(j) => j,
        Err(e) if e.category == ErrorCategory::NotFound => return unknown_flow(a, id),
        Err(e) => return Err(e.into()),
    };
    let job = inspect(&found.job)?;
    let w = &job["workflow"];
    if job["target"] != "flow" || !w.is_object() {
        return Err(format!("job \"{id}\" is not a staged checkpointed workflow").into());
    }
    let pending = waiting(w);
    let snapshot = frozen(&job).and_then(|def| {
        let mut evidence = Value::Null;
        if !pending.is_empty() {
            let dir = trajectory(&found.root).ok()?;
            let mut store = Store::new(&dir, id, &def).ok()?;
            let mut jobs = vec![];
            for entry in ws.resolve_family_trajectories().ok()? {
                let state = Workspace::open(loader.home, &entry.workspace_root, None)
                    .ok()?
                    .load_state()
                    .ok()?;
                jobs.extend_from_slice(list(&state["jobs"]));
                store.add_worktree(entry.trajectory_dir).ok()?;
            }
            store.live = super::flow::verification::live(&jobs, id);
            evidence = store.view().ok()?["evidence"].take();
        }
        status::snapshot(&def, &json!({"job":job,"evidence":evidence})).ok()
    });
    let mut snapshot = snapshot.unwrap_or_else(|| {
        let summary = if job["status"] == "running" {None} else {[&w["error"],&job["reason"],&w["phase"],&job["status"]].into_iter().find_map(Value::as_str)};
        json!({"ok":true,"flow_id":id,"status":job["status"],"phase":w["phase"],"workflow_phase":w["phase"],"execution_seq":w["execution_seq"],"waiting_stage":pending.first(),"waiting_stages":pending,"stages":legacy_stages(w),"terminal_summary":summary})
    });
    for s in snapshot["stages"].as_array_mut().unwrap() {
        if let Some(fields) = s.as_object_mut() {
            fields.retain(|k, _| {
                matches!(
                    k.as_str(),
                    "key"
                        | "title"
                        | "phase"
                        | "requires_approval"
                        | "depends_on"
                        | "readonly"
                        | "worktrees"
                        | "approved_at"
                        | "started_at"
                        | "finished_at"
                        | "error"
                        | "skipped_reason"
                        | "max_retries"
                        | "rounds"
                        | "tasks"
                )
            });
        }
    }
    if a.flag("json") {
        println!("{snapshot:#}");
        return Ok(0);
    }
    println!(
        "Flow {id}: {} (phase={})",
        text(&snapshot["status"]),
        snapshot["phase"].as_str().unwrap_or("unknown")
    );
    for s in list(&snapshot["stages"]) {
        print!("  - {}: {}", text(&s["key"]), text(&s["phase"]));
        if !list(&s["depends_on"]).is_empty() {
            print!(" after [{}]", join(&s["depends_on"], ", "));
        }
        if s["readonly"] == true {
            print!(" readonly");
        }
        if !list(&s["worktrees"]).is_empty() {
            print!(" worktree:{}", join(&s["worktrees"], ","));
        }
        println!();
    }
    if !pending.is_empty() {
        println!("Waiting approval: {}", pending.join(", "));
    }
    if let Some(summary) = snapshot["terminal_summary"].as_str() {
        println!("\n{summary}");
    }
    Ok(0)
}

fn show_trace(a: &Args, loader: &Loader<'_>) -> CliResult {
    let ws = Workspace::open(loader.home, loader.workspace, None)?;
    let found = if let Some(id) = a.pos.get(1).filter(|s| !s.is_empty()) {
        ws.lookup_job(Some(id))
            .map_err(|_| format!("no flow \"{id}\" recorded in this repository"))?
    } else {
        let local = ws.load_state()?;
        let job = list(&local["jobs"])
            .iter()
            .rev()
            .find(|j| j["target"] == "flow")
            .ok_or("no braid flows recorded in this repository")?;
        LocatedJob {
            root: loader.workspace.to_owned(),
            job: job.clone(),
        }
    };
    let job = &found.job;
    let id = text(&job["id"]);
    if job["target"] != "flow" {
        return Err(format!(
            "job \"{id}\" is a \"{}\" job, not a flow (pass a flow-xxxx id)",
            text(&job["target"])
        )
        .into());
    }
    if id.is_empty() || id.contains(['/', '\\', ':']) {
        return Err("invalid flow id".into());
    }
    let w = &job["workflow"];
    let graph = if w.is_object() {
        let mut graph = if let Some(def) = frozen(job) {
            trace::graph(&def, w)
        } else {
            let stages:Vec<_> = legacy_stages(w).iter().map(|s|json!({"key":s["key"],"phase":s["phase"],"title":s["title"],"dependsOn":s["depends_on"],"requiresApproval":s["requires_approval"]})).collect();
            json!({"stages":stages,"recoveredViaFallback":list(&w["recovered_via_fallback"])})
        };
        graph["waitingStages"] = json!(waiting(w));
        Some(graph)
    } else {
        None
    };
    let saved = trajectory(&found.root)?
        .join("jobs")
        .join(format!("{id}.trace.json"));
    let mut data = if saved.is_file() && !saved.is_symlink() {
        let mut data: Value = serde_json::from_slice(&fs::read(&saved)?)?;
        if !data.is_object() {
            return Err("invalid_trace".into());
        }
        if !data["steps"].is_array() {
            data["steps"] = json!([]);
        }
        let mut children = vec![];
        for dir in ws.resolve_family_trajectories()? {
            let family = state::load_state(&dir.trajectory_dir)?;
            for child in list(&family["jobs"]) {
                if child["flow_id"] == id
                    && !child["parent_job_id"].is_null()
                    && child["parent_job_id"] != id
                    && !list(&data["steps"])
                        .iter()
                        .any(|s| s["jobId"] == child["id"])
                {
                    children.push(inspect(child)?);
                }
            }
        }
        if !children.is_empty() {
            trace::merge_spawned(&mut data, &children)?;
        }
        data
    } else if graph.is_some() || inspect(job)?["status"] == "running" {
        json!({"version":1,"flowId":id,"flowName":job["model"].as_str().unwrap_or("flow"),"startedAt":job["started_at"],"finishedAt":job["finished_at"],"steps":[]})
    } else {
        return Err(format!(
            "trace file not found for flow \"{id}\" ({})",
            saved.display()
        )
        .into());
    };
    if let Some(graph) = graph {
        data["graph"] = graph;
    }
    if a.flag("json") {
        data["summary"] = render::summarize(&data);
        println!("{data:#}");
    } else if a.flag("markdown") {
        println!("{}", trace_markdown(&data));
    } else {
        println!("{}", render::footer(&data));
    }
    Ok(0)
}
