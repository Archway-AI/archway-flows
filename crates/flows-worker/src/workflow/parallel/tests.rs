use super::*;
use flows_kernel::ir::EdgeSpec;

#[test]
fn outer_fork_ignores_branch_local_merge_and_uses_first_common_merge() {
    let nodes: Vec<NodeSpec> = serde_json::from_value(json!([
        {"id":"outer", "type":"parallel"},
        {"id":"inner", "type":"parallel"},
        {"id":"left", "type":"noop"},
        {"id":"right", "type":"noop"},
        {"id":"other", "type":"noop"},
        {"id":"local", "type":"merge", "mode":"n_of", "n":1},
        {"id":"common", "type":"merge", "mode":"wait_all_reachable"},
        {"id":"later", "type":"merge", "mode":"wait_all_reachable"}
    ]))
    .unwrap();
    let edges: Vec<_> = [
        ("start", "outer"),
        ("outer", "other"),
        ("outer", "inner"),
        ("inner", "left"),
        ("inner", "right"),
        ("left", "local"),
        ("right", "local"),
        ("local", "common"),
        ("other", "common"),
        ("common", "later"),
        ("other", "later"),
    ]
    .into_iter()
    .map(|(from, to)| EdgeSpec {
        from: from.into(),
        port: "out".into(),
        to: to.into(),
    })
    .collect();
    let graph = Graph::new("start", &nodes, &edges, "profile").unwrap();
    assert_eq!(merge_for(&graph, &nodes[0]).unwrap().id, "common");
    assert_eq!(merge_for(&graph, &nodes[1]).unwrap().id, "local");
    assert_eq!(
        branches(&graph, &nodes[0]).into_keys().collect::<Vec<_>>(),
        ["inner", "other"]
    );
}

#[test]
fn joining_nested_keys_coalesces_canonical_numbers_and_orders_records() {
    let branches = BTreeMap::from([
        (
            "a".into(),
            json!([{"order":{"id":2},"x":3}, {"order":{"id":1},"x":4}]),
        ),
        ("b".into(), json!({"order":{"id":2.0},"y":5})),
    ]);
    for raw in [
        json!("order.id"),
        json!({"$expr":"loop.item.order.id"}),
        json!({"$expr":"trigger.order.id"}),
    ] {
        let key = serde_json::from_value(raw).unwrap();
        let output =
            join_by_key(&key, &branches, &json!({"trigger":{"order":{"id":100}}})).unwrap();
        assert_eq!(
            output["items"],
            json!([
                {"order":{"id":1}, "x":4},
                {"order":{"id":2.0}, "x":3, "y":5}
            ])
        );
        assert_eq!(output["byKey"]["2"], output["items"][1]);
    }
    assert_eq!(
        join_by_key(
            &ExprOrString::String("missing".into()),
            &branches,
            &json!({})
        ),
        Err("INVALID_JOIN_KEY")
    );
}

#[test]
fn a_tied_race_uses_port_order_and_drains_cancellation_failures() {
    use futures::FutureExt;
    let mut tasks = Pending::new();
    let mut tokens = BTreeMap::new();
    for name in ["z", "b"] {
        tasks.insert(
            name.to_owned(),
            Box::pin(async move { Ok((Config::new(), Some(json!(name)))) }),
        );
        tokens.insert(name, WorkflowCancellationToken::new());
    }
    let governed = WorkflowCancellationToken::new();
    tokens.insert("a", governed.clone());
    tasks.insert(
        "a".to_owned(),
        Box::pin(async move {
            governed.cancelled().await;
            Err("LEDGER_COMPLETION_UNCONFIRMED")
        }),
    );
    let mut results = BranchResults::default();
    assert_eq!(
        results
            .collect(MergeMode::FirstCompleted, None, tasks, tokens)
            .now_or_never(),
        Some(Err("LEDGER_COMPLETION_UNCONFIRMED"))
    );
    assert_eq!(results.completed, ["b"]);
}
