//! Billed ledger and reference prices intentionally have different accounting rules.
use super::{first, list, millis, pick, present, text};
use serde_json::{Value, json};
use std::collections::HashSet;

const INPUT: &str = "input_tokens inputTokens prompt_tokens";
const OUTPUT: &str = "output_tokens outputTokens completion_tokens";
const CACHE: &str =
    "cached_input_tokens cached_tokens cache_read_input_tokens cachedTokens cacheReadTokens";
const READ: &str = "cache_read_input_tokens cacheReadInputTokens";
const WRITE: &str = "cache_creation_input_tokens cacheCreationInputTokens";

fn number(u: &Value, keys: &str) -> Option<f64> {
    keys.split_whitespace()
        .filter_map(|k| u[k].as_f64())
        .find(|&n| n >= 0.)
}

fn num(n: f64) -> Value {
    if n.fract() == 0. && n.abs() <= crate::MAX_JS_SAFE_INTEGER as f64 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

// JS Number.toFixed(6) breaks ties away from zero, before converting back to a number.
fn money(n: f64) -> Value {
    let scaled = n * 1_000_000.;
    let rounded = if scaled.fract() == 0.5 && n.mul_add(1_000_000., -scaled) < 0. {
        scaled.floor()
    } else {
        scaled.round()
    };
    num(rounded / 1_000_000.)
}

fn additive(target: &str) -> bool {
    matches!(target, "claude" | "agy" | "dsh" | "grok")
}

fn counts(u: &Value) -> (f64, f64) {
    (
        number(u, INPUT)
            .or_else(|| number(u, "input"))
            .unwrap_or_default(),
        number(u, OUTPUT)
            .or_else(|| number(u, "output"))
            .unwrap_or_default(),
    )
}

pub fn normalize(job: &Value) -> Value {
    let u = &job["usage"];
    let (input, output) = counts(u);
    let cached = number(u, CACHE).unwrap_or_default();
    let cost = [&job["native"], job, u]
        .iter()
        .find_map(|v| number(v, "total_cost_usd"))
        .unwrap_or_default();
    let separate = !u["input_includes_cache"]
        .as_bool()
        .unwrap_or_else(|| !additive(text(&job["target"])));
    json!({"has_usage":present(u)||cost>0.,"input_tokens":num(input),"output_tokens":num(output),
        "cached_tokens":num(cached),"total_tokens":num(input+output+if separate {cached}else{0.}),
        "cost_usd":num(cost)})
}

fn totals() -> Value {
    json!({"jobs":0,"input_tokens":0,"output_tokens":0,"cached_tokens":0,
        "total_tokens":0,"cost_usd":0})
}

fn add(bucket: &mut Value, norm: &Value) {
    for (k, v) in bucket.as_object_mut().unwrap() {
        let n = v.as_f64().unwrap() + norm[k].as_f64().unwrap_or(1.);
        *v = if k == "cost_usd" { money(n) } else { num(n) };
    }
}

/// `workspace` on each record is its already resolved family, not a cwd fallback.
pub fn ledger(
    jobs: &[Value],
    workspace: Option<&str>,
    all: bool,
    days: Option<f64>,
    now: &str,
) -> Value {
    let days = days.unwrap_or(30.);
    let window = (days.is_finite() && days > 0.).then_some(days);
    let cutoff = window.map_or(0., |d| {
        millis(now).unwrap_or_default() as f64 - d * 86_400_000.
    });
    let mut total = totals();
    let mut by_target = serde_json::Map::new();
    let mut seen = HashSet::new();
    for job in jobs {
        if !all && workspace.is_none_or(|w| w.is_empty() || job["workspace"] != w) {
            continue;
        }
        let id = text(&job["id"]);
        if id.is_empty() || !seen.insert(id) {
            continue;
        }
        let stamp = millis(text(first(&[&job["finished_at"], &job["started_at"]]))).unwrap_or(0);
        if cutoff != 0. && stamp != 0 && (stamp as f64) < cutoff {
            continue;
        }
        let norm = normalize(job);
        let target = job["target"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown");
        add(&mut total, &norm);
        add(by_target.entry(target).or_insert_with(totals), &norm);
    }
    json!({"ok":true,"scope":if all {"all"} else {"workspace"},"window_days":window.map(num),
        "totals":total,"by_target":by_target})
}

// USD per million uncached input, cache reads and output, in pricing.mjs precedence order.
fn rates(target: &str, name: &str) -> Option<(f64, f64, f64)> {
    let any = |keys: &str| keys.split_whitespace().any(|k| name.contains(k));
    let claude = || {
        if any("opus") {
            Some((15., 1.5, 75.))
        } else if any("haiku") {
            Some((0.8, 0.08, 4.))
        } else if any("sonnet") {
            Some((3., 0.3, 15.))
        } else {
            None
        }
    };
    let gemini = || {
        if any("hydrogen flash") {
            Some((0.3, 0.075, 2.5))
        } else if any("neon carbon argon pro 3. 2.5") {
            Some((1.25, 0.31, 10.))
        } else {
            None
        }
    };
    let grok = || {
        if any("fast mini") {
            Some((0.3, 0.075, 0.5))
        } else if any("grok build") {
            Some((3., 0.75, 15.))
        } else {
            None
        }
    };
    if any("claude") {
        return claude();
    }
    if any("gemini") {
        return gemini();
    }
    let openai = any("gpt codex")
        || name
            .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
            .any(|s| matches!(s, "o3" | "o4"));
    if openai || any("astra sol terra luna") {
        let small = if openai {
            any("mini nano luna")
        } else {
            !any("astra sol terra")
        };
        return Some(if small {
            (0.4, 0.1, 1.6)
        } else {
            (2.5, 0.625, 10.)
        });
    }
    if any("grok") {
        return grok();
    }
    if any("deepseek v4 v3 flash chat r1 reasoner") || target == "dsh" {
        return Some(if any("pro r1 reasoner") {
            (0.55, 0.14, 2.19)
        } else {
            (0.27, 0.07, 1.1)
        });
    }
    match target {
        "claude" => claude(),
        "agy" => gemini(),
        "grok" => grok(),
        _ => None,
    }
}

pub fn estimate(job: &Value) -> Value {
    let native = &job["native"]["total_cost_usd"];
    if native.as_f64().is_some_and(|n| n > 0.) {
        return json!({"cost_kind":"native","cost_usd":native});
    }
    let u = &job["usage"];
    let target = text(&job["target"]).to_ascii_lowercase();
    let (input, output) = counts(u);
    let cached = number(u, READ)
        .or_else(|| number(u, CACHE))
        .unwrap_or_default();
    let write = number(u, WRITE).unwrap_or_default();
    let includes = u["input_includes_cache"].as_bool().unwrap_or_else(|| {
        u["cached_input_tokens"].is_number() || matches!(target.as_str(), "codex" | "openai")
    });
    let uncached = if includes {
        (input - cached).max(0.)
    } else {
        input + write
    };
    if input + output + cached + write > 0.
        && let Some((a, b, c)) = rates(&target, &text(&job["model"]).to_ascii_lowercase())
    {
        return json!({"cost_kind":"estimated",
            "cost_usd":money((uncached*a+cached*b+output*c)/1_000_000.)});
    }
    json!({"cost_kind":null,"cost_usd":null})
}

fn context_limit(target: &str, model: &str) -> f64 {
    let m = model.to_ascii_lowercase();
    for part in m.split('[').skip(1) {
        if let Some((size, _)) = part.split_once(']')
            && let Some(n) = size.strip_suffix(['k', 'm'])
            && let Ok(n) = n.parse::<u64>()
            && n > 0
        {
            return n as f64 * if size.ends_with('k') { 1000. } else { 1e6 };
        }
    }
    match target {
        "claude" => 200000.,
        "grok" => 256000.,
        "agy" if m.contains("claude") => 200000.,
        "agy" => 1e6,
        "dsh" if m.contains("deepseek-v4") || m.contains("flash") => 1048576.,
        "dsh" => 128000.,
        "codex"
            if m.contains("gpt-6")
                || m.split_once("gpt-5.").is_some_and(|(_, v)| {
                    let digits = v.bytes().take_while(u8::is_ascii_digit).count();
                    digits >= 2 || v.starts_with(['4', '5', '6', '7', '8', '9'])
                }) =>
        {
            400000.
        }
        "codex"
            if m.contains("gpt-5")
                || m.strip_prefix('o')
                    .is_some_and(|v| v.starts_with(|c: char| c.is_ascii_digit())) =>
        {
            272000.
        }
        "codex" => 200000.,
        _ => 0.,
    }
}

fn pct(part: f64, total: f64) -> Value {
    if total > 0. {
        num(((part / total * 1000.).round() / 10.).min(100.))
    } else {
        Value::Null
    }
}

fn cache_stats(target: &str, u: &Value) -> (Value, f64) {
    let input = number(u, INPUT);
    let output = number(u, OUTPUT).unwrap_or_default();
    let generic = number(u, CACHE).unwrap_or_default();
    let read = number(u, READ);
    let write = number(u, WRITE);
    let total = number(u, "total_tokens totalTokens");
    let cached = if write.is_some() || (target == "claude" && read.is_some()) {
        read.unwrap_or_default() + write.unwrap_or_default()
    } else {
        generic
    };
    if input.is_none() && cached == 0. && total.is_none() {
        return (Value::Null, 0.);
    }
    let input = input.unwrap_or_default();
    let used = if additive(target) && u["input_includes_cache"] != true {
        input + if target == "claude" { cached } else { generic }
    } else if input > 0. && generic > input {
        input + generic
    } else {
        input
    };
    let includes = u["input_includes_cache"].as_bool().unwrap_or_else(|| {
        matches!(target, "codex" | "openai")
            || number(
                u,
                "cached_input_tokens cachedInputTokens cache_write_input_tokens",
            )
            .is_some()
    });
    let cached = if includes { cached.min(input) } else { cached };
    let uncached = if includes { input - cached } else { input };
    let hit = read.unwrap_or(generic);
    let stats = json!({"input_tokens":num(input),"output_tokens":num(output),
        "cached_tokens":num(cached),"uncached_tokens":num(uncached),
        "total_tokens":num(uncached+cached+output),"cache_hit_pct":pct(hit,uncached+hit),
        "input_includes_cache":includes});
    (
        stats,
        if used > 0. {
            used
        } else {
            total.unwrap_or_default()
        },
    )
}

fn watermark(target: &str, model: &str, u: &Value, official: &Value, used: f64) -> Value {
    let limit = context_limit(target, model);
    let step = &u["context_usage"];
    let (stats, step_used) = cache_stats(target, step);
    let step_limit = number(u, "context_window_limit")
        .filter(|n| *n > 0.)
        .unwrap_or(limit);
    let (used, limit, mut out) = if let (Some(n), Some(max)) = (
        number(official, "used_tokens"),
        number(official, "limit_tokens"),
    ) && n > 0.
        && max > 0.
    {
        let cached = number(official, "cached_tokens").unwrap_or(0.).min(n);
        let mut out = pick(official, "categories source percent suggest_handoff");
        out["cached_tokens"] = num(cached);
        out["uncached_tokens"] = num(number(official, "uncached_tokens").unwrap_or(n - cached));
        (n, max, out)
    } else if step_used > 0. && step_limit > 0. {
        (
            step_used,
            step_limit,
            pick(&stats, "cached_tokens uncached_tokens"),
        )
    } else if used <= 0.
        || limit <= 0.
        || (target == "codex" && (u["is_cumulative"] == true || used > limit * 1.05))
    {
        return Value::Null;
    } else {
        (used, limit, json!({}))
    };
    out["used_tokens"] = num(used);
    out["limit_tokens"] = num(limit);
    if out["percent"].is_null() {
        out["percent"] = pct(used, limit);
    }
    if out["suggest_handoff"].is_null() {
        out["suggest_handoff"] = json!(used / limit >= 0.8);
    }
    out
}

pub fn telemetry(job: &Value, usage: &Value, native: &Value, timeline: &Value) -> Value {
    let mut u = usage.clone();
    if present(&timeline["usage"]) && !present(&u["context_usage"]) {
        u = timeline["usage"].clone();
        if present(&timeline["context_usage"]) && u.is_object() {
            u["context_usage"] = timeline["context_usage"].clone();
        }
    }
    let target = text(&job["target"]);
    let (mut stats, used) = cache_stats(target, &u);
    if stats.is_object() {
        let mut priced = pick(job, "target model native");
        priced["usage"] = u.clone();
        stats
            .as_object_mut()
            .unwrap()
            .extend(estimate(&priced).as_object().unwrap().clone());
    }
    let data = first(&[native, timeline]);
    let source = if !present(native) && present(timeline) {
        json!("events_jsonl")
    } else {
        native["context_window"]["source"].clone()
    };
    let context = watermark(
        target,
        text(&job["model"]),
        &u,
        &native["context_window"],
        used,
    );
    json!({"usage":u,"usage_stats":stats,"context_window":context,"telemetry":{
        "source":source,"step_metrics":list(&data["step_metrics"]),"timing_ms":data["timing_ms"],
        "speed":data["speed"]}})
}

pub fn thread_usage(turns: &[Value]) -> Value {
    if turns.len() < 2 {
        return Value::Null;
    }
    let mut out = json!({"turns":turns.len()});
    for k in [
        "input_tokens",
        "output_tokens",
        "cached_tokens",
        "uncached_tokens",
        "total_tokens",
        "cost_usd",
        "elapsed_ms",
    ] {
        let mut values = turns
            .iter()
            .filter_map(|t| {
                if k == "elapsed_ms" {
                    t[k].as_f64()
                } else {
                    t["usage_stats"][k].as_f64()
                }
            })
            .peekable();
        out[k] = if k != "cost_usd" {
            num(values.sum())
        } else if values.peek().is_none() {
            Value::Null
        } else {
            money(values.sum())
        };
    }
    out
}

fn version(raw: &str) -> Option<([u64; 3], bool, &str)> {
    let raw = raw.trim().trim_start_matches(['v', 'V']);
    let mut parts = raw.splitn(3, '.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let tail = parts.next()?;
    let end = tail.bytes().take_while(u8::is_ascii_digit).count();
    let patch = tail[..end].parse().ok()?;
    let pre = tail[end..]
        .strip_prefix('-')
        .unwrap_or("")
        .split('+')
        .next()?;
    Some(([major, minor, patch], pre.is_empty(), pre))
}

pub fn update_available(current: &str, latest: &str) -> bool {
    matches!((version(current),version(latest)),(Some(a),Some(b)) if b>a)
}

/// Fixed filesystem/process facts only. Unknown lock ownership is never proof of staleness.
pub fn doctor(f: &Value) -> Value {
    let jobs = list(&f["jobs"]);
    let trees = list(&f["worktrees"]);
    let lock = &f["lock"];
    let pid = lock["owner_pid"]
        .as_u64()
        .filter(|_| lock["present"] == true && lock["symlink"] != true);
    let stale = pid.is_some_and(|n| n > 1) && lock["alive"] == false;
    let count = |s: &str| jobs.iter().filter(|j| j["status"] == s).count();
    let mut advice = Vec::new();
    if stale {
        advice.push("stale_lock");
    }
    if !list(&f["pending_artifacts"]).is_empty() && lock["present"] != true {
        advice.push("review_pending_artifacts");
    }
    if !trees.is_empty() {
        advice.push("review_worktrees_manually");
    }
    if f["can_delete"] == true
        && lock["present"] != true
        && f["has_config"] == false
        && list(&f["extra_files"]).is_empty()
        && jobs.is_empty()
    {
        advice.push("empty_trajectory");
    }
    if f["dead_repo_entries"].as_u64().unwrap_or(0) > 0 {
        advice.push("dead_repo_index");
    }
    json!({"workspace":f["workspace"],"trajectory_bytes":f["trajectory_bytes"],
        "pending_artifacts":list(&f["pending_artifacts"]).len(),"jobs":{"total":jobs.len(),
        "running":count("running"),"crashed":count("crashed"),
        "archived":jobs.iter().filter(|j|present(&j["archived_at"])).count()},
        "state_lock":{"present":lock["present"]==true,"owner_pid":pid,"stale":stale},
        "managed_worktrees":{"total":trees.len(),
        "dirty":trees.iter().filter(|t|t["dirty"]==true).count(),
        "missing":trees.iter().filter(|t|t["exists"]==false).count()},
        "advice":advice,"total_applied":0})
}

pub fn preflight(f: &Value) -> Value {
    let target = text(&f["target_ref"]).trim();
    let git = text(&f["git_version"]).trim_start_matches("git version ");
    let code = f["merge_code"].as_i64();
    let (status, reason) = if text(&f["name"]).trim().is_empty() {
        ("error", "missing_worktree_name")
    } else if f["inside_bucket"] != true {
        ("error", "worktree_outside_managed_bucket")
    } else if f["exists"] != true {
        ("error", "worktree_missing")
    } else if f["registered"] != true {
        ("error", "worktree_not_registered")
    } else if !present(&f["worktree_head"]) {
        ("error", "worktree_head_unresolvable")
    } else if target.starts_with('-') || (!target.is_empty() && !present(&f["target_head"])) {
        ("error", "invalid_target_ref")
    } else if !present(&f["target_head"]) {
        ("unavailable", "detached_head_requires_target_ref")
    } else if version(git).is_none_or(|(v, _, _)| v < [2, 38, 0])
        || code == Some(129)
        || f["unsupported"] == true
    {
        ("unavailable", "git_merge_tree_unsupported")
    } else {
        match code {
            Some(0) => ("clean", ""),
            Some(1) => ("conflict", ""),
            _ => ("error", "merge_tree_failed"),
        }
    };
    let mut out = pick(
        f,
        "name path branch worktree_head target_ref target_head dirty_breakdown",
    );
    out["ok"] = json!(status != "error");
    out["status"] = json!(status);
    out["reason"] = json!((!reason.is_empty()).then_some(reason));
    out["conflicts"] = if status == "conflict" {
        json!(list(&f["conflicts"]))
    } else {
        json!([])
    };
    let files = list(&f["dirty_files"]);
    out["dirty"] = json!(f["dirty"] == true || !files.is_empty());
    out["dirty_count"] = json!(files.len());
    out["dirty_files"] = json!(files);
    out
}
