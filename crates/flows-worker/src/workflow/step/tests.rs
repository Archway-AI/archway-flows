use super::*;
use flows_kernel::ir::FlowDefinitionV1;

fn tool(kind: &str) -> Value {
    json!({"id":"call", "type":kind, "tool":"getOrder",
           "schemaHash":format!("sha256:{}", "a".repeat(64))})
}

fn prepare(spec: &Value, data: &Value) -> StepResult<ToolCall> {
    prepare_with_mode(spec, data, false)
}

fn prepare_with_mode(spec: &Value, data: &Value, strict_http: bool) -> StepResult<ToolCall> {
    let node: NodeSpec = serde_json::from_value(spec.clone()).unwrap();
    let graph = Graph::new("start", std::slice::from_ref(&node), &[], "primary")?;
    prepare_call(&node, data, "org", &graph, strict_http).map(|(call, _)| call)
}

#[test]
fn schema_cache_requires_an_explicit_unkeyed_read() {
    for kind in ["connect_tool", "query", "refresh_entity"] {
        let mut spec = tool(kind);
        let legacy_call = prepare(&spec, &Value::Null).unwrap();
        assert!(!legacy_call.read_only);
        assert_eq!(legacy_call.enforce_classification, None);
        assert!(json!(legacy_call).get("enforce_classification").is_none());

        let strict_omitted = prepare_with_mode(&spec, &Value::Null, true).unwrap();
        assert!(!strict_omitted.read_only);
        if kind != "connect_tool" {
            assert_eq!(
                strict_omitted.enforce_classification,
                Some(SideEffects::None)
            );
        }

        spec["sideEffects"] = json!("none");
        assert!(prepare(&spec, &Value::Null).unwrap().read_only);
        assert_eq!(
            prepare_with_mode(&spec, &Value::Null, true)
                .unwrap()
                .enforce_classification,
            Some(SideEffects::None)
        );
        spec["idempotencyKey"] = json!("key");
        let keyed_strict = prepare_with_mode(&spec, &Value::Null, true).unwrap();
        assert!(!keyed_strict.read_only);
        assert_eq!(keyed_strict.enforce_classification, Some(SideEffects::None));
    }
    let mut spec = tool("connect_tool");
    spec["sideEffects"] = json!("idempotent");
    let idemp = prepare_with_mode(&spec, &Value::Null, true).unwrap();
    assert!(!idemp.read_only);
    assert_eq!(idemp.enforce_classification, Some(SideEffects::Idempotent));
    let mut legacy = json!(prepare(&spec, &Value::Null).unwrap());
    legacy.as_object_mut().unwrap().remove("read_only");
    assert!(
        !serde_json::from_value::<ToolCall>(legacy)
            .unwrap()
            .read_only
    );
}

#[test]
fn local_read_limits_exclude_long_timeouts_and_unbounded_or_excessive_retries() {
    for (seconds, attempts, local) in [
        (30, 3, true),
        (31, 3, false),
        (30, 4, false),
        (30, 0, false),
    ] {
        let timeout = Duration::from_secs(seconds);
        let options = ActivityOptions::with_start_to_close_timeout(timeout)
            .retry_policy(RetryPolicy::builder().maximum_attempts(attempts).build())
            .build();
        assert_eq!(within_local_read_limits(timeout, &options), local);
    }
}

#[test]
fn reads_reject_writes_before_preparing_an_activity() {
    for kind in ["query", "refresh_entity"] {
        let mut spec = tool(kind);
        assert!(prepare(&spec, &Value::Null).is_ok());
        spec["sideEffects"] = json!("none");
        assert!(prepare(&spec, &Value::Null).is_ok());
        for mode in ["idempotent", "non_idempotent"] {
            spec["sideEffects"] = json!(mode);
            assert_eq!(
                prepare(&spec, &Value::Null).err(),
                Some("INVALID_SIDE_EFFECTS")
            );
        }
    }
}

#[test]
fn reads_require_nonblank_tool_and_valid_schema_pin() {
    for kind in ["query", "refresh_entity"] {
        for field in ["tool", "schemaHash"] {
            for invalid in [Value::Null, json!(""), json!("  ")] {
                let mut spec = tool(kind);
                spec[field] = invalid;
                assert_eq!(
                    prepare(&spec, &Value::Null).err(),
                    Some("INVALID_DEFINITION")
                );
            }
        }
        let mut spec = tool(kind);
        spec["schemaHash"] = json!("sha256:abc");
        assert_eq!(
            prepare(&spec, &Value::Null).err(),
            Some("INVALID_DEFINITION")
        );
    }
}

#[test]
fn reads_reject_ambiguous_argument_templates() {
    for kind in ["query", "refresh_entity"] {
        let mut spec = tool(kind);
        spec["query"] = json!({"id":42});
        assert_eq!(prepare(&spec, &Value::Null).unwrap().args, json!({"id":42}));
        spec["args"] = json!({});
        assert_eq!(
            prepare(&spec, &Value::Null).err(),
            Some("INVALID_ARGUMENTS")
        );
    }
}

fn write() -> Value {
    let mut spec = tool("connect_tool");
    spec["sideEffects"] = json!("non_idempotent");
    spec["idempotencyKey"] = json!({"$expr":"trigger.id"});
    spec
}

#[test]
fn non_idempotent_writes_require_a_resolved_nonempty_key() {
    let mut spec = write();
    for invalid in [Value::Null, json!(""), json!("  "), json!(42)] {
        let data = json!({"trigger":{"id":invalid}});
        assert_eq!(prepare(&spec, &data).err(), Some("MISSING_IDEMPOTENCY_KEY"));
    }
    for key in [Value::Null, json!("  "), json!({"$expr":"  "})] {
        spec["idempotencyKey"] = key;
        assert_eq!(
            prepare(&spec, &Value::Null).err(),
            Some("MISSING_IDEMPOTENCY_KEY")
        );
    }
}

#[test]
fn ungoverned_writes_keep_their_key_and_never_retry() {
    let mut spec = write();
    spec["retry"] = json!({"maxAttempts":10});
    let call = prepare(&spec, &json!({"trigger":{"id":"action"}})).unwrap();
    assert!(!call.read_only);
    assert_eq!(call.idempotency_key.as_deref(), Some("action"));
    let run: FlowRunInput = serde_json::from_value(json!({
        "org_id":"org", "flow_slug":"example", "flow_version_id":"one",
        "run_record_id":"run", "definition":{}, "trigger_event":{}
    }))
    .unwrap();
    let node = serde_json::from_value(spec).unwrap();
    let retry = run.options(Some(&node)).retry_policy.unwrap();
    assert_eq!(retry.maximum_attempts(), 1);
}

#[test]
fn declared_governance_cannot_fall_back_to_an_ordinary_write() {
    let mut spec = write();
    spec["governance"] = json!({"required":true});
    let data = json!({"trigger":{"id":"action"}});
    assert_eq!(prepare(&spec, &data).err(), Some("WARRANT_INVALID"));
    spec["warrantRef"] = json!({"$expr":"steps.approve.output.warrant"});
    let node = serde_json::from_value(spec).unwrap();
    let graph = Graph::new("start", &[], &[], "primary").unwrap();
    let (_, reference) = prepare_call(&node, &data, "org", &graph, true).unwrap();
    assert_eq!(reference.unwrap().as_str(), "steps.approve.output.warrant");
}

#[test]
fn approved_writes_require_a_warrant_even_when_the_reference_is_omitted() {
    let mut flow: FlowDefinitionV1 = serde_json::from_str(include_str!(
        "../../../../../examples/commerce-order-review.flow.json"
    ))
    .unwrap();
    let node = flow
        .nodes
        .iter_mut()
        .find(|n| n.id == "hold_order_and_note")
        .unwrap();
    let NodeKind::ConnectTool { warrant_ref, .. } = &mut node.kind else {
        unreachable!()
    };
    *warrant_ref = None;
    let graph = Graph::new(&flow.trigger.id, &flow.nodes, &flow.edges, "primary").unwrap();
    let data = json!({
        "trigger":{"properties":{"order_id":"order"}},
        "steps":{"approve_hold":{"output":{"decision":"approved", "warrant":{"actionId":"action"}}}}
    });
    let node = graph
        .ordered
        .iter()
        .find(|n| n.id == "hold_order_and_note")
        .unwrap();
    assert_eq!(
        prepare_call(node, &data, "org", &graph, true).err(),
        Some("WARRANT_INVALID")
    );
}

#[test]
fn missing_write_key_is_reported_even_if_governance_is_incomplete() {
    let mut spec = write();
    spec.as_object_mut().unwrap().remove("idempotencyKey");
    spec["governance"] = json!({"required":true});
    assert_eq!(
        prepare(&spec, &Value::Null).err(),
        Some("MISSING_IDEMPOTENCY_KEY")
    );
}

#[test]
fn local_activity_error_decoder_requires_patch_for_unwrapped_failures() {
    use temporalio_common::{
        data_converters::{
            ActivityExecutionDecodeHint, DataConverter, SerializationContextData,
            WorkflowSerializationContext,
        },
        protos::temporal::api::{
            common::v1::{Payload, Payloads},
            failure::v1::{ApplicationFailureInfo, Failure, failure::FailureInfo},
        },
    };

    let failure = Failure {
        message: "SANDBOX_OUT_OF_FUEL".into(),
        failure_info: Some(FailureInfo::ApplicationFailureInfo(
            ApplicationFailureInfo {
                r#type: "SANDBOX_OUT_OF_FUEL".into(),
                non_retryable: true,
                details: Some(Payloads {
                    payloads: vec![Payload {
                        data: br#""rcpt_local_1""#.to_vec(),
                        ..Default::default()
                    }],
                }),
                ..Default::default()
            },
        )),
        ..Default::default()
    };
    let err = DataConverter::default()
        .to_error(
            &SerializationContextData::Workflow(WorkflowSerializationContext::new()),
            failure,
            ActivityExecutionDecodeHint::new(false),
        )
        .unwrap();
    let input = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org", "flow_slug": "f", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();
    let mut step = Step::new(&input, "n1", WorkflowCancellationToken::new());
    // Unpatched replay preserves pre-change ACTIVITY_FAILED classification.
    assert_eq!(
        step.decode_activity_error(&err, false, false, || true),
        "ACTIVITY_FAILED"
    );
    assert_eq!(step.receipt_id, None);
    // Patched local activity decoding extracts exact error code and receipt id.
    assert_eq!(
        step.decode_activity_error(&err, true, false, || true),
        "SANDBOX_OUT_OF_FUEL"
    );
    assert_eq!(step.receipt_id.as_deref(), Some("rcpt_local_1"));
}

#[test]
fn exhausted_secret_resolution_unavailable_preserves_retryable_code() {
    use temporalio_common::{
        data_converters::{
            ActivityExecutionDecodeHint, DataConverter, SerializationContextData,
            WorkflowSerializationContext,
        },
        protos::temporal::api::failure::v1::{
            ActivityFailureInfo, ApplicationFailureInfo, Failure, failure::FailureInfo,
        },
    };

    assert!(!NON_RETRYABLE.contains(&"SECRET_RESOLUTION_UNAVAILABLE"));
    let cause = Failure {
        message: "SECRET_RESOLUTION_UNAVAILABLE".into(),
        failure_info: Some(FailureInfo::ApplicationFailureInfo(
            ApplicationFailureInfo {
                r#type: "SECRET_RESOLUTION_UNAVAILABLE".into(),
                non_retryable: false,
                ..Default::default()
            },
        )),
        ..Default::default()
    };
    let failure = Failure {
        message: "activity failed".into(),
        failure_info: Some(FailureInfo::ActivityFailureInfo(ActivityFailureInfo {
            ..Default::default()
        })),
        cause: Some(Box::new(cause)),
        ..Default::default()
    };
    let err = DataConverter::default()
        .to_error(
            &SerializationContextData::Workflow(WorkflowSerializationContext::new()),
            failure,
            ActivityExecutionDecodeHint::new(false),
        )
        .unwrap();
    let input = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org", "flow_slug": "f", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();
    let mut step = Step::new(&input, "http1", WorkflowCancellationToken::new());
    assert_eq!(
        step.decode_activity_error(&err, false, false, || true),
        "SECRET_RESOLUTION_UNAVAILABLE"
    );
}

#[test]
fn agent_loop_error_codes_replay_as_activity_failed_until_the_patch_is_taken() {
    use std::cell::Cell;
    use temporalio_common::{
        data_converters::{
            ActivityExecutionDecodeHint, DataConverter, SerializationContextData,
            WorkflowSerializationContext,
        },
        protos::temporal::api::failure::v1::{
            ActivityFailureInfo, ApplicationFailureInfo, Failure, failure::FailureInfo,
        },
    };

    let surfaced = |code: &str| {
        let cause = Failure {
            message: code.into(),
            failure_info: Some(FailureInfo::ApplicationFailureInfo(
                ApplicationFailureInfo {
                    r#type: code.into(),
                    non_retryable: true,
                    ..Default::default()
                },
            )),
            ..Default::default()
        };
        let failure = Failure {
            message: "activity failed".into(),
            failure_info: Some(FailureInfo::ActivityFailureInfo(
                ActivityFailureInfo::default(),
            )),
            cause: Some(Box::new(cause)),
            ..Default::default()
        };
        DataConverter::default()
            .to_error(
                &SerializationContextData::Workflow(WorkflowSerializationContext::new()),
                failure,
                ActivityExecutionDecodeHint::new(false),
            )
            .unwrap()
    };
    let input = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org", "flow_slug": "f", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();
    let mut step = Step::new(&input, "n1", WorkflowCancellationToken::new());

    assert_eq!(
        AGENT_LOOP_ERROR_CODES_V1_PATCH,
        "flows-agent-loop-error-codes-v1"
    );
    assert_eq!(AGENT_LOOP_ERROR_CODES.len(), 20);
    for expected in [
        "PAYLOAD_TOO_LARGE",
        "AGENT_TOOL_ERROR",
        "WARRANT_EXPIRED",
        "APPROVAL_NOT_FOUND",
        "AGENT_LOOP_TOKEN_BUDGET_EXCEEDED",
        "GOVERNED_MUTATION_PARTIAL_FAILURE",
    ] {
        assert!(AGENT_LOOP_ERROR_CODES.contains(&expected), "{expected}");
    }
    for code in AGENT_LOOP_ERROR_CODES {
        assert!(!NON_RETRYABLE.contains(&code), "{code}");
        let err = surfaced(code);
        for (unwrapped, timeout) in [(false, false), (true, true)] {
            assert_eq!(
                step.decode_activity_error(&err, unwrapped, timeout, || false),
                "ACTIVITY_FAILED",
                "{code}"
            );
            assert_eq!(
                step.decode_activity_error(&err, unwrapped, timeout, || true),
                code,
                "{code}"
            );
        }
    }

    let consulted = Cell::new(0);
    let patch = |taken: bool| {
        consulted.set(consulted.get() + 1);
        taken
    };
    for (code, expected) in [
        ("CONNECT_TOOL_ERROR", "CONNECT_TOOL_ERROR"),
        ("AGENT_TIMEOUT", "AGENT_TIMEOUT"),
        ("SANDBOX_OUT_OF_FUEL", "SANDBOX_OUT_OF_FUEL"),
        ("ACTION_MISMATCH", "ACTION_MISMATCH"),
        ("SOMETHING_UNRECOGNIZED", "ACTIVITY_FAILED"),
    ] {
        let err = surfaced(code);
        for taken in [false, true] {
            assert_eq!(
                step.decode_activity_error(&err, false, false, || patch(taken)),
                expected,
                "{code}"
            );
        }
    }
    assert_eq!(consulted.get(), 0);
}

#[test]
fn connect_secret_broker_unsupported_preserves_non_retryable_code() {
    use temporalio_common::{
        data_converters::{
            ActivityExecutionDecodeHint, DataConverter, SerializationContextData,
            WorkflowSerializationContext,
        },
        protos::temporal::api::failure::v1::{
            ActivityFailureInfo, ApplicationFailureInfo, Failure, failure::FailureInfo,
        },
    };

    let cause = Failure {
        message: "configured Connect host does not expose /api/credentials/resolve".into(),
        failure_info: Some(FailureInfo::ApplicationFailureInfo(
            ApplicationFailureInfo {
                r#type: "CONNECT_SECRET_BROKER_UNSUPPORTED".into(),
                non_retryable: true,
                ..Default::default()
            },
        )),
        ..Default::default()
    };
    let failure = Failure {
        message: "activity failed".into(),
        failure_info: Some(FailureInfo::ActivityFailureInfo(ActivityFailureInfo {
            ..Default::default()
        })),
        cause: Some(Box::new(cause)),
        ..Default::default()
    };
    let err = DataConverter::default()
        .to_error(
            &SerializationContextData::Workflow(WorkflowSerializationContext::new()),
            failure,
            ActivityExecutionDecodeHint::new(false),
        )
        .unwrap();
    let input = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org", "flow_slug": "f", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();
    let mut step = Step::new(&input, "http1", WorkflowCancellationToken::new());
    assert_eq!(
        step.decode_activity_error(&err, false, false, || true),
        "CONNECT_SECRET_BROKER_UNSUPPORTED"
    );
}

#[test]
fn default_local_timeout_caps_unset_timeout_while_respecting_explicit_long_timeouts() {
    let base = |timeout_sec: Option<u64>| {
        serde_json::from_value::<FlowRunInput>(json!({
            "org_id": "org",
            "flow_slug": "f",
            "flow_version_id": "v1",
            "run_record_id": "r1",
            "definition": {},
            "trigger_event": {},
            "activity_timeout_sec": timeout_sec
        }))
        .unwrap()
    };
    let unset = base(None);
    assert_eq!(unset.timeout(), Duration::from_secs(90));
    let default_local = local_activity_timeout(&unset, LOCAL_READ_TIMEOUT);
    assert_eq!(default_local, Duration::from_secs(30));
    assert!(within_local_read_limits(
        default_local,
        &unset.options(None)
    ));

    let explicit_short = base(Some(15));
    assert_eq!(
        local_activity_timeout(&explicit_short, LOCAL_READ_TIMEOUT),
        Duration::from_secs(15)
    );
    assert!(within_local_read_limits(
        local_activity_timeout(&explicit_short, LOCAL_READ_TIMEOUT),
        &explicit_short.options(None)
    ));

    let explicit_long = base(Some(60));
    assert_eq!(
        local_activity_timeout(&explicit_long, LOCAL_READ_TIMEOUT),
        Duration::from_secs(60)
    );
    assert!(!within_local_read_limits(
        local_activity_timeout(&explicit_long, LOCAL_READ_TIMEOUT),
        &explicit_long.options(None)
    ));
}

#[test]
fn local_timeout_failure_preserves_timeout_code_and_budget_checkpoints_task() {
    use crate::workflow::FlowRun;
    use temporalio_common::{
        data_converters::{
            ActivityExecutionDecodeHint, DataConverter, SerializationContextData,
            WorkflowSerializationContext,
        },
        protos::temporal::api::failure::v1::{
            ActivityFailureInfo, Failure, TimeoutFailureInfo, failure::FailureInfo,
        },
    };

    let failure = Failure {
        message: "activity timed out".into(),
        failure_info: Some(FailureInfo::ActivityFailureInfo(ActivityFailureInfo {
            ..Default::default()
        })),
        cause: Some(Box::new(Failure {
            message: "start to close timeout".into(),
            failure_info: Some(FailureInfo::TimeoutFailureInfo(TimeoutFailureInfo {
                ..Default::default()
            })),
            ..Default::default()
        })),
        ..Default::default()
    };
    let err = DataConverter::default()
        .to_error(
            &SerializationContextData::Workflow(WorkflowSerializationContext::new()),
            failure,
            ActivityExecutionDecodeHint::new(false),
        )
        .unwrap();
    let input = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org", "flow_slug": "f", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();
    let mut step = Step::new(&input, "http1", WorkflowCancellationToken::new());
    assert!(is_timeout_failure(&err));
    assert_eq!(
        step.decode_activity_error(&err, true, false, || true),
        "ACTIVITY_FAILED"
    );
    assert_eq!(
        step.decode_activity_error(&err, false, true, || true),
        "TIMEOUT"
    );

    let mut flow = FlowRun::default();
    let mut reserved = 0usize;
    while flow.try_reserve_local_activity(10).is_some() {
        reserved += 1;
    }
    assert_eq!(reserved, 15);
    assert!(!flow.can_reserve_local_activity(10));
    // Simultaneous sibling completion in the same workflow task (history_length = 10) cannot reset.
    assert!(flow.try_reserve_local_activity(10).is_none());
    // Advancing to a new workflow task (history_length = 24) resets exactly once.
    assert!(flow.can_reserve_local_activity(24));
    let task_len = flow.try_reserve_local_activity(24).unwrap();
    assert_eq!(task_len, 24);
    flow.reconcile_local_activity_bytes(task_len, 1024);
    assert!(flow.can_reserve_local_activity(24));
    // Stale reconciliation from task 10 cannot alter task 24's budget.
    flow.reconcile_local_activity_bytes(10, 0);
    assert!(flow.can_reserve_local_activity(24));
}

#[test]
fn a_dropped_response_reconciled_to_a_successful_write_cannot_continue_or_route() {
    use super::super::graph::{recovery_port, step_recovery_port};
    use temporalio_common::{
        data_converters::{
            ActivityExecutionDecodeHint, DataConverter, SerializationContextData,
            WorkflowSerializationContext,
        },
        protos::temporal::api::failure::v1::{
            ActivityFailureInfo, ApplicationFailureInfo, Failure, failure::FailureInfo,
        },
    };
    let dropped = || {
        let cause = Failure {
            message: "CONNECT_TRANSPORT".into(),
            failure_info: Some(FailureInfo::ApplicationFailureInfo(
                ApplicationFailureInfo {
                    r#type: "CONNECT_TRANSPORT".into(),
                    ..Default::default()
                },
            )),
            ..Default::default()
        };
        let failure = Failure {
            message: "activity failed".into(),
            failure_info: Some(FailureInfo::ActivityFailureInfo(
                ActivityFailureInfo::default(),
            )),
            cause: Some(Box::new(cause)),
            ..Default::default()
        };
        DataConverter::default()
            .to_error(
                &SerializationContextData::Workflow(WorkflowSerializationContext::new()),
                failure,
                ActivityExecutionDecodeHint::new(false),
            )
            .unwrap()
    };
    let sealed = |status: &str| CompleteActionResult {
        action_id: "act_1".into(),
        status: status.into(),
        receipt_id: "rcpt_1".into(),
    };
    let input = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org", "flow_slug": "f", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();
    for (strategy, port) in [("continue", "out"), ("route", "error")] {
        let mut spec = write();
        spec["onError"] = json!({"strategy":strategy});
        let node: NodeSpec = serde_json::from_value(spec).unwrap();
        for status in ["succeeded", "completed", "executed"] {
            let mut step = Step::new(&input, "write", WorkflowCancellationToken::new());
            step.action_id = Some("act_1".into());
            let err = step.decode_activity_error(&dropped(), false, false, || true);
            assert_eq!(err, "CONNECT_TRANSPORT");
            assert!(step.receipt_id.is_none() && !NON_RETRYABLE.contains(&err));
            assert_eq!(step_recovery_port(&node, &step, err, || true), Some(port));

            let code = step.reconciled(sealed(status), err, true);
            assert_eq!(code, "GOVERNED_MUTATION_PARTIAL_FAILURE", "{status}");
            assert_eq!(step.completed_action_ids, ["act_1"]);
            assert_eq!(step.receipt_id.as_deref(), Some("rcpt_1"));
            assert_eq!(
                step_recovery_port(&node, &step, code, || true),
                None,
                "{strategy}"
            );
            assert_eq!(recovery_port(&node, code, || true), None, "{strategy}");
            assert_eq!(
                step.recorded_output(&Value::Null),
                Some(json!({"output":null,"compensations":[],
                    "completedActionIds":["act_1"],"cause":"CONNECT_TRANSPORT"}))
            );
        }

        let mut step = Step::new(&input, "write", WorkflowCancellationToken::new());
        let code = step.reconciled(sealed("failed"), "CONNECT_TRANSPORT", true);
        assert_eq!(code, "CONNECT_TRANSPORT");
        assert_eq!(step_recovery_port(&node, &step, code, || true), Some(port));

        let mut step = Step::new(&input, "write", WorkflowCancellationToken::new());
        let code = step.reconciled(sealed("outcome_unknown"), "CONNECT_TRANSPORT", true);
        assert_eq!(code, "GOVERNED_OUTCOME_UNKNOWN");
        assert_eq!(step_recovery_port(&node, &step, code, || true), None);

        let mut step = Step::new(&input, "write", WorkflowCancellationToken::new());
        let code = step.reconciled(sealed("succeeded"), "CONNECT_TRANSPORT", false);
        assert_eq!(code, "CONNECT_TRANSPORT");
        assert_eq!(step_recovery_port(&node, &step, code, || true), Some(port));
    }
}

#[test]
fn multi_action_compensation_is_bounded_and_collects_receipts_in_sorted_action_order() {
    use futures::{FutureExt, future::join_all};
    let mut run = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org", "flow_slug": "f", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();
    for (activity_timeout_sec, start_to_close) in [(None, 90), (Some(5), 5), (Some(3_600), 120)] {
        run.activity_timeout_sec = activity_timeout_sec;
        let options = compensation_options(&run);
        assert_eq!(
            options.close_timeouts,
            ActivityCloseTimeouts::ScheduleAndStartToClose {
                schedule_to_close: Duration::from_secs(120),
                start_to_close: Duration::from_secs(start_to_close),
            }
        );
        assert_eq!(
            options.close_timeouts.schedule_to_close(),
            Some(COMPENSATION_SCHEDULE_TO_CLOSE)
        );
        assert_eq!(options.retry_policy.unwrap().maximum_attempts(), 5);
        assert!(!options.cancellation_token.unwrap().is_cancelled());
    }

    let unsorted = (0..32)
        .rev()
        .map(|index| Warrant {
            token: "war_v1.legacy".into(),
            org_id: "org".into(),
            action_id: format!("act_{index:02}"),
            warrant_id: format!("war_{index:02}"),
            payload_sha256: format!("sha256:{}", "c".repeat(64)),
            claims: None,
        })
        .collect::<Vec<_>>();
    let expected = (0..32)
        .map(|index| format!("act_{index:02}"))
        .collect::<Vec<_>>();
    let ordered = compensation_order(unsorted);
    let action_ids = ordered
        .iter()
        .map(|warrant| warrant.action_id.clone())
        .collect::<Vec<_>>();
    assert_eq!(action_ids, expected);

    let scheduled = ordered.into_iter().map(|warrant| async move {
        (warrant.action_id != "act_07").then(|| CompleteActionResult {
            receipt_id: format!("rcpt_{}", warrant.action_id),
            action_id: warrant.action_id,
            status: "outcome_unknown".into(),
        })
    });
    let results = join_all(scheduled).now_or_never().unwrap();
    let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
    step.action_id = Some("act_03".into());
    let code = step.settle(
        action_ids.into_iter().zip(results).collect(),
        "AGENT_TOOL_ERROR",
    );
    assert_eq!(code, "LEDGER_COMPLETION_UNCONFIRMED");
    assert_eq!(step.receipt_id.as_deref(), Some("rcpt_act_03"));
    assert_eq!(
        step.compensations
            .records()
            .iter()
            .map(|compensation| compensation.action_id.clone())
            .collect::<Vec<_>>(),
        expected
    );
    assert_eq!(
        step.compensations.records()[7],
        Compensation {
            action_id: "act_07".into(),
            receipt_id: None,
            status: "unconfirmed".into(),
        }
    );
    assert_eq!(
        step.compensations.records()[31].receipt_id.as_deref(),
        Some("rcpt_act_31")
    );
}

fn surfaced(
    error: temporalio_sdk::activities::ActivityError,
) -> temporalio_sdk::ActivityExecutionError {
    use temporalio_common::{
        data_converters::{ActivityExecutionDecodeHint, DataConverter, SerializationContextData},
        error::{OutgoingActivityError, OutgoingError},
        protos::temporal::api::failure::v1::{ActivityFailureInfo, Failure, failure::FailureInfo},
    };
    use temporalio_sdk::activities::ActivityError;
    let ActivityError::Application(failure) = error else {
        panic!("expected an application failure");
    };
    let converter = DataConverter::default();
    let cause = converter.to_failure(
        &SerializationContextData::None,
        OutgoingError::Activity(OutgoingActivityError::Application(failure)),
    );
    let activity = Failure {
        message: "activity failed".into(),
        cause: Some(Box::new(cause)),
        failure_info: Some(FailureInfo::ActivityFailureInfo(ActivityFailureInfo {
            started_event_id: 7,
            ..Default::default()
        })),
        ..Default::default()
    };
    converter
        .to_error(
            &SerializationContextData::None,
            activity,
            ActivityExecutionDecodeHint::new(false),
        )
        .unwrap()
}

#[test]
fn a_governed_write_that_commits_then_fails_externalization_keeps_its_completed_action() {
    use super::super::graph::{recovery_port, step_recovery_port};
    use temporalio_common::error::ApplicationFailure;
    let input = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org", "flow_slug": "f", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();
    let committed = GovernedResult {
        output: Value::Null,
        action_id: "act_1".into(),
        receipt_id: "rcpt_1".into(),
        simulated: false,
    };
    let externalization_failed = || surfaced(committed.committed_failure("BYTE_LIMIT_EXCEEDED"));
    for strategy in ["continue", "route"] {
        let mut spec = write();
        spec["onError"] = json!({"strategy":strategy});
        let node: NodeSpec = serde_json::from_value(spec).unwrap();
        let enclosing: NodeSpec = serde_json::from_value(json!({
            "id":"each", "type":"for_each", "items":{"$expr":"trigger.items"},
            "onError":{"strategy":strategy}
        }))
        .unwrap();

        let mut step = Step::new(&input, "write", WorkflowCancellationToken::new());
        step.action_id = Some("act_1".into());
        let error = externalization_failed();
        let evidence = committed_write(&error).unwrap();
        assert_eq!(
            evidence,
            CommittedWrite {
                completed_action_id: "act_1".into(),
                receipt_id: "rcpt_1".into(),
            }
        );
        let cause = step.decode_activity_error(&error, false, false, || true);
        assert_eq!(cause, "BYTE_LIMIT_EXCEEDED");
        assert!(NON_RETRYABLE.contains(&cause));
        assert!(
            step_recovery_port(&node, &step, cause, || true).is_some(),
            "the bare externalization error alone would be swallowed"
        );

        let code = step.committed("act_1", evidence, cause, true);
        assert_eq!(code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
        assert_eq!(step.completed_action_ids, ["act_1"]);
        assert_eq!(step.receipt_id.as_deref(), Some("rcpt_1"));
        assert_eq!(step_recovery_port(&node, &step, code, || true), None);
        assert_eq!(recovery_port(&node, code, || true), None);
        assert_eq!(recovery_port(&enclosing, code, || true), None);
        assert_eq!(recovery_port(&enclosing, code, || false), None);
        let surfaced_evidence = step.failure_evidence().unwrap();
        assert_eq!(surfaced_evidence.completed_action_ids, ["act_1"]);
        assert_eq!(
            surfaced_evidence.cause.as_deref(),
            Some("BYTE_LIMIT_EXCEEDED")
        );
        assert_eq!(
            step.recorded_output(&Value::Null),
            Some(json!({"output":null,"compensations":[],
                "completedActionIds":["act_1"],"cause":"BYTE_LIMIT_EXCEEDED"}))
        );
    }

    let mut replayed = Step::new(&input, "write", WorkflowCancellationToken::new());
    let error = externalization_failed();
    let evidence = committed_write(&error).unwrap();
    let cause = replayed.decode_activity_error(&error, false, false, || true);
    assert_eq!(
        replayed.committed("act_1", evidence, cause, false),
        "BYTE_LIMIT_EXCEEDED"
    );
    assert!(replayed.completed_action_ids.is_empty());
    assert_eq!(replayed.receipt_id.as_deref(), Some("rcpt_1"));

    let mut foreign = Step::new(&input, "write", WorkflowCancellationToken::new());
    let error = externalization_failed();
    let evidence = committed_write(&error).unwrap();
    let cause = foreign.decode_activity_error(&error, false, false, || true);
    assert_eq!(
        foreign.committed("act_other", evidence, cause, true),
        "ACTION_MISMATCH"
    );
    assert!(foreign.completed_action_ids.is_empty());

    let sealed_failure = surfaced(
        ApplicationFailure::builder("CONNECT_TOOL_ERROR")
            .type_name("CONNECT_TOOL_ERROR".to_owned())
            .non_retryable(true)
            .details("rcpt_9".to_owned())
            .build()
            .into(),
    );
    assert_eq!(committed_write(&sealed_failure), None);
    let mut failed = Step::new(&input, "write", WorkflowCancellationToken::new());
    assert_eq!(
        failed.decode_activity_error(&sealed_failure, false, false, || true),
        "CONNECT_TOOL_ERROR"
    );
    assert_eq!(failed.receipt_id.as_deref(), Some("rcpt_9"));
    assert!(failed.completed_action_ids.is_empty());
}

#[test]
fn merging_thousands_of_compensation_records_seals_into_bounded_evidence_with_an_exact_count_and_digest()
 {
    use super::super::actions::{COMPENSATIONS_DOMAIN, MAX_INLINE_COMPENSATION_BYTES};
    const TEMPORAL_PAYLOAD_LIMIT_BYTES: usize = 2 * 1024 * 1024;
    const SEALED_LIMIT_BYTES: usize = 40 * 1024;
    let record = |wave: usize, index: usize| Compensation {
        action_id: format!("act_{wave}_{index}_{}", "p".repeat(200)),
        receipt_id: Some(format!("rcpt_{wave}_{index}")),
        status: "outcome_unknown".into(),
    };
    let mut all = Vec::new();
    let mut merged = FailureEvidence::default();
    for wave in 0..9 {
        let records = (0..1_000)
            .map(|index| record(wave, index))
            .collect::<Vec<_>>();
        all.extend(records.clone());
        for _ in 0..2 {
            merged.merge(FailureEvidence {
                compensations: records.clone().into(),
                ..FailureEvidence::default()
            });
        }
    }
    assert!(serde_json::to_vec(&all).unwrap().len() > TEMPORAL_PAYLOAD_LIMIT_BYTES);
    assert_eq!(merged.compensations.count(), 9_000);

    let sealed = serde_json::to_vec(&merged).unwrap();
    assert!(sealed.len() <= SEALED_LIMIT_BYTES, "{}", sealed.len());
    let envelope: Value = serde_json::from_slice(&sealed).unwrap();
    let listed = envelope["compensations"].as_array().unwrap();
    assert!(!listed.is_empty() && listed.len() < 9_000);
    assert!(serde_json::to_vec(listed).unwrap().len() <= MAX_INLINE_COMPENSATION_BYTES);
    assert_eq!(json!(listed), json!(all[..listed.len()]));
    assert_eq!(envelope["compensationCount"], json!(9_000));
    let expected = canonical_digest(
        COMPENSATIONS_DOMAIN,
        &json!({"records": all, "omitted": []}),
    )
    .unwrap();
    assert_eq!(envelope["compensationRecordsSha256"], json!(expected));
    assert_eq!(
        serde_json::to_vec(&merged).unwrap(),
        sealed,
        "sealing is deterministic"
    );

    let received: FailureEvidence = serde_json::from_slice(&sealed).unwrap();
    assert_eq!(received.compensations.count(), 9_000);
    let mut parent = FailureEvidence {
        compensations: vec![record(99, 0)].into(),
        ..FailureEvidence::default()
    };
    parent.merge(received.clone());
    parent.merge(received);
    assert_eq!(parent.compensations.count(), 9_001);
    let resealed = serde_json::to_value(&parent).unwrap();
    assert!(serde_json::to_vec(&resealed).unwrap().len() <= SEALED_LIMIT_BYTES);
    assert_eq!(resealed["compensationCount"], json!(9_001));
    assert_eq!(resealed["compensations"][0], json!(record(99, 0)));
    assert_eq!(
        resealed["compensationRecordsSha256"],
        json!(parent.compensations.digest())
    );
    assert_ne!(resealed["compensationRecordsSha256"], json!(expected));

    let run = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org", "flow_slug": "f", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();
    let mut step = Step::new(&run, "each", WorkflowCancellationToken::new());
    step.absorb(parent);
    let recorded = step.recorded_output(&Value::Null).unwrap();
    assert!(serde_json::to_vec(&recorded).unwrap().len() <= SEALED_LIMIT_BYTES);
    assert_eq!(recorded["compensationCount"], json!(9_001));

    let small = FailureEvidence {
        compensations: vec![record(0, 0)].into(),
        ..FailureEvidence::default()
    };
    assert_eq!(
        serde_json::to_value(&small).unwrap(),
        json!({"completedActionIds":[],"compensations":[record(0, 0)]})
    );
    let digest = "a".repeat(64);
    for malformed in [
        json!({"compensations":[record(0, 0)],"compensationCount":2}),
        json!({"compensations":[record(0, 0)],"compensationRecordsSha256":digest}),
        json!({"compensations":[record(0, 0)],"compensationCount":1,
            "compensationRecordsSha256":digest}),
        json!({"compensations":[record(0, 0)],"compensationCount":2,
            "compensationRecordsSha256":"abc"}),
    ] {
        assert!(
            serde_json::from_value::<FailureEvidence>(malformed.clone()).is_err(),
            "{malformed}"
        );
    }
}

#[test]
fn connect_tool_error_preserves_safe_and_redacted_details_while_keeping_code() {
    use temporalio_common::error::ApplicationFailure;
    let input = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org", "flow_slug": "f", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();

    for (message, expected_detail) in [
        ("CONNECT_TOOL_ERROR", None),
        (
            "PROVIDER_UNCONFIGURED: Slack token not set",
            Some("PROVIDER_UNCONFIGURED: Slack token not set"),
        ),
        ("PROVIDER_UNCONFIGURED", Some("PROVIDER_UNCONFIGURED")),
        (
            "connect tool error (redacted)",
            Some("connect tool error (redacted)"),
        ),
    ] {
        let err = surfaced(
            ApplicationFailure::builder(message)
                .type_name("CONNECT_TOOL_ERROR".to_owned())
                .build()
                .into(),
        );
        let mut step = Step::new(&input, "slack_post", WorkflowCancellationToken::new());
        assert_eq!(
            step.decode_activity_error(&err, false, false, || true),
            "CONNECT_TOOL_ERROR"
        );
        assert_eq!(step.error_detail.as_deref(), expected_detail, "{message}");
    }
}

#[tokio::test]
async fn ungoverned_connect_tool_propagates_simulated_meta_into_step_record_without_mutating_value()
{
    use crate::{
        activities::WorkerServices,
        connect::{ConnectClient, tests::MockConnect},
        control_plane::ControlPlaneClient,
        shadow::ShadowContext,
    };

    assert_eq!(
        CONNECT_SIMULATED_META_V1_PATCH,
        "flows-connect-simulated-meta-v1"
    );

    let input = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org_01", "flow_slug": "demo-flow", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();
    let server = MockConnect::start("org_01", "primary", "dev").await;
    let connect = ConnectClient::new(&server.endpoint.url, &server.endpoint.bearer);
    let activities = FlowActivities::new(
        &WorkerServices::default(),
        connect,
        None,
        ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
    );

    // 1. Ungoverned connect_tool returning `_meta: { simulated: true, mode: "demo" }`
    // preserves untouched `value` AND sets `body["simulated"] = true` in Step::record.
    let expected = json!({"orderId": "ord_42", "status": "refunded"});
    server.set_tool_result(Some(json!({
        "content": [],
        "structuredContent": expected,
        "_meta": {"simulated": true, "mode": "demo"}
    })));
    let demo_out = activities
        .run_invoke_tool_with_meta(
            ToolCall {
                org_id: "org_01".into(),
                connect_profile_slug: "primary".into(),
                tool: "echo".into(),
                schema_hash: MockConnect::pin(),
                args: json!({"orderId": "ord_42"}),
                idempotency_key: None,
                read_only: true,
                enforce_classification: Some(SideEffects::None),
                flow_slug: Some("demo-flow".into()),
                run_id: Some("r1".into()),
                step_id: Some("lookup_order".into()),
            },
            ShadowContext::default(),
        )
        .await
        .unwrap();
    assert!(demo_out.simulated);
    assert_eq!(demo_out.value, expected);
    assert!(demo_out.value.get("_meta").is_none());
    assert!(demo_out.value.get("simulated").is_none());

    let mut demo_step = Step::new(&input, "lookup_order", WorkflowCancellationToken::new());
    demo_step.set_simulated(demo_out.simulated);
    let demo_body = demo_step
        .build_record_body(
            "succeeded",
            "running",
            &demo_out.value,
            None,
            || true,
            || true,
        )
        .unwrap();
    assert_eq!(demo_body["simulated"], json!(true));
    assert_eq!(demo_body["output_json"], expected);

    // 2. Live ungoverned connect_tool call does NOT set `simulated: true` in Step::record.
    server.set_tool_result(Some(json!({
        "content": [],
        "structuredContent": expected
    })));
    let live_out = activities
        .run_invoke_tool_with_meta(
            ToolCall {
                org_id: "org_01".into(),
                connect_profile_slug: "primary".into(),
                tool: "echo".into(),
                schema_hash: MockConnect::pin(),
                args: json!({"orderId": "ord_42"}),
                idempotency_key: None,
                read_only: true,
                enforce_classification: Some(SideEffects::None),
                flow_slug: Some("demo-flow".into()),
                run_id: Some("r1".into()),
                step_id: Some("lookup_order_live".into()),
            },
            ShadowContext::default(),
        )
        .await
        .unwrap();
    assert!(!live_out.simulated);
    assert_eq!(live_out.value, expected);

    let mut live_step = Step::new(
        &input,
        "lookup_order_live",
        WorkflowCancellationToken::new(),
    );
    live_step.set_simulated(live_out.simulated);
    let live_body = live_step
        .build_record_body(
            "succeeded",
            "running",
            &live_out.value,
            None,
            || true,
            || true,
        )
        .unwrap();
    assert!(live_body.get("simulated").is_none());
    assert_eq!(live_body["live_attested"], json!(true));
    assert_eq!(live_body["output_json"], expected);
}

#[test]
fn step_live_attested_patch_preserves_192kib_three_record_batch_boundary() {
    assert_eq!(STEP_LIVE_ATTESTED_V1_PATCH, "step_live_attested_v1");
    assert_eq!(MAX_STEP_BATCH_BYTES, 196_608);

    let input = serde_json::from_value::<FlowRunInput>(json!({
        "org_id": "org_01", "flow_slug": "batch-boundary", "flow_version_id": "v1",
        "run_record_id": "r1", "definition": {}, "trigger_event": {}
    }))
    .unwrap();

    // Calibrate a single step record so its pre-patch serialized size is EXACTLY 65,526 bytes:
    // 3 * 65,526 = 196,578 <= 196,608 (1 local activity batch: [3]).
    // Adding `"live_attested":true` (+21 bytes/record) pushes each record to 65,547 bytes:
    // 3 * 65,547 = 196,641 > 196,608 (2 local activity batches: [2, 1]).
    let probe_step = Step::new(&input, "s1", WorkflowCancellationToken::new());
    let probe_body = probe_step
        .build_record_body(
            "succeeded",
            "running",
            &json!({"pad": ""}),
            None,
            || false,
            || false,
        )
        .unwrap();
    let probe_bytes = crate::workflow::data::json_size(&probe_body, MAX_STEP_BATCH_BYTES)
        .unwrap()
        .unwrap();
    let pad_len = 65_526usize
        .checked_sub(probe_bytes)
        .expect("probe step record must fit under 65,526 bytes");
    let padded_output = json!({"pad": "x".repeat(pad_len)});

    let plan_batches = |emit_live_attested: bool| -> (Vec<usize>, usize, Vec<Value>) {
        let mut batches = Vec::new();
        let mut buf_bytes = 0usize;
        let mut buf_count = 0usize;
        let mut total_bytes = 0usize;
        let mut bodies = Vec::new();
        for (idx, node_id) in ["s1", "s2", "s3"].into_iter().enumerate() {
            let run_status = if idx == 2 { "succeeded" } else { "running" };
            let step = Step::new(&input, node_id, WorkflowCancellationToken::new());
            let mut body = step
                .build_record_body(
                    "succeeded",
                    run_status,
                    &padded_output,
                    None,
                    || false,
                    || emit_live_attested,
                )
                .unwrap();
            // Keep run_status byte length identical across all 3 records ("running" = 7 bytes)
            // when measuring the exact 3 * 65,526 = 196,578 vs 196,641 byte boundary.
            if idx == 2 {
                body["run_status"] = json!("running");
            }
            let bytes = crate::workflow::data::json_size(&body, MAX_STEP_BATCH_BYTES)
                .unwrap()
                .unwrap_or(MAX_STEP_BATCH_BYTES);
            total_bytes += bytes;
            if buf_bytes + bytes > MAX_STEP_BATCH_BYTES {
                batches.push(buf_count);
                buf_bytes = 0;
                buf_count = 0;
            }
            buf_bytes += bytes;
            buf_count += 1;
            bodies.push(body);
        }
        if buf_count > 0 {
            batches.push(buf_count);
        }
        (batches, total_bytes, bodies)
    };

    let (pre_batches, pre_total, pre_bodies) = plan_batches(false);
    assert_eq!(
        pre_total, 196_578,
        "pre-patch 3 records must be exactly 196,578 bytes"
    );
    assert_eq!(
        pre_batches,
        vec![3],
        "pre-patch replay must stay in 1 batch [3]"
    );
    for body in &pre_bodies {
        assert!(body.get("live_attested").is_none());
    }

    let (post_batches, post_total, post_bodies) = plan_batches(true);
    assert_eq!(
        post_total, 196_641,
        "post-patch 3 records with live_attested (+21B each) must be exactly 196,641 bytes"
    );
    assert_eq!(
        post_batches,
        vec![2, 1],
        "post-patch records cross 196,608 and flush as [2, 1]"
    );
    for body in &post_bodies {
        assert_eq!(body["live_attested"], json!(true));
    }

    // Simulated steps must not invoke the live_attested patch gate and must never emit live_attested.
    let mut sim_step = Step::new(&input, "s_sim", WorkflowCancellationToken::new());
    sim_step.set_simulated(true);
    let mut live_patch_called = false;
    let sim_body = sim_step
        .build_record_body(
            "succeeded",
            "succeeded",
            &json!({"ok": true}),
            None,
            || false,
            || {
                live_patch_called = true;
                true
            },
        )
        .unwrap();
    assert!(!live_patch_called);
    assert_eq!(sim_body["simulated"], json!(true));
    assert!(sim_body.get("live_attested").is_none());

    // Default worker keeps unreleased 0b082ad0 drain mode disabled; explicit toggle works and resets cleanly.
    assert!(!crate::workflow::FlowRun::drain_unpatched_0b082ad0_live_attested());
    crate::workflow::FlowRun::set_drain_unpatched_0b082ad0_live_attested(true);
    assert!(crate::workflow::FlowRun::drain_unpatched_0b082ad0_live_attested());
    crate::workflow::FlowRun::set_drain_unpatched_0b082ad0_live_attested(false);
    assert!(!crate::workflow::FlowRun::drain_unpatched_0b082ad0_live_attested());
}

#[test]
fn idempotency_key_ecma_whitespace_parity_and_patch_gating() {
    let make_node = |key: Value| -> NodeSpec {
        serde_json::from_value(json!({
            "id": "capture",
            "type": "connect_tool",
            "tool": "shopify_capture_payment",
            "schemaHash": format!("sha256:{}", "a".repeat(64)),
            "sideEffects": "non_idempotent",
            "idempotencyKey": key,
            "args": {}
        }))
        .unwrap()
    };

    // 1. Normal ASCII keys never invoke the patch gate closure (zero patch markers on normal histories).
    let ascii_node = make_node(json!({ "$expr": "trigger.id" }));
    let mut patch_checked = false;
    let ascii_res = idempotency_key_with_ecma(
        &ascii_node,
        &json!({ "trigger": { "id": "tx-123" } }),
        || {
            patch_checked = true;
            true
        },
    );
    assert_eq!(ascii_res, Ok(Some("tx-123".to_owned())));
    assert!(
        !patch_checked,
        "normal ASCII key must not consult ECMA whitespace patch"
    );

    // 2. U+FEFF (BOM): rejected when patched, preserved when unpatched (replay compat).
    let expr_node = make_node(json!({ "$expr": "trigger.id" }));
    let bom_data = json!({ "trigger": { "id": "\u{FEFF}" } });
    assert_eq!(
        idempotency_key_with_ecma(&expr_node, &bom_data, || true),
        Err("MISSING_IDEMPOTENCY_KEY")
    );
    assert_eq!(
        idempotency_key_with_ecma(&expr_node, &bom_data, || false),
        Ok(Some("\u{FEFF}".to_owned()))
    );
    let literal_bom = make_node(json!("\u{FEFF}"));
    assert_eq!(
        idempotency_key_with_ecma(&literal_bom, &json!({}), || true),
        Err("MISSING_IDEMPOTENCY_KEY")
    );
    assert_eq!(
        idempotency_key_with_ecma(&literal_bom, &json!({}), || false),
        Ok(Some("\u{FEFF}".to_owned()))
    );

    // 3. U+0085 (NEL): accepted when patched, rejected when unpatched (replay compat).
    let nel_data = json!({ "trigger": { "id": "\u{0085}" } });
    assert_eq!(
        idempotency_key_with_ecma(&expr_node, &nel_data, || true),
        Ok(Some("\u{0085}".to_owned()))
    );
    assert_eq!(
        idempotency_key_with_ecma(&expr_node, &nel_data, || false),
        Err("MISSING_IDEMPOTENCY_KEY")
    );
    let literal_nel = make_node(json!("\u{0085}"));
    assert_eq!(
        idempotency_key_with_ecma(&literal_nel, &json!({}), || true),
        Ok(Some("\u{0085}".to_owned()))
    );
    assert_eq!(
        idempotency_key_with_ecma(&literal_nel, &json!({}), || false),
        Err("MISSING_IDEMPOTENCY_KEY")
    );
}
