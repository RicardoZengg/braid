//! Read-only flow queries. No workspace code, CLI, Git or checkpoint transactions.
mod catalog;
mod evidence;
mod render;

use super::{core_error, jobs::inspect, paths, text};
use braid_core::{
    ErrorCategory,
    flow::{staged::Definition, status, trace},
    reader::{
        state,
        workspace::{LocatedJob, Workspace, workspace_trajectory_dir},
    },
};
pub(super) use render::{duration, label, trace_markdown};
use serde_json::{Value, json};
use std::{fs, io::Read, path::Path};

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

pub(super) fn query(args: &Value, root: &Path) -> Result<Value, String> {
    let home = paths().home;
    let action = text(&args["action"]).trim();
    let id = text(&args["id"]).trim();
    match action {
        "list" | "validate" => return catalog::query(args, root, &home),
        "status" if id.is_empty() => return Err("braid_flow: `id` is required.".into()),
        "status" | "trace" => (),
        _ => return Err("braid_flow: invalid `action`.".into()),
    }
    let ws = Workspace::open(&home, root, None).map_err(core_error)?;
    let found = if id.is_empty() {
        let state = ws.load_state().map_err(core_error)?;
        let latest = list(&state["jobs"])
            .iter()
            .rev()
            .find(|j| j["target"] == "flow")
            .ok_or("no braid flows recorded in this repository")?;
        LocatedJob {
            job: latest.clone(),
            root: root.to_owned(),
        }
    } else {
        ws.lookup_job(Some(id)).map_err(|e| {
            if e.category != ErrorCategory::NotFound {
                core_error(e)
            } else if action == "trace" {
                format!("no flow \"{id}\" recorded in this repository")
            } else {
                format!("no flow \"{id}\" in this repository")
            }
        })?
    };
    let job = &found.job;
    let id = text(&job["id"]);
    if action == "status" && (job["target"] != "flow" || !job["workflow"].is_object()) {
        return Err(format!("job \"{id}\" is not a staged flow"));
    }
    if job["target"] != "flow" {
        return Err(format!(
            "job \"{id}\" is a \"{}\" job, not a flow (pass a flow-xxxx id)",
            text(&job["target"])
        ));
    }
    let trajectory = workspace_trajectory_dir(&home, &found.root).map_err(core_error)?;
    let files = trajectory.join("jobs");
    if id.contains(['/', '\\', ':', '\0'])
        || files.is_symlink()
        || trajectory.join("state.json").is_symlink()
    {
        return Err("corrupt_state".into());
    }
    let def = frozen(job, &files);
    if action == "trace" {
        read_trace(&ws, job, &files, def.as_ref())
    } else {
        snapshot(&ws, &inspect(job)?, &files, def.as_ref())
    }
}

fn frozen(job: &Value, files: &Path) -> Option<Definition> {
    let file = Path::new(job["spec_file"].as_str()?);
    if file.parent() != Some(files)
        || file != files.join(format!("{}.spec.json", text(&job["id"])))
        || files.is_symlink()
        || file.is_symlink()
        || !file.is_file()
    {
        return None;
    }
    // Pool and schema key order contributes to definition_hash. Slice the original
    // value rather than serializing a serde_json::Value with sorted object keys.
    let spec = fs::read_to_string(file).ok()?;
    serde_json::from_str::<serde::de::IgnoredAny>(&spec).ok()?;
    let (_, raw) = super::board::fragments(&spec).find(|(key, _)| key == "workflow_definition")?;
    let def = Definition::parse(raw).ok()?;
    let w = &job["workflow"];
    def.stages()
        .iter()
        .enumerate()
        .all(|(i, s)| s["key"] == w["stages"][i]["key"])
        .then_some(def)
}

// Only public display fields cross the wire, including for legacy checkpoints
// that predate the frozen definition (or have no matching definition any more).
fn stages(w: &Value, native: &Value) -> Vec<Value> {
    let mut rows = Vec::new();
    for (i, s) in list(&w["stages"]).iter().enumerate() {
        let key = text(&s["key"]);
        let deps = [&s["dependsOn"], &s["depends_on"]]
            .into_iter()
            .find(|v| v.is_array())
            .cloned()
            .unwrap_or_else(|| {
                if i == 0 {
                    json!([])
                } else {
                    json!([w["stages"][i - 1]["key"]])
                }
            });
        let mut row = json!({"key":key,"title":s["title"].as_str().filter(|v| !v.is_empty()).unwrap_or(key),
            "phase":s["phase"],"depends_on":deps,"requires_approval":s["requires_approval"].as_bool().unwrap_or(s["requiresApproval"] == true),
            "approved_at":s["approved_at"],"started_at":s["started_at"],"finished_at":s["finished_at"]});
        for field in [
            "error",
            "skipped_reason",
            "readonly",
            "worktrees",
            "max_retries",
        ] {
            let include = match field {
                "max_retries" => s[field].as_u64().is_some_and(|n| n > 1),
                "worktrees" => !list(&s[field]).is_empty(),
                "readonly" => s[field] == true,
                _ => !text(&s[field]).is_empty(),
            };
            if include {
                row[field] = s[field].clone();
            }
        }
        let source = &native["stages"][i];
        if source["tasks"].is_array() {
            row["tasks"] = source["tasks"].clone();
            if !source["rounds"].is_null() {
                row["rounds"] = source["rounds"].clone();
            }
        } else {
            let mut tasks = vec![];
            let mut rounds = 0;
            let prefix = format!("{key}/");
            for (slot, t) in w["tasks"].as_object().into_iter().flatten() {
                if let Some(name) = slot.strip_prefix(&prefix) {
                    let count = t["round"]
                        .as_u64()
                        .unwrap_or_default()
                        .max(list(&t["attempts"]).len() as u64);
                    rounds = rounds.max(count);
                    let mut task = json!({"key":name,"phase":t["phase"],"job_id":t["job_id"]});
                    if count > 1 {
                        task["rounds"] = count.into();
                    }
                    tasks.push(task);
                }
            }
            row["tasks"] = tasks.into();
            if rounds > 0 {
                row["rounds"] = rounds.into();
            }
        }
        rows.push(row);
    }
    rows
}

fn snapshot(
    ws: &Workspace,
    job: &Value,
    files: &Path,
    def: Option<&Definition>,
) -> Result<Value, String> {
    let w = &job["workflow"];
    let result = Path::new(text(&job["result_file"]));
    if !result.as_os_str().is_empty()
        && (result.parent() != Some(files)
            || result.is_symlink()
            || (result.exists() && !result.is_file()))
    {
        return Err("corrupt_state".into());
    }
    let native = def
        .and_then(|def| status::snapshot(def, &json!({"job":job})).ok())
        .unwrap_or_default();
    let summary = if matches!(
        text(&job["status"]),
        "done" | "canceled" | "error" | "attention" | "crashed"
    ) {
        let mut preview = text(&native["terminal_summary"]).to_owned();
        if native.is_null()
            && state::has_current_result(job).map_err(core_error)?
            && result.is_file()
        {
            let mut buf = Vec::new();
            if let Ok(f) = fs::File::open(result)
                && f.take(1600).read_to_end(&mut buf).is_ok()
            {
                preview = String::from_utf8_lossy(&buf).trim().to_owned();
            }
        }
        if preview.is_empty() {
            [&w["error"], &job["reason"], &w["phase"], &job["status"]]
                .into_iter()
                .find(|v| !text(v).is_empty())
                .cloned()
                .unwrap_or_default()
        } else {
            String::from_utf16_lossy(&preview.encode_utf16().take(1200).collect::<Vec<_>>()).into()
        }
    } else {
        Value::Null
    };
    let rows = stages(w, &native);
    let mut out = json!({"ok":true,"flow_id":job["id"],"status":job["status"],"phase":w["phase"],"workflow_phase":w["phase"],
        "execution_seq":w["execution_seq"],"waiting_stage":w["waiting_stage"],"waiting_stages":w["waiting_stages"],
        "stages":rows,"terminal_summary":summary});
    if !list(&w["waiting_stages"]).is_empty() {
        let children = if w["tasks"]
            .as_object()
            .is_some_and(|tasks| tasks.values().any(|t| t["job_id"].is_string()))
        {
            children(ws, text(&job["id"]))?
        } else {
            vec![]
        };
        let evidence = evidence::read(job, files, def, &rows, &children);
        if !evidence.is_null() {
            out["workflow_approval_evidence"] = evidence;
        }
    }
    Ok(out)
}

/// The board supplies only children visible to its session and trajectory.
pub(super) fn approval_evidence(job: &Value, files: &Path, jobs: &[Value]) -> Value {
    if files.is_symlink() || list(&job["workflow"]["waiting_stages"]).is_empty() {
        return Value::Null;
    }
    let rows = stages(&job["workflow"], &Value::Null);
    let children: Vec<_> = jobs
        .iter()
        .filter(|j| j["flow_id"] == job["id"] && j["id"] != job["id"])
        .cloned()
        .map(|j| scoped_child(j, files))
        .collect();
    evidence::read(job, files, frozen(job, files).as_ref(), &rows, &children)
}

fn scoped_child(mut job: Value, files: &Path) -> Value {
    if Path::new(text(&job["result_file"])).parent() != Some(files) {
        job["result_file"] = Value::Null;
    }
    job
}

fn children(ws: &Workspace, id: &str) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    let home = paths().home;
    for dir in ws.resolve_family_trajectories().map_err(core_error)? {
        if dir.trajectory_dir.join("state.json").is_symlink()
            || dir.trajectory_dir.join("jobs").is_symlink()
        {
            return Err("corrupt_state".into());
        }
        let state = Workspace::open(&home, &dir.workspace_root, None)
            .and_then(|ws| ws.load_state())
            .map_err(core_error)?;
        for job in list(&state["jobs"]) {
            if job["flow_id"] == id && job["id"] != id {
                out.push(scoped_child(
                    inspect(job)?,
                    &dir.trajectory_dir.join("jobs"),
                ));
            }
        }
    }
    Ok(out)
}

fn read_trace(
    ws: &Workspace,
    job: &Value,
    files: &Path,
    def: Option<&Definition>,
) -> Result<Value, String> {
    let w = &job["workflow"];
    let id = text(&job["id"]);
    let path = files.join(format!("{id}.trace.json"));
    let mut data = if path.is_symlink() {
        return Err("invalid_trace".into());
    } else if path.is_file() {
        let mut saved: Value =
            serde_json::from_slice(&fs::read(&path).map_err(|_| "invalid_trace")?)
                .map_err(|_| "invalid_trace")?;
        if !saved.is_object() || (!saved["flowId"].is_null() && saved["flowId"] != id) {
            return Err("invalid_trace".into());
        }
        if !saved["steps"].is_array() {
            saved["steps"] = json!([]);
        }
        let spawned: Vec<_> = children(ws, id)?
            .into_iter()
            .filter(|j| {
                !j["parent_job_id"].is_null()
                    && j["parent_job_id"] != id
                    && !list(&saved["steps"]).iter().any(|s| s["jobId"] == j["id"])
            })
            .collect();
        if !spawned.is_empty() {
            trace::merge_spawned(&mut saved, &spawned)?;
        }
        saved
    } else if w.is_object() || inspect(job)?["status"] == "running" {
        json!({"version":1,"flowId":id,"flowName":job["model"].as_str().unwrap_or("flow"),"startedAt":job["started_at"],"finishedAt":job["finished_at"],"steps":[]})
    } else {
        return Err(format!(
            "trace file not found for flow \"{id}\" ({})",
            path.display()
        ));
    };
    if !list(&w["stages"]).is_empty() {
        data["graph"] = if let Some(def) = def {
            trace::graph(def, w)
        } else {
            let rows: Vec<_> = stages(w, &Value::Null).iter().map(|s| json!({"key":s["key"],"phase":s["phase"],"title":s["title"],"dependsOn":s["depends_on"],"requiresApproval":s["requires_approval"]})).collect();
            json!({"stages":rows,"recoveredViaFallback":list(&w["recovered_via_fallback"])})
        };
        data["graph"]["waitingStages"] = w["waiting_stages"].clone();
    }
    data["summary"] = render::summary(&data);
    Ok(data)
}
