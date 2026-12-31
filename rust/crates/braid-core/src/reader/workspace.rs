use super::{ReadResult, error, hash::short_hash, io_error, optional, read_file, state};
use crate::ErrorCategory::{InvalidInput, NotFound, Unauthorized};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::path::{Component, Path, PathBuf};

/// For GIT_DIR / GIT_WORK_TREE or ambiguous layouts, supply Git's resolved answers.
/// None inside an explicit snapshot means that Git returned no such path.
#[derive(Debug, Default, Deserialize)]
pub struct GitFacts {
    pub toplevel: Option<PathBuf>,
    pub common_dir: Option<PathBuf>,
    pub worktrees: Vec<PathBuf>,
}

fn absolute(path: &Path) -> ReadResult<PathBuf> {
    if !path.is_absolute() || path.to_str().is_none() {
        return Err(error(InvalidInput));
    }
    let mut out = PathBuf::new();
    for c in path.components() {
        if c == Component::ParentDir {
            out.pop();
        } else {
            out.push(c);
        }
    }
    Ok(out)
}

fn canonical(path: &Path) -> ReadResult<PathBuf> {
    let abs = absolute(path)?;
    let Some(real) = optional(|| fs::canonicalize(&abs))? else {
        return Ok(abs);
    };
    let s = real.to_str().ok_or(error(InvalidInput))?;
    // Node's realpathSync.native returns DOS/UNC paths, not Win32 verbatim paths.
    if cfg!(windows) {
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return Ok(format!(r"\\{rest}").into());
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return Ok(rest.into());
        }
    }
    Ok(real)
}

pub fn repo_root(cwd: &Path, git: Option<&GitFacts>) -> ReadResult<PathBuf> {
    let cwd = absolute(cwd)?;
    if let Some(facts) = git {
        return absolute(facts.toplevel.as_deref().unwrap_or(&cwd));
    }
    if cwd.try_exists().map_err(io_error)? {
        for dir in cwd.ancestors() {
            if dir.ends_with(".git") {
                break;
            }
            if dir.join(".git").try_exists().map_err(io_error)? {
                return Ok(dir.into());
            }
        }
    }
    Ok(cwd)
}

pub fn workspace_trajectory_dir(home: &Path, root: &Path) -> ReadResult<PathBuf> {
    let path = canonical(root)?;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
    let mut invalid = false;
    let mut slug = String::new();
    for c in name.chars() {
        let valid = c.is_ascii_alphanumeric() || "._-".contains(c);
        if valid {
            slug.push(c);
        } else if !invalid {
            slug.push('-');
        }
        invalid = !valid;
    }
    let slug = slug.trim_matches('-');
    let slug = if slug.is_empty() { "workspace" } else { slug };
    let digest = short_hash(path.to_str().ok_or(error(InvalidInput))?);
    Ok(absolute(home)?
        .join("trajectories")
        .join(format!("{slug}-{digest}")))
}

/// The read side never creates `jobs/`, not even on a cache miss.
pub use workspace_trajectory_dir as workspace_state_dir;

pub fn repo_index_file_path(home: &Path, common: &Path) -> ReadResult<PathBuf> {
    let hash = short_hash(canonical(common)?.to_str().ok_or(error(InvalidInput))?);
    Ok(absolute(home)?
        .join("repo-index")
        .join(format!("{hash}.json")))
}

fn text(path: &Path) -> ReadResult<String> {
    Ok(
        String::from_utf8_lossy(&read_file(path)?.unwrap_or_default())
            .trim()
            .into(),
    )
}

pub fn git_common_dir(root: &Path) -> ReadResult<Option<PathBuf>> {
    let root = absolute(root)?;
    if !root.try_exists().map_err(io_error)? {
        return Ok(None);
    }
    for dir in root.ancestors() {
        let marker = dir.join(".git");
        let git = match optional(|| fs::metadata(&marker))? {
            Some(m) if m.is_dir() => marker,
            Some(m) if m.is_file() => {
                let raw = text(&marker)?;
                let Some(rel) = raw.lines().find_map(|l| l.strip_prefix("gitdir:")) else {
                    return Ok(None);
                };
                absolute(&dir.join(rel.trim()))?
            }
            None if dir.join("objects").is_dir()
                && dir.join("refs").is_dir()
                && dir.join("HEAD").is_file() =>
            {
                dir.to_owned()
            }
            None => continue,
            _ => return Ok(None),
        };
        let common = absolute(&git.join(text(&git.join("commondir"))?))?;
        return if common.join("HEAD").try_exists().map_err(io_error)? {
            Ok(Some(canonical(&common)?))
        } else {
            Ok(None)
        };
    }
    Ok(None)
}

fn list(path: &Path, directories: bool) -> ReadResult<Vec<PathBuf>> {
    let mut paths = Vec::new();
    if let Some(dir) = optional(|| fs::read_dir(path))? {
        for item in dir {
            let item = item.map_err(io_error)?;
            let kind = item.file_type().map_err(io_error)?;
            if (directories && kind.is_dir())
                || (!directories
                    && kind.is_file()
                    && item.path().extension().is_some_and(|ext| ext == "json"))
            {
                paths.push(item.path());
            }
        }
    }
    paths.sort();
    Ok(paths)
}

fn worktrees(common: &Path) -> ReadResult<Vec<PathBuf>> {
    let mut roots = vec![main_root(common).to_owned()];
    for dir in list(&common.join("worktrees"), true)? {
        let file = text(&dir.join("gitdir"))?;
        if file.is_empty() {
            continue;
        }
        if let Some(root) = dir.join(file).parent() {
            roots.push(canonical(root)?);
        }
    }
    roots[1..].sort();
    Ok(roots)
}

fn main_root(common: &Path) -> &Path {
    if common.ends_with(".git") {
        common.parent().unwrap_or(common)
    } else {
        common
    }
}

#[derive(Debug, Serialize)]
pub struct Trajectory {
    pub workspace_root: PathBuf,
    pub trajectory_dir: PathBuf,
    pub is_primary: bool,
    pub worktree_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nested_repo_name: Option<String>,
}

fn root_field(v: &Value, key: &str) -> Option<PathBuf> {
    v[key]
        .as_str()
        .map(str::trim)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

// An index or unrelated trajectory is a discovery hint only. Once admitted, read strictly.
fn hint(path: &Path) -> ReadResult<Value> {
    Ok(read_file(path)?
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default())
}

struct Family<'a> {
    home: &'a Path,
    primary: PathBuf,
    indexes: Vec<Value>,
    seen: HashSet<PathBuf>,
    entries: Vec<Trajectory>,
}

impl Family<'_> {
    fn nested(&self, root: &Path) -> Option<String> {
        let rel = root.strip_prefix(&self.primary).ok()?.to_str()?;
        (!rel.is_empty()).then(|| rel.replace(std::path::MAIN_SEPARATOR, "/"))
    }

    fn add(&mut self, root: PathBuf, nested: Option<&str>) -> ReadResult<()> {
        let trajectory_dir = workspace_state_dir(self.home, &root)?;
        if self
            .entries
            .iter()
            .any(|t| t.trajectory_dir == trajectory_dir)
        {
            return Ok(());
        }
        let is_primary = root == self.primary;
        let child = nested.and_then(|_| self.nested(&root));
        let worktree_name = (!is_primary && child.is_none()).then(|| {
            root.file_name()
                .unwrap_or(root.as_os_str())
                .to_string_lossy()
                .into_owned()
        });
        self.entries.push(Trajectory {
            workspace_root: root,
            trajectory_dir,
            is_primary,
            worktree_name,
            nested_repo_name: child.or_else(|| nested.map(String::from)),
        });
        Ok(())
    }

    fn members(
        &mut self,
        common: PathBuf,
        nested: Option<&str>,
        supplied: Option<&GitFacts>,
    ) -> ReadResult<()> {
        if !self.seen.insert(common.clone()) {
            return Ok(());
        }
        let mut roots = match supplied {
            Some(facts) => facts.worktrees.clone(),
            None => worktrees(&common)?,
        };
        let known = roots.len();
        for index in &self.indexes {
            if root_field(index, "common_git_dir").as_ref() != Some(&common) {
                continue;
            }
            for item in index["trajectories"].as_array().into_iter().flatten() {
                if let Some(root) = root_field(item, "workspace_root")
                    && root_field(item, "trajectory_dir")
                        == Some(workspace_state_dir(self.home, &root)?)
                {
                    roots.push(root);
                }
            }
        }
        for (i, root) in roots.into_iter().enumerate() {
            let root = canonical(&root)?;
            if !root.try_exists().map_err(io_error)? {
                if i >= known
                    && workspace_state_dir(self.home, &root)?
                        .join("state.json")
                        .is_file()
                {
                    self.add(root, nested)?;
                }
                continue;
            }
            // Environment overrides are authoritative only for host-verified worktrees.
            if (supplied.is_some() && i < known) || git_common_dir(&root)?.as_ref() == Some(&common)
            {
                self.add(root, nested)?;
            }
        }
        Ok(())
    }

    fn scan_nested(&mut self) -> ReadResult<()> {
        for dir in list(&self.home.join("trajectories"), true)? {
            let state = hint(&dir.join("state.json"))?;
            let root = root_field(&state, "workspace_root").or_else(|| {
                self.indexes
                    .iter()
                    .flat_map(|idx| idx["trajectories"].as_array().into_iter().flatten())
                    .find(|item| root_field(item, "trajectory_dir").as_ref() == Some(&dir))
                    .and_then(|item| root_field(item, "workspace_root"))
            });
            let Some(root) = root else { continue };
            let root = canonical(&root)?;
            let Some(name) = self.nested(&root) else {
                continue;
            };
            if !root.is_dir() || workspace_state_dir(self.home, &root)? != dir {
                continue;
            }
            self.add(root.clone(), Some(&name))?;
            if let Some(common) = git_common_dir(&root)? {
                self.members(common, Some(&name), None)?;
            }
        }
        // A nested repo can have only out-of-tree trajectories, none in its main root.
        for i in 0..self.indexes.len() {
            if let Some(common) = root_field(&self.indexes[i], "common_git_dir") {
                let root = main_root(&common);
                if let Some(name) = self.nested(root)
                    && git_common_dir(root)?.as_ref() == Some(&common)
                {
                    self.members(common, Some(&name), None)?;
                }
            }
        }
        Ok(())
    }
}

#[derive(Debug)]
pub struct Workspace {
    home: PathBuf,
    root: PathBuf,
    git: Option<GitFacts>,
}

#[derive(Debug, Serialize)]
pub struct LocatedJob {
    pub root: PathBuf,
    pub job: Value,
}

impl Workspace {
    /// Open an explicit root, without walking to an ancestor of a pinned trajectory.
    pub fn open(home: &Path, root: &Path, git: Option<GitFacts>) -> ReadResult<Self> {
        let root = absolute(root)?;
        if !fs::metadata(&root).map_err(io_error)?.is_dir() {
            return Err(error(NotFound));
        }
        Ok(Self {
            home: absolute(home)?,
            root,
            git,
        })
    }

    pub fn load_state(&self) -> ReadResult<Value> {
        if !self.root.try_exists().map_err(io_error)? {
            return Err(error(NotFound));
        }
        self.read_owned(&self.root)
    }

    fn read_owned(&self, root: &Path) -> ReadResult<Value> {
        let dir = workspace_state_dir(&self.home, root)?;
        if optional(|| fs::symlink_metadata(&dir))?.is_some_and(|m| m.is_symlink()) {
            return Err(error(Unauthorized));
        }
        let view = state::load_state(&dir)?;
        if let Some(saved) = root_field(&view, "workspace_root")
            && canonical(&saved)? != canonical(root)?
        {
            return Err(error(Unauthorized));
        }
        Ok(view)
    }

    pub fn resolve_family_trajectories(&self) -> ReadResult<Vec<Trajectory>> {
        if !self.root.try_exists().map_err(io_error)? {
            return Err(error(NotFound));
        }
        let primary = canonical(&self.root)?;
        let mut family = Family {
            home: &self.home,
            primary: primary.clone(),
            indexes: vec![],
            seen: HashSet::new(),
            entries: vec![],
        };
        family.add(primary.clone(), None)?;
        for file in list(&self.home.join("repo-index"), false)? {
            let index = hint(&file)?;
            if let Some(common) = root_field(&index, "common_git_dir")
                && repo_index_file_path(&self.home, &common)? == file
            {
                family.indexes.push(index);
            }
        }
        let common = match &self.git {
            Some(facts) => facts.common_dir.as_deref().map(canonical).transpose()?,
            None => git_common_dir(&primary)?,
        };
        if let Some(common) = common {
            family.members(common, None, self.git.as_ref())?;
        }
        family.scan_nested()?;
        Ok(family.entries)
    }

    pub fn lookup_pinned(&self, trajectory: &Path, id: &str) -> ReadResult<LocatedJob> {
        let dir = absolute(trajectory)?;
        let entry = self
            .resolve_family_trajectories()?
            .into_iter()
            .find(|e| e.trajectory_dir == dir)
            .ok_or(error(NotFound))?;
        self.find_in(entry.workspace_root, id)?
            .ok_or(error(NotFound))
    }

    fn find_in(&self, root: PathBuf, id: &str) -> ReadResult<Option<LocatedJob>> {
        let mut state = self.read_owned(&root)?;
        Ok(state["jobs"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|j| j["id"] == id)
            .map(|job| LocatedJob {
                root,
                job: job.take(),
            }))
    }

    pub fn lookup_job(&self, id: Option<&str>) -> ReadResult<LocatedJob> {
        let mut local = self.load_state()?;
        let jobs = local["jobs"].as_array_mut().unwrap();
        let job = match id {
            None | Some("") => jobs.pop(),
            Some(id) => jobs.iter_mut().find(|j| j["id"] == id).map(Value::take),
        };
        if let Some(job) = job {
            return Ok(LocatedJob {
                root: self.root.clone(),
                job,
            });
        }
        if let Some(id) = id.filter(|s| !s.is_empty()) {
            for entry in self.resolve_family_trajectories()?.into_iter().skip(1) {
                if let Some(found) = self.find_in(entry.workspace_root, id)? {
                    return Ok(found);
                }
            }
        }
        Err(error(NotFound))
    }
}
