use super::*;

fn control(session: &str) -> Control {
    Control {
        host: "agy",
        action: "detail".into(),
        workspace: Default::default(),
        pinned: None,
        session: Some(session.into()),
        payload: json!({"id":"one"}),
        titles: json!({}),
        expected: None,
    }
}

#[test]
fn legacy_detail_preserves_selection_without_adopting_a_workspace() {
    let (state, order) = order::Order::parse(br#"{"jobs":[{"id":"one","target":"codex","status":"done","caller_session_id":"parent","worker_identity":{"pid":99,"born":"old"},"callback_receipts":[{"status":"failed","kind":"command"}]}]}"#).unwrap();
    let j = &state["jobs"][0];
    let fragments = wire(j, &order, 0);
    assert_eq!(fragments["worker_identity"], r#"{"pid":99,"born":"old"}"#);
    assert_eq!(
        fragments["callback_receipts"][0],
        r#"{"status":"failed","kind":"command"}"#
    );
    let mut q = json!({"workspace":"","trajectory":"legacy","session_id":"parent","now":"2026-01-01T00:00:00Z",
        "entries":[{"job":j,"wire":fragments,"trajectory":"legacy","inspection":{"status":"done"}}]});
    let mut index = BoardIndex::default();
    let card = index.query(&q).unwrap()["jobs"][0].clone();
    q["detail"] = json!({"id":"one","execution_id":card["execution_id"],"trajectory_id":"legacy"});
    evidence::populate(&control("parent"), q["entries"].as_array_mut().unwrap(), 0);
    let detail = index.query(&q).unwrap();
    assert_eq!(detail["workspace"], "");
    assert_eq!(
        detail["job"]["recovery"]["revision"],
        card["recovery"]["revision"]
    );
    assert_eq!(
        detail["recovery"]["actions"]["continue"],
        "workspace_mismatch"
    );
    assert_eq!(detail["recovery"]["retryable_channels"], json!([]));
    assert_eq!(detail["diagnostics"]["cwd"], "");
}

#[test]
fn reconcile_requires_the_root_session_and_reports_transitive_children() {
    let mut rows = vec![
        json!({"job":{"id":"one","target":"agy","status":"running","caller_session_id":"nested","root_caller":{"session_id":"parent"}},
            "inspection":{"status":"crashed","worker_check":{"state":"exited"}}}),
        json!({"job":{"id":"three","status":"done","parent_job_id":"two"}}),
        json!({"job":{"id":"two","status":"done","flow_id":"one"}}),
        json!({"job":{"id":"unrelated","status":"done"}}),
    ];
    evidence::populate(&control("nested"), &mut rows, 0);
    assert_eq!(rows[0]["recovery"]["blocked"], "forbidden");
    assert_eq!(rows[0]["recovery"]["can_reconcile"], false);
    evidence::populate(&control("parent"), &mut rows, 0);
    let recovery = &rows[0]["recovery"];
    assert_eq!(recovery["can_reconcile"], true);
    assert_eq!(recovery["actions"]["cancel"], "worker_unverified");
    assert_eq!(list(&recovery["descendants"]).len(), 2);
    assert_eq!(recovery["descendants"][0]["id"], "three");
}
