//! Use the same thread selection, result generation checks and redactor as the board.
use super::{family, inspect, list, read_json, text};
use crate::{CliResult, commands::flow_inspect, epoch, now_ms, redact};
use braid_core::{board::delivery::export_evidence, reader::state};
use serde_json::{Value, json};
use std::{collections::HashSet, fs, path::Path};

fn evidence(home: &Path, root: &Path, id: &str) -> CliResult<Value> {
    let mut seen = HashSet::new();
    let mut rows = vec![];
    for dir in family(home, root)? {
        let state = state::load_state(&dir)?;
        for job in list(&state["jobs"]) {
            if seen.insert(text(&job["id"]).to_owned()) {
                rows.push(json!({"job":job}));
            }
        }
    }
    // Resolve the thread before opening any spec, log or result. Flow children
    // contribute only verification and workspace delta, never prompt or reply.
    let selected = export_evidence(&rows, id, true);
    if selected["ok"] != true {
        return Err(text(&selected["error"]).into());
    }
    let ids = |items: &[Value]| {
        items
            .iter()
            .map(|t| text(&t["id"]).to_owned())
            .collect::<HashSet<_>>()
    };
    let turns = ids(list(&selected["turns"]));
    let children = ids(list(&selected["flow"]["checks"]));
    for row in &mut rows {
        let key = text(&row["job"]["id"]);
        let turn = turns.contains(key);
        if !turn && !children.contains(key) {
            continue;
        }
        let result = Path::new(text(&row["job"]["result_file"])).to_owned();
        if result.is_absolute()
            && let Some(meta) = read_json(result.with_added_extension("status.json"))
        {
            row["final"] = meta;
        }
        if !turn {
            continue;
        }
        let job = inspect(&row["job"])?;
        row["inspection"] = json!({"status":job["status"]});
        if let Some(spec) = read_json(text(&job["spec_file"])) {
            row["spec"] = json!({"prompt":spec["prompt"]});
        }
        if state::has_current_result(&job)?
            && !result.is_symlink()
            && let Ok(bytes) = fs::read(&result)
        {
            row["result"] = String::from_utf8_lossy(&bytes).into_owned().into();
        }
        if job["target"] == "flow" && !id.contains(['/', '\\']) {
            let base = ["result_file", "spec_file", "log_file"]
                .into_iter()
                .find_map(|key| job[key].as_str().and_then(|path| Path::new(path).parent()));
            if let Some(base) = base
                && let Some(trace) = read_json(base.join(format!("{id}.trace.json")))
            {
                row["trace"] = trace;
            }
        }
    }
    Ok(export_evidence(&rows, id, true))
}

fn metadata(job: &Value) -> String {
    let end = if job["finished_at"].is_null() {
        Some(now_ms() as i64)
    } else {
        epoch(&job["finished_at"])
    };
    let duration = epoch(&job["started_at"])
        .zip(end)
        .map(|(start, end)| flow_inspect::duration((end - start).max(0) as u64))
        .unwrap_or_else(|| "unknown".into());
    let mut lines = format!(
        "- Job: {}\n- Status: {}\n- Target/model: {}/{}\n- Duration: {duration}",
        text(&job["id"]),
        text(&job["status"]),
        text(&job["target"]),
        flow_inspect::label(job)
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

fn thread(evidence: &Value) -> String {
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
        sections.push(format!("## Turn {}: {}\n{}\n\n### Verification\n{}\n\n### Changed files\n{}\n\n### Prompt\n{prompt}\n\n### Reply\n{reply}",
            index + 1, text(&turn["id"]), metadata(turn), verification(turn), files(&turn["files"])));
    }
    sections.join("\n\n")
}

fn flow(evidence: &Value, staged: bool) -> String {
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
        output += &flow_inspect::trace_markdown(&flow["trace"]);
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
            output += "\n";
            output += &verification(child);
        }
    }
    let reply = turn["reply"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("(Result unavailable.)");
    output + "\n\n## Result\n" + reply
}

pub(super) fn export(home: &Path, root: &Path, job: &Value) -> CliResult<Value> {
    let mut evidence = evidence(home, root, text(&job["id"]))?;
    let report = if evidence["kind"] == "flow" {
        flow(&evidence, job["workflow"].is_object())
    } else {
        thread(&evidence)
    };
    let fields = evidence.as_object_mut().unwrap();
    fields.remove("turns");
    fields.remove("flow");
    evidence["markdown"] = format!("{}\n", redact(&report).trim_end()).into();
    Ok(evidence)
}
