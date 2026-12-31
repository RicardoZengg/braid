//! Flow trace layout. Redaction happens in export_evidence, before any cell clipping.
use super::{
    Value, epoch, list,
    markdown::{duration, model},
    text,
};

fn timestamps(step: &Value) -> Option<(i64, i64)> {
    let (a, b) = (epoch(&step["startedAt"])?, epoch(&step["finishedAt"])?);
    (b >= a).then_some((a, b))
}

fn span<'a>(steps: impl Iterator<Item = &'a Value>) -> Option<u64> {
    let (start, end) = steps
        .filter_map(timestamps)
        .reduce(|(a, b), (c, d)| (a.min(c), b.max(d)))?;
    Some((end - start) as u64)
}

fn elapsed(step: &Value) -> u64 {
    step["durationMs"]
        .as_f64()
        .map(|n| n.round() as u64)
        .or_else(|| timestamps(step).map(|(a, b)| (b - a) as u64))
        .unwrap_or_default()
}

fn share(ms: u64, total: u64) -> u64 {
    if total == 0 {
        0
    } else {
        (ms as f64 / total as f64 * 100.).round() as u64
    }
}

fn plural(n: usize) -> &'static str {
    if n == 1 { "" } else { "s" }
}

fn stage(step: &Value) -> &str {
    step["stage"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("step")
}

fn status(step: &Value) -> &str {
    step["status"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("done")
}

#[derive(Default)]
struct Group<'a> {
    name: &'a str,
    id: &'a str,
    models: Vec<&'a str>,
    verdict: &'a str,
    failed: bool,
    ms: u64,
    fixes: usize,
    fix_ms: u64,
    eval_ms: u64,
    steps: Vec<&'a Value>,
}

impl Group<'_> {
    fn badge(&self) -> String {
        if self.verdict.is_empty() && self.failed {
            "FAILED".into()
        } else {
            self.verdict.to_uppercase()
        }
    }
}

fn groups(steps: &[Value]) -> Vec<Group<'_>> {
    let mut groups: Vec<Group<'_>> = Vec::new();
    for step in steps {
        let stage = stage(step);
        let name = stage.trim().split(':').next().unwrap_or_default();
        let id = text(&step["groupId"]);
        let prior = if id.is_empty() {
            groups
                .last()
                .filter(|g| g.id.is_empty() && g.name == name)
                .map(|_| groups.len() - 1)
        } else {
            groups.iter().position(|g| g.id == id)
        };
        let index = prior.unwrap_or_else(|| {
            groups.push(Group {
                name,
                id,
                ..Default::default()
            });
            groups.len() - 1
        });
        let group = &mut groups[index];
        group.steps.push(step);
        let label = model(step);
        if !group.models.contains(&label) {
            group.models.push(label);
        }
        let numbered = |key: &str| {
            stage
                .rsplit_once(key)
                .is_some_and(|(_, s)| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        };
        let ms = elapsed(step);
        group.ms = group.ms.saturating_add(ms);
        if numbered(":fix") {
            group.fixes += 1;
            group.fix_ms = group.fix_ms.saturating_add(ms);
        } else if numbered(":eval") || step["role"] == "evaluator" {
            group.eval_ms = group.eval_ms.saturating_add(ms);
        }
        if let Some(v) = step["verdict"].as_str().filter(|s| !s.is_empty()) {
            group.verdict = v;
        }
        group.failed |= status(step) != "done";
    }
    for group in &mut groups {
        group.ms = span(group.steps.iter().copied()).unwrap_or(group.ms);
    }
    groups
}

fn profile(groups: &[Group<'_>], count: usize, total: u64) -> String {
    let mut ranked = groups.iter().collect::<Vec<_>>();
    ranked.sort_by_key(|g| std::cmp::Reverse(g.ms));
    let Some(top) = ranked.first() else {
        return "No recorded flow steps.".into();
    };
    let timing = |g: &Group<'_>| format!("**{} ({}%)**", duration(g.ms), share(g.ms, total));
    let mut out = format!("**{}** was the top bottleneck at {}", top.name, timing(top));
    if top.fixes > 0 {
        out += &format!(
            " ({} fix round{}: {} fixing, {} evaluating)",
            top.fixes,
            plural(top.fixes),
            duration(top.fix_ms),
            duration(top.eval_ms)
        );
    }
    if let Some(next) = ranked.get(1).filter(|g| share(g.ms, total) >= 15) {
        out += &format!(", followed by **{}** at {}", next.name, timing(next));
    }
    out += &format!(". Total: {count} step{}", plural(count));
    let fixes = groups.iter().map(|g| g.fixes).sum::<usize>();
    if fixes > 0 {
        out += &format!(", {fixes} fix loop{}", plural(fixes));
    }
    out += ".";
    let flagged = groups
        .iter()
        .filter(|g| g.failed || matches!(g.verdict, "blocked" | "revise"))
        .map(|g| format!("{} ({})", g.name, g.badge()))
        .collect::<Vec<_>>();
    if !flagged.is_empty() {
        out += &format!(" Flagged: {}.", flagged.join(", "));
    }
    out
}

fn escape(s: &str) -> String {
    s.trim().replace(['\n', '\r'], " ").replace('"', "'")
}

fn linear(groups: &[Group<'_>], total: u64) -> String {
    let mut out = String::from("```mermaid\nflowchart LR\n");
    for (i, g) in groups.iter().enumerate() {
        let mut label = g.name.to_owned();
        let badge = g.badge();
        if !badge.is_empty() {
            label += &format!(" · {badge}");
        }
        out += &format!(
            "  s{i}[\"{}<br/>{} · {} ({}%)\"]\n",
            escape(&label),
            escape(&g.models.join(" ↔ ")),
            duration(g.ms),
            share(g.ms, total)
        );
        if i > 0 {
            out += &format!("  s{} --> s{i}\n", i - 1);
        }
        if g.fixes > 0 {
            let word = if g.fixes == 1 { "fix" } else { "fixes" };
            out += &format!("  s{i} -. \"{} {word}\" .-> s{i}\n", g.fixes);
        }
    }
    out + "```"
}

fn dag(graph: &Value, groups: &[Group<'_>]) -> Option<String> {
    let stages = list(&graph["stages"]);
    let waiting = list(&graph["waitingStages"]);
    let nonlinear = groups.is_empty()
        || graph["parallelStages"] == true
        || waiting.len() > 1
        || !list(&graph["recoveredViaFallback"]).is_empty()
        || stages.iter().enumerate().any(|(i, s)| {
            let deps = list(&s["dependsOn"]);
            !s["when"].is_null()
                || !s["onFail"].is_null()
                || s["phase"] == "skipped"
                || s["rounds"].as_u64().unwrap_or(1) > 1
                || s["maxRetryRounds"].as_u64().unwrap_or(1) > 1
                || if i == 0 {
                    !deps.is_empty()
                } else {
                    deps.len() != 1 || deps[0] != stages[i - 1]["key"]
                }
        });
    if stages.is_empty() || !nonlinear {
        return None;
    }
    let mut out = String::from("```mermaid\nflowchart TD\n");
    if graph["parallelStages"] == true {
        out += "  %% parallelStages: isolated parallel branches (no auto-merge)\n";
    }
    if waiting.len() > 1 {
        out += &format!(
            "  %% waiting approval: {}\n",
            waiting.iter().map(text).collect::<Vec<_>>().join(", ")
        );
    }
    for (i, s) in stages.iter().enumerate() {
        let key = text(&s["key"]);
        let phase = text(&s["phase"]);
        let mut head = s["title"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(key)
            .to_owned();
        match phase {
            "done" | "skipped" | "failed" | "attention" | "canceled" | "running" => {
                head += &format!(" · {}", phase.to_uppercase())
            }
            "waiting_approval" => head += " · WAITING",
            _ => {}
        }
        let mut lines = vec![head];
        if s["readonly"] == true {
            lines.push("readonly".into());
        }
        let trees = list(&s["worktrees"]);
        if !trees.is_empty() {
            lines.push(format!(
                "worktree:{}",
                trees.iter().map(text).collect::<Vec<_>>().join(",")
            ));
        }
        if s["parallel"] == true {
            lines.push("parallel branch".into());
        }
        if s["requiresApproval"] == true {
            lines.push(
                if phase == "waiting_approval" {
                    "approval pending"
                } else {
                    "approval"
                }
                .into(),
            );
        }
        if let Some(g) = groups.iter().find(|g| g.name == key) {
            lines.push(format!("{} · {}", g.models.join(" ↔ "), duration(g.ms)));
        }
        if let Some(r) = retry(s) {
            lines.push(r);
        }
        out += &format!("  st_{i}[\"{}\"]\n", escape(&lines.join("<br/>")));
    }
    let pos = |key: &Value| stages.iter().position(|s| s["key"] == *key);
    for (i, s) in stages.iter().enumerate() {
        let deps = list(&s["dependsOn"]);
        let when = &s["when"]["stage"];
        let gate = (!when.is_null() && !deps.contains(when)).then_some(when);
        for dep in deps.iter().chain(gate) {
            let Some(j) = pos(dep) else { continue };
            if dep == when {
                let label = escape(&format!(
                    "when: {}.{}",
                    text(dep),
                    text(&s["when"]["status"])
                ));
                out += &format!("  st_{j} -. \"{label}\" .-> st_{i}\n");
            } else {
                out += &format!("  st_{j} --> st_{i}\n");
            }
        }
        let goto = &s["onFail"]["goto"];
        if !goto.is_null()
            && let Some(j) = pos(goto)
        {
            let taken = if s["fallbackTarget"] == *goto {
                " (taken)"
            } else {
                ""
            };
            out += &format!("  st_{i} -. \"onFail{taken}\" .-> st_{j}\n");
        }
        if let Some(r) = retry(s) {
            let label = r.strip_prefix("retry ").unwrap_or(&r);
            out += &format!("  st_{i} -. \"retry ({label})\" .-> st_{i}\n");
        }
    }
    Some(out + "```")
}

fn retry(s: &Value) -> Option<String> {
    if let Some(n) = s["rounds"].as_u64().filter(|n| *n > 1) {
        return Some(format!("{n} rounds"));
    }
    s["maxRetryRounds"]
        .as_u64()
        .filter(|n| *n > 1 && s["phase"] == "planned")
        .map(|n| format!("retry <={n}"))
}

fn cell(raw: &str, max: usize) -> String {
    let s = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace('|', "\\|");
    if s.len() <= max {
        s
    } else {
        format!("{}…", s[..s.floor_char_boundary(max)].trim_end())
    }
}

fn outcome(step: &Value) -> String {
    let note = cell(text(&step["summary"]), 140);
    let verdict = text(&step["verdict"]);
    if verdict.is_empty() && status(step) == "done" {
        return if note.is_empty() { "done".into() } else { note };
    }
    let tag = if verdict.is_empty() {
        status(step)
    } else {
        verdict
    }
    .to_uppercase();
    if note.is_empty() || (!verdict.is_empty() && note.eq_ignore_ascii_case("passed")) {
        format!("`{tag}`")
    } else {
        format!("`{tag}` — {note}")
    }
}

pub(super) fn render(data: &Value) -> String {
    let steps = list(&data["steps"]);
    let groups = groups(steps);
    let count = steps.len();
    let total = timestamps(data)
        .filter(|(a, b)| a < b)
        .map(|(a, b)| (b - a) as u64)
        .or_else(|| span(steps.iter()))
        .unwrap_or_else(|| groups.iter().map(|g| g.ms).fold(0u64, u64::saturating_add));
    let name = data["flowName"].as_str().unwrap_or("flow");
    let mut out = format!(
        "<!-- braid-flow-trace:start -->\n### Agent Workflow Trace (`braid-flow: {name}` · `{}`)\n\n> **Profile**: {}",
        duration(total),
        profile(&groups, count, total)
    );
    if let Some(graph) = dag(&data["graph"], &groups) {
        out += "\n\n";
        out += &graph;
    } else if count > 0 {
        out += "\n\n";
        out += &linear(&groups, total);
    }
    if count > 0 {
        out += &format!(
            "\n\n<details>\n<summary>Step-by-step timing breakdown ({count} step{})</summary>\n\n| # | Stage | Model | Duration | Share | Outcome |\n| --- | --- | --- | ---: | ---: | --- |",
            plural(count)
        );
        for (i, step) in steps.iter().enumerate() {
            let ms = elapsed(step);
            let round = step
                .get("round")
                .map(|n| format!(" (r{n})"))
                .unwrap_or_default();
            out += &format!(
                "\n| {} | `{}`{round} | `{}` | {} | {}% | {} |",
                i + 1,
                cell(stage(step), 48),
                cell(model(step), 36),
                duration(ms),
                share(ms, total),
                outcome(step)
            );
        }
        out += "\n</details>";
    }
    out + "\n<!-- braid-flow-trace:end -->"
}
