//! Read-only delivery actions. Resolve the job before opening any of its artifacts.
mod diff;
mod markdown;
mod trace;

use super::{Control, Reply, board::read_row, fail, family, now_ms, redaction, text, time::epoch};
use braid_core::{board::delivery, dispatch::execution_id, reader::state};
use serde_json::{Value, json};
use std::{collections::HashSet, fs, path::Path};

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn artifact(dir: &Path, file: &Path) -> Option<Value> {
    if !file.is_absolute() || file.is_symlink() || !file.is_file() {
        return None;
    }
    let canonical = file.canonicalize().ok()?;
    if !canonical.starts_with(dir.canonicalize().ok()?) {
        return None;
    }
    serde_json::from_slice(&fs::read(canonical).ok()?).ok()
}

fn export(ctx: &Control, mut rows: Vec<Value>, dirs: &[&Path]) -> Reply {
    let id = ctx.id();
    let thread = ctx.payload["includeThread"] != false;
    // Core selects linked turns across worktrees. A flow's children contribute only
    // checks and changed files, never the contents of their prompts or results.
    let selection = delivery::export_evidence(&rows, id, thread);
    if selection["ok"] != true {
        return Err((404, selection));
    }
    let ids = |items: &[Value]| {
        items
            .iter()
            .map(|t| text(&t["id"]).to_owned())
            .collect::<HashSet<_>>()
    };
    let turns = ids(list(&selection["turns"]));
    let children = ids(list(&selection["flow"]["checks"]));
    let mut staged = false;
    for (row, dir) in rows.iter_mut().zip(dirs) {
        let job = &row["job"];
        let key = text(&job["id"]);
        if turns.contains(key) {
            let mut full = read_row(dir, job, u64::MAX);
            if job["target"] == "flow" && key == id {
                staged = job["workflow"].is_object();
                if !id.contains(['/', '\\', ':'])
                    && let Some(data) =
                        artifact(dir, &dir.join("jobs").join(format!("{id}.trace.json")))
                {
                    full["trace"] = data;
                }
            }
            *row = full;
        } else if children.contains(key)
            && let Some(file) = job["result_file"].as_str().filter(|s| !s.is_empty())
            && let Some(meta) = artifact(dir, &Path::new(file).with_added_extension("status.json"))
        {
            row["final"] = meta;
        }
    }
    let mut evidence = delivery::export_evidence(&rows, id, thread);
    let report = markdown::render(&evidence, staged);
    if let Some(fields) = evidence.as_object_mut() {
        fields.remove("turns");
        fields.remove("flow");
    }
    // Also scrub the assembled text, e.g. a sensitive field spanning a line break.
    let count = evidence["redacted_matches"].as_u64().unwrap_or_default()
        + redaction::detection(&report)["detected_count"]
            .as_u64()
            .unwrap_or_default();
    evidence["redacted_matches"] = count.into();
    evidence["redacted_count"] = count.into();
    evidence["markdown"] = format!("{}\n", redaction::redact(&report, false).trim_end()).into();
    Ok(evidence)
}

pub(super) fn execute(ctx: &Control) -> Reply {
    let id = ctx.id();
    if id.is_empty() {
        return Err(fail(400, "Missing job id"));
    }
    let dirs = ctx
        .pinned
        .as_ref()
        .map_or_else(|| family(&ctx.workspace), |dir| vec![dir.clone()]);
    let mut rows = Vec::new();
    let mut sources = Vec::new();
    let mut seen = HashSet::new();
    let trajectory_id = text(&ctx.payload["trajectoryId"]).trim();
    let execution = &ctx.payload["executionId"];
    for dir in &dirs {
        if ctx.action == "diff"
            && !trajectory_id.is_empty()
            && dir.file_name().and_then(|s| s.to_str()) != Some(trajectory_id)
        {
            continue;
        }
        let state =
            state::load_state(dir).map_err(|_| fail(500, "Could not read trajectory state."))?;
        for job in list(&state["jobs"]) {
            if !ctx.accessible(job) || !seen.insert(text(&job["id"]).to_owned()) {
                continue;
            }
            if ctx.action == "export-markdown" {
                rows.push(json!({"job":job}));
                sources.push(dir.as_path());
            } else if job["id"] == id {
                if ctx.action == "diff" {
                    if !execution.is_null() && execution != "" && execution != &execution_id(job) {
                        continue;
                    }
                    return Ok(diff::project(ctx, read_row(dir, job, 0)));
                }
                let mut summary = delivery::handoff(&read_row(dir, job, u64::MAX), 2048);
                summary["job_id"] = job["id"].clone();
                return Ok(summary);
            }
        }
    }
    match ctx.action.as_str() {
        "export-markdown" => export(ctx, rows, &sources),
        "diff" => Err((
            404,
            json!({"ok":false, "workspace":ctx.workspace, "job_id":id,
            "error":format!("No job \"{id}\" recorded in this workspace.")}),
        )),
        _ => Err(fail(404, format!("Job \"{id}\" not found."))),
    }
}
