//! Collect Git facts; core owns path normalization, range selection, budgets and stats.
use super::{Control, Value, delivery, fs, json, list, text};
use braid_core::{
    process::SpawnSpec,
    reader::workspace::repo_root,
    worker::{Ask, Stop, run_ask},
};
use braid_runtime::targets::resolve_git_binary;
use std::{io::Read, path::Path};

struct Git<'a> {
    binary: &'a Path,
    root: &'a Path,
}

impl Git<'_> {
    fn read(&self, args: &[&str]) -> Option<String> {
        let mut spec = SpawnSpec::new(self.binary);
        spec.cwd = Some(self.root.to_owned());
        spec.args = [
            "--no-optional-locks",
            "--literal-pathspecs",
            "-c",
            "core.quotepath=false",
            "-c",
            "core.fsmonitor=false",
        ]
        .into_iter()
        .chain(args.iter().copied())
        .map(str::to_owned)
        .collect();
        spec.env_overrides
            .insert("GIT_TERMINAL_PROMPT".into(), "0".into());
        // A stale or empty .git marker must not turn into a diff of an enclosing repo.
        if let Some(parent) = self.root.parent().and_then(Path::to_str) {
            spec.env_overrides
                .insert("GIT_CEILING_DIRECTORIES".into(), parent.to_owned());
        }
        spec.env_remove = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]
            .map(str::to_owned)
            .into();
        let output = run_ask(Ask {
            spec,
            input: None,
            timeout: Some("10s"),
            readonly: true,
        })
        .ok()?;
        let status = output.execution;
        let prefix = args.first() == Some(&"diff") && status.stop == Some(Stop::OutputLimit);
        if !status.cleanup.confirmed
            || (!prefix && (status.stop.is_some() || status.exit_code != Some(0)))
        {
            return None;
        }
        let data = String::from_utf8_lossy(&output.stdout);
        let text = match args.first().copied() {
            Some("ls-files") => data.as_ref(),
            Some("diff") => {
                let patch = data.trim();
                // Retain one extra character so core can signal truncation.
                &patch[..patch.ceil_char_boundary(65537)]
            }
            _ => data.trim(),
        };
        (!text.is_empty()).then(|| text.to_owned())
    }

    fn commit(&self, name: &str) -> Option<String> {
        if name.is_empty() || name.starts_with('-') || name.contains(['\0', '\r', '\n']) {
            return None;
        }
        self.read(&[
            "rev-parse",
            "--verify",
            "--quiet",
            "--end-of-options",
            &format!("{name}^{{commit}}"),
        ])
        .filter(|head| head.bytes().all(|b| b.is_ascii_hexdigit()))
    }

    fn branch_base(&self, facts: &mut Value) -> Option<String> {
        let symbolic = self.read(&["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
        let origin = symbolic
            .as_deref()
            .and_then(|s| s.strip_prefix("refs/remotes/"));
        for name in origin
            .into_iter()
            .chain(["origin/main", "origin/master", "main", "master"])
        {
            let Some(head) = self.commit(name) else {
                continue;
            };
            if !name.starts_with("origin/") && facts["head"] == head {
                continue;
            }
            if let Some(base) = self.read(&["merge-base", &head, "HEAD"]) {
                facts["origin_head"] = json!(name);
                facts["refs"] = json!({(name):{"head":head,"merge_base":base}});
                return Some(base);
            }
        }
        None
    }

    fn untracked(&self, files: &[&str]) -> Vec<Value> {
        let mut args = vec!["ls-files", "--others", "--exclude-standard", "-z", "--"];
        args.extend_from_slice(files);
        let Some(paths) = self.read(&args) else {
            return vec![];
        };
        let Ok(root) = self.root.canonicalize() else {
            return vec![];
        };
        let mut previews = vec![];
        let mut bytes = 0;
        for path in paths.split_terminator('\0') {
            if path.is_empty() || (!files.is_empty() && !files.contains(&path)) {
                continue;
            }
            let file = root.join(path);
            // Do not follow a symlink in the final component or a parent out of the repo.
            let Ok(meta) = fs::symlink_metadata(&file) else {
                continue;
            };
            if !meta.is_file()
                || meta.len() > 16384
                || !file.canonicalize().is_ok_and(|p| p.starts_with(&root))
            {
                continue;
            }
            let mut buf = Vec::new();
            if fs::File::open(file)
                .and_then(|f| f.take(16385).read_to_end(&mut buf))
                .is_err()
                || buf.contains(&0)
                || buf.len() > 16384
            {
                continue;
            }
            previews.push(json!({"path":path, "text":String::from_utf8_lossy(&buf)}));
            // Even an empty preview has a mandatory unified-diff header.
            bytes += buf.len() + 48;
            if files.is_empty() && bytes > 65536 {
                break;
            }
        }
        previews
    }

    fn populate(&self, row: &Value, facts: &mut Value, mode: &str) {
        let job = &row["job"];
        let live = self.commit("HEAD");
        facts["head"] = json!(live);
        facts["is_git"] = json!(
            live.is_some()
                || self
                    .read(&["rev-parse", "--is-inside-work-tree"])
                    .as_deref()
                    == Some("true")
        );
        if text(&job["branch"]).is_empty()
            && let Some(name) = self.read(&["rev-parse", "--abbrev-ref", "HEAD"])
        {
            facts["branch"] = name.into();
        }
        let base = text(&job["base_head"]);
        let end = text(&job["end_head"]);
        let mut files = Vec::new();
        let normalized;
        let range = match mode {
            "turn" => {
                let (Some(a), Some(b)) = (self.commit(base), self.commit(end)) else {
                    return;
                };
                facts["commits"] = json!([base, end]);
                if base == end {
                    return;
                }
                format!("{a}..{b}")
            }
            "branch" => {
                let Some(start) = self.branch_base(facts) else {
                    return;
                };
                start
            }
            _ => {
                let Some(head) = live else { return };
                let range = if let Some(start) = self.commit(base) {
                    facts["commits"] = json!([base]);
                    start
                } else {
                    head
                };
                normalized = delivery::diff(row, facts, "workspace");
                files.extend(list(&normalized["files"]).iter().map(text));
                if files.is_empty() {
                    return;
                }
                range
            }
        };
        let mut args = vec!["diff", "--no-ext-diff", "--no-textconv", &range, "--"];
        args.extend_from_slice(&files);
        let patch = self.read(&args).unwrap_or_default();
        if mode != "turn" && patch.len() <= 65536 {
            facts["untracked"] = Value::Array(self.untracked(&files));
        }
        facts[format!("{mode}_diff")] = patch.into();
    }
}

pub(super) fn project(ctx: &Control, mut row: Value) -> Value {
    let mode = match text(&ctx.payload["mode"]).trim() {
        m @ ("branch" | "turn") => m,
        _ => "workspace",
    };
    if mode == "turn" {
        for key in ["base_head", "end_head"] {
            let h = text(&row["job"][key]).trim();
            row["job"][key] = json!((!h.is_empty()).then_some(h));
        }
    }
    let cwd = row["job"]["cwd"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map_or(ctx.workspace.as_path(), Path::new);
    let mut facts = json!({"workspace":ctx.workspace,"branch":"none"});
    if let Ok(root) = repo_root(cwd, None) {
        facts["root"] = json!(root);
        if root.join(".git").exists()
            && let Some(binary) = resolve_git_binary()
        {
            Git {
                binary: &binary,
                root: &root,
            }
            .populate(&row, &mut facts, mode);
        }
    }
    delivery::diff(&row, &facts, mode)
}
