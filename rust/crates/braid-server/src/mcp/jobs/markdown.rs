//! Render the core's scrubbed thread or flow evidence without invoking the CLI.
use super::super::{epoch, flow, now_ms};
use super::{
    Workspace, core_error, final_meta, inspect, paths, read_json, redact, result_available, text,
};
use braid_core::{board::delivery::export_evidence, reader::state};
use serde_json::{Value, json};
use std::{collections::HashSet, fs, path::Path};

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

pub(super) fn family_export(root: &Path, id: &str) -> Result<String, String> {
    let family = Workspace::open(&paths().home, root, None)
        .and_then(|ws| ws.resolve_family_trajectories())
        .map_err(core_error)?;
    let mut jobs = vec![];
    for member in family {
        let dir = member.trajectory_dir;
        if dir.is_symlink() || dir.join("state.json").is_symlink() || dir.join("jobs").is_symlink()
        {
            return Err("Invalid trajectory path".into());
        }
        let mut state = state::load_state(&dir).map_err(core_error)?;
        if let Some(rows) = state["jobs"].as_array_mut() {
            jobs.append(rows);
        }
    }
    let data = export_markdown(&jobs, id)?;
    Ok(text(&data["markdown"]).to_owned())
}

// The board passes its already-authorized rows, never the entire repository family.
pub(in crate::mcp) fn export_markdown(jobs: &[Value], id: &str) -> Result<Value, String> {
    let mut seen = HashSet::new();
    let mut rows: Vec<_> = jobs
        .iter()
        .filter(|j| seen.insert(text(&j["id"])))
        .map(|j| json!({"job": j}))
        .collect();
    let selected = export_evidence(&rows, id, true);
    if selected["ok"] != true {
        return Err(text(&selected["error"]).into());
    }
    // Select before opening any artifacts. Flow children contribute checks/files only.
    let turns = list(&selected["turns"]);
    let checks = list(&selected["flow"]["checks"]);
    let mut staged = false;
    for row in &mut rows {
        let turn = turns.iter().any(|t| t["id"] == row["job"]["id"]);
        if !turn && !checks.iter().any(|c| c["id"] == row["job"]["id"]) {
            continue;
        }
        if let Some(meta) = final_meta(&row["job"]) {
            row["final"] = meta;
        }
        if !turn {
            continue;
        }
        let job = inspect(&row["job"])?;
        row["inspection"] = json!({"status": job["status"]});
        if let Some(spec) = read_json(text(&job["spec_file"])) {
            row["spec"] = json!({"prompt": spec["prompt"]});
        }
        if result_available(&job)?
            && let Ok(bytes) = fs::read(text(&job["result_file"]))
        {
            row["result"] = String::from_utf8_lossy(&bytes).into_owned().into();
        }
        if job["target"] == "flow" {
            staged = job["workflow"].is_object();
            let base = ["result_file", "spec_file", "log_file"]
                .into_iter()
                .find_map(|key| job[key].as_str().and_then(|s| Path::new(s).parent()));
            if !id.contains(['/', '\\', ':'])
                && let Some(base) = base
                && let Some(trace) = read_json(base.join(format!("{id}.trace.json")))
            {
                row["trace"] = trace;
            }
        }
    }
    let mut evidence = export_evidence(&rows, id, true);
    let report = if evidence["kind"] == "flow" {
        render_flow(&evidence, staged)
    } else {
        render_thread(&evidence)
    };
    if let Some(fields) = evidence.as_object_mut() {
        fields.remove("turns");
        fields.remove("flow");
    }
    evidence["markdown"] = format!("{}\n", redact(&report).trim_end()).into();
    Ok(evidence)
}

fn metadata(job: &Value) -> String {
    let end = if job["finished_at"].is_null() {
        Some(now_ms() as i64)
    } else {
        epoch(&job["finished_at"])
    };
    let duration = epoch(&job["started_at"])
        .zip(end)
        .map(|(start, end)| flow::duration((end - start).max(0) as u64))
        .unwrap_or_else(|| "unknown".into());
    let mut lines = format!(
        "- Job: {}\n- Status: {}\n- Target/model: {}/{}\n- Duration: {duration}",
        text(&job["id"]),
        text(&job["status"]),
        text(&job["target"]),
        flow::label(job)
    );
    if let Some(branch) = ["branch", "worktree_branch"]
        .into_iter()
        .map(|k| text(&job[k]))
        .find(|s| !s.is_empty())
    {
        lines += &format!("\n- Branch: {branch}");
    }
    if let Some(name) = job["worktree_name"].as_str().filter(|s| !s.is_empty()) {
        lines += &format!("\n- Worktree: {name}");
    }
    lines
}

fn verification(job: &Value) -> String {
    let id = text(&job["id"]);
    let v = &job["verification"];
    if v.is_null() {
        return format!("- {id}: --verify not recorded");
    }
    let status = if v["ok"] == true {
        "PASS"
    } else if v["timed_out"] == true {
        "FAIL (timeout)"
    } else {
        "FAIL"
    };
    format!("- {id}: --verify **{status}** — {}", text(&v["command"]))
}

fn files(records: &Value) -> String {
    let files = list(records);
    if files.is_empty() {
        return "None recorded.".into();
    }
    files
        .iter()
        .map(|f| format!("- {}", text(f)))
        .collect::<Vec<_>>()
        .join("\n")
}

fn diagram(turns: &[Value]) -> String {
    let mut lines = String::from("```mermaid\nflowchart LR\n");
    for (i, job) in turns.iter().enumerate() {
        let label = format!("{} · {}", text(&job["id"]), text(&job["target"]))
            .replace(['\n', '\r'], " ")
            .replace('&', "#38;")
            .replace('<', "#60;")
            .replace('>', "#62;")
            .replace('"', "#34;");
        lines += &format!("  t{i}[\"{label}\"]\n");
        for (key, label) in [
            ("continued_from", "continue"),
            ("restarted_from", "restart"),
            ("handed_off_from", "handoff"),
        ] {
            if let Some(parent) = turns.iter().position(|turn| turn["id"] == job[key]) {
                lines += &format!("  t{parent} -->|{label}| t{i}\n");
            }
        }
    }
    lines + "```"
}

fn render_thread(evidence: &Value) -> String {
    let turns = list(&evidence["turns"]);
    let mut sections = vec![
        format!("# Delegation debrief: {}", text(&evidence["job_id"])),
        String::new(),
    ];
    if turns.len() > 1 {
        sections.extend([diagram(turns), String::new()]);
    }
    for (index, turn) in turns.iter().enumerate() {
        let prompt = turn["prompt"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("(Prompt unavailable.)");
        let reply = turn["reply"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("(Reply unavailable.)");
        sections.push(format!(
            "## Turn {}: {}\n{}\n\n### Verification\n{}\n\n### Changed files\n{}\n\n### Prompt\n{prompt}\n\n### Reply\n{reply}",
            index + 1,
            text(&turn["id"]),
            metadata(turn),
            verification(turn),
            files(&turn["files"])
        ));
    }
    sections.join("\n\n")
}

fn render_flow(evidence: &Value, staged: bool) -> String {
    let turn = &evidence["turns"][0];
    let flow = &evidence["flow"];
    let mut output = format!(
        "# Flow debrief: {}\n\n{}\n\n## Prompt\n{}",
        text(&flow["name"]),
        metadata(turn),
        text(&turn["prompt"])
    );
    if flow["trace"].is_object() {
        output += "\n\n";
        output += &flow::trace_markdown(&flow["trace"]);
    }
    if staged {
        output += "\n\n## Stages";
        for stage in list(&flow["stages"]) {
            let check = if stage["phase"] == "done" { "x" } else { " " };
            output += &format!(
                "\n- [{check}] {} ({}): {}",
                text(&stage["title"]),
                text(&stage["key"]),
                text(&stage["phase"])
            );
        }
        output += &format!(
            "\n\n## Changed files\n{}\n\n## Verification",
            files(&flow["files"])
        );
        let children = list(&flow["checks"]);
        if children.is_empty() {
            output += "\nNo child verification recorded.";
        }
        for child in children {
            output.push('\n');
            output += &verification(child);
        }
    }
    let result = turn["reply"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("(Result unavailable.)");
    output + "\n\n## Result\n" + result
}
