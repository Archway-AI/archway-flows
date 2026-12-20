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
        assert_eq!(output["byKey"]["n:2"], output["items"][1]);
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

fn collect(
    mode: MergeMode,
    n: Option<u32>,
    branches: &[(&str, StepResult<Option<Value>>)],
) -> StepResult<BranchResults> {
    use futures::FutureExt;
    let mut pending = Pending::new();
    for (name, result) in branches {
        let result = result.clone();
        pending.insert(
            name.to_string(),
            Box::pin(async move { result.map(|value| (Config::new(), value)) }),
        );
    }
    let mut results = BranchResults::default();
    results
        .collect(mode, n, pending, BTreeMap::new())
        .now_or_never()
        .unwrap()?;
    Ok(results)
}

#[test]
fn quorum_survives_a_failed_branch_when_two_can_still_reach_the_merge() {
    let results = collect(
        MergeMode::NOf,
        Some(2),
        &[
            ("a", Err("STOP_AND_ERROR")),
            ("b", Ok(Some(json!(2)))),
            ("c", Ok(Some(json!(3)))),
        ],
    )
    .unwrap();
    assert_eq!(results.completed, ["b", "c"]);
    assert_eq!(results.errors["a"], "STOP_AND_ERROR");
    assert_eq!(json!(results.reached), json!({"b":2,"c":3}));
}

#[test]
fn first_completed_ignores_an_earlier_failure() {
    let results = collect(
        MergeMode::FirstCompleted,
        None,
        &[
            ("a", Err("STOP_AND_ERROR")),
            ("b", Ok(Some(json!("winner")))),
        ],
    )
    .unwrap();
    assert_eq!(results.completed, ["b"]);
    assert_eq!(results.reached["b"], "winner");
}

#[test]
fn wait_all_reachable_accepts_all_skipped() {
    let results = collect(
        MergeMode::WaitAllReachable,
        None,
        &[("a", Ok(None)), ("b", Ok(None))],
    )
    .unwrap();
    assert_eq!(results.skipped.into_iter().collect::<Vec<_>>(), ["a", "b"]);
    assert!(results.reached.is_empty());
}

#[test]
fn impossible_quorum_and_terminal_failures_stop_the_merge() {
    let branches = [("a", Err("STOP_AND_ERROR")), ("b", Ok(Some(json!(1))))];
    assert_eq!(
        collect(MergeMode::NOf, Some(2), &branches).err(),
        Some("MERGE_QUORUM_NOT_MET")
    );
    assert_eq!(
        collect(MergeMode::WaitAllReachable, None, &branches).err(),
        Some("STOP_AND_ERROR")
    );
    for code in [
        "CANCELLED",
        "LEDGER_COMPLETION_UNCONFIRMED",
        "GOVERNED_OUTCOME_UNKNOWN",
    ] {
        for (mode, n) in [(MergeMode::FirstCompleted, None), (MergeMode::NOf, Some(1))] {
            assert_eq!(
                collect(mode, n, &[("a", Err(code)), ("b", Ok(Some(json!(1))))]).err(),
                Some(code)
            );
        }
    }
}

#[test]
fn join_keys_do_not_coerce_strings_to_other_json_types() {
    let branches = BTreeMap::from([(
        "a".into(),
        json!([
            {"id":2},{"id":"2"},{"id":true},{"id":"true"},{"id":"n:2"}
        ]),
    )]);
    let joined = join_by_key(&ExprOrString::String("id".into()), &branches, &json!({})).unwrap();
    assert_eq!(
        joined["byKey"],
        json!({
            "n:2":{"id":2},"s:2":{"id":"2"},"b:true":{"id":true},"s:true":{"id":"true"},"s:n:2":{"id":"n:2"}
        })
    );
}

#[test]
fn terminal_errors_survive_draining_a_race_after_a_winner() {
    for code in [
        "CANCELLED",
        "GOVERNED_OUTCOME_UNKNOWN",
        "LEDGER_COMPLETION_UNCONFIRMED",
    ] {
        for (mode, n) in [(MergeMode::FirstCompleted, None), (MergeMode::NOf, Some(1))] {
            let result = collect(mode, n, &[("a", Ok(Some(json!(1)))), ("b", Err(code))]);
            assert_eq!(result.err(), Some(code));
        }
    }
}

#[test]
fn draining_a_race_preserves_parent_cancellation() {
    use futures::FutureExt;
    for (mode, n) in [(MergeMode::FirstCompleted, None), (MergeMode::NOf, Some(1))] {
        let parent = WorkflowCancellationToken::new();
        let loser = parent.child_token();
        let tokens = BTreeMap::from([("a", loser.clone()), ("b", parent.child_token())]);
        let mut pending = Pending::new();
        pending.insert(
            "a".into(),
            Box::pin(async move {
                loser.cancelled().await;
                Err("CANCELLED")
            }),
        );
        pending.insert(
            "b".into(),
            Box::pin(async move {
                parent.cancel();
                Ok((Config::new(), Some(json!(1))))
            }),
        );
        let mut results = BranchResults::default();
        assert_eq!(
            results.collect(mode, n, pending, tokens).now_or_never(),
            Some(Err("CANCELLED"))
        );
        assert_eq!(results.completed, ["b"]);
    }
}

#[test]
fn cancelling_the_loser_does_not_cancel_the_winner() {
    use futures::FutureExt;
    let mut pending = Pending::new();
    let loser = WorkflowCancellationToken::new();
    let tokens = BTreeMap::from([("a", loser.clone())]);
    pending.insert(
        "a".into(),
        Box::pin(async move {
            loser.cancelled().await;
            Err("CANCELLED")
        }),
    );
    pending.insert(
        "b".into(),
        Box::pin(async { Ok((Config::new(), Some(json!(1)))) }),
    );
    let mut results = BranchResults::default();
    assert_eq!(
        results
            .collect(MergeMode::FirstCompleted, None, pending, tokens)
            .now_or_never(),
        Some(Ok(()))
    );
    assert_eq!(results.completed, ["b"]);
}
