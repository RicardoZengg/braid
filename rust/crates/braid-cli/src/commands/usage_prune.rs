//! Usage is a family-wide read; age-based pruning only touches the current trajectory.

mod file_ids;
mod hygiene;
mod trajectories;

pub use hygiene::{doctor_fixes, hygiene};

pub(crate) fn apply_retention(home: &Path, dir: &Path, config: &Value) {
    let Some(name) = dir.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    let engine = Engine::new(home, file_ids::identities);
    let _ = engine.apply(
        name,
        &Change::Retention {
            config,
            now_ms: now_ms() as i64,
        },
        false,
    );
}

use crate::{Args, CliResult, iso_time, now_ms, paths, root, timestamp, trajectory};
use braid_core::{
    board::usage::ledger,
    lifecycle::duration_to_ms,
    reader::workspace::Workspace,
    retention::{Engine, cleanup::Change},
};
use serde_json::{Value, json};
use std::{fs, io, path::Path};

fn entries(dir: &Path) -> io::Result<Vec<fs::DirEntry>> {
    if dir.is_symlink() {
        return Err(io::Error::other("unsafe_path"));
    }
    let mut items = match fs::read_dir(dir) {
        Ok(items) => items.collect::<io::Result<Vec<_>>>()?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => vec![],
        Err(e) => return Err(e),
    };
    items.sort_by_key(|e| e.file_name());
    Ok(items)
}

fn read_state(dir: &Path) -> io::Result<Value> {
    let path = dir.join("state.json");
    if dir.is_symlink() || path.is_symlink() {
        return Err(io::Error::other("unsafe_path"));
    }
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(json!({"jobs":[]})),
        Err(e) => return Err(e),
    };
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| {
        io::Error::other("Trajectory state.json contains corrupted JSON; refusing deletion.")
    })?;
    if !data.is_object() {
        return Err(io::Error::other("Trajectory state.json is not an object."));
    }
    if !data["jobs"].is_array() {
        return Err(io::Error::other("Trajectory state.json jobs is invalid."));
    }
    Ok(data)
}

fn ledger_jobs(home: &Path, workspace: &Path, all: bool) -> CliResult<Vec<Value>> {
    let mut rows = vec![];
    if all {
        let active = trajectory(workspace)?;
        let mut groups = vec![];
        for entry in entries(&home.join("trajectories"))? {
            if !entry.file_type()?.is_dir() || entry.file_name().to_string_lossy().starts_with('.')
            {
                continue;
            }
            let dir = entry.path();
            let mut state = read_state(&dir)?;
            let group = state["jobs"].as_array_mut().unwrap();
            let last = group
                .iter()
                .filter_map(|j| {
                    j["finished_at"]
                        .as_str()
                        .or_else(|| j["started_at"].as_str())
                })
                .max()
                .unwrap_or_default()
                .to_owned();
            let current = dir == active
                || state["workspace_root"]
                    .as_str()
                    .is_some_and(|s| Path::new(s) == workspace);
            groups.push(((current, last), state));
        }
        // Exactly one charge per job id: prefer the active, then the newest workspace.
        groups.sort_by(|a, b| b.0.cmp(&a.0));
        for (_, mut group) in groups {
            rows.append(group["jobs"].as_array_mut().unwrap());
        }
    } else {
        let family = Workspace::open(home, workspace, None)?.resolve_family_trajectories()?;
        for member in family {
            let mut state = read_state(&member.trajectory_dir)?;
            for mut job in state["jobs"].as_array_mut().unwrap().drain(..) {
                if job.is_object() {
                    job["workspace"] = json!(workspace);
                    rows.push(job);
                }
            }
        }
    }
    Ok(rows)
}

fn tokens(n: &Value) -> String {
    let raw = n.to_string();
    let (whole, fraction) = raw.split_once('.').unwrap_or((&raw, ""));
    let mut out = String::new();
    for (i, digit) in whole.char_indices() {
        if i > 0 && (whole.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    if !fraction.is_empty() {
        out.push('.');
        out.push_str(fraction);
    }
    out
}

fn print_totals(label: &str, data: &Value) {
    let cost = data["cost_usd"].as_f64().unwrap_or_default();
    let suffix = if cost > 0.0 {
        format!("  cost=${cost:.4}")
    } else {
        String::new()
    };
    println!(
        "  {label:<8} jobs={}  in={}  out={}  cache={}{suffix}",
        data["jobs"],
        tokens(&data["input_tokens"]),
        tokens(&data["output_tokens"]),
        tokens(&data["cached_tokens"])
    );
}

fn usage(a: &Args, home: &Path, workspace: &Path) -> CliResult {
    let days = a
        .get("days")
        .map(str::trim)
        .and_then(|v| {
            if v.is_empty() {
                Some(0.0)
            } else {
                v.parse::<f64>().ok()
            }
        })
        .filter(|d| d.is_finite() && *d >= 0.0)
        .unwrap_or(30.0);
    let all = a.flag("all");
    let rows = ledger_jobs(home, workspace, all)?;
    let data = ledger(&rows, workspace.to_str(), all, Some(days), &timestamp());
    if a.flag("json") {
        println!("{data:#}");
    } else {
        let window = if days > 0.0 {
            format!("last {days}d")
        } else {
            "all time".to_owned()
        };
        println!(
            "braid usage ({}, {window})\n",
            if all { "all" } else { "workspace" }
        );
        print_totals("total", &data["totals"]);
        for (target, bucket) in data["by_target"].as_object().unwrap() {
            print_totals(target, bucket);
        }
    }
    Ok(0)
}

fn retention_ms(raw: &str) -> Option<i64> {
    let value = raw.trim();
    let ms = if let Some(n) = value.strip_suffix(['d', 'D']) {
        let n = n.trim_end();
        if n.starts_with('.')
            || n.ends_with('.')
            || !n.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        {
            return None;
        }
        (n.parse::<f64>().ok()? * 86_400_000.0).round()
    } else {
        duration_to_ms(&json!(raw))?
    };
    (ms.is_finite() && ms > 0.0).then_some(ms as i64)
}

fn prune_jobs(a: &Args, engine: &Engine<'_>, workspace: &Path) -> CliResult {
    let raw = a
        .get("olderThan")
        .filter(|s| !s.is_empty())
        .unwrap_or("30d");
    let older_than_ms = retention_ms(raw)
        .ok_or_else(|| format!("Invalid --older-than duration \"{raw}\" (e.g. 7d, 30d, 12h)."))?;
    let now_ms = now_ms() as i64;
    let cutoff = now_ms - older_than_ms;
    if cutoff < -8_640_000_000_000_000 {
        return Err("Invalid time value".into());
    }
    let cutoff_iso = iso_time(cutoff);
    let dry = a.flag("dryRun");
    let dir = trajectory(workspace)?;
    let name = dir
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("Invalid trajectoryId.")?;
    let report = if dir.join("state.json").try_exists()? {
        engine.apply(
            name,
            &Change::Prune {
                older_than_ms,
                now_ms,
            },
            dry,
        )?
    } else {
        Default::default()
    };
    if a.flag("json") {
        println!(
            "{:#}",
            json!({"ok":true, "workspace":workspace, "dry_run":dry,
            "cutoff_iso":cutoff_iso, "matched_ids":report.matched_ids,
            "deleted_ids":report.deleted_ids, "protected_count":report.protected_count})
        );
    } else {
        let (verb, count) = if dry {
            ("Would prune", report.matched_ids.len())
        } else {
            ("Pruned", report.deleted_ids.len())
        };
        println!(
            "{verb} {count} job(s) older than {cutoff_iso} (protected {} active/archived/workflow job(s)).",
            report.protected_count
        );
    }
    Ok(0)
}

pub fn run(a: &Args) -> CliResult {
    let home = paths(a).home;
    let workspace = root()?;
    let engine = Engine::new(&home, file_ids::identities);
    if a.cmd == "usage" {
        usage(a, &home, &workspace)
    } else if a.opts.get("trajectory").is_some() || a.flag("emptyWorkspaces") {
        trajectories::prune(a, &home, &workspace, &engine)
    } else {
        prune_jobs(a, &engine, &workspace)
    }
}
