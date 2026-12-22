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
                    false,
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
            false,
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
                false,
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
        false,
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
            false,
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
            false,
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
