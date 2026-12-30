use super::{first, list, optional, pick, present, text};
use serde_json::{Value, json};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet, VecDeque};

pub(super) fn host(s: &str) -> String {
    match s.trim().to_ascii_lowercase().as_str() {
        "antigravity" => "agy",
        "codex-cli" | "codex-mcp-client" => "codex",
        "deepseek-harness" => "dsh",
        "claude-code" => "claude",
        "grok-cli" => "grok",
        s => s,
    }
    .to_owned()
}

pub(super) fn root(job: &Value) -> (String, &str, &str) {
    let rc = &job["root_caller"];
    (
        host(text(first(&[&rc["host"], &job["caller_host"]]))),
        text(first(&[&rc["session_id"], &job["caller_session_id"]])).trim(),
        text(first(&[
            &rc["title_snapshot"],
            &job["caller_session_title"],
        ]))
        .trim(),
    )
}

// Call once per trajectory. A fork is not a continuation. Cyclic legacy links are harmless.
pub(super) fn components(jobs: &[&Value]) -> Vec<Vec<usize>> {
    fn find(parent: &mut [usize], mut i: usize) -> usize {
        while parent[i] != i {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        i
    }
    let mut parent: Vec<_> = (0..jobs.len()).collect();
    let ids: HashMap<_, _> = jobs
        .iter()
        .enumerate()
        .map(|(i, j)| (text(&j["id"]), i))
        .collect();
    let mut threads = HashMap::new();
    let mut conversations = HashMap::new();
    for (i, j) in jobs.iter().enumerate() {
        let mut link = |other: usize| {
            let a = find(&mut parent, i);
            parent[a] = find(&mut parent, other);
        };
        for field in ["continued_from", "handed_off_from", "restarted_from"] {
            if let Some(&other) = ids.get(text(&j[field])) {
                link(other);
            }
        }
        if let Some(key) = j["thread_id"].as_str().filter(|s| !s.is_empty()) {
            link(*threads.entry(key).or_insert(i));
        }
        if let Some(conv) = j["conversation_id"].as_str().filter(|s| !s.is_empty()) {
            let (h, s, _) = root(j);
            link(
                *conversations
                    .entry((h, s, text(&j["target"]), conv))
                    .or_insert(i),
            );
        }
    }
    let mut groups = vec![Vec::new(); jobs.len()];
    for i in 0..jobs.len() {
        groups[find(&mut parent, i)].push(i);
    }
    groups.retain(|g| !g.is_empty());
    groups
}

pub(super) fn children<'a>(jobs: &[&'a Value], seed: &'a Value) -> Vec<&'a str> {
    let id = text(&seed["id"]);
    let mut seen = HashSet::from([id]);
    let mut queue = VecDeque::from([id]);
    let mut out = vec![];
    while let Some(parent) = queue.pop_front() {
        for j in jobs {
            let child = text(&j["id"]);
            let flow = first(&[&j["flow_id"], &j["workflow_task"]["flow_id"]]);
            if (j["parent_job_id"] == parent || (seed["target"] == "flow" && flow == id))
                && seen.insert(child)
            {
                queue.push_back(child);
                out.push(child);
            }
        }
    }
    out
}

fn session_key(h: &str, sid: &str) -> String {
    match (h, sid) {
        ("", "") => "__legacy__".into(),
        ("cli", "") => "__cli__".into(),
        (_, "") => format!("__unidentified:{h}__"),
        ("", _) => format!("unknown:{sid}"),
        _ => format!("{h}:{sid}"),
    }
}

fn title(s: &str) -> Value {
    optional(
        &s.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(160)
            .collect::<String>(),
    )
}

pub(super) fn titles(jobs: &[Value], q: &Value) -> (Value, Value) {
    let mut by_key = json!({});
    let mut flat = json!({});
    for j in jobs {
        let (h, sid, snap) = root(j);
        let mut refs = vec![(h.clone(), sid, snap)];
        if j["caller_session_id"] != sid {
            let caller = host(text(&j["caller_host"]));
            refs.push((
                if caller.is_empty() { h } else { caller },
                text(&j["caller_session_id"]).trim(),
                text(&j["caller_session_title"]),
            ));
        }
        for (h, sid, snap) in refs {
            let key = session_key(&h, sid);
            if sid.is_empty() || by_key[&key]["has_title"] == true {
                continue;
            }
            let live_host = if h.is_empty() {
                host(text(&q["caller_host"]))
            } else {
                h.clone()
            };
            let live = &q["live_titles"];
            let live_title = title(text(first(&[
                &live[session_key(&live_host, sid)],
                &live[sid],
            ])));
            let saved = &q["host_sessions"][&key];
            let (h, value, source) = if present(&live_title) {
                (live_host, live_title, "live")
            } else if present(&saved["title"]) {
                (
                    host(text(&saved["host"])),
                    saved["title"].clone(),
                    text(&saved["source"]),
                )
            } else {
                (
                    h,
                    title(snap),
                    if snap.trim().is_empty() {
                        "none"
                    } else {
                        "snapshot"
                    },
                )
            };
            let effective = session_key(&h, sid);
            let hit = json!({"title":value,"source":source,"host":optional(&h),"session_id":sid,
                "has_title":present(&value)});
            by_key[&key] = hit.clone();
            if by_key[&effective]["has_title"] != true {
                by_key[&effective] = hit;
            }
            if present(&value) {
                flat[&key] = value.clone();
                if !present(&flat[&effective]) {
                    flat[&effective] = value.clone();
                }
                if !present(&flat[sid]) {
                    flat[sid] = value;
                }
            }
        }
    }
    (by_key, flat)
}

fn latest(j: &Value) -> &str {
    text(first(&[
        &j["recovery"]["latest_at"],
        &j["finished_at"],
        &j["started_at"],
    ]))
}

fn component_key(mut members: Vec<&Value>) -> String {
    members.sort_by_key(|j| (text(&j["started_at"]), text(&j["id"])));
    let key = if let Some(j) = members.iter().find(|j| present(&j["thread_id"])) {
        format!("tid:{}", text(&j["thread_id"]))
    } else if let Some(j) = members.iter().find(|j| present(&j["conversation_id"])) {
        format!(
            "conv:{}:{}",
            text(&j["target"]),
            text(&j["conversation_id"])
        )
    } else {
        format!("job:{}", text(&members[0]["id"]))
    };
    let dir = &members[0]["trajectory_id"];
    if present(dir) {
        json!([dir, key]).to_string()
    } else {
        key
    }
}

fn thread(key: &str, turns: &mut Vec<&Value>, q: &Value) -> Value {
    turns.sort_by_key(|t| text(&t["started_at"]));
    let head = *turns.last().unwrap();
    let running = turns
        .iter()
        .any(|t| matches!(text(&t["status"]), "running" | "queued"));
    let archived = turns.iter().all(|t| present(&t["archived_at"]));
    let attention = !list(&head["recovery"]["reasons"]).is_empty()
        || (!running
            && (matches!(text(&head["status"]), "error" | "attention" | "crashed")
                || head["workflow_phase"] == "waiting_approval"));
    let mut out = pick(
        head,
        "trajectory_id target model effort readonly worktree_name workflow_phase",
    );
    let mut wt = head["worktree_status"].clone();
    if !present(&wt) && present(&head["worktree_name"]) {
        wt = json!(
            q["worktree_paths"][text(&head["workspace_root"])]
                .as_str()
                .unwrap_or("unknown")
        );
    }
    let cleanup = head["needs_cleanup"]
        .as_bool()
        .unwrap_or(present(&head["worktree_name"]) && wt == "exists" && !running && !archived);
    let waiting = head["waiting_approval_count"].as_u64().unwrap_or(0);
    let ids: Vec<_> = turns.iter().map(|t| &t["id"]).collect();
    super::merge(
        &mut out,
        json!({"thread_key":key,"thread_id":first(&[&head["thread_id"],&turns[0]["id"]]),
        "head_job_id":head["id"],"status":if running{"running"}else{text(&head["status"])},
        "needs_attention":attention,"archived":archived,
        "archived_at":archived.then_some(&head["archived_at"]),
        "worktree_status":wt,"needs_cleanup":cleanup,
        "prompt_preview":text(first(&[&head["prompt_preview"],&turns[0]["prompt_preview"]])),
        "latest_at":latest(head),"turn_count":ids.len(),"turn_ids":ids,"flow_id":head["flow_id"],
        "flow_child_count":head["flow_child_count"],"waiting_approval_count":waiting,
        "waiting_approval":waiting>0||head["workflow_phase"]=="waiting_approval"}),
    );
    out
}

#[derive(Default)]
struct Buckets<'a> {
    positions: HashMap<String, usize>,
    turns: Vec<(String, Vec<&'a Value>)>,
}

fn note(s: &str) -> String {
    let s = s.replace(char::is_control, " ");
    s.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(80)
        .collect::<String>()
        .trim()
        .to_owned()
}

pub(super) fn tree(jobs: &[Value], q: &Value, resolved: &Value) -> Value {
    let mut groups: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, j) in jobs.iter().enumerate() {
        groups.entry(text(&j["trajectory_id"])).or_default().push(i);
    }
    let mut keys = vec![String::new(); jobs.len()];
    for indices in groups.values() {
        let members: Vec<_> = indices.iter().map(|&i| &jobs[i]).collect();
        for group in components(&members) {
            let key = component_key(group.iter().map(|&i| members[i]).collect());
            for i in group {
                keys[indices[i]] = key.clone();
            }
        }
    }
    let mut sessions = Vec::new();
    let mut positions = HashMap::new();
    let current = host(text(&q["caller_host"]));
    for (j, k) in jobs.iter().zip(keys) {
        let (mut h, sid, snap) = root(j);
        let hit = &resolved[session_key(&h, sid)];
        if h.is_empty() {
            h = host(text(&hit["host"]));
        }
        let key = session_key(&h, sid);
        let kind = if !sid.is_empty() {
            "session"
        } else if h == "cli" {
            "cli"
        } else if h.is_empty() {
            "legacy"
        } else {
            "unidentified"
        };
        let title = if sid.is_empty() {
            ""
        } else {
            hit["title"].as_str().unwrap_or(snap)
        };
        let source = if kind == "cli" {
            "builtin"
        } else {
            hit["source"]
                .as_str()
                .unwrap_or(if title.is_empty() { "none" } else { "snapshot" })
        };
        let pos = *positions.entry(key.clone()).or_insert_with(|| {
            sessions.push((
                json!({"key":key,"kind":kind,"host":optional(&h),"session_id":optional(sid),
                "title":optional(title),"title_source":source,"is_current":false,"latest_at":""}),
                Buckets::default(),
            ));
            sessions.len() - 1
        });
        let (node, buckets) = &mut sessions[pos];
        if !sid.is_empty()
            && (j["caller_match"] == true
                || (sid == text(&q["session_id"]).trim()
                    && (current.is_empty() || h.is_empty() || current == h)))
        {
            node["is_current"] = json!(true);
        }
        if latest(j) > text(&node["latest_at"]) {
            node["latest_at"] = json!(latest(j));
        }
        if !present(&node["title"]) && !title.is_empty() {
            node["title"] = json!(title);
            node["title_source"] = json!(source);
        }
        let index = *buckets.positions.entry(k.clone()).or_insert_with(|| {
            buckets.turns.push((k, vec![]));
            buckets.turns.len() - 1
        });
        buckets.turns[index].1.push(j);
    }
    let mut out = vec![];
    let (mut running, mut archived, mut active, mut attention) = (0, 0, 0, 0);
    for (mut node, buckets) in sessions {
        let mut threads: Vec<_> = buckets
            .turns
            .into_iter()
            .map(|(k, mut v)| thread(&k, &mut v, q))
            .collect();
        let live = |t: &Value| t["status"] == "running" || t["waiting_approval"] == true;
        threads.sort_by(|a, b| {
            live(b)
                .cmp(&live(a))
                .then_with(|| text(&b["latest_at"]).cmp(text(&a["latest_at"])))
        });
        let r = threads.iter().filter(|t| live(t)).count();
        let a = threads.iter().filter(|t| t["archived"] == true).count();
        running += r;
        archived += a;
        active += threads.len() - a;
        attention += threads
            .iter()
            .filter(|t| t["needs_attention"] == true && t["archived"] != true)
            .count();
        let local = note(text(&q["session_notes"][text(&node["key"])]));
        node["original_title"] = node["title"].clone();
        node["note"] = optional(&local);
        if !local.is_empty() {
            node["title"] = json!(local);
            node["title_source"] = json!("note");
        }
        node["running_count"] = json!(r);
        node["archived_count"] = json!(a);
        node["total_count"] = json!(threads.len());
        node["active_count"] = json!(threads.len() - a);
        node["threads"] = Value::Array(threads);
        out.push(node);
    }
    out.sort_by_cached_key(|s| {
        let rank = match text(&s["kind"]) {
            "session" => 0,
            "unidentified" => 1,
            _ => 2,
        };
        (
            s["is_current"] != true,
            rank,
            s["running_count"] == 0,
            Reverse(text(&s["latest_at"]).to_owned()),
        )
    });
    json!({"sessions":out,"stats":{"total":jobs.len(),"active":active,"archived":archived,
        "running":running,"attention":attention}})
}
