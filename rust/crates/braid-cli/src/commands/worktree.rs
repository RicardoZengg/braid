//! Read-only inventory and delivery projections. All mutations go through ManagedRepo.
use super::lifecycle::inspect;
use crate::{Args, CliResult, home, new_id, now_ms, redact, root, trajectory};
use braid_core::{
    board::usage,
    reader::{
        state,
        workspace::{Workspace, git_common_dir},
    },
    retention::worktree::{Created, ManagedRepo},
};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Component, Path, PathBuf},
    process::{Command, Output, Stdio},
    time::UNIX_EPOCH,
};

const MERGE_NOTE: &str = "Commit-tree preflight only (git merge-tree --write-tree): moves no refs and leaves both working trees untouched, but writes temporary tree objects into the Git object database. Dirty working-tree state is reported separately.";
const DETACHED_NOTE: &str = "Main repository HEAD is detached; pass targetRef / --target <ref> to name the target branch. No merge was performed.";
const UNSUPPORTED_NOTE: &str = "git merge-tree --write-tree is unavailable (Git older than 2.38 or unsupported flag); no merge was attempted.";

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}

fn rows(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

fn git(root: &Path, args: &[&str]) -> Option<Output> {
    let mut cmd = Command::new(braid_runtime::targets::resolve_git_binary()?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    if args != ["--version"] {
        #[cfg(windows)]
        cmd.args(["-c", "core.longpaths=true"]);
        cmd.arg("--no-optional-locks");
    }
    for var in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
    ] {
        cmd.env_remove(var);
    }
    cmd.current_dir(root)
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(args)
        .output()
        .ok()
}

pub(super) fn read_git(root: &Path, args: &[&str]) -> Option<String> {
    let output = git(root, args)?;
    output.status.success().then(|| {
        String::from_utf8_lossy(&output.stdout)
            .trim_end_matches(['\r', '\n'])
            .to_string()
    })
}

pub(super) fn commit(root: &Path, reference: &str) -> Option<String> {
    if reference.is_empty() || reference.starts_with('-') || reference.chars().any(char::is_control)
    {
        return None;
    }
    read_git(
        root,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{reference}^{{commit}}"),
        ],
    )
    .filter(|s| matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn main_head(root: &Path) -> Option<(String, String)> {
    let branch = read_git(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])?;
    Some((branch, commit(root, "HEAD")?))
}

fn same_path(a: &Path, b: &Path) -> bool {
    a == b
        || (cfg!(windows)
            && a.to_string_lossy()
                .replace('/', "\\")
                .eq_ignore_ascii_case(&b.to_string_lossy().replace('/', "\\")))
}

struct Repo {
    main: PathBuf,
    bucket: PathBuf,
}

impl Repo {
    fn open(workspace: &Path) -> CliResult<Self> {
        let common = git_common_dir(workspace)?;
        let main = common
            .as_deref()
            .and_then(Path::parent)
            .unwrap_or(workspace)
            .to_owned();
        // Worktree buckets share the trajectory slug and use only ten digest digits.
        let dir = trajectory(&main)?;
        let (slug, digest) = dir
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(|s| s.rsplit_once('-'))
            .ok_or("invalid trajectory")?;
        let bucket = home()
            .join("worktrees")
            .join(format!("{slug}-{}", &digest[..10]));
        Ok(Self { main, bucket })
    }

    fn candidate(&self, target: &str) -> PathBuf {
        let mut out = PathBuf::new();
        for part in self.bucket.join(target).components() {
            if part == Component::ParentDir {
                out.pop();
            } else {
                out.push(part);
            }
        }
        out
    }

    fn safe_bucket(&self) -> bool {
        !self.bucket.is_symlink() && !self.bucket.parent().is_some_and(Path::is_symlink)
    }

    fn inside(&self, path: &Path) -> bool {
        path.parent().is_some_and(|p| same_path(p, &self.bucket))
            && !path.is_symlink()
            && self.safe_bucket()
    }

    /// NUL records avoid quoting ambiguities for spaces, non-ASCII and newlines.
    fn registered(&self) -> BTreeMap<String, Value> {
        let raw =
            read_git(&self.main, &["worktree", "list", "--porcelain", "-z"]).unwrap_or_default();
        raw.split("\0\0")
            .filter_map(|item| {
                let field = |prefix: &str| item.split('\0').find_map(|l| l.strip_prefix(prefix));
                let path = Path::new(field("worktree ")?);
                if !self.inside(path) {
                    return None;
                }
                let name = path.file_name()?.to_str()?.to_owned();
                let branch = field("branch refs/heads/");
                Some((name, json!({"branch":branch, "head":field("HEAD ")})))
            })
            .collect()
    }

    fn jobs(&self, path: &Path, name: &str) -> CliResult<Vec<Value>> {
        let mut jobs = vec![];
        for item in Workspace::open(&home(), &self.main, None)?.resolve_family_trajectories()? {
            let dir = item.trajectory_dir;
            if dir.is_symlink() || dir.join("state.json").is_symlink() {
                return Err("unsafe trajectory path".into());
            }
            let state = state::load_state(&dir)?;
            for job in rows(&state["jobs"]) {
                if job["worktree_name"] == name
                    || job["worktree_path"]
                        .as_str()
                        .is_some_and(|p| same_path(Path::new(p), path))
                {
                    jobs.push(inspect(job)?);
                }
            }
        }
        Ok(jobs)
    }
}

pub fn matches(root: &Path, branch: &str) -> bool {
    let Some(name) = root.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    Repo::open(root).is_ok_and(|repo| {
        repo.inside(root)
            && repo
                .registered()
                .get(name)
                .is_some_and(|r| r["branch"] == branch)
    })
}

pub struct Worktree {
    pub facts: Value,
    repo: ManagedRepo,
    receipt: Created,
}

impl Worktree {
    pub fn rollback(&self) -> CliResult<()> {
        if !self.repo.rollback_unstarted(&self.receipt, true)?.ok {
            return Err("worktree rollback incomplete".into());
        }
        Ok(())
    }
}

fn worktree_name(raw: Option<&str>) -> String {
    let mut name = String::new();
    let mut sep = false;
    for ch in raw.unwrap_or_default().trim().chars() {
        if ch.is_ascii_alphanumeric() || "._-".contains(ch) {
            name.push(ch);
            sep = false;
        } else if !sep {
            name.push('-');
            sep = true;
        }
    }
    let name = name.trim_matches('-');
    if name.is_empty() || name.eq_ignore_ascii_case("auto") {
        let id = new_id();
        format!("wt-{}", &id[id.len() - 6..])
    } else {
        name.chars().take(48).collect()
    }
}

pub fn create(
    root: &Path,
    cwd: &Path,
    name: Option<&str>,
    base: Option<&str>,
    mirror_env: bool,
) -> CliResult<Worktree> {
    let layout = Repo::open(root)?;
    let base = base.map(str::trim).filter(|s| !s.is_empty());
    let start = base.unwrap_or("HEAD");
    if start.starts_with('-') {
        return Err(
            format!("Invalid --base-commit \"{start}\": flag-like refs are not accepted.").into(),
        );
    }
    let sha = commit(&layout.main, start).ok_or_else(|| {
        if start == "HEAD" {
            "`--worktree` requires a Git repository with at least one commit (HEAD).".to_owned()
        } else {
            format!("Invalid --base-commit \"{start}\": commit not resolvable in this repository.")
        }
    })?;
    fs::create_dir_all(home())?;
    let repo = ManagedRepo::open(&home(), root)?;
    let mut name = worktree_name(name);
    if layout.bucket.join(&name).exists() {
        let id = new_id();
        name.push('-');
        name.push_str(&id[id.len() - 4..]);
    }
    let relative = cwd.strip_prefix(root).unwrap_or(Path::new(""));
    let receipt = repo
        .plan_worktree_create(&name, Some(&sha), relative, mirror_env)
        .and_then(|plan| repo.create(&plan))
        .map_err(|err| format!("Failed to create git worktree \"{name}\": {err}"))?;
    if !relative.as_os_str().is_empty() && receipt.cwd() == receipt.path() {
        eprintln!(
            "[braid] worktree \"{name}\" does not contain \"{}\" at HEAD; using worktree root.",
            relative.display()
        );
    }
    let facts = json!({"name":name,"path":receipt.path(),"branch":format!("braid/{name}"),"repo_root":layout.main,"base_commit":sha,"mirrored_env":receipt.mirrored_env()});
    Ok(Worktree {
        facts,
        repo,
        receipt,
    })
}

fn dirty(path: &Path) -> Value {
    let raw = read_git(path, &["status", "--porcelain"]).unwrap_or_default();
    let (mut files, mut staged, mut unstaged, mut untracked) = (vec![], vec![], vec![], vec![]);
    for line in raw.lines() {
        let Some(file) = line.get(3..) else {
            continue;
        };
        let file = file
            .split_once(" -> ")
            .map_or(file, |(_, name)| name)
            .trim()
            .trim_matches('"');
        if file.is_empty() {
            continue;
        }
        if !files.contains(&file) {
            files.push(file);
        }
        if line.starts_with("??") {
            if !untracked.contains(&file) {
                untracked.push(file);
            }
        } else {
            if line.as_bytes()[0] != b' ' && !staged.contains(&file) {
                staged.push(file);
            }
            if line.as_bytes()[1] != b' ' && !unstaged.contains(&file) {
                unstaged.push(file);
            }
        }
    }
    json!({"dirty":!raw.is_empty(), "dirty_count":raw.lines().count(),"dirty_files":files,"dirty_breakdown":{"staged":staged,"unstaged":unstaged,"untracked":untracked}})
}

fn idle_days(path: &Path) -> Option<u64> {
    let stamp = read_git(path, &["log", "-1", "--format=%ct"])
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|t| *t > 0)
        .and_then(|t| t.checked_mul(1000))
        .or_else(|| {
            let time = fs::metadata(path).ok()?.modified().ok()?;
            Some(time.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
        })?;
    Some(now_ms().saturating_sub(stamp) / 86_400_000)
}

pub fn list(root: &Path) -> CliResult<Value> {
    let repo = Repo::open(root)?;
    let mut output =
        json!({"ok":true, "repo_root":repo.main, "bucket_dir":repo.bucket, "worktrees":[]});
    if !repo.bucket.exists() && !repo.main.join(".git/worktrees").exists() {
        return Ok(output);
    }
    let registry = repo.registered();
    let mut names: BTreeSet<_> = registry.keys().cloned().collect();
    if repo.safe_bucket() && repo.bucket.exists() {
        for entry in fs::read_dir(&repo.bucket)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                names.insert(entry.file_name().to_string_lossy().into_owned());
            }
        }
    }
    let main = (!names.is_empty()).then(|| main_head(&repo.main)).flatten();
    let mut items = Vec::new();
    for name in names {
        let path = repo.bucket.join(&name);
        if !repo.inside(&path) {
            continue;
        }
        let exists = path.exists();
        let reg = registry.get(&name);
        let branch = reg
            .and_then(|r| r["branch"].as_str())
            .map_or_else(|| format!("braid/{name}"), str::to_owned);
        let mut item = json!({"name":name,"path":path,"branch":branch,"exists":exists,"registered":reg.is_some(),"dirty":false,"dirty_count":0,"merged_into_head":null,"idle_days":null});
        if exists {
            let d = dirty(&path);
            item["dirty"] = d["dirty"].clone();
            item["dirty_count"] = d["dirty_count"].clone();
            item["idle_days"] = json!(idle_days(&path));
            if let Some((_, target)) = &main
                && let Some(head) = reg
                    .and_then(|r| r["head"].as_str())
                    .map(str::to_owned)
                    .or_else(|| commit(&path, "HEAD"))
            {
                item["merged_into_head"] =
                    match git(&repo.main, &["merge-base", "--is-ancestor", &head, target])
                        .and_then(|o| o.status.code())
                    {
                        Some(0) => json!(true),
                        Some(1) => json!(false),
                        _ => Value::Null,
                    };
            }
        }
        items.push(item);
    }
    output["worktrees"] = Value::Array(items);
    Ok(output)
}

fn cleanup(repo: &Repo, target: &str, force: bool) -> CliResult<Value> {
    if target.is_empty() {
        return Ok(json!({"ok":false,"error":"Worktree name or path is required."}));
    }
    let path = repo.candidate(target);
    if !repo.inside(&path) {
        return Ok(
            json!({"ok":false,"error":format!("Refusing to remove path outside managed worktree directory: {target}")}),
        );
    }
    let name = path.file_name().unwrap().to_string_lossy();
    let jobs = repo.jobs(&path, &name)?;
    let active: Vec<_> = jobs
        .iter()
        .filter(|job| job["status"] == "running")
        .map(|job| text(&job["id"]))
        .collect();
    if !active.is_empty() {
        return Ok(
            json!({"ok":false,"active_jobs":active,"error":format!("Cannot remove worktree \"{name}\": running job(s) still active ({}).",active.join(", "))}),
        );
    }
    if !force && path.exists() {
        let d = dirty(&path);
        if d["dirty"] == true {
            let count = &d["dirty_count"];
            return Ok(
                json!({"ok":false,"dirty":true,"dirty_count":count,"error":format!("Worktree \"{name}\" has {count} uncommitted change(s); commit/stash them or pass --force to remove.")}),
            );
        }
    }
    // A force request never bypasses registration, branch, HEAD, or active-job checks.
    let result = ManagedRepo::open(&home(), &repo.main).and_then(|managed| {
        let plan = managed.plan_worktree_cleanup(&path, force)?;
        managed.cleanup(&plan)
    });
    Ok(match result {
        Ok(r) if r.directory_removed => {
            json!({"ok":true,"path":path,"name":name,"branch":format!("braid/{name}"),"branch_deleted":r.branch_deleted})
        }
        Ok(_) => json!({"ok":false,"error":format!("Failed to remove worktree \"{name}\".")}),
        Err(e) => json!({"ok":false,"error":format!("Failed to remove worktree \"{name}\": {e}")}),
    })
}

fn preflight(repo: &Repo, target: &str, reference: Option<&str>) -> Value {
    let path = repo.candidate(target);
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let mut facts = json!({"name":name,"path":path,"branch":format!("braid/{name}"),"target_ref":null,"target_head":null,"worktree_head":null,
        "inside_bucket":repo.inside(&path), "dirty_breakdown":{"staged":[],"unstaged":[],"untracked":[]}});
    let fail = |f: &Value, message: String| {
        let mut result = usage::preflight(f);
        result["error"] = json!(message);
        result["note"] = json!("");
        result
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
    let registry = repo.registered();
    let Some(reg) = registry.get(name.as_ref()) else {
        return fail(
            &facts,
            format!(
                "Path \"{}\" is not a registered git worktree.",
                path.display()
            ),
        );
    };
    facts["registered"] = json!(true);
    if !reg["branch"].is_null() {
        facts["branch"] = reg["branch"].clone();
    }
    facts["worktree_head"] = reg["head"].clone();
    facts
        .as_object_mut()
        .unwrap()
        .extend(dirty(&path).as_object().unwrap().clone());
    if facts["worktree_head"].is_null() {
        facts["worktree_head"] = json!(commit(&path, "HEAD"));
        if facts["worktree_head"].is_null() {
            return fail(
                &facts,
                format!("Worktree \"{name}\" HEAD commit is not resolvable."),
            );
        }
    }
    let target_head = if let Some(label) = reference.map(str::trim).filter(|s| !s.is_empty()) {
        let Some(head) = commit(&repo.main, label) else {
            facts["target_ref"] = json!(label);
            let mut result = fail(
                &facts,
                if label.starts_with('-') {
                    format!("Invalid --target \"{label}\".")
                } else {
                    format!("Target ref \"{label}\" is not a resolvable commit in this repository.")
                },
            );
            result["target_ref"] = Value::Null;
            return result;
        };
        facts["target_ref"] = json!(label);
        head
    } else if let Some((branch, head)) = main_head(&repo.main) {
        facts["target_ref"] = json!(branch);
        head
    } else {
        let mut result = usage::preflight(&facts);
        result["note"] = json!(DETACHED_NOTE);
        return result;
    };
    facts["target_head"] = json!(target_head);
    facts["git_version"] = json!(read_git(&repo.main, &["--version"]));
    if usage::preflight(&facts)["reason"] != "git_merge_tree_unsupported" {
        let checked = ManagedRepo::open(&home(), &repo.main)
            .and_then(|r| r.preflight(&path, Some(&target_head)));
        let result = match checked {
            Ok(v) => v,
            Err(e) => return fail(&facts, e.to_string()),
        };
        for key in [
            "worktree_head",
            "target_head",
            "branch",
            "conflicts",
            "dirty",
        ] {
            facts[key] = result[key].clone();
        }
        facts["merge_code"] = json!(match text(&result["status"]) {
            "clean" => 0,
            "conflict" => 1,
            _ => 129,
        });
    }
    let mut result = usage::preflight(&facts);
    result["note"] = json!(if result["status"] == "unavailable" {
        UNSUPPORTED_NOTE
    } else {
        MERGE_NOTE
    });
    result
}

fn clip(raw: Option<String>, lines: usize, chars: usize) -> (String, bool) {
    let raw = raw.unwrap_or_default();
    let mut iter = raw.lines().filter(|s| !s.trim().is_empty());
    let mut value = iter.by_ref().take(lines).collect::<Vec<_>>().join("\n");
    let mut truncated = iter.next().is_some();
    if value.encode_utf16().count() > chars {
        let mut units = 0;
        value = value
            .chars()
            .take_while(|c| {
                units += c.len_utf16();
                units <= chars
            })
            .collect();
        value.push('…');
        truncated = true;
    }
    (
        if value.is_empty() {
            "(none)".into()
        } else {
            redact(&value)
        },
        truncated,
    )
}

fn verification(job: &Value) -> String {
    if job.is_null() {
        return "No linked job.".into();
    }
    let verification = &job["verification"];
    let command = verification["command"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| job["verify_cmd"].as_str())
        .unwrap_or_default()
        .trim();
    let status = if verification.is_null() {
        if command.is_empty() {
            "NOT RUN (not configured)".to_owned()
        } else {
            "NOT RUN".to_owned()
        }
    } else if verification["ok"] == true {
        "PASS".into()
    } else if verification["timed_out"] == true {
        "FAIL (timeout)".into()
    } else {
        let code = verification["exit_code"]
            .as_i64()
            .map(|n| n.to_string())
            .unwrap_or_else(|| "?".into());
        format!("FAIL (exit {code})")
    };
    let suffix = if command.is_empty() {
        String::new()
    } else {
        format!(" — `{}`", redact(command))
    };
    let id = job["id"].as_str().unwrap_or("unknown");
    let target = job["target"].as_str().unwrap_or("unknown");
    format!(
        "Job `{id}` ({target}, {}): {status}{suffix}",
        text(&job["status"])
    )
}

fn sha(v: &Value) -> String {
    v.as_str().unwrap_or("-").chars().take(10).collect()
}

fn status(p: &Value) -> String {
    let reason = p["reason"]
        .as_str()
        .map(|s| format!(" ({s})"))
        .unwrap_or_default();
    format!("{}{reason}", text(&p["status"]))
}

fn dirty_line(p: &Value, markdown: bool) -> String {
    if p["dirty"] != true {
        return if markdown {
            "clean — no uncommitted changes detected"
        } else {
            "clean"
        }
        .to_owned();
    }
    let d = &p["dirty_breakdown"];
    let counts = format!(
        "staged {}, unstaged {}, untracked {}",
        rows(&d["staged"]).len(),
        rows(&d["unstaged"]).len(),
        rows(&d["untracked"]).len()
    );
    let count = &p["dirty_count"];
    let mut line = if markdown {
        format!("dirty — {count} uncommitted change(s) ({counts})")
    } else {
        format!("{count} change(s) — {counts}")
    };
    let files = rows(&p["dirty_files"]);
    if !files.is_empty() {
        let quote = if markdown { "`" } else { "" };
        line.push_str(": ");
        line.push_str(
            &files
                .iter()
                .take(8)
                .map(|f| format!("{quote}{}{quote}", text(f)))
                .collect::<Vec<_>>()
                .join(", "),
        );
        if markdown && files.len() > 8 {
            line.push_str(&format!(" (+{} more)", files.len() - 8));
        }
    }
    line
}

fn summary(repo: &Repo, p: Value) -> CliResult<Value> {
    if p["ok"] != true {
        return Ok(
            json!({"ok":false,"error":p["error"],"preflight":p,"summary":"","bytes":0,"truncated":false}),
        );
    }
    let name = text(&p["name"]);
    let jobs = repo.jobs(Path::new(text(&p["path"])), name)?;
    let job = jobs
        .iter()
        .max_by_key(|j| {
            j["finished_at"]
                .as_str()
                .unwrap_or_else(|| text(&j["started_at"]))
        })
        .unwrap_or(&Value::Null);
    let base = p["target_head"].as_str().map(str::to_owned).or_else(|| {
        let reference = job["worktree_base_commit"]
            .as_str()
            .or_else(|| job["base_head"].as_str())?;
        commit(&repo.main, reference)
    });
    let head = text(&p["worktree_head"]);
    let range = base
        .as_deref()
        .map_or_else(|| head.to_string(), |s| format!("{s}..{head}"));
    let (commits, log_cut) = clip(
        read_git(&repo.main, &["log", "--oneline", "-n", "20", &range]),
        10,
        1200,
    );
    let stat = base
        .as_deref()
        .filter(|s| *s != head)
        .and_then(|s| read_git(&repo.main, &["diff", "--stat", &format!("{s}...{head}")]));
    let (diff, diff_cut) = clip(stat, 24, 1400);
    let mut lines = vec![
        "## Worktree Delivery Summary".into(),
        format!("- Worktree: `{name}` · Branch: `{}`", text(&p["branch"])),
        format!("- Head: `{}` ({head})", sha(&p["worktree_head"])),
        if let Some(target) = p["target_ref"].as_str() {
            format!("- Target: `{target}` ({})", sha(&p["target_head"]))
        } else {
            "- Target: unavailable (no target ref resolved)".into()
        },
        format!("- Commit-tree preflight: {}", status(&p)),
    ];
    if p["status"] == "conflict" {
        let conflicts = rows(&p["conflicts"]);
        let names = if conflicts.is_empty() {
            "(paths unavailable)".into()
        } else {
            conflicts
                .iter()
                .map(|v| format!("`{}`", text(v)))
                .collect::<Vec<_>>()
                .join(", ")
        };
        lines.push(format!("- Conflicts ({}): {names}", conflicts.len()));
    }
    lines.extend([
        format!("- Working tree: {}", dirty_line(&p, true)),
        format!("- Note: {}", text(&p["note"])),
        format!("### Commits\n```text\n{commits}\n```"),
        format!("### Diff stat\n```text\n{diff}\n```"),
        "### Verification evidence".into(),
        verification(job),
    ]);
    let summary = redact(&lines.join("\n"));
    Ok(
        json!({"ok":true,"summary":summary,"bytes":summary.len(),"truncated":log_cut || diff_cut,"preflight":p,"job_id":job["id"]}),
    )
}

fn print_preflight(p: &Value) {
    println!(
        "Worktree {} ({}) HEAD {}",
        text(&p["name"]),
        text(&p["branch"]),
        sha(&p["worktree_head"])
    );
    println!("Commit-tree preflight: {}", status(p));
    if let Some(label) = p["target_ref"].as_str() {
        println!("Target: {label} ({})", sha(&p["target_head"]));
    } else {
        println!("Target: unavailable");
    }
    let conflicts = rows(&p["conflicts"])
        .iter()
        .map(text)
        .collect::<Vec<_>>()
        .join(", ");
    println!(
        "Conflicts: {}",
        if conflicts.is_empty() {
            "none"
        } else {
            &conflicts
        }
    );
    println!("Working tree (uncommitted): {}", dirty_line(p, false));
    println!("Note: {}", text(&p["note"]));
}

fn print_list(result: &Value) {
    let worktrees = rows(&result["worktrees"]);
    if worktrees.is_empty() {
        println!("No managed braid worktrees for this repository.");
    }
    for wt in worktrees {
        let state = if wt["exists"] != true {
            "missing".into()
        } else if wt["dirty"] == true {
            format!("dirty({})", wt["dirty_count"])
        } else {
            "clean".into()
        };
        println!(
            "  {:<24} {state:<12} {}  {}",
            text(&wt["name"]),
            text(&wt["branch"]),
            text(&wt["path"])
        );
    }
}

pub fn run(a: &Args) -> CliResult {
    let action = a
        .pos
        .first()
        .map(String::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("list")
        .trim()
        .to_lowercase();
    let action =
        match action.as_str() {
            "remove" | "rm" => "cleanup",
            s @ ("cleanup" | "list" | "preflight" | "summary") => s,
            _ => return Err(format!(
                "unknown worktree subcommand \"{action}\" (expected list|cleanup|preflight|summary)"
            )
            .into()),
        };
    let root = root()?;
    let result = if action == "list" {
        list(&root)?
    } else {
        let target = a
            .pos
            .get(1)
            .map(String::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| a.get("id"))
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("`worktree {action}` requires `<name|path>`"))?
            .trim();
        let repo = Repo::open(&root)?;
        if action == "cleanup" {
            cleanup(&repo, target, a.flag("force"))?
        } else {
            let p = preflight(&repo, target, a.get("target"));
            if action == "summary" {
                summary(&repo, p)?
            } else {
                p
            }
        }
    };
    if a.flag("json") {
        println!("{result}");
        return Ok(i32::from(result["ok"] != true));
    }
    if result["ok"] != true {
        return Err(text(&result["error"]).into());
    }
    match action {
        "list" => print_list(&result),
        "preflight" => print_preflight(&result),
        "summary" => println!("{}", text(&result["summary"])),
        _ => {
            let branch = if result["branch_deleted"] == true {
                format!(" and deleted branch {}", text(&result["branch"]))
            } else {
                String::new()
            };
            println!(
                "Removed worktree {} ({}){branch}.",
                text(&result["name"]),
                text(&result["path"])
            );
        }
    }
    Ok(0)
}
