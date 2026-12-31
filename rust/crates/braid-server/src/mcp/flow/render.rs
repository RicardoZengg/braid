//! Shared trace projection for `flow trace` JSON and `result --markdown`.
use super::super::epoch;
use super::{list, text};
use serde_json::{Value, json};
use std::collections::HashMap;

fn n(v: &Value) -> u64 {
    v.as_u64().unwrap_or_default()
}

pub(in super::super) fn duration(ms: u64) -> String {
    let s = ms.saturating_add(500) / 1000;
    match s {
        _ if ms < 1000 => format!("{ms}ms"),
        0..60 => format!("{s}s"),
        60..3600 => format!("{}m {:02}s", s / 60, s % 60),
        _ => format!("{}h {:02}m", s / 3600, s / 60 % 60),
    }
}

pub(in super::super) fn label(step: &Value) -> &str {
    let model = text(&step["model"]).trim();
    if model.is_empty() {
        return step["target"].as_str().unwrap_or("agent");
    }
    if step["target"] == "agy"
        && let Some((short, suffix)) = model.rsplit_once('-')
        && !short.is_empty()
        && !suffix.is_empty()
        && (matches!(
            suffix.to_ascii_lowercase().as_str(),
            "low" | "medium" | "high" | "xhigh" | "max"
        ) || suffix.eq_ignore_ascii_case(text(&step["effort"])))
    {
        return short;
    }
    model
}

fn span(steps: &[Value]) -> Option<u64> {
    let mut start = i64::MAX;
    let mut end = i64::MIN;
    for s in steps {
        if let (Some(a), Some(b)) = (epoch(&s["startedAt"]), epoch(&s["finishedAt"]))
            && a <= b
        {
            start = start.min(a);
            end = end.max(b);
        }
    }
    (start <= end).then(|| end.abs_diff(start))
}

fn step(raw: &Value) -> Value {
    let stage = raw["stage"].as_str().unwrap_or("step");
    let ms = raw["durationMs"]
        .as_f64()
        .map(|v| v.round() as u64)
        .or_else(|| span(std::slice::from_ref(raw)))
        .unwrap_or_default();
    let mut out = json!({"stage":stage,"group":stage.trim().split(':').next(),"durationMs":ms,"status":raw["status"].as_str().unwrap_or("done"),"summary":text(&raw["summary"]).trim()});
    for key in [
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
        out[key] = raw[key].clone();
    }
    for key in ["round", "retryMode"] {
        if !raw[key].is_null() {
            out[key] = raw[key].clone();
        }
    }
    out
}

fn group(steps: Vec<Value>) -> Value {
    let mut models = Vec::new();
    let mut verdict = &Value::Null;
    let (mut fixes, mut evals, mut fix_ms, mut eval_ms, mut sum) = (0, 0, 0u64, 0u64, 0u64);
    for step in &steps {
        let model = label(step);
        if !models.contains(&model) {
            models.push(model);
        }
        let ms = n(&step["durationMs"]);
        sum = sum.saturating_add(ms);
        let numbered = |kind: &str| {
            text(&step["stage"])
                .rsplit_once(kind)
                .is_some_and(|(_, v)| !v.is_empty() && v.bytes().all(|c| c.is_ascii_digit()))
        };
        if numbered(":fix") {
            fixes += 1;
            fix_ms = fix_ms.saturating_add(ms);
        } else if numbered(":eval") || step["role"] == "evaluator" {
            evals += 1;
            eval_ms = eval_ms.saturating_add(ms);
        }
        if !step["verdict"].is_null() {
            verdict = &step["verdict"];
        }
    }
    json!({"name":steps[0]["group"],"steps":steps,"stepCount":steps.len(),"durationMs":span(&steps).unwrap_or(sum),"models":models,
        "fixRounds":fixes,"fixMs":fix_ms,"evalCount":evals,"evalMs":eval_ms,"finalVerdict":verdict,"failed":steps.iter().any(|s| s["status"] != "done")})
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
        .unwrap_or(if g["failed"] == true { "FAILED" } else { "-" })
        .to_uppercase()
}

fn conclusion(groups: &[Value], count: u64, total: u64) -> String {
    let mut ranked: Vec<_> = groups.iter().collect();
    ranked.sort_by_key(|g| std::cmp::Reverse(n(&g["durationMs"])));
    let Some(top) = ranked.first() else {
        return "No recorded flow steps.".into();
    };
    let timing = |g: &Value| format!("**{} ({}%)**", duration(n(&g["durationMs"])), g["sharePct"]);
    let mut line = format!(
        "**{}** was the top bottleneck at {}",
        text(&top["name"]),
        timing(top)
    );
    let fixes = n(&top["fixRounds"]);
    if fixes != 0 {
        line += &format!(
            " ({fixes} fix round{}: {} fixing, {} evaluating)",
            plural(fixes),
            duration(n(&top["fixMs"])),
            duration(n(&top["evalMs"]))
        );
    }
    if let Some(g) = ranked.get(1)
        && n(&g["sharePct"]) >= 15
    {
        line += &format!(", followed by **{}** at {}", text(&g["name"]), timing(g));
    }
    line += &format!(". Total: {count} step{}", plural(count));
    if total > 0 {
        line += &format!(", {total} fix loop{}", plural(total));
    }
    line.push('.');
    let flags: Vec<_> = groups
        .iter()
        .filter(|g| g["failed"] == true || matches!(text(&g["finalVerdict"]), "blocked" | "revise"))
        .map(|g| format!("{} ({})", text(&g["name"]), verdict(g)))
        .collect();
    if !flags.is_empty() {
        line += &format!(" Flagged: {}.", flags.join(", "));
    }
    line
}

pub(super) fn summary(data: &Value) -> Value {
    let steps: Vec<_> = list(&data["steps"]).iter().map(step).collect();
    let mut buckets: Vec<Vec<Value>> = vec![];
    let mut ids = HashMap::new();
    for s in &steps {
        let i = if let Some(id) = s["groupId"].as_str() {
            *ids.entry(id).or_insert(buckets.len())
        } else if buckets
            .last()
            .is_some_and(|b| b[0]["groupId"].is_null() && b[0]["group"] == s["group"])
        {
            buckets.len() - 1
        } else {
            buckets.len()
        };
        if i == buckets.len() {
            buckets.push(vec![]);
        }
        buckets[i].push(s.clone());
    }
    let mut groups: Vec<_> = buckets.into_iter().map(group).collect();
    let total = span(std::slice::from_ref(data))
        .filter(|n| *n > 0)
        .or_else(|| span(&steps))
        .unwrap_or_else(|| {
            groups
                .iter()
                .fold(0u64, |acc, g| acc.saturating_add(n(&g["durationMs"])))
        });
    let mut fixes = 0;
    for g in &mut groups {
        fixes += n(&g["fixRounds"]);
        g["sharePct"] = share(n(&g["durationMs"]), total).into();
    }
    json!({"totalMs":total,"stepCount":steps.len(),"totalFixes":fixes,"groups":groups,"steps":steps,"conclusion":conclusion(&groups,steps.len() as u64,fixes)})
}

fn escape(s: &str) -> String {
    s.replace(['\n', '\r'], " ")
        .replace('"', "'")
        .trim()
        .to_owned()
}

fn join(v: &Value, separator: &str) -> String {
    list(v).iter().map(text).collect::<Vec<_>>().join(separator)
}

pub(super) fn dag(graph: &Value, groups: &[Value]) -> String {
    let stages = list(&graph["stages"]);
    let mut out = String::from("```mermaid\nflowchart TD");
    if graph["parallelStages"] == true {
        out += "\n  %% parallelStages: isolated parallel branches (no auto-merge)";
    }
    if list(&graph["waitingStages"]).len() > 1 {
        out += &format!(
            "\n  %% waiting approval: {}",
            join(&graph["waitingStages"], ", ")
        );
    }
    for (i, s) in stages.iter().enumerate() {
        let mut title = s["title"].as_str().unwrap_or(text(&s["key"])).to_owned();
        let phase = text(&s["phase"]);
        match phase {
            "waiting_approval" => title += " · WAITING",
            "running" | "done" | "skipped" | "failed" | "attention" | "canceled" => {
                title += &format!(" · {}", phase.to_uppercase())
            }
            _ => (),
        }
        if s["readonly"] == true {
            title += "<br/>readonly";
        }
        if !list(&s["worktrees"]).is_empty() {
            title += &format!("<br/>worktree:{}", join(&s["worktrees"], ","));
        }
        if s["parallel"] == true {
            title += "<br/>parallel branch";
        }
        if s["requiresApproval"] == true {
            title += if phase == "waiting_approval" {
                "<br/>approval pending"
            } else {
                "<br/>approval"
            };
        }
        if let Some(g) = groups.iter().find(|g| g["name"] == s["key"]) {
            title += &format!(
                "<br/>{} · {}",
                join(&g["models"], " ↔ "),
                duration(n(&g["durationMs"]))
            );
        }
        if n(&s["rounds"]) > 1 {
            title += &format!("<br/>{} rounds", s["rounds"]);
        } else if phase == "planned" && n(&s["maxRetryRounds"]) > 1 {
            title += &format!("<br/>retry <={}", s["maxRetryRounds"]);
        }
        out += &format!("\n  st_{i}[\"{}\"]", escape(&title));
    }
    let index = |key: &Value| stages.iter().position(|s| s["key"] == *key);
    for (i, s) in stages.iter().enumerate() {
        let when = &s["when"]["stage"];
        let mut deps = list(&s["dependsOn"]).to_vec();
        if !when.is_null() && !deps.contains(when) {
            deps.push(when.clone());
        }
        for dep in &deps {
            if let Some(j) = index(dep) {
                if dep == when {
                    out += &format!(
                        "\n  st_{j} -. \"when: {}.{}\" .-> st_{i}",
                        text(dep),
                        text(&s["when"]["status"])
                    );
                } else {
                    out += &format!("\n  st_{j} --> st_{i}");
                }
            }
        }
        if let Some(j) = index(&s["onFail"]["goto"]) {
            let taken = if s["fallbackTarget"] == s["onFail"]["goto"] {
                " (taken)"
            } else {
                ""
            };
            out += &format!("\n  st_{i} -. \"onFail{taken}\" .-> st_{j}");
        }
        if n(&s["rounds"]) > 1 {
            out += &format!(
                "\n  st_{i} -. \"retry ({} rounds)\" .-> st_{i}",
                s["rounds"]
            );
        } else if s["phase"] == "planned" && n(&s["maxRetryRounds"]) > 1 {
            out += &format!(
                "\n  st_{i} -. \"retry (<={})\" .-> st_{i}",
                s["maxRetryRounds"]
            );
        }
    }
    out + "\n```"
}

fn linear(groups: &[Value]) -> String {
    let mut out = String::from("```mermaid\nflowchart LR");
    for (i, g) in groups.iter().enumerate() {
        let mut title = text(&g["name"]).to_owned();
        if verdict(g) != "-" {
            title += &format!(" · {}", verdict(g));
        }
        out += &format!(
            "\n  s{i}[\"{}<br/>{} · {} ({}%)\"]",
            escape(&title),
            escape(&join(&g["models"], " ↔ ")),
            duration(n(&g["durationMs"])),
            g["sharePct"]
        );
        if i > 0 {
            out += &format!("\n  s{} --> s{i}", i - 1);
        }
        match n(&g["fixRounds"]) {
            0 => (),
            1 => out += &format!("\n  s{i} -. \"1 fix\" .-> s{i}"),
            count => out += &format!("\n  s{i} -. \"{count} fixes\" .-> s{i}"),
        }
    }
    out + "\n```"
}

fn cell(s: &str, limit: usize) -> String {
    let s = s
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace('|', "\\|");
    if s.len() > limit {
        format!("{}…", s[..s.floor_char_boundary(limit)].trim_end())
    } else {
        s
    }
}

pub(in super::super) fn trace_markdown(data: &Value) -> String {
    let stats = summary(data);
    let groups = list(&stats["groups"]);
    let steps = list(&stats["steps"]);
    let total = n(&stats["totalMs"]);
    let mut out = format!(
        "<!-- braid-flow-trace:start -->\n### Agent Workflow Trace (`braid-flow: {}` · `{}`)\n\n> **Profile**: {}",
        data["flowName"].as_str().unwrap_or("flow"),
        duration(total),
        text(&stats["conclusion"])
    );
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
        out += &format!("\n\n{}", dag(graph, groups));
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
            let round = s
                .get("round")
                .map(|r| format!(" (r{r})"))
                .unwrap_or_default();
            let ms = n(&s["durationMs"]);
            let note = cell(text(&s["summary"]), 140);
            let verdict = s["verdict"].as_str();
            let result = if verdict.is_none() && s["status"] == "done" {
                if note.is_empty() { "done".into() } else { note }
            } else {
                let tag = format!("`{}`", verdict.unwrap_or(text(&s["status"])).to_uppercase());
                if note.is_empty() || (verdict.is_some() && note.eq_ignore_ascii_case("passed")) {
                    tag
                } else {
                    format!("{tag} — {note}")
                }
            };
            out += &format!(
                "\n| {} | `{}`{round} | `{}` | {} | {}% | {result} |",
                i + 1,
                cell(text(&s["stage"]), 48),
                cell(label(s), 36),
                duration(ms),
                share(ms, total)
            );
        }
        out += "\n</details>";
    }
    out + "\n<!-- braid-flow-trace:end -->"
}
