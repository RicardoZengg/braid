//! Global-only sparse config commits and named policy transactions. Never take state.lock.
use super::{CORRUPT, INVALID, STALE, StoreResult, digest::hash, io_error, require};
use super::{
    order::{Order, Wire},
    redact,
};
use crate::{
    lock,
    reader::policy::{ConfigPaths, agent_ids, load_config_with_draft},
};
use serde_json::{Value, json};
use std::{fs, io, path::Path};

fn parse(bytes: &[u8]) -> StoreResult<(Value, Order)> {
    if bytes.trim_ascii().is_empty() {
        return Ok((json!({}), Order::default()));
    }
    let (value, order) = Order::parse(bytes).map_err(|_| CORRUPT)?;
    require(value.is_object(), CORRUPT)?;
    Ok((value, order))
}
fn safe(key: &str) -> bool {
    !matches!(key, "" | "__proto__" | "constructor" | "prototype")
}
fn agent(key: &str) -> bool {
    agent_ids().iter().any(|id| id == key)
}
fn display_order(ids: &Value, kind: &str) -> StoreResult<Value> {
    let mut clean = vec![];
    for v in ids.as_array().ok_or(INVALID)? {
        let id = v.as_str().ok_or(INVALID)?;
        require(
            safe(id.trim()) && (kind != "agentOrder" || agent(id)),
            INVALID,
        )?;
        let id = if matches!(kind, "profileOrder" | "scenarioOrder") {
            id.trim()
        } else if id == "inherit" {
            continue;
        } else {
            id
        };
        if !clean.contains(&id) {
            clean.push(id);
        }
    }
    require(!clean.is_empty(), INVALID)?;
    Ok(json!(clean))
}
fn revision(config: &Value, order: &Order) -> StoreResult<String> {
    let mut ui = json!({});
    let mut normalized = Order::default();
    for k in order.keys("ui") {
        let v = &config["ui"][k];
        if k == "profileOrder"
            && let Ok(list) = display_order(v, k)
        {
            ui[k] = list;
        }
        if k == "scenarioOrder" {
            for group in order.keys("ui.scenarioOrder") {
                if safe(group.trim())
                    && let Ok(list) = display_order(&v[group], k)
                {
                    ui[k][group.trim()] = list;
                    normalized.push("ui.scenarioOrder", group.trim());
                }
            }
        }
        if ui.get(k).is_some() {
            normalized.push("ui", k);
        }
    }
    let empty = json!({});
    let routing = Wire(
        config
            .get("routing")
            .filter(|v| !v.is_null())
            .unwrap_or(&empty),
        order,
        "routing",
    );
    let bytes = if ui == empty {
        serde_json::to_vec(&routing)
    } else {
        serde_json::to_vec(&(routing, Wire(&ui, &normalized, "ui")))
    };
    Ok(hash(&bytes.map_err(|_| CORRUPT)?))
}
/// Derive routingRevision from raw global bytes, not a sorted Value or effective settings.
pub fn routing_revision(bytes: &[u8]) -> StoreResult<String> {
    let (v, o) = parse(bytes)?;
    revision(&v, &o)
}

fn remove(v: &mut Value, k: &str) {
    if let Some(map) = v.as_object_mut() {
        map.remove(k);
    }
}
fn sparse(v: &mut Value, k: &str, new: Value) {
    if new.is_null() || new.as_object().is_some_and(|m| m.is_empty()) {
        remove(v, k);
    } else {
        v[k] = new;
    }
}
fn object(v: &Value) -> StoreResult<&serde_json::Map<String, Value>> {
    v.as_object().ok_or(INVALID)
}
fn group(v: &Value) -> StoreResult<Value> {
    require(v.is_null() || v.is_object(), CORRUPT)?;
    Ok(if v.is_null() { json!({}) } else { v.clone() })
}
fn timeout(v: &Value, allow_none: bool) -> StoreResult<Value> {
    if let Some(n) = v.as_f64() {
        require(n > 0. && n <= 7_200_000., INVALID)?;
        return Ok(format!("{n}ms").into());
    }
    let raw = v.as_str().ok_or(INVALID)?.trim();
    if allow_none && raw.eq_ignore_ascii_case("none") {
        return Ok("none".into());
    }
    let n = raw
        .trim_end_matches(|c: char| c.is_ascii_alphabetic())
        .trim_end();
    require(
        !n.is_empty()
            && n.split('.')
                .all(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())),
        INVALID,
    )?;
    let factor = match raw[n.len()..].trim().to_ascii_lowercase().as_str() {
        "ms" => 1.,
        "" | "s" => 1000.,
        "m" => 60000.,
        "h" => 3600000.,
        _ => return Err(INVALID),
    };
    let ms = (n.parse::<f64>().map_err(|_| INVALID)? * factor).round();
    require((1.0..=7_200_000.0).contains(&ms), INVALID)?;
    Ok(raw.into())
}
fn targets(group_name: &str, base: &mut Value, patch: &Value) -> StoreResult<()> {
    for (id, item) in object(patch)? {
        require(agent(id), INVALID)?;
        if item.is_null() && group_name != "agents" {
            remove(base, id);
            continue;
        }
        let mut next = group(&base[id])?;
        let deletion = json!({"enabled":null});
        for (k, v) in object(if item.is_null() { &deletion } else { item })? {
            match group_name {
                "agents" => require(k == "enabled" && (v.is_boolean() || v.is_null()), INVALID)?,
                "defaults" => require(
                    matches!(
                        k.as_str(),
                        "model"
                            | "askModel"
                            | "effort"
                            | "askEffort"
                            | "provider"
                            | "permissions"
                            | "stallTimeout"
                    ),
                    INVALID,
                )?,
                _ => require(safe(k), INVALID)?,
            }
            if v.is_null() {
                remove(&mut next, k);
            } else if group_name == "defaults" && k == "stallTimeout" {
                next[k] = timeout(v, true)?;
            } else {
                next[k] = v.clone();
            }
        }
        sparse(base, id, next);
    }
    Ok(())
}
fn ui_patch(base: &mut Value, k: &str, v: &Value) -> StoreResult<()> {
    let optional = v.is_null();
    match k {
        "agentOrder" | "profileOrder" if !optional || k == "agentOrder" => {
            base[k] = display_order(v, k)?;
            return Ok(());
        }
        "modelOrder" | "scenarioOrder" if !optional || k == "modelOrder" => {
            let orders = object(v)?;
            require(!orders.is_empty(), INVALID)?;
            let mut current = group(&base[k])?;
            for (id, list) in orders {
                require(
                    if k == "modelOrder" {
                        agent(id)
                    } else {
                        safe(id.trim())
                    },
                    INVALID,
                )?;
                current[id.trim()] = display_order(list, k)?;
            }
            base[k] = current;
            return Ok(());
        }
        "scenarioOrder" | "profileOrder" => (),
        "theme" => require(
            optional || matches!(v.as_str(), Some("system" | "light" | "dark")),
            INVALID,
        )?,
        "responseLanguage" => require(
            optional || matches!(v.as_str(), Some("auto" | "zh" | "en" | "off")),
            INVALID,
        )?,
        "showSecondaryAgents" => require(optional || v.is_boolean(), INVALID)?,
        "lang"
        | "palette"
        | "defaultScope"
        | "groupThreads"
        | "quickBarDefaultOpen"
        | "notifyOnFinish"
        | "soundOnFinish"
        | "hideCostWarnings" => require(optional || v.is_boolean() || v.is_string(), INVALID)?,
        _ => return Err(INVALID),
    }
    sparse(base, k, v.clone());
    Ok(())
}
fn callback(k: &str, v: &Value) -> StoreResult<Value> {
    if v.is_null() {
        return Ok(Value::Null);
    }
    match k {
        "webhookIdempotent" if v.is_boolean() => Ok(v.clone()),
        "timeoutMs" if matches!(v.as_u64(), Some(500..=30000)) => Ok(v.clone()),
        "command" => Ok(super::text(v)?.trim().into()),
        "webhookUrl" => {
            let url = v.as_str().ok_or(INVALID)?.trim();
            if url.is_empty() {
                return Ok(Value::Null);
            }
            let (scheme, rest) = url.split_once("://").ok_or(INVALID)?;
            let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
            require(
                matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https")
                    && !host.is_empty()
                    && !host.contains(char::is_whitespace),
                INVALID,
            )?;
            Ok(url.into())
        }
        "events" => {
            let mut events = vec![];
            for e in v.as_array().ok_or(INVALID)? {
                require(super::jobs::terminal(e) || e == "waiting_approval", INVALID)?;
                if !events.contains(&e) {
                    events.push(e);
                }
            }
            require(!events.is_empty(), INVALID)?;
            Ok(json!(events))
        }
        _ => Err(INVALID),
    }
}
fn apply_patch(home: &Path, next: &mut Value, patch: &Value) -> StoreResult<()> {
    for (key, v) in object(patch)? {
        let k = key.as_str();
        match k {
            "permissions" => require(
                v.is_null() || matches!(v.as_str(), Some("restricted" | "unrestricted")),
                INVALID,
            )?,
            "maxRetainedJobs" => {
                require(v.is_null() || matches!(v.as_u64(), Some(1..=500)), INVALID)?
            }
            "maxRetainedDays" => {
                require(v.is_null() || matches!(v.as_u64(), Some(0..=365)), INVALID)?
            }
            "defaultReadonly"
            | "updateCheck"
            | "pruneDeletedHostSessions"
            | "dshReportReinject" => require(v.is_null() || v.is_boolean(), INVALID)?,
            "routing" => {
                // Use only the raw global draft layer. Never persist the merged builtin/config view.
                let paths = ConfigPaths::new(home, Some(home), None);
                let preview =
                    load_config_with_draft(&paths, None, true, Some(v.to_string().as_bytes()))?;
                let layer = preview.routing_layers.unwrap().pop().unwrap_or_default();
                sparse(next, k, layer["routing"].clone());
                continue;
            }
            "agents" | "defaults" | "mappings" | "callbacks" | "timeouts" | "ui" if v.is_null() => {
            }
            "agents" | "defaults" | "mappings" => {
                let mut base = group(&next[k])?;
                targets(k, &mut base, v)?;
                sparse(next, k, base);
                continue;
            }
            "callbacks" | "timeouts" | "ui" => {
                let mut base = group(&next[k])?;
                if k == "callbacks"
                    && v.get("webhookUrl")
                        .is_some_and(|url| url != &base["webhookUrl"])
                {
                    remove(&mut base, "webhookIdempotent");
                }
                for (field, val) in object(v)? {
                    match k {
                        "ui" => ui_patch(&mut base, field, val)?,
                        "timeouts" => {
                            require(matches!(field.as_str(), "send" | "ask" | "stall"), INVALID)?;
                            if val.is_null() {
                                remove(&mut base, field);
                            } else {
                                base[field] = timeout(val, field != "ask")?;
                            }
                        }
                        _ => {
                            if val.is_null() {
                                remove(&mut base, field);
                            } else {
                                base[field] = callback(field, val)?;
                            }
                        }
                    }
                }
                sparse(next, k, base);
                continue;
            }
            _ => return Err(INVALID),
        }
        sparse(next, k, v.clone());
    }
    Ok(())
}

/// Returns the revision of the saved configuration. A rejected patch never touches the backup.
pub fn patch_global_config(
    home: &Path,
    scope: &str,
    patch: &Value,
    expected: Option<&str>,
) -> StoreResult<String> {
    require(
        scope == "global" && home.is_absolute() && patch.is_object(),
        INVALID,
    )?;
    fs::create_dir_all(home).map_err(io_error)?;
    let file = home.join("config.json");
    let _guard =
        lock::acquire_lock(&lock::named_lock_path(&file), Default::default()).map_err(io_error)?;
    let raw = match fs::read(&file) {
        Ok(bytes) => Some(bytes),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(io_error(e)),
    };
    let (mut config, order) = parse(raw.as_deref().unwrap_or_default())?;
    if let Some(rev) = expected {
        require(rev == revision(&config, &order)?, STALE)?;
    }
    apply_patch(home, &mut config, patch)?;
    let mut bytes = serde_json::to_vec_pretty(&Wire(&config, &order, "")).map_err(|_| INVALID)?;
    bytes.push(b'\n');
    let next = routing_revision(&bytes)?;
    if let Some(old) = raw {
        let _ = lock::write_atomic(&file.with_added_extension("bak"), &old);
    }
    lock::write_atomic(&file, &bytes).map_err(io_error)?;
    Ok(next)
}

fn named<T>(file: &Path, change: impl FnOnce(&mut Value) -> StoreResult<T>) -> StoreResult<T> {
    require(file.is_absolute(), INVALID)?;
    fs::create_dir_all(file.parent().ok_or(INVALID)?).map_err(io_error)?;
    let mut result = Err(super::FAILED);
    lock::read_modify_write_json(
        file,
        &lock::named_lock_path(file),
        Default::default(),
        |state| {
            result = change(state);
            Ok(result.is_ok().then_some(()))
        },
    )
    .map_err(io_error)?;
    result
}

const DAY: u64 = 86_400_000;
const SESSION_CAP: usize = 256;
fn timestamp(n: u64) -> StoreResult<()> {
    crate::validate_timestamp(n.into()).map(|_| ())
}
fn reason(s: &str) -> String {
    redact(s, false)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(240)
        .collect()
}
fn prune(state: &mut Value, now: u64) -> StoreResult<()> {
    for (field, limit) in [("sessions", SESSION_CAP), ("cooldowns", 128)] {
        if state[field].is_null() {
            state[field] = json!({});
        }
        let items = state[field].as_object_mut().ok_or(CORRUPT)?;
        items.retain(|_, entry| {
            if field == "sessions" {
                return entry["updated_at"]
                    .as_u64()
                    .is_some_and(|ms| ms.saturating_add(DAY) > now);
            }
            if !entry["cooled_until"]
                .as_u64()
                .is_some_and(|ms| ms == 0 || ms > now)
            {
                return false;
            }
            if let Some(failures) = entry["failures"].as_array_mut() {
                failures.retain(Value::is_u64);
                failures.drain(..failures.len().saturating_sub(16));
            } else {
                entry["failures"] = json!([]);
            }
            if let Some(raw) = entry["last_reason"].as_str() {
                entry["last_reason"] = reason(raw).into();
            }
            true
        });
        if items.len() > limit {
            let mut keys = items.keys().cloned().collect::<Vec<_>>();
            keys.sort_by_key(|k| std::cmp::Reverse(items[k]["updated_at"].as_u64().unwrap_or(0)));
            for k in &keys[limit..] {
                items.remove(k);
            }
        }
    }
    Ok(())
}
fn routing<T>(
    home: &Path,
    now: u64,
    change: impl FnOnce(&mut Value) -> StoreResult<T>,
) -> StoreResult<T> {
    timestamp(now)?;
    named(&home.join("routing-state.json"), |state| {
        require(state["version"].is_null() || state["version"] == 1, CORRUPT)?;
        state["version"] = 1.into();
        prune(state, now)?;
        let result = change(state)?;
        prune(state, now)?;
        Ok(result)
    })
}
fn session_key(s: &str) -> String {
    let mut units = 0;
    let key: String = s
        .trim()
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units <= 160
        })
        .collect();
    if safe(&key) { key } else { "default".into() }
}
/// A successful reservation is committed before this returns. Dispatch is outside the lock.
pub fn reserve_session_slot(
    home: &Path,
    session: &str,
    limit: u64,
    now: u64,
) -> StoreResult<Value> {
    timestamp(limit)?;
    let key = session_key(session);
    routing(home, now, |state| {
        let count = state["sessions"][&key]["count"].as_u64().unwrap_or(0);
        if count >= limit {
            return Ok(
                json!({"ok":false,"reason":"session_budget_exhausted","count":count,"limit":limit}),
            );
        }
        // On timestamp ties a sorted JSON map can evict the very reservation we just granted.
        let sessions = state["sessions"].as_object_mut().ok_or(CORRUPT)?;
        if sessions.len() >= SESSION_CAP && !sessions.contains_key(&key) {
            let oldest = sessions
                .iter()
                .min_by_key(|(_, r)| r["updated_at"].as_u64())
                .ok_or(CORRUPT)?
                .0
                .clone();
            sessions.remove(&oldest);
        }
        let row = &mut state["sessions"][&key];
        row["count"] = (count + 1).into();
        row["updated_at"] = now.into();
        Ok(json!({"ok":true,"count":count+1,"remaining":limit-count-1}))
    })
}
/// Only compensate a dispatch known not to have taken effect (JS uses a per-session counter).
pub fn release_reservation(home: &Path, session: &str, now: u64) -> StoreResult<u64> {
    let key = session_key(session);
    routing(home, now, |state| {
        let row = &mut state["sessions"][&key];
        let count = row["count"].as_u64().unwrap_or(0).saturating_sub(1);
        if count == 0 {
            remove(&mut state["sessions"], &key);
        } else {
            row["count"] = count.into();
            row["updated_at"] = now.into();
        }
        Ok(count)
    })
}
fn transient(input: &str) -> bool {
    let s = input.to_lowercase();
    [
        "too many requests",
        "429",
        "network",
        "timeout",
        "timed out",
        "econnrefused",
        "econnreset",
        "etimedout",
        "epipe",
        "socket",
    ]
    .iter()
    .any(|v| s.contains(v))
        || s.match_indices("rate").any(|(i, _)| {
            let tail = &s[i + 4..];
            tail.starts_with("limit")
                || tail
                    .chars()
                    .next()
                    .is_some_and(|c| tail[c.len_utf8()..].starts_with("limit"))
        })
}
/// Returns the active cooldown deadline (milliseconds) or zero.
pub fn record_target_outcome(
    home: &Path,
    target: &str,
    model: &str,
    status: &str,
    detail: &str,
    cfg: &Value,
    now: u64,
) -> StoreResult<u64> {
    let target = target.trim().to_lowercase();
    require(!target.is_empty() && !target.contains("::"), INVALID)?;
    let model = model.trim();
    let key = format!(
        "{target}::{}",
        if model.eq_ignore_ascii_case("inherit") {
            ""
        } else {
            model
        }
    );
    let threshold = cfg["failureThreshold"]
        .as_u64()
        .filter(|n| (1..=10).contains(n))
        .unwrap_or(2);
    let duration = |k: &str, default| {
        cfg[k]
            .as_u64()
            .filter(|n| *n > 0)
            .unwrap_or(default)
            .min(DAY)
    };
    let window = duration("windowMs", 900_000);
    let ttl = duration("durationMs", 300_000);
    routing(home, now, |state| {
        if status == "done" {
            remove(&mut state["cooldowns"], &key);
            return Ok(0);
        }
        if cfg["enabled"] == false || !(matches!(status, "error" | "timeout") || transient(detail))
        {
            return Ok(0);
        }
        let row = &mut state["cooldowns"][&key];
        let failures = super::rows(row, "failures")?;
        failures.retain(|v| v.as_u64().is_some_and(|t| t >= now.saturating_sub(window)));
        failures.push(now.into());
        let until = if failures.len() as u64 >= threshold {
            timestamp(now + ttl)?;
            now + ttl
        } else {
            row["cooled_until"].as_u64().unwrap_or(0)
        };
        row["cooled_until"] = until.into();
        row["updated_at"] = now.into();
        row["last_reason"] = reason(if detail.trim().is_empty() {
            status
        } else {
            detail
        })
        .into();
        Ok(until)
    })
}
pub fn reset_routing_state(
    home: &Path,
    target: Option<&str>,
    model: Option<&str>,
    sessions: bool,
    all: bool,
    now: u64,
) -> StoreResult<usize> {
    let target = target.unwrap_or_default().trim().to_lowercase();
    let model = model.unwrap_or_default().trim();
    timestamp(now)?;
    let file = home.join("routing-state.json");
    require(file.is_absolute(), INVALID)?;
    if !file.try_exists().map_err(io_error)? {
        return Ok(0);
    }
    named(&file, |state| {
        require(state["version"].is_null() || state["version"] == 1, CORRUPT)?;
        if all || sessions {
            state["sessions"] = json!({});
        }
        let mut removed = 0;
        if let Some(map) = state["cooldowns"].as_object_mut() {
            map.retain(|key, _| {
                let (t, m) = key.split_once("::").unwrap_or((key, ""));
                let matches =
                    all || ((target.is_empty() || t == target) && (model.is_empty() || m == model));
                if matches {
                    removed += 1;
                }
                !matches
            });
        }
        state["version"] = 1.into();
        prune(state, now)?;
        Ok(removed)
    })
}

pub fn cache_models(
    home: &Path,
    target: &str,
    probe: &Value,
    now: u64,
    at: &str,
) -> StoreResult<()> {
    require(matches!(target, "agy" | "grok"), INVALID)?;
    let fetched = probe["fetched_at"].as_u64().ok_or(INVALID)?;
    timestamp(fetched)?;
    timestamp(now)?;
    named(&home.join("models-cache.json"), |cache| {
        if cache["version"] != 3 {
            cache["targets"] = json!({});
        }
        let entries = cache["targets"].as_object_mut().ok_or(CORRUPT)?;
        if let Some(old) = entries.get(target) {
            let previous = old["fetched_at"].as_u64().unwrap_or(0);
            if previous > fetched
                || (!probe["warning"].is_null()
                    && old["warning"].is_null()
                    && previous.saturating_add(21_600_000) > now)
            {
                return Err(STALE);
            }
        }
        entries.retain(|k, _| matches!(k.as_str(), "agy" | "grok"));
        entries.insert(target.into(), probe.clone());
        cache["version"] = 3.into();
        cache["updated_at"] = at.into();
        Ok(())
    })
}
pub fn pin_target(home: &Path, target: &str, pin: Option<&Value>, at: &str) -> StoreResult<()> {
    require(agent(target), INVALID)?;
    named(&home.join("targets.json"), |data| {
        let mut pins = group(&data["targets"])?;
        if let Some(pin) = pin {
            pins[target] = pin.clone();
        } else {
            remove(&mut pins, target);
        }
        data["targets"] = pins;
        data["updated_at"] = at.into();
        Ok(())
    })
}
pub fn register_repo_trajectory(
    home: &Path,
    common: &Path,
    root: &Path,
    dir: &Path,
    at: &str,
) -> StoreResult<()> {
    require(
        common.is_absolute() && root.is_absolute() && dir.is_absolute(),
        INVALID,
    )?;
    let common = common.to_str().ok_or(INVALID)?;
    let file = home
        .join("repo-index")
        .join(format!("{}.json", &hash(common.as_bytes())[..16]));
    named(&file, |data| {
        require(
            data["common_git_dir"].is_null() || data["common_git_dir"] == common,
            CORRUPT,
        )?;
        data["common_git_dir"] = common.into();
        let entries = super::rows(data, "trajectories")?;
        let path = dir.to_str().ok_or(INVALID)?;
        let i = entries
            .iter()
            .position(|item| item["trajectory_dir"] == path)
            .unwrap_or(entries.len());
        if i == entries.len() {
            entries.push(json!({"trajectory_dir":path}));
        }
        entries[i]["workspace_root"] = root.to_str().ok_or(INVALID)?.into();
        entries[i]["updated_at"] = at.into();
        Ok(())
    })
}
