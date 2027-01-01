use super::{Control, Failure, fail, home, text};
use braid_core::{
    reader::workspace,
    retention::worktree::{Created, ManagedRepo},
};
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    process::{Command, Stdio},
};

fn git(root: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(braid_runtime::targets::resolve_git_binary()?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    for var in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
    ] {
        cmd.env_remove(var);
    }
    let result = cmd
        .current_dir(root)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .arg("--no-optional-locks")
        .args(args)
        .output()
        .ok()?;
    result.status.success().then(|| {
        String::from_utf8_lossy(&result.stdout)
            .trim_end_matches(['\r', '\n'])
            .to_owned()
    })
}

fn managed(root: &Path, branch: &str) -> Option<bool> {
    let common = workspace::git_common_dir(root).ok()??;
    let main = common.parent()?;
    let dir = workspace::workspace_trajectory_dir(&home(), main).ok()?;
    let (slug, hash) = dir.file_name()?.to_str()?.rsplit_once('-')?;
    let bucket = home()
        .join("worktrees")
        .join(format!("{slug}-{}", hash.get(..10)?));
    if root.parent() != Some(&bucket)
        || bucket.is_symlink()
        || bucket.parent()?.is_symlink()
        || root.is_symlink()
        || branch.strip_prefix("braid/")? != root.file_name()?.to_str()?
    {
        return Some(false);
    }
    let expected = format!("branch refs/heads/{branch}");
    Some(
        git(main, &["worktree", "list", "--porcelain", "-z"])?
            .split("\0\0")
            .any(|row| {
                row.split('\0').any(|field| {
                    field
                        .strip_prefix("worktree ")
                        .is_some_and(|p| Path::new(p) == root)
                }) && row.split('\0').any(|field| field == expected)
            }),
    )
}

pub(in super::super) fn probe(root: &Path, prior: &Value, facts: &mut Value, handoff: bool) {
    if prior["branch"].is_string()
        || prior["worktree_path"].is_string()
        || prior["worktree_branch"].is_string()
    {
        let branch = git(root, &["rev-parse", "--abbrev-ref", "HEAD"]);
        facts["worktreeMatch"] = json!(
            prior["worktree_path"].is_string()
                && branch.as_deref().and_then(|b| managed(root, b)) == Some(true)
        );
        facts["branch"] = json!(branch);
    }
    if handoff {
        let base = prior["base_head"].as_str().unwrap_or("HEAD");
        if !base.starts_with('-') && !base.chars().any(char::is_control) {
            facts["diffStat"] = json!(git(root, &["diff", "--no-ext-diff", "--stat", base, "--"]));
        }
    }
}

pub(super) struct Tree {
    pub(super) facts: Value,
    repo: ManagedRepo,
    receipt: Created,
}

impl Tree {
    pub(super) fn rollback(&self, err: Failure) -> Failure {
        if self
            .repo
            .rollback_unstarted(&self.receipt, true)
            .is_ok_and(|r| r.ok)
        {
            err
        } else {
            fail(409, "Dispatch failed; worktree rollback incomplete.")
        }
    }
}

fn name(raw: &str, child: &str) -> String {
    let mut out = String::new();
    let mut sep = false;
    for c in raw.trim().chars() {
        if c.is_ascii_alphanumeric() || "._-".contains(c) {
            out.push(c);
            sep = false;
        } else if !sep {
            out.push('-');
            sep = true;
        }
    }
    let out = out.trim_matches('-');
    if out.is_empty() || out.eq_ignore_ascii_case("auto") {
        format!("wt-{}", &child[child.len() - 6..])
    } else {
        out.chars().take(48).collect()
    }
}

pub(super) fn create(
    ctx: &Control,
    root: &Path,
    spec: &Value,
    prior: &Value,
    child: &str,
) -> Result<Option<Tree>, Failure> {
    if !matches!(ctx.action.as_str(), "send" | "fork") {
        return Ok(None);
    }
    let p = &ctx.payload;
    let raw = match &p["worktree"] {
        Value::Null | Value::Bool(false) => return Ok(None),
        Value::String(s) if s.trim().is_empty() => return Ok(None),
        Value::Bool(true) => "auto",
        Value::String(s) => s,
        _ => {
            return Err(fail(
                400,
                "Invalid worktree: expected a name, auto or boolean.",
            ));
        }
    };
    let base = if ctx.action == "fork" {
        let explicit = if p["baseCommit"].is_null() {
            &p["base_commit"]
        } else {
            &p["baseCommit"]
        };
        if !explicit.is_null() && !explicit.is_string() {
            return Err(fail(400, "Invalid base commit: expected a string."));
        }
        let anchor = [explicit, &prior["end_head"], &prior["base_head"]]
            .into_iter()
            .map(|v| text(v).trim())
            .find(|s| !s.is_empty())
            .ok_or_else(|| {
                let hint = "pass --base-commit <sha|ref> to fork with --worktree.";
                fail(
                    400,
                    format!(
                        "Job \"{}\" has no end_head/base_head git anchor; {hint}",
                        ctx.id()
                    ),
                )
            })?;
        Some(anchor)
    } else {
        None
    };
    let name = name(raw, child);
    let rel = Path::new(text(&spec["cwd"]))
        .strip_prefix(root)
        .map_err(|_| fail(409, "Workspace changed."))?;
    let error = |_: std::io::Error| fail(400, "Failed to create git worktree.");
    fs::create_dir_all(home()).map_err(error)?;
    let repo = ManagedRepo::open(&home(), root).map_err(error)?;
    let mirror = p["mirrorEnv"] == true || p["mirror_env"] == true;
    let plan = repo
        .plan_worktree_create(&name, base, rel, mirror)
        .or_else(|err| {
            if err.to_string() != "existing_worktree" {
                return Err(err);
            }
            let next = format!("{name}-{}", &child[child.len() - 4..]);
            repo.plan_worktree_create(&next, base, rel, mirror)
        })
        .map_err(error)?;
    let receipt = repo.create(&plan).map_err(error)?;
    Ok(Some(Tree {
        facts: json!(plan),
        repo,
        receipt,
    }))
}
