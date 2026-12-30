//! Dependency-free SHA-256 for JS execution identities and short board digests.
use serde_json::Value;
use std::fmt::Write;

pub(super) fn hash(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let mut tail = [0u8; 128];
    let (chunks, rem) = data.as_chunks::<64>();
    let n = if rem.len() < 56 { 64 } else { 128 };
    tail[..rem.len()].copy_from_slice(rem);
    tail[rem.len()] = 0x80;
    tail[n - 8..n].copy_from_slice(&(data.len() as u64 * 8).to_be_bytes());
    for block in chunks.iter().chain(tail[..n].as_chunks::<64>().0) {
        let mut w = [0u32; 64];
        for (i, word) in block.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..64 {
            let (x, y) = (w[i - 15], w[i - 2]);
            let s0 = x.rotate_right(7) ^ x.rotate_right(18) ^ (x >> 3);
            let s1 = y.rotate_right(17) ^ y.rotate_right(19) ^ (y >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let mut v = state;
        for i in 0..64 {
            let [a, b, c, d, e, f, g, h] = v;
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            v = [
                t.wrapping_add(s0).wrapping_add(maj),
                a,
                b,
                c,
                d.wrapping_add(t),
                e,
                f,
                g,
            ];
        }
        for (s, n) in state.iter_mut().zip(v) {
            *s = s.wrapping_add(n);
        }
    }
    let mut hex = String::with_capacity(64);
    for word in state {
        write!(hex, "{word:08x}").unwrap();
    }
    hex
}

pub(super) fn short(s: &str) -> String {
    hash(s.as_bytes())[..16].to_owned()
}

// serde_json sorts object keys. The optional original JSON.stringify fragments are only
// used after checking their values; never accept an externally supplied revision.
pub(super) fn wire(v: &Value, fragment: &Value) -> String {
    if let Some(raw) = fragment.as_str()
        && serde_json::from_str::<Value>(raw).is_ok_and(|x| x == *v)
    {
        raw.to_owned()
    } else {
        v.to_string()
    }
}

// JSON object insertion order is part of computeBoardEtag. Omit clock fields at their
// original depth only, not identically named fields inside opaque workflow evidence.
fn layout(field: &str) -> &'static str {
    match field {
        "board" => {
            "workspace trajectory_id project caller_session_id enabled_agents ui \
            session_titles host_sessions session_notes session_tree jobs"
        }
        "project" => "key name root",
        "enabled_agents" => "agy codex claude dsh grok",
        "ui" => "groupThreads notifyOnFinish soundOnFinish palette theme showSecondaryAgents",
        "host_session" => "title source host session_id has_title",
        "session_tree" => "sessions stats",
        "stats" => "total active archived running attention",
        "sessions" => {
            "key kind host session_id title title_source original_title note is_current \
            latest_at running_count active_count archived_count total_count threads"
        }
        "threads" => {
            "thread_key thread_id head_job_id trajectory_id target model effort status \
            needs_attention archived archived_at readonly worktree_name worktree_status \
            needs_cleanup \
            prompt_preview latest_at turn_count turn_ids flow_id flow_child_count workflow_phase \
            waiting_approval waiting_approval_count"
        }
        "jobs" => {
            "id trajectory_id verification execution_id steer_capability target status \
            execution_seq worker_started_at worker_check cancel_requested_at next_step delivery \
            worker_state worker_reason execution_started_at model effort readonly permissions \
            branch \
            total_cost_usd worktree_path worktree_branch worktree_status needs_cleanup \
            workspace_delta_count started_at finished_at caller_host caller_session_id \
            caller_session_title root_caller caller_match workspace_root worktree_name flow_id \
            parent_job_id flow_stage flow_role prompt_preview live_state last_progress_at turn_seq \
            active_tool reconnect_attempt usage context_window failure_certainty stuck_notice \
            stall_signal phase touched_files recent_activities latest_text last_event_at \
            total_tool_calls usage_stats telemetry conversation_id thread_id continued_from \
            restarted_from handed_off_from forked_from worktree_base_commit archived_at \
            workflow_phase workflow reason has_result report_reinject callback_receipts stale_busy \
            recovery thread_size flow_child_count waiting_approval_count"
        }
        "usage_stats" => {
            "input_tokens cached_tokens uncached_tokens output_tokens total_tokens \
            cache_hit_pct input_includes_cache cost_usd cost_kind"
        }
        "context_window" => {
            "used_tokens cached_tokens uncached_tokens limit_tokens percent \
            suggest_handoff categories source"
        }
        "telemetry" => "step_metrics speed timing_ms source",
        "delivery" => "report callbacks",
        "callbacks" => "kind status retryable",
        "report_reinject" => "key target_session status reason updated_at delivered_at",
        "callback_receipts" => "count delivered failed status revision",
        "recovery" => "reasons verification latest_at delivery blocked revision",
        _ => "",
    }
}

fn encode(out: &mut String, field: &str, v: &Value, original: &Value, keys: &[String]) {
    let order = layout(field);
    if let Some(map) = v.as_object()
        && (!order.is_empty() || !keys.is_empty())
    {
        out.push('{');
        let mut comma = false;
        for k in order
            .split_whitespace()
            .chain(keys.iter().map(String::as_str))
        {
            let Some(value) = map.get(k) else {
                continue;
            };
            if comma {
                out.push(',');
            }
            comma = true;
            out.push_str(&serde_json::to_string(k).unwrap());
            out.push(':');
            let key = if field == "host_sessions" {
                "host_session"
            } else {
                k
            };
            if field == "jobs" && key == "worker_check" {
                let mut worker = value.clone();
                worker.as_object_mut().unwrap().remove("checked_at");
                out.push_str(&wire(&worker, &original[key]));
            } else if field == "jobs" && original[key].is_string() {
                out.push_str(&wire(value, &original[key]));
            } else {
                encode(out, key, value, &Value::Null, &[]);
            }
        }
        out.push('}');
    } else if let Some(items) = v.as_array()
        && !order.is_empty()
    {
        out.push('[');
        for (i, item) in items.iter().enumerate() {
            if i > 0 {
                out.push(',');
            }
            encode(out, field, item, &Value::Null, &[]);
        }
        out.push(']');
    } else if let Some(n) = v.as_f64() {
        write!(out, "{n}").unwrap();
    } else {
        out.push_str(&v.to_string());
    }
}

pub(super) fn etag(board: &Value, rows: &[&Value]) -> String {
    use super::{list, text, threads};
    use std::collections::HashMap;
    let by_id: HashMap<_, _> = rows
        .iter()
        .map(|r| {
            let dir = r["trajectory"]
                .as_str()
                .unwrap_or(text(&board["trajectory_id"]));
            ((dir, text(&r["job"]["id"])), &r["wire"])
        })
        .collect();
    let mut jobs = String::from("[");
    let mut hosts = Vec::new();
    let mut titles = Vec::new();
    for (i, j) in list(&board["jobs"]).iter().enumerate() {
        let key = (text(&j["trajectory_id"]), text(&j["id"]));
        if i > 0 {
            jobs.push(',');
        }
        encode(&mut jobs, "jobs", j, by_id[&key], &[]);
        let (h, sid, _) = threads::root(j);
        let caller = threads::host(text(&j["caller_host"]));
        let other = text(&j["caller_session_id"]).trim();
        for (host, id) in [(h.as_str(), sid), (caller.as_str(), other)] {
            if id.is_empty() {
                continue;
            }
            let name = format!("{}:{id}", if host.is_empty() { "unknown" } else { host });
            let resolved = &board["host_sessions"][&name];
            if resolved.is_null() {
                continue;
            }
            let effective = format!("{}:{id}", text(&resolved["host"]));
            for k in [name, effective] {
                if !board["host_sessions"][&k].is_null() && !hosts.contains(&k) {
                    hosts.push(k.clone());
                }
                if !board["session_titles"][&k].is_null() && !titles.contains(&k) {
                    titles.push(k);
                }
            }
            if !board["session_titles"][id].is_null() && !titles.iter().any(|k| k == id) {
                titles.push(id.into());
            }
        }
    }
    jobs.push(']');
    let mut out = String::from("{");
    for k in layout("board").split_whitespace() {
        let Some(v) = board.get(k) else {
            continue;
        };
        if out.len() > 1 {
            out.push(',');
        }
        write!(out, "\"{k}\":").unwrap();
        match k {
            "jobs" => out.push_str(&jobs),
            "session_titles" => encode(&mut out, k, v, &Value::Null, &titles),
            "host_sessions" => encode(&mut out, k, v, &Value::Null, &hosts),
            _ => encode(&mut out, k, v, &Value::Null, &[]),
        }
    }
    out.push('}');
    short(&out)
}
