use braid_core::board::delivery::{
    delta, diff, export_evidence, freshness, handoff, verification_result,
};
use braid_core::board::usage::{doctor, estimate, ledger, normalize, preflight, update_available};
use braid_core::{ErrorCategory, board::index::BoardIndex};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::time::Instant;

#[test]
fn dirty_baseline_is_not_a_turn_and_untracked_is_not_committed() {
    let before = json!({"head":"a","status":[{"path":"old","status":" M","sig":"a"},
        {"path":"cleaned","status":" M"},{"path":"changed","status":" M","sig":"a"}]});
    let after = json!({"head":"b","status":[{"path":"old","status":" M","sig":"a"},
        {"path":"changed","status":" M","sig":"b"},{"path":"new","status":"??"}],
        "committed":[{"path":"code","status":"A"}]});
    assert_eq!(
        delta(&before, &after)["files"],
        json!(["code", "changed", "new", "cleaned"])
    );
    assert_eq!(delta(&Value::Null, &after)["files"], json!([]));
    let mut row = json!({"job":{"id":"one","workspace_delta":["?? new"," M changed","../bad"]}});
    let mut facts = json!({"head":"b","is_git":true,"commits":["a","b"],"workspace":"w",
        "untracked":[{"path":"new","text":"ok\n"},{"path":"other","text":"other"}],
        "workspace_diff":"diff --git a/changed b/changed\n-old\n+edit",
        "turn_diff":"diff --git a/code b/code\n+line"});
    let workspace = diff(&row, &facts, "workspace");
    assert_eq!(workspace["files"], json!(["new", "changed"]));
    assert_eq!(
        workspace["totals"],
        json!({"files":2,"added":2,"removed":1})
    );
    assert_eq!(
        diff(&row, &facts, "branch")["unavailable_reason"],
        "no_base_branch"
    );
    facts["refs"] = json!({"origin/main":{"head":"a","merge_base":"a"}});
    assert_eq!(
        diff(&row, &facts, "branch")["files"],
        json!(["new", "other"])
    );
    assert_eq!(
        diff(&row, &facts, "turn")["unavailable_reason"],
        "missing_commit_range"
    );
    row["job"]["base_head"] = json!("a");
    row["job"]["end_head"] = json!("b");
    let turn = diff(&row, &facts, "turn");
    assert_eq!(turn["attribution"], "shared_workspace_range");
    assert_eq!(turn["files"], json!(["code"]));
    facts["turn_diff"] = json!("界".repeat(25000));
    assert_eq!(diff(&row, &facts, "turn")["truncated"], true);
}

#[test]
fn fresh_is_not_a_synonym_for_passing() {
    let v = json!({"ok":true,"timed_out":true,"verified_at":NOW,"status_fingerprint":"a"});
    assert_eq!(verification_result(&v), Some(false));
    assert_eq!(freshness(&v, &v), Some("current"));
    assert_eq!(freshness(&v, &json!({"git_head":"a"})), Some("stale"));
    assert_eq!(freshness(&v, &Value::Null), Some("unknown"));
    assert_eq!(freshness(&json!({}), &v), None);
}

#[test]
fn redact_before_clipping_and_select_only_current_replies() {
    let marker = format!("ghp_{}", "z".repeat(30));
    let rows = json!([{"job":{"id":"a","status":"done","target":"codex",
        "workspace_delta":[" M p","?? p"]},"spec":{"prompt":marker},"result":"answer"},
        {"job":{"id":"b","continued_from":"a","status":"done","target":"dsh",
        "workflow":{"execution_seq":2}},"result":"obsolete","final":{"execution_seq":1}}]);
    let evidence = export_evidence(rows.as_array().unwrap(), "b", true);
    assert_eq!(evidence["turn_count"], 2);
    assert_eq!(evidence["turns"][0]["files"], json!(["p"]));
    assert_eq!(evidence["turns"][0]["prompt"], "[REDACTED:GITHUB_TOKEN]");
    assert!(!evidence.to_string().contains("obsolete"));
    let mut row = rows[0].clone();
    row["result"] = json!(format!("{}{}", marker, "中文".repeat(900)));
    for cap in [1, 80, 512, 2048] {
        let summary = handoff(&row, cap);
        let s = summary["summary"].as_str().unwrap();
        assert!(s.len() <= cap && !s.contains("ghp_") && summary["truncated"] == true);
    }
}

const NOW: &str = "2026-12-30T00:00:00.000Z";

fn sample(n: usize) -> Value {
    let entries: Vec<_> = (0..n)
        .map(|i| {
            json!({"job":{"id":format!("j{i:03}"),"target":"codex",
        "started_at":"2026-12-28T00:00:00Z","finished_at":"2026-12-28T00:01:00Z",
        "status":"done","caller_host":"codex-cli","caller_session_id":"a"},
        "spec":{"prompt":"Plan"},"result":"finished","artifact_stamp":"a"})
        })
        .collect();
    json!({"workspace":"w","trajectory":"primary","caller_host":"codex","session_id":"a",
        "now":NOW,"entries":entries})
}

#[test]
fn five_hundred_rows_drop_and_rebuild_exactly() {
    let mut index = BoardIndex::default();
    let mut input = sample(500);
    let board = index.query(&input).unwrap().clone();
    assert_eq!(board["jobs"][0]["id"], "j499");
    assert_eq!(board["session_tree"]["stats"]["total"], 500);
    assert_eq!(board["jobs"][0]["permissions"], "unrestricted");
    assert_eq!(board["jobs"][0]["readonly"], false);
    assert!(board["jobs"][0]["callback_receipts"].is_null());
    assert_eq!(index.query(&input).unwrap(), &board);
    index.clear();
    assert_eq!(index.query(&input).unwrap(), &board);
    input["now"] = json!("2026-12-30T00:00:01Z");
    assert_eq!(index.query(&input).unwrap()["etag"], board["etag"]);
    input["entries"][0]["result"] = json!("modified");
    assert_ne!(index.query(&input).unwrap()["etag"], board["etag"]);
    for (field, value) in [
        ("workspace", "b"),
        ("trajectory", "alt"),
        ("caller_host", "dsh"),
        ("session_id", "b"),
        ("view", "archived"),
        ("config_stamp", "z"),
    ] {
        let prev = index.version().to_owned();
        input[field] = json!(value);
        index.query(&input).unwrap();
        assert_ne!(index.version(), prev);
    }
    assert_eq!(index.query(&input).unwrap()["jobs"], json!([]));
    assert_eq!(index.query(&sample(500)).unwrap(), &board);
}

#[test]
fn session_lineage_execution_scope_and_approval() {
    let mut q = sample(4);
    q["entries"][0]["job"]["archived_at"] = json!(NOW);
    q["entries"][1]["job"]["handed_off_from"] = json!("j000");
    q["entries"][2]["job"]["caller_host"] = json!("agy");
    q["entries"][3]["job"] = json!({"id":"flow","target":"flow","status":"attention",
        "workflow":{"execution_seq":2,"phase":"waiting_approval","waiting_stage":"s"},
        "callback_receipts":[{"status":"delivered"},{"execution_seq":2,"status":"failed",
            "outcome_unknown":true}],"root_caller":{"host":"codex","session_id":"b"}});
    let mut index = BoardIndex::default();
    let board = index.query(&q).unwrap().clone();
    assert_eq!(board["jobs"][0]["thread_size"], 2);
    assert_eq!(board["session_tree"]["sessions"][0]["key"], "codex:a");
    let flow = &board["jobs"][2];
    assert_eq!(flow["callback_receipts"]["status"], "unknown");
    assert_eq!(flow["callback_receipts"]["count"], 1);
    assert_eq!(flow["recovery"]["blocked"], "forbidden");
    assert_eq!(flow["recovery"]["reasons"], json!(["delivery", "approval"]));
    assert_eq!(flow["has_result"], false);
    q["entries"][3]["job"]["workflow"]["execution_seq"] = json!(3);
    let rerun = index.query(&q).unwrap();
    assert_ne!(rerun["jobs"][2]["execution_id"], flow["execution_id"]);
    assert!(rerun["jobs"][2]["callback_receipts"].is_null());
    q["view"] = json!("active");
    assert_eq!(
        index.query(&q).unwrap()["jobs"].as_array().unwrap().len(),
        2
    );
    q["entries"].as_array_mut().unwrap().pop();
    assert_eq!(
        index.query(&q).unwrap()["jobs"].as_array().unwrap().len(),
        1
    );
    q["entries"] = json!([null]);
    assert_eq!(index.query(&q).unwrap_err(), ErrorCategory::CorruptState);
}

#[test]
fn detail_is_pinned_and_live_probes_never_leak_previous_workspace() {
    let mut index = BoardIndex::default();
    let mut q = sample(1);
    q["entries"][0]["job"]["status"] = json!("running");
    q["entries"][0]["inspection"] = json!({"worker_check":{"state":"matched"}});
    q["entries"][0]["events_size"] = json!(3);
    q["detail"] = json!({"id":"j000","since_offset":4});
    let response = index.query(&q).unwrap();
    assert_eq!(response["full_refresh_required"], true);
    assert_eq!(response["job"]["status"], "running");
    q["entries"][0]["inspection"] = json!({"status":"crashed","worker_check":{"state":"reused"}});
    q["detail"] = json!({"id":"j000"});
    let detail = index.query(&q).unwrap();
    assert_eq!(detail["job"]["recovery"]["blocked"], "pid_reused");
    q["detail"]["execution_id"] = json!("old");
    assert_eq!(index.query(&q).unwrap_err(), ErrorCategory::NotFound);
    q["workspace"] = json!("another");
    q["entries"] = json!([]);
    assert_eq!(index.query(&q).unwrap_err(), ErrorCategory::NotFound);
}

#[test]
fn ledger_filters_before_aggregation_and_never_bills_estimates() {
    let jobs = json!([
        {"workspace":"a", "id":"old", "target":"agy", "started_at":"2026-11-29"},
        {"workspace":"a", "id":"x", "target":"codex", "model":"gpt-5",
         "finished_at":"2026-11-30", "usage":{"input_tokens":1000, "cached_tokens":400}},
        {"workspace":"b", "id":"y", "target":"claude", "native":{"total_cost_usd":2},
         "usage":{"input_tokens":100,"cache_read_input_tokens":50}},
        {"workspace":"b", "id":"x", "target":"claude"}
    ]);
    let rows = jobs.as_array().unwrap();
    let current = ledger(rows, Some("a"), false, None, NOW);
    assert_eq!(current["totals"]["jobs"], 1);
    assert_eq!(current["totals"]["cost_usd"], 0);
    assert_eq!(current["totals"]["total_tokens"], 1000);
    let all = ledger(rows, None, true, Some(0.), NOW);
    assert_eq!(all["totals"]["jobs"], 3);
    assert_eq!(all["by_target"]["claude"]["total_tokens"], 150);
    assert_eq!(all["totals"]["cost_usd"], 2);
    assert_eq!(ledger(rows, None, false, None, NOW)["totals"]["jobs"], 0);
    assert_eq!(estimate(&rows[0])["cost_kind"], Value::Null);
    assert_eq!(
        estimate(&rows[1]),
        json!({"cost_kind":"estimated","cost_usd":0.00175})
    );
    assert_eq!(estimate(&rows[2])["cost_kind"], "native");
    let mut separate = rows[1].clone();
    separate["usage"]["input_includes_cache"] = json!(false);
    assert_eq!(estimate(&separate)["cost_usd"], 0.00275);
}

#[test]
fn recommendations_need_positive_probe_evidence() {
    let lock = json!({"present":true,"owner_pid":8,"alive":false,"symlink":true});
    let report = doctor(&json!({"lock":lock,"jobs":[{"status":"crashed"}],
        "worktrees":[{"dirty":true,"exists":true}]}));
    assert_eq!(report["state_lock"]["stale"], false);
    assert_eq!(report["jobs"]["crashed"], 1);
    assert_eq!(report["managed_worktrees"]["dirty"], 1);
    assert_eq!(report["total_applied"], 0);
    let mut facts = json!({"name":"feature","inside_bucket":true,"exists":true,
        "registered":true,"worktree_head":"a","target_head":"b","git_version":"2.38.1",
        "merge_code":1,"conflicts":["x"]});
    assert_eq!(preflight(&facts)["status"], "conflict");
    facts["git_version"] = json!("2.37.1");
    assert_eq!(preflight(&facts)["status"], "unavailable");
    assert!(update_available("v1.0.0-rc", "1.0.0"));
    assert!(!update_available("unknown", "1.0.0"));
}

// Only the migration harness invokes this test. It supplies facts, never expected output.
#[test]
#[ignore = "node scripts/migration/p3-03-board-parity.mjs"]
fn parity_probe() {
    let base = option_env!("CARGO_TARGET_TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let name = std::env::var("BRAID_P3_FIXTURE").unwrap();
    assert!(
        name.starts_with("p3-board-")
            && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    );
    let bytes = std::fs::read(base.join(name).join("input.json")).unwrap();
    let plan: Vec<Value> = serde_json::from_slice(&bytes).unwrap();
    let mut index = BoardIndex::default();
    for op in plan {
        let input = &op["input"];
        let answer = match op["op"].as_str().unwrap() {
            "board" => index.query(input).unwrap().clone(),
            "price" => estimate(input),
            "normalize" => normalize(input),
            "usage" => ledger(
                input["jobs"].as_array().unwrap(),
                input["workspace"].as_str(),
                input["all"] == true,
                input["days"].as_f64(),
                NOW,
            ),
            "verify" => json!({"result":verification_result(&input["v"]),
                "freshness":freshness(&input["v"],&input["live"])}),
            "export" => export_evidence(
                input["entries"].as_array().unwrap(),
                input["id"].as_str().unwrap(),
                input["thread"] == true,
            ),
            "handoff" => handoff(&input["row"], input["limit"].as_u64().unwrap() as usize),
            "diff" => diff(
                &input["row"],
                &input["facts"],
                input["mode"].as_str().unwrap(),
            ),
            "delta" => delta(&input["before"], &input["after"]),
            op => panic!("unexpected probe {op}"),
        };
        println!("P3 {answer}");
    }
    let input = sample(500);
    let reference = index.query(&input).unwrap().clone();
    let mut rebuild = Vec::new();
    let mut hot = Vec::new();
    for _ in 0..15 {
        index.clear();
        let start = Instant::now();
        let actual = index.query(std::hint::black_box(&input)).unwrap();
        rebuild.push(start.elapsed().as_secs_f64() * 1000.);
        assert_eq!(actual, &reference);
        let start = Instant::now();
        let actual = index.query(std::hint::black_box(&input)).unwrap();
        hot.push(start.elapsed().as_secs_f64() * 1000.);
        assert_eq!(actual, &reference);
    }
    println!("P3 {}", json!({"rows":500,"rebuild":rebuild,"hot":hot}));
}
