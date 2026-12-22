use super::*;
use flows_kernel::ir::FlowDefinitionV1;

fn tool(kind: &str) -> Value {
    json!({"id":"call", "type":kind, "tool":"getOrder",
           "schemaHash":format!("sha256:{}", "a".repeat(64))})
}

fn prepare(spec: &Value, data: &Value) -> StepResult<ToolCall> {
    let node: NodeSpec = serde_json::from_value(spec.clone()).unwrap();
    let graph = Graph::new("start", std::slice::from_ref(&node), &[], "primary")?;
    prepare_call(&node, data, "org", &graph).map(|(call, _)| call)
}

#[test]
fn schema_cache_requires_an_explicit_unkeyed_read() {
    for kind in ["connect_tool", "query", "refresh_entity"] {
        let mut spec = tool(kind);
        assert!(!prepare(&spec, &Value::Null).unwrap().read_only);
        spec["sideEffects"] = json!("none");
        assert!(prepare(&spec, &Value::Null).unwrap().read_only);
        spec["idempotencyKey"] = json!("key");
        assert!(!prepare(&spec, &Value::Null).unwrap().read_only);
    }
    let mut spec = tool("connect_tool");
    spec["sideEffects"] = json!("idempotent");
    assert!(!prepare(&spec, &Value::Null).unwrap().read_only);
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
    let (_, reference) = prepare_call(&node, &data, "org", &graph).unwrap();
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
        prepare_call(node, &data, "org", &graph).err(),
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
    assert_eq!(step.decode_activity_error(&err, false), "ACTIVITY_FAILED");
    assert_eq!(step.receipt_id, None);
    // Patched local activity decoding extracts exact error code and receipt id.
    assert_eq!(
        step.decode_activity_error(&err, true),
        "SANDBOX_OUT_OF_FUEL"
    );
    assert_eq!(step.receipt_id.as_deref(), Some("rcpt_local_1"));
}
