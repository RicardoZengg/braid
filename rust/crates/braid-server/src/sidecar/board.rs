//! Resolve the read scope and supply the filesystem and host facts for the core projections.
mod artifacts;
mod evidence;
#[cfg(test)]
mod tests;
mod trajectories;

use super::{Control, Reply, config, digest, fail, home, order, text, timestamp, trajectory};
use braid_core::{
    board::{index::BoardIndex, usage},
    dispatch, events, observation,
    reader::{
        policy,
        workspace::{self, Trajectory, Workspace},
    },
};
use braid_runtime::host_probes::{self, ResolveSessionsOpts};
use serde_json::{Value, json};
use std::{collections::VecDeque, fs, path::Path, sync::Mutex};

pub(super) use artifacts::read_row;

fn list(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn name(dir: &Path) -> &str {
    dir.file_name().and_then(|s| s.to_str()).unwrap_or_default()
}

fn project(root: &Path) -> Value {
    if root.as_os_str().is_empty() {
        return json!({"key":"__unknown_project__","name":"Workspace","root":null});
    }
    let path = root.to_string_lossy();
    let common = if path.starts_with("\\\\") || path.starts_with("//") {
        None
    } else {
        workspace::git_common_dir(root).ok().flatten()
    };
    let anchor = common.as_deref().and_then(Path::parent).unwrap_or(root);
    let key = anchor.to_string_lossy();
    let key = if cfg!(windows) {
        key.to_lowercase()
    } else {
        key.into_owned()
    };
    let mut label = name(anchor);
    if label == "repo"
        && let Some(parent) = anchor.parent()
    {
        let parent = name(parent).strip_prefix('.').unwrap_or(name(parent));
        if !parent.is_empty() {
            label = parent;
        }
    }
    json!({"key":key,"name":if label.is_empty(){&key}else{label},"root":anchor})
}

fn preferences(root: &Path) -> Value {
    let settings = config(root);
    let mut prefs = json!({"enabled_agents":{},"ui":{}});
    for id in policy::agent_ids() {
        prefs["enabled_agents"][id] = policy::is_agent_enabled(&settings, id).into();
    }
    for key in [
        "groupThreads",
        "notifyOnFinish",
        "soundOnFinish",
        "palette",
        "theme",
        "showSecondaryAgents",
    ] {
        prefs["ui"][key] = settings["ui"][key].clone();
    }
    prefs
}

fn notes_from(dir: &Path, notes: &mut Value) {
    let file = dir.join("session-notes.json");
    let Some(Value::Object(map)) = artifacts::read_json(&file) else {
        return;
    };
    for (key, note) in map {
        let key = key.trim();
        if key.is_empty()
            || key.encode_utf16().count() > 256
            || key.contains('\0')
            || notes.get(key).is_some()
        {
            continue;
        }
        let clean = text(&note)
            .replace(char::is_control, " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if !clean.is_empty() {
            notes[key] = clean.chars().take(80).collect::<String>().trim().into();
        }
    }
}

fn host_sessions(rows: &[Value], ctx: &Control) -> Value {
    let mut refs = vec![];
    for row in rows {
        let mut caller = json!({});
        for k in [
            "root_caller",
            "caller_host",
            "caller_session_id",
            "caller_session_title",
        ] {
            let value = &row["job"][k];
            caller[k] = if value.is_null() || value == "" {
                &row["spec"][k]
            } else {
                value
            }
            .clone();
        }
        refs.extend(host_probes::extract_session_refs_from_jobs(&[caller]));
    }
    let opts = ResolveSessionsOpts {
        live_titles: serde_json::from_value(ctx.titles.clone()).unwrap_or_default(),
        current_host: Some(ctx.host.into()),
        ..Default::default()
    };
    let mut sessions = json!({});
    for (key, hit) in host_probes::resolve_host_sessions(&refs, &opts).by_key {
        // Let BoardIndex choose snapshots in visible card order, not state.json order.
        if hit.has_title && hit.source != "snapshot" {
            sessions[key] = json!({"host":hit.host,"title":hit.title,"source":hit.source});
        }
    }
    sessions
}

// Keep the original nested key order: dispatch::recovery_selection reads these same bytes.
fn wire(job: &Value, order: &order::Order, index: usize) -> Value {
    let mut wire = json!({});
    for (k, v) in job.as_object().into_iter().flatten() {
        let path = format!("jobs.{index}.{k}");
        if k == "callback_receipts" {
            wire[k] = json!(
                list(v)
                    .iter()
                    .enumerate()
                    .map(|(n, r)| {
                        serde_json::to_string(&order::Wire(r, order, &format!("{path}.{n}")))
                            .unwrap_or_default()
                    })
                    .collect::<Vec<_>>()
            );
        } else if v.is_object() || v.is_array() {
            wire[k] = serde_json::to_string(&order::Wire(v, order, &path))
                .unwrap_or_default()
                .into();
        }
    }
    wire
}

fn members(ctx: &Control) -> Vec<Trajectory> {
    if ctx.pinned.is_none()
        && let Ok(family) = Workspace::open(&home(), &ctx.workspace, None)
            .and_then(|w| w.resolve_family_trajectories())
    {
        return family;
    }
    vec![Trajectory {
        workspace_root: ctx.workspace.clone(),
        trajectory_dir: ctx
            .pinned
            .clone()
            .unwrap_or_else(|| trajectory(&ctx.workspace)),
        is_primary: true,
        worktree_name: None,
        nested_repo_name: None,
    }]
}

fn collect(ctx: &Control, detail: bool) -> Reply {
    if ctx.workspace.as_os_str().is_empty() && ctx.pinned.is_none() {
        return Err(fail(400, "Job has no recorded workspace."));
    }
    let mut rows = vec![];
    let mut primary = None;
    let mut notes = json!({});
    let mut paths = json!({});
    for entry in members(ctx) {
        let dir = &entry.trajectory_dir;
        let file = dir.join("state.json");
        if dir.parent().is_none_or(Path::is_symlink)
            || dir.is_symlink()
            || file.is_symlink()
            || dir.join("jobs").is_symlink()
        {
            return Err(fail(403, "Invalid trajectory path."));
        }
        let bytes = match fs::read(&file) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err(fail(500, "Failed to read state.json.")),
        };
        let (state, order) =
            order::Order::parse(&bytes).map_err(|_| fail(500, "Invalid state.json."))?;
        let jobs = state["jobs"]
            .as_array()
            .ok_or_else(|| fail(500, "Invalid state file structure."))?;
        if entry.is_primary || !jobs.is_empty() {
            primary.get_or_insert_with(|| name(dir).to_owned());
            if !detail {
                notes_from(dir, &mut notes);
            }
        }
        if entry.worktree_name.is_some() {
            let path = entry.workspace_root.to_string_lossy();
            paths[path.as_ref()] = if path.starts_with("\\\\") || path.starts_with("//") {
                "unknown"
            } else if entry.workspace_root.exists() {
                "exists"
            } else {
                "missing"
            }
            .into();
        }
        for (i, job) in jobs.iter().enumerate() {
            if text(&job["id"]).is_empty()
                || ((!detail || ctx.host == "dsh")
                    && !host_probes::is_job_visible_to_host(job, Some(ctx.host)))
            {
                continue;
            }
            let mut row = json!({"job":job,"trajectory":name(dir),"workspace_root":entry.workspace_root,"worktree_name":entry.worktree_name});
            if ctx.pinned.is_some() {
                if !text(&job["cwd"]).is_empty() {
                    row["workspace_root"] = job["cwd"].clone();
                } else if ctx.workspace.as_os_str().is_empty() {
                    row["workspace_root"] = json!(dir);
                }
            }
            row["wire"] = wire(job, &order, i);
            rows.push(row);
        }
    }
    let mut query = json!({"workspace":ctx.workspace,"trajectory":primary,"session_id":ctx.session,"session_notes":notes,"worktree_paths":paths});
    query["entries"] = Value::Array(rows);
    Ok(query)
}

fn hydrate(row: &mut Value, result_cap: u64) {
    let dir = home().join("trajectories").join(text(&row["trajectory"]));
    let mut loaded = read_row(&dir, &row["job"], result_cap);
    for key in ["workspace_root", "worktree_name", "wire"] {
        loaded[key] = row[key].take();
    }
    *row = loaded;
}

fn board(ctx: &Control) -> Reply {
    let mut query = collect(ctx, false)?;
    let rows = query["entries"].as_array_mut().unwrap();
    let settled = rows.iter().all(|r| artifacts::settled(&r["job"]));
    for row in rows.iter_mut() {
        hydrate(row, 4096);
    }
    let sessions = host_sessions(rows, ctx);
    query["host_sessions"] = sessions;
    query["project"] = project(&ctx.workspace);
    query["preferences"] = preferences(&ctx.workspace);
    query["caller_host"] = ctx.host.into();

    // Never reuse liveness evidence. Settled inputs include scope, host titles and artifact data.
    static VERSIONS: Mutex<VecDeque<(String, String)>> = Mutex::new(VecDeque::new());
    let candidate = text(&ctx.payload["etag"]).trim();
    let candidate = candidate
        .strip_prefix("W/")
        .unwrap_or(candidate)
        .replace('"', "");
    let version = (settled && ctx.payload.get("etag").is_some())
        .then(|| digest::hash(query.to_string().as_bytes()));
    if let Some(key) = &version
        && !candidate.is_empty()
        && let Ok(cache) = VERSIONS.lock()
        && cache.iter().any(|(k, tag)| k == key && tag == &candidate)
    {
        return Ok(json!({"ok":true,"not_modified":true,"etag":candidate}));
    }
    query["now"] = timestamp().into();
    let mut index = BoardIndex::default();
    let result = index
        .query(&query)
        .map_err(|_| fail(500, "Unable to read board state."))?;
    let etag = text(&result["etag"]);
    if let Some(key) = version
        && let Ok(mut cache) = VERSIONS.lock()
    {
        cache.retain(|(k, _)| *k != key);
        cache.push_back((key, etag.to_owned()));
        if cache.len() > 32 {
            cache.pop_front();
        }
    }
    if !candidate.is_empty() && candidate == etag {
        return Ok(json!({"ok":true,"not_modified":true,"etag":etag}));
    }
    let mut out = result.clone();
    out["ok"] = true.into();
    Ok(out)
}

// Only linked turns missing usage need a second timeline. Never scan unrelated event logs.
fn thread_telemetry(out: &mut Value, rows: &[Value], dir: &Path) {
    let Some(turns) = out["thread_turns"].as_array_mut() else {
        return;
    };
    let mut changed = false;
    for turn in turns
        .iter_mut()
        .filter(|turn| turn["usage_stats"].is_null())
    {
        let Some(row) = rows
            .iter()
            .find(|r| r["trajectory"] == turn["trajectory_id"] && r["job"]["id"] == turn["id"])
        else {
            continue;
        };
        let job = &row["job"];
        if row["timeline"].is_object() || !job["usage"].is_null() {
            continue;
        }
        let Some(file) = artifacts::file_path(dir, &job["events_file"]).and_then(Path::to_str)
        else {
            continue;
        };
        let data = events::read_job_event_timeline(Some(file), None, None).telemetry;
        if data.usage.is_some() {
            turn["usage_stats"] =
                usage::telemetry(job, &Value::Null, &Value::Null, &json!(data))["usage_stats"]
                    .take();
            changed = true;
        }
    }
    if changed {
        out["thread_usage"] = usage::thread_usage(turns);
    }
}

pub(super) fn detail(ctx: &Control) -> Reply {
    let p = &ctx.payload;
    let id = ctx.id();
    if id.is_empty() {
        return Err(fail(400, "Missing job id"));
    }
    let mut query = collect(ctx, true)?;
    let rows = query["entries"].as_array_mut().unwrap();
    let mut found = rows.iter().enumerate().filter(|(_, r)| {
        r["job"]["id"] == id
            && (text(&p["trajectoryId"]).is_empty() || p["trajectoryId"] == r["trajectory"])
            && (text(&p["executionId"]).is_empty()
                || dispatch::execution_id(&r["job"]) == p["executionId"])
    });
    let missing = || {
        (
            404,
            json!({"ok":false,"workspace":ctx.workspace,"job_id":id,"error":format!("No job \"{id}\" recorded in this workspace.")}),
        )
    };
    let (index, selected) = found.next().ok_or_else(missing)?;
    if found.next().is_some() {
        return Err(missing());
    }
    let tid = selected["trajectory"].clone();
    let offset = if ctx.action == "detail" {
        p["sinceOffset"]
            .as_f64()
            .or_else(|| text(&p["sinceOffset"]).trim().parse().ok())
            .filter(|n| n.is_finite())
            .unwrap_or_default() as u64
    } else {
        0
    };
    let incremental = ctx.action == "detail" && (offset > 0 || p["timelineOnly"] == true);
    let full = p["full"] == true;
    let cap = if incremental {
        4096
    } else if full {
        4 * 262144
    } else {
        4 * 16384
    };
    hydrate(&mut rows[index], cap);
    let dir = home().join("trajectories").join(text(&tid));
    let event_file = artifacts::file_path(&dir, &rows[index]["job"]["events_file"]);
    let size = event_file
        .and_then(|f| fs::metadata(f).ok())
        .map(|m| m.len());
    let timeline =
        events::read_job_event_timeline(event_file.and_then(Path::to_str), None, Some(offset));
    rows[index]["events_size"] = json!(size);
    rows[index]["timeline"] = json!(timeline);
    if !incremental {
        for (n, row) in rows.iter_mut().enumerate() {
            if n != index && row["trajectory"] == tid {
                hydrate(row, 4096);
            }
        }
        evidence::populate(ctx, rows, index);
    }
    let row = &rows[index];
    let official = row["native_telemetry"]["context_window"].clone();
    let truncated = !incremental
        && row["result"].is_string()
        && artifacts::file_path(&dir, &row["job"]["result_file"])
            .and_then(|p| fs::metadata(p).ok())
            .is_some_and(|m| m.len() > cap);
    let foreign = !host_probes::is_job_visible_to_host(&row["job"], Some(ctx.host));
    query["detail"] = json!({"id":id,"trajectory_id":tid,"execution_id":p["executionId"],"since_offset":offset,"timeline_only":incremental,"full":full});
    query["now"] = timestamp().into();
    let mut out = BoardIndex::default()
        .query(&query)
        .map_err(|_| missing())?
        .clone();
    let job = &mut out["job"];
    if foreign && job["recovery"]["blocked"].is_null() {
        job["recovery"]["blocked"] = "forbidden".into();
    }
    if !incremental && !job["usage"].is_null() {
        job["context_window"] = observation::context_window(
            text(&job["target"]),
            text(&job["model"]),
            &job["usage"],
            &official,
        );
    }
    if truncated && job["has_result"] == true {
        out["result_truncated"] = true.into();
    }
    if !incremental && ctx.action == "detail" {
        thread_telemetry(&mut out, list(&query["entries"]), &dir);
    }
    Ok(out)
}

pub(super) fn execute(ctx: &Control) -> Reply {
    match ctx.action.as_str() {
        "trajectories:list" => Ok(trajectories::all(ctx)),
        "detail" => detail(ctx),
        _ => board(ctx),
    }
}
