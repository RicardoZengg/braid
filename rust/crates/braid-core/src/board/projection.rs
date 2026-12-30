use super::preview::{activity, clean, clip, excerpt, plain, split_prompt, strip_footer};
use super::{
    current, delivery, digest, first, list, merge, millis, optional, pick, present, result, seq,
    terminal, text, threads, usage,
};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(super) fn execution(j: &Value) -> String {
    let parts = json!([
        j["id"],
        j["started_at"],
        j["spec_file"],
        seq(&j["workflow"])
    ]);
    digest::hash(parts.to_string().as_bytes())
}

pub(super) fn waiting(j: &Value) -> usize {
    let wf = &j["workflow"];
    if matches!(text(&wf["phase"]), "done" | "canceled" | "failed") {
        return 0;
    }
    let n = list(&wf["stages"])
        .iter()
        .filter(|s| s["phase"] == "waiting_approval" && !present(&s["approved_at"]))
        .count();
    if n > 0 {
        return n;
    }
    let keys = list(&wf["waiting_stages"]);
    if keys.is_empty() {
        return usize::from(!text(&wf["waiting_stage"]).is_empty());
    }
    keys.iter()
        .map(text)
        .filter(|s| !s.is_empty())
        .collect::<HashSet<_>>()
        .len()
}

pub(super) fn callbacks(j: &Value) -> Vec<&Value> {
    list(&j["callback_receipts"])
        .iter()
        .filter(|r| current(j, r).is_object())
        .collect()
}

pub(super) fn report(j: &Value) -> &Value {
    let r = &j["report_reinject"];
    if !r.is_object() || (present(&r["job_id"]) && r["job_id"] != j["id"]) {
        return &Value::Null;
    }
    if !r["execution_seq"].is_null() {
        return current(j, r);
    }
    let wf = &j["workflow"];
    let n = seq(wf);
    if present(wf) && (present(&r["key"]) || n > 1) {
        let prefix = if n > 1 {
            format!("{n}:")
        } else {
            String::new()
        };
        let revision = if j["reason"] == "waiting_approval" {
            format!(
                "waiting_approval:{}",
                wf["waiting_stage"].as_str().unwrap_or("1")
            )
        } else {
            text(first(&[&j["finished_at"], &j["status"]])).to_owned()
        };
        let key = format!(
            "{}::{prefix}{revision}::{}",
            text(&j["id"]),
            text(&j["caller_session_id"]).trim()
        );
        if r["key"] != key {
            return &Value::Null;
        }
    }
    r
}

fn receipt_wire(row: &Value) -> String {
    let j = &row["job"];
    let pieces: Vec<_> = list(&j["callback_receipts"])
        .iter()
        .enumerate()
        .filter(|(_, v)| current(j, v).is_object())
        .map(|(i, v)| digest::wire(v, &row["wire"]["callback_receipts"][i]))
        .collect();
    format!("[{}]", pieces.join(","))
}

fn revision(row: &Value, id: &Value, receipts: &str) -> String {
    let j = &row["job"];
    let (h, s, _) = threads::root(j);
    let r = report(j);
    let mut parts = vec![
        id.to_string(),
        optional(&h).to_string(),
        optional(s).to_string(),
    ];
    let fields = "caller_host caller_session_id target model effort cwd worktree_path \
        worktree_branch \
        readonly permissions conversation_id status reason finished_at pid worker_identity \
        worker_started_at target_pid target_identity tree_cleanup cancel_requested_at archived_at \
        workflow verification callback_receipts report_key report_status routing_failure \
        worktree_dirty worktree_status";
    for k in fields.split_whitespace() {
        parts.push(match k {
            "callback_receipts" => receipts.to_owned(),
            "report_key" => r["key"].to_string(),
            "report_status" => r["status"].to_string(),
            _ => digest::wire(&j[k], &row["wire"][k]),
        });
    }
    digest::short(&format!("[{}]", parts.join(",")))
}

fn monitor(item: &mut Value, j: &Value, receipts: &str) {
    let r = report(j);
    let callbacks = callbacks(j);
    item["report_reinject"] = if r.is_null() {
        Value::Null
    } else {
        json!({"key":r["key"],
        "target_session":r["target_session"],"status":r["status"],"reason":r["reason"],
        "updated_at":r["updated_at"],"delivered_at":r["delivered_at"]})
    };
    let mut delivered = 0;
    let mut failed = 0;
    let mut unknown = false;
    let deliveries: Vec<_> = callbacks
        .iter()
        .map(|r| {
            let retry = r["status"] == "failed" && !present(&r["outcome_unknown"]);
            delivered += usize::from(r["status"] == "delivered");
            failed += usize::from(r["status"] == "failed");
            let mut out = pick(r, "kind status");
            if present(&r["outcome_unknown"]) {
                out["status"] = json!("unknown");
            }
            unknown |= out["status"] == "unknown";
            out["retryable"] = json!(retry);
            out
        })
        .collect();
    let count = callbacks.len();
    if count > 0 || present(r) {
        item["delivery"] = json!({"report":r["status"],"callbacks":deliveries});
    }
    let status = if unknown {
        "unknown"
    } else if delivered + failed < count {
        "pending"
    } else if failed == 0 {
        "delivered"
    } else if delivered == 0 {
        "failed"
    } else {
        "partial"
    };
    item["callback_receipts"] = if count == 0 {
        Value::Null
    } else {
        json!({"count":count,
        "delivered":delivered,"failed":failed,"status":status,"revision":digest::short(receipts)})
    };
}

fn verify(j: &Value, item: &Value, live: Option<&Value>) -> &'static str {
    let v = &item["verification"];
    if !present(v) {
        return if present(&j["verify_cmd"]) && item["status"] == "done" {
            "missing"
        } else {
            "none"
        };
    }
    match delivery::verification_result(v) {
        Some(false) => "failed",
        None => "unknown",
        _ if millis(text(&v["verified_at"])).is_none()
            || (!present(&v["git_head"]) && !present(&v["status_fingerprint"])) =>
        {
            "unknown"
        }
        _ if live.is_some() => delivery::freshness(v, live.unwrap()).unwrap_or("unknown"),
        _ if j["verification_freshness"] == "stale" => "stale",
        _ => "unchecked",
    }
}

fn recovery(row: &Value, item: &Value, sid: &str, detail: bool, receipts: &str) -> Value {
    let j = &row["job"];
    let status = text(&item["status"]);
    let live = matches!(status, "running" | "queued");
    let failed = matches!(status, "error" | "crashed" | "attention");
    let waiting = waiting(j) > 0 || item["workflow_phase"] == "waiting_approval";
    let worker = text(&item["worker_state"]);
    let reused = worker == "reused" && j["status"] == "running";
    let reason = text(&item["reason"]);
    let unverified = worker == "unknown"
        || reused
        || reason == "incomplete_teardown"
        || (!live && present(&j["tree_cleanup"]) && j["tree_cleanup"]["confirmed"] != true);
    let limited = present(&j["routing_failure"])
        || matches!(
            reason.to_ascii_lowercase().as_str(),
            "rate_limit"
                | "rate_limited"
                | "no_candidate"
                | "no_candidates"
                | "session_budget_exhausted"
                | "channel_in_cooldown"
                | "quota_exceeded"
                | "429"
        );
    let mut reasons = vec![];
    if unverified || (worker == "exited" && j["status"] == "running") {
        reasons.push("worker");
    }
    if failed && reason == "launch_error" {
        reasons.push("launch");
    }
    if !live && limited {
        reasons.push("routing");
    }
    if (live
        && item["live_state"] != "reconnecting"
        && item["stall_signal"]["kind"] != "slow_thinking"
        && (present(&item["stuck_notice"])
            || item["stale_busy"] == true
            || item["live_state"] == "stalled"))
        || (failed && !waiting && !limited && reason != "launch_error" && !unverified)
    {
        reasons.push("execution");
    }
    let verification = verify(j, item, detail.then_some(&row["fingerprint"]));
    if !matches!(verification, "none" | "current" | "unchecked") {
        reasons.push("verification");
    }
    let statuses = [
        text(&item["report_reinject"]["status"]),
        text(&item["callback_receipts"]["status"]),
    ];
    let delivery = statuses
        .iter()
        .copied()
        .find(|s| !s.is_empty() && *s != "delivered")
        .unwrap_or(if statuses.contains(&"delivered") {
            "delivered"
        } else {
            "none"
        });
    if !live && !matches!(delivery, "delivered" | "none") {
        reasons.push("delivery");
    }
    if waiting {
        reasons.push("approval");
    }
    let dirty = j["worktree_dirty"].as_bool().unwrap_or_else(|| {
        list(&j["workspace_delta"]).iter().any(|l| {
            l.as_str()
                .is_some_and(|s| !s.starts_with("reverted/cleaned "))
        })
    });
    if !live
        && present(&j["worktree_path"])
        && j["needs_cleanup"] != false
        && !matches!(text(&j["worktree_status"]), "missing" | "delivered")
        && (dirty
            || j["needs_cleanup"] == true
            || j["worktree_status"] == "dirty"
            || (present(&j["end_head"])
                && present(&j["worktree_base_commit"])
                && j["end_head"] != j["worktree_base_commit"]))
    {
        reasons.push("worktree");
    }
    let stamps = [
        &item["started_at"],
        &item["execution_started_at"],
        &item["finished_at"],
        &item["last_progress_at"],
        &item["last_event_at"],
        &item["verification"]["verified_at"],
        &item["report_reinject"]["updated_at"],
        &item["report_reinject"]["delivered_at"],
    ];
    let latest = stamps
        .into_iter()
        .chain(
            callbacks(j)
                .into_iter()
                .map(|r| first(&[&r["at"], &r["updated_at"]])),
        )
        .filter_map(|s| millis(text(s)).map(|ms| (ms, s)))
        .min_by_key(|(ms, _)| -ms)
        .map(|(_, s)| s);
    let blocked = if reused {
        "pid_reused"
    } else if unverified {
        "worker_unverified"
    } else if !sid.is_empty() && threads::root(j).1 != sid {
        "forbidden"
    } else {
        ""
    };
    json!({"reasons":reasons,"verification":verification,"latest_at":latest,"delivery":delivery,
        "blocked":optional(blocked),"revision":revision(row,&item["execution_id"],receipts)})
}

fn prompt(s: &str) -> String {
    let raw = clean(split_prompt(s).0);
    for line in raw.lines().map(str::trim) {
        if line.starts_with('#')
            && matches!(
                line.trim_start_matches('#')
                    .trim()
                    .to_ascii_lowercase()
                    .as_str(),
                "context" | "background" | "task" | "goal" | "summary" | "背景" | "任务" | "目标"
            )
        {
            continue;
        }
        let s = plain(line);
        if s.encode_utf16().count() > 1 {
            return excerpt(&s, 260, false).to_owned();
        }
    }
    excerpt(&plain(&raw), 260, false).to_owned()
}

fn lead(s: &str) -> String {
    let safe = clean(strip_footer(s, true));
    let lines = safe[..safe.floor_char_boundary(4096)]
        .lines()
        .map(str::trim)
        .take_while(|s| {
            let lower = s.to_ascii_lowercase();
            !(s.len() >= 3 && s.trim_matches('-').is_empty())
                && !["workspace delta", "verification", "flow profile", "warning"]
                    .iter()
                    .any(|tag| lower.starts_with(&format!("[braid {tag}")))
        })
        .filter(|s| {
            !plain(s)
                .to_ascii_lowercase()
                .split_once(':')
                .is_some_and(|(p, _)| p.trim() == "status")
        });
    let mut selected = lines
        .clone()
        .filter(|s| {
            let rest = s.trim_start_matches('#');
            !(rest.len() != s.len() && rest.starts_with(char::is_whitespace))
                && plain(s).encode_utf16().count() > 1
        })
        .take(2)
        .collect::<Vec<_>>();
    if selected.is_empty() {
        selected = lines.collect();
    }
    let s = plain(&selected.join(" "));
    if s.len() <= 220 {
        return s;
    }
    let mut part = &s[..s.floor_char_boundary(217)];
    if let Some(i) = part.rfind([' ', '，', '。', '；', '、', ',', '.', ';'])
        && part[..i].encode_utf16().count() >= part.encode_utf16().count() * 3 / 5
    {
        part = &part[..i];
    }
    let part = part.trim_end_matches([' ', '，', '。', '；', '、', ',', '.', ';', ':', '：']);
    if part.is_empty() {
        String::new()
    } else {
        clip(&format!("{part}…"), 220)
    }
}

fn age(at: &Value, now: i64) -> Value {
    json!(millis(text(at)).map(|t| ((now - t).max(0) + 500) / 1000))
}

pub(super) const LIVE: &str = "live_state last_progress_at turn_seq active_tool reconnect_attempt \
    usage context_window failure_certainty stuck_notice stall_signal heartbeat_age_seconds \
    phase last_event_at total_tool_calls latest_text";

pub(super) fn progress(p: &Value, now: i64, detail: bool) -> Value {
    if detail && !p.is_object() {
        return Value::Null;
    }
    let mut acts = list(&p["recent_activities"]);
    acts = &acts[acts.len().saturating_sub(if detail { 40 } else { 5 })..];
    let mut acts = acts.to_vec();
    for a in &mut acts {
        for k in ["input_preview", "output_preview"] {
            if let Some(s) = a[k].as_str() {
                a[k] = json!(activity(s));
            }
        }
    }
    let mut tool = p["active_tool"].clone();
    if let Some(s) = tool["summary"].as_str() {
        tool["summary"] = json!(activity(s));
    }
    let files: Vec<_> = list(&p["touched_files"])
        .iter()
        .take(if detail { 25 } else { 8 })
        .map(|s| excerpt(text(s), if detail { 200 } else { 160 }, false))
        .collect();
    let raw = clean(text(first(&[&p["latest_text"]["text"], &p["latest_text"]])));
    let latest = excerpt(&raw, if detail { 2048 } else { 320 }, detail);
    let mut out = json!({"live_state":p["live_state"].as_str().unwrap_or("initializing"),
        "last_progress_at":p["last_progress_at"],"turn_seq":p["turn_seq"].as_u64().unwrap_or(0),
        "active_tool":tool,"reconnect_attempt":p["reconnect_attempt"].as_u64().unwrap_or(0),
        "usage":p["usage"],"context_window":p["context_window"],
        "failure_certainty":p["failure_certainty"],"stuck_notice":p["stuck_notice"],
        "stall_signal":p["stall_signal"],"heartbeat_age_seconds":p["heartbeat_age_seconds"],
        "phase":p["phase"],"touched_files":files,
        "recent_activities":&acts[acts.len().saturating_sub(5)..],
        "latest_text":latest,"last_event_at":p["last_event_at"]});
    if out["heartbeat_age_seconds"].is_null() {
        out["heartbeat_age_seconds"] = age(&p["last_event_at"], now);
    }
    if detail {
        out["activities"] = Value::Array(acts);
        out["warnings"] = json!(list(&p["warnings"]).iter().take(5).collect::<Vec<_>>());
    } else {
        out["total_tool_calls"] = json!(p["total_tool_calls"].as_u64());
    }
    out
}

fn live_fields(item: &mut Value, j: &Value, q: &Value, now: i64) {
    let session = text(&j["conversation_id"]);
    let valid = !session.is_empty()
        && session.len() <= 160
        && !session.starts_with('-')
        && !session.contains("..")
        && session != "."
        && session
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:@-".contains(&b));
    item["steer_capability"] = json!(if !matches!(
        text(&j["target"]),
        "codex" | "agy" | "dsh" | "claude" | "grok"
    ) {
        "resume_unsupported"
    } else if !valid {
        "missing_session"
    } else {
        "cancel_continue"
    });
    let last = first(&[
        &item["last_progress_at"],
        &j["execution_started_at"],
        &j["worker_started_at"],
        &j["started_at"],
    ]);
    let tool = item["live_state"] == "tool_running"
        || (item["live_state"] == "stalled" && present(&item["active_tool"]));
    let anchor = if tool && present(&item["last_event_at"]) {
        &item["last_event_at"]
    } else {
        last
    };
    let ms = millis(text(anchor)).map(|t| (now - t).max(0));
    let base = if j["stall_timeout"] == "none" {
        0
    } else {
        j["stall_timeout"].as_i64().unwrap_or(180000)
    };
    let threshold = q["stall_threshold_ms"].as_i64().unwrap_or_else(|| {
        if tool {
            600000
        } else {
            match text(&j["effort"]) {
                "high" => base * 3 / 2,
                "xhigh" | "max" => base * 2,
                _ => base,
            }
        }
    });
    item["progress_age_seconds"] = age(last, now);
    item["heartbeat_age_seconds"] = age(&item["last_event_at"], now);
    if base > 0
        && threshold > 0
        && item["live_state"] != "waiting_approval"
        && (item["live_state"] == "stalled" || ms.is_some_and(|n| n >= threshold))
    {
        item["stale_busy"] = json!(true);
        item["stale_silence_ms"] = json!(ms);
    }
}

pub(super) fn trajectory<'a>(row: &'a Value, q: &'a Value) -> &'a Value {
    first(&[&row["trajectory"], &q["trajectory"]])
}

pub(super) fn card(row: &Value, q: &Value, now: i64, detail: bool) -> Value {
    let j = &row["job"];
    let spec = &row["spec"];
    let inspection = &row["inspection"];
    let status = text(first(&[&inspection["status"], &j["status"]]));
    let p = current(j, &row["progress"]);
    let meta = if terminal(status) {
        current(j, &row["final"])
    } else {
        &Value::Null
    };
    let finished = first(&[
        &inspection["finished_at"],
        &j["finished_at"],
        &meta["finished_at"],
    ]);
    let end = if status == "running" {
        now
    } else {
        millis(text(finished)).unwrap_or(now)
    };
    let elapsed = millis(text(&j["started_at"])).map_or(0, |t| (end - t).max(0));
    let mut item = json!({
        "id":j["id"],"trajectory_id":trajectory(row,q),"execution_id":execution(j),
        "target":j["target"],"status":status,"worker_started_at":j["worker_started_at"],
        "execution_seq":seq(&j["workflow"]),"readonly":present(&j["readonly"]),
        "permissions":j["permissions"].as_str().filter(|s|!s.is_empty()).unwrap_or("unrestricted"),
        "total_cost_usd":j["native"]["total_cost_usd"].as_number(),
        "worktree_status":j["worktree_status"],"needs_cleanup":j["needs_cleanup"].as_bool(),
        "finished_at":finished,"elapsed_ms":elapsed,"branch":first(&[&j["branch"],&meta["branch"]]),
        "workspace_delta_count":workspace_delta(row,status).len(),
        "workspace_root":first(&[&row["workspace_root"],&j["cwd"],&q["workspace"]]),
        "worktree_name":row["worktree_name"],"prompt_preview":prompt(text(&spec["prompt"])),
        "workflow_phase":j["workflow"]["phase"],"has_result":result(row,status).is_some(),
        "reason":first(&[&inspection["reason"],&j["reason"],&meta["reason"]])});
    for k in [
        "model",
        "effort",
        "worktree_path",
        "worktree_branch",
        "started_at",
        "conversation_id",
        "thread_id",
        "continued_from",
        "restarted_from",
        "handed_off_from",
        "forked_from",
        "worktree_base_commit",
        "archived_at",
    ] {
        item[k] = first(&[&j[k]]).clone();
    }
    for k in ["caller_host", "caller_session_id", "caller_session_title"] {
        item[k] = first(&[&j[k], &spec[k]]).clone();
    }
    let root = first(&[&j["root_caller"], &spec["root_caller"]]);
    if present(root) {
        item["root_caller"] = root.clone();
    }
    let sid = text(&q["session_id"]).trim();
    item["caller_match"] = json!(
        !detail
            && !sid.is_empty()
            && (item["caller_session_id"] == sid || root["session_id"] == sid)
    );
    for k in [
        "flow_id",
        "parent_job_id",
        "flow_stage",
        "flow_role",
        "workflow",
        "cancel_requested_at",
    ] {
        if present(&j[k]) {
            item[k] = j[k].clone();
        }
    }
    merge(&mut item, pick(j, "execution_started_at"));
    let worker = first(&[&inspection["worker_check"], &j["worker_check"]]);
    if present(worker) {
        item["worker_check"] = worker.clone();
        for k in ["state", "reason"] {
            if let Some(v) = worker.get(k) {
                item[format!("worker_{k}")] = v.clone();
            }
        }
        if worker["state"] == "unknown" {
            item["next_step"] = json!(format!(
                "Identity unverified; no signal authorized. \
                Recheck with braid observe {}",
                text(&j["id"])
            ));
        }
    }
    let verify = first(&[current(j, &j["verification"]), &meta["verification"]]);
    if present(verify) {
        item["verification"] = verify.clone();
    }
    merge(&mut item, progress(p, now, false));
    if status != "running" {
        let s = lead(result(row, status).unwrap_or_default());
        item["latest_text"] = json!(if s.is_empty() {
            plain(text(&item["latest_text"]))
        } else {
            s
        });
    }
    let native = &row["native_telemetry"];
    let usage = first(&[&j["usage"], &meta["usage"], &p["usage"], &native["usage"]]);
    let timeline = if detail {
        &row["timeline"]["telemetry"]
    } else {
        &Value::Null
    };
    merge(&mut item, usage::telemetry(j, usage, native, timeline));
    item["failure_certainty"] = j["failure_certainty"].clone();
    item["live_state"] = json!(match status {
        "running" | "attention" if item["workflow_phase"] == "waiting_approval" =>
            "waiting_approval",
        "running" => text(&item["live_state"]),
        "crashed" => "error",
        _ => status,
    });
    if status == "running" {
        live_fields(&mut item, j, q, now);
    }
    let receipts = receipt_wire(row);
    monitor(&mut item, j, &receipts);
    item["recovery"] = recovery(row, &item, sid, detail, &receipts);
    item
}

pub(super) fn workspace_delta<'a>(row: &'a Value, status: &str) -> &'a [Value] {
    let j = &row["job"];
    if j["workspace_delta"].is_array() || !terminal(status) {
        list(&j["workspace_delta"])
    } else {
        list(&current(j, &row["final"])["workspace_delta"])
    }
}
