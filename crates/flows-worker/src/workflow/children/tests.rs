use super::super::actions::action_ids;
use super::super::step::GOVERNED_TERMINAL;
use super::*;
use temporalio_sdk::{WorkflowCancellationToken, WorkflowIdReusePolicy};

fn run_input() -> FlowRunInput {
    serde_json::from_value(json!({
        "org_id":"org","flow_slug":"parent","flow_version_id":"v1","run_record_id":"run",
        "definition":null,"trigger_event":null
    }))
    .unwrap()
}

#[test]
fn item_limit_applies_after_expression_evaluation() {
    let config = json!({"items":{"$expr":"trigger.items"}});
    for count in [10_000, 10_001] {
        let data = json!({"trigger":{"items":vec![0;count]}});
        let result = loop_items(config.as_object().unwrap(), &data).map(|items| items.len());
        assert_eq!(
            result,
            if count == 10_000 {
                Ok(count)
            } else {
                Err("INVALID_FOREACH")
            }
        );
    }
}

#[test]
fn inline_and_catalog_subflows_must_use_the_parent_profile() {
    for profile in ["store", "other"] {
        let mut run = run_input();
        let definition = json!({"slug":"child","tenant":{"connectProfileSlug":profile}});
        run.subflows.insert("child:v1".into(), definition.clone());
        for node in [
            json!({"flowSlug":"child","flowVersionId":"v1"}),
            json!({"definition":definition,"flowVersionId":"v1"}),
        ] {
            let mut step = Step::new(&run, "child", WorkflowCancellationToken::new());
            let result = subflow_input(
                "store",
                node.as_object().unwrap(),
                &Value::Null,
                &mut step,
                false,
                None,
            );
            assert_eq!(
                result.map(|(input, _)| input.definition),
                if profile == "store" {
                    Ok(definition.clone())
                } else {
                    Err("TENANT_MISMATCH")
                }
            );
        }
    }
}

#[test]
fn inline_definitions_still_require_a_version() {
    let run = run_input();
    for version in [None, Some(""), Some("   ")] {
        let mut node =
            json!({"definition":{"slug":"child","tenant":{"connectProfileSlug":"store"}}});
        if let Some(version) = version {
            node["flowVersionId"] = json!(version);
        }
        let mut step = Step::new(&run, "child", WorkflowCancellationToken::new());
        assert_eq!(
            subflow_input(
                "store",
                node.as_object().unwrap(),
                &Value::Null,
                &mut step,
                false,
                None,
            )
            .err(),
            Some("INVALID_DEFINITION")
        );
    }
}

#[test]
fn abandoned_children_are_detached_from_parent_cancellation_unless_consent_tracked() {
    let parent = WorkflowCancellationToken::new();
    let background = child_options("background".into(), &parent, false, false);
    let consent_tracked = child_options("consent".into(), &parent, false, true);
    let blocking = child_options("blocking".into(), &parent, true, false);
    parent.cancel();
    assert_eq!(background.parent_close_policy, ParentClosePolicy::Abandon);
    assert!(!background.cancellation_token.unwrap().is_cancelled());
    assert_eq!(
        consent_tracked.parent_close_policy,
        ParentClosePolicy::Abandon
    );
    assert!(consent_tracked.cancellation_token.unwrap().is_cancelled());
    assert!(blocking.cancellation_token.unwrap().is_cancelled());
}

#[test]
fn all_child_ids_reject_reuse() {
    for wait in [true, false] {
        let opts = child_options("id".into(), &WorkflowCancellationToken::new(), wait, false);
        assert_eq!(opts.id_reuse_policy, WorkflowIdReusePolicy::RejectDuplicate);
    }
}

fn loop_body() -> Body {
    serde_json::from_value(json!({
        "entry":"each","edges":[],"nodes":[
            {"id":"flag","type":"branch","condition":{"op":"eq","path":"steps.enabled.output","value":true}},
            {"id":"nested","type":"for_each","items":[1],"body":[
                {"id":"read","type":"transform","output":{"$expr":"coalesce(steps.parent.output, loop.item)"}}
            ]}
        ]
    })).unwrap()
}

#[test]
fn batch_context_keeps_filter_and_nested_template_dependencies_only() {
    let data = json!({
        "trigger":{"id":1},"vars":{"currency":"USD"},"loop":{"item":"outer"},
        "steps":{"enabled":{"output":true},"parent":{"output":2},"unused":{"output":3}}
    });
    assert_eq!(
        loop_body().context(&data).unwrap(),
        json!({
            "trigger":{"id":1},"vars":{"currency":"USD"},
            "steps":{"enabled":{"output":true},"parent":{"output":2}}
        })
    );
}

#[test]
fn batch_size_counts_the_entire_serialized_input_in_bytes() {
    let body = loop_body();
    let run = run_input();
    let context = json!({"trigger":"店","vars":{},"steps":{}});
    let build = |item| {
        BatchInput::new(
            &run,
            "store",
            &body,
            &context,
            42,
            Value::Array(vec![item]),
            BatchInherit {
                cancel: false,
                person: None,
                inline_js: false,
                strict_http: false,
                trigger_identity: None,
                ..BatchInherit::default()
            },
        )
    };
    let inherited = BatchInput::new(
        &run,
        "store",
        &body,
        &context,
        0,
        Value::Array(vec![]),
        BatchInherit {
            cancel: true,
            person: Some("person-batch".into()),
            inline_js: true,
            strict_http: true,
            trigger_identity: None,
            ..BatchInherit::default()
        },
    )
    .unwrap();
    assert_eq!(inherited.run.cancel_on_withdrawal, Some(true));
    assert_eq!(inherited.run.person_key.as_deref(), Some("person-batch"));
    assert_eq!(inherited.run.inline_js_code, Some(true));
    assert_eq!(inherited.run.strict_http_v1, Some(true));
    let legacy_batch = build(json!("")).unwrap();
    assert_eq!(legacy_batch.run.cancel_on_withdrawal, None);
    assert_eq!(legacy_batch.run.inline_js_code, None);
    assert_eq!(legacy_batch.run.strict_http_v1, None);
    assert_eq!(legacy_batch.run.trigger_identity, None);
    assert!(
        !serde_json::to_string(&legacy_batch)
            .unwrap()
            .contains("inline_js_code")
    );
    assert!(
        !serde_json::to_string(&legacy_batch)
            .unwrap()
            .contains("strict_http_v1")
    );
    assert!(
        !serde_json::to_string(&legacy_batch)
            .unwrap()
            .contains("trigger_identity")
    );
    let base = serde_json::to_vec(&build(json!("")).unwrap())
        .unwrap()
        .len();
    let room = 1_048_576 - base;
    let at_limit = build(json!("x".repeat(room))).unwrap();
    assert_eq!(serde_json::to_vec(&at_limit).unwrap().len(), 1_048_576);
    assert_eq!(
        build(json!("x".repeat(room + 1))).err(),
        Some("PAYLOAD_TOO_LARGE")
    );
}

#[test]
fn child_ids_include_item_and_nested_branch_scopes() {
    let parent = "root:each:batch:2";
    for index in [4, 5] {
        let item = ChildScope::item(index);
        assert_eq!(
            item.id(parent, "launch", "subflow"),
            format!("root:each:batch:2:launch:{index}:subflow")
        );
        let branch = item.branch("fork", "a:b").branch("nested", "c");
        assert_eq!(
            branch.id(parent, "inner", "batch:0"),
            format!("root:each:batch:2:inner:{index}:branch:fork:a%3Ab:branch:nested:c:batch:0")
        );
        assert_ne!(
            branch.id(parent, "launch", "subflow"),
            item.branch("fork", "a%3Ab")
                .branch("nested", "c")
                .id(parent, "launch", "subflow")
        );
    }
}

#[test]
fn a_subflow_definition_has_its_own_step_namespace() {
    let body: Body = serde_json::from_value(json!({
        "entry":"each", "edges":[], "nodes":[
            {"id":"launch","type":"subflow","flowVersionId":"v1","input":{"$expr":"steps.keep.output"},
             "definition":{"nodes":[
                 {"id":"local","type":"noop"},
                 {"id":"finish","type":"transform","output":{"$expr":"steps.local.output"}}
             ]}}
        ]
    })).unwrap();
    let data = json!({"trigger":{},"vars":{},"steps":{"local":{"output":1},"keep":{"output":2}}});
    assert_eq!(
        body.context(&data).unwrap()["steps"],
        json!({"keep":{"output":2}})
    );
}

#[test]
fn nested_loops_distinguish_subflow_nodes_from_input_data() {
    let nodes = json!([{
        "id":"launch","type":"subflow","flowVersionId":"v1",
        "input":{"type":"subflow","definition":{"$expr":"steps.keep.output"}},
        "definition":{"nodes":[
            {"id":"flag","type":"branch","condition":{"op":"eq","path":"steps.local.output","value":true}}
        ]}
    }]);
    let data = json!({"steps":{"local":{"output":1},"keep":{"output":2}}});
    for nested in [json!({"nodes":nodes}), nodes] {
        let body: Body = serde_json::from_value(json!({
            "entry":"each","edges":[],"nodes":[
                {"id":"nested","type":"for_each","items":[1],"body":nested}
            ]
        }))
        .unwrap();
        assert_eq!(
            body.context(&data).unwrap()["steps"],
            json!({"keep":{"output":2}})
        );
    }
}

#[test]
fn strict_subflow_preserves_trigger_identity_provenance_for_missing_null_and_blank_loop_ids() {
    let mut run = run_input();
    let child_def = json!({"slug": "child", "tenant": {"connectProfileSlug": "store"}});
    run.subflows.insert("child:v1".into(), child_def.clone());
    let child_post: NodeSpec = serde_json::from_value(json!({
        "id": "c_post",
        "type": "http_request",
        "method": "POST",
        "url": "https://api.example.test/items",
        "sideEffects": "non_idempotent",
        "idempotencyKey": {"$expr": "concat('sub:', trigger.itemId)"}
    }))
    .unwrap();

    for node in [
        json!({
            "flowSlug": "child",
            "flowVersionId": "v1",
            "input": {"itemId": {"$expr": "concat('item:', loop.item.id)"}}
        }),
        json!({
            "definition": child_def,
            "flowVersionId": "v1",
            "input": {"itemId": {"$expr": "concat('item:', loop.item.id)"}}
        }),
    ] {
        for (bad_item, expected_item_id) in [
            (json!({}), "item:"),
            (json!({"id": null}), "item:"),
            (json!({"id": ""}), "item:"),
            (json!({"id": "   "}), "item:   "),
        ] {
            let parent_data = json!({"loop": {"item": bad_item, "index": 0}});
            let mut step = Step::new(&run, "call", WorkflowCancellationToken::new());
            let (child_input, _) = subflow_input(
                "store",
                node.as_object().unwrap(),
                &parent_data,
                &mut step,
                true,
                None,
            )
            .unwrap();
            assert_eq!(
                child_input.trigger_event,
                json!({"itemId": expected_item_id})
            );
            let child_data = json!({"trigger": child_input.trigger_event, "steps": {}, "vars": {}});
            assert_eq!(
                crate::workflow::http::prepare_request_with_identity(
                    "org",
                    "store",
                    true,
                    child_input.trigger_identity.as_ref(),
                    &child_post,
                    &child_data,
                )
                .err(),
                Some("MISSING_IDEMPOTENCY_KEY")
            );
        }

        let ok_data = json!({"loop": {"item": {"id": "ord-99"}, "index": 0}});
        let mut step = Step::new(&run, "call", WorkflowCancellationToken::new());
        let (child_input, _) = subflow_input(
            "store",
            node.as_object().unwrap(),
            &ok_data,
            &mut step,
            true,
            None,
        )
        .unwrap();
        let child_data = json!({"trigger": child_input.trigger_event, "steps": {}, "vars": {}});
        let req = crate::workflow::http::prepare_request_with_identity(
            "org",
            "store",
            true,
            child_input.trigger_identity.as_ref(),
            &child_post,
            &child_data,
        )
        .unwrap();
        assert_eq!(json!(req.headers)["idempotency-key"], "sub:item:ord-99");
    }

    // Subflow passing rows: [{"id": {"$expr": "concat('item:', loop.item.id)"}}] into child for_each
    let nested_post: NodeSpec = serde_json::from_value(json!({
        "id": "nested_post",
        "type": "http_request",
        "method": "POST",
        "url": "https://api.example.test/rows",
        "sideEffects": "non_idempotent",
        "idempotencyKey": {"$expr": "loop.item.id"}
    }))
    .unwrap();
    let rows_node = json!({
        "flowSlug": "child",
        "flowVersionId": "v1",
        "input": {
            "rows": [
                {"id": {"$expr": "concat('item:', loop.item.id)"}}
            ]
        }
    });
    let items_spec = json!({"$expr": "trigger.rows"});
    for bad_item in [
        json!({}),
        json!({"id": null}),
        json!({"id": ""}),
        json!({"id": "   "}),
    ] {
        let outer_data = json!({"loop": {"item": bad_item, "index": 0}});
        let mut step = Step::new(&run, "call_rows", WorkflowCancellationToken::new());
        let (child_input, _) = subflow_input(
            "store",
            rows_node.as_object().unwrap(),
            &outer_data,
            &mut step,
            true,
            None,
        )
        .unwrap();
        let child_data = json!({"trigger": child_input.trigger_event, "steps": {}, "vars": {}});
        let batch_ti = collect_for_each_trigger_identity(
            Some(&items_spec),
            &child_data,
            child_input.trigger_identity.as_ref(),
        );
        let row_item = child_data["trigger"]["rows"][0].clone();
        let iter_data = json!({
            "trigger": child_data["trigger"],
            "steps": {},
            "vars": {},
            "loop": {"item": row_item, "index": 0}
        });
        assert_eq!(
            crate::workflow::http::prepare_request_with_identity(
                "org",
                "store",
                true,
                batch_ti.as_ref(),
                &nested_post,
                &iter_data,
            )
            .err(),
            Some("MISSING_IDEMPOTENCY_KEY")
        );
    }

    let valid_outer = json!({"loop": {"item": {"id": "row-77"}, "index": 0}});
    let mut step = Step::new(&run, "call_rows", WorkflowCancellationToken::new());
    let (ok_child, _) = subflow_input(
        "store",
        rows_node.as_object().unwrap(),
        &valid_outer,
        &mut step,
        true,
        None,
    )
    .unwrap();
    let ok_child_data = json!({"trigger": ok_child.trigger_event, "steps": {}, "vars": {}});
    let ok_batch_ti = collect_for_each_trigger_identity(
        Some(&items_spec),
        &ok_child_data,
        ok_child.trigger_identity.as_ref(),
    );
    let ok_iter_data = json!({
        "trigger": ok_child_data["trigger"],
        "steps": {},
        "vars": {},
        "loop": {"item": ok_child_data["trigger"]["rows"][0], "index": 0}
    });
    let ok_req = crate::workflow::http::prepare_request_with_identity(
        "org",
        "store",
        true,
        ok_batch_ti.as_ref(),
        &nested_post,
        &ok_iter_data,
    )
    .unwrap();
    assert_eq!(json!(ok_req.headers)["idempotency-key"], "item:row-77");

    // Heterogeneous inline array (1 dynamic element + 2 fixed literal elements) is rejected directly and when forwarded to a child subflow
    let mixed_items = json!([
        {"id": {"$expr": "trigger.id"}},
        {"id": "fixed"},
        {"id": "fixed"}
    ]);
    let mixed_root = json!({"trigger": {"id": "evt-1"}, "steps": {}, "vars": {}});
    let mixed_ti = collect_for_each_trigger_identity(Some(&mixed_items), &mixed_root, None);
    let mixed_iter = json!({
        "trigger": {"id": "evt-1"},
        "steps": {},
        "vars": {},
        "loop": {"item": {"id": "fixed"}, "index": 1}
    });
    assert_eq!(
        crate::workflow::http::prepare_request_with_identity(
            "org",
            "store",
            true,
            mixed_ti.as_ref(),
            &nested_post,
            &mixed_iter,
        )
        .err(),
        Some("MISSING_IDEMPOTENCY_KEY")
    );
    let child_post: NodeSpec = serde_json::from_value(json!({
        "id": "child_post",
        "type": "http_request",
        "method": "POST",
        "url": "https://api.example.test/child",
        "sideEffects": "non_idempotent",
        "idempotencyKey": {"$expr": "trigger.row.id"}
    }))
    .unwrap();
    let fwd_cfg: Config = serde_json::from_value(json!({
        "flowSlug": "child-sub",
        "flowVersionId": "v1",
        "input": {"row": {"$expr": "loop.item"}},
        "definition": child_def
    }))
    .unwrap();
    let mut fwd_step = Step::new(&run, "fwd", WorkflowCancellationToken::new());
    let (fwd_child, _) = subflow_input(
        "store",
        &fwd_cfg,
        &mixed_iter,
        &mut fwd_step,
        true,
        mixed_ti.as_ref(),
    )
    .unwrap();
    assert_eq!(
        crate::workflow::http::prepare_request_with_identity(
            "org",
            "store",
            true,
            fwd_child.trigger_identity.as_ref(),
            &child_post,
            &json!({"trigger": fwd_child.trigger_event, "steps": {}, "vars": {}}),
        )
        .err(),
        Some("MISSING_IDEMPOTENCY_KEY")
    );
}

async fn persist(store: &flows_data::InMemoryBlobStore, output: ChildOutput) -> Value {
    match output {
        ChildOutput::Inline(value) => value,
        ChildOutput::Store(request) => request.execute(store, usize::MAX).await.unwrap(),
    }
}

#[tokio::test]
async fn for_each_externalizes_combined_results_and_preserves_order() {
    let store = flows_data::InMemoryBlobStore::new();
    let first = json!("é".repeat(17_000));
    let second = json!("x".repeat(32_000));
    let batches = vec![json!([first]), json!([second])];
    let output = ChildOutput::for_each("org", batches).unwrap();
    let reference = persist(&store, output).await;
    assert!(reference.get("$blobRef").is_some());
    assert!(serde_json::to_vec(&reference).unwrap().len() < 256);
    let hydrated = flows_data::hydrate_if_ref(&store, "org", reference)
        .await
        .unwrap();
    assert_eq!(
        hydrated,
        json!({"count":2,"batchCount":2,"results":[first,second]})
    );
}

#[tokio::test]
async fn awaited_subflow_uses_the_encoded_byte_boundary() {
    let store = flows_data::InMemoryBlobStore::new();
    for bytes in [65_536, 65_537] {
        let value = json!("x".repeat(bytes - 2));
        let output =
            ChildOutput::subflow("org", json!({"status":"succeeded","output":value})).unwrap();
        let result = persist(&store, output).await;
        if bytes == 65_536 {
            assert_eq!(result, value);
        } else {
            assert_eq!(result["$blobRef"]["bytes"], bytes);
            assert!(serde_json::to_vec(&result).unwrap().len() < 256);
            assert_eq!(
                flows_data::hydrate_if_ref(&store, "org", result)
                    .await
                    .unwrap(),
                value
            );
        }
    }
}

#[tokio::test]
async fn a_batch_over_two_mib_crosses_both_workflow_boundaries_by_reference() {
    let store = flows_data::InMemoryBlobStore::new();
    let items = vec![json!("x".repeat(50_000)); 50];
    let batch = ChildOutput::new("org", Value::Array(items.clone())).unwrap();
    let reference = persist(&store, batch).await;
    assert!(reference.get("$blobRef").is_some());
    assert!(serde_json::to_vec(&reference).unwrap().len() < 256);
    let output = ChildOutput::for_each("org", vec![reference, json!(["end"])]).unwrap();
    let result = persist(&store, output).await;
    assert!(result.get("$blobRef").is_some());
    assert!(serde_json::to_vec(&result).unwrap().len() < 256);
    let hydrated = flows_data::hydrate_if_ref(&store, "org", result)
        .await
        .unwrap();
    assert_eq!(hydrated["count"], 51);
    assert_eq!(hydrated["batchCount"], 2);
    assert_eq!(&hydrated["results"].as_array().unwrap()[..50], &items[..]);
    assert_eq!(hydrated["results"][50], "end");
}

fn failed_child(code: &str) -> Failure {
    use temporalio_common::protos::temporal::api::failure::v1::{
        ApplicationFailureInfo, ChildWorkflowExecutionFailureInfo, failure::FailureInfo,
    };
    let step = Failure {
        message: code.into(),
        failure_info: Some(FailureInfo::ApplicationFailureInfo(
            ApplicationFailureInfo {
                non_retryable: true,
                ..Default::default()
            },
        )),
        ..Default::default()
    };
    let batch = Failure {
        message: "Child Workflow execution failed".into(),
        cause: Some(Box::new(step)),
        failure_info: Some(FailureInfo::ChildWorkflowExecutionFailureInfo(
            ChildWorkflowExecutionFailureInfo::default(),
        )),
        ..Default::default()
    };
    Failure {
        message: "Child Workflow execution failed".into(),
        cause: Some(Box::new(batch)),
        failure_info: Some(FailureInfo::ChildWorkflowExecutionFailureInfo(
            ChildWorkflowExecutionFailureInfo::default(),
        )),
        ..Default::default()
    }
}

fn surfaced_code(code: &str, patched: bool) -> &'static str {
    child_failure(Some(&failed_child(code)), || patched).code
}

fn enclosing(kind: Value, strategy: &str) -> NodeSpec {
    let mut spec = kind;
    spec["id"] = json!("each");
    spec["onError"] = json!({"strategy":strategy});
    serde_json::from_value(spec).unwrap()
}

#[test]
fn a_post_mutation_loop_failure_inside_a_for_each_fails_the_enclosing_loop_closed() {
    use super::super::graph::recovery_port;
    for patched in [true, false] {
        let surfaced = surfaced_code(PARTIAL_FAILURE, patched);
        assert_eq!(surfaced, "GOVERNED_MUTATION_PARTIAL_FAILURE");
        for strategy in ["continue", "route"] {
            for kind in [
                json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
                json!({"type":"subflow","flowSlug":"child","version":"v1"}),
            ] {
                let node = enclosing(kind, strategy);
                assert!(recovery_port(&node, "CHILD_WORKFLOW_FAILED", || true).is_some());
                assert_eq!(recovery_port(&node, surfaced, || true), None, "{strategy}");
            }
        }
    }
}

#[test]
fn terminal_governed_child_failures_keep_their_code_across_the_child_boundary() {
    use super::super::graph::recovery_port;
    let node = enclosing(
        json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
        "continue",
    );
    for code in GOVERNED_TERMINAL
        .into_iter()
        .chain(["GOVERNED_OUTCOME_UNKNOWN", "LEDGER_COMPLETION_UNCONFIRMED"])
    {
        let surfaced = surfaced_code(code, true);
        assert_eq!(surfaced, code);
        assert_eq!(recovery_port(&node, surfaced, || true), None, "{code}");
    }
    for code in GOVERNED_TERMINAL {
        assert_eq!(
            surfaced_code(code, false),
            "CHILD_WORKFLOW_FAILED",
            "{code} stays flattened for histories recorded before the patch"
        );
    }
    assert_eq!(
        surfaced_code("AGENT_TOOL_ERROR", true),
        "CHILD_WORKFLOW_FAILED"
    );
    assert_eq!(
        recovery_port(&node, "CHILD_WORKFLOW_FAILED", || true),
        Some("after_loop")
    );
}

#[test]
fn agent_loop_integrity_failures_cross_the_child_boundary_verbatim() {
    use super::super::graph::recovery_port;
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
        assert_eq!(surfaced_code(code, true), code);
        assert_eq!(
            surfaced_code(code, false),
            "CHILD_WORKFLOW_FAILED",
            "{code} stays flattened for histories recorded before the patch"
        );
        for strategy in ["continue", "route"] {
            for kind in [
                json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
                json!({"type":"subflow","flowSlug":"child","version":"v1"}),
            ] {
                let node = enclosing(kind, strategy);
                assert_eq!(
                    recovery_port(&node, code, || true),
                    None,
                    "{strategy} {code}"
                );
            }
        }
    }
    for ordinary in [
        "HTTP_ERROR",
        "AGENT_TOOL_ERROR",
        "AGENT_LOOP_TIMEOUT_EXCEEDED",
    ] {
        assert!(!is_terminal_error_code(ordinary), "{ordinary}");
        assert_eq!(surfaced_code(ordinary, true), "CHILD_WORKFLOW_FAILED");
    }
}

fn batch_result(code: &str) -> Result<Value, ChildFailure> {
    Err(child_failure(Some(&failed_child(code)), || true))
}

#[test]
fn a_wave_reports_a_terminal_batch_failure_ahead_of_an_earlier_ordinary_one() {
    for terminal in [
        "GOVERNED_MUTATION_PARTIAL_FAILURE",
        "AGENT_LOOP_RECEIPT_INVALID",
        "AGENT_TRANSCRIPT_MISMATCH",
        "WARRANT_EXPIRED",
    ] {
        let wave = [
            batch_result("HTTP_ERROR"),
            batch_result(terminal),
            Ok(json!([1])),
        ];
        assert_eq!(wave[0].as_ref().unwrap_err().code, "CHILD_WORKFLOW_FAILED");
        assert_eq!(wave_failure(&wave).unwrap().code, terminal);
    }
    let first_terminal_in_batch_order = [
        batch_result("HTTP_ERROR"),
        batch_result("AGENT_LOOP_RECEIPT_INVALID"),
        batch_result("WARRANT_EXPIRED"),
    ];
    assert_eq!(
        wave_failure(&first_terminal_in_batch_order).unwrap().code,
        "AGENT_LOOP_RECEIPT_INVALID"
    );
    let unresolved_ledger_state_outranks_batch_order = [
        batch_result("AGENT_LOOP_RECEIPT_INVALID"),
        batch_result("GOVERNED_MUTATION_PARTIAL_FAILURE"),
        batch_result("GOVERNED_OUTCOME_UNKNOWN"),
        batch_result("LEDGER_COMPLETION_UNCONFIRMED"),
    ];
    assert_eq!(
        wave_failure(&unresolved_ledger_state_outranks_batch_order)
            .unwrap()
            .code,
        "LEDGER_COMPLETION_UNCONFIRMED"
    );
    let terminal_outranks_cancellation = [
        Err(ChildFailure::bare("CANCELLED")),
        batch_result("DUPLICATE_IDEMPOTENCY_KEY"),
        batch_result("AGENT_TRANSCRIPT_MISMATCH"),
    ];
    assert_eq!(
        wave_failure(&terminal_outranks_cancellation).unwrap().code,
        "AGENT_TRANSCRIPT_MISMATCH"
    );
    let ordinary = [
        Ok(json!([1])),
        batch_result("HTTP_ERROR"),
        Err(ChildFailure::bare("CANCELLED")),
    ];
    assert_eq!(wave_failure(&ordinary).unwrap().code, "CANCELLED");
    let recoverable = [Ok(json!([1])), batch_result("HTTP_ERROR")];
    assert_eq!(
        wave_failure(&recoverable).unwrap().code,
        "CHILD_WORKFLOW_FAILED"
    );
    assert_eq!(wave_failure(&[Ok(json!([1])), Ok(json!([2]))]), None);
}

fn evidenced_child(code: &'static str, evidence: FailureEvidence) -> Failure {
    use temporalio_common::{
        data_converters::{DataConverter, SerializationContextData},
        error::OutgoingError,
        protos::temporal::api::failure::v1::ChildWorkflowExecutionFailureInfo,
    };
    use temporalio_sdk::WorkflowTermination;
    let WorkflowTermination::Failed(failed) = evidenced_termination(code, Some(evidence), None)
    else {
        panic!("expected a failed batch child");
    };
    let encoded = DataConverter::default().to_failure(
        &SerializationContextData::None,
        OutgoingError::Workflow(failed),
    );
    Failure {
        message: "Child Workflow execution failed".into(),
        cause: Some(Box::new(encoded)),
        failure_info: Some(FailureInfo::ChildWorkflowExecutionFailureInfo(
            ChildWorkflowExecutionFailureInfo::default(),
        )),
        ..Default::default()
    }
}

fn settled_evidence(run: &FlowRunInput) -> FailureEvidence {
    use crate::activities::CompleteActionResult;
    let mut child_step = Step::new(run, "refund", WorkflowCancellationToken::new());
    child_step.completed_action_ids = action_ids(["act_1"]);
    let code = child_step.settle(
        vec![
            (
                "act_2".into(),
                Some(CompleteActionResult {
                    action_id: "act_2".into(),
                    status: "failed".into(),
                    receipt_id: "rcpt_2".into(),
                }),
            ),
            ("act_3".into(), None),
        ],
        "AGENT_TOOL_ERROR",
    );
    assert_eq!(code, "LEDGER_COMPLETION_UNCONFIRMED");
    let mut partial = Step::new(run, "refund", WorkflowCancellationToken::new());
    partial.completed_action_ids = action_ids(["act_1"]);
    assert_eq!(
        partial.settle(Vec::new(), "AGENT_TOOL_ERROR"),
        PARTIAL_FAILURE
    );
    let mut evidence = partial.failure_evidence().unwrap();
    evidence.merge(child_step.failure_evidence().unwrap());
    evidence
}

#[test]
fn a_failed_batch_child_hands_its_mutation_evidence_to_the_parent_for_each_step() {
    let run = run_input();
    let evidence = settled_evidence(&run);
    let failure = evidenced_child(PARTIAL_FAILURE, evidence.clone());
    for patched in [true, false] {
        let surfaced = child_failure(Some(&failure), || patched);
        assert_eq!(surfaced.code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
        assert_eq!(surfaced.evidence.as_deref(), Some(&evidence));
    }
    let wave = [
        batch_result("HTTP_ERROR"),
        Err(child_failure(Some(&failure), || true)),
        Ok(json!([1])),
    ];
    let mut parent = Step::new(&run, "each", WorkflowCancellationToken::new());
    let code = parent.fail_from_child(wave_failure(&wave).unwrap());
    assert_eq!(code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
    assert_eq!(
        parent.recorded_output(&Value::Null),
        Some(json!({
            "output":null,
            "compensations":[
                {"actionId":"act_2","receiptId":"rcpt_2","status":"failed"},
                {"actionId":"act_3","receiptId":null,"status":"unconfirmed"}
            ],
            "completedActionIds":["act_1"],
            "cause":"AGENT_TOOL_ERROR"
        }))
    );
    let node = enclosing(
        json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
        "continue",
    );
    assert_eq!(
        super::super::graph::step_recovery_port(&node, &parent, code, || true),
        None
    );
}

#[test]
fn every_failed_batch_in_a_wave_contributes_its_evidence_exactly_once() {
    let run = run_input();
    let first = FailureEvidence {
        completed_action_ids: action_ids(["act_1"]),
        compensations: Default::default(),
        cause: Some("AGENT_MODEL_ERROR".into()),
    };
    let second = settled_evidence(&run);
    let wave = [
        Err(child_failure(
            Some(&evidenced_child(PARTIAL_FAILURE, first)),
            || true,
        )),
        Err(child_failure(
            Some(&evidenced_child("LEDGER_COMPLETION_UNCONFIRMED", second)),
            || true,
        )),
    ];
    let failure = wave_failure(&wave).unwrap();
    assert_eq!(failure.code, "LEDGER_COMPLETION_UNCONFIRMED");
    let merged = failure.evidence.unwrap();
    assert_eq!(merged.completed_action_ids, ["act_1"]);
    assert_eq!(merged.compensations.records().len(), 2);
    assert_eq!(merged.cause.as_deref(), Some("AGENT_MODEL_ERROR"));
}

#[test]
fn only_terminal_child_failures_carry_evidence_across_the_boundary() {
    use temporalio_sdk::WorkflowTermination;
    let run = run_input();
    let evidence = settled_evidence(&run);
    assert!(matches!(
        evidenced_termination("CANCELLED", Some(evidence.clone()), None),
        WorkflowTermination::Cancelled { .. }
    ));
    let recoverable = evidenced_child("AGENT_TOOL_ERROR", evidence.clone());
    assert_eq!(
        child_failure(Some(&recoverable), || true),
        ChildFailure::bare("CHILD_WORKFLOW_FAILED")
    );
    let warrant = evidenced_child("WARRANT_EXPIRED", evidence.clone());
    assert_eq!(
        child_failure(Some(&warrant), || true),
        ChildFailure::evidenced("WARRANT_EXPIRED", Some(evidence))
    );
    assert_eq!(
        child_failure(Some(&warrant), || false),
        ChildFailure::bare("CHILD_WORKFLOW_FAILED")
    );
    assert_eq!(
        child_failure(Some(&failed_child(PARTIAL_FAILURE)), || true),
        ChildFailure::bare("GOVERNED_MUTATION_PARTIAL_FAILURE")
    );
}

fn item_zero_refund(run: &FlowRunInput) -> FlowRun {
    use super::super::agent_loop::attribute_success;
    use crate::activities::{AgentLoopFailureEvidence, Warrant};
    let warrants = ["act_1", "act_2"]
        .map(|action| Warrant {
            token: "war_v1.legacy".into(),
            org_id: "org".into(),
            action_id: action.into(),
            warrant_id: format!("war_{action}"),
            payload_sha256: format!("sha256:{}", "c".repeat(64)),
            claims: None,
        })
        .to_vec();
    let receipt = AgentLoopFailureEvidence {
        uncertain_action_ids: Vec::new(),
        completed_action_ids: vec!["act_1".into()],
    };
    let mut step = Step::new(run, "refund", WorkflowCancellationToken::new());
    attribute_success(&mut step, Some(&receipt), &warrants);
    assert_eq!(step.completed_action_ids, ["act_1"]);
    let mut flow = FlowRun::default();
    flow.complete_actions(&step.completed_action_ids);
    flow.complete_actions(&step.completed_action_ids);
    flow.finish_loop_item();
    flow
}

#[test]
fn an_ordinary_failure_after_an_earlier_item_mutated_fails_the_enclosing_loop_closed() {
    use super::super::graph::{recovery_port, step_recovery_port};
    let run = run_input();
    let flow = item_zero_refund(&run);
    assert_eq!(flow.completed_action_ids, ["act_1"]);

    for ordinary in ["HTTP_ERROR", "AGENT_MODEL_ERROR", "CANCELLED"] {
        let failed = after_completed_mutations(
            ChildFailure::bare(ordinary),
            &flow.completed_action_ids,
            || true,
        );
        assert_eq!(failed.code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
        let evidence = failed.evidence.clone().unwrap();
        assert_eq!(evidence.completed_action_ids, ["act_1"]);
        assert_eq!(evidence.cause.as_deref(), Some(ordinary));

        let returned = evidenced_child(failed.code, (*evidence).clone());
        for patched in [true, false] {
            let surfaced = child_failure(Some(&returned), || patched);
            assert_eq!(surfaced.code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
            assert_eq!(surfaced.evidence, Some(evidence.clone()));
        }
        let wave = [Err(child_failure(Some(&returned), || true))];
        let mut parent = Step::new(&run, "each", WorkflowCancellationToken::new());
        let code = parent.fail_from_child(wave_failure(&wave).unwrap());
        assert_eq!(code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
        assert_eq!(
            parent.recorded_output(&Value::Null),
            Some(json!({
                "output":null, "compensations":[],
                "completedActionIds":["act_1"], "cause":ordinary
            }))
        );
        for strategy in ["continue", "route"] {
            let node = enclosing(
                json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
                strategy,
            );
            assert_eq!(
                recovery_port(&node, code, || true),
                None,
                "{ordinary} {strategy}"
            );
            assert_eq!(
                step_recovery_port(&node, &parent, code, || true),
                None,
                "{ordinary} {strategy}"
            );
        }
    }

    let replayed = after_completed_mutations(
        ChildFailure::bare("HTTP_ERROR"),
        &action_ids(["act_1"]),
        || false,
    );
    assert_eq!(replayed, ChildFailure::bare("HTTP_ERROR"));
    let untouched =
        after_completed_mutations(ChildFailure::bare("HTTP_ERROR"), &action_ids([]), || true);
    assert_eq!(untouched, ChildFailure::bare("HTTP_ERROR"));
    let withdrawn = after_completed_mutations(
        ChildFailure::bare("CONSENT_WITHDRAWN"),
        &action_ids(["act_1"]),
        || true,
    );
    assert_eq!(withdrawn, ChildFailure::bare("CONSENT_WITHDRAWN"));

    let later = FailureEvidence {
        completed_action_ids: action_ids(["act_2"]),
        compensations: Default::default(),
        cause: Some("AGENT_TOOL_ERROR".into()),
    };
    let terminal = after_completed_mutations(
        ChildFailure::evidenced("GOVERNED_OUTCOME_UNKNOWN", Some(later)),
        &action_ids(["act_1"]),
        || true,
    );
    assert_eq!(terminal.code, "GOVERNED_OUTCOME_UNKNOWN");
    let evidence = terminal.evidence.unwrap();
    assert_eq!(evidence.completed_action_ids, ["act_1", "act_2"]);
    assert_eq!(evidence.cause.as_deref(), Some("AGENT_TOOL_ERROR"));
}

#[test]
fn a_for_each_carries_completed_mutations_across_batches_and_waves() {
    use super::super::graph::step_recovery_port;
    let run = run_input();
    let blob = json!({"$blobRef":{"orgId":"org","sha256":"a".repeat(64),"size":3}});
    let first_wave = vec![
        Ok(seal_batch(json!([1, 2]), &action_ids(["act_1"]))),
        Ok(json!([3])),
        Ok(seal_batch(blob.clone(), &action_ids(["act_2", "act_1"]))),
    ];
    let mut completed = ActionIds::default();
    let outputs = collect_wave(first_wave, &mut completed);
    assert_eq!(
        outputs,
        [Ok(json!([1, 2])), Ok(json!([3])), Ok(blob.clone())]
    );
    assert_eq!(completed, ["act_1", "act_2"]);
    assert_eq!(wave_failure(&outputs), None);
    assert_eq!(open_batch(blob.clone()), Ok((blob, ActionIds::default())));

    let second_wave = collect_wave(vec![batch_result("HTTP_ERROR")], &mut completed);
    let ordinary = wave_failure(&second_wave).unwrap();
    assert_eq!(ordinary, ChildFailure::bare("CHILD_WORKFLOW_FAILED"));
    let mut parent = Step::new(&run, "each", WorkflowCancellationToken::new());
    let code = parent.fail_from_child(after_completed_mutations(ordinary, &completed, || true));
    assert_eq!(code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
    assert_eq!(parent.completed_action_ids, ["act_1", "act_2"]);
    assert_eq!(
        parent.failure_cause.as_deref(),
        Some("CHILD_WORKFLOW_FAILED")
    );
    let node = enclosing(
        json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
        "continue",
    );
    assert_eq!(step_recovery_port(&node, &parent, code, || true), None);

    let mut between_waves = Step::new(&run, "each", WorkflowCancellationToken::new());
    let code = between_waves.fail_from_child(after_completed_mutations(
        ChildFailure::bare("CANCELLED"),
        &completed,
        || true,
    ));
    assert_eq!(code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
    assert_eq!(between_waves.failure_cause.as_deref(), Some("CANCELLED"));

    let mut stored = Step::new(&run, "each", WorkflowCancellationToken::new());
    stored.completed_action_ids = completed;
    assert_eq!(
        stored.terminal("BLOB_EXTERNALIZATION_FAILED"),
        "GOVERNED_MUTATION_PARTIAL_FAILURE"
    );

    for malformed in [
        json!({"$governedBatch":{"completedActionIds":"act_1","items":[]}}),
        json!({"$governedBatch":{"completedActionIds":["act_1"]}}),
    ] {
        let mut seen = ActionIds::default();
        let outputs = collect_wave(vec![Ok(malformed)], &mut seen);
        assert_eq!(outputs, [Err(ChildFailure::bare(INVALID))]);
        assert!(seen.is_empty());
    }

    assert_eq!(
        ActionIds::open(&json!({"status":"succeeded","output":1,"completedActionIds":["act_9"]})),
        Some(action_ids(["act_9"]))
    );
    assert_eq!(
        ActionIds::open(&json!({"status":"succeeded","output":1})),
        Some(ActionIds::default())
    );
    assert_eq!(ActionIds::open(&json!({"completedActionIds":[1]})), None);
}

#[test]
fn cancellation_never_replaces_a_governed_child_failure() {
    use super::super::graph::{Interruption, failure_code, step_recovery_port};
    use temporalio_sdk::WorkflowTermination;
    let run = run_input();
    let evidence = FailureEvidence {
        completed_action_ids: action_ids(["act_1"]),
        compensations: Default::default(),
        cause: Some("AGENT_MODEL_ERROR".into()),
    };
    let cancelled = Interruption {
        branch_cancelled: true,
        workflow_cancelled: true,
        governed_terminal: true,
        ..Interruption::default()
    };
    let losing_branch = Interruption {
        branch_cancelled: true,
        governed_terminal: true,
        ..Interruption::default()
    };
    let governed = [PARTIAL_FAILURE, "GOVERNED_OUTCOME_UNKNOWN"]
        .into_iter()
        .chain(GOVERNED_TERMINAL)
        .chain(["AGENT_LOOP_RECEIPT_INVALID", "AGENT_TRANSCRIPT_MISMATCH"]);
    for code in governed {
        assert!(matches!(
            evidenced_termination(code, Some(evidence.clone()), None),
            WorkflowTermination::Failed(_)
        ));
        let returned = evidenced_child(code, evidence.clone());
        for kind in [
            json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
            json!({"type":"subflow","flowSlug":"child","version":"v1"}),
        ] {
            for interruption in [cancelled, losing_branch] {
                let mut step = Step::new(&run, "each", WorkflowCancellationToken::new());
                let surfaced = step.fail_from_child(child_failure(Some(&returned), || true));
                assert_eq!(surfaced, code);
                let outcome = failure_code(&mut step, &Err(surfaced), interruption);
                assert_eq!(outcome, Some(code), "{code}");
                assert_ne!(outcome, Some("CANCELLED"), "{code}");
                assert_eq!(step.completed_action_ids, ["act_1"]);
                let node = enclosing(kind.clone(), "continue");
                assert_eq!(step_recovery_port(&node, &step, code, || true), None);
            }
        }
    }

    let mut step = Step::new(&run, "each", WorkflowCancellationToken::new());
    assert_eq!(
        failure_code(&mut step, &Err("HTTP_ERROR"), cancelled),
        Some("CANCELLED")
    );
    assert_eq!(
        failure_code(&mut step, &Err("LEDGER_COMPLETION_UNCONFIRMED"), cancelled),
        Some("LEDGER_COMPLETION_UNCONFIRMED")
    );
    let unpatched = Interruption {
        governed_terminal: false,
        ..cancelled
    };
    assert_eq!(
        failure_code(&mut step, &Err(PARTIAL_FAILURE), unpatched),
        Some("CANCELLED")
    );
    let withdrawn = Interruption {
        consent_withdrawn: true,
        ..cancelled
    };
    assert_eq!(
        failure_code(&mut step, &Err(PARTIAL_FAILURE), withdrawn),
        Some("CONSENT_WITHDRAWN")
    );
}

#[test]
fn a_later_wave_that_cannot_build_its_batch_fails_closed_with_the_earlier_waves_mutations() {
    use super::super::graph::step_recovery_port;
    let run = run_input();
    let body = loop_body();
    let context = json!({"trigger":null,"vars":{},"steps":{}});
    let mut completed = ActionIds::default();
    let first_wave = collect_wave(
        vec![Ok(seal_batch(json!([1]), &action_ids(["act_1"])))],
        &mut completed,
    );
    assert_eq!(wave_failure(&first_wave), None);
    assert_eq!(completed, ["act_1"]);

    let oversized = BatchInput::new(
        &run,
        "store",
        &body,
        &context,
        25,
        json!(["x".repeat(MAX_BATCH_BYTES)]),
        BatchInherit::default(),
    );
    let code = oversized.err().unwrap();
    assert_eq!(code, "PAYLOAD_TOO_LARGE");

    let mut step = Step::new(&run, "each", WorkflowCancellationToken::new());
    let failed = fail_wave(&mut step, ChildFailure::bare(code), &completed, || true);
    assert_eq!(failed, "GOVERNED_MUTATION_PARTIAL_FAILURE");
    assert_eq!(step.completed_action_ids, ["act_1"]);
    assert_eq!(step.failure_cause.as_deref(), Some("PAYLOAD_TOO_LARGE"));
    assert_eq!(
        step.recorded_output(&Value::Null),
        Some(json!({
            "output":null, "compensations":[],
            "completedActionIds":["act_1"], "cause":"PAYLOAD_TOO_LARGE"
        }))
    );
    for strategy in ["continue", "route"] {
        let node = enclosing(
            json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
            strategy,
        );
        assert_eq!(
            step_recovery_port(&node, &step, failed, || true),
            None,
            "{strategy}"
        );
    }

    let mut first = Step::new(&run, "each", WorkflowCancellationToken::new());
    assert_eq!(
        fail_wave(
            &mut first,
            ChildFailure::bare(code),
            &action_ids([]),
            || true
        ),
        "PAYLOAD_TOO_LARGE"
    );
    assert!(first.completed_action_ids.is_empty());
    let node = enclosing(
        json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
        "continue",
    );
    assert_eq!(
        step_recovery_port(&node, &first, "PAYLOAD_TOO_LARGE", || true),
        Some("after_loop")
    );

    let mut replayed = Step::new(&run, "each", WorkflowCancellationToken::new());
    assert_eq!(
        fail_wave(&mut replayed, ChildFailure::bare(code), &completed, || {
            false
        }),
        "PAYLOAD_TOO_LARGE"
    );
}

#[test]
fn a_root_run_that_fails_to_record_a_step_after_a_mutation_keeps_the_completed_actions() {
    use temporalio_common::{
        data_converters::{DataConverter, SerializationContextData},
        error::OutgoingError,
    };
    use temporalio_sdk::WorkflowTermination;
    let run = run_input();
    let flow = item_zero_refund(&run);
    assert_eq!(flow.completed_action_ids, ["act_1"]);
    assert_eq!(flow.failure_evidence, None);

    let details = |code: &'static str, completed: &ActionIds, patched: bool| {
        let terminated = termination_after_mutations(
            code,
            completed,
            flow.failure_evidence.clone(),
            None,
            || patched,
        );
        let WorkflowTermination::Failed(failed) = terminated else {
            panic!("expected a failed root run");
        };
        let encoded = DataConverter::default().to_failure(
            &SerializationContextData::None,
            OutgoingError::Workflow(failed),
        );
        (encoded.message.clone(), child_evidence(&encoded))
    };
    for code in ["STEP_RECORD_FAILED", "INVALID_ARGS"] {
        let (message, evidence) = details(code, &flow.completed_action_ids, true);
        assert_eq!(message, "GOVERNED_MUTATION_PARTIAL_FAILURE", "{code}");
        let evidence = evidence.unwrap();
        assert_eq!(evidence.completed_action_ids, ["act_1"]);
        assert_eq!(evidence.cause.as_deref(), Some(code));
    }
    assert_eq!(
        details("STEP_RECORD_FAILED", &action_ids([]), true),
        ("STEP_RECORD_FAILED".to_owned(), None)
    );
    assert_eq!(
        details("STEP_RECORD_FAILED", &flow.completed_action_ids, false),
        ("STEP_RECORD_FAILED".to_owned(), None)
    );

    assert!(root_keeps_cancellation("CANCELLED", true));
    assert!(!root_keeps_cancellation("CANCELLED", false));
    assert!(!root_keeps_cancellation("STEP_RECORD_FAILED", true));
    assert!(matches!(
        termination_after_mutations("CANCELLED", &flow.completed_action_ids, None, None, || true),
        WorkflowTermination::Failed(_)
    ));
}

#[test]
fn terminal_agent_loop_policy_failures_cross_the_child_boundary_verbatim() {
    use super::super::graph::{AGENT_LOOP_TERMINAL, recovery_port};
    assert_eq!(
        AGENT_LOOP_TERMINAL,
        [
            "AGENT_TOOL_NOT_ALLOWED",
            "AGENT_SELF_APPROVAL_BLOCKED",
            "AGENT_LOOP_CANCELLED"
        ]
    );
    for code in AGENT_LOOP_TERMINAL {
        assert!(is_terminal_error_code(code), "{code}");
        assert_eq!(surfaced_code(code, true), code);
        assert_eq!(
            surfaced_code(code, false),
            "CHILD_WORKFLOW_FAILED",
            "{code} stays flattened for histories recorded before the patch"
        );
        for strategy in ["continue", "route"] {
            for kind in [
                json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
                json!({"type":"subflow","flowSlug":"child","version":"v1"}),
            ] {
                let node = enclosing(kind, strategy);
                assert!(recovery_port(&node, "CHILD_WORKFLOW_FAILED", || true).is_some());
                assert_eq!(
                    recovery_port(&node, code, || true),
                    None,
                    "{strategy} {code}"
                );
            }
        }
        let wave = [
            batch_result("HTTP_ERROR"),
            batch_result(code),
            Ok(json!([1])),
        ];
        assert_eq!(wave_failure(&wave).unwrap().code, code);

        let committed = after_completed_mutations(
            child_failure(Some(&failed_child(code)), || true),
            &action_ids(["act_1"]),
            || true,
        );
        assert_eq!(committed.code, code);
        let evidence = committed.evidence.unwrap();
        assert_eq!(evidence.completed_action_ids, ["act_1"]);
        assert_eq!(evidence.cause, None);
    }

    let plain_agent = enclosing(
        json!({"type":"agent","allowedTools":["read"],"maxSteps":1,"timeoutSec":1,
            "outputSchema":{"type":"object"}}),
        "continue",
    );
    for patched in [true, false] {
        assert_eq!(
            recovery_port(&plain_agent, "AGENT_TOOL_NOT_ALLOWED", || patched),
            Some("out")
        );
    }
    let replayed = enclosing(
        json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
        "continue",
    );
    assert_eq!(
        recovery_port(&replayed, "AGENT_TOOL_NOT_ALLOWED", || false),
        Some("after_loop")
    );
}

fn terminated(
    code: &'static str,
    completed: &ActionIds,
    evidence: Option<FailureEvidence>,
    patched: bool,
) -> Failure {
    use temporalio_common::{
        data_converters::{DataConverter, SerializationContextData},
        error::OutgoingError,
    };
    use temporalio_sdk::WorkflowTermination;
    let WorkflowTermination::Failed(failed) =
        termination_after_mutations(code, completed, evidence, None, || patched)
    else {
        panic!("expected a failed run");
    };
    DataConverter::default().to_failure(
        &SerializationContextData::None,
        OutgoingError::Workflow(failed),
    )
}

#[test]
fn a_governed_connect_write_on_an_earlier_item_turns_a_later_item_failure_into_a_partial_failure() {
    use super::super::graph::{recovery_port, step_recovery_port};
    use crate::activities::GovernedResult;
    use temporalio_common::protos::temporal::api::failure::v1::ChildWorkflowExecutionFailureInfo;
    let run = run_input();
    let write = |tracked: bool| {
        let mut step = Step::new(&run, "write", WorkflowCancellationToken::new());
        step.action_id = Some("act_item_1".into());
        let output = step.confirmed(
            "act_item_1",
            GovernedResult {
                output: json!({"refunded":true}),
                action_id: "act_item_1".into(),
                receipt_id: "rcpt_item_1".into(),
                simulated: false,
            },
            tracked,
        );
        assert_eq!(output, json!({"refunded":true}));
        assert_eq!(step.receipt_id.as_deref(), Some("rcpt_item_1"));
        assert_eq!(step.recorded_output(&output).is_some(), tracked);
        let mut flow = FlowRun::default();
        flow.complete_actions(&step.completed_action_ids);
        flow.finish_loop_item();
        flow
    };

    let flow = write(true);
    assert_eq!(flow.completed_action_ids, ["act_item_1"]);
    let batch = terminated(
        "CONNECT_TOOL_ERROR",
        &flow.completed_action_ids,
        flow.failure_evidence.clone(),
        true,
    );
    assert_eq!(batch.message, "GOVERNED_MUTATION_PARTIAL_FAILURE");
    let returned = Failure {
        message: "Child Workflow execution failed".into(),
        cause: Some(Box::new(batch)),
        failure_info: Some(FailureInfo::ChildWorkflowExecutionFailureInfo(
            ChildWorkflowExecutionFailureInfo::default(),
        )),
        ..Default::default()
    };
    let wave = [Err(child_failure(Some(&returned), || true))];
    let mut parent = Step::new(&run, "each", WorkflowCancellationToken::new());
    let code = parent.fail_from_child(wave_failure(&wave).unwrap());
    assert_eq!(code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
    assert_eq!(parent.completed_action_ids, ["act_item_1"]);
    assert_eq!(parent.failure_cause.as_deref(), Some("CONNECT_TOOL_ERROR"));
    assert_eq!(
        parent.recorded_output(&Value::Null),
        Some(json!({
            "output":null, "compensations":[],
            "completedActionIds":["act_item_1"], "cause":"CONNECT_TOOL_ERROR"
        }))
    );
    for strategy in ["continue", "route"] {
        let node = enclosing(
            json!({"type":"for_each","items":{"$expr":"trigger.items"}}),
            strategy,
        );
        assert_eq!(recovery_port(&node, code, || true), None, "{strategy}");
        assert_eq!(
            step_recovery_port(&node, &parent, code, || true),
            None,
            "{strategy}"
        );
    }

    let sealed = seal_batch(json!([{"refunded":true}]), &flow.completed_action_ids);
    assert_eq!(
        open_batch(sealed),
        Ok((json!([{"refunded":true}]), action_ids(["act_item_1"])))
    );

    let untracked = write(false);
    assert!(untracked.completed_action_ids.is_empty());
    assert_eq!(
        terminated(
            "CONNECT_TOOL_ERROR",
            &untracked.completed_action_ids,
            None,
            true
        )
        .message,
        "CONNECT_TOOL_ERROR"
    );
}

#[test]
fn a_cancelled_subflow_never_reads_as_a_successful_null_output() {
    use super::super::graph::{recovery_port, step_recovery_port};
    let run = run_input();
    let node = enclosing(
        json!({"type":"subflow","flowSlug":"child","version":"v1"}),
        "continue",
    );

    let committed =
        json!({"status":"cancelled","output":null,"completedActionIds":["act_1","act_2"]});
    let completed = ActionIds::open(&committed).unwrap();
    let failure = cancelled_subflow(&committed, &completed, || true).unwrap();
    assert_eq!(failure.code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
    let evidence = failure.evidence.clone().unwrap();
    assert_eq!(evidence.completed_action_ids, ["act_1", "act_2"]);
    assert_eq!(evidence.cause.as_deref(), Some("CANCELLED"));
    let mut step = Step::new(&run, "call", WorkflowCancellationToken::new());
    step.completed_action_ids = completed.clone();
    let code = step.fail_from_child(failure);
    assert_eq!(code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
    assert_eq!(step.completed_action_ids, ["act_1", "act_2"]);
    assert_eq!(step_recovery_port(&node, &step, code, || true), None);
    assert_eq!(
        step.recorded_output(&Value::Null),
        Some(json!({
            "output":null, "compensations":[],
            "completedActionIds":["act_1","act_2"], "cause":"CANCELLED"
        }))
    );

    let untouched = json!({"status":"cancelled","output":null});
    let none = ActionIds::open(&untouched).unwrap();
    assert!(none.is_empty());
    assert_eq!(
        cancelled_subflow(&untouched, &none, || true),
        Some(ChildFailure::bare("CANCELLED"))
    );
    assert_eq!(recovery_port(&node, "CANCELLED", || true), None);

    let withdrawn =
        json!({"status":"cancelled","error":{"code":"CONSENT_WITHDRAWN"},"output":null});
    assert_eq!(
        cancelled_subflow(&withdrawn, &none, || true),
        Some(ChildFailure::bare("CANCELLED"))
    );

    for succeeded in [
        json!({"status":"succeeded","output":null}),
        json!({"status":"succeeded","output":{"status":"cancelled"}}),
        json!({"output":null}),
    ] {
        assert_eq!(cancelled_subflow(&succeeded, &none, || true), None);
    }
    assert_eq!(cancelled_subflow(&committed, &completed, || false), None);
    assert_eq!(cancelled_subflow(&untouched, &none, || false), None);
}

#[test]
fn thousands_of_completed_actions_keep_every_child_envelope_under_the_temporal_payload_limit() {
    use super::super::actions::MAX_INLINE_ACTION_ID_BYTES;
    use prost::Message;
    const TEMPORAL_PAYLOAD_LIMIT_BYTES: usize = 2 * 1024 * 1024;
    const BOUND: usize = MAX_INLINE_ACTION_ID_BYTES + 4 * 1024;
    let run = run_input();
    let completed: ActionIds = (0..9_000)
        .map(|index| format!("act_{index:0>250}"))
        .collect();
    assert_eq!(completed.count(), 9_000);
    const { assert!(BOUND < TEMPORAL_PAYLOAD_LIMIT_BYTES) };
    let unbounded = (0..9_000)
        .map(|index| format!("act_{index:0>250}").len() + 3)
        .sum::<usize>();
    assert!(unbounded > TEMPORAL_PAYLOAD_LIMIT_BYTES);

    let mut subflow = json!({"status":"succeeded","output":{"ok":true}});
    completed.seal_into(&mut subflow);
    assert!(serde_json::to_vec(&subflow).unwrap().len() < BOUND);
    let received = ActionIds::open(&subflow).unwrap();
    assert_eq!(received.count(), 9_000);
    assert_eq!(
        subflow["completedActionIdsSha256"],
        json!(completed.digest())
    );

    let batch = seal_batch(json!([1, 2, 3]), &completed);
    assert!(serde_json::to_vec(&batch).unwrap().len() < BOUND);
    let (items, opened) = open_batch(batch).unwrap();
    assert_eq!(items, json!([1, 2, 3]));
    assert_eq!(opened, received);

    let failed = terminated("HTTP_ERROR", &completed, None, true);
    assert_eq!(failed.message, "GOVERNED_MUTATION_PARTIAL_FAILURE");
    assert!(failed.encoded_len() < BOUND);
    let evidence = child_evidence(&failed).unwrap();
    assert_eq!(evidence.completed_action_ids, received);
    assert_eq!(evidence.cause.as_deref(), Some("HTTP_ERROR"));

    let mut parent = Step::new(&run, "each", WorkflowCancellationToken::new());
    parent.completed_action_ids = action_ids(["act_parent"]);
    let code = parent.fail_from_child(ChildFailure::evidenced(
        "GOVERNED_MUTATION_PARTIAL_FAILURE",
        Some(evidence),
    ));
    assert_eq!(code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
    assert_eq!(parent.completed_action_ids.count(), 9_001);
    let recorded = parent.recorded_output(&Value::Null).unwrap();
    assert!(serde_json::to_vec(&recorded).unwrap().len() < BOUND);
    assert_eq!(recorded["completedActionCount"], json!(9_001));
    assert_eq!(recorded["completedActionIds"][0], json!("act_parent"));
    assert_eq!(
        recorded["completedActionIdsSha256"],
        json!(parent.completed_action_ids.digest())
    );

    let root = terminated(
        "GOVERNED_MUTATION_PARTIAL_FAILURE",
        &parent.completed_action_ids,
        parent.failure_evidence(),
        true,
    );
    assert!(root.encoded_len() < BOUND);
    let surfaced = child_evidence(&root).unwrap();
    assert_eq!(surfaced.completed_action_ids.count(), 9_001);
    assert_eq!(surfaced.cause.as_deref(), Some("HTTP_ERROR"));
}

#[test]
fn body_may_wait_for_approval_detects_direct_manual_and_nested_approvals() {
    let subflows = BTreeMap::new();
    let plain_body = Body {
        entry: "loop".into(),
        nodes: vec![serde_json::from_value(json!({"id": "n", "type": "noop"})).unwrap()],
        edges: vec![],
    };
    assert!(!body_may_wait_for_approval(&plain_body, &subflows));

    let direct_approval = Body {
        entry: "loop".into(),
        nodes: vec![
            serde_json::from_value(json!({
                "id": "approve_hold",
                "type": "approval",
                "ledgerAction": "shopify.fulfillment_order.hold",
                "target": "fo_1"
            }))
            .unwrap(),
        ],
        edges: vec![],
    };
    assert!(body_may_wait_for_approval(&direct_approval, &subflows));

    let manual_step = Body {
        entry: "loop".into(),
        nodes: vec![
            serde_json::from_value(json!({"id": "n", "type": "noop", "runMode": "manual"}))
                .unwrap(),
        ],
        edges: vec![],
    };
    assert!(body_may_wait_for_approval(&manual_step, &subflows));

    let nested_for_each = Body {
        entry: "outer".into(),
        nodes: vec![
            serde_json::from_value(json!({
                "id": "inner",
                "type": "for_each",
                "items": {"$expr": "loop.item.sub"},
                "body": {
                    "nodes": [{
                        "id": "approve_inner",
                        "type": "approval",
                        "ledgerAction": "shopify.fulfillment_order.hold",
                        "target": "fo_2"
                    }],
                    "edges": []
                }
            }))
            .unwrap(),
        ],
        edges: vec![],
    };
    assert!(body_may_wait_for_approval(&nested_for_each, &subflows));
}
