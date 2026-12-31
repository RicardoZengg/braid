//! Managed worktree inventory and non-mutating preflight. ManagedRepo runs git, so
//! the MCP read path supplies filesystem evidence directly to the core projection.
mod board;
mod git;

pub(super) use board::{control, inventory};

use super::{core_error, jobs, now_ms, paths, redact, text};
use braid_core::{
    board::usage,
    reader::{
        state,
        workspace::{self, Workspace},
    },
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

const MERGE_NOTE: &str = "Commit-tree preflight only (git merge-tree --write-tree): moves no refs and leaves both working trees untouched, but writes temporary tree objects into the Git object database. Dirty working-tree state is reported separately.";
const DETACHED_NOTE: &str = "Main repository HEAD is detached; pass targetRef / --target <ref> to name the target branch. No merge was performed.";
const UNSUPPORTED_NOTE: &str =
    "Commit-tree comparison unavailable without git merge-tree; no merge was attempted.";

fn same_path(a: &Path, b: &Path) -> bool {
    a == b
        || (cfg!(windows)
            && a.to_string_lossy()
                .replace('/', "\\")
                .eq_ignore_ascii_case(&b.to_string_lossy().replace('/', "\\")))
}

pub(super) fn checkout(root: &Path) -> (Option<String>, bool) {
    let Ok(repo) = Repo::open(root) else {
        return (None, false);
    };
    if same_path(root, &repo.main) {
        return (git::head(&repo.common, &repo.common).0, false);
    }
    let admin = repo
        .registry()
        .ok()
        .and_then(|entries| entries.into_iter().find(|(path, _)| same_path(root, path)));
    if let Some((_, admin)) = admin {
        let branch = git::head(&repo.common, &admin).0;
        let managed = branch.as_deref().is_some_and(|b| b.starts_with("braid/"));
        return (branch, managed);
    }
    (None, false)
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        if c == Component::ParentDir {
            out.pop();
        } else {
            out.push(c);
        }
    }
    out
}

fn directories(dir: &Path) -> Result<Vec<PathBuf>, String> {
    if dir.is_symlink() {
        return Err("unsafe worktree path".into());
    }
    let mut items = vec![];
    if dir.try_exists().map_err(|e| e.to_string())? {
        for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if entry.file_type().map_err(|e| e.to_string())?.is_dir()
                && entry.path().to_str().is_some()
            {
                items.push(entry.path());
            }
        }
    }
    Ok(items)
}

struct Repo {
    main: PathBuf,
    common: PathBuf,
    bucket: PathBuf,
}

impl Repo {
    fn open(root: &Path) -> Result<Self, String> {
        let common = workspace::git_common_dir(root)
            .map_err(core_error)?
            .unwrap_or_else(|| root.join(".git"));
        let main = common.parent().unwrap_or(root).to_owned();
        let home = paths().home;
        let dir = workspace::workspace_trajectory_dir(&home, &main).map_err(core_error)?;
        let (slug, hash) = dir
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(|s| s.rsplit_once('-'))
            .ok_or("invalid trajectory")?;
        let bucket = home
            .join("worktrees")
            .join(format!("{slug}-{}", &hash[..10]));
        if bucket.parent().is_some_and(Path::is_symlink) || bucket.is_symlink() {
            return Err("unsafe worktree path".into());
        }
        Ok(Self {
            main,
            common,
            bucket,
        })
    }

    fn inside(&self, path: &Path) -> bool {
        path.parent().is_some_and(|p| same_path(p, &self.bucket)) && !path.is_symlink()
    }

    fn registry(&self) -> Result<BTreeMap<PathBuf, PathBuf>, String> {
        let mut items = BTreeMap::new();
        for admin in directories(&self.common.join("worktrees"))? {
            let Some(raw) = git::metadata(&admin.join("gitdir")) else {
                continue;
            };
            let link = normalize(&admin.join(raw));
            let Some(path) = link.parent() else { continue };
            if !link.ends_with(".git")
                || !self.inside(path)
                || !git::metadata(&admin.join("commondir"))
                    .is_some_and(|raw| same_path(&normalize(&admin.join(raw)), &self.common))
            {
                continue;
            }
            // Keep stale registrations visible, but require a reciprocal link for live rows.
            if path.exists()
                && !git::metadata(&link).is_some_and(|s| {
                    s.strip_prefix("gitdir:")
                        .is_some_and(|raw| same_path(&normalize(&path.join(raw.trim())), &admin))
                })
            {
                continue;
            }
            items.insert(self.bucket.join(path.file_name().unwrap()), admin);
        }
        Ok(items)
    }

    fn list(&self) -> Result<Value, String> {
        let mut items: BTreeMap<_, _> = directories(&self.bucket)?
            .into_iter()
            .map(|p| (p, None))
            .collect();
        items.extend(
            self.registry()?
                .into_iter()
                .map(|(path, admin)| (path, Some(admin))),
        );
        let mut rows = vec![];
        let (main_branch, target) = git::head(&self.common, &self.common);
        for (path, admin) in items {
            if !self.inside(&path) {
                continue;
            }
            let name = path.file_name().unwrap().to_string_lossy();
            let exists = path.exists();
            let (branch, head) = admin
                .as_ref()
                .map(|a| git::head(&self.common, a))
                .unwrap_or_default();
            let branch = branch.unwrap_or_else(|| format!("braid/{name}"));
            let mut row = json!({"name":name,"path":path,"branch":branch,"exists":exists,
                "registered":admin.is_some(),"dirty":false,"dirty_count":0,"merged_into_head":null,"idle_days":null});
            if exists {
                let commit = head.as_deref().and_then(|h| git::commit(&self.common, h));
                let dirty = commit
                    .as_ref()
                    .and_then(|c| git::dirty(&self.common, admin.as_ref()?, &path, c));
                let count = dirty
                    .as_ref()
                    .and_then(|d| d["dirty_files"].as_array())
                    .map(Vec::len);
                row["dirty"] = json!(count.map(|n| n > 0));
                row["dirty_count"] = json!(count);
                if let (Some(_), Some(target), Some(head), Some(c)) =
                    (&main_branch, &target, &head, &commit)
                {
                    if head == target
                        || git::commit(&self.common, target)
                            .is_some_and(|main| main.parents.contains(head))
                    {
                        row["merged_into_head"] = json!(true);
                    } else if c.parents.contains(target) {
                        row["merged_into_head"] = json!(false);
                    }
                }
                let stamp = commit.and_then(|c| c.time?.checked_mul(1000)).or_else(|| {
                    let time = fs::metadata(&path).ok()?.modified().ok()?;
                    Some(time.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
                });
                row["idle_days"] = json!(stamp.map(|t| now_ms().saturating_sub(t) / 86_400_000));
            }
            rows.push(row);
        }
        Ok(json!({"ok":true,"repo_root":self.main,"bucket_dir":self.bucket,"worktrees":rows}))
    }

    fn preflight(&self, target: &str, label: &str) -> Result<Value, String> {
        let path = normalize(&self.bucket.join(target));
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let mut facts = json!({"name":name,"path":path,"branch":format!("braid/{name}"),
            "target_ref":null,"target_head":null,"worktree_head":null,"inside_bucket":self.inside(&path),
            "dirty_breakdown":{"staged":[],"unstaged":[],"untracked":[]}});
        let fail = |facts: &Value, error: String| {
            let mut p = usage::preflight(facts);
            p["error"] = json!(error);
            p["note"] = json!("");
            Ok(p)
        };
        if target.is_empty() {
            for key in ["name", "path", "branch"] {
                facts[key] = Value::Null;
            }
            return fail(&facts, "Worktree name or path is required.".into());
        }
        if facts["inside_bucket"] != true {
            return fail(
                &facts,
                format!("Refusing to preflight path outside managed worktree directory: {target}"),
            );
        }
        if !path.exists() {
            return fail(
                &facts,
                format!("Worktree \"{name}\" directory does not exist."),
            );
        }
        facts["exists"] = json!(true);
        let registry = self.registry()?;
        let Some((_, admin)) = registry.iter().find(|(key, _)| same_path(key, &path)) else {
            return fail(
                &facts,
                format!(
                    "Path \"{}\" is not a registered git worktree.",
                    path.display()
                ),
            );
        };
        facts["registered"] = json!(true);
        let (branch, head) = git::head(&self.common, admin);
        if let Some(branch) = branch {
            facts["branch"] = json!(branch);
        }
        let Some(head) = head else {
            return fail(
                &facts,
                format!("Worktree \"{name}\" HEAD commit is not resolvable."),
            );
        };
        facts["worktree_head"] = json!(head);
        let commit = git::commit(&self.common, &head);
        let dirty = commit
            .as_ref()
            .and_then(|c| git::dirty(&self.common, admin, &path, c));
        if let Some(d) = &dirty {
            facts["dirty_files"] = d["dirty_files"].clone();
            facts["dirty_breakdown"] = d["dirty_breakdown"].clone();
        }
        let (branch, dest) = if label.is_empty() {
            let (branch, dest) = git::head(&self.common, &self.common);
            if branch.is_some() && dest.is_some() {
                (branch, dest)
            } else {
                (None, None)
            }
        } else {
            (Some(label.to_owned()), git::target(&self.common, label))
        };
        facts["target_ref"] = json!(branch);
        facts["target_head"] = json!(dest);
        let mut p = usage::preflight(&facts);
        if p["reason"] == "invalid_target_ref" {
            p["target_ref"] = Value::Null;
            p["note"] = json!("");
            p["error"] = json!(if label.starts_with('-') {
                format!("Invalid --target \"{label}\".")
            } else {
                format!("Target ref \"{label}\" is not a resolvable commit in this repository.")
            });
        } else if let Some(dest) = &dest {
            // Identity and one-edge ancestry need no merge algorithm. Never guess
            // for divergent histories, packed objects, or incomplete evidence.
            let clean = commit.as_ref().is_some_and(|c| {
                &head == dest
                    || git::commit(&self.common, dest)
                        .is_some_and(|d| c.parents.contains(dest) || d.parents.contains(&head))
            });
            if clean && dirty.is_some() {
                p["status"] = json!("clean");
                p["reason"] = Value::Null;
                p["note"] = json!(MERGE_NOTE);
            } else {
                p["note"] = json!(UNSUPPORTED_NOTE);
            }
        } else {
            p["note"] = json!(DETACHED_NOTE);
        }
        if dirty.is_none() {
            p["dirty"] = Value::Null;
            p["dirty_count"] = Value::Null;
        }
        Ok(p)
    }

    fn latest(&self, p: &Value) -> Result<Value, String> {
        let family = Workspace::open(&paths().home, &self.main, None)
            .and_then(|ws| ws.resolve_family_trajectories())
            .map_err(core_error)?;
        let mut latest = Value::Null;
        let stamp = |job: &Value| {
            job["finished_at"]
                .as_str()
                .unwrap_or_else(|| text(&job["started_at"]))
                .to_owned()
        };
        for item in family {
            let dir = item.trajectory_dir;
            if dir.is_symlink() || dir.join("state.json").is_symlink() {
                return Err("unsafe trajectory path".into());
            }
            let state = state::load_state(&dir).map_err(core_error)?;
            for job in state["jobs"].as_array().into_iter().flatten() {
                if (job["worktree_name"] == p["name"]
                    || same_path(
                        Path::new(text(&job["worktree_path"])),
                        Path::new(text(&p["path"])),
                    ))
                    && (latest.is_null() || stamp(job) > stamp(&latest))
                {
                    latest = job.clone();
                }
            }
        }
        if latest.is_null() {
            Ok(latest)
        } else {
            jobs::inspect(&latest)
        }
    }
}

fn verification(job: &Value) -> String {
    if job.is_null() {
        return "No linked job.".into();
    }
    let v = &job["verification"];
    let command = v["command"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| text(&job["verify_cmd"]))
        .trim();
    let status = if v.is_null() {
        if command.is_empty() {
            "NOT RUN (not configured)".into()
        } else {
            "NOT RUN".into()
        }
    } else if v["ok"] == true {
        "PASS".into()
    } else if v["timed_out"] == true {
        "FAIL (timeout)".into()
    } else {
        format!(
            "FAIL (exit {})",
            v["exit_code"]
                .as_i64()
                .map_or_else(|| "?".into(), |s| s.to_string())
        )
    };
    let suffix = if command.is_empty() {
        String::new()
    } else {
        format!(" — `{command}`")
    };
    format!(
        "Job `{}` ({}, {}): {status}{suffix}",
        text(&job["id"]),
        text(&job["target"]),
        text(&job["status"])
    )
}

fn dirty_line(p: &Value) -> String {
    match p["dirty"].as_bool() {
        Some(false) => "clean — no uncommitted changes detected".into(),
        None => "unavailable".into(),
        Some(true) => {
            let files = p["dirty_files"].as_array().unwrap();
            let names = files
                .iter()
                .take(8)
                .map(|v| format!("`{}`", text(v)))
                .collect::<Vec<_>>()
                .join(", ");
            let more = if files.len() > 8 {
                format!(" (+{} more)", files.len() - 8)
            } else {
                String::new()
            };
            let count = |key: &str| p["dirty_breakdown"][key].as_array().map_or(0, Vec::len);
            format!(
                "dirty — {} uncommitted change(s) (staged {}, unstaged {}, untracked {}): {names}{more}",
                files.len(),
                count("staged"),
                count("unstaged"),
                count("untracked")
            )
        }
    }
}

fn summary(repo: &Repo, p: Value) -> Result<Value, String> {
    if p["ok"] != true {
        return Ok(
            json!({"ok":false,"error":p["error"],"preflight":p,"summary":"","bytes":0,"truncated":false}),
        );
    }
    let job = repo.latest(&p)?;
    let head = text(&p["worktree_head"]);
    let dest = text(&p["target_head"]);
    let target = p["target_ref"].as_str().map_or_else(
        || "unavailable (no target ref resolved)".into(),
        |r| format!("`{r}` ({})", &dest[..10]),
    );
    let reason = p["reason"]
        .as_str()
        .map_or_else(String::new, |r| format!(" ({r})"));
    let mut log = "(none)".into();
    let mut diff = "(none)";
    if head != dest {
        log = git::commit(&repo.common, head)
            .filter(|c| c.parents == [dest])
            .map_or_else(
                || "(unavailable)".into(),
                |c| {
                    format!(
                        "{} {}",
                        &head[..7],
                        redact(&c.subject).chars().take(1192).collect::<String>()
                    )
                },
            );
        diff = "(unavailable)";
    }
    let summary = redact(&format!(
        "## Worktree Delivery Summary\n- Worktree: `{}` · Branch: `{}`\n- Head: `{}` ({head})\n- Target: {target}\n- Commit-tree preflight: {}{reason}\n- Working tree: {}\n- Note: {}\n### Commits\n```text\n{log}\n```\n### Diff stat\n```text\n{diff}\n```\n### Verification evidence\n{}",
        text(&p["name"]),
        text(&p["branch"]),
        &head[..10],
        text(&p["status"]),
        dirty_line(&p),
        text(&p["note"]),
        verification(&job)
    ));
    Ok(
        json!({"ok":true,"summary":summary,"bytes":summary.len(),"truncated":head!=dest,"preflight":p,"job_id":job["id"]}),
    )
}

pub(super) fn query(args: &Value, root: &Path) -> Result<Value, String> {
    let repo = Repo::open(root)?;
    if args["action"] == "list" {
        return repo.list();
    }
    let p = repo.preflight(text(&args["name"]).trim(), text(&args["target_ref"]).trim())?;
    if args["action"] == "summary" {
        summary(&repo, p)
    } else {
        Ok(p)
    }
}
