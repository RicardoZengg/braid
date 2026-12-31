//! Only a trusted host imports ESM (including module top-level effects).
use super::*;
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
};

pub struct Loader<'a> {
    pub workspace: &'a Path,
    pub home: &'a Path,
}
impl Loader<'_> {
    fn dirs(&self) -> [(&'static str, PathBuf); 2] {
        [
            ("workspace", self.workspace.join(".braid").join("flows")),
            ("global", self.home.join("flows")),
        ]
    }
    pub fn resolve(&self, name: &str) -> FlowResult<Value> {
        let name = name.trim();
        check(!name.is_empty(), "flow_not_found")?;
        if name.starts_with('.') || name.ends_with(".mjs") || name.contains(['/', '\\']) {
            let mut path =
                std::path::absolute(self.workspace.join(name)).map_err(|_| "flow_not_found")?;
            if path.is_dir() {
                path.push("flow.mjs");
            }
            check(path.is_file(), "flow_not_found")?;
            let base = if path.ends_with("flow.mjs") {
                path.parent().and_then(Path::file_name)
            } else {
                path.file_stem()
            };
            return Ok(
                json!({"name":base.and_then(|s|s.to_str()).unwrap_or("flow"),"filePath":path,"scope":"explicit"}),
            );
        }
        for (scope, dir) in self.dirs() {
            for p in [
                dir.join(name).join("flow.mjs"),
                dir.join(format!("{name}.mjs")),
            ] {
                if p.is_file() {
                    return Ok(json!({"name":name,"filePath":p,"scope":scope}));
                }
            }
        }
        Err("flow_not_found")
    }
    pub fn list(&self) -> Vec<Value> {
        let mut seen = HashSet::new();
        let mut out = vec![];
        for (scope, dir) in self.dirs() {
            let mut found = BTreeMap::new();
            for item in fs::read_dir(dir).into_iter().flatten().flatten() {
                let p = item.path();
                let name = item.file_name().to_string_lossy().into_owned();
                if p.join("flow.mjs").is_file() {
                    found.insert(name, p.join("flow.mjs"));
                } else if let Some(flat) = name.strip_suffix(".mjs")
                    && p.is_file()
                {
                    found.entry(flat.to_owned()).or_insert(p);
                }
            }
            for (name, path) in found {
                out.push(json!({"name":name,"scope":scope,"path":path,"shadowed":!seen.insert(name.clone())}));
            }
        }
        out
    }
    /// Template text comes from the host's packaged template, never a user path.
    pub fn init(
        &self,
        template: &str,
        name: &str,
        global: bool,
        force: bool,
        source: &str,
    ) -> FlowResult<Value> {
        check(
            matches!(template, "pr-review" | "bugfix-tdd") && key(name)? == name,
            "invalid_template",
        )?;
        let (scope, root) = if global {
            ("global", self.home)
        } else {
            ("workspace", self.workspace)
        };
        let mut dir = root.to_owned();
        if global {
            fs::create_dir_all(&dir).map_err(|_| "init_failed")?;
        }
        for part in [(!global).then_some(".braid"), Some("flows"), Some(name)]
            .into_iter()
            .flatten()
        {
            dir.push(part);
            if !dir.exists() {
                fs::create_dir(&dir).map_err(|_| "init_failed")?;
            }
            check(
                dir.is_dir()
                    && !dir.is_symlink()
                    && dir
                        .canonicalize()
                        .is_ok_and(|d| root.canonicalize().is_ok_and(|r| d.starts_with(r))),
                "invalid_stage_path",
            )?;
        }
        let file = dir.join("flow.mjs");
        check(!file.is_symlink(), "invalid_stage_path")?;
        let overwritten = file.exists();
        if force {
            crate::lock::write_atomic(&file, source.as_bytes()).map_err(|_| "init_failed")?;
        } else {
            fs::File::create_new(&file)
                .map_err(|_| "flow_exists")?
                .write_all(source.as_bytes())
                .map_err(|_| "init_failed")?;
        }
        Ok(
            json!({"ok":true,"template":template,"scope":scope,"name":name,"filePath":file,"overwritten":overwritten}),
        )
    }
}

/// No target lookup, process launch or file writes. `facts` is a trusted target inventory.
pub fn validate(kind: &str, source: &str, facts: &Value) -> FlowResult<Value> {
    if kind == "functional" {
        return Ok(json!({"ok":true,"kind":kind,"errors":[],"warnings":[]}));
    }
    check(kind == "staged", "invalid_flow_export")?;
    let def = staged::Definition::parse(source)?;
    let mut seen = HashSet::new();
    let (mut targets, mut errors, mut warnings) = (vec![], vec![], vec![]);
    let mut count = 0;
    for stage in list(&def.value()["stages"]) {
        for t in list(&stage["tasks"]) {
            count += 1;
            for id in [&t["target"], &t["retry"]["handoffTo"]]
                .into_iter()
                .filter_map(Value::as_str)
            {
                if !seen.insert(id) {
                    continue;
                }
                let enabled = facts[id]["enabled"] != false;
                let found = facts[id]["binary_found"] == true;
                if !enabled {
                    errors.push(json!({"code":"target_disabled","target":id}));
                }
                if !found {
                    warnings.push(json!({"code":"target_binary_missing","target":id}));
                }
                targets.push(json!({"id":id,"enabled":enabled,"binary_found":found}));
            }
        }
    }
    Ok(
        json!({"ok":errors.is_empty(),"kind":kind,"targets":targets,"warnings":warnings,"errors":errors,
        "stages":trace::graph(&def,&Value::Null)["stages"],"stage_count":list(&def.value()["stages"]).len(),"task_count":count,"definition_hash":def.value()["definitionHash"]}),
    )
}
