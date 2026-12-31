//! Supply bounded Git evidence to the shared board diff projector.
use super::{dispatch, redact, text};
use crate::mcp::jobs::read_json;
use braid_core::board::delivery;
use braid_runtime::targets::resolve_git_binary;
use serde_json::{Value, json};
use std::{
    fs,
    io::Read,
    path::Path,
    process::{Command, Stdio},
};

const LIMIT: u64 = 64 * 1024;

fn git(root: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new(resolve_git_binary()?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd
        .current_dir(root)
        .args([
            "--no-optional-locks",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.quotepath=false",
        ])
        .args(args)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env("GIT_NO_LAZY_FETCH", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut bytes = Vec::new();
    let read = child.stdout.take()?.take(LIMIT + 1).read_to_end(&mut bytes);
    let success = child.wait().ok()?.success();
    read.ok()?;
    (success || bytes.len() > LIMIT as usize).then(|| String::from_utf8_lossy(&bytes).into_owned())
}

fn commit(root: &Path, reference: &str) -> Option<String> {
    let output = git(
        root,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{reference}^{{commit}}"),
        ],
    )?;
    let hash = output.trim();
    (matches!(hash.len(), 40 | 64) && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| hash.to_owned())
}

fn branch_base(root: &Path, facts: &mut Value) {
    let origin = git(
        root,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .unwrap_or_default();
    for name in [
        origin.trim(),
        "origin/main",
        "origin/master",
        "main",
        "master",
    ] {
        if name.is_empty() || name.starts_with('-') {
            continue;
        }
        let Some(head) = commit(root, name) else {
            continue;
        };
        if !name.starts_with("origin/") && facts["head"] == head {
            continue;
        }
        if let Some(base) = git(root, &["merge-base", "HEAD", &head]) {
            facts["origin_head"] = name.into();
            facts["refs"][name] = json!({"head":head,"merge_base":base.trim()});
            break;
        }
    }
}

fn untracked(root: &Path, paths: &[&str]) -> Vec<Value> {
    let mut args = vec!["ls-files", "-z", "--others", "--exclude-standard", "--"];
    args.extend_from_slice(paths);
    let names = git(root, &args).unwrap_or_default();
    let mut files = Vec::new();
    let mut size = 0;
    for name in names
        .split_inclusive('\0')
        .filter_map(|name| name.strip_suffix('\0'))
        .take(100)
    {
        let path = root.join(name);
        if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= 16_384)
            || !root
                .canonicalize()
                .is_ok_and(|r| path.canonicalize().is_ok_and(|p| p.starts_with(r)))
        {
            continue;
        }
        let mut body = String::new();
        if fs::File::open(path)
            .and_then(|f| f.take(16_385).read_to_string(&mut body))
            .is_err()
            || body.contains('\0')
        {
            continue;
        }
        size += body.len();
        files.push(json!({"path":name,"text":redact(&body)}));
        if size > LIMIT as usize {
            break;
        }
    }
    files
}

pub(super) fn read(root: &Path, job: &Value, p: &Value) -> Value {
    if !p["executionId"].is_null() && p["executionId"] != dispatch::execution_id(job) {
        return super::denied("stale_snapshot");
    }
    let mode = text(&p["mode"]).trim();
    let progress = read_json(text(&job["progress_file"]));
    let meta = read_json(format!("{}.status.json", text(&job["result_file"])));
    let row = json!({"job":job,"progress":progress,"final":meta});
    let mut facts = json!({"workspace":root,"commits":[]});
    if !root.join(".git").exists() {
        return delivery::diff(&row, &facts, mode);
    }
    facts["head"] = json!(commit(root, "HEAD"));
    facts["is_git"] = facts["head"].is_string().into();
    facts["branch"] =
        json!(git(root, &["rev-parse", "--abbrev-ref", "HEAD"]).map(|s| s.trim().to_owned()));
    if mode == "branch" {
        branch_base(root, &mut facts);
    } else {
        for key in ["base_head", "end_head"] {
            let hash = text(&job[key]);
            if matches!(hash.len(), 40 | 64)
                && hash.bytes().all(|b| b.is_ascii_hexdigit())
                && commit(root, hash).is_some()
            {
                facts["commits"].as_array_mut().unwrap().push(hash.into());
            }
        }
    }
    // Let core normalize candidate paths, reject traversal and choose the base before reading bytes.
    let view = delivery::diff(&row, &facts, mode);
    let mode = text(&view["diff_mode"]);
    if !view["unavailable_reason"].is_null() || !view["base_head"].is_string() {
        return view;
    }
    let paths: Vec<_> = view["files"]
        .as_array()
        .into_iter()
        .flatten()
        .map(text)
        .collect();
    if mode == "workspace" && paths.is_empty() {
        return view;
    }
    let mut args = vec![
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        text(&view["base_head"]),
    ];
    if mode == "turn" {
        args.push(text(&view["end_head"]));
    }
    args.push("--");
    args.extend_from_slice(&paths);
    let Some(patch) = git(root, &args) else {
        return super::invalid("Could not read the workspace diff.");
    };
    facts[format!("{mode}_diff")] = redact(&patch).into();
    if mode != "turn" && patch.len() < LIMIT as usize {
        facts["untracked"] = untracked(root, &paths).into();
    }
    delivery::diff(&row, &facts, mode)
}
