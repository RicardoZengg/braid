//! Delivery evidence over immutable Git/worker snapshots. No commands, path reads or writes.
use super::preview::{clean, clip, excerpt, plain, redact, split_prompt, strip_footer};
use super::{current, first, list, millis, pick, present, result, text, threads};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

pub fn verification_result(v: &Value) -> Option<bool> {
    let exit = &v["exit_code"];
    let failed = if let Some(s) = exit.as_str() {
        !s.trim().is_empty() && s.trim().parse() != Ok(0.)
    } else {
        !exit.is_null() && exit != false && exit.as_f64() != Some(0.)
    };
    if v["ok"] == false || present(&v["timed_out"]) || failed {
        Some(false)
    } else {
        v["ok"].as_bool()
    }
}

pub fn freshness(v: &Value, live: &Value) -> Option<&'static str> {
    if !present(&v["verified_at"]) {
        return None;
    }
    let fields = ["git_head", "status_fingerprint"];
    if millis(text(&v["verified_at"])).is_none()
        || [v, live]
            .iter()
            .any(|s| !fields.iter().any(|k| present(&s[k])))
    {
        return Some("unknown");
    }
    Some(
        if fields.iter().any(|k| present(&v[k]) && v[k] != live[k]) {
            "stale"
        } else {
            "current"
        },
    )
}

fn bounded(raw: &str, max: usize, kind: &str) -> String {
    let part = excerpt(raw, max, false);
    if part.len() < raw.len() {
        format!("{part}\n... [{kind} truncated]")
    } else {
        part.into()
    }
}

/// Ordered status arrays preserve porcelain order. A missing map is not an empty map.
pub fn delta(before: &Value, after: &Value) -> Value {
    let mut files = Vec::new();
    let mut status = HashMap::new();
    let mut record = |path: &str, flag: &str| {
        if !path.is_empty()
            && status
                .insert(path.to_owned(), format!("{flag} {path}"))
                .is_none()
        {
            files.push(path.to_owned());
        }
    };
    if present(&before["head"]) && present(&after["head"]) && before["head"] != after["head"] {
        for c in list(&after["committed"]) {
            record(text(&c["path"]), text(&c["status"]));
        }
    }
    if before["status"].is_array() && after["status"].is_array() {
        let old: HashMap<_, _> = list(&before["status"])
            .iter()
            .map(|v| (text(&v["path"]), v))
            .collect();
        let mut seen = HashSet::new();
        for c in list(&after["status"]) {
            let path = text(&c["path"]);
            seen.insert(path);
            if old
                .get(path)
                .is_none_or(|v| v["status"] != c["status"] || v["sig"] != c["sig"])
            {
                let flag = text(&c["status"]).trim();
                record(path, if flag.is_empty() { "M" } else { flag });
            }
        }
        for c in list(&before["status"]) {
            let path = text(&c["path"]);
            if !seen.contains(path) {
                record(path, "reverted/cleaned");
            }
        }
    }
    let lines = files
        .iter()
        .map(|p| status[p].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let stat = if present(&before["head"]) && !files.is_empty() {
        text(&after["diff_stat"])
    } else {
        ""
    };
    json!({"baseHead":before["head"],"files":files,
        "statusShort":bounded(&lines,4096,"status list"),
        "diffStat":bounded(stat,4096,"diff --stat")})
}

fn path_of(entry: &Value, root: &str) -> Option<String> {
    let raw = entry.as_str().unwrap_or_else(|| text(&entry["path"]));
    let status = |s: &str| s.bytes().all(|b| b" MADRCU?!".contains(&b)) && !s.trim().is_empty();
    let mut s = raw.strip_prefix("reverted/cleaned ").unwrap_or(raw);
    for n in [2, 1] {
        if s.get(..n).is_some_and(status) && s[n..].starts_with(char::is_whitespace) {
            s = &s[n..];
            break;
        }
    }
    s = s.trim();
    let decoded = serde_json::from_str::<String>(s).ok();
    let s = decoded.as_deref().unwrap_or_else(|| {
        s.split_once(" -> ")
            .map_or(s, |(_, v)| v)
            .trim()
            .trim_matches(['\'', '"'])
    });
    let path = s.replace('\\', "/");
    let mut p = path.strip_prefix("./").unwrap_or(&path);
    if !root.is_empty() {
        let root = root.replace('\\', "/");
        p = p
            .strip_prefix(&format!("{}/", root.trim_end_matches('/')))
            .unwrap_or(p);
    }
    if p.is_empty()
        || p.starts_with("..")
        || p.starts_with('/')
        || p.get(1..3) == Some(":/")
        || p.contains('\0')
        || p.split('/').any(|part| part == "..")
    {
        None
    } else {
        Some(p.to_owned())
    }
}

/// Normalized delta paths, including only metadata from the current execution.
pub fn paths(row: &Value, workspace: Option<&str>) -> Vec<String> {
    let j = &row["job"];
    let mut files = Vec::new();
    let mut seen = HashSet::new();
    let progress = current(j, &row["progress"]);
    for item in list(&j["workspace_delta"])
        .iter()
        .chain(list(&current(j, &row["final"])["workspace_delta"]))
        .chain(if workspace.is_some() {
            list(&progress["touched_files"])
        } else {
            &[]
        })
    {
        if let Some(path) = path_of(item, workspace.unwrap_or_default())
            && seen.insert(path.clone())
        {
            files.push(path);
            if workspace.is_some() && files.len() >= 50 {
                break;
            }
        }
    }
    files
}

fn stats(diff: &str) -> (Vec<Value>, Value) {
    let mut entries = Vec::<Value>::new();
    let mut index = HashMap::new();
    let mut pos = None;
    let mut totals = json!({"added":0,"removed":0});
    for line in diff.lines() {
        if let Some((_, path)) = line
            .strip_prefix("diff --git a/")
            .and_then(|s| s.split_once(" b/"))
        {
            pos = Some(*index.entry(path).or_insert_with(|| {
                entries.push(json!({"path":path,"added":0,"removed":0}));
                entries.len() - 1
            }));
        } else if let Some(i) = pos {
            let key = if line.starts_with('+') && !line.starts_with("+++") {
                "added"
            } else if line.starts_with('-') && !line.starts_with("---") {
                "removed"
            } else {
                continue;
            };
            for v in [&mut totals, &mut entries[i]] {
                v[key] = json!(v[key].as_u64().unwrap() + 1);
            }
        }
    }
    totals["files"] = json!(entries.len());
    (entries, totals)
}

fn branch_base(f: &Value) -> Option<(&str, &Value)> {
    let origin = text(&f["origin_head"]).trim_start_matches("refs/remotes/");
    for name in [origin, "origin/main", "origin/master", "main", "master"] {
        let r = &f["refs"][name];
        if !name.is_empty()
            && present(&r["head"])
            && present(&r["merge_base"])
            && (name.starts_with("origin/") || r["head"] != f["head"])
        {
            return Some((name, &r["merge_base"]));
        }
    }
    None
}

const MAX_DIFF: usize = 64 * 1024;

/// Each mode consumes its own Git probe. Never substitute a live diff for a missing range.
pub fn diff(row: &Value, f: &Value, mode: &str) -> Value {
    let j = &row["job"];
    let base = &j["base_head"];
    let end = &j["end_head"];
    let exists = |v: &Value| list(&f["commits"]).contains(v) || v == &f["head"];
    let mut out = json!({"ok":true,"workspace":f["workspace"],"job_id":j["id"],
        "branch":first(&[&j["branch"],&f["branch"]]),"is_git":f["is_git"]==true,
        "base_head":base,"end_head":end});
    let mut files = vec![];
    let mut reason = "";
    let mode = match mode.trim() {
        "turn" => {
            out["diff_scope"] = json!("turn_commit_range");
            let shared = !present(&j["worktree_path"]);
            out["shared_workspace"] = json!(shared);
            out["attribution"] = json!(if shared {
                "shared_workspace_range"
            } else {
                "isolated_worktree"
            });
            if text(base).trim().is_empty() || text(end).trim().is_empty() {
                reason = "missing_commit_range";
            } else if !exists(base) || !exists(end) {
                reason = "commit_not_found";
            } else if base == end {
                reason = "no_commits_in_turn";
            }
            if !reason.is_empty() {
                out["branch"] = j["branch"].clone();
            }
            "turn"
        }
        "branch" => {
            out["diff_scope"] = json!("branch_vs_merge_base");
            let found = branch_base(f);
            if found.is_none() {
                reason = "no_base_branch";
            }
            out["base_ref"] = json!(found.map(|(name, _)| name));
            out["base_head"] = json!(found.map(|(_, sha)| sha));
            out["merge_base"] = out["base_head"].clone();
            "branch"
        }
        _ => {
            files = paths(row, Some(text(first(&[&f["root"], &f["workspace"]]))));
            out["diff_scope"] = json!("workspace_vs_base");
            out["is_git"] = json!(present(&f["head"]));
            if !present(&f["head"]) || !exists(base) {
                out["base_head"] = f["head"].clone();
            }
            "workspace"
        }
    };
    let available = reason.is_empty() && present(&out["base_head"]);
    let mut patch = if available && (mode != "workspace" || !files.is_empty()) {
        bounded(text(&f[format!("{mode}_diff")]), MAX_DIFF, "diff")
    } else {
        String::new()
    };
    let mut truncated = patch.contains("... [diff truncated]");
    if available && mode != "turn" && !truncated {
        let mut covered: HashSet<_> = stats(&patch)
            .0
            .iter()
            .map(|s| text(&s["path"]).to_owned())
            .collect();
        let mut untracked: Vec<_> = list(&f["untracked"]).iter().collect();
        if mode == "workspace" {
            untracked.sort_by_key(|v| files.iter().position(|p| v["path"] == *p));
        }
        for file in untracked {
            let path = text(&file["path"]);
            if path_of(&file["path"], "").as_deref() != Some(path)
                || !covered.insert(path.to_owned())
                || (mode == "workspace" && !files.iter().any(|p| p == path))
            {
                continue;
            }
            let remain = MAX_DIFF.saturating_sub(patch.len());
            if remain < 256 {
                truncated = true;
                break;
            }
            let Some(body) = file["text"].as_str() else {
                continue;
            };
            if file["regular"] == false || body.contains('\0') || body.len() > 16384 {
                continue;
            }
            let n = body.lines().count();
            let lines = body
                .lines()
                .map(|s| format!("+{s}"))
                .collect::<Vec<_>>()
                .join("\n");
            let chunk = format!(
                "diff --git a/{path} b/{path}\nnew file\n--- /dev/null\n\
                +++ b/{path}\n@@ -0,0 +1,{n} @@\n{lines}"
            );
            if !patch.is_empty() {
                patch.push('\n');
            }
            let part = excerpt(&chunk, remain, false);
            patch.push_str(part);
            if part.len() < chunk.len() {
                truncated = true;
                break;
            }
        }
    }
    let (stats, totals) = stats(&patch);
    if mode != "workspace" {
        files = stats.iter().map(|s| text(&s["path"]).to_owned()).collect();
    }
    if !reason.is_empty() {
        out["unavailable_reason"] = json!(reason);
    }
    out["diff_mode"] = json!(mode);
    out["files"] = json!(files);
    out["file_stats"] = Value::Array(stats);
    out["totals"] = totals;
    out["diff"] = Value::String(patch);
    out["truncated"] = json!(truncated);
    out
}

fn scrub(v: &mut Value, count: &mut usize) {
    match v {
        Value::String(s) => *s = redact(s, count),
        Value::Array(a) => a.iter_mut().for_each(|v| scrub(v, count)),
        Value::Object(o) => o.values_mut().for_each(|v| scrub(v, count)),
        _ => {}
    }
}

fn status(row: &Value) -> &str {
    text(first(&[
        &row["inspection"]["status"],
        &row["job"]["status"],
    ]))
}

fn turn(row: &Value) -> Value {
    let j = &row["job"];
    let mut out = pick(
        j,
        "id target model effort started_at finished_at branch worktree_branch \
        worktree_name continued_from restarted_from handed_off_from",
    );
    if !present(&out["worktree_name"]) && present(&j["worktree_path"]) {
        out["worktree_name"] = json!(
            text(first(&[&j["worktree_branch"], &j["worktree_path"]]))
                .rsplit(['\\', '/'])
                .next()
        );
    }
    out["status"] = json!(status(row));
    out["prompt"] = json!(
        row["spec"]["prompt"]
            .as_str()
            .unwrap_or_else(|| text(&j["prompt"]))
    );
    out["reply"] = json!(strip_footer(
        result(row, status(row)).unwrap_or_default(),
        true
    ));
    out["files"] = json!(paths(row, None));
    let v = current(j, &j["verification"]);
    if v.is_object() {
        out["verification"] = pick(v, "ok timed_out command");
    }
    out
}

/// Input rows must already be scoped to a single authorized family. Never export arbitrary
/// job/spec fields, private artifact locations, raw callbacks, or verification output.
pub fn export_evidence(rows: &[Value], id: &str, thread: bool) -> Value {
    let mut seen = HashSet::new();
    let rows: Vec<_> = rows
        .iter()
        .filter(|r| seen.insert(text(&r["job"]["id"])))
        .collect();
    let Some(i) = rows.iter().position(|r| r["job"]["id"] == id) else {
        return json!({"ok":false,"error":format!("Job \"{}\" not found.",clean(id))});
    };
    let jobs: Vec<_> = rows.iter().map(|r| &r["job"]).collect();
    let flow = jobs[i]["target"] == "flow";
    let mut indices = if thread && !flow {
        threads::components(&jobs)
            .into_iter()
            .find(|g| g.contains(&i))
            .unwrap()
    } else {
        vec![i]
    };
    indices.sort_by_key(|&k| text(&jobs[k]["started_at"]));
    let turns: Vec<_> = indices.iter().map(|&k| turn(rows[k])).collect();
    let mut out = json!({"ok":true,"job_id":id,"kind":if flow{"flow"}else{"thread"},
        "turn_count":turns.len(),"filename":format!("braid-debrief-{id}.md"),"turns":turns});
    if flow {
        let ids = threads::children(&jobs, jobs[i]);
        let mut files = Vec::new();
        let mut checks = Vec::new();
        if present(&jobs[i]["workflow"]) {
            for row in rows.iter().filter(|r| ids.contains(&text(&r["job"]["id"]))) {
                for file in paths(row, None) {
                    if !files.contains(&file) {
                        files.push(file);
                    }
                }
                checks.push(pick(&turn(row), "id verification"));
            }
        }
        let stages: Vec<_> = list(&jobs[i]["workflow"]["stages"])
            .iter()
            .map(|s| pick(s, "key title phase"))
            .collect();
        out["flow"] = json!({
            "name":first(&[&jobs[i]["flow_name"],&jobs[i]["model"],&jobs[i]["id"]]),
            "stages":stages,"trace":rows[i]["trace"],"files":files,"checks":checks});
        out["turns"][0].as_object_mut().unwrap().remove("files");
        out["turns"][0]
            .as_object_mut()
            .unwrap()
            .remove("verification");
    }
    let mut count = 0;
    scrub(&mut out, &mut count);
    if flow {
        let prompt = text(&out["turns"][0]["prompt"]);
        if prompt.encode_utf16().count() > 2000 {
            let part: Vec<_> = prompt.encode_utf16().take(2000).collect();
            out["turns"][0]["prompt"] = json!(format!(
                "{}\n[Prompt excerpt truncated]",
                String::from_utf16_lossy(&part)
            ));
        }
    }
    out["redacted_matches"] = json!(count);
    out["redacted_count"] = json!(count);
    out
}

fn verify_line(j: &Value, v: &Value) -> String {
    let cmd = clip(
        &clean(text(first(&[&v["command"], &j["verify_cmd"]])).trim()),
        120,
    );
    if !present(v) {
        return if cmd.is_empty() {
            "NOT RUN (not configured)".into()
        } else {
            format!("NOT RUN — {cmd}")
        };
    }
    let mut line = if v["ok"] == true {
        "PASS"
    } else if v["timed_out"] == true {
        "FAIL (timeout)"
    } else {
        "FAIL"
    }
    .to_owned();
    if !cmd.is_empty() {
        line.push_str(&format!(" — {cmd}"));
    }
    if v["timed_out"] != true && !v["exit_code"].is_null() {
        line.push_str(&format!(" (exit {})", v["exit_code"]));
    }
    line
}

fn file_lines(files: &[String], budget: usize) -> String {
    let mut lines = String::new();
    for (i, file) in files.iter().enumerate() {
        let left = files.len() - i - 1;
        let suffix = if left > 0 {
            format!("\n(+{left} more)")
        } else {
            String::new()
        };
        let line = format!("{}{file}", if i > 0 { "\n" } else { "" });
        if lines.len() + line.len() + suffix.len() > budget {
            let mark = format!("(+{} more)", left + 1);
            if !lines.is_empty() {
                lines.push('\n');
            }
            if lines.len() + mark.len() <= budget {
                lines.push_str(&mark);
            }
            break;
        }
        lines.push_str(&line);
    }
    lines
}

/// The mandatory handoff block participates in the UTF-8 budget, unlike Markdown layout.
pub fn handoff(row: &Value, limit: usize) -> Value {
    let limit = if limit == 0 { 2048 } else { limit };
    let j = &row["job"];
    let field = |key: &str, default: &str, n| {
        clip(
            &clean(j[key].as_str().filter(|s| !s.is_empty()).unwrap_or(default)),
            n,
        )
    };
    let id = field("id", "unknown", 120);
    let target = field("target", "unknown", 40);
    let model = field("model", "default", 80);
    let effort = field("effort", "default", 40);
    let status = status(row);
    let header = format!("# Handoff Summary: {id}");
    let mut required = vec![
        header,
        format!("Target: {target} · Model: {model} · Effort: {effort} · Status: {status}"),
    ];
    let mut placement = vec![];
    for (key, fallback, label) in [
        ("branch", "worktree_branch", "Branch"),
        ("worktree_name", "worktree_path", "Worktree"),
    ] {
        let value = text(first(&[&j[key], &j[fallback]])).trim();
        if !value.is_empty() {
            placement.push(format!("{label}: {}", clip(&clean(value), 100)));
        }
    }
    if !placement.is_empty() {
        required.push(placement.join(" · "));
    }
    let v = current(j, &j["verification"]);
    let check = format!("Verification: {}", verify_line(j, v));
    required.push(check.clone());
    let mut risks = Vec::new();
    for (key, label, n) in [
        ("reason", "reason", 100),
        ("failure_certainty", "certainty", 60),
    ] {
        let value = text(&j[key]).trim();
        if !value.is_empty() {
            risks.push(format!("{label}={}", clip(&clean(value), n)));
        }
    }
    if present(&j["warnings"]) {
        risks.push("warnings=yes".into());
    }
    if !present(v) {
        risks.push("verification not run".into());
    } else if v["ok"] != true {
        risks.push("verification failed".into());
    }
    if text(&j["reason"]).trim().is_empty()
        && matches!(status, "error" | "crashed" | "attention" | "canceled")
    {
        risks.push(format!("status={status}"));
    }
    let risk = format!("Risks: {}", risks.join("; "));
    if !risks.is_empty() {
        required.push(risk.clone());
    }
    let next = format!("Next: braid continue --id {id} | braid handoff {id} --to <target>");
    let raw = text(first(&[
        &row["spec"]["prompt"],
        &j["prompt_preview"],
        &j["prompt"],
    ]));
    let goal = clean(&plain(&clean(split_prompt(raw).0)));
    let reply = clean(strip_footer(result(row, status).unwrap_or_default(), true));
    let conclusion = clean(&plain(&reply.chars().take(65536).collect::<String>()));
    let mut seen = HashSet::new();
    let files: Vec<_> = paths(row, None)
        .iter()
        .map(|p| clean(p).replace(['\n', '\r', '\t'], " "))
        .filter(|p| seen.insert(p.clone()))
        .map(|p| format!("- {}", clip(&p, 120)))
        .collect();
    let lengths = [goal.len(), conclusion.len(), files.join("\n").len()];
    let mut caps = lengths.map(|n| n.min(2000));
    let summary = loop {
        let mut lines = required.clone();
        let goal = clip(&goal, caps[0]);
        let conclusion = clip(&conclusion, caps[1]);
        if !goal.is_empty() {
            lines.push(format!("Goal: {goal}"));
        }
        let shown = file_lines(&files, caps[2]);
        if !shown.is_empty() {
            lines.push(format!("Changed files ({}):\n{shown}", files.len()));
        }
        if !conclusion.is_empty() {
            lines.push(format!("Conclusion: {conclusion}"));
        }
        lines.push(next.clone());
        let body = clean(&lines.join("\n"));
        if body.len() <= limit {
            break body;
        }
        let i = (0..3).rev().max_by_key(|&i| caps[i]).unwrap();
        if caps[i] == 0 {
            let mut lines = vec![format!("# Handoff Summary: {}", clip(&id, 80)), check];
            if !risks.is_empty() {
                lines.push(risk);
            }
            lines.push(next);
            return packet(clip(&lines.join("\n"), limit), true);
        }
        caps[i] /= 2;
    };
    packet(summary, caps != lengths)
}

fn packet(summary: String, truncated: bool) -> Value {
    json!({"ok":true,"bytes":summary.len(),"summary":summary,"truncated":truncated})
}
