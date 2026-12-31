use braid_core::ErrorCategory;
use braid_core::reader::policy::*;
use braid_core::reader::state::*;
use braid_core::reader::workspace::*;
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let root = option_env!("CARGO_TARGET_TMPDIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir)
            .join(format!(
                "reader-{}-{}",
                std::process::id(),
                std::thread::current().name().unwrap()
            ));
        fs::create_dir_all(root.parent().unwrap()).unwrap();
        fs::create_dir(&root).unwrap();
        Self(root)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn put(path: &Path, data: Value) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, data.to_string()).unwrap();
}

// Test-only wire for the JS oracle. Use the same isolated files, never a production entrypoint.
fn replay(input: &Value) -> braid_core::reader::ReadResult<Value> {
    let path = |key: &str| Path::new(input[key].as_str().unwrap());
    let target = input["target"].as_str().unwrap_or_default();
    let facts = &input["facts"];
    let ws = || Workspace::open(path("home"), path("root"), None);
    let op = input["op"].as_str().unwrap();
    Ok(match op {
        "registry" => json!({"data":registry(),"ids":agent_ids()}),
        "identity" => {
            let git = input
                .get("git")
                .map(|g| serde_json::from_value(g.clone()).unwrap());
            let root = repo_root(path("cwd"), git.as_ref())?;
            let dir = workspace_trajectory_dir(path("home"), &root)?;
            json!({"root":root,"trajectory":dir})
        }
        "family" => json!(ws()?.resolve_family_trajectories()?),
        "common" => json!(git_common_dir(path("root"))?),
        "state" => ws()?.load_state()?,
        "lookup" => json!(ws()?.lookup_job(input["id"].as_str())?),
        "inspect" => json!({"view":inspect_job(&input["job"],&input["check"])?,
            "available":has_current_result(&input["job"])?}),
        "models" => discover_models(
            target,
            facts,
            &input["cache"],
            input["now"].as_u64().unwrap(),
        ),
        "target" => discover_target(target, facts)?,
        "config" | "choices" => {
            let mut paths =
                ConfigPaths::new(path("user"), input["custom"].as_str().map(Path::new), None);
            paths.explicit = input["explicit"].as_str().map(PathBuf::from);
            let draft = input["draft"].as_str().map(str::as_bytes);
            let cfg = load_config_with_draft(&paths, Some(path("root")), true, draft)?;
            if op == "config" {
                json!({"view":cfg,"raw":cfg.raw_layers})
            } else {
                let request = &input["request"];
                let p = effective_permissions(
                    &cfg.config,
                    target,
                    request["restricted"] == true,
                    request["unrestricted"] == true,
                );
                let ro = effective_readonly(
                    &cfg.config,
                    request.get("prior"),
                    request["readonly"].as_bool(),
                );
                json!({"permissions":p,"readonly":ro,"enabled":is_agent_enabled(&cfg.config,target),
                    "model":resolve_model(&cfg,target,request)?})
            }
        }
        "isolation" => json!(resolve_dsh_session_isolation(
            &registry()["builtin"],
            input["pin"].as_bool(),
            input["isolated"] == true,
            input["legacy"] == true,
            false
        )?),
        _ => panic!("unknown fixture"),
    })
}

#[test]
#[ignore = "invoked by scripts/migration/p3-01-reader-parity.mjs"]
fn parity() {
    let name = std::env::var("P3_READER_FIXTURE").unwrap();
    assert!(name.starts_with("p3-01-") && Path::new(&name).components().count() == 1);
    let dir = option_env!("CARGO_TARGET_TMPDIR")
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir)
        .join(name);
    let cases: Vec<Value> =
        serde_json::from_slice(&fs::read(dir.join("cases.json")).unwrap()).unwrap();
    for case in cases {
        let response = replay(&case).unwrap_or_else(|e| json!({"category":e.category}));
        println!("P3 {response}");
    }
}

#[test]
fn stale_worker_evidence_and_bad_pins_do_not_leak_across_executions() {
    let job = json!({"id":"a","target":"flow","status":"running","pid":99,
        "workflow":{"phase":"running","execution_seq":2}});
    let mut previous = job.clone();
    previous["workflow"]["execution_seq"] = json!(1);
    let check = json!({"state":"exited"});
    assert_eq!(
        inspect_snapshot(&job, &previous, &check)
            .unwrap_err()
            .category,
        ErrorCategory::StaleEvidence
    );
    assert_eq!(
        inspect_snapshot(&job, &job, &check).unwrap()["status"],
        "crashed"
    );
    let dir = Fixture::new();
    let root = dir.0.join("repo");
    let home = dir.0.join("home");
    fs::create_dir(&root).unwrap();
    let ws = Workspace::open(&home, &root, None).unwrap();
    let state = workspace_state_dir(&home, &root)
        .unwrap()
        .join("state.json");
    put(&state, json!({"workspace_root":home,"jobs":[job]}));
    assert_eq!(
        ws.load_state().unwrap_err().category,
        ErrorCategory::Unauthorized
    );
    fs::remove_dir(&root).unwrap();
    assert_eq!(
        ws.load_state().unwrap_err().category,
        ErrorCategory::NotFound
    );
}

#[test]
fn catalog_keeps_request_order_and_isolates_failures() {
    let rows = discover_all_models(
        &["dsh".into(), "agy".into(), "codex".into()],
        &json!({"agy":{"probeError":true}}),
        &Value::Null,
        100,
    );
    assert_eq!(rows[0]["target"], "dsh");
    assert_eq!(rows[1]["source"], "error");
    assert_eq!(rows[1]["retryable"], true);
    assert_eq!(rows[2]["source"], "codex aliases");
    let facts = json!({"files":[{"models":[{"id":"hidden","visibility":"hide"},"visible"]}],
        "replaceBuiltInOptions":true,"capabilities":{"visible":["low"]}});
    assert_eq!(
        discover_models("claude", &facts, &Value::Null, 100)["models"],
        json!([{"id":"visible","label":"visible","efforts":["low"]}])
    );
}

#[test]
fn models_respect_windows_order_and_source_authority() {
    let live = json!({"binary":true,"models":[{"id":"fresh","label":"Fresh","efforts":[]}]});
    let mut cache = json!({"version":3,"targets":{"agy":{"source":"agy models","fetched_at":100,
        "models":[{"id":"stale","label":"Stale","efforts":[]}]}}});
    for ttl in [21600000u64, 60000] {
        if ttl == 60000 {
            cache["targets"]["agy"]["warning"] = json!("degraded");
        }
        assert_eq!(
            discover_models("agy", &live, &cache, 99 + ttl)["cached"],
            true
        );
        let fresh = discover_models("agy", &live, &cache, 100 + ttl);
        assert_eq!(fresh["cached"], false);
        assert_eq!(fresh["models"], live["models"]);
    }
    assert_eq!(
        discover_models("agy", &json!({"refresh":true}), &cache, 101)["cached"],
        false
    );
    assert_eq!(
        discover_models("agy", &json!({"deferProbe":true}), &cache, 90000)["deferred"],
        true
    );
    let dsh = json!({"files":[{"source":"profile","models":[
        {"id":"custom","label":"first","efforts":["high"]},
        {"id":"custom","label":"second","efforts":["low","high"]}]}]});
    let models = discover_models("dsh", &dsh, &cache, 100);
    assert_eq!(
        models["models"][0],
        json!({"id":"custom","label":"first","efforts":["low","high"]})
    );
    assert_eq!(
        models["models"][1]["id"],
        "deepseek-official/deepseek-flash"
    );
    let grok = json!({"version":3,"targets":{"grok":{"source":"grok models","fetched_at":20,
        "config_model_ids":["removed"],"models":[]}}});
    assert_eq!(
        discover_models("grok", &json!({}), &grok, 21)["cached"],
        false
    );
    assert_eq!(
        discover_models("codex", &json!({}), &cache, 101)["models"][0]["id"],
        "gpt-6.2-sol"
    );
}

#[test]
fn driver_choices_keep_prior_model_and_explicit_isolation() {
    let dir = Fixture::new();
    let paths = ConfigPaths::new(&dir.0, None, None);
    let cfg = load_effective_config(&paths, None, false).unwrap();
    let pick = |target, request: Value| resolve_model(&cfg, target, &request).unwrap();
    assert_eq!(
        pick("agy", json!({"prior":{"model":null},"effort":"xhigh"})),
        json!({"model":"gemini-4-hydrogen-xhigh","effort":"xhigh"})
    );
    assert_eq!(
        pick("codex", json!({"prior":{"model":"sol"},"effort":"low"})),
        json!({"model":"sol","effort":"low"})
    );
    assert_eq!(
        pick("dsh", json!({"model":"inherit"})),
        json!({"model":null,"effort":null})
    );
    assert_eq!(
        pick("claude", json!({"model":"opus5.5[1m]","kind":"ask"})),
        json!({"model":"opus[1m]","effort":"low"})
    );
    assert!(resolve_model(&cfg, "claude", &json!({"effort":"minimal"})).is_err());
    assert_eq!(normalize_host_id(" Codex-CLI ").as_deref(), Some("codex"));
    assert!(resolve_dsh_session_isolation(&cfg.config, None, true, true, false).is_err());
    assert!(resolve_dsh_session_isolation(&cfg.config, Some(true), true, true, true).unwrap());
    assert!(!resolve_dsh_session_isolation(&cfg.config, None, false, true, false).unwrap());
    let facts = json!({"path":["a","b"],"pinned":"c","fallback":["d"],"executable":["b","c","d"]});
    assert_eq!(resolve_target_binary("dsh", &facts), Some("b"));
}

#[test]
fn layer_precedence_and_provenance_are_read_only() {
    let dir = Fixture::new();
    let repo = dir.0.join("workspace");
    let home = dir.0.join(".braid");
    let global = home.join("config.json");
    let explicit = dir.0.join("explicit.json");
    let mut opts = ConfigPaths::new(&dir.0, None, None);
    opts.explicit = Some(explicit.clone());
    put(
        &dir.0.join(".config/braid/config.json"),
        json!({"defaultReadonly":true}),
    );
    put(
        &global,
        json!({"permissions":"restricted","defaults":{"codex":{"sendModel":"sol"}},
        "routing":{"denyPaths":["global"]},"agents":{"flow":{"enabled":false}},
        "callbacks":{"webhookUrl":"https://example.invalid","webhookIdempotent":true}}),
    );
    put(
        &repo.join(".braid/config.json"),
        json!({"defaults":{"codex":{"effort":"medium"}},
        "callbacks":{"webhookUrl":null},"routing":{"denyPaths":["child"]}}),
    );
    put(
        &repo.join("braid.config.json"),
        json!({"defaultReadonly":false}),
    );
    let trajectory = workspace_state_dir(&home, &repo).unwrap();
    put(
        &trajectory.join("config.json"),
        json!({"agents":{"dsh":{"enabled":false}}}),
    );
    put(&explicit, json!({"defaults":{"codex":{"effort":"low"}}}));
    let cfg = load_effective_config(&opts, Some(&repo), true).unwrap();
    assert_eq!(cfg.raw_layers.len(), 5);
    assert_eq!(cfg.sources[1]["keys"][1], "defaults.codex.sendModel");
    assert_eq!(cfg.provenance[1]["provenance"], "global");
    assert_eq!(cfg.config["defaultReadonly"], true);
    assert_eq!(
        cfg.config["routing"]["denyPaths"],
        json!(["global", "child"])
    );
    assert!(cfg.config["callbacks"].get("webhookIdempotent").is_none());
    assert_eq!(cfg.overrides["defaults.codex.effort"]["scope"], "explicit");
    assert_eq!(
        cfg.overrides["defaults.codex.model"]["source"],
        json!(global)
    );
    assert_eq!(cfg.config["defaults"]["codex"]["effort"], "low");
    assert!(!is_agent_enabled(&cfg.config, " DSH "));
    let custom = ConfigPaths::new(&dir.0, Some(&home), None);
    assert_eq!(
        load_effective_config(&custom, None, false)
            .unwrap()
            .loaded_files
            .len(),
        1
    );
    assert!(!trajectory.join("jobs").exists());
}

#[test]
fn reruns_require_current_evidence_and_worker_exit() {
    let dir = Fixture::new();
    let result = dir.0.join("result");
    let meta = dir.0.join("result.status.json");
    let spec = dir.0.join("spec");
    let cancel = dir.0.join("spec.cancel");
    let mut job = json!({"id":"j","target":"flow","status":"done","result_file":result,
        "started_at":"2026-02-01T00:00:00Z","execution_started_at":"2026-02-02T00:00:00Z"});
    assert!(!has_current_result(&job).unwrap());
    put(&result, json!("first"));
    assert!(has_current_result(&job).unwrap());
    job["workflow"] = json!({"phase":"done"});
    assert!(has_current_result(&job).unwrap());
    job["workflow"]["execution_seq"] = json!(2);
    assert!(!has_current_result(&job).unwrap());
    let gone = json!({"state":"reused"});
    job["status"] = json!("running");
    assert_eq!(inspect_job(&job, &gone).unwrap()["status"], "crashed");
    job["pid"] = json!(45);
    job["spec_file"] = json!(spec);
    job["worker_identity"] = json!({"pid":45,"linux_start":"8"});
    let mut prior = job.clone();
    prior["worker_identity"]["linux_start"] = json!("7");
    assert!(!same_worker(&job, &prior));
    put(&meta, json!({"status":"done"}));
    fs::write(&cancel, "2026-02-01T01:01:00Z").unwrap();
    assert_eq!(inspect_job(&job, &gone).unwrap()["status"], "crashed");
    fs::write(&cancel, "2026-02-02T00:00:00.001Z").unwrap();
    assert_eq!(inspect_job(&job, &gone).unwrap()["status"], "canceled");
    put(&meta, json!({"status":"done","execution_seq":2}));
    assert_eq!(inspect_job(&job, &gone).unwrap()["status"], "done");
    assert_eq!(
        inspect_job(&job, &json!({"state":"matched"})).unwrap()["status"],
        "running"
    );
    assert!(!has_current_result(&job).unwrap());
    job["status"] = json!("done");
    assert!(has_current_result(&job).unwrap());
    job["status"] = json!("canceled");
    assert!(!has_current_result(&job).unwrap());
    fs::write(&meta, "{").unwrap();
    job["workflow"]["execution_seq"] = json!(1);
    assert!(!has_current_result(&job).unwrap());
}

#[test]
fn only_explicit_ids_cross_verified_family_boundaries() {
    let dir = Fixture::new();
    let home = dir.0.join("home");
    let repo = dir.0.join("repo");
    let common = repo.join(".git");
    let linked = dir.0.join("linked");
    let nested = repo.join("modules/sub");
    let foreign = dir.0.join("other");
    for root in [&repo, &foreign, &nested] {
        put(&root.join(".git/HEAD"), json!("main"));
    }
    fs::create_dir(&linked).unwrap();
    let link = common.join("worktrees/linked");
    fs::create_dir_all(&link).unwrap();
    fs::write(link.join("commondir"), "../..\n").unwrap();
    fs::write(link.join("gitdir"), linked.join(".git").to_str().unwrap()).unwrap();
    fs::write(
        linked.join(".git"),
        "gitdir: ../repo/.git/worktrees/linked\n",
    )
    .unwrap();
    let trajectory = |root: &Path| workspace_state_dir(&home, root).unwrap();
    let state = |root: &Path| trajectory(root).join("state.json");
    for (root, id) in [(&linked, "side"), (&nested, "child"), (&foreign, "other")] {
        put(
            &state(root),
            json!({"workspace_root":root,"jobs":[
            {"id":id,"target":"dsh","status":"done"}]}),
        );
    }
    let index = repo_index_file_path(&home, &common).unwrap();
    put(
        &index,
        json!({"common_git_dir":common,"trajectories":[
        {"workspace_root":foreign,"trajectory_dir":trajectory(&foreign)},
        {"workspace_root":linked,"trajectory_dir":trajectory(&foreign)}]}),
    );
    let ws = Workspace::open(&home, &repo, None).unwrap();
    assert_eq!(
        ws.lookup_job(None).unwrap_err().category,
        ErrorCategory::NotFound
    );
    assert_eq!(ws.lookup_job(Some("side")).unwrap().root, linked);
    assert_eq!(ws.lookup_job(Some("child")).unwrap().root, nested);
    assert_eq!(
        ws.lookup_job(Some("other")).unwrap_err().category,
        ErrorCategory::NotFound
    );
    assert_eq!(
        ws.lookup_pinned(&trajectory(&linked), "child")
            .unwrap_err()
            .category,
        ErrorCategory::NotFound
    );
    put(
        &state(&repo),
        json!({"jobs":[{"id":"first","target":"dsh","status":"queued"},
        {"id":"last","target":"dsh","status":"done"}]}),
    );
    fs::write(state(&linked), "{").unwrap();
    assert_eq!(ws.lookup_job(None).unwrap().job["id"], "last");
    assert_eq!(
        ws.lookup_job(Some("side")).unwrap_err().category,
        ErrorCategory::CorruptState
    );
}

#[test]
fn projection_preserves_extensions_and_rejects_corruption() {
    let dir = Fixture::new();
    let file = dir.0.join("state.json");
    let original = json!({"extra":7, "jobs":[
        {"id":"a","target":"codex","status":"done","x":false},
        {"id":"b","target":"flow","status":"running","workflow":{
            "phase":"running","w":1,"waiting_stage":"stale",
            "stages":[{"key":"gate","phase":"waiting_approval","s":2}],
            "tasks":{"task":{"phase":"ready","t":3}}},
            "callback_receipts":[{"kind":"command","status":"unknown","r":4}]}
    ]});
    put(&file, original.clone());
    let view = load_state(&dir.0).unwrap();
    let mut expected = original.clone();
    expected["sessions"] = json!({});
    let jobs = &mut expected["jobs"];
    jobs[0]["execution_seq"] = json!(1);
    jobs[0]["callback_receipts"] = json!([]);
    jobs[1]["workflow"]["execution_seq"] = json!(1);
    jobs[1]["workflow"]["waiting_stages"] = json!(["gate"]);
    jobs[1]["workflow"]["waiting_stage"] = json!("gate");
    jobs[1]["execution_seq"] = json!(1);
    jobs[1]["callback_receipts"][0]["execution_seq"] = json!(1);
    assert_eq!(view, expected);
    assert_eq!(fs::read_to_string(&file).unwrap(), original.to_string());
    for bad in [
        "{",
        "[]",
        "null",
        r#"{"jobs":{}}"#,
        r#"{"jobs":[{}]}"#,
        r#"{"sessions":[]}"#,
    ] {
        fs::write(&file, bad).unwrap();
        assert_eq!(
            load_state(&dir.0).unwrap_err().category,
            ErrorCategory::CorruptState
        );
    }
    {
        let mut legacy = original.clone();
        legacy["jobs"][0]["pid"] = json!(0);
        put(&file, legacy);
        assert!(load_state(&dir.0).unwrap()["jobs"][0]["pid"].is_null());

        let mut bad_running = original.clone();
        bad_running["jobs"][1]["pid"] = json!(0);
        put(&file, bad_running);
        assert_eq!(
            load_state(&dir.0).unwrap_err().category,
            ErrorCategory::CorruptState
        );
    }
    for (field, value) in [
        ("status", json!("invalid")),
        ("worker_identity", json!({"pid":9007199254740992u64})),
        ("started_at", json!("2025-02-29T00:00:00Z")),
        ("workflow", json!({"phase":"running","execution_seq":0})),
        (
            "callback_receipts",
            json!([{"kind":"command","status":"ok"}]),
        ),
    ] {
        let mut bad = original.clone();
        bad["jobs"][0][field] = value;
        put(&file, bad);
        assert_eq!(
            load_state(&dir.0).unwrap_err().category,
            ErrorCategory::CorruptState
        );
    }
}

#[test]
fn empty_repository_never_creates_a_trajectory() {
    let dir = Fixture::new();
    let home = dir.0.join("home");
    let repo = dir.0.join("--A 仓库.1--");
    put(&repo.join(".git/HEAD"), json!("main"));
    fs::create_dir(repo.join("src")).unwrap();
    let root = repo_root(&repo.join("src"), None).unwrap();
    assert_eq!(root, repo);
    let path = workspace_trajectory_dir(&home, &root).unwrap();
    assert!(
        path.file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("A-.1-")
    );
    assert_eq!(
        workspace_state_dir(&home, &repo.join("src/..")).unwrap(),
        path
    );
    let ws = Workspace::open(&home, &repo, None).unwrap();
    assert_eq!(ws.load_state().unwrap(), json!({"jobs":[],"sessions":{}}));
    for id in [None, Some("missing")] {
        assert_eq!(
            ws.lookup_job(id).unwrap_err().category,
            ErrorCategory::NotFound
        );
    }
    assert!(!home.exists());
    let (absent, hash) = if cfg!(windows) {
        (r"C:\BraidMissing P3 例子", "1772959542a3a8ac")
    } else {
        ("/BraidMissing P3 例子", "1385ca3dfef05754")
    };
    assert_eq!(
        workspace_trajectory_dir(&home, Path::new(absent)).unwrap(),
        home.join(format!("trajectories/BraidMissing-P3-{hash}"))
    );
    assert_eq!(
        Workspace::open(&home, Path::new(absent), None)
            .unwrap_err()
            .category,
        ErrorCategory::NotFound
    );
    assert_eq!(
        repo_root(Path::new(""), None).unwrap_err().category,
        ErrorCategory::InvalidInput
    );
}
