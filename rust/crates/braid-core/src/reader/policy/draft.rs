//! Sparse routing preview; null deletes within the global layer, not the inherited policy.
use super::{
    InvalidInput, Order, ReadResult, error, mode, range, safe, scenario_field, segment, short,
    strings, valid_cooldown,
};
use serde_json::{Value, json};

#[derive(Clone, Copy, PartialEq)]
enum Group {
    Routing,
    Profiles,
    Profile,
    Scenarios,
    Scenario,
    Cooldown,
}

impl Group {
    fn child(self, key: &str) -> ReadResult<Option<Self>> {
        use Group::*;
        Ok(match (self, key) {
            (Profiles, _) => Some(Profile),
            (Scenarios, _) => Some(Scenario),
            (Routing, "profiles") => Some(Profiles),
            (Routing | Profile, "scenarios") => Some(Scenarios),
            (Routing | Profile, "cooldown") => Some(Cooldown),
            (Routing, "activeProfile")
            | (Profile, "label")
            | (
                Routing | Profile,
                "mode"
                | "denyPaths"
                | "denyPatterns"
                | "autoSafeScenarios"
                | "candidates"
                | "maxAutoDelegatesPerSession",
            )
            | (
                Scenario,
                "mode" | "candidates" | "allow" | "deny" | "requireIsolation" | "effort"
                | "useAskModel" | "autoSafe",
            )
            | (Cooldown, "enabled" | "failureThreshold" | "durationMs" | "windowMs") => None,
            _ => return Err(error(InvalidInput)),
        })
    }

    fn field(self, k: &str, v: &Value) -> Option<Value> {
        match self {
            Self::Scenario => scenario_field(k, v),
            Self::Cooldown => valid_cooldown(k, v).then(|| v.clone()),
            _ => match k {
                "label" => Some(short(v.as_str()?))
                    .filter(|s| !s.is_empty())
                    .map(Value::from),
                "activeProfile" => Some(short(v.as_str()?))
                    .filter(|s| safe(s))
                    .map(Value::from),
                "mode" => mode(v).then(|| v.clone()),
                "maxAutoDelegatesPerSession" => range(v, 1, 20).then(|| v.clone()),
                _ => strings(v),
            },
        }
    }
}

struct Preview<'a> {
    incoming: Order,
    order: &'a mut Order,
}

impl Preview<'_> {
    fn merge(
        &mut self,
        group: Group,
        out: &mut Value,
        src: &Value,
        path: &str,
        from: &str,
    ) -> ReadResult<()> {
        use Group::*;
        if !src.is_object() {
            return Err(error(InvalidInput));
        }
        if !out.is_object() {
            *out = json!({});
        }
        for raw in self.incoming.keys(from).to_vec() {
            let field = if matches!(group, Profiles | Scenarios) {
                let id = short(&raw);
                if !safe(&id) {
                    return Err(error(InvalidInput));
                }
                id
            } else {
                raw.clone()
            };
            let k = field.as_str();
            let child = group.child(k)?;
            let v = &src[&raw];
            let mut remove = v.is_null()
                || (group == Routing
                    && k == "activeProfile"
                    && v.as_str().is_some_and(|s| s.trim().is_empty()));
            if !remove {
                if let Some(child) = child {
                    let next = format!("{path}.{}", segment(k));
                    let key = if from.is_empty() {
                        segment(&raw)
                    } else {
                        format!("{from}.{}", segment(&raw))
                    };
                    self.merge(child, &mut out[k], v, &next, &key)?;
                    remove = matches!(child, Profiles | Scenarios) && out[k] == json!({});
                } else {
                    out[k] = group.field(k, v).ok_or(error(InvalidInput))?;
                }
            }
            if remove {
                out.as_object_mut().unwrap().remove(k);
            }
            self.order.update(path, k, remove);
        }
        if group == Routing
            && src.get("profiles").is_some()
            && let Some(id) = out["activeProfile"].as_str()
            && out["profiles"].get(id).is_none()
        {
            out.as_object_mut().unwrap().remove("activeProfile");
        }
        Ok(())
    }
}

pub(super) fn apply(data: &mut Value, order: &mut Order, bytes: &[u8]) -> ReadResult<()> {
    let (src, incoming) = Order::parse(bytes).map_err(|_| error(InvalidInput))?;
    if !src.is_null() {
        Preview { incoming, order }.merge(
            Group::Routing,
            &mut data["routing"],
            &src,
            "routing",
            "",
        )?;
    }
    if src.is_null() || data["routing"] == json!({}) {
        data.as_object_mut().unwrap().remove("routing");
    }
    Ok(())
}
