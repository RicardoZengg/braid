//! Git operations are anchored at the main checkout. Never fall back to recursive deletion.
use super::{
    cleanup::{active, active_flows},
    invalid, load, plain_dir, safe_name, same_path, text,
};
use crate::reader::workspace::{Workspace, git_common_dir, workspace_trajectory_dir};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Command, Output, Stdio},
};

const ENV_FILES: [&str; 4] = [".env", ".env.local", ".env.development", ".env.test"];
const LIMIT: u64 = 256 * 1024;

fn git(root: &Path, args: &[&str]) -> io::Result<Output> {
    let mut command = Command::new("git");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command
            .creation_flags(0x08000000)
            .args(["-c", "core.longpaths=true"]);
    }
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
    ] {
        command.env_remove(key);
    }
    command
        .current_dir(root)
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .arg("--no-optional-locks")
        .args(args)
        .output()
}

fn read_git(root: &Path, args: &[&str]) -> io::Result<String> {
    let out = git(root, args)?;
    if !out.status.success() {
        return Err(invalid("git_failed"));
    }
    String::from_utf8(out.stdout)
        .map(|s| s.trim_end_matches(['\r', '\n']).to_owned())
        .map_err(|_| invalid("invalid_git_output"))
}

fn resolve(root: &Path, base: &str) -> io::Result<String> {
    if base.is_empty() || base.starts_with('-') || base.chars().any(char::is_control) {
        return Err(invalid("invalid_ref"));
    }
    let sha = read_git(
        root,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{base}^{{commit}}"),
        ],
    )?;
    if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid("invalid_commit"));
    }
    Ok(sha)
}

fn branch(name: &str) -> io::Result<String> {
    if !safe_name(name)
        || name.len() > 53
        || name.starts_with(['-', '.'])
        || name.contains("..")
        || name.ends_with(".lock")
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    {
        return Err(invalid("invalid_worktree_name"));
    }
    Ok(format!("braid/{name}"))
}

fn path_str(path: &Path) -> io::Result<&str> {
    path.to_str().ok_or_else(|| invalid("invalid_path"))
}

#[derive(Debug)]
pub struct ManagedRepo {
    home: PathBuf,
    root: PathBuf,
    bucket: PathBuf,
}

#[derive(Debug, Serialize)]
pub struct CreatePlan {
    name: String,
    path: PathBuf,
    branch: String,
    base_commit: String,
    relative_cwd: PathBuf,
    mirror_env: bool,
}

#[derive(Debug)]
pub struct Created {
    path: PathBuf,
    cwd: PathBuf,
    head: String,
    marker: PathBuf,
    mirrored_env: Vec<String>,
}

impl Created {
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }
    pub fn mirrored_env(&self) -> &[String] {
        &self.mirrored_env
    }
}

#[derive(Debug, Serialize)]
pub struct CleanupPlan {
    path: PathBuf,
    branch: String,
    head: String,
    force: bool,
}

#[derive(Debug, Serialize)]
pub struct CleanupResult {
    pub ok: bool,
    pub directory_removed: bool,
    pub branch_deleted: bool,
    pub partial: bool,
}

pub fn cleanup_worktree_result(directory_removed: bool, branch_deleted: bool) -> CleanupResult {
    CleanupResult {
        ok: directory_removed && branch_deleted,
        directory_removed,
        branch_deleted,
        partial: directory_removed && !branch_deleted,
    }
}

fn mirror(root: &Path, dir: &Path, name: &str) -> io::Result<()> {
    let source = root.join(name);
    let meta = fs::symlink_metadata(&source)?;
    if !meta.is_file() || meta.len() > LIMIT {
        return Err(invalid("unsafe_env"));
    }
    let mut bytes = Vec::new();
    fs::File::open(&source)?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > LIMIT {
        return Err(invalid("unsafe_env"));
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(dir.join(name))?.write_all(&bytes)
}

impl ManagedRepo {
    pub fn open(home: &Path, workspace: &Path) -> io::Result<Self> {
        plain_dir(home)?;
        let common = git_common_dir(workspace)
            .ok()
            .flatten()
            .ok_or_else(|| invalid("missing_repository"))?;
        let root = common
            .parent()
            .ok_or_else(|| invalid("missing_repository"))?
            .to_owned();
        if !same_path(
            Path::new(&read_git(&root, &["rev-parse", "--show-toplevel"])?),
            &root,
        ) {
            return Err(invalid("not_main_repository"));
        }
        // Same canonical SHA-256 input as trajectories, but JS uses ten hex digits here.
        let dir =
            workspace_trajectory_dir(home, &root).map_err(|_| invalid("invalid_repository"))?;
        let (slug, hash) = dir
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(|s| s.rsplit_once('-'))
            .ok_or_else(|| invalid("invalid_repository"))?;
        let bucket = home
            .join("worktrees")
            .join(format!("{slug}-{}", &hash[..10]));
        Ok(Self {
            home: home.to_owned(),
            root,
            bucket,
        })
    }

    fn boundary(&self, create: bool) -> io::Result<()> {
        for dir in [self.bucket.parent().unwrap(), &self.bucket] {
            match fs::symlink_metadata(dir) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    if !create {
                        return Ok(());
                    }
                    fs::create_dir(dir)?;
                }
                result => {
                    result?;
                }
            }
            plain_dir(dir)?;
            if fs::canonicalize(dir)?.parent()
                != Some(fs::canonicalize(dir.parent().unwrap())?.as_path())
            {
                return Err(invalid("unsafe_path"));
            }
        }
        Ok(())
    }

    pub fn plan_worktree_create(
        &self,
        name: &str,
        base: Option<&str>,
        relative_cwd: &Path,
        mirror_env: bool,
    ) -> io::Result<CreatePlan> {
        self.boundary(false)?;
        let branch = branch(name)?;
        let path = self.bucket.join(name);
        if !matches!(fs::symlink_metadata(&path), Err(e) if e.kind() == io::ErrorKind::NotFound) {
            return Err(invalid("existing_worktree"));
        }
        if relative_cwd
            .components()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
            || path_str(relative_cwd)?.contains(':')
        {
            return Err(invalid("invalid_cwd"));
        }
        if git(
            &self.root,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/heads/{branch}"),
            ],
        )?
        .status
        .code()
            != Some(1)
        {
            return Err(invalid("existing_branch"));
        }
        let base_commit = resolve(&self.root, base.unwrap_or("HEAD"))?;
        Ok(CreatePlan {
            name: name.to_owned(),
            path,
            branch,
            base_commit,
            relative_cwd: relative_cwd.into(),
            mirror_env,
        })
    }

    pub fn create(&self, plan: &CreatePlan) -> io::Result<Created> {
        let p = self.plan_worktree_create(
            &plan.name,
            Some(&plan.base_commit),
            &plan.relative_cwd,
            plan.mirror_env,
        )?;
        if p.path != plan.path {
            return Err(invalid("wrong_repository"));
        }
        self.boundary(true)?;
        // Exclusive reservation: git itself accepts an existing empty directory.
        fs::create_dir(&p.path)?;
        if read_git(
            &self.root,
            &[
                "worktree",
                "add",
                "-b",
                &p.branch,
                path_str(&p.path)?,
                &p.base_commit,
            ],
        )
        .is_err()
        {
            let _ = fs::remove_dir(&p.path);
            return Err(invalid("worktree_add_failed"));
        }
        self.registered(&p.path)?;
        let gitdir = PathBuf::from(read_git(&p.path, &["rev-parse", "--absolute-git-dir"])?);
        if !gitdir
            .parent()
            .is_some_and(|d| same_path(d, &self.root.join(".git/worktrees")))
        {
            return Err(invalid("unsafe_gitdir"));
        }
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let marker = gitdir.join(format!("braid-created-{}-{nonce}", std::process::id()));
        fs::File::create_new(&marker)?;
        let mut created = Created {
            cwd: p.path.clone(),
            path: p.path,
            head: p.base_commit,
            marker,
            mirrored_env: vec![],
        };
        let nested = created.path.join(&p.relative_cwd);
        if nested.try_exists()? {
            if !nested.is_dir()
                || !fs::canonicalize(&nested)?.starts_with(fs::canonicalize(&created.path)?)
            {
                if !self.rollback_unstarted(&created, true)?.ok {
                    return Err(invalid("worktree_rollback_incomplete"));
                }
                return Err(invalid("invalid_cwd"));
            }
            created.cwd = nested;
        }
        if p.mirror_env {
            for name in ENV_FILES {
                if mirror(&self.root, &created.path, name).is_ok() {
                    created.mirrored_env.push(name.to_owned());
                }
            }
        }
        Ok(created)
    }

    fn registered(&self, input: &Path) -> io::Result<(PathBuf, String, String)> {
        self.boundary(false)?;
        let path = self.bucket.join(input);
        if path.parent() != Some(&self.bucket) {
            return Err(invalid("outside_managed_bucket"));
        }
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| invalid("invalid_path"))?;
        let branch = branch(name)?;
        plain_dir(&path)?;
        if fs::canonicalize(&path)?.parent() != Some(fs::canonicalize(&self.bucket)?.as_path()) {
            return Err(invalid("outside_managed_bucket"));
        }
        let registry = read_git(&self.root, &["worktree", "list", "--porcelain", "-z"])?;
        let expected = format!("branch refs/heads/{branch}");
        let head = resolve(&path, "HEAD")?;
        let registered = registry.split("\0\0").any(|row| {
            row.split('\0').any(|s| {
                s.strip_prefix("worktree ")
                    .is_some_and(|p| same_path(Path::new(p), &path))
            }) && row.split('\0').any(|s| s == expected)
                && row
                    .split('\0')
                    .any(|s| s.strip_prefix("HEAD ") == Some(&head))
        });
        if !registered
            || !same_path(
                Path::new(&read_git(&path, &["rev-parse", "--show-toplevel"])?),
                &path,
            )
        {
            return Err(invalid("worktree_not_registered"));
        }
        Ok((path, branch, head))
    }

    fn linked_job(&self, path: &Path, reject_active: bool) -> io::Result<Option<Value>> {
        let family = Workspace::open(&self.home, &self.root, None)
            .and_then(|w| w.resolve_family_trajectories())
            .map_err(|_| invalid("unknown_family"))?;
        let name = path.file_name().unwrap().to_str().unwrap();
        let canonical = fs::canonicalize(path)?;
        let inside = |p: &Path| {
            same_path(p, path) || fs::canonicalize(p).is_ok_and(|p| p.starts_with(&canonical))
        };
        let mut latest = None;
        let mut stamp = String::new();
        for entry in family {
            let dir = entry.trajectory_dir;
            if !dir.try_exists()? {
                continue;
            }
            plain_dir(&dir)?;
            if reject_active && dir.join("state.lock").try_exists()? {
                return Err(invalid("state_locked"));
            }
            if !dir.join("state.json").try_exists()? {
                continue;
            }
            let state = load(&dir)?;
            let jobs = state["jobs"].as_array().unwrap();
            let flows = active_flows(jobs);
            let local = inside(&entry.workspace_root);
            for j in jobs.iter().filter(|j| {
                j["worktree_name"] == name
                    || local
                    || ["worktree_path", "cwd"]
                        .iter()
                        .any(|k| j[k].as_str().is_some_and(|p| inside(Path::new(p))))
            }) {
                if reject_active && active(j, &flows) {
                    return Err(invalid("active_jobs"));
                }
                let at = j["finished_at"]
                    .as_str()
                    .unwrap_or_else(|| text(&j["started_at"]));
                if !reject_active && (latest.is_none() || at > stamp.as_str()) {
                    stamp = at.to_owned();
                    latest = Some(j["verification"].clone());
                }
            }
        }
        Ok(latest)
    }

    pub fn plan_worktree_cleanup(&self, input: &Path, force: bool) -> io::Result<CleanupPlan> {
        let (path, branch, head) = self.registered(input)?;
        self.linked_job(&path, true)?;
        if !force && !read_git(&path, &["status", "--porcelain", "-z"])?.is_empty() {
            return Err(invalid("dirty_worktree"));
        }
        Ok(CleanupPlan {
            path,
            branch,
            head,
            force,
        })
    }

    pub fn cleanup(&self, plan: &CleanupPlan) -> io::Result<CleanupResult> {
        let p = self.plan_worktree_cleanup(&plan.path, plan.force)?;
        if plan.head != p.head || plan.branch != p.branch {
            return Err(invalid("stale_worktree"));
        }
        let mut args = vec!["worktree", "remove"];
        if p.force {
            args.push("--force");
        }
        args.push(path_str(&p.path)?);
        let success = git(&self.root, &args)?.status.success();
        let removed =
            matches!(fs::symlink_metadata(&p.path), Err(e) if e.kind()==io::ErrorKind::NotFound);
        let deleted = success
            && removed
            && resolve(&self.root, &format!("refs/heads/{}", p.branch))
                .is_ok_and(|sha| sha == p.head)
            && git(
                &self.root,
                &["branch", if p.force { "-D" } else { "-d" }, "--", &p.branch],
            )
            .is_ok_and(|o| o.status.success());
        Ok(cleanup_worktree_result(removed, deleted))
    }

    pub fn rollback_unstarted(
        &self,
        receipt: &Created,
        definitely_unstarted: bool,
    ) -> io::Result<CleanupResult> {
        if !definitely_unstarted || !fs::symlink_metadata(&receipt.marker)?.is_file() {
            return Err(invalid("unconfirmed_ownership"));
        }
        let plan = self.plan_worktree_cleanup(&receipt.path, true)?;
        let gitdir = read_git(&plan.path, &["rev-parse", "--absolute-git-dir"])?;
        if plan.head != receipt.head
            || !same_path(receipt.marker.parent().unwrap(), Path::new(&gitdir))
        {
            return Err(invalid("stale_worktree"));
        }
        let status = read_git(
            &plan.path,
            &[
                "status",
                "--porcelain",
                "-z",
                "--ignored",
                "--untracked-files=all",
            ],
        )?;
        for line in status.split('\0').filter(|s| !s.is_empty()) {
            let name = line
                .strip_prefix("?? ")
                .or_else(|| line.strip_prefix("!! "))
                .ok_or_else(|| invalid("dirty_worktree"))?;
            if !receipt.mirrored_env.iter().any(|s| s == name)
                || fs::read(plan.path.join(name))? != fs::read(self.root.join(name))?
            {
                return Err(invalid("dirty_worktree"));
            }
        }
        self.cleanup(&plan)
    }

    /// Commit-tree comparison never merges or moves refs. Report counts rather than raw log text.
    pub fn preflight(&self, path: &Path, target: Option<&str>) -> io::Result<Value> {
        let (path, branch, head) = self.registered(path)?;
        let dirty = read_git(&path, &["status", "--porcelain", "-z"])?;
        if target.is_none()
            && !git(&self.root, &["symbolic-ref", "-q", "HEAD"])?
                .status
                .success()
        {
            return Ok(
                json!({"status":"unavailable","reason":"detached_head_requires_target_ref","dirty":!dirty.is_empty()}),
            );
        }
        let base = resolve(&self.root, target.unwrap_or("HEAD"))?;
        let merge = git(&self.root, &["merge-tree", "--write-tree", &base, &head])?;
        let status = match merge.status.code() {
            Some(0) => "clean",
            Some(1) => "conflict",
            Some(129) => "unavailable",
            _ => return Err(invalid("merge_tree_failed")),
        };
        let conflicts: Vec<_> = String::from_utf8_lossy(&merge.stdout)
            .lines()
            .filter_map(|l| l.split_once('\t').map(|(_, p)| p.to_owned()))
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect();
        let commits = read_git(
            &self.root,
            &["rev-list", "--count", &format!("{base}..{head}")],
        )?;
        let stat = read_git(
            &self.root,
            &["diff", "--shortstat", &format!("{base}...{head}")],
        )?;
        let recorded = self
            .linked_job(&path, false)?
            .as_ref()
            .and_then(crate::board::delivery::verification_result);
        let verdict = match recorded {
            Some(true) => "PASS",
            Some(false) => "FAIL",
            None => "NOT RUN",
        };
        let summary = format!(
            "{branch} @ {head}: {status}, {commits} commit(s), dirty: {}. {stat} Recorded verification: {verdict}",
            !dirty.is_empty()
        );
        Ok(json!({
            "branch":branch,"status":status,"dirty":!dirty.is_empty(),"worktree_head":head,
            "target_head":base,"conflicts":conflicts,"summary":summary,"recorded_verification":recorded
        }))
    }
}
