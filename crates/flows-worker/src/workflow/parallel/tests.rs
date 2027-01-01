use super::super::actions::action_ids;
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
            .collect(MergeMode::FirstCompleted, None, tasks, tokens, || true)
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
        .collect(mode, n, pending, BTreeMap::new(), || true)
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
        "GOVERNED_MUTATION_PARTIAL_FAILURE",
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
        "GOVERNED_MUTATION_PARTIAL_FAILURE",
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
            results
                .collect(mode, n, pending, tokens, || true)
                .now_or_never(),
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
            .collect(MergeMode::FirstCompleted, None, pending, tokens, || true)
            .now_or_never(),
        Some(Ok(()))
    );
    assert_eq!(results.completed, ["b"]);
}

fn collect_with(
    governed_terminal: bool,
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
        .collect(mode, n, pending, BTreeMap::new(), || governed_terminal)
        .now_or_never()
        .unwrap()?;
    Ok(results)
}

#[test]
fn a_quorum_never_discards_a_branch_that_failed_after_a_mutation() {
    for patched in [true, false] {
        for (mode, n) in [
            (MergeMode::FirstCompleted, None),
            (MergeMode::NOf, Some(1)),
            (MergeMode::NOf, Some(2)),
        ] {
            for branches in [
                [
                    ("a", Err(PARTIAL_FAILURE)),
                    ("b", Ok(Some(json!(1)))),
                    ("c", Ok(Some(json!(2)))),
                ],
                [
                    ("a", Ok(Some(json!(1)))),
                    ("b", Ok(Some(json!(2)))),
                    ("c", Err(PARTIAL_FAILURE)),
                ],
            ] {
                assert_eq!(
                    collect_with(patched, mode, n, &branches).err(),
                    Some("GOVERNED_MUTATION_PARTIAL_FAILURE"),
                    "{mode:?} {n:?}"
                );
            }
        }
    }
    let unknown_wins = [
        ("a", Ok(Some(json!(1)))),
        ("b", Err(PARTIAL_FAILURE)),
        ("c", Err("GOVERNED_OUTCOME_UNKNOWN")),
    ];
    assert_eq!(
        collect_with(true, MergeMode::FirstCompleted, None, &unknown_wins).err(),
        Some("GOVERNED_OUTCOME_UNKNOWN")
    );
}

#[test]
fn a_quorum_never_discards_a_terminal_governed_branch_failure() {
    for code in super::super::step::GOVERNED_TERMINAL {
        for (mode, n) in [(MergeMode::FirstCompleted, None), (MergeMode::NOf, Some(1))] {
            let failed_first = [("a", Err(code)), ("b", Ok(Some(json!(1))))];
            let failed_last = [("a", Ok(Some(json!(1)))), ("b", Err(code))];
            for branches in [failed_first, failed_last] {
                assert_eq!(
                    collect_with(true, mode, n, &branches).err(),
                    Some(code),
                    "{mode:?}"
                );
                let replayed = collect_with(false, mode, n, &branches).unwrap();
                assert_eq!(
                    replayed.completed,
                    [branches
                        .iter()
                        .find(|(_, result)| result.is_ok())
                        .unwrap()
                        .0]
                );
            }
        }
    }
}

#[test]
fn a_losing_branch_that_mutated_as_the_winner_cancelled_it_fails_the_quorum_with_its_completed_actions()
 {
    use super::super::{
        FlowRunInput, Output, Step,
        agent_loop::attribute_success,
        graph::{Interruption, failure_code},
    };
    use crate::activities::{AgentLoopFailureEvidence, Warrant};
    use futures::FutureExt;
    use std::cell::RefCell;

    let run: FlowRunInput = serde_json::from_value(json!({
        "org_id":"org", "flow_slug":"test", "flow_version_id":"v1",
        "run_record_id":"run", "definition":{}, "trigger_event":{}
    }))
    .unwrap();
    let ledger_warrants = ["act_1", "act_2", "act_3"]
        .map(|action| Warrant {
            token: "war_v1.legacy".into(),
            org_id: "org".into(),
            action_id: action.into(),
            warrant_id: format!("war_{action}"),
            payload_sha256: format!("sha256:{}", "c".repeat(64)),
            claims: None,
        })
        .to_vec();
    let executed = |completed: &[&str]| AgentLoopFailureEvidence {
        uncertain_action_ids: Vec::new(),
        completed_action_ids: completed.iter().map(|id| (*id).to_owned()).collect(),
    };

    for (mode, n) in [(MergeMode::FirstCompleted, None), (MergeMode::NOf, Some(1))] {
        for (completed, surfaced) in [
            (
                vec!["act_2", "act_1"],
                Some(Err("GOVERNED_MUTATION_PARTIAL_FAILURE")),
            ),
            (Vec::new(), Some(Ok(()))),
        ] {
            let loser = WorkflowCancellationToken::new();
            let tokens = BTreeMap::from([("a", loser.clone())]);
            let recorded = RefCell::new(None);
            let reported = executed(&completed);
            let mut pending = Pending::new();
            pending.insert(
                "a".into(),
                Box::pin(async {
                    loser.cancelled().await;
                    let mut step = Step::new(&run, "refund", loser.clone());
                    attribute_success(&mut step, Some(&reported), &ledger_warrants);
                    let succeeded = Ok(Output::out(json!({"status":"completed"})));
                    let interruption = Interruption {
                        branch_cancelled: loser.is_cancelled(),
                        ..Interruption::default()
                    };
                    let outcome = failure_code(&mut step, &succeeded, interruption);
                    *recorded.borrow_mut() =
                        Some((step.action_id.clone(), step.recorded_output(&Value::Null)));
                    match outcome {
                        Some(code) => Err(code),
                        None => Ok((Config::new(), Some(json!("late")))),
                    }
                }),
            );
            pending.insert(
                "b".into(),
                Box::pin(async { Ok((Config::new(), Some(json!("winner")))) }),
            );
            let mut results = BranchResults::default();
            assert_eq!(
                results
                    .collect(mode, n, pending, tokens, || true)
                    .now_or_never(),
                surfaced,
                "{mode:?} {completed:?}"
            );
            assert_eq!(results.completed, ["b"]);
            let (action_id, output) = recorded.take().unwrap();
            if completed.is_empty() {
                assert_eq!((action_id, output), (None, None));
            } else {
                assert_eq!(action_id.as_deref(), Some("act_2"));
                assert_eq!(
                    output,
                    Some(json!({
                        "output":null, "compensations":[],
                        "completedActionIds":["act_2","act_1"], "cause":"CANCELLED"
                    }))
                );
            }
        }
    }
}

#[test]
fn only_a_branch_cancellation_after_a_completed_mutation_becomes_a_partial_failure() {
    use super::super::{
        FlowRunInput, Output, Step,
        graph::{Interruption, failure_code},
    };
    let run: FlowRunInput = serde_json::from_value(json!({
        "org_id":"org", "flow_slug":"test", "flow_version_id":"v1",
        "run_record_id":"run", "definition":{}, "trigger_event":{}
    }))
    .unwrap();
    let decide = |completed: &[&str], interruption: Interruption| {
        let mut step = Step::new(&run, "refund", WorkflowCancellationToken::new());
        step.completed_action_ids = completed.iter().map(|id| (*id).to_owned()).collect();
        let succeeded = Ok(Output::out(json!({"status":"completed"})));
        (
            failure_code(&mut step, &succeeded, interruption),
            step.failure_cause,
        )
    };
    let branch = Interruption {
        branch_cancelled: true,
        ..Interruption::default()
    };
    let workflow = Interruption {
        branch_cancelled: true,
        workflow_cancelled: true,
        ..Interruption::default()
    };
    let withdrawn = Interruption {
        consent_withdrawn: true,
        ..branch
    };
    assert_eq!(decide(&["act_1"], Interruption::default()), (None, None));
    assert_eq!(decide(&[], branch), (Some("CANCELLED"), None));
    assert_eq!(
        decide(&["act_1"], branch),
        (
            Some("GOVERNED_MUTATION_PARTIAL_FAILURE"),
            Some("CANCELLED".to_owned())
        )
    );
    assert_eq!(decide(&["act_1"], workflow), (Some("CANCELLED"), None));
    assert_eq!(
        decide(&["act_1"], withdrawn),
        (Some("CONSENT_WITHDRAWN"), None)
    );
}

#[test]
fn a_quorum_never_discards_an_agent_loop_integrity_failure() {
    for code in [
        "AGENT_TRANSCRIPT_MISMATCH",
        "AGENT_LOOP_RECEIPT_INVALID",
        "AGENT_TRANSCRIPT_DIGEST_MISMATCH",
        "AGENT_ACTION_MISMATCH",
        "AGENT_WARRANT_MISMATCH",
        "AGENT_WARRANT_REQUIRED",
        "AGENT_MUTATION_FORBIDDEN",
        "AGENT_SECRET_LEAK_BLOCKED",
    ] {
        assert!(is_terminal_error_code(code), "{code}");
        for (mode, n) in [
            (MergeMode::FirstCompleted, None),
            (MergeMode::NOf, Some(1)),
            (MergeMode::NOf, Some(2)),
        ] {
            let failed_first = [
                ("a", Err(code)),
                ("b", Ok(Some(json!(1)))),
                ("c", Ok(Some(json!(2)))),
            ];
            let failed_last = [
                ("a", Ok(Some(json!(1)))),
                ("b", Ok(Some(json!(2)))),
                ("c", Err(code)),
            ];
            for branches in [failed_first, failed_last] {
                assert_eq!(
                    collect_with(true, mode, n, &branches).err(),
                    Some(code),
                    "{mode:?} {n:?}"
                );
                assert!(collect_with(false, mode, n, &branches).is_ok(), "{code}");
            }
        }
    }
    let drained_after_an_ordinary_failure = [
        ("a", Err("STOP_AND_ERROR")),
        ("b", Err("AGENT_LOOP_RECEIPT_INVALID")),
    ];
    assert_eq!(
        collect_with(
            true,
            MergeMode::WaitAllReachable,
            None,
            &drained_after_an_ordinary_failure
        )
        .err(),
        Some("AGENT_LOOP_RECEIPT_INVALID")
    );
    let ordinary = [("a", Err("AGENT_TOOL_ERROR")), ("b", Ok(Some(json!(1))))];
    assert!(collect_with(true, MergeMode::FirstCompleted, None, &ordinary).is_ok());
}

#[test]
fn a_cancelled_losing_branch_whose_child_failed_governed_fails_the_quorum() {
    use super::super::{
        FlowRunInput, Output, Step, StepResult,
        children::ChildFailure,
        graph::{Interruption, failure_code},
        step::FailureEvidence,
    };
    use futures::FutureExt;

    let run: FlowRunInput = serde_json::from_value(json!({
        "org_id":"org", "flow_slug":"test", "flow_version_id":"v1",
        "run_record_id":"run", "definition":{}, "trigger_event":{}
    }))
    .unwrap();
    for workflow_cancelled in [false, true] {
        for code in [
            PARTIAL_FAILURE,
            "GOVERNED_OUTCOME_UNKNOWN",
            "WARRANT_EXPIRED",
        ] {
            for (mode, n) in [(MergeMode::FirstCompleted, None), (MergeMode::NOf, Some(1))] {
                let loser = WorkflowCancellationToken::new();
                let tokens = BTreeMap::from([("a", loser.clone())]);
                let mut pending = Pending::new();
                pending.insert(
                    "a".into(),
                    Box::pin(async {
                        loser.cancelled().await;
                        let mut step = Step::new(&run, "each", loser.clone());
                        let surfaced = step.fail_from_child(ChildFailure::evidenced(
                            code,
                            Some(FailureEvidence {
                                completed_action_ids: action_ids(["act_1"]),
                                compensations: Default::default(),
                                cause: Some("HTTP_ERROR".into()),
                            }),
                        ));
                        let failed: StepResult<Output> = Err(surfaced);
                        let interruption = Interruption {
                            branch_cancelled: loser.is_cancelled(),
                            workflow_cancelled,
                            governed_terminal: true,
                            ..Interruption::default()
                        };
                        assert_eq!(step.completed_action_ids, ["act_1"]);
                        Err(failure_code(&mut step, &failed, interruption).unwrap())
                    }),
                );
                pending.insert(
                    "b".into(),
                    Box::pin(async { Ok((Config::new(), Some(json!("winner")))) }),
                );
                let mut results = BranchResults::default();
                assert_eq!(
                    results
                        .collect(mode, n, pending, tokens, || true)
                        .now_or_never(),
                    Some(Err(code)),
                    "{mode:?} {code} {workflow_cancelled}"
                );
                assert_eq!(results.completed, ["b"]);
            }
        }
    }
}

#[test]
fn a_cancelled_loser_that_mutated_on_an_earlier_step_fails_the_quorum_with_its_completed_actions() {
    use super::super::{
        FlowRunInput, Step, agent_loop::attribute_success, graph::step_recovery_port,
    };
    use crate::activities::{AgentLoopFailureEvidence, Warrant};
    use futures::FutureExt;

    let run: FlowRunInput = serde_json::from_value(json!({
        "org_id":"org", "flow_slug":"test", "flow_version_id":"v1",
        "run_record_id":"run", "definition":{}, "trigger_event":{}
    }))
    .unwrap();
    let ledger_warrants = vec![Warrant {
        token: "war_v1.legacy".into(),
        org_id: "org".into(),
        action_id: "act_b".into(),
        warrant_id: "war_act_b".into(),
        payload_sha256: format!("sha256:{}", "c".repeat(64)),
        claims: None,
    }];
    let executed = AgentLoopFailureEvidence {
        uncertain_action_ids: Vec::new(),
        completed_action_ids: vec!["act_b".into()],
    };
    let merge: NodeSpec = serde_json::from_value(json!({
        "id":"join", "type":"merge", "mode":"first_completed",
        "onError":{"strategy":"continue"}
    }))
    .unwrap();

    for (mode, n) in [(MergeMode::FirstCompleted, None), (MergeMode::NOf, Some(1))] {
        for patched in [true, false] {
            let loser = WorkflowCancellationToken::new();
            let tokens = BTreeMap::from([("b", loser.clone())]);
            let tracker = CompletedActions::default();
            let mut results = BranchResults::default();
            results.trackers.insert("b".into(), tracker.clone());
            results
                .trackers
                .insert("a".into(), CompletedActions::default());
            let mut pending = Pending::new();
            pending.insert(
                "a".into(),
                Box::pin(async { Ok((Config::new(), Some(json!("winner")))) }),
            );
            pending.insert(
                "b".into(),
                Box::pin(async {
                    let mut refund = Step::new(&run, "refund", loser.clone());
                    attribute_success(&mut refund, Some(&executed), &ledger_warrants);
                    tracker.extend(&refund.completed_action_ids);
                    loser.cancelled().await;
                    Err("CANCELLED")
                }),
            );
            let outcome = results
                .collect(mode, n, pending, tokens, || patched)
                .now_or_never()
                .unwrap();
            assert!(loser.is_cancelled());
            assert_eq!(results.completed, ["a"]);
            assert_eq!(results.completed_action_ids, ["act_b"]);
            if !patched {
                assert_eq!(outcome, Ok(()), "{mode:?}");
                assert_eq!(results.evidence, None);
                continue;
            }
            assert_eq!(outcome, Err(PARTIAL_FAILURE), "{mode:?}");
            let evidence = results.evidence.take().unwrap();
            assert_eq!(evidence.completed_action_ids, ["act_b"]);
            assert_eq!(evidence.cause.as_deref(), Some("CANCELLED"));

            let mut step = Step::new(&run, "join", WorkflowCancellationToken::new());
            step.completed_action_ids = results.completed_action_ids.clone();
            let code = fail_merge(&mut step, PARTIAL_FAILURE, Some(evidence), || true);
            assert_eq!(code, PARTIAL_FAILURE);
            assert_eq!(step_recovery_port(&merge, &step, code, || true), None);
            assert_eq!(
                step.recorded_output(&Value::Null),
                Some(json!({
                    "output":null, "compensations":[],
                    "completedActionIds":["act_b"], "cause":"CANCELLED"
                }))
            );
        }
    }
}

#[test]
fn a_branch_that_fails_after_an_earlier_step_mutated_is_never_recorded_as_a_tolerated_error() {
    use futures::FutureExt;
    for (code, surfaced) in [
        ("HTTP_ERROR", PARTIAL_FAILURE),
        ("WARRANT_INVALID", "WARRANT_INVALID"),
        ("GOVERNED_OUTCOME_UNKNOWN", "GOVERNED_OUTCOME_UNKNOWN"),
    ] {
        let tracker = CompletedActions::default();
        tracker.extend(&action_ids(["act_1", "act_1"]));
        let mut results = BranchResults::default();
        results.trackers.insert("a".into(), tracker);
        let mut pending = Pending::new();
        pending.insert("a".into(), Box::pin(async move { Err(code) }));
        pending.insert(
            "b".into(),
            Box::pin(async { Ok((Config::new(), Some(json!(1)))) }),
        );
        pending.insert(
            "c".into(),
            Box::pin(async { Ok((Config::new(), Some(json!(2)))) }),
        );
        assert_eq!(
            results
                .collect(MergeMode::NOf, Some(2), pending, BTreeMap::new(), || true)
                .now_or_never(),
            Some(Err(surfaced)),
            "{code}"
        );
        assert!(results.errors.is_empty());
        assert_eq!(results.completed_action_ids, ["act_1"]);
        let evidence = results.evidence.unwrap();
        assert_eq!(evidence.completed_action_ids, ["act_1"]);
        assert_eq!(
            evidence.cause.as_deref(),
            (surfaced == PARTIAL_FAILURE).then_some(code)
        );
    }
}

#[test]
fn a_quorum_never_discards_a_terminal_agent_loop_policy_failure() {
    for code in super::super::graph::AGENT_LOOP_TERMINAL {
        assert!(is_terminal_error_code(code), "{code}");
        for (mode, n) in [
            (MergeMode::FirstCompleted, None),
            (MergeMode::NOf, Some(1)),
            (MergeMode::NOf, Some(2)),
        ] {
            let failed_first = [
                ("a", Err(code)),
                ("b", Ok(Some(json!(1)))),
                ("c", Ok(Some(json!(2)))),
            ];
            let failed_last = [
                ("a", Ok(Some(json!(1)))),
                ("b", Ok(Some(json!(2)))),
                ("c", Err(code)),
            ];
            for branches in [failed_first, failed_last] {
                assert_eq!(
                    collect_with(true, mode, n, &branches).err(),
                    Some(code),
                    "{mode:?} {n:?}"
                );
                assert!(collect_with(false, mode, n, &branches).is_ok(), "{code}");
            }
        }
    }
}

#[test]
fn an_independently_cancelled_sibling_never_replaces_a_terminal_branch_error_in_either_order() {
    for code in [
        "WARRANT_EXPIRED",
        "WARRANT_BINDING_MISMATCH",
        "AGENT_TRANSCRIPT_MISMATCH",
        "AGENT_TOOL_NOT_ALLOWED",
        "AGENT_SELF_APPROVAL_BLOCKED",
        PARTIAL_FAILURE,
        "GOVERNED_OUTCOME_UNKNOWN",
        "LEDGER_COMPLETION_UNCONFIRMED",
    ] {
        for (mode, n) in [
            (MergeMode::WaitAllReachable, None),
            (MergeMode::FirstCompleted, None),
            (MergeMode::NOf, Some(2)),
        ] {
            let terminal_then_cancel = [("a", Err(code)), ("b", Err("CANCELLED"))];
            let cancel_then_terminal = [("a", Err("CANCELLED")), ("b", Err(code))];
            let reported = [terminal_then_cancel, cancel_then_terminal]
                .map(|branches| collect_with(true, mode, n, &branches).err());
            assert_eq!(reported, [Some(code), Some(code)], "{mode:?} {code}");
        }
    }

    let surrounded = [
        ("a", Err("CANCELLED")),
        ("b", Err("WARRANT_EXPIRED")),
        ("c", Err("CANCELLED")),
        ("d", Err("AGENT_TRANSCRIPT_MISMATCH")),
    ];
    assert_eq!(
        collect_with(true, MergeMode::WaitAllReachable, None, &surrounded).err(),
        Some("WARRANT_EXPIRED")
    );
    let escalated = [
        ("a", Err("WARRANT_EXPIRED")),
        ("b", Err("CANCELLED")),
        ("c", Err(PARTIAL_FAILURE)),
        ("d", Err("CANCELLED")),
    ];
    assert_eq!(
        collect_with(true, MergeMode::WaitAllReachable, None, &escalated).err(),
        Some(PARTIAL_FAILURE)
    );

    for branches in [
        [("a", Err("WARRANT_EXPIRED")), ("b", Err("CANCELLED"))],
        [("a", Err("CANCELLED")), ("b", Err("WARRANT_EXPIRED"))],
    ] {
        assert_eq!(
            collect_with(false, MergeMode::WaitAllReachable, None, &branches).err(),
            Some("CANCELLED"),
            "histories recorded before the patch keep reporting the cancellation"
        );
    }
    let ordinary = [("a", Err("HTTP_ERROR")), ("b", Err("CANCELLED"))];
    assert_eq!(
        collect_with(true, MergeMode::WaitAllReachable, None, &ordinary).err(),
        Some("CANCELLED")
    );
}

#[test]
fn a_cancelled_loser_that_commits_then_returns_ok_after_its_final_flush_fails_the_quorum() {
    use futures::FutureExt;
    let late = |walked: BranchResult, patched: bool, mode: MergeMode, n: Option<u32>| {
        let loser = WorkflowCancellationToken::new();
        let tokens = BTreeMap::from([("a", loser.clone())]);
        let tracker = CompletedActions::default();
        let mut results = BranchResults::default();
        results.trackers.insert("a".into(), tracker.clone());
        let mut pending = Pending::new();
        pending.insert(
            "a".into(),
            Box::pin(async move {
                tracker.extend(&action_ids(["act_1"]));
                loser.cancelled().await;
                walked
            }),
        );
        pending.insert(
            "b".into(),
            Box::pin(async { Ok((Config::new(), Some(json!("winner")))) }),
        );
        let outcome = results
            .collect(mode, n, pending, tokens, || patched)
            .now_or_never()
            .unwrap();
        (outcome, results)
    };
    for (mode, n) in [(MergeMode::FirstCompleted, None), (MergeMode::NOf, Some(1))] {
        for walked in [Ok((Config::new(), Some(json!("late")))), Err("CANCELLED")] {
            let (outcome, results) = late(walked, true, mode, n);
            assert_eq!(outcome, Err(PARTIAL_FAILURE), "{mode:?}");
            assert_eq!(results.completed, ["b"]);
            assert_eq!(results.completed_action_ids, ["act_1"]);
            let evidence = results.evidence.unwrap();
            assert_eq!(evidence.completed_action_ids, ["act_1"]);
            assert_eq!(evidence.cause.as_deref(), Some("CANCELLED"));
        }
        let (replayed, results) = late(Ok((Config::new(), Some(json!("late")))), false, mode, n);
        assert_eq!(replayed, Ok(()), "{mode:?} keeps the pre-patch outcome");
        assert_eq!(results.completed_action_ids, ["act_1"]);
        assert!(results.evidence.is_none());
    }

    let tracker = CompletedActions::default();
    tracker.extend(&action_ids(["act_1"]));
    let mut results = BranchResults::default();
    results.trackers.insert("a".into(), tracker);
    let mut pending = Pending::new();
    for name in ["a", "b"] {
        pending.insert(
            name.into(),
            Box::pin(async move { Ok((Config::new(), Some(json!(name)))) }),
        );
    }
    let tokens = BTreeMap::from([
        ("a", WorkflowCancellationToken::new()),
        ("b", WorkflowCancellationToken::new()),
    ]);
    assert_eq!(
        results
            .collect(MergeMode::WaitAllReachable, None, pending, tokens, || true)
            .now_or_never(),
        Some(Ok(()))
    );
    assert_eq!(results.completed, ["a", "b"]);
    assert_eq!(results.completed_action_ids, ["act_1"]);
}

#[test]
fn a_branch_is_only_failed_after_its_final_flush_when_it_was_cancelled_with_a_commit() {
    use super::super::graph::cancelled_after_commit;
    let committed = action_ids(["act_1"]);
    let untouched = ActionIds::default();
    assert!(cancelled_after_commit(true, false, &committed));
    assert!(!cancelled_after_commit(false, false, &committed));
    assert!(!cancelled_after_commit(true, true, &committed));
    assert!(!cancelled_after_commit(true, false, &untouched));
}
