use super::{
    WaitOptions, WaitOutcome,
    budget::trim,
    error, job_exit_code, now, text,
    wait::{Entry, artifact, facts, remaining, wake},
};
use crate::{ErrorCategory, observation, reader::state, store::StoreResult};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    time::Instant,
};

#[allow(
    clippy::duplicate_mod,
    reason = "observation's disk timestamp parser is private"
)]
#[expect(dead_code, reason = "only epoch and seconds are needed here")]
#[path = "../observation/time.rs"]
mod time;

pub fn unique_wait_ids<'a>(ids: &[&'a str]) -> Vec<&'a str> {
    let mut seen = HashSet::new();
    ids.iter()
        .map(|s| trim(s))
        .filter(|s| !s.is_empty() && seen.insert(*s))
        .collect()
}

pub fn batch_exit_code<'a>(statuses: impl IntoIterator<Item = &'a str>) -> u8 {
    // Strictly greater: keep the first on a tie (including running and unknown).
    let mut worst = (0, 0);
    for status in statuses {
        let code = job_exit_code(status);
        let rank = match code {
            0 => 0,
            5 => 1,
            4 => 2,
            3 => 3,
            _ => 4,
        };
        if rank > worst.0 {
            worst = (rank, code);
        }
    }
    worst.1
}

fn decision(id: &Value, mut value: Value) -> Value {
    // wait_early_exit has already applied the character caps. Re-bound by UTF-8 bytes.
    value.as_object_mut().unwrap().remove("truncated");
    value["job_id"] = id.clone();
    let clip = |v: &mut Value, n| {
        let s = text(v);
        if s.len() > n {
            *v = s[..s.floor_char_boundary(n)].into();
            true
        } else {
            false
        }
    };
    let mut clipped = clip(&mut value["summary"], 300);
    value["summary"] = text(&value["summary"]).trim().into();
    for option in value["options"].as_array_mut().unwrap() {
        clipped |= clip(option, 160);
    }
    if clipped {
        value["truncated"] = true.into();
    }
    value
}

fn trigger(entries: &[Entry], fail_fast: bool, f: &Value) -> Option<Value> {
    let mut ids = vec![];
    for entry in entries
        .iter()
        .filter(|e| e.job["workflow"]["phase"] == "waiting_approval")
    {
        ids.push(&entry.job["id"]);
    }
    let waiting = !ids.is_empty();
    for entry in entries.iter().filter(|e| {
        e.job["status"] == "attention" && e.job["workflow"]["phase"] != "waiting_approval"
    }) {
        ids.push(&entry.job["id"]);
    }
    if !ids.is_empty() {
        return Some(
            json!({"reason":if waiting {"waiting_approval"} else {"attention"},"exitCode":5,"triggerIds":ids}),
        );
    }
    // JS fail-fast is a separate branch, even when no hard failure has occurred.
    if fail_fast {
        ids.extend(
            entries
                .iter()
                .filter(|e| matches!(text(&e.job["status"]), "error" | "crashed"))
                .map(|e| &e.job["id"]),
        );
        return (!ids.is_empty())
            .then(|| json!({"reason":"fail_fast","exitCode":3,"triggerIds":ids}));
    }
    let mut reason = None;
    let mut decisions = vec![];
    for entry in entries
        .iter()
        .filter(|e| e.job["status"] == "running" && !e.snapshot.is_null())
    {
        let hit = observation::wait_early_exit(&entry.job, &entry.snapshot, f);
        if hit.is_null() {
            continue;
        }
        ids.push(&entry.job["id"]);
        reason.get_or_insert_with(|| hit["reason"].clone());
        if decisions.len() < 3 && hit["decision"].is_object() {
            decisions.push(decision(&entry.job["id"], hit["decision"].clone()));
        }
    }
    reason.map(|r| json!({"reason":r,"exitCode":5,"triggerIds":ids,"decisions":decisions}))
}

fn summarize(entry: &Entry, at: &str) -> Value {
    let j = &entry.job;
    let monitor = observation::job_status(j, &json!({"worker_check":j["worker_check"]}), false);
    let mut row = json!({"job_id":j["id"],"target":j["target"],"readonly":j["readonly"]==true,
        "status":j["status"],"started_at":j["started_at"],"execution_seq":monitor["execution_seq"],
        "worker_started_at":j["worker_started_at"]});
    for key in ["worker_check", "cancel_requested_at"] {
        if !j[key].is_null() {
            row[key] = j[key].clone();
        }
    }
    if j["worker_check"]["state"] == "unknown" {
        row["next_step"] = monitor["next_step"].clone();
    }
    if !monitor["delivery"].is_null() {
        row["delivery"] = monitor["delivery"].clone();
    }
    if j["status"] == "running" {
        for key in ["phase", "last_event_at", "last_progress_at"] {
            row[key] = entry.snapshot[key].clone();
        }
    } else {
        row["finished_at"] = j["finished_at"].clone();
        if row["finished_at"].is_null()
            && let Some(file) = j["result_file"].as_str()
        {
            row["finished_at"] = artifact(j, &Path::new(file).with_added_extension("status.json"))
                ["finished_at"]
                .take();
        }
    }
    let end = time::epoch(&row["finished_at"])
        .filter(|&n| n != 0)
        .or_else(|| time::epoch(&at.into()));
    row["elapsed_seconds"] = end
        .zip(time::epoch(&j["started_at"]))
        .map_or(0, |(e, s)| time::seconds(e - s))
        .into();
    row
}

fn excerpt(value: &Value, limit: usize) -> &str {
    let s = text(value);
    let mut n = s.floor_char_boundary(limit - 2);
    while serde_json::to_vec(&s[..n]).unwrap().len() > limit {
        n = s.floor_char_boundary(n - 1);
    }
    &s[..n]
}

// Keep one byte for the NDJSON newline. Shrink by the exact encoded sizes, not char counts.
const LIMIT: usize = 8192;
fn trim_list(out: &mut Value, key: &str) {
    let mut bytes = out.to_string().len();
    if bytes < LIMIT {
        return;
    }
    let items = out[key].as_array_mut().unwrap();
    let mut omitted = 0;
    while bytes >= LIMIT && !items.is_empty() {
        let item = items.pop().unwrap();
        bytes -= item.to_string().len() + usize::from(!items.is_empty());
        omitted += 1_usize;
        if key == "jobs" {
            if omitted == 1 {
                bytes += r#","jobs_omitted":"#.len();
            }
            if omitted == 1 || omitted.ilog10() != (omitted - 1).ilog10() {
                bytes += 1;
            }
        }
    }
    if key == "jobs" && omitted > 0 {
        out["jobs_omitted"] = omitted.into();
    }
}

fn bound(mut out: Value) -> Value {
    if out.to_string().len() < LIMIT {
        return out;
    }
    out["truncated"] = true.into();
    out.as_object_mut().unwrap().remove("pending_decisions");
    for j in out["jobs"].as_array_mut().unwrap() {
        *j = json!({"job_id":excerpt(&j["job_id"],128),"target":excerpt(&j["target"],32),"status":j["status"]});
    }
    if out.to_string().len() < LIMIT {
        return out;
    }
    out.as_object_mut().unwrap().remove("hint");
    trim_list(&mut out, "jobs");
    if out.to_string().len() < LIMIT {
        return out;
    }
    out["completed_count"] = out["completed_ids"].as_array().unwrap().len().into();
    out["pending_count"] = out["pending_ids"].as_array().unwrap().len().into();
    trim_list(&mut out, "completed_ids");
    trim_list(&mut out, "pending_ids");
    if out.to_string().len() < LIMIT {
        return out;
    }
    json!({"status":out["status"],"completed_ids":[],"pending_ids":[],"completed_count":out["completed_count"],"pending_count":out["pending_count"],"truncated":true})
}

fn summary(entries: &[Entry], early: Option<&Value>, at: &str) -> Value {
    let mut pending = vec![];
    let mut completed = vec![];
    for e in entries {
        let ids = if e.job["status"] == "running" {
            &mut pending
        } else {
            &mut completed
        };
        ids.push(text(&e.job["id"]));
    }
    let n = pending.len();
    let jobs: Vec<_> = entries.iter().map(|e| summarize(e, at)).collect();
    let mut out = json!({"status":"running","observed_at":at,"completed_ids":completed,"pending_ids":pending,"jobs":jobs});
    if let Some(hit) = early {
        let reason = text(&hit["reason"]);
        let failed = reason == "fail_fast";
        out["status"] = if failed { "error" } else { "attention" }.into();
        out["early_exit"] = true.into();
        out["early_exit_reason"] = reason.into();
        out["trigger_job_ids"] = hit["triggerIds"].clone();
        if hit["decisions"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
        {
            out["pending_decisions"] = hit["decisions"].clone();
        }
        let ids = hit["triggerIds"]
            .as_array()
            .unwrap()
            .iter()
            .map(text)
            .collect::<Vec<_>>()
            .join(", ");
        let action = if failed {
            "Inspect failed job(s)"
        } else {
            "Handle the trigger job(s) first"
        };
        out["hint"] = format!("Early exit on {reason} ({ids}); {n} job(s) still running. {action}, or run `braid wait {}` to wait only on remaining running jobs.",pending.join(" ")).into();
    } else {
        out["hint"] = format!("Still waiting on {n}/{} job(s). Re-run `braid wait` with the same IDs (or `braid observe <id>` for details).",entries.len()).into();
    }
    bound(out)
}

/// Directories are trusted family trajectories in lookup order. Pin each ID on first read.
pub fn batch_wait(
    dirs: &[&Path],
    ids: &[&str],
    opts: &WaitOptions<'_>,
) -> StoreResult<WaitOutcome> {
    let ids = unique_wait_ids(ids);
    if ids.is_empty() {
        return Err(error(ErrorCategory::InvalidInput));
    }
    let mut roots = vec![None; ids.len()];
    let start = Instant::now();
    loop {
        let at = now();
        let mut states = HashMap::new();
        let mut entries = vec![];
        for (id, root) in ids.iter().zip(&mut roots) {
            for dir in dirs
                .iter()
                .copied()
                .filter(|d| root.is_none_or(|r| r == *d))
            {
                if let std::collections::hash_map::Entry::Vacant(slot) = states.entry(dir) {
                    slot.insert(state::load_state(dir)?);
                }
                if let Some(job) = states[dir]["jobs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|j| j["id"] == *id)
                {
                    *root = Some(dir);
                    entries.push(Entry::read(job.clone(), &at)?);
                    break;
                }
            }
            if entries.last().is_none_or(|e| e.job["id"] != *id) {
                return Err(error(ErrorCategory::NotFound));
            }
        }
        let running = entries.iter().any(|e| e.job["status"] == "running");
        let early = if running {
            let mut f = facts(&at, opts);
            f["owns_worker"] = false.into();
            trigger(&entries, opts.fail_fast, &f)
        } else {
            None
        };
        let left = remaining(start, opts);
        if !running || early.is_some() || left.is_zero() {
            let exit_code = if let Some(hit) = &early {
                hit["exitCode"].as_u64().unwrap() as u8
            } else if running {
                2
            } else {
                batch_exit_code(entries.iter().map(|e| text(&e.job["status"])))
            };
            return Ok(WaitOutcome {
                exit_code,
                summary: running.then(|| summary(&entries, early.as_ref(), &at)),
                early_exit: early,
                jobs: entries.into_iter().map(|e| e.job).collect(),
                cancellation: None,
            });
        }
        wake(opts, left);
    }
}
