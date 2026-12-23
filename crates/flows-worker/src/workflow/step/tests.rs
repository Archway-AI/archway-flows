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
        step.decode_activity_error(&err, false, false),
        "ACTIVITY_FAILED"
    );
    assert_eq!(step.receipt_id, None);
    // Patched local activity decoding extracts exact error code and receipt id.
    assert_eq!(
        step.decode_activity_error(&err, true, false),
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
    assert_eq!(step.activity_error(err), "SECRET_RESOLUTION_UNAVAILABLE");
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
        step.activity_error(err),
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
        step.decode_activity_error(&err, true, false),
        "ACTIVITY_FAILED"
    );
    assert_eq!(step.decode_activity_error(&err, false, true), "TIMEOUT");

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
