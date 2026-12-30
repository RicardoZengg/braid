use super::{array, nonempty, redaction, text, truthy, utf16_prefix};
use crate::MAX_JS_SAFE_INTEGER;
use serde_json::{Value, json};

fn depth(v: &Value) -> u64 {
    let s = text(v).trim();
    v.as_u64()
        .unwrap_or_else(|| {
            if !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()) {
                s.parse().unwrap_or(MAX_JS_SAFE_INTEGER)
            } else {
                0
            }
        })
        .min(MAX_JS_SAFE_INTEGER)
}

fn session(req: &Value, facts: &Value) -> (Option<String>, String, &'static str) {
    let env = &facts["env"];
    let mut host = nonempty(&req["callerHost"])
        .or_else(|| nonempty(&env["BRAID_CALLER_HOST"]))
        .map(|s| {
            match s.to_lowercase().as_str() {
                "antigravity" => "agy",
                "codex-cli" | "codex-mcp-client" => "codex",
                "deepseek-harness" => "dsh",
                "claude-code" => "claude",
                "grok-cli" => "grok",
                other => other,
            }
            .to_owned()
        });
    let explicit = nonempty(&req["sessionId"]).or_else(|| nonempty(&req["sessionKey"]));
    let mut id = explicit.or_else(|| nonempty(&env["BRAID_CALLER_SESSION_ID"]));
    if id.is_none() && matches!(host.as_deref(), None | Some("agy")) {
        id = nonempty(&env["ANTIGRAVITY_CONVERSATION_ID"]);
        if id.is_some() {
            host = Some("agy".into());
        }
    }
    if let Some(id) = id {
        let key = match utf16_prefix(id, 160) {
            "__proto__" | "constructor" | "prototype" => "default",
            other => other,
        };
        return (
            host,
            key.into(),
            if explicit.is_some() {
                "explicit"
            } else {
                "host"
            },
        );
    }
    let workspace = text(&facts["workspaceKey"]);
    let key = format!("workspace:{workspace}:{}", host.as_deref().unwrap_or("cli"));
    (host, key, "host_workspace")
}

fn path(raw: &str, base: &str, windows: bool) -> String {
    let mut s = raw.trim().replace('\\', "/");
    let drive = |s: &str| matches!(s.as_bytes(),[a,b':',b'/',..] if a.is_ascii_alphabetic());
    if !base.is_empty() && !s.starts_with('/') && !drive(&s) {
        s = format!("{}/{s}", base.trim_end_matches('/'));
    }
    let prefix = if s.starts_with("//") {
        "//"
    } else if s.starts_with('/') {
        "/"
    } else {
        ""
    };
    let mut parts = vec![];
    for p in s.split('/') {
        match p {
            "" | "." => (),
            ".." if !parts.is_empty() && parts.last() != Some(&"..") => {
                parts.pop();
            }
            ".." if !prefix.is_empty() => (),
            _ => parts.push(p),
        }
    }
    let out = format!("{prefix}{}", parts.join("/"));
    if windows || drive(&s) || prefix == "//" {
        out.to_lowercase()
    } else {
        out
    }
}

fn strings(v: &Value) -> impl Iterator<Item = &str> {
    array(v).iter().filter_map(nonempty)
}

fn rules(v: &Value) -> impl Iterator<Item = &str> {
    let valid = array(v).iter().all(Value::is_string);
    strings(v).filter(move |_| valid)
}

fn denied(req: &Value, facts: &Value, policy: &Value, profile: &Value) -> Vec<String> {
    let windows = facts["windows"].as_bool().unwrap_or(cfg!(windows));
    let cwd = path(
        nonempty(&facts["cwd"]).unwrap_or(text(&req["cwd"])),
        "",
        windows,
    );
    let mut paths = vec![cwd.clone()];
    paths.extend(strings(&req["files"]).map(|file| path(file, &cwd, windows)));
    let prompt = text(&req["prompt"]).to_lowercase();
    let mut matched = vec![];
    for (key, label) in [("denyPaths", "deny_path"), ("denyPatterns", "deny_pattern")] {
        for rule in rules(&policy[key]).chain(rules(&profile[key])) {
            let hit = if key == "denyPaths" {
                let r = path(rule, &cwd, windows);
                !r.is_empty()
                    && paths.iter().any(|p| {
                        p == &r
                            || p.strip_prefix(&r)
                                .is_some_and(|tail| r == "/" || tail.starts_with('/'))
                    })
            } else {
                prompt.contains(&rule.to_lowercase())
            };
            let item = format!("{label}:{rule}");
            if hit && !matched.contains(&item) {
                matched.push(item);
            }
        }
    }
    matched
}

fn mode(v: &Value) -> Option<&str> {
    v.as_str()
        .filter(|s| matches!(*s, "off" | "suggest" | "auto_safe"))
}

#[derive(Default)]
struct Isolation {
    readonly: bool,
    worktree: bool,
    any: bool,
}

impl Isolation {
    fn new(req: &Value, scenario: &Value) -> Self {
        let mut need = Self {
            readonly: truthy(&req["requireReadonly"]),
            worktree: truthy(&req["requireWorktree"]),
            any: false,
        };
        for v in [&req["isolation"], &scenario["requireIsolation"]] {
            match text(v).trim().to_lowercase().as_str() {
                "readonly" => need.readonly = true,
                "worktree" => need.worktree = true,
                "any" => need.any = true,
                _ => (),
            }
        }
        need
    }

    fn label(&self) -> &'static str {
        match (self.readonly, self.worktree, self.any) {
            (true, true, _) => "readonly+worktree",
            (true, _, _) => "readonly",
            (_, true, _) => "worktree",
            (_, _, true) => "any",
            _ => "none",
        }
    }

    fn choose(&self, candidate: &Value, req: &Value) -> Option<&'static str> {
        let options = &candidate["isolation_options"];
        if !self.worktree && !truthy(&req["worktree"]) {
            if strings(options).any(|s| s == "readonly") {
                return Some("readonly");
            }
            if self.readonly {
                return None;
            }
        }
        strings(options)
            .any(|s| s == "worktree")
            .then_some("worktree")
    }
}

// AGY persists the effort-qualified model. A tier override must not inherit a different
// tier's cooldown; base model and shortcut aliases still match legacy records.
fn channels(
    id: &str,
    model: &str,
    effort: &str,
    required: Option<&str>,
    config: &Value,
    reasons: &mut Vec<&'static str>,
) -> Vec<String> {
    let mapped = config["mappings"][id][model].as_str().unwrap_or(model);
    let mut names = vec![mapped.to_owned(), model.to_owned()];
    if id != "agy" || reasons.contains(&"unsupported_effort") || model == "inherit" {
        return names;
    }
    let mapped = if mapped.is_empty() {
        "gemini-4-hydrogen-medium"
    } else {
        mapped
    };
    let lower = mapped.to_ascii_lowercase();
    let gemini = lower
        .strip_prefix("gemini-")
        .is_some_and(|s| s.starts_with(|c: char| c.is_ascii_digit()));
    if !gemini
        && !["claude-opus-", "claude-sonnet-", "claude-haiku-"]
            .iter()
            .any(|prefix| lower.starts_with(prefix))
    {
        return names;
    }
    let suffix = lower
        .rsplit_once('-')
        .filter(|(_, v)| matches!(*v, "low" | "medium" | "high" | "xhigh"));
    let family = suffix.map_or(lower.as_str(), |(family, _)| family);
    let xhigh = gemini
        && !matches!(
            family,
            "gemini-4-carbon"
                | "gemini-4-argon"
                | "gemini-3.8-flash"
                | "gemini-3.7-flash"
                | "gemini-3.6-flash"
                | "gemini-3.5-flash"
        );
    if required
        .is_some_and(|s| !(matches!(s, "low" | "medium" | "high") || (xhigh && s == "xhigh")))
    {
        reasons.push("unsupported_effort");
        return names;
    }
    let selected = effort.to_lowercase();
    let tier = match selected.as_str() {
        "" | "inherit" if suffix.is_some() => return names,
        "" | "inherit" => nonempty(&config["defaults"]["agy"]["effort"])
            .filter(|e| *e != "inherit")
            .unwrap_or("medium"),
        "low" | "medium" | "high" => &selected,
        "max" | "xhigh" => {
            if xhigh {
                "xhigh"
            } else {
                "high"
            }
        }
        _ => {
            reasons.push("invalid_model_config");
            return names;
        }
    };
    let resolved = format!("{}-{tier}", &mapped[..family.len()]);
    if resolved != mapped && suffix.is_some() {
        names.clear();
    }
    names.insert(0, resolved);
    names
}

fn targets(v: &Value) -> Vec<String> {
    let mut out = vec![];
    for id in strings(v).map(str::to_lowercase) {
        if !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

/// `facts` holds config, ordered registry, availability, workspace, time and routing state.
/// A recommendation is never a reservation or an authorization to dispatch.
pub fn evaluate_route(req: &Value, facts: &Value) -> Value {
    let config = &facts["config"];
    let policy = &config["routing"];
    let active = nonempty(&policy["activeProfile"]).filter(|id| policy["profiles"][id].is_object());
    let profile = active.map_or(&Value::Null, |id| &policy["profiles"][id]);
    let setting = |key: &str| {
        let val = &profile[key];
        if match key {
            "candidates" | "autoSafeScenarios" => val.is_array(),
            "scenarios" => val.is_object(),
            _ => !val.is_null(),
        } {
            val
        } else {
            &policy[key]
        }
    };
    let scenario = nonempty(&req["scenario"]).unwrap_or("default");
    let sc = &setting("scenarios")[scenario];
    let global = mode(&policy["mode"]).unwrap_or("suggest");
    let base = mode(&profile["mode"]).unwrap_or(global);
    let effective = if global == "off" || base == "off" {
        "off"
    } else {
        mode(&sc["mode"]).unwrap_or(base)
    };
    let depth = depth(&req["depth"]).max(depth(&facts["env"]["BRAID_ROUTING_DEPTH"]));
    let (host, key, scope) = session(req, facts);
    let state = &facts["routingState"];
    let used = state["sessions"][key]["count"].as_u64().unwrap_or_default();
    let limit = setting("maxAutoDelegatesPerSession")
        .as_i64()
        .filter(|n| *n <= 20)
        .unwrap_or(3)
        .max(0) as u64;
    let remaining = limit.saturating_sub(used);
    let redaction = redaction::detection(text(&req["prompt"]));
    let secrets = redaction["has_secrets"] == true;
    let isolation = Isolation::new(req, sc);
    let label = isolation.label();
    let mut out = json!({"mode":effective,"decision":"keep_local","scenario":scenario,
        "caller_host":host,"session_scope":scope,"required_isolation":label,"routing_depth":depth,
        "session_budget":{"used":used,"limit":limit,"remaining":remaining},"redaction":redaction,
        "recommended":null,"candidates":[],"excluded":[]});
    let auto = effective == "auto_safe";
    let mut matched = if effective == "off" {
        out["summary"] = json!("Routing is disabled (mode: off); keep work local.");
        vec!["mode:off".to_owned()]
    } else if auto && depth >= 1 {
        out["summary"] = json!(format!(
            "Auto-safe dispatch is locked at nested routing depth {depth}; keep work local."
        ));
        vec!["nested_depth_locked".to_owned()]
    } else {
        denied(req, facts, policy, profile)
    };
    if !matched.is_empty() {
        if out["summary"].is_null() {
            out["summary"] = json!(format!(
                "Routing blocked by {} deny rule(s); keep work local.",
                matched.len()
            ));
        }
        out["matched_rules"] = json!(matched);
        return out;
    }
    if let Some(id) = active {
        matched.push(format!("profile:{id}"));
    }
    let specs = &facts["agentSpecs"];
    let scenario_list = targets(&sc["candidates"]);
    let configured = targets(setting("candidates"));
    let allow = targets(&sc["allow"]);
    let deny = targets(&sc["deny"]);
    let discovered = targets(&facts["targetOrder"]);
    let (chain, source) = if !array(&sc["candidates"]).is_empty() {
        (&scenario_list, "scenario_candidate")
    } else if !array(setting("candidates")).is_empty() {
        (&configured, "configured_candidate")
    } else {
        (&discovered, "default_discovery")
    };
    let required = nonempty(&req["effort"]).or_else(|| nonempty(&sc["effort"]));
    let cooldown = profile["cooldown"]
        .get("enabled")
        .unwrap_or(&policy["cooldown"]["enabled"])
        != false;
    let git = facts["isGitRepo"] == true;
    let mut eligible = vec![];
    let mut excluded = vec![];
    let mut cooled = false;
    for id in chain {
        let mut reasons = vec![];
        if deny.contains(id) {
            reasons.push("scenario_denied");
        }
        if !allow.is_empty() && !allow.contains(id) {
            reasons.push("scenario_not_allowed");
        }
        let Some(spec) = specs.get(id) else {
            reasons.push("unknown_target");
            excluded.push(json!({"target":id,"reasons":reasons}));
            continue;
        };
        let named = scenario_list.contains(id) || configured.contains(id) || allow.contains(id);
        let caps = &spec["capabilities"];
        let readonly = truthy(&caps["readonly"]);
        let defaults = &config["defaults"][id];
        let ask = (sc["useAskModel"] == true)
            .then_some(&defaults["askModel"])
            .filter(|v| truthy(v));
        let model = [
            &req["model"],
            ask.unwrap_or(&Value::Null),
            &defaults["model"],
            &spec["defaults"]["model"],
        ]
        .into_iter()
        .find(|v| truthy(v))
        .unwrap_or(&Value::Null);
        let effort = required
            .or_else(|| defaults["effort"].as_str())
            .or_else(|| spec["defaults"]["effort"].as_str());
        if required.is_some_and(|e| !array(&caps["efforts"]).iter().any(|v| v == e)) {
            reasons.push("unsupported_effort");
        }
        let aliases = channels(
            id,
            text(model),
            effort.unwrap_or(""),
            required,
            config,
            &mut reasons,
        );
        let until = aliases.iter().filter(|_| cooldown).find_map(|m| {
            let m = if m.trim().eq_ignore_ascii_case("inherit") {
                ""
            } else {
                m.trim()
            };
            state["cooldowns"][format!("{id}::{m}")]["cooled_until"]
                .as_u64()
                .filter(|t| *t > facts["now"].as_u64().unwrap_or_default())
        });
        if until.is_some() {
            cooled = true;
            reasons.push("channel_in_cooldown");
        }
        if config["agents"][id]["enabled"] == false {
            reasons.push("agent_disabled");
        }
        if host.as_ref() == Some(id) {
            reasons.push("caller_host_self");
        }
        if matches!(id.as_str(), "claude" | "grok")
            && config["ui"]["showSecondaryAgents"] != true
            && !named
        {
            reasons.push("secondary_agent_hidden");
        }
        if !strings(&facts["available"]).any(|s| s == id) {
            reasons.push("binary_unavailable");
        }
        if isolation.readonly && !readonly {
            reasons.push("missing_readonly_capability");
        }
        if isolation.worktree && !git {
            reasons.push("worktree_requires_git_repo");
        }
        if isolation.any && !readonly && !git {
            reasons.push("isolation_unavailable");
        }
        if !reasons.is_empty() {
            let mut item = json!({"target":id,"reasons":reasons});
            if until.is_some() {
                item["cooled_until"] = json!(until);
            }
            excluded.push(item);
            continue;
        }
        let mut options = vec![];
        if readonly {
            options.push("readonly");
        }
        if git {
            options.push("worktree");
        }
        reasons.push(source);
        if named {
            reasons.push("explicitly_named");
        }
        if isolation.readonly {
            reasons.push("readonly_capable");
        }
        if isolation.worktree {
            reasons.push("worktree_available");
        }
        if isolation.any {
            let reason = if readonly {
                "readonly_capable"
            } else {
                "worktree_available"
            };
            if !reasons.contains(&reason) {
                reasons.push(reason);
            }
        }
        if required.is_some() {
            reasons.push("effort_supported");
        }
        if ask.is_some() && !truthy(&req["model"]) {
            reasons.push("scenario_ask_model");
        }
        eligible.push(json!({"target":id,"model":model,"effort":effort,
            "isolation_options":options,"reasons":reasons}));
    }
    let mut recommended = eligible.first();
    let mut decision = if recommended.is_some() {
        "suggest"
    } else {
        "keep_local"
    };
    let mut blockers = vec![];
    let mut chosen = "";
    if auto {
        let whitelist = rules(setting("autoSafeScenarios")).any(|s| s == scenario)
            || sc["autoSafe"] == true
            || (sc["mode"] == "auto_safe" && sc["autoSafe"] != false);
        if !whitelist {
            blockers.push("auto_safe_not_whitelisted");
        }
        if secrets {
            blockers.push("secrets_detected_block_auto_safe");
        }
        let strong = eligible
            .iter()
            .find_map(|c| isolation.choose(c, req).map(|opt| (c, opt)));
        if strong.is_none() {
            blockers.push("auto_safe_requires_isolation");
        }
        if remaining == 0 {
            blockers.push("session_budget_exhausted");
        }
        if let Some((c, opt)) = strong
            && blockers.is_empty()
        {
            decision = "auto_safe";
            recommended = Some(c);
            chosen = opt;
            out["auto_safe_isolation"] = json!(opt);
        } else if cooled {
            blockers.push("channel_in_cooldown");
        }
        matched.extend(blockers.iter().map(|s| s.to_string()));
    } else if cooled {
        matched.push("channel_in_cooldown".into());
    }
    let selected = recommended.map_or("", |c| text(&c["target"]));
    if let Some(rank) = chain.iter().position(|s| s == selected)
        && rank > 0
    {
        let skipped: Vec<_> = chain[..rank]
            .iter()
            .map(|id| {
                excluded
                    .iter()
                    .find(|v| v["target"] == id.as_str())
                    .cloned()
                    .unwrap_or_else(
                        || json!({"target":id,"reasons":["auto_safe_requires_isolation"]}),
                    )
            })
            .collect();
        out["fallback"] = json!({"skipped":skipped,"selected":selected});
    }
    let part = if label == "none" {
        String::new()
    } else {
        format!(" with isolation {label}")
    };
    let mut summary = match decision {
        "auto_safe" => format!(
            "Auto-safe dispatch selected {selected} for scenario \"{scenario}\" \
            with {chosen} isolation; {remaining} session slot(s) left."
        ),
        "suggest" => format!(
            "Suggested {selected} for scenario \"{scenario}\"{part}; \
            {} candidate(s) excluded.",
            excluded.len()
        ),
        _ => format!("No eligible candidate for scenario \"{scenario}\"{part}; keep work local."),
    };
    if !blockers.is_empty() {
        summary += &format!(" Auto-safe unavailable: {}.", blockers.join(", "));
    }
    if secrets {
        summary += &format!(
            " {} potential secret(s) detected and redacted.",
            redaction["detected_count"]
        );
    }
    out["summary"] = json!(summary);
    out["decision"] = json!(decision);
    out["recommended"] = json!(recommended);
    out["candidates"] = Value::Array(eligible);
    out["excluded"] = Value::Array(excluded);
    out["matched_rules"] = json!(matched);
    out
}
