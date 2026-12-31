//! Discover both packaged and flat flow definitions without importing modules.
use super::{list, paths, render, text};
use braid_core::{
    flow::{loader, staged::Definition, trace},
    reader::policy,
};
use braid_runtime::targets::resolve_target_binary;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

// Keep YAML scalar handling and key order identical to the native CLI.
#[path = "../../../../braid-cli/src/commands/flow_inspect/yaml.rs"]
mod yaml;

const FORMATS: [&str; 4] = ["mjs", "json", "yaml", "yml"];

fn entry(dir: &Path) -> Option<PathBuf> {
    FORMATS
        .iter()
        .map(|ext| dir.join(format!("flow.{ext}")))
        .find(|file| file.is_file())
}

fn discover(root: &Path, home: &Path) -> Vec<Value> {
    let mut flows = vec![];
    let mut seen = HashSet::new();
    for (scope, dir) in [
        ("workspace", root.join(".braid").join("flows")),
        ("global", home.join("flows")),
    ] {
        let mut entries = BTreeMap::new();
        for item in fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = item.path();
            if path.is_dir()
                && let Some(file) = entry(&path)
            {
                entries.insert(item.file_name(), (0, file));
            } else if path.is_file()
                && let Some(name) = path.file_stem()
                && let Some(rank) = FORMATS
                    .iter()
                    .position(|ext| path.extension().is_some_and(|e| e == *ext))
                && entries.get(name).is_none_or(|(prev, _)| *prev > rank + 1)
            {
                entries.insert(name.to_owned(), (rank + 1, path));
            }
        }
        for (name, (_, file)) in entries {
            if let Some(name) = name.to_str()
                && file.to_str().is_some()
            {
                flows.push(json!({"name":name,"scope":scope,"path":file,"shadowed":!seen.insert(name.to_owned())}));
            }
        }
    }
    flows.sort_by_key(|flow| {
        (
            flow["scope"] == "global",
            text(&flow["name"]).to_lowercase(),
        )
    });
    flows
}

fn resolve(root: &Path, home: &Path, raw: &str) -> Result<Value, String> {
    if raw.starts_with('.')
        || raw.contains(['/', '\\'])
        || Path::new(raw)
            .extension()
            .is_some_and(|ext| FORMATS.iter().any(|s| ext.eq_ignore_ascii_case(s)))
    {
        let file = root.join(raw);
        let file = if file.is_dir() {
            entry(&file).ok_or_else(|| {
                format!("Flow directory \"{}\" is missing flow.mjs.", file.display())
            })?
        } else if file.is_file() {
            file
        } else {
            return Err(format!("Flow script not found: {}", file.display()));
        };
        let name = if file.file_stem().is_some_and(|s| s == "flow") {
            file.parent().and_then(Path::file_name)
        } else {
            file.file_stem()
        };
        return Ok(
            json!({"scope":"explicit", "name":name.and_then(|n|n.to_str()).unwrap_or("flow"), "path":file}),
        );
    }
    let mut found = discover(root, home)
        .into_iter()
        .find(|f| f["name"] == raw)
        .ok_or_else(|| {
            let mut message = format!("Flow \"{raw}\" not found. Checked:");
            for dir in [root.join(".braid").join("flows"), home.join("flows")] {
                message += &format!(
                    "\n  - {}\n  - {}",
                    dir.join(raw).join("flow.mjs").display(),
                    dir.join(format!("{raw}.mjs")).display()
                );
            }
            message
        })?;
    found.as_object_mut().unwrap().remove("shadowed");
    Ok(found)
}

fn source(file: &Path) -> Result<String, String> {
    let ext = file
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if !matches!(ext.as_str(), "json" | "yaml" | "yml") {
        return Err(
            "Only declarative JSON/YAML flows can be validated without executing JavaScript."
                .into(),
        );
    }
    let raw = fs::read_to_string(file).map_err(|e| e.to_string())?;
    let raw = raw.trim_start_matches('\u{feff}');
    if ext == "json" || raw.trim_start().starts_with('{') {
        Ok(raw.to_owned())
    } else {
        yaml::to_json(raw).map_err(str::to_owned)
    }
}

fn validate(raw: &str, root: &Path) -> Result<Value, String> {
    let def = match Definition::parse(raw) {
        Ok(def) => def,
        Err(code) => {
            let issue = if code == "invalid_stage:shape" {
                json!({"code":code,"message":"Staged workflow requires a non-empty `stages` array.","expected":"at least one stage","next_steps":["add a stage to the workflow"]})
            } else {
                json!({"code":code,"message":code,"expected":null,"next_steps":[]})
            };
            return Ok(json!({"ok":false,"kind":"staged","errors":[issue],"warnings":[]}));
        }
    };
    let config = policy::load_effective_config(&paths(), Some(root), false);
    let mut facts = json!({});
    for task in def.stages().iter().flat_map(|s| list(&s["tasks"])) {
        for target in [&task["target"], &task["retry"]["handoffTo"]]
            .into_iter()
            .filter_map(Value::as_str)
        {
            if facts[target].is_null() {
                let enabled = config
                    .as_ref()
                    .ok()
                    .is_none_or(|c| policy::is_agent_enabled(&c.config, target));
                facts[target] = json!({"enabled":enabled,"binary_found":resolve_target_binary(target).is_some()});
            }
        }
    }
    let mut out = loader::validate("staged", raw, &facts)?;
    for key in ["errors", "warnings"] {
        for issue in out[key].as_array_mut().unwrap() {
            let id = text(&issue["target"]);
            issue["message"] = if key == "errors" {
                format!("Target \"{id}\" is disabled in Braid config.")
            } else {
                format!("Target CLI \"{id}\" not found on PATH.")
            }
            .into();
        }
    }
    if let Err(e) = config {
        out["ok"] = false.into();
        out["errors"].as_array_mut().unwrap().insert(0, json!({"code":"config_load_error","message":super::core_error(e),"expected":null,"next_steps":[]}));
    }
    out["mermaid"] = render::dag(&trace::graph(&def, &Value::Null), &[]).into();
    Ok(out)
}

pub(super) fn query(args: &Value, root: &Path, home: &Path) -> Result<Value, String> {
    if text(&args["action"]).trim() == "list" {
        return Ok(json!({"workspace":root, "flows":discover(root, home)}));
    }
    let specifier = ["specifier", "path", "name", "id"]
        .into_iter()
        .map(|k| text(&args[k]).trim())
        .find(|s| !s.is_empty())
        .ok_or("`flow validate` requires `<flow-name-or-path.mjs>`")?;
    let resolved = match resolve(root, home, specifier) {
        Ok(found) => found,
        Err(message) => {
            return Ok(
                json!({"ok":false,"specifier":specifier,"errors":[{"code":"flow_not_found","message":message}],"warnings":[]}),
            );
        }
    };
    let mut out = match source(Path::new(text(&resolved["path"]))) {
        Ok(raw) => validate(&raw, root)?,
        Err(message) => {
            json!({"ok":false,"errors":[{"code":"flow_load_error","message":message}],"warnings":[]})
        }
    };
    for field in ["name", "path", "scope"] {
        out[field] = resolved[field].clone();
    }
    Ok(out)
}
