//! Layered settings, including the distinction between explicit settings and builtin defaults.
use super::{ReadResult, error, ordered::Order, read_file, workspace::workspace_trajectory_dir};
use crate::ErrorCategory::InvalidInput;
use serde::Serialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

mod catalog;
mod draft;
mod drivers;
use super::ordered::segment;
pub use catalog::*;
pub use drivers::*;

static REGISTRY: LazyLock<(Value, Order)> = LazyLock::new(|| {
    let (mut data, keys) = Order::parse(include_bytes!("registry.json")).unwrap();
    for id in keys.keys("agents") {
        data["builtin"]["agents"][id] = json!({"enabled":true});
        for group in ["defaults", "mappings"] {
            data["builtin"][group][id] = data["agents"][id][group].clone();
        }
    }
    (data, keys)
});

pub fn registry() -> &'static Value {
    &REGISTRY.0
}
pub fn agent_ids() -> &'static [String] {
    REGISTRY.1.keys("agents")
}
pub fn is_agent_enabled(config: &Value, id: &str) -> bool {
    config["agents"][id.trim().to_lowercase()]["enabled"] != false
}

pub struct ConfigPaths {
    pub home: PathBuf,
    pub legacy: Option<PathBuf>,
    /// Host-resolved explicitConfigPath or BRAID_CONFIG, never relative to the reader's cwd.
    pub explicit: Option<PathBuf>,
}

impl ConfigPaths {
    pub fn new(user: &Path, braid_home: Option<&Path>, config_dir: Option<&Path>) -> Self {
        let custom = braid_home
            .filter(|p| !p.as_os_str().is_empty())
            .or(config_dir.filter(|p| !p.as_os_str().is_empty()));
        Self {
            home: custom
                .map(PathBuf::from)
                .unwrap_or_else(|| user.join(".braid")),
            legacy: custom
                .is_none()
                .then(|| user.join(".config").join("braid").join("config.json")),
            explicit: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveConfig {
    pub config: Value,
    pub loaded_files: Vec<PathBuf>,
    pub sources: Vec<Value>,
    pub overrides: Value,
    pub provenance: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routing_layers: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routing_layers_json: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub global_routing_ui: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub global_routing_ui_json: Option<String>,
    /// Same order as loaded_files. Never send the raw files to a presentation layer.
    #[serde(skip)]
    pub raw_layers: Vec<Value>,
}

pub fn load_effective_config(
    paths: &ConfigPaths,
    root: Option<&Path>,
    include_routing: bool,
) -> ReadResult<EffectiveConfig> {
    load_config_with_draft(paths, root, include_routing, None)
}

/// `draft` is the sparse routingDraft JSON, applied in memory at the global layer only.
pub fn load_config_with_draft(
    paths: &ConfigPaths,
    root: Option<&Path>,
    include_routing: bool,
    draft: Option<&[u8]>,
) -> ReadResult<EffectiveConfig> {
    let mut result = EffectiveConfig {
        config: registry()["builtin"].clone(),
        loaded_files: vec![],
        sources: vec![],
        overrides: json!({}),
        provenance: vec![
            json!({"provenance":"builtin","path":null,"keys":REGISTRY.1.keys("builtin")}),
        ],
        routing_layers: include_routing.then(Vec::new),
        routing_layers_json: include_routing.then(Vec::new),
        global_routing_ui: include_routing.then(|| json!({})),
        global_routing_ui_json: None,
        raw_layers: vec![],
    };
    let mut candidates = Vec::new();
    if let Some(file) = &paths.legacy {
        candidates.push(("legacy_global", file.clone()));
    }
    candidates.push(("global", paths.home.join("config.json")));
    if let Some(root) = root {
        candidates.push((
            "trajectory",
            workspace_trajectory_dir(&paths.home, root)?.join("config.json"),
        ));
        candidates.push(("workspace", root.join(".braid").join("config.json")));
        candidates.push(("workspace", root.join("braid.config.json")));
    }
    if let Some(file) = &paths.explicit {
        candidates.push(("explicit", file.clone()));
    }
    let mut workspace_loaded = false;
    let mut profile_ids = Vec::new();
    for (scope, path) in candidates {
        if scope == "workspace" && workspace_loaded {
            continue;
        }
        let bytes = read_file(&path)?;
        let parsed = bytes.as_deref().and_then(|b| Order::parse(b).ok());
        let preview = draft.filter(|_| scope == "global");
        let (mut data, mut order) = match parsed.filter(|(v, _)| v.is_object()) {
            Some(layer) => layer,
            None if scope == "explicit" || (include_routing && bytes.is_some()) => {
                return Err(error(InvalidInput));
            }
            None if preview.is_some() => (Value::Null, Order::default()),
            _ => continue,
        };
        if let Some(input) = preview {
            result.raw_layers.push(data.clone());
            if data.is_null() {
                data = json!({});
            }
            draft::apply(&mut data, &mut order, input)?;
        }
        if scope == "workspace" {
            workspace_loaded = true;
        }
        if let Some(layers) = &mut result.routing_layers
            && let Some(routing) = data.get("routing")
        {
            if !routing.is_object() {
                return Err(error(InvalidInput));
            }
            layers.push(json!({"scope":scope,"path":path,"routing":routing}));
            if let Some(raw_layers) = &mut result.routing_layers_json {
                raw_layers.push(order.to_json_string("routing", routing));
            }
        }
        let mut layer = Layer {
            scope,
            path: &path,
            order: &order,
            keys: vec![],
            overrides: &mut result.overrides,
        };
        layer.merge(&mut result.config, &data, &mut profile_ids);
        if scope == "global"
            && let Some(ui) = &mut result.global_routing_ui
        {
            for key in &layer.keys {
                if key == "ui.profileOrder" {
                    ui["profileOrder"] = result.config["ui"]["profileOrder"].clone();
                } else if let Some(group) = key.strip_prefix("ui.scenarioOrder.") {
                    ui["scenarioOrder"][group] =
                        result.config["ui"]["scenarioOrder"][group].clone();
                }
            }
            result.global_routing_ui_json = Some(order.to_json_string("ui", ui));
        }
        let mut source = json!({"scope":scope,"path":path,"keys":layer.keys});
        result.sources.push(source.clone());
        source["provenance"] = if scope == "legacy_global" {
            "global"
        } else {
            scope
        }
        .into();
        result.provenance.push(source);
        result.loaded_files.push(path);
        if preview.is_none() {
            result.raw_layers.push(data);
        }
    }
    Ok(result)
}

struct Layer<'a> {
    scope: &'a str,
    path: &'a Path,
    order: &'a Order,
    keys: Vec<String>,
    overrides: &'a mut Value,
}

fn permission(v: &Value) -> bool {
    matches!(v.as_str(), Some("restricted" | "unrestricted"))
}
fn safe(s: &str) -> bool {
    !matches!(s, "" | "__proto__" | "constructor" | "prototype")
}
fn range(v: &Value, min: u64, max: u64) -> bool {
    v.as_u64().is_some_and(|n| (min..=max).contains(&n))
}

fn unique(items: &mut Vec<Value>, v: Value) {
    if !items.contains(&v) {
        items.push(v);
    }
}

fn strings(v: &Value) -> Option<Value> {
    let mut out = Vec::new();
    for item in v.as_array()? {
        let s = item.as_str()?.trim();
        if !s.is_empty() {
            unique(&mut out, s.into());
        }
    }
    Some(Value::Array(out))
}

fn mode(v: &Value) -> bool {
    matches!(v.as_str(), Some("off" | "suggest" | "auto_safe"))
}

fn scenario_field(k: &str, v: &Value) -> Option<Value> {
    match k {
        "mode" if mode(v) => Some(v.clone()),
        "requireIsolation"
            if matches!(v.as_str(), Some("none" | "readonly" | "worktree" | "any")) =>
        {
            Some(v.clone())
        }
        "effort" => Some(v.as_str()?.trim())
            .filter(|s| !s.is_empty())
            .map(Value::from),
        "autoSafe" | "useAskModel" if v.is_boolean() => Some(v.clone()),
        "candidates" | "allow" | "deny" => strings(v),
        _ => None,
    }
}

fn valid_cooldown(k: &str, v: &Value) -> bool {
    match k {
        "enabled" => v.is_boolean(),
        "failureThreshold" => range(v, 1, 10),
        "windowMs" | "durationMs" => range(v, 1, 604800000),
        _ => false,
    }
}

fn short(s: &str) -> String {
    s.trim().chars().take(64).collect()
}

fn display_order(v: &Value, kind: &str) -> Option<Value> {
    let mut out = Vec::new();
    for item in v.as_array()? {
        let s = item.as_str()?;
        if !safe(s.trim()) || (kind == "agentOrder" && registry()["agents"][s].is_null()) {
            return None;
        }
        if matches!(kind, "profileOrder" | "scenarioOrder") {
            unique(&mut out, s.trim().into());
        } else if s != "inherit" {
            unique(&mut out, s.into());
        }
    }
    (!out.is_empty()).then_some(Value::Array(out))
}

fn callback(key: &str, v: &Value) -> Option<Value> {
    match key {
        "webhookIdempotent" if v.is_boolean() => Some(v.clone()),
        "timeoutMs" if range(v, 500, 30000) => Some(v.clone()),
        "webhookUrl" | "command" if v.is_null() => Some(Value::Null),
        "command" => Some(v.as_str()?.trim())
            .filter(|s| !s.is_empty())
            .map(Value::from),
        "webhookUrl" => {
            let url = v.as_str()?.trim();
            if url.is_empty() {
                return Some(Value::Null);
            }
            let (scheme, rest) = url.split_once("://")?;
            let host = rest.split(['/', '?', '#']).next()?;
            (matches!(scheme.to_lowercase().as_str(), "http" | "https")
                && !host.is_empty()
                && !host.contains(char::is_whitespace))
            .then(|| url.into())
        }
        "events" => {
            let mut events = Vec::new();
            for item in v.as_array()? {
                if !matches!(
                    item.as_str()?,
                    "done" | "error" | "crashed" | "canceled" | "attention" | "waiting_approval"
                ) {
                    return None;
                }
                unique(&mut events, item.clone());
            }
            (!events.is_empty()).then_some(Value::Array(events))
        }
        _ => None,
    }
}

impl Layer<'_> {
    fn routing(&mut self, out: &mut Value, data: &Value, ids: &mut Vec<String>) {
        if self.scope != "global" {
            for profile in out["profiles"].as_object_mut().unwrap().values_mut() {
                self.routing_fields(profile, data, "routing", true);
            }
        }
        if let Some(active) = data.get("activeProfile") {
            let id = active.as_str().map(short).unwrap_or_default();
            if active.is_null() || (active.is_string() && (id.is_empty() || safe(&id))) {
                out["activeProfile"] = if id.is_empty() {
                    Value::Null
                } else {
                    id.into()
                };
                self.record("routing.activeProfile", &out["activeProfile"]);
            }
        }
        if data["profiles"].is_object() {
            for raw in self.order.keys("routing.profiles") {
                let id = short(raw);
                let entry = &data["profiles"][raw];
                if !safe(&id) || !entry.is_object() {
                    continue;
                }
                if !ids.contains(&id) {
                    ids.push(id.clone());
                }
                let profile = &mut out["profiles"][&id];
                if profile.is_null() {
                    *profile = json!({"denyPaths":[],"denyPatterns":[]});
                }
                if let Some(label) = entry["label"].as_str().filter(|s| !s.trim().is_empty()) {
                    profile["label"] = short(label).into();
                }
                self.routing_fields(
                    profile,
                    entry,
                    &format!("routing.profiles.{}", segment(raw)),
                    false,
                );
            }
            self.record("routing.profiles", &json!(ids));
        }
        self.routing_fields(out, data, "routing", false);
    }

    fn routing_fields(&mut self, out: &mut Value, data: &Value, path: &str, inherited: bool) {
        let top = path == "routing" && !inherited;
        for k in [
            "mode",
            "candidates",
            "autoSafeScenarios",
            "maxAutoDelegatesPerSession",
            "cooldown",
        ] {
            let v = &data[k];
            match k {
                "mode" if mode(v) => out[k] = v.clone(),
                "candidates" | "autoSafeScenarios" => {
                    let Some(list) = strings(v) else { continue };
                    out[k] = list;
                }
                "maxAutoDelegatesPerSession" => {
                    let Some(n) = v.as_i64().filter(|n| *n <= 20) else {
                        continue;
                    };
                    out[k] = n.max(0).into();
                }
                "cooldown" if v.is_object() => {
                    if out[k].is_null() {
                        out[k] = json!({});
                    }
                    for (key, raw) in v.as_object().unwrap() {
                        if valid_cooldown(key, raw) {
                            out[k][key] = raw.clone();
                        }
                    }
                }
                _ => continue,
            }
            if top {
                self.record(&format!("routing.{k}"), &out[k]);
            }
        }
        if data["scenarios"].is_object() {
            if out["scenarios"].is_null() {
                out["scenarios"] = json!({});
            }
            for raw in self.order.keys(&format!("{path}.scenarios")) {
                let name = raw.trim();
                let item = &data["scenarios"][raw];
                if !safe(name) || !item.is_object() {
                    continue;
                }
                let dst = &mut out["scenarios"][name];
                if dst.is_null() {
                    *dst = json!({});
                }
                for field in self
                    .order
                    .keys(&format!("{path}.scenarios.{}", segment(raw)))
                {
                    if let Some(v) = scenario_field(field, &item[field]) {
                        if top {
                            self.record(&format!("routing.scenarios.{name}.{field}"), &v);
                        }
                        dst[field] = v;
                    }
                }
            }
        }
        if inherited {
            return;
        }
        for k in ["denyPaths", "denyPatterns"] {
            if let Some(Value::Array(list)) = strings(&data[k])
                && !list.is_empty()
            {
                for item in list {
                    unique(out[k].as_array_mut().unwrap(), item);
                }
                if top {
                    self.record(&format!("routing.{k}"), &out[k]);
                }
            }
        }
    }

    fn record(&mut self, key: &str, value: &Value) {
        self.overrides[key] = json!({"value":value,"source":self.path,"scope":self.scope});
        self.keys.push(key.into());
    }

    fn merge(&mut self, out: &mut Value, data: &Value, profiles: &mut Vec<String>) {
        for k in [
            "permissions",
            "defaultReadonly",
            "updateCheck",
            "maxRetainedJobs",
            "maxRetainedDays",
            "pruneDeletedHostSessions",
            "dshReportReinject",
        ] {
            let v = &data[k];
            if match k {
                "permissions" => permission(v),
                "maxRetainedJobs" => range(v, 1, 500),
                "maxRetainedDays" => range(v, 0, 365),
                _ => v.is_boolean(),
            } {
                out[k] = v.clone();
                self.record(k, v);
            }
        }
        for group in ["agents", "defaults", "mappings"] {
            for id in self.order.keys(group) {
                let source = &data[group][id];
                if !source.is_object() || (group == "agents" && registry()["agents"][id].is_null())
                {
                    continue;
                }
                let target = &mut out[group][id];
                if target.is_null() {
                    *target = json!({});
                }
                let prefix = format!("{group}.{id}");
                for key in self.order.keys(&format!("{group}.{}", segment(id))) {
                    target[key] = source[key].clone();
                    self.record(&format!("{prefix}.{key}"), &source[key]);
                }
                if group == "defaults" {
                    for (old, k) in [("sendModel", "model"), ("sendEffort", "effort")] {
                        if source[old].as_str().is_some_and(|s| !s.is_empty())
                            && source.get(k).is_none()
                        {
                            target[k] = source[old].clone();
                            self.record(&format!("{prefix}.{k}"), &source[old]);
                        }
                    }
                }
            }
        }
        for k in self.order.keys("timeouts") {
            if matches!(k.as_str(), "send" | "ask" | "stall") {
                out["timeouts"][k] = data["timeouts"][k].clone();
                self.record(&format!("timeouts.{k}"), &data["timeouts"][k]);
            }
        }
        self.ui(&mut out["ui"], &data["ui"]);
        let c = &data["callbacks"];
        if c.get("webhookUrl")
            .is_some_and(|v| *v != out["callbacks"]["webhookUrl"])
        {
            out["callbacks"]
                .as_object_mut()
                .unwrap()
                .remove("webhookIdempotent");
            self.overrides
                .as_object_mut()
                .unwrap()
                .remove("callbacks.webhookIdempotent");
        }
        for k in self.order.keys("callbacks") {
            if let Some(v) = callback(k, &c[k]) {
                self.record(&format!("callbacks.{k}"), &v);
                out["callbacks"][k] = v;
            }
        }
        if data["routing"].is_object() {
            self.routing(&mut out["routing"], &data["routing"], profiles);
        }
    }

    fn ui(&mut self, out: &mut Value, data: &Value) {
        for k in self.order.keys("ui") {
            let value = match k.as_str() {
                "agentOrder" | "profileOrder" => display_order(&data[k], k),
                "modelOrder" | "scenarioOrder" => {
                    for raw in self.order.keys(&format!("ui.{k}")) {
                        let id = if k == "modelOrder" {
                            raw.as_str()
                        } else {
                            raw.trim()
                        };
                        if !safe(id) || (k == "modelOrder" && registry()["agents"][id].is_null()) {
                            continue;
                        }
                        if let Some(order) = display_order(&data[k][raw], k) {
                            self.record(&format!("ui.{k}.{id}"), &order);
                            out[k][id] = order;
                        }
                    }
                    None
                }
                "lang"
                | "palette"
                | "theme"
                | "defaultScope"
                | "groupThreads"
                | "quickBarDefaultOpen"
                | "notifyOnFinish"
                | "soundOnFinish"
                | "hideCostWarnings"
                | "responseLanguage"
                | "showSecondaryAgents" => Some(data[k].clone()),
                _ => None,
            };
            if let Some(v) = value {
                self.record(&format!("ui.{k}"), &v);
                out[k] = v;
            }
        }
    }
}
