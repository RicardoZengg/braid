//! Project the step log for JSON, the terminal profile, and the Markdown debrief.
use super::{join, list, text};
use crate::epoch;
use serde_json::{Value, json};

fn n(v: &Value) -> u64 {
    v.as_u64().unwrap_or_default()
}
pub(crate) fn duration(ms: u64) -> String {
    let s = ms.saturating_add(500) / 1000;
    if ms < 1000 {
        format!("{ms}ms")
    } else if s < 60 {
        format!("{s}s")
    } else if s < 3600 {
        format!("{}m {:02}s", s / 60, s % 60)
    } else {
        format!("{}h {:02}m", s / 3600, s / 60 % 60)
    }
}
fn span(items: &[Value]) -> Option<u64> {
    let mut min = i64::MAX;
    let mut max = i64::MIN;
    for item in items {
        if let (Some(start), Some(end)) = (epoch(&item["startedAt"]), epoch(&item["finishedAt"]))
            && end >= start
        {
            min = min.min(start);
            max = max.max(end);
        }
    }
    (min <= max).then(|| (max - min) as u64)
}
pub(crate) fn label(s: &Value) -> &str {
    let raw = text(&s["model"]).trim();
    if raw.is_empty() {
        return s["target"].as_str().unwrap_or("agent");
    }
    if s["target"] == "agy"
        && let Some((name, suffix)) = raw.rsplit_once('-')
        && !name.is_empty()
        && (matches!(
            suffix.to_ascii_lowercase().as_str(),
            "low" | "medium" | "high" | "xhigh" | "max"
        ) || suffix.eq_ignore_ascii_case(text(&s["effort"])))
    {
        return name;
    }
    raw
}
fn normalized(raw: &Value) -> Value {
    let stage = raw["stage"].as_str().unwrap_or("step");
    let ms = raw["durationMs"]
        .as_f64()
        .map(|v| v.round() as u64)
        .or_else(|| span(std::slice::from_ref(raw)))
        .unwrap_or_default();
    let mut s = json!({"stage":stage,"group":stage.trim().split(':').next(),"status":raw["status"].as_str().unwrap_or("done"),"durationMs":ms,"summary":text(&raw["summary"]).trim()});
    for k in [
        "groupId",
        "role",
        "target",
        "model",
        "effort",
        "jobId",
        "startedAt",
        "finishedAt",
        "verdict",
    ] {
        s[k] = raw[k].clone();
    }
    for k in ["round", "retryMode"] {
        if !raw[k].is_null() {
            s[k] = raw[k].clone();
        }
    }
    s
}
fn stats(steps: Vec<Value>) -> Value {
    let mut models = vec![];
    let (mut fixes, mut fix_ms, mut evals, mut eval_ms, mut sum) = (0, 0u64, 0, 0u64, 0u64);
    let mut verdict = &Value::Null;
    let mut failed = false;
    for s in &steps {
        let model = label(s);
        if !models.contains(&model) {
            models.push(model);
        }
        let ms = n(&s["durationMs"]);
        sum = sum.saturating_add(ms);
        let numbered = |key: &str| {
            text(&s["stage"])
                .rsplit_once(key)
                .is_some_and(|(_, suffix)| {
                    !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())
                })
        };
        if numbered(":fix") {
            fixes += 1;
            fix_ms = fix_ms.saturating_add(ms);
        } else if numbered(":eval") || s["role"] == "evaluator" {
            evals += 1;
            eval_ms = eval_ms.saturating_add(ms);
        }
        if !s["verdict"].is_null() {
            verdict = &s["verdict"];
        }
        failed |= s["status"] != "done";
    }
    json!({"name":steps[0]["group"],"steps":steps,"stepCount":steps.len(),"durationMs":span(&steps).unwrap_or(sum),"models":models,"fixRounds":fixes,"fixMs":fix_ms,"evalCount":evals,"evalMs":eval_ms,"finalVerdict":verdict,"failed":failed})
}
fn share(ms: u64, total: u64) -> u64 {
    if total == 0 {
        0
    } else {
        (ms as f64 / total as f64 * 100.).round() as u64
    }
}
fn plural(count: u64) -> &'static str {
    if count == 1 { "" } else { "s" }
}
fn verdict(g: &Value) -> String {
    g["finalVerdict"]
        .as_str()
        .map(str::to_uppercase)
        .unwrap_or_else(|| {
            if g["failed"] == true {
                "FAILED".into()
            } else {
                "-".into()
            }
        })
}
fn conclusion(groups: &[Value], count: u64, fixes: u64) -> String {
    let mut order = groups.iter().collect::<Vec<_>>();
    order.sort_by_key(|g| std::cmp::Reverse(n(&g["durationMs"])));
    let Some(top) = order.first() else {
        return "No recorded flow steps.".into();
    };
    let time = |g: &Value| format!("**{} ({}%)**", duration(n(&g["durationMs"])), g["sharePct"]);
    let mut line = format!(
        "**{}** was the top bottleneck at {}",
        text(&top["name"]),
        time(top)
    );
    let f = n(&top["fixRounds"]);
    if f > 0 {
        line += &format!(
            " ({f} fix round{}: {} fixing, {} evaluating)",
            plural(f),
            duration(n(&top["fixMs"])),
            duration(n(&top["evalMs"]))
        );
    }
    if let Some(next) = order.get(1)
        && n(&next["sharePct"]) >= 15
    {
        line += &format!(
            ", followed by **{}** at {}",
            text(&next["name"]),
            time(next)
        );
    }
    line += &format!(". Total: {count} step{}", plural(count));
    if fixes > 0 {
        line += &format!(", {fixes} fix loop{}", plural(fixes));
    }
    line.push('.');
    let flags: Vec<_> = groups
        .iter()
        .filter(|g| matches!(text(&g["finalVerdict"]), "blocked" | "revise") || g["failed"] == true)
        .map(|g| format!("{} ({})", text(&g["name"]), verdict(g)))
        .collect();
    if !flags.is_empty() {
        line += &format!(" Flagged: {}.", flags.join(", "));
    }
    line
}
pub(super) fn summarize(data: &Value) -> Value {
    let steps = list(&data["steps"])
        .iter()
        .map(normalized)
        .collect::<Vec<_>>();
    let mut buckets: Vec<Vec<Value>> = vec![];
    let mut ids = std::collections::HashMap::new();
    for step in &steps {
        let index = if let Some(id) = step["groupId"].as_str() {
            *ids.entry(id).or_insert(buckets.len())
        } else if buckets
            .last()
            .is_some_and(|b| b[0]["groupId"].is_null() && b[0]["group"] == step["group"])
        {
            buckets.len() - 1
        } else {
            buckets.len()
        };
        if index == buckets.len() {
            buckets.push(vec![]);
        }
        buckets[index].push(step.clone());
    }
    let mut groups: Vec<_> = buckets.into_iter().map(stats).collect();
    let total = span(std::slice::from_ref(data))
        .filter(|x| *x > 0)
        .or_else(|| span(&steps))
        .unwrap_or_else(|| {
            groups
                .iter()
                .fold(0u64, |sum, g| sum.saturating_add(n(&g["durationMs"])))
        });
    let mut fixes = 0;
    for g in &mut groups {
        fixes += n(&g["fixRounds"]);
        g["sharePct"] = share(n(&g["durationMs"]), total).into();
    }
    json!({"totalMs":total,"stepCount":steps.len(),"totalFixes":fixes,"steps":steps,"groups":groups,"conclusion":conclusion(&groups,steps.len() as u64,fixes)})
}
fn escape(s: &str) -> String {
    s.replace(['\r', '\n'], " ")
        .replace('"', "'")
        .trim()
        .to_owned()
}
fn meta(s: &Value, md: bool, group: Option<&Value>) -> Vec<String> {
    let phase = text(&s["phase"]);
    let key = text(&s["key"]);
    let icon = match phase {
        "done" => "✓",
        "skipped" => "↷",
        "failed" => "✗",
        "attention" => "!",
        "canceled" => "⊘",
        "waiting_approval" => "⏸",
        _ => "•",
    };
    let mut parts = if md {
        let title = s["title"].as_str().unwrap_or(key);
        let badge = match phase {
            "waiting_approval" => " · WAITING".into(),
            "running" => " · RUNNING".into(),
            _ if icon != "•" => format!(" · {}", phase.to_uppercase()),
            _ => String::new(),
        };
        vec![format!("{title}{badge}")]
    } else {
        vec![format!("{icon} {key}"), format!("[{phase}]")]
    };
    if !md && !list(&s["dependsOn"]).is_empty() {
        parts.push(format!("after [{}]", join(&s["dependsOn"], ", ")));
    }
    if !md && s["parallel"] == true {
        parts.push("parallel".into());
    }
    if s["readonly"] == true {
        parts.push("readonly".into());
    }
    if !list(&s["worktrees"]).is_empty() {
        parts.push(format!("worktree:{}", join(&s["worktrees"], ",")));
    }
    if md && s["parallel"] == true {
        parts.push("parallel branch".into());
    }
    if s["requiresApproval"] == true {
        parts.push(
            if phase == "waiting_approval" {
                "approval pending"
            } else {
                "approval"
            }
            .into(),
        );
    }
    if !md {
        if let Some(k) = s["when"]["stage"].as_str() {
            parts.push(format!("when({k}.{})", text(&s["when"]["status"])));
        }
        if let Some(reason) = s["skippedReason"].as_str() {
            parts.push(format!("skip: {reason}"));
        }
        if let Some(k) = s["onFail"]["goto"].as_str() {
            parts.push(format!("onFail -> {k}"));
        }
    } else if let Some(g) = group {
        parts.push(format!(
            "{} · {}",
            join(&g["models"], " ↔ "),
            duration(n(&g["durationMs"]))
        ));
    }
    if n(&s["rounds"]) > 1 {
        parts.push(format!("{} rounds", s["rounds"]));
    } else if n(&s["maxRetryRounds"]) > 1 && (!md || phase == "planned") {
        parts.push(format!("retry <={}", s["maxRetryRounds"]));
    }
    if !md && let Some(g) = group {
        parts.push(duration(n(&g["durationMs"])));
    }
    parts
}
pub(super) fn dag(graph: &Value, groups: &[Value], md: bool) -> String {
    let stages = list(&graph["stages"]);
    let waiting = join(&graph["waitingStages"], ", ");
    let parallel = graph["parallelStages"] == true;
    let mut lines = vec![];
    if md {
        lines.extend(["```mermaid".into(), "flowchart TD".into()]);
        if parallel {
            lines.push("  %% parallelStages: isolated parallel branches (no auto-merge)".into());
        }
        if list(&graph["waitingStages"]).len() > 1 {
            lines.push(format!("  %% waiting approval: {waiting}"));
        }
    }
    for (i, s) in stages.iter().enumerate() {
        let parts = meta(s, md, groups.iter().find(|g| g["name"] == s["key"]));
        lines.push(if md {
            format!("  st_{i}[\"{}\"]", escape(&parts.join("<br/>")))
        } else {
            parts.join(" · ")
        });
    }
    if !md {
        if list(&graph["waitingStages"]).len() > 1 {
            lines.push(format!("Waiting approval: {waiting}"));
        }
        if parallel {
            lines.push(format!(
                "Parallel stages enabled ({}): isolated branches, no auto-merge",
                graph["onBranchFail"].as_str().unwrap_or("failFast")
            ));
        }
        let recovery = list(&graph["recoveredViaFallback"])
            .iter()
            .map(|r| format!("{} -> {}", text(&r["from"]), text(&r["to"])))
            .collect::<Vec<_>>();
        if !recovery.is_empty() {
            lines.push(format!("Fallback recovery: {}", recovery.join(", ")));
        }
        return lines.join("\n");
    }
    let index = |key: &Value| stages.iter().position(|s| s["key"] == *key);
    for (i, s) in stages.iter().enumerate() {
        let mut deps = list(&s["dependsOn"]).to_vec();
        let when = &s["when"]["stage"];
        if !when.is_null() && !deps.contains(when) {
            deps.push(when.clone());
        }
        for dep in &deps {
            if let Some(j) = index(dep) {
                if dep == when {
                    lines.push(format!(
                        "  st_{j} -. \"when: {}.{}\" .-> st_{i}",
                        text(dep),
                        text(&s["when"]["status"])
                    ));
                } else {
                    lines.push(format!("  st_{j} --> st_{i}"));
                }
            }
        }
        let goto = &s["onFail"]["goto"];
        if let Some(j) = index(goto) {
            let taken = if &s["fallbackTarget"] == goto {
                " (taken)"
            } else {
                ""
            };
            lines.push(format!("  st_{i} -. \"onFail{taken}\" .-> st_{j}"));
        }
        if n(&s["rounds"]) > 1 {
            lines.push(format!(
                "  st_{i} -. \"retry ({} rounds)\" .-> st_{i}",
                s["rounds"]
            ));
        } else if n(&s["maxRetryRounds"]) > 1 && s["phase"] == "planned" {
            lines.push(format!(
                "  st_{i} -. \"retry (<={})\" .-> st_{i}",
                s["maxRetryRounds"]
            ));
        }
    }
    lines.push("```".into());
    lines.join("\n")
}
fn loops(g: &Value) -> String {
    match n(&g["fixRounds"]) {
        0 => "-".into(),
        1 => "1 fix".into(),
        n => format!("{n} fixes"),
    }
}
fn linear(groups: &[Value]) -> String {
    let mut lines = vec!["```mermaid".to_string(), "flowchart LR".into()];
    for (i, g) in groups.iter().enumerate() {
        let mut title = text(&g["name"]).to_owned();
        if verdict(g) != "-" {
            title += &format!(" · {}", verdict(g));
        }
        lines.push(format!(
            "  s{i}[\"{}<br/>{} · {} ({}%)\"]",
            escape(&title),
            escape(&join(&g["models"], " ↔ ")),
            duration(n(&g["durationMs"])),
            g["sharePct"]
        ));
        if i > 0 {
            lines.push(format!("  s{} --> s{i}", i - 1));
        }
        if n(&g["fixRounds"]) > 0 {
            lines.push(format!("  s{i} -. \"{}\" .-> s{i}", loops(g)));
        }
    }
    lines.push("```".into());
    lines.join("\n")
}
fn cell(raw: &str, limit: usize) -> String {
    let value = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace('|', "\\|");
    if value.chars().count() > limit {
        format!(
            "{}…",
            value.chars().take(limit).collect::<String>().trim_end()
        )
    } else {
        value
    }
}
fn outcome(s: &Value) -> String {
    let note = cell(text(&s["summary"]), 140);
    let verdict = s["verdict"].as_str();
    if verdict.is_none() && s["status"] == "done" {
        return if note.is_empty() { "done".into() } else { note };
    }
    let tag = format!("`{}`", verdict.unwrap_or(text(&s["status"])).to_uppercase());
    if note.is_empty() || (verdict.is_some() && note.eq_ignore_ascii_case("passed")) {
        tag
    } else {
        format!("{tag} — {note}")
    }
}
pub(crate) fn trace_markdown(data: &Value) -> String {
    let summary = summarize(data);
    let total = n(&summary["totalMs"]);
    let name = data["flowName"].as_str().unwrap_or("flow");
    let mut out = format!(
        "<!-- braid-flow-trace:start -->\n### Agent Workflow Trace (`braid-flow: {name}` · `{}`)\n\n> **Profile**: {}",
        duration(total),
        text(&summary["conclusion"])
    );
    let groups = list(&summary["groups"]);
    let steps = list(&summary["steps"]);
    let graph = &data["graph"];
    let stages = list(&graph["stages"]);
    let branch = steps.is_empty()
        || graph["parallelStages"] == true
        || list(&graph["waitingStages"]).len() > 1
        || !list(&graph["recoveredViaFallback"]).is_empty()
        || stages.iter().enumerate().any(|(i, s)| {
            let deps = list(&s["dependsOn"]);
            !s["when"].is_null()
                || !s["onFail"].is_null()
                || s["phase"] == "skipped"
                || n(&s["rounds"]) > 1
                || n(&s["maxRetryRounds"]) > 1
                || if i == 0 {
                    !deps.is_empty()
                } else {
                    deps.len() != 1 || deps[0] != stages[i - 1]["key"]
                }
        });
    if !stages.is_empty() && branch {
        out += &format!("\n\n{}", dag(graph, groups, true));
    } else if !steps.is_empty() {
        out += &format!("\n\n{}", linear(groups));
    }
    if !steps.is_empty() {
        out += &format!(
            "\n\n<details>\n<summary>Step-by-step timing breakdown ({} step{})</summary>\n\n| # | Stage | Model | Duration | Share | Outcome |\n| --- | --- | --- | ---: | ---: | --- |",
            steps.len(),
            plural(steps.len() as u64)
        );
        for (i, s) in steps.iter().enumerate() {
            let ms = n(&s["durationMs"]);
            let round = s
                .get("round")
                .map(|r| format!(" (r{r})"))
                .unwrap_or_default();
            out += &format!(
                "\n| {} | `{}`{round} | `{}` | {} | {}% | {} |",
                i + 1,
                cell(text(&s["stage"]), 48),
                cell(label(s), 36),
                duration(ms),
                share(ms, total),
                outcome(s)
            );
        }
        out += "\n</details>";
    }
    out + "\n<!-- braid-flow-trace:end -->"
}
pub(super) fn footer(data: &Value) -> String {
    let summary = summarize(data);
    let name = data["flowName"].as_str().unwrap_or("flow");
    let id = text(&data["flowId"]);
    let groups = list(&summary["groups"]);
    let graph = &data["graph"];
    let has_graph = !list(&graph["stages"]).is_empty();
    if groups.is_empty() && !has_graph {
        return format!("Flow {id} ({name}): no recorded steps.");
    }
    let mut out = format!(
        "---\n[braid flow profile: {name} | total {} | {id}]\nProfile: {}",
        duration(n(&summary["totalMs"])),
        text(&summary["conclusion"]).replace("**", "")
    );
    if !groups.is_empty() {
        out += "\n\n| Stage | Models | Loops | Duration | Share | Verdict |\n| --- | --- | --- | ---: | ---: | --- |";
        for g in groups {
            out += &format!(
                "\n| `{}` | `{}` | {} | {} | {}% | {} |",
                text(&g["name"]),
                join(&g["models"], " ↔ "),
                loops(g),
                duration(n(&g["durationMs"])),
                g["sharePct"],
                verdict(g)
            );
        }
    }
    out += &format!("\n\nFull diagram: `braid flow trace {id} --markdown`");
    if has_graph {
        out += &format!("\n\n{}", dag(graph, groups, false));
    }
    out
}
