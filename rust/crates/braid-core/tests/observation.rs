use braid_core::observation::*;
use serde_json::{Value, json};

fn route_facts() -> Value {
    json!({
        "now": 1000, "cwd": "D:/work", "isGitRepo": false,
        "agentSpecs": {
            "agy": {"defaults":{"model":"gemini-4-neon","effort":"medium"},
                "capabilities":{"efforts":["medium","xhigh"]}},
            "codex": {"capabilities":{"readonly":true,"efforts":["medium"]}},
            "claude": {}, "grok": {}
        },
        "targetOrder":["agy","codex","claude","grok"],
        "available":["agy","codex","claude"],
        "config":{"routing":{"mode":"auto_safe","autoSafeScenarios":["default"]}},
        "routingState":{"sessions":{"s":{"count":1}}}
    })
}

#[test]
fn preview_is_pure_and_strong_isolation_can_skip_an_eligible_candidate() {
    let mut f = route_facts();
    let req = json!({"sessionId":"s"});
    let before = f.clone();
    let result = evaluate_route(&req, &f);
    assert_eq!(result["decision"], "auto_safe");
    assert_eq!(result["auto_safe_isolation"], "readonly");
    assert_eq!(
        result["session_budget"],
        json!({"used":1,"limit":3,"remaining":2})
    );
    assert_eq!(
        result["fallback"],
        json!({"selected":"codex","skipped":[
        {"target":"agy","reasons":["auto_safe_requires_isolation"]}]})
    );
    assert_eq!(
        result["excluded"][1]["reasons"],
        json!(["secondary_agent_hidden", "binary_unavailable"])
    );
    assert_eq!(f, before);
    f["config"]["routing"]["mode"] = json!("off");
    let off = evaluate_route(&req, &f);
    assert_eq!(off["decision"], "keep_local");
    assert_eq!(off["recommended"], Value::Null);
    for key in ["candidates", "excluded"] {
        assert_eq!(off[key], json!([]));
    }
    for key in ["fallback", "auto_safe_isolation"] {
        assert!(off.get(key).is_none());
    }
}

#[test]
fn route_guards_distinguish_policy_from_decision() {
    let mut f = route_facts();
    f["config"]["routing"]["maxAutoDelegatesPerSession"] = json!(0);
    let r = evaluate_route(&json!({}), &f);
    assert_eq!(r["decision"], "suggest");
    assert_eq!(r["matched_rules"], json!(["session_budget_exhausted"]));
    f["env"] = json!({"BRAID_ROUTING_DEPTH":"2"});
    let r = evaluate_route(&json!({"depth":0}), &f);
    assert_eq!(r["matched_rules"], json!(["nested_depth_locked"]));
    assert_eq!(r["routing_depth"], 2);
    f["config"]["routing"] = json!({"mode":"suggest","denyPaths":["private"],
        "activeProfile":"safe","profiles":{"safe":{"denyPatterns":["Hidden"]}}});
    let r = evaluate_route(&json!({"files":["src/../PRIVATE/a"],"prompt":"hidden"}), &f);
    assert_eq!(
        r["matched_rules"],
        json!(["deny_path:private", "deny_pattern:Hidden"])
    );
    f["config"]["routing"]["scenarios"] = json!({"default":{"candidates":["missing","agy","codex"],
        "allow":["agy"],"deny":["codex"],"requireIsolation":"any"}});
    f["config"]["agents"] = json!({"agy":{"enabled":false}});
    f["routingState"]["cooldowns"] = json!({"agy::gemini-4-neon-medium":{"cooled_until":1001}});
    let r = evaluate_route(
        &json!({"requireWorktree":true,"requireReadonly":true,
        "callerHost":"antigravity","effort":"max"}),
        &f,
    );
    assert_eq!(
        r["excluded"][0]["reasons"],
        json!(["scenario_not_allowed", "unknown_target"])
    );
    assert_eq!(
        r["excluded"][1]["reasons"],
        json!([
            "unsupported_effort",
            "agent_disabled",
            "caller_host_self",
            "missing_readonly_capability",
            "worktree_requires_git_repo",
            "isolation_unavailable"
        ])
    );
    assert_eq!(
        r["excluded"][2]["reasons"],
        json!([
            "scenario_denied",
            "scenario_not_allowed",
            "unsupported_effort",
            "worktree_requires_git_repo"
        ])
    );
    let r = evaluate_route(&json!({}), &f);
    assert_eq!(r["excluded"][1]["cooled_until"], 1001);
    assert_eq!(
        r["matched_rules"],
        json!(["profile:safe", "channel_in_cooldown"])
    );
    f["config"]["defaults"] = json!({"agy":{"effort":"bad"}});
    assert_eq!(
        evaluate_route(&json!({}), &f)["excluded"][1]["reasons"][0],
        "invalid_model_config"
    );
}

const START: &str = "2026-12-30T00:00:00.000Z";
const NOW: &str = "2026-12-30T00:05:00.000Z";

fn job() -> Value {
    json!({"id":"j","target":"codex","status":"running","started_at":START,
        "pid":42,"spec_file":"j.spec","result_file":"j.out","cwd":"/ws"})
}

#[test]
fn flow_publication_waits_for_exit_and_rejects_prior_artifacts() {
    let mut job = job();
    job["target"] = json!("flow");
    job["workflow"] = json!({"execution_seq":2,"phase":"waiting_approval"});
    job["execution_started_at"] = json!(NOW);
    let mut f = json!({"worker_check":{"state":"matched"},"result_exists":true,
        "final":{"status":"done","execution_seq":2},"cancel_marker":START});
    assert_eq!(inspect_job(&job, &f)["status"], "running");
    f["worker_check"]["state"] = json!("unknown");
    assert_eq!(inspect_job(&job, &f)["status"], "running");
    f["worker_check"]["state"] = json!("exited");
    assert_eq!(inspect_job(&job, &f)["status"], "done");
    assert!(has_current_result(&job_status(&job, &f, false), &f));
    f["final"]["execution_seq"] = json!(1);
    let view = job_status(&job, &f, false);
    assert_eq!(view["status"], "attention");
    assert!(!has_current_result(&view, &f));
    f["cancel_marker"] = json!(NOW);
    assert_eq!(inspect_job(&job, &f)["status"], "canceled");
    f.as_object_mut().unwrap().remove("final");
    assert!(!has_current_result(&view, &f));
    job["status"] = json!("done");
    job["workflow"]["execution_seq"] = json!(1);
    assert!(has_current_result(&job, &f));
    f["final"] = Value::Null;
    assert!(!has_current_result(&job, &f));
}

#[test]
fn process_evidence_never_authorizes_signaling_a_reused_or_unknown_pid() {
    let mut j = job();
    j["worker_identity"] = json!({"pid":42,"linux_start":"11"});
    let mut f = json!({"worker":"alive","identity":{"pid":42,"linux_start":"12"}});
    let v = inspect_job(&j, &f);
    assert_eq!(v["worker_check"]["state"], "reused");
    assert_eq!(v["reason"], "worker_crashed");
    assert_eq!(recovery_evidence(&j, &f)["actions"]["cancel"], "pid_reused");
    f["worker"] = json!("unknown");
    assert_eq!(inspect_job(&j, &f)["status"], "running");
    assert!(job_status(&j, &f, true)["next_step"].is_string());
    assert_eq!(recovery_evidence(&j, &f)["blocked"], "worker_unverified");
    f["worker"] = json!("dead");
    assert_eq!(inspect_job(&j, &f)["status"], "crashed");
    f["final"] = json!({"status":"error","reason":"launch_error"});
    assert_eq!(inspect_job(&j, &f)["status"], "error");
    assert_eq!(diagnostic_packet(&j, &f)["failure_certainty"], "definite");
}

#[test]
fn callbacks_require_matching_execution_attempt_destination_and_definite_failure() {
    let mut j = job();
    j["status"] = json!("done");
    j["workflow"] = json!({"execution_seq":2});
    j["callback_receipts"] = json!([
        {"kind":"command","status":"failed","target_fingerprint":"a"},
        {"kind":"webhook","status":"failed","execution_seq":2,"outcome_unknown":true,
         "attempt_id":"first","target_fingerprint":"b"}]);
    let cb = json!({"fingerprints":{"command":"a","webhook":"b"}});
    assert_eq!(
        callback_retry_reason(&j, &cb, "command", None),
        Some("execution_changed")
    );
    assert_eq!(
        callback_retry_reason(&j, &cb, "webhook", None),
        Some("outcome_unknown")
    );
    let v = job_status(&j, &json!({}), true);
    assert_eq!(
        v["delivery"]["callbacks"],
        json!([
        {"kind":"webhook","status":"unknown","retryable":false}])
    );
    j["callback_receipts"][1]["outcome_unknown"] = json!(false);
    assert_eq!(
        callback_retry_reason(&j, &cb, "webhook", Some("late")),
        Some("execution_changed")
    );
    assert_eq!(
        callback_retry_reason(&j, &cb, "webhook", Some("first")),
        None
    );
    assert_eq!(
        callback_retry_reason(&j, &Value::Null, "webhook", None),
        Some("config_changed")
    );
}

fn assert_bounded(snapshot: Value) -> Value {
    let out = bound_snapshot(snapshot);
    let line = format!("{out}\n");
    assert!(line.len() <= 8192);
    assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), out);
    assert!(!line.contains('\u{fffd}'));
    out
}

#[test]
fn public_byte_budget_includes_lf_and_preserves_complete_unicode() {
    let mut raw = json!({"job_id":"j","target":"agy","status":"running","latest_text":""});
    let n = 8191 - raw.to_string().len();
    raw["latest_text"] = json!("x".repeat(n));
    assert_eq!(assert_bounded(raw.clone()), raw);
    raw["latest_text"] = json!("x".repeat(n + 1));
    let out = assert_bounded(raw);
    assert_eq!(out["truncated"], true);
    assert!(out["latest_text"].is_null());
    let raw = json!({"job_id":"j","target":"agy","status":"running","padding":"x".repeat(5900),
        "pending_decision":{"summary":"🎯".repeat(300),"options":vec!["界".repeat(160);6]}});
    let out = assert_bounded(raw);
    assert_eq!(out["pending_decision"]["summary"], "🎯".repeat(75));
    assert_eq!(out["pending_decision"]["options"][0], "界".repeat(53));
    for size in [1, 10, 100, 1_000, 20_000] {
        let raw = json!({"job_id":"j","target":"agy","status":"running",
            "recent_activities":vec!["🔎".repeat(1024);5],
            "active_tool":{"summary":"\n界".repeat(size)},
            "stall_signal":{"evidence":"\\".repeat(size)},"warnings":vec!["好".repeat(30);size]});
        let out = assert_bounded(raw);
        assert_eq!(out["truncated"], true);
        assert_eq!(out["status"], "running");
        assert_eq!(out["job_id"], "j");
    }
}

#[test]
fn health_separates_progress_heartbeat_and_long_tools() {
    let j = job();
    let mut s = json!({"live_state":"thinking","last_progress_at":START,"last_event_at":NOW});
    let mut f = json!({"observed_at":NOW,"worker_check":{"state":"matched"}});
    let h = progress_health(&j, &s, &f);
    assert_eq!(h["heartbeat_age_seconds"], 0);
    assert_eq!(h["progress_age_seconds"], 300);
    assert_eq!(h["stale_busy"], true);
    assert_eq!(classify_stall_signal(&j, &s, &f)["kind"], "slow_thinking");
    s["live_state"] = json!("tool_running");
    assert!(progress_health(&j, &s, &f).get("stale_busy").is_none());
    let signal = classify_stall_signal(&j, &s, &f);
    assert_eq!(signal["kind"], "waiting_tool");
    assert_eq!(signal["severity"], "advisory");
    f["os_probe"] = json!({"alive":false});
    assert_eq!(classify_stall_signal(&j, &s, &f)["kind"], "silent_suspect");
    s["live_state"] = json!("reconnecting");
    assert_eq!(classify_stall_signal(&j, &s, &f)["kind"], "reconnect_loop");
    s["step_intervals_ms"] = json!([10, 900000]);
    assert_eq!(stall_threshold_ms(&j, &s, &f), 1800000);
    f["env"] = json!({"BRAID_STALL_WARN_MS":"none"});
    assert_eq!(stall_threshold_ms(&j, &s, &f), 0);
}

#[test]
fn observe_initializing_decision_and_current_result_are_distinct() {
    let mut j = job();
    let mut f = json!({"worker_check":{"state":"matched"},"observed_at":NOW,
        "progress":{"execution_seq":2,"live_state":"done"}});
    let first = observe(&j, &f);
    assert_eq!(first["live_state"], "initializing");
    assert_eq!(first["recent_activities"], json!([]));
    assert_eq!(first["warnings"].as_array().unwrap().len(), 1);
    f["progress"] = json!({"live_state":"waiting_approval","latest_text":{"text":"Proceed?"}});
    let waiting = observe(&j, &f);
    assert_eq!(waiting["status"], "running");
    assert_eq!(waiting["pending_decision"]["kind"], "confirm");
    j["status"] = json!("error");
    j["target_pid"] = json!(44);
    j["reason"] = json!("hard_timeout");
    j["timeout"] = json!("80m");
    f["result_exists"] = json!(true);
    f["result_tail"] =
        json!(r#"<braid-decision>{"kind":"plan","summary":"Choose"}</braid-decision>"#);
    let done = observe(&j, &f);
    assert_eq!(done["pending_decision"]["kind"], "plan");
    assert_eq!(done["result_available"], true);
    assert_eq!(done["failure_certainty"], "unknown");
    assert_eq!(done["recovery"]["suggested_timeout"], "120m");
    j["readonly"] = json!(true);
    assert_eq!(observe(&j, &f)["failure_certainty"], "definite");
    j["workflow"] = json!({"execution_seq":2});
    assert!(observe(&j, &f).get("pending_decision").is_none());
}

#[test]
fn context_counts_provider_cache_once_and_rejects_cumulative_usage() {
    let u = json!({"input_tokens":200,"cached_tokens":120});
    assert_eq!(
        context_window("codex", "gpt-6", &u, &Value::Null)["used_tokens"],
        200
    );
    assert_eq!(
        context_window("agy", "gemini", &u, &Value::Null)["used_tokens"],
        320
    );
    assert!(
        context_window(
            "codex",
            "gpt-5",
            &json!({"input_tokens":500000}),
            &Value::Null
        )
        .is_null()
    );
    let u = json!({"context_usage":{"input_tokens":20,"cache_read_input_tokens":10,
        "cache_creation_input_tokens":50},"context_window_limit":100});
    let w = context_window("claude", "opus", &u, &Value::Null);
    assert_eq!(w["suggest_handoff"], true);
    assert_eq!(w["uncached_tokens"], 20);
    assert_eq!(w["cached_tokens"], 60);
}

#[test]
fn tool_loops_are_advisory_and_compare_full_input_and_output() {
    let mut calls = vec![];
    for key in 0..4 {
        calls.push(json!({"op":"tool","at":START,"key":key,"tool":"shell",
            "status":"running","input":"cargo test"}));
        calls.push(json!({"op":"tool","at":START,"key":key,"tool":"shell",
            "status":"done","output":"ok"}));
    }
    calls.push(json!({"op":"reconnect","attempt":3,"at":NOW}));
    let s = replay_activity(&calls);
    assert_eq!(s["stuck_notice"]["pattern"], "repeated_result");
    assert_eq!(s["phase"], "verifying");
    assert_eq!(s["live_state"], "reconnecting");
    assert_eq!(s["total_tool_calls"], 4);
    assert_eq!(s["turn_seq"], 9);
    assert_eq!(s["last_progress_at"], START);
    assert_eq!(s["last_event_at"], NOW);
    calls.push(json!({"op":"file","path":"a","at":NOW}));
    assert!(replay_activity(&calls)["stuck_notice"].is_null());
    for (status, n, pattern) in [("error", 3, "repeated_error"), ("done", 6, "ping_pong")] {
        let mut events: Vec<_> = (0..n)
            .map(|key| {
                json!({"op":"tool","tool":"read","at":START,
            "key":key,"input":if n==6 {key%2} else {0},"status":status,"output":"same"})
            })
            .collect();
        let s = replay_activity(&events);
        assert_eq!(s["stuck_notice"]["pattern"], pattern);
        assert_eq!(
            classify_stall_signal(&job(), &s, &json!({"observed_at":NOW}))["kind"],
            "looping"
        );
        for (idx, e) in events.iter_mut().enumerate() {
            e["input"] = json!(format!("{}{idx}", "x".repeat(300)));
        }
        assert!(replay_activity(&events)["stuck_notice"].is_null());
    }
}

// Called only by the offline parity runner. No product CLI, N-API or production file I/O.
#[test]
#[ignore = "fixed synthetic facts from scripts/migration/p3-02-observation-parity.mjs"]
fn parity() {
    use std::path::PathBuf;
    let root = option_env!("CARGO_TARGET_TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let name = std::env::var("P3_OBSERVATION_DIR").unwrap();
    assert!(name.starts_with("braid-p3-") && !name.contains(['/', '\\', ':']));
    let file = std::fs::File::open(root.join(name).join("cases.json")).unwrap();
    let cases: Vec<Value> = serde_json::from_reader(file).unwrap();
    for c in cases {
        let (j, f, s) = (&c["job"], &c["facts"], &c["snapshot"]);
        let out = match c["op"].as_str().unwrap() {
            "route" => evaluate_route(&c["request"], f),
            "bound" => bound_snapshot(s.clone()),
            "activity" => replay_activity(c["events"].as_array().unwrap()),
            "health" => progress_health(j, s, f),
            "threshold" => json!(stall_threshold_ms(j, s, f)),
            "signal" => classify_stall_signal(j, s, f),
            "early" => wait_early_exit(j, s, f),
            "parse" => parse_decision_block(c["text"].as_str().unwrap(), c["strict"] == true),
            "pending" => pending_decision(j, s),
            "context" => context_window(
                c["target"].as_str().unwrap(),
                c["model"].as_str().unwrap(),
                &c["usage"],
                &c["officialContext"],
            ),
            "view" => inspect_job(j, f),
            "status" => job_status(j, f, c["compact"] == true),
            "result" => json!(has_current_result(&job_status(j, f, false), f)),
            "diagnostics" => diagnostic_packet(j, f),
            "recovery" => recovery_evidence(j, f),
            "retry" => json!(callback_retry_reason(
                j,
                &f["callbacks"],
                c["kind"].as_str().unwrap(),
                c["attempt"].as_str()
            )),
            "observe" => {
                let line = observe_json(j, f);
                assert!(line.ends_with('\n') && line.len() <= 8192);
                serde_json::from_str(&line).unwrap()
            }
            _ => panic!("unexpected operation"),
        };
        if c["op"] == "bound" {
            assert!(out.to_string().len() < 8192);
        }
        println!("P3 {out}");
    }
}
