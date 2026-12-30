//! Automatic retention and explicit, per-trajectory job changes.
use super::{ArtifactReport, Engine, artifacts, caller, encode, id, invalid, load, text};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::{fs, io};

const DAY: i64 = 86_400_000;

// Disk contract: UTC ISO, with optional milliseconds. Unknown dates never expire by age.
fn epoch(value: &Value) -> Option<i64> {
    let s = text(value).trim().strip_suffix('Z')?;
    if !s.is_ascii()
        || !matches!(s.len(), 19 | 23)
        || &s[4..5] != "-"
        || &s[7..8] != "-"
        || &s[10..11] != "T"
        || &s[13..14] != ":"
        || &s[16..17] != ":"
        || (s.len() == 23 && &s[19..20] != ".")
    {
        return None;
    }
    let number = |i: usize, n: usize| {
        let digits = &s[i..i + n];
        digits
            .bytes()
            .all(|b| b.is_ascii_digit())
            .then(|| digits.parse::<i64>().ok())
            .flatten()
    };
    let (year, month, day) = (number(0, 4)?, number(5, 2)?, number(8, 2)?);
    let (h, m, sec) = (number(11, 2)?, number(14, 2)?, number(17, 2)?);
    let ms = if s.len() == 23 { number(20, 3)? } else { 0 };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let months = [
        31,
        28 + i64::from(leap),
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if !(1..=12).contains(&month)
        || day == 0
        || day > months[month as usize - 1]
        || h >= 24
        || m >= 60
        || sec >= 60
    {
        return None;
    }
    let y = year - 1;
    let days = 365 * y + y.div_euclid(4) - y.div_euclid(100) + y.div_euclid(400) - 719162
        + months[..month as usize - 1].iter().sum::<i64>()
        + day
        - 1;
    Some(days * DAY + ((h * 60 + m) * 60 + sec) * 1000 + ms)
}

fn completed(job: &Value) -> i64 {
    epoch(&job["finished_at"])
        .or_else(|| {
            let path = std::path::Path::new(job["result_file"].as_str()?);
            if !path.is_absolute() {
                return None;
            }
            let status = path.with_added_extension("status.json");
            if !fs::symlink_metadata(&status).ok()?.is_file() {
                return None;
            }
            let meta: Value = serde_json::from_slice(&fs::read(status).ok()?).ok()?;
            let seq = |v: &Value| match &v["execution_seq"] {
                Value::Null => Some(1),
                n => n.as_u64().filter(|&n| n > 0),
            };
            if seq(&meta)? != seq(&job["workflow"])? {
                return None;
            }
            epoch(&meta["finished_at"])
        })
        .or_else(|| epoch(&job["started_at"]))
        .unwrap_or(0)
}

pub(super) fn active_flows(jobs: &[Value]) -> HashSet<&str> {
    jobs.iter()
        .filter(|j| {
            matches!(
                text(&j["workflow"]["phase"]),
                "running" | "waiting_approval"
            )
        })
        .map(id)
        .collect()
}

pub(super) fn active(job: &Value, flows: &HashSet<&str>) -> bool {
    !matches!(
        text(&job["status"]),
        "done" | "canceled" | "error" | "crashed" | "attention"
    ) || !matches!(text(&job["workflow"]["phase"]), "" | "done" | "failed")
        || flows.contains(text(&job["parent_job_id"]))
        || flows.contains(text(&job["workflow_task"]["flow_id"]))
        || flows.contains(text(&job["flow_id"]))
        || (!job["tree_cleanup"].is_null() && job["tree_cleanup"]["confirmed"] != true)
}

pub(super) fn deletion_blocked(job: &Value, flows: &HashSet<&str>) -> bool {
    active(job, flows)
        || (!job["cancel_requested_at"].is_null() && !job["pid"].is_null())
        || (matches!(text(&job["status"]), "crashed" | "canceled") && !job["target_pid"].is_null())
}

fn archived(job: &Value) -> bool {
    match &job["archived_at"] {
        Value::Null | Value::Bool(false) => false,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.),
        _ => true,
    }
}

// Retention additionally links parents; explicit batch expansion scopes conversations by caller.
fn roots(jobs: &[Value], retention: bool) -> Vec<usize> {
    fn root(parent: &mut [usize], mut i: usize) -> usize {
        while parent[i] != i {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        i
    }
    let index: HashMap<_, _> = jobs.iter().enumerate().map(|(i, j)| (id(j), i)).collect();
    let mut parent: Vec<_> = (0..jobs.len()).collect();
    let mut threads = HashMap::new();
    let mut conversations = HashMap::new();
    for (i, j) in jobs.iter().enumerate() {
        let mut link = |k| {
            let a = root(&mut parent, i);
            parent[a] = root(&mut parent, k);
        };
        for key in [
            "continued_from",
            "handed_off_from",
            "restarted_from",
            "parent_job_id",
        ] {
            if (retention || key != "parent_job_id")
                && let Some(&k) = index.get(text(&j[key]))
            {
                link(k);
            }
        }
        let thread = text(&j["thread_id"]);
        if !thread.is_empty() {
            link(*threads.entry(thread).or_insert(i));
        }
        let conv = text(&j["conversation_id"]);
        if !conv.is_empty() {
            let key = ((!retention).then(|| caller(j)), text(&j["target"]), conv);
            link(*conversations.entry(key).or_insert(i));
        }
    }
    (0..jobs.len()).map(|i| root(&mut parent, i)).collect()
}

/// IDs to remove, in disk order. Omitted days default to five; explicit zero/null disable age.
pub fn retention_ids(jobs: &[Value], config: &Value, now_ms: i64) -> Vec<String> {
    let count = config["maxRetainedJobs"]
        .as_u64()
        .filter(|n| (1..=500).contains(n))
        .unwrap_or(50) as usize;
    let days = match config.get("maxRetainedDays") {
        Some(Value::Null) => 0,
        Some(n) => n.as_i64().filter(|n| (0..=365).contains(n)).unwrap_or(5),
        None => 5,
    };
    let cutoff = now_ms.saturating_sub(days.saturating_mul(DAY));
    let components = roots(jobs, true);
    let flows = active_flows(jobs);
    let mut pinned = vec![false; jobs.len()];
    let mut newest = vec![0; jobs.len()];
    let dates: Vec<_> = jobs.iter().map(completed).collect();
    for (i, j) in jobs.iter().enumerate() {
        let r = components[i];
        pinned[r] |= archived(j) || active(j, &flows);
        newest[r] = newest[r].max(dates[i]);
    }
    let mut removed = vec![false; jobs.len()];
    let mut candidates = Vec::new();
    for (i, j) in jobs.iter().enumerate() {
        let r = components[i];
        if pinned[r] {
            continue;
        }
        if days > 0 && newest[r] > 0 && newest[r] < cutoff {
            removed[i] = true;
        } else {
            candidates.push((dates[i], j["completed_seq"].as_i64().unwrap_or(0), i));
        }
    }
    candidates.sort_unstable();
    for &(_, _, i) in candidates
        .iter()
        .take(candidates.len().saturating_sub(count))
    {
        removed[i] = true;
    }
    jobs.iter()
        .zip(removed)
        .filter(|(_, drop)| *drop)
        .map(|(j, _)| id(j).to_owned())
        .collect()
}

#[derive(Clone, Copy)]
pub enum Action<'a> {
    Delete,
    Archive(&'a str),
    Unarchive,
}

pub struct Batch<'a> {
    pub ids: &'a [&'a str],
    pub action: Action<'a>,
    pub include_thread: bool,
    pub include_flow_children: bool,
}

impl<'a> Batch<'a> {
    pub fn new(ids: &'a [&'a str], action: Action<'a>) -> Self {
        Self {
            ids,
            action,
            include_thread: !matches!(action, Action::Delete),
            include_flow_children: false,
        }
    }
}

pub enum Change<'a> {
    Batch(Batch<'a>),
    Sync(&'a Value),
    Retention { config: &'a Value, now_ms: i64 },
    Prune { older_than_ms: i64, now_ms: i64 },
}

#[derive(Debug, Default, Serialize)]
pub struct JobReport {
    pub dry_run: bool,
    pub results: Vec<Value>,
    pub protected_count: usize,
    pub matched_ids: Vec<String>,
    pub deleted_ids: Vec<String>,
    pub updated: Vec<String>,
    pub planned_artifacts: Vec<Value>,
    pub artifacts: ArtifactReport,
    pub cleanup_pending: bool,
}

fn outcome(item: &mut Value, status: &str, reason: Option<&str>) {
    item["status"] = status.into();
    item["reason"] = json!(reason);
    item["next"] = match status {
        "success" => "none",
        "failed" => "retry",
        "pending" => "recheck",
        _ => "review",
    }
    .into();
}

fn batch_results(jobs: &[Value], batch: &Batch<'_>, dry: bool) -> io::Result<Vec<Value>> {
    let by_id: HashMap<_, _> = jobs.iter().enumerate().map(|(i, j)| (id(j), i)).collect();
    let components = batch.include_thread.then(|| roots(jobs, false));
    let mut requested = HashSet::new();
    let mut expanded = vec![];
    let mut seen = HashSet::new();
    let mut results = vec![];
    for key in batch.ids.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
        if !requested.insert(key) {
            continue;
        }
        let Some(&i) = by_id.get(key) else {
            let mut item = json!({"id":key,"requested":true,"target":null});
            outcome(&mut item, "skipped", Some("not_found"));
            results.push(item);
            continue;
        };
        if seen.insert(i) {
            expanded.push(i);
        }
        if let Some(ref groups) = components {
            for k in 0..jobs.len() {
                if groups[k] == groups[i] && seen.insert(k) {
                    expanded.push(k);
                }
            }
        }
        if batch.include_flow_children && jobs[i]["target"] == "flow" {
            let mut queue = std::collections::VecDeque::from([key]);
            let mut visited = HashSet::from([key]);
            while let Some(parent) = queue.pop_front() {
                for (k, j) in jobs.iter().enumerate() {
                    let flow = j["flow_id"]
                        .as_str()
                        .unwrap_or_else(|| text(&j["workflow_task"]["flow_id"]));
                    if (j["parent_job_id"] == parent || flow == key) && visited.insert(id(j)) {
                        if seen.insert(k) {
                            expanded.push(k);
                        }
                        queue.push_back(id(j));
                    }
                }
            }
        }
    }
    if requested.is_empty()
        || matches!(batch.action,Action::Archive(s) if epoch(&json!(s)).is_none())
    {
        return Err(invalid("invalid_batch"));
    }
    let flows = active_flows(jobs);
    for i in expanded {
        let j = &jobs[i];
        let mut item =
            json!({"id":id(j),"requested":requested.contains(id(j)),"target":j["target"]});
        match batch.action {
            Action::Delete if deletion_blocked(j, &flows) => {
                outcome(&mut item, "skipped", Some("skipped_running"))
            }
            Action::Archive(_) if archived(j) => {
                outcome(&mut item, "skipped", Some("already_at_target"))
            }
            Action::Unarchive if !archived(j) => {
                outcome(&mut item, "skipped", Some("already_at_target"))
            }
            _ => outcome(&mut item, if dry { "planned" } else { "success" }, None),
        }
        results.push(item);
    }
    Ok(results)
}

fn select(
    engine: &Engine<'_>,
    name: &str,
    state: &Value,
    change: &Change<'_>,
    dry_run: bool,
) -> io::Result<JobReport> {
    let jobs = state["jobs"].as_array().unwrap();
    let mut report = JobReport {
        dry_run,
        ..JobReport::default()
    };
    report.matched_ids = match change {
        Change::Retention { config, now_ms } => retention_ids(jobs, config, *now_ms),
        Change::Sync(facts) => engine.sync_ids(name, state, facts),
        Change::Prune {
            older_than_ms,
            now_ms,
        } => {
            if *older_than_ms <= 0 {
                return Err(invalid("invalid_duration"));
            }
            let cutoff = now_ms.saturating_sub(*older_than_ms);
            let flows = active_flows(jobs);
            jobs.iter()
                .filter(|j| {
                    if active(j, &flows) || archived(j) {
                        report.protected_count += 1;
                        return false;
                    }
                    let stamp = if text(&j["finished_at"]).is_empty() {
                        &j["started_at"]
                    } else {
                        &j["finished_at"]
                    };
                    epoch(stamp).is_some_and(|ms| ms > 0 && ms < cutoff)
                })
                .map(|j| id(j).to_owned())
                .collect()
        }
        Change::Batch(batch) => {
            report.results = batch_results(jobs, batch, dry_run)?;
            let selected: HashSet<_> = report
                .results
                .iter()
                .filter(|r| r["reason"].is_null())
                .map(id)
                .collect();
            jobs.iter()
                .filter(|j| selected.contains(id(j)))
                .map(|j| id(j).to_owned())
                .collect()
        }
    };
    Ok(report)
}

fn remove_records(state: &mut Value, selected: &HashSet<&str>, plan: &[Value]) {
    state["jobs"]
        .as_array_mut()
        .unwrap()
        .retain(|j| !selected.contains(id(j)));
    if let Some(sessions) = state.get_mut("sessions").and_then(Value::as_object_mut) {
        sessions.retain(|k, _| !selected.contains(k.as_str()));
    }
    let kept: HashSet<_> = state["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|j| id(j).to_owned())
        .collect();
    if let Some(list) = state
        .get_mut("pending_followups")
        .and_then(Value::as_array_mut)
    {
        list.retain(|r| kept.contains(text(&r["job_id"])));
    }
    if let Some(list) = state
        .get_mut("steer_receipts")
        .and_then(Value::as_array_mut)
    {
        list.retain(|r| !selected.contains(text(&r["job_id"])));
    }
    if !plan.is_empty() {
        if state["pending_artifacts"].is_null() {
            state["pending_artifacts"] = json!([]);
        }
        state["pending_artifacts"]
            .as_array_mut()
            .unwrap()
            .extend_from_slice(plan);
    }
}

impl Engine<'_> {
    /// Commit records and recovery evidence in one publication. No unlink before success.
    pub fn commit(&self, name: &str, change: &Change<'_>, dry_run: bool) -> io::Result<JobReport> {
        let dir = self.dir(name)?;
        let before = load(&dir)?;
        let jobs = before["jobs"].as_array().unwrap();
        let mut report = select(self, name, &before, change, dry_run)?;
        if report.matched_ids.is_empty() {
            return Ok(report);
        }
        let selected: HashSet<_> = report.matched_ids.iter().map(String::as_str).collect();
        let action = match change {
            Change::Batch(b) => b.action,
            _ => Action::Delete,
        };
        let plan = if matches!(action, Action::Delete) {
            let removed: Vec<_> = jobs.iter().filter(|j| selected.contains(id(j))).collect();
            match self.plan_artifacts(&dir, &removed) {
                Ok(plan) => plan,
                Err(e) if !report.results.is_empty() => return Ok(report.failed(e)),
                Err(e) => return Err(e),
            }
        } else {
            vec![]
        };
        report.planned_artifacts = plan.iter().map(|(item, _)| item.clone()).collect();
        if dry_run {
            return Ok(report);
        }
        let result = self.locked(name, &dir, |mut state| {
            // A changed worker, execution, link, or reference invalidates the entire snapshot.
            let current = state["jobs"].as_array().unwrap();
            if jobs != current
                || state["workspace_root"] != before["workspace_root"]
                || select(self, name, &state, change, false)?.matched_ids != report.matched_ids
            {
                return Err(invalid("stale_evidence"));
            }
            artifacts::verify(&dir, &plan)?;
            if matches!(action, Action::Delete) {
                remove_records(&mut state, &selected, &report.planned_artifacts);
            } else {
                for j in state["jobs"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .filter(|j| selected.contains(id(j)))
                {
                    if let Action::Archive(stamp) = action {
                        j["archived_at"] = stamp.into();
                    } else {
                        j.as_object_mut().unwrap().remove("archived_at");
                    }
                }
            }
            (self.publish)(&dir.join("state.json"), &encode(&state)?)
        });
        if let Err(e) = result {
            if report.results.is_empty() {
                return Err(e);
            }
            return Ok(report.failed(e));
        } else if matches!(action, Action::Delete) {
            report.deleted_ids = report.matched_ids.clone();
            report.cleanup_pending = !plan.is_empty();
        } else {
            report.updated = report.matched_ids.clone();
        }
        Ok(report)
    }

    pub fn apply(&self, name: &str, change: &Change<'_>, dry_run: bool) -> io::Result<JobReport> {
        let mut report = self.commit(name, change, dry_run)?;
        // A post-commit failure must not tell the caller to replay the mutation.
        if report.cleanup_pending
            && let Ok(cleanup) = self.retry_artifacts(name, false)
        {
            report.cleanup_pending = cleanup.bookkeeping_failed || !cleanup.failed.is_empty();
            report.artifacts = cleanup;
        }
        Ok(report)
    }
}

impl JobReport {
    fn failed(mut self, error: io::Error) -> Self {
        let reason = error.to_string();
        let status = if reason == "stale_evidence" {
            "pending"
        } else {
            "failed"
        };
        for item in self.results.iter_mut().filter(|r| r["reason"].is_null()) {
            outcome(item, status, Some(&reason));
        }
        self
    }
}
