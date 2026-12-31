//! The trajectory receipt is authoritative; a queue artifact is not a second claim.
use crate::worker::{config_paths, sha256, timestamp};
use braid_core::{dispatch, lock, reader::policy};
use serde_json::{Value, json};
use std::{fs, path::Path};

pub fn queue_dsh_report_reinject(job: &Value, root: &Path, result_text: &str) {
    let paths = config_paths(None);
    if let Ok(config) = policy::load_effective_config(&paths, Some(root), false) {
        queue_with_config(job, &paths.home, root, &config.config, result_text);
    }
}

pub fn queue_with_config(
    job: &Value,
    home: &Path,
    root: &Path,
    config: &Value,
    body: &str,
) -> Option<Value> {
    if config["dshReportReinject"] != true || job["caller_host"] != "dsh" {
        return None;
    }
    let mut scope = dispatch::Scope::new(home, root, &timestamp(), json!({})).ok()?;
    scope.config.config = config.clone();
    let receipt = dispatch::queue_dsh_report(&scope, job, body).ok()?;
    if receipt["status"] == "pending" {
        let queue = home.join("dsh-reinject");
        let key = sha256(receipt["key"].as_str()?.as_bytes());
        if !queue.is_symlink() && fs::create_dir_all(&queue).is_ok() {
            let file = queue.join(format!("{key}.json"));
            let _ = lock::write_atomic(&file, format!("{receipt:#}\n").as_bytes());
        }
    }
    Some(receipt)
}
