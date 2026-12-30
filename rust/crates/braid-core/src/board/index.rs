//! Single-slot, discardable index. The source is always a fresh, authorized input snapshot.
use super::preview::{clean, excerpt, split_prompt, strip_footer};
use super::projection::{self, card, execution, trajectory};
use super::{
    current, delivery, digest, first, list, merge, millis, pick, present, result, text, threads,
    usage,
};
use crate::ErrorCategory;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub struct BoardIndex {
    input: Value,
    output: Value,
    version: String,
}

impl BoardIndex {
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    /// Includes hidden file/config stamps and query scope in addition to the public ETag.
    pub fn version(&self) -> &str {
        &self.version
    }

    pub fn query(&mut self, q: &Value) -> Result<&Value, ErrorCategory> {
        if !self.version.is_empty() && &self.input == q {
            return Ok(&self.output);
        }
        self.clear();
        let now = millis(text(&q["now"])).ok_or(ErrorCategory::InvalidInput)?;
        let rows = visible(q)?;
        let output = if q["detail"].is_object() {
            detail(&rows, q, now)?
        } else {
            board(&rows, q, now)
        };
        let mut input = q.clone();
        input.as_object_mut().unwrap().remove("now");
        let mut bytes = serde_json::to_vec(&input).unwrap();
        bytes.extend_from_slice(text(&output["etag"]).as_bytes());
        self.version = digest::hash(&bytes);
        input["now"] = q["now"].clone();
        self.input = input;
        self.output = output;
        Ok(&self.output)
    }
}

fn visible(q: &Value) -> Result<Vec<&Value>, ErrorCategory> {
    let host = threads::host(text(&q["caller_host"]));
    let view = text(&q["view"]);
    if (text(&q["workspace"]).is_empty() && text(&q["trajectory"]).is_empty())
        || !matches!(view, "" | "all" | "active" | "archived")
    {
        return Err(ErrorCategory::InvalidInput);
    }
    let entries = q["entries"].as_array().ok_or(ErrorCategory::CorruptState)?;
    let mut seen = HashSet::new();
    let mut rows = vec![];
    for row in entries {
        let j = &row["job"];
        if ["id", "status", "target"]
            .iter()
            .any(|k| text(&j[k]).trim().is_empty())
            || j["workflow"]["execution_seq"].as_u64() == Some(0)
        {
            return Err(ErrorCategory::CorruptState);
        }
        if row.get("workspace").is_some_and(|s| s != &q["workspace"]) {
            continue;
        }
        let h = threads::root(j).0;
        if !host.is_empty() && !h.is_empty() && h != "cli" && host != h {
            continue;
        }
        if (view == "active" && present(&j["archived_at"]))
            || (view == "archived" && !present(&j["archived_at"]))
        {
            continue;
        }
        if seen.insert((text(trajectory(row, q)), text(&j["id"]))) {
            rows.push(row);
        }
    }
    Ok(rows)
}

fn board(rows: &[&Value], q: &Value, now: i64) -> Value {
    let raw: Vec<_> = rows.iter().map(|r| &r["job"]).collect();
    let mut count = HashMap::new();
    for j in &raw {
        *count.entry(text(&j["id"])).or_insert(0) += 1;
    }
    let mut grouped = HashSet::new();
    let mut flows = HashMap::new();
    for (i, &j) in raw.iter().enumerate() {
        if j["target"] != "flow" || !present(&j["workflow"]) {
            continue;
        }
        let children = if count[text(&j["id"])] == 1 {
            threads::children(&raw, j)
                .into_iter()
                .filter(|id| count[id] == 1)
                .collect::<Vec<_>>()
        } else {
            vec![]
        };
        let status = text(first(&[&rows[i]["inspection"]["status"], &j["status"]]));
        let waiting = projection::waiting(j);
        if children.is_empty()
            && waiting == 0
            && !present(&j["verification"])
            && !present(&j["report_reinject"])
            && list(&j["callback_receipts"]).is_empty()
            && j["workflow"]["phase"] != "canceled"
            && !matches!(
                status,
                "running" | "attention" | "error" | "crashed" | "canceled"
            )
        {
            continue;
        }
        flows.insert(i, (children.len(), waiting));
        grouped.extend(children);
    }
    let mut jobs = vec![];
    let mut groups: HashMap<_, Vec<(usize, &Value)>> = HashMap::new();
    for (i, row) in rows.iter().enumerate() {
        let j = raw[i];
        if j["target"] == "flow" && !flows.contains_key(&i)
            || j["target"] != "flow" && grouped.contains(text(&j["id"]))
        {
            continue;
        }
        let mut item = card(row, q, now, false);
        item["flow_child_count"] = json!(flows.get(&i).map_or(0, |v| v.0));
        if let Some((_, n)) = flows.get(&i) {
            item["waiting_approval_count"] = json!(n);
        }
        groups
            .entry(text(trajectory(row, q)))
            .or_default()
            .push((jobs.len(), j));
        jobs.push(item);
    }
    for group in groups.values() {
        let raw: Vec<_> = group.iter().map(|p| p.1).collect();
        for thread in threads::components(&raw) {
            for &i in &thread {
                jobs[group[i].0]["thread_size"] = json!(thread.len());
            }
        }
    }
    jobs.sort_by_cached_key(|j| {
        (
            j["status"] != "running",
            -millis(text(&j["started_at"])).unwrap_or(0),
            std::cmp::Reverse(text(&j["id"]).to_owned()),
        )
    });
    let (resolved, flat) = threads::titles(&jobs, q);
    let tree = threads::tree(&jobs, q, &resolved);
    let mut out = json!({"workspace":q["workspace"],"trajectory_id":q["trajectory"],
        "project":q["project"],"caller_session_id":super::optional(text(&q["session_id"]).trim()),
        "updated_at":q["now"],"session_titles":flat,"host_sessions":resolved,
        "session_notes":q["session_notes"].as_object().cloned().unwrap_or_default(),
        "session_tree":tree});
    merge(&mut out, pick(&q["preferences"], "enabled_agents ui"));
    out["jobs"] = Value::Array(jobs);
    out["etag"] = json!(digest::etag(&out, rows));
    out
}

fn turns(rows: &[&Value], seed: usize, q: &Value, now: i64) -> (Vec<Value>, Vec<Value>) {
    let jobs: Vec<_> = rows.iter().map(|r| &r["job"]).collect();
    let mut members = threads::components(&jobs)
        .into_iter()
        .find(|g| g.contains(&seed))
        .unwrap();
    members.retain(|&i| i != seed);
    members.insert(0, seed);
    let mut ids = Vec::new();
    let mut turns = Vec::new();
    for i in members {
        let j = jobs[i];
        ids.push(j["id"].clone());
        let mut card = card(rows[i], q, now, false);
        if card["usage"].is_null() {
            let timeline = &rows[i]["timeline"]["telemetry"];
            if present(&timeline["usage"]) {
                merge(
                    &mut card,
                    usage::telemetry(j, &Value::Null, &Value::Null, timeline),
                );
            }
        }
        let mut turn = pick(
            &card,
            "id execution_id trajectory_id recovery caller_session_id root_caller \
            status target model effort started_at finished_at elapsed_ms prompt_preview \
            continued_from restarted_from handed_off_from has_result usage_stats \
            workflow_phase execution_seq",
        );
        turn["handed_off_from_target"] = json!(
            jobs.iter()
                .find(|src| src["id"] == j["handed_off_from"])
                .map(|src| &src["target"])
        );
        turn["callback_receipts"] = json!(projection::callbacks(j));
        turn["report_reinject"] = projection::report(j).clone();
        turn["reason"] = j["reason"].clone();
        turns.push(turn);
    }
    turns.sort_by(|a, b| text(&a["started_at"]).cmp(text(&b["started_at"])));
    (ids, turns)
}

fn detail(rows: &[&Value], q: &Value, now: i64) -> Result<Value, ErrorCategory> {
    let d = &q["detail"];
    let id = text(&d["id"]).trim();
    if id.is_empty() {
        return Err(ErrorCategory::InvalidInput);
    }
    let mut matches = rows.iter().copied().filter(|r| {
        r["job"]["id"] == id
            && (!present(&d["trajectory_id"]) || trajectory(r, q) == &d["trajectory_id"])
            && (!present(&d["execution_id"]) || execution(&r["job"]) == d["execution_id"])
    });
    let row = matches.next().ok_or(ErrorCategory::NotFound)?;
    if matches.next().is_some() {
        return Err(ErrorCategory::NotFound);
    }
    let j = &row["job"];
    let offset = d["since_offset"].as_u64().unwrap_or_default();
    let incremental = offset > 0 || d["timeline_only"] == true;
    let mut item = card(row, q, now, !incremental);
    item["caller_match"] = json!(false);
    let mut out =
        json!({"ok":true,"workspace":q["workspace"],"job_id":id,"timeline":row["timeline"]});
    if incremental {
        let shrank = row["events_size"]
            .as_u64()
            .is_some_and(|size| size < offset);
        out["incremental"] = json!(true);
        out["full_refresh_required"] = json!(shrank || item["status"] != "running");
        out["progress"] = pick(&item, projection::LIVE);
        out["job"] = item;
        return Ok(out);
    }
    let full = d["full"] == true;
    let (body, envelope) = split_prompt(text(&row["spec"]["prompt"]));
    let env = text(&row["spec"]["envelope"]).trim();
    let combined = [env, if envelope == env { "" } else { envelope }]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    if !present(&item["branch"])
        && let Some(s) = combined.lines().find_map(|s| s.strip_prefix("branch:"))
    {
        item["branch"] = json!(s.trim());
    }
    let prompt = excerpt(body, if full { 32768 } else { 4096 }, false);
    let reply = strip_footer(
        result(row, text(&item["status"])).unwrap_or_default(),
        false,
    );
    let clipped = excerpt(reply, if full { 262144 } else { 16384 }, false);
    let family: Vec<_> = rows
        .iter()
        .copied()
        .filter(|r| trajectory(r, q) == trajectory(row, q))
        .collect();
    let seed = family.iter().position(|r| r["job"]["id"] == id).unwrap();
    let (ids, turns) = turns(&family, seed, q, now);
    let flow = if j["target"] == "flow" {
        threads::children(&rows.iter().map(|r| &r["job"]).collect::<Vec<_>>(), j)
    } else {
        vec![]
    };
    let log = text(&row["log"]);
    let delta = projection::workspace_delta(row, text(&item["status"]));
    merge(
        &mut out,
        json!({"full":full,"prompt":prompt,"prompt_truncated":prompt!=body,
        "envelope":excerpt(&combined,if full{16384}else{4096},false),
        "has_envelope":!combined.is_empty(),
        "result_text":clipped,"result_truncated":clipped!=reply,"thread_job_ids":ids,
        "thread_turns":turns,"thread_usage":usage::thread_usage(&turns),"flow_child_ids":flow,
        "flow_trace":row["flow_trace"],"workspace_delta":&delta[..delta.len().min(50)],
        "progress":projection::progress(current(j,&row["progress"]),now,true),
        "log_tail":clean(&log[log.ceil_char_boundary(log.len().saturating_sub(4096))..]),
        "report_reinject":projection::report(j),"callback_receipts":projection::callbacks(j),
        "callback_receipt_history":list(&j["callback_receipt_history"]),
        "report_reinject_history":list(&j["report_reinject_history"])}),
    );
    for field in ["handed_off_from", "forked_from"] {
        if present(&j[field]) {
            let src = family
                .iter()
                .find(|r| r["job"]["id"] == j[field])
                .copied()
                .unwrap_or(&Value::Null);
            out[format!("{field}_meta")] = json!({"id":j[field],"target":src["job"]["target"],
                "model":src["job"]["model"],
                "status":first(&[&src["inspection"]["status"],&src["job"]["status"]])});
        }
    }
    if present(&item["verification"]) {
        out["verification"] = item["verification"].clone();
        out["verification_freshness"] = json!(delivery::freshness(
            &item["verification"],
            &row["fingerprint"]
        ));
    }
    if present(&j["workflow"]) {
        out["workflow"] = j["workflow"].clone();
    }
    // Action eligibility and diagnostics are P3-02 facts, never inferred from display defaults.
    merge(
        &mut out,
        pick(row, "recovery diagnostics workflow_approval_evidence"),
    );
    out["job"] = item;
    Ok(out)
}
