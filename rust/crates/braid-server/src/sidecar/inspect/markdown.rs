//! Markdown layout consumes only the core's redacted, execution-scoped evidence.
use super::{Value, epoch, list, now_ms, text, trace};

pub(super) fn duration(ms: u64) -> String {
    let seconds = ms.saturating_add(500) / 1000;
    match seconds {
        _ if ms < 1000 => format!("{ms}ms"),
        0..60 => format!("{seconds}s"),
        60..3600 => format!("{}m {:02}s", seconds / 60, seconds % 60),
        _ => format!("{}h {:02}m", seconds / 3600, seconds / 60 % 60),
    }
}

pub(super) fn model(job: &Value) -> &str {
    let raw = text(&job["model"]).trim();
    if raw.is_empty() {
        return job["target"].as_str().unwrap_or("agent");
    }
    if job["target"] == "agy"
        && let Some((name, suffix)) = raw.rsplit_once('-')
        && !name.is_empty()
        && !suffix.is_empty()
        && (matches!(
            suffix.to_ascii_lowercase().as_str(),
            "low" | "medium" | "high" | "xhigh" | "max"
        ) || suffix.eq_ignore_ascii_case(text(&job["effort"])))
    {
        return name;
    }
    raw
}

fn metadata(turn: &Value) -> String {
    let end = if turn["finished_at"].is_null() {
        Some(now_ms())
    } else {
        epoch(&turn["finished_at"])
    };
    let elapsed = epoch(&turn["started_at"])
        .zip(end)
        .map(|(a, b)| duration((b - a).max(0) as u64))
        .unwrap_or_else(|| "unknown".into());
    let mut lines = format!(
        "- Job: {}\n- Status: {}\n- Target/model: {}/{}\n- Duration: {elapsed}",
        text(&turn["id"]),
        text(&turn["status"]),
        text(&turn["target"]),
        model(turn)
    );
    if let Some(branch) = ["branch", "worktree_branch"]
        .iter()
        .map(|k| text(&turn[*k]))
        .find(|s| !s.is_empty())
    {
        lines += &format!("\n- Branch: {branch}");
    }
    if let Some(name) = turn["worktree_name"].as_str().filter(|s| !s.is_empty()) {
        lines += &format!("\n- Worktree: {name}");
    }
    lines
}

fn verification(turn: &Value) -> String {
    let id = text(&turn["id"]);
    let check = &turn["verification"];
    if check.is_null() {
        return format!("- {id}: --verify not recorded");
    }
    let status = if check["ok"] == true {
        "PASS"
    } else if check["timed_out"] == true {
        "FAIL (timeout)"
    } else {
        "FAIL"
    };
    format!(
        "- {id}: --verify **{status}** — {}",
        text(&check["command"])
    )
}

fn files(item: &Value) -> String {
    let paths = list(&item["files"]);
    if paths.is_empty() {
        "None recorded.".into()
    } else {
        paths
            .iter()
            .map(|v| format!("- {}", text(v)))
            .collect::<Vec<_>>()
            .join("\n")
    }
}

fn lineage(turns: &[Value]) -> String {
    let mut out = String::from("```mermaid\nflowchart LR\n");
    for (i, turn) in turns.iter().enumerate() {
        let label = format!("{} · {}", text(&turn["id"]), text(&turn["target"]))
            .replace(['\r', '\n'], " ")
            .replace('&', "#38;")
            .replace('<', "#60;")
            .replace('>', "#62;")
            .replace('"', "#34;");
        out += &format!("  t{i}[\"{label}\"]\n");
        for (key, edge) in [
            ("continued_from", "continue"),
            ("restarted_from", "restart"),
            ("handed_off_from", "handoff"),
        ] {
            if let Some(parent) = turns.iter().position(|v| v["id"] == turn[key]) {
                out += &format!("  t{parent} -->|{edge}| t{i}\n");
            }
        }
    }
    out + "```"
}

fn content<'a>(value: &'a Value, fallback: &'a str) -> &'a str {
    value.as_str().filter(|s| !s.is_empty()).unwrap_or(fallback)
}

fn flow(turn: &Value, flow: &Value, staged: bool) -> String {
    let mut out = format!(
        "# Flow debrief: {}\n\n{}\n\n## Prompt\n{}",
        text(&flow["name"]),
        metadata(turn),
        text(&turn["prompt"])
    );
    if flow["trace"].is_object() {
        out += "\n\n";
        out += &trace::render(&flow["trace"]);
    }
    if staged {
        out += "\n\n## Stages";
        for stage in list(&flow["stages"]) {
            let check = if stage["phase"] == "done" { "x" } else { " " };
            out += &format!(
                "\n- [{check}] {} ({}): {}",
                text(&stage["title"]),
                text(&stage["key"]),
                text(&stage["phase"])
            );
        }
        out += &format!("\n\n## Changed files\n{}\n\n## Verification", files(flow));
        let children = list(&flow["checks"]);
        if children.is_empty() {
            out += "\nNo child verification recorded.";
        }
        for child in children {
            out += "\n";
            out += &verification(child);
        }
    }
    out + "\n\n## Result\n" + content(&turn["reply"], "(Result unavailable.)")
}

pub(super) fn render(evidence: &Value, staged: bool) -> String {
    if evidence["kind"] == "flow" {
        return flow(&evidence["turns"][0], &evidence["flow"], staged);
    }
    let turns = list(&evidence["turns"]);
    let mut sections = vec![
        format!("# Delegation debrief: {}", text(&evidence["job_id"])),
        String::new(),
    ];
    if turns.len() > 1 {
        sections.extend([lineage(turns), String::new()]);
    }
    for (i, turn) in turns.iter().enumerate() {
        sections.push(format!("## Turn {}: {}\n{}\n\n### Verification\n{}\n\n### Changed files\n{}\n\n### Prompt\n{}\n\n### Reply\n{}",
            i + 1, text(&turn["id"]), metadata(turn), verification(turn), files(turn),
            content(&turn["prompt"], "(Prompt unavailable.)"), content(&turn["reply"], "(Reply unavailable.)")));
    }
    sections.join("\n\n")
}
