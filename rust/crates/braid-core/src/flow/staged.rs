//! Parse the original JS JSON bytes before serde_json::Value can sort object keys.
use super::*;
use std::collections::HashSet;

pub struct Definition {
    value: Value,
    canonical: String,
    ancestors: Vec<HashSet<String>>,
}

fn paths(v: &Value) -> FlowResult<()> {
    for k in [
        "output",
        "artifact",
        "artifacts",
        "script",
        "scriptPath",
        "script_path",
        "worktree",
    ] {
        for s in std::iter::once(&v[k])
            .chain(list(&v[k]))
            .filter_map(Value::as_str)
        {
            let p = s.trim().replace('\\', "/");
            check(
                !p.starts_with('/')
                    && p.as_bytes().get(1) != Some(&b':')
                    && !p.split('/').any(|x| x == ".."),
                "invalid_stage_path",
            )?;
        }
    }
    Ok(())
}
fn reference<'a>(
    stages: &[Value],
    stage: &'a Value,
    task: &'a Value,
) -> FlowResult<(&'a str, Option<&'a str>)> {
    let name = key(text(stage))?;
    let prior = stages
        .iter()
        .find(|s| s["key"] == name)
        .ok_or("unknown_stage")?;
    let task = if task.is_null() {
        None
    } else {
        let k = key(text(task))?;
        check(
            list(&prior["tasks"]).iter().any(|t| t["key"] == k),
            "unknown_task",
        )?;
        Some(k)
    };
    Ok((name, task))
}
fn task(raw: &Value, stages: &[Value], ancestors: &HashSet<String>) -> FlowResult<Value> {
    paths(raw)?;
    let name = key(text(&raw["key"]))?;
    let target = target(text(&raw["target"]))?;
    let prompt = text(&raw["prompt"]).trim();
    check(!prompt.is_empty(), "invalid_stage:prompt")?;
    let pool = if present(&raw["pool"]) {
        key(text(&raw["pool"]))?
    } else {
        &target
    };
    schema::validate_definition(&raw["schema"])?;
    let mut inputs = vec![];
    for input in list(&raw["inputs"]) {
        let (s, t) = reference(stages, &input["stageKey"], first(&[&input["taskKey"]]))?;
        check(ancestors.contains(s), "invalid_stage:input_dependency")?;
        inputs.push(json!({"stageKey":s,"taskKey":t}));
    }
    let mut t = json!({"key":name,"target":target,"readonly":present(&raw["readonly"]),"mirrorEnv":present(&raw["mirrorEnv"]),
        "pool":pool,"prompt":prompt,"schema":raw["schema"],"inputs":inputs});
    for k in ["model", "effort", "timeout", "worktree", "verify"] {
        let val = match k {
            "verify" => json!(text(&raw[k]).trim()),
            "worktree" if raw[k].is_string() => json!(text(&raw[k]).trim()),
            _ => raw[k].clone(),
        };
        t[k] = first(&[&val]).clone();
    }
    if !raw["retry"].is_null() {
        t["retry"] = retry::normalize(raw)?;
    }
    crate::lifecycle::parse_valid_send_timeout(&t["timeout"], "none")?;
    Ok(t)
}

fn write_space(task: &Value) -> Option<String> {
    if task["readonly"] == true {
        return None;
    }
    let name = text(&task["worktree"]);
    if present(&task["worktree"]) && (name.is_empty() || name.eq_ignore_ascii_case("auto")) {
        return None;
    }
    let mut normalized = String::new();
    let mut invalid = false;
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || "._-".contains(c) {
            normalized.push(c.to_ascii_lowercase());
            invalid = false;
        } else if !invalid {
            normalized.push('-');
            invalid = true;
        }
    }
    Some(normalized.trim_matches('-').chars().take(48).collect())
}

pub(super) fn deps(stages: &[Value], i: usize) -> Vec<String> {
    let stage = &stages[i];
    if let Some(a) = stage["dependsOn"]
        .as_array()
        .or_else(|| stage["depends_on"].as_array())
    {
        a.iter().map(|k| text(k).to_owned()).collect()
    } else if i == 0 {
        vec![]
    } else {
        vec![text(&stages[i - 1]["key"]).to_owned()]
    }
}

impl Definition {
    pub fn value(&self) -> &Value {
        &self.value
    }
    pub fn canonical(&self) -> &str {
        &self.canonical
    }
    pub fn stages(&self) -> &[Value] {
        list(&self.value["stages"])
    }
    pub fn ancestors(&self, i: usize) -> &HashSet<String> {
        &self.ancestors[i]
    }
    pub fn parse(source: &str) -> FlowResult<Self> {
        let (raw, order) =
            order::Order::parse(source.as_bytes()).map_err(|_| "invalid_stage:json")?;
        let entries = list(&raw["stages"]);
        check(!entries.is_empty(), "invalid_stage:shape")?;
        for m in list(&raw["modules"]) {
            paths(m)?;
        }
        let mut def = json!({"pools":{}});
        let mut fields = order::Order::default();
        for k in [
            "stages",
            "pools",
            "definitionHash",
            "parallelStages",
            "onBranchFail",
        ] {
            fields.push("", k);
        }
        let parallel = raw["parallelStages"] == true;
        check(
            raw.get("parallelStages").is_none_or(Value::is_boolean),
            "invalid_stage:parallel",
        )?;
        if parallel {
            def["parallelStages"] = true.into();
        }
        if let Some(v) = raw.get("onBranchFail") {
            check(
                v == "failFast" || v == "settleAll",
                "invalid_stage:on_branch_fail",
            )?;
            def["onBranchFail"] = v.clone();
        }
        for k in order.keys("pools") {
            let pool = key(k)?;
            let v = &raw["pools"][k];
            let n = v
                .as_f64()
                .or_else(|| text(v).trim().parse().ok())
                .ok_or("invalid_stage:pool")?;
            check(
                n.fract() == 0. && (1.0..=crate::MAX_JS_SAFE_INTEGER as f64).contains(&n),
                "invalid_stage:pool",
            )?;
            fields.push("pools", pool);
            def["pools"][pool] = (n as u64).into();
        }
        let mut stages: Vec<Value> = vec![];
        let mut ancestors: Vec<HashSet<String>> = vec![];
        for (i, rs) in entries.iter().enumerate() {
            paths(rs)?;
            let name = key(text(&rs["key"]))?;
            check(!stages.iter().any(|s| s["key"] == name), "duplicate_stage")?;
            let title = text(&rs["title"]).trim();
            let mut s = json!({"key":name,"title":if title.is_empty(){name}else{title},"requiresApproval":present(&rs["requiresApproval"])});
            let path = format!("stages.{i}");
            for k in [
                "key",
                "title",
                "requiresApproval",
                "tasks",
                "dependsOn",
                "when",
                "verifyGate",
                "onFail",
            ] {
                fields.push(&path, k);
            }
            let mut parents = vec![];
            if let Some(d) = rs.get("dependsOn") {
                for v in d.as_array().ok_or("invalid_stage:depends_on")? {
                    let k = key(text(v))?;
                    if !parents.contains(&k) {
                        parents.push(k);
                    }
                }
                s["dependsOn"] = json!(parents);
            } else if i > 0 {
                parents.push(text(&stages[i - 1]["key"]));
            }
            let mut prior = HashSet::new();
            for dep in parents {
                let j = stages
                    .iter()
                    .position(|s| s["key"] == dep)
                    .ok_or("invalid_stage:depends_on")?;
                prior.insert(dep.to_owned());
                prior.extend(ancestors[j].iter().cloned());
            }
            if let Some(w) = rs.get("when") {
                let (stage, t) = reference(&stages, &w["stage"], &w["task"])?;
                check(
                    matches!(text(&w["status"]), "done" | "skipped" | "failed"),
                    "invalid_stage:when",
                )?;
                let mut when = json!({"stage":stage,"status":w["status"]});
                if let Some(t) = t {
                    when["task"] = t.into();
                }
                if !w["match"].is_null() {
                    check(!text(&w["match"]).is_empty(), "invalid_stage:when")?;
                    when["match"] = w["match"].clone();
                }
                for k in ["stage", "status", "task", "match"] {
                    fields.push(&format!("{path}.when"), k);
                }
                s["when"] = when;
            }
            if let Some(g) = rs.get("verifyGate") {
                check(g == "required", "invalid_stage:verify_gate")?;
                s["verifyGate"] = g.clone();
            }
            if !rs["onFail"].is_null() {
                let to = key(text(&rs["onFail"]["goto"]))?;
                check(
                    entries[i + 1..]
                        .iter()
                        .any(|s| text(&s["key"]).trim() == to),
                    "invalid_stage:on_fail",
                )?;
                s["onFail"] = json!({"goto":to});
            }
            let mut tasks: Vec<Value> = vec![];
            for (j, rt) in list(&rs["tasks"]).iter().enumerate() {
                let t = task(rt, &stages, &prior)?;
                check(
                    !tasks.iter().any(|x| x["key"] == t["key"]),
                    "duplicate_task",
                )?;
                let p = format!("{path}.tasks.{j}");
                for k in [
                    "key",
                    "target",
                    "model",
                    "effort",
                    "readonly",
                    "timeout",
                    "worktree",
                    "mirrorEnv",
                    "verify",
                    "pool",
                    "prompt",
                    "schema",
                    "inputs",
                    "retry",
                ] {
                    fields.push(&p, k);
                }
                for k in ["maxRounds", "onFail", "handoffContextPercent", "handoffTo"] {
                    fields.push(&format!("{p}.retry"), k);
                }
                copy_order(&order, &mut fields, &format!("{p}.schema"), &t["schema"]);
                if parallel && let Some(space) = write_space(&t) {
                    check(
                        !stages
                            .iter()
                            .filter(|s| !prior.contains(text(&s["key"])))
                            .flat_map(|s| list(&s["tasks"]))
                            .filter_map(write_space)
                            .any(|v| v == space),
                        "parallel_write_conflict",
                    )?;
                }
                tasks.push(t);
            }
            check(!tasks.is_empty(), "invalid_stage:tasks")?;
            s["tasks"] = tasks.into();
            stages.push(s);
            ancestors.push(prior);
        }
        def["stages"] = stages.into();
        let canonical = serde_json::to_string(&order::Wire(&def, &fields, ""))
            .map_err(|_| "invalid_stage:json")?;
        def["definitionHash"] = digest::hash(canonical.as_bytes())[..16].into();
        Ok(Self {
            value: def,
            canonical,
            ancestors,
        })
    }
    pub fn affected(&self, from: &str) -> FlowResult<Vec<String>> {
        let mut reset = vec![];
        for (i, s) in self.stages().iter().enumerate() {
            if s["key"] == from
                || reset.iter().any(|k: &String| {
                    self.ancestors[i].contains(k)
                        || s["when"]["stage"] == *k
                        || self
                            .stages()
                            .iter()
                            .any(|prev| prev["key"] == *k && prev["onFail"]["goto"] == s["key"])
                })
            {
                reset.push(text(&s["key"]).to_owned());
            }
        }
        check(!reset.is_empty(), "unknown_stage")?;
        Ok(reset)
    }
}

fn copy_order(src: &order::Order, dst: &mut order::Order, path: &str, v: &Value) {
    for k in src.keys(path) {
        dst.push(path, k);
        let segment = k.replace('%', "%25").replace('.', "%2E");
        copy_order(src, dst, &format!("{path}.{segment}"), &v[k]);
    }
    for (i, item) in list(v).iter().enumerate() {
        copy_order(src, dst, &format!("{path}.{i}"), item);
    }
}
