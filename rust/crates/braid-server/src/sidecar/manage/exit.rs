//! Exit reconciliation only observes processes. Never signal a PID obtained from a stored job.
use super::{Value, json, list, lock, state, text, timestamp};
use braid_core::process::{IdentityCheckResult as Check, ProcessIdentity};
use std::{collections::HashSet, path::Path};

fn probe(pid: &Value, identity: &Value) -> Check {
    let Some(pid) = pid
        .as_u64()
        .and_then(|p| u32::try_from(p).ok())
        .filter(|p| *p > 1)
    else {
        return Check::Unknown;
    };
    if identity.is_null() {
        return match ProcessIdentity::probe(pid) {
            Ok(None) => Check::Dead,
            _ => Check::Unknown,
        };
    }
    match serde_json::from_value::<ProcessIdentity>(identity.clone()) {
        Ok(prior) if prior.pid == pid => prior.check(),
        _ => Check::Unknown,
    }
}

fn gone(pid: &Value, identity: &Value) -> bool {
    matches!(probe(pid, identity), Check::Dead | Check::Reused)
}

pub(super) fn unresolved(job: &Value) -> bool {
    let pending = !job["cancel_requested_at"].is_null() && !job["pid"].is_null();
    (!job["tree_cleanup"].is_null() && job["tree_cleanup"]["confirmed"] != true)
        || (pending && !gone(&job["pid"], &job["worker_identity"]))
        || (!job["target_pid"].is_null()
            && (pending || matches!(text(&job["status"]), "crashed" | "canceled"))
            && !gone(&job["target_pid"], &job["target_identity"]))
}

#[cfg(windows)]
fn tree_empty(parents: &HashSet<u32>, _: u32) -> bool {
    braid_core::process::windows_process_snapshot().is_ok_and(|rows| {
        !rows.is_empty() && rows.iter().all(|(_, parent, _)| !parents.contains(parent))
    })
}

#[cfg(not(windows))]
fn tree_empty(parents: &HashSet<u32>, target: u32) -> bool {
    std::process::Command::new("ps").args(["-e", "-o", "ppid=,pgid="]).output().is_ok_and(|out| {
        out.status.success() && !out.stdout.is_empty() && String::from_utf8_lossy(&out.stdout).lines().all(|row| {
            let mut parts = row.split_whitespace().map(str::parse::<u32>);
            matches!((parts.next(),parts.next()), (Some(Ok(parent)),Some(Ok(group))) if !parents.contains(&parent) && group != target)
        })
    })
}

fn checked_tree(prior: &Value) -> Option<()> {
    let tree = &prior["tree_cleanup"];
    let target = u32::try_from(prior["target_pid"].as_u64()?).ok()?;
    if tree["reason"] == "job_exit_unconfirmed"
        || tree["confirmed"] != false
        || prior["execution_started_at"].is_null()
        || !gone(&prior["target_pid"], &prior["target_identity"])
        || (!tree["descendants"].is_null() && !tree["descendants"].is_array())
    {
        return None;
    }
    let mut parents = HashSet::from([target]);
    for row in list(&tree["descendants"]) {
        if !gone(&row["pid"], row) {
            return None;
        }
        parents.insert(u32::try_from(row["pid"].as_u64()?).ok()?);
    }
    tree_empty(&parents, target).then_some(())
}

pub(super) fn reconcile(dir: &Path, prior: &Value) -> Option<Value> {
    let running = prior["status"] == "running";
    let pending = !prior["tree_cleanup"].is_null() && prior["tree_cleanup"]["confirmed"] != true;
    if !running && !pending {
        return None;
    }
    let worker = match probe(&prior["pid"], &prior["worker_identity"]) {
        Check::Dead => json!({"state":"exited","reason":"process_exited"}),
        Check::Reused => json!({"state":"reused","reason":"pid_reused"}),
        _ => return None,
    };
    if pending {
        checked_tree(prior)?;
    }
    let id = text(&prior["id"]);
    let mut fields = json!({});
    if running {
        for key in ["result_file", "spec_file"] {
            if let Some(file) = prior[key].as_str().filter(|s| !s.is_empty()) {
                let path = Path::new(file);
                if path.parent()? != dir.join("jobs")
                    || path.is_symlink()
                    || path.with_added_extension("status.json").is_symlink()
                    || path.with_added_extension("cancel").is_symlink()
                {
                    return None;
                }
            }
        }
        fields = state::inspect_job(prior, &worker).ok()?;
        if fields["status"] == "running" {
            return None;
        }
        if fields["finished_at"].is_null() {
            fields["finished_at"] = timestamp().into();
        }
    }
    if pending {
        fields["tree_cleanup"] = json!({"confirmed":true,"reason":"rechecked","previous_reason":prior["tree_cleanup"]["reason"],"checked_at":timestamp()});
        if prior["reason"] == "incomplete_teardown" && fields["reason"].is_null() {
            fields["reason"] = "cleanup_rechecked".into();
        }
    }
    lock::update_trajectory_state(dir, Default::default(), |raw| {
        let current = state::decode_state(&serde_json::to_vec(raw)?)
            .map_err(|_| std::io::ErrorKind::InvalidData)?;
        let mut matches = list(&current["jobs"])
            .iter()
            .enumerate()
            .filter(|(_, job)| job["id"] == id);
        let Some((index, job)) = matches.next() else {
            return Ok(None);
        };
        if matches.next().is_some() || job != prior {
            return Ok(None);
        }
        let row = &mut raw["jobs"][index];
        row.as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        if let Some(receipts) = row["callback_receipts"].as_array_mut() {
            for receipt in receipts.iter_mut().filter(|r| {
                r["status"] == "pending"
                    && r["execution_seq"].as_u64().unwrap_or(1)
                        == prior["workflow"]["execution_seq"].as_u64().unwrap_or(1)
            }) {
                receipt["status"] = "unknown".into();
                receipt["error"] = "Delivery interrupted. Verify with the receiver.".into();
            }
        }
        Ok(Some(row.clone()))
    })
    .ok()
    .flatten()
}
