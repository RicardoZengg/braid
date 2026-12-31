//! Build approval evidence without the checkpoint store's write lock or a Git probe.
use super::super::{jobs::read_json, redact};
use super::{Definition, list, text};
use braid_core::{
    board::delivery::{freshness, verification_result},
    flow::approval,
};
use serde_json::{Value, json};
use std::{fs, path::Path};

fn child<'a>(jobs: &'a [Value], task: &Value) -> Option<&'a Value> {
    let mut found = jobs.iter().filter(|j| j["id"] == task["job_id"]);
    let job = found.next()?;
    let meta = &job["workflow_task"];
    (found.next().is_none()
        && ["execution_seq", "stage_key", "task_key"]
            .iter()
            .all(|k| meta[*k].is_null() || meta[*k] == task[*k]))
    .then_some(job)
}

fn excerpt(task: &Value, job: &Value, files: &Path) -> String {
    let reference = Path::new(text(&task["result_ref"]));
    let body = if reference.parent() == Some(files)
        && let Some(value) = read_json(reference).filter(|v| !v.is_null())
    {
        value
            .as_str()
            .map_or_else(|| value.to_string(), str::to_owned)
    } else {
        let file = Path::new(text(&job["result_file"]));
        if !file.is_file() || file.is_symlink() {
            return String::new();
        }
        let raw = fs::read_to_string(file)
            .unwrap_or_default()
            .replace("\r\n", "\n");
        let end = [
            "workspace delta]",
            "warning]",
            "verification:",
            "flow profile:",
        ]
        .iter()
        .filter_map(|s| raw.find(&format!("\n---\n[braid {s}")))
        .min()
        .unwrap_or(raw.len());
        raw[..end].to_owned()
    };
    let mut clean = redact(&body)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    clean.truncate(clean.floor_char_boundary(280));
    clean
}

pub(super) fn read(
    job: &Value,
    files: &Path,
    def: Option<&Definition>,
    rows: &[Value],
    jobs: &[Value],
) -> Value {
    let w = &job["workflow"];
    let mut outputs = json!({});
    if let Some(tasks) = w["tasks"].as_object() {
        for (slot, task) in tasks {
            if task["phase"] == "done"
                && let Some(child) = child(jobs, task)
                && child["flow_id"] == job["id"]
                && let Some((stage, key)) = slot.split_once('/')
            {
                outputs[stage][key] = excerpt(task, child, files).into();
            }
        }
    }
    // Recorded fingerprints are not live observations. Unknown freshness cannot pass a gate.
    if let Some(def) = def {
        let evidence = approval::evidence(def, job, jobs, &outputs, &Value::Null);
        if !evidence.is_null() {
            return evidence;
        }
    }
    legacy(w, rows, jobs, &outputs)
}

// Older checkpoints have no definition. Use only the recorded dependency edges and
// execution-bound children, never the workspace's current (possibly edited) flow.
fn legacy(w: &Value, rows: &[Value], jobs: &[Value], outputs: &Value) -> Value {
    let mut approvals = vec![];
    for key in list(&w["waiting_stages"]) {
        let Some((i, gate)) = rows.iter().enumerate().find(|(_, s)| s["key"] == *key) else {
            continue;
        };
        let mut entry = json!({"waiting_stage":{"key":key,"title":redact(text(&gate["title"]))}});
        let required = w["stages"][i]["verify_gate"] == "required";
        let mut sources = list(&gate["depends_on"]).to_vec();
        let mut dependencies = vec![];
        let mut visited = 0;
        while let Some(key) = sources.get(visited).cloned() {
            visited += 1;
            let Some(stage) = rows.iter().find(|s| s["key"] == key) else {
                continue;
            };
            if required {
                for dep in list(&stage["depends_on"]) {
                    if !sources.contains(dep) {
                        sources.push(dep.clone());
                    }
                }
            }
            let mut files = Vec::new();
            let mut tasks = vec![];
            if stage["phase"] == "done" {
                for task in list(&stage["tasks"]) {
                    let slot = format!("{}/{}", text(&key), text(&task["key"]));
                    let t = &w["tasks"][&slot];
                    let job = child(jobs, t).unwrap_or(&Value::Null);
                    let mut paths = vec![];
                    for file in list(&job["workspace_delta"]) {
                        let path = redact(file.as_str().unwrap_or(text(&file["path"])));
                        if !path.is_empty() {
                            if !files.contains(&path) {
                                files.push(path.clone());
                            }
                            if paths.len() < 12 && !paths.contains(&path) {
                                paths.push(path);
                            }
                        }
                    }
                    let v = &job["verification"];
                    let verification = v.is_object().then(|| json!({"ok":verification_result(v),"command":redact(text(&v["command"])),"exit_code":v["exit_code"],"verified_at":v["verified_at"],"duration_ms":v["duration_ms"],"freshness":freshness(v,&Value::Null)}));
                    let excerpt = text(&outputs[text(&key)][text(&task["key"])]);
                    let mut row = json!({"task_key":task["key"],"job_id":task["job_id"],"execution_seq":t["execution_seq"],"target":job.get("target").unwrap_or(&t["target"]),"model":job["model"],"status":job.get("status").unwrap_or(&t["phase"]),"summary_excerpt":excerpt,"changed_files":paths,"verification":verification});
                    if required && t["verify"].is_string() && entry["verify_gate_blocked"].is_null()
                    {
                        entry["verify_gate_blocked"] = slot.into();
                    }
                    if job.is_null() && !t["job_id"].is_null() {
                        row["issue"] = "stale".into();
                    } else if verification_result(v) == Some(false) {
                        row["issue"] = "verification_failed".into();
                    } else if verification.is_some() || t["verify"].is_string() {
                        row["issue"] = "verification_missing".into();
                    } else if excerpt.is_empty() {
                        row["issue"] = "missing".into();
                    }
                    tasks.push(row);
                }
            }
            dependencies.push(json!({"key":key,"title":redact(text(&stage["title"])),"phase":stage["phase"],"tasks":tasks,"changed_files_total":files.len(),"changed_files":&files[..files.len().min(25)]}));
        }
        entry["dependencies"] = dependencies.into();
        approvals.push(entry);
    }
    let Some(primary) = approvals.first() else {
        return Value::Null;
    };
    let deps = list(&primary["dependencies"]);
    let mut files = vec![];
    let mut verifications = vec![];
    for dep in deps {
        for file in list(&dep["changed_files"]) {
            if !files.contains(file) {
                files.push(file.clone());
            }
        }
        for task in list(&dep["tasks"]) {
            if let Some(mut v) = task["verification"].as_object().cloned() {
                v.insert("stage_key".into(), dep["key"].clone());
                for k in ["task_key", "job_id"] {
                    v.insert(k.into(), task[k].clone());
                }
                verifications.push(v);
            }
        }
    }
    json!({"approvals":approvals,"waiting_stage":primary["waiting_stage"],"previous_stage":deps.first(),"changed_files":&files[..files.len().min(25)],"changed_files_total":if deps.len()==1 {deps[0]["changed_files_total"].clone()} else {json!(files.len())},"verifications":verifications})
}
