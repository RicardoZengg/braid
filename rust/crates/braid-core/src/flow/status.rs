use super::{
    scheduler::{slot, waiting},
    staged::Definition,
    *,
};

pub(super) fn rounds(t: &Value) -> u64 {
    t["round"]
        .as_u64()
        .unwrap_or(0)
        .max(list(&t["attempts"]).len() as u64)
}

pub fn snapshot(def: &Definition, view: &Value) -> FlowResult<Value> {
    let j = &view["job"];
    let w = &j["workflow"];
    def.compatible(w)?;
    let mut stages = vec![];
    for (i, s) in def.stages().iter().enumerate() {
        let mut row = w["stages"][i].clone();
        let mut tasks = vec![];
        let mut max = 0;
        for task in list(&s["tasks"]) {
            let t = &w["tasks"][slot(s, task)];
            let n = rounds(t);
            max = max.max(n);
            let mut item = json!({"key":t["task_key"],"phase":t["phase"],"job_id":t["job_id"]});
            if n > 1 {
                item["rounds"] = n.into();
            }
            tasks.push(item);
        }
        row["tasks"] = tasks.into();
        if max > 0 {
            row["rounds"] = max.into();
        }
        remove(
            &mut row,
            &[
                "approved_via",
                "verify_gate",
                "fallback_target",
                "fallback_routed",
            ],
        );
        for k in ["error", "readonly", "worktrees"] {
            if !present(&row[k]) || row[k] == json!([]) {
                remove(&mut row, &[k]);
            }
        }
        stages.push(row);
    }
    let pending = waiting(w);
    let mut out = json!({"ok":true,"flow_id":j["id"],"status":j["status"],"phase":w["phase"],"workflow_phase":w["phase"],
        "execution_seq":w["execution_seq"],"waiting_stage":pending.first(),"waiting_stages":pending,"stages":stages,"terminal_summary":null});
    if !pending.is_empty() {
        out["workflow_approval_evidence"] = view["evidence"].clone();
    }
    if matches!(
        text(&j["status"]),
        "done" | "error" | "crashed" | "canceled" | "attention"
    ) {
        out["terminal_summary"] = first(&[&w["error"], &j["reason"], &w["phase"]]).clone();
        if crate::reader::state::has_current_result(j).unwrap_or(false) {
            use std::io::Read;
            if let Ok(file) = std::fs::File::open(text(&j["result_file"])) {
                let mut buf = Vec::new();
                if file.take(1600).read_to_end(&mut buf).is_ok() {
                    let preview = String::from_utf8_lossy(&buf);
                    let trimmed = preview.trim();
                    if !trimmed.is_empty() {
                        out["terminal_summary"] =
                            trimmed.chars().take(1200).collect::<String>().into();
                    }
                }
            }
        }
    }
    Ok(out)
}
