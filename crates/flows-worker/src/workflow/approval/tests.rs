use super::*;

fn signal(id: &str, org: &str) -> LedgerDecisionSignal {
    serde_json::from_value(json!({"actionId":id,"orgId":org,"decision":"approved"})).unwrap()
}

#[test]
fn inbox_evicts_oldest_and_ignores_duplicates_and_wrong_orgs() {
    let mut inbox = Inbox {
        phase: Phase::Proposing(VecDeque::new()),
        ..Inbox::default()
    };
    for id in 0..=MAX_EARLY_SIGNALS {
        inbox.receive("ours", signal(&id.to_string(), "ours"));
    }
    inbox.receive("ours", signal("1", "ours"));
    inbox.receive("ours", signal("other", "theirs"));
    let Phase::Proposing(early) = &inbox.phase else {
        panic!()
    };
    assert_eq!(early.len(), 64);
    assert_eq!(early.front().unwrap().action_id, "1");
    inbox.wait_for("1");
    assert_eq!(inbox.take().unwrap().action_id, "1");
    inbox.finish("1");
    inbox.phase = Phase::Proposing(VecDeque::new());
    inbox.receive("ours", signal("1", "ours"));
    inbox.wait_for("1");
    assert!(!inbox.ready());
    inbox.receive("ours", signal("1", "ours"));
    assert!(!inbox.ready());
    inbox.wait_for("2");
    inbox.receive("ours", signal("2", "theirs"));
    assert!(!inbox.ready());
    inbox.receive("ours", signal("2", "ours"));
    let mut later = signal("2", "ours");
    later.decision = Decision::Rejected;
    inbox.receive("ours", later);
    assert!(matches!(inbox.take().unwrap().decision, Decision::Approved));
}

fn call() -> ToolCall {
    ToolCall {
        org_id: "org_01".into(),
        connect_profile_slug: "primary".into(),
        tool: "note".into(),
        schema_hash: "pin".into(),
        args: json!({"x":1,"y":2}),
        idempotency_key: None,
        read_only: false,
        enforce_classification: None,
        flow_slug: None,
        run_id: None,
        step_id: None,
    }
}

fn governed_input() -> Value {
    json!({
        "governedTool":"note",
        "governedSchemaHash":"pin",
        "governedArgs":{"x":1,"y":2}
    })
}

#[test]
fn missing_bindings_refuse_warrant_consumption() {
    assert_eq!(Binding::default().check(&call()), Err(MISMATCH));
    for field in ["governedTool", "governedSchemaHash", "governedArgs"] {
        let mut input = governed_input();
        input.as_object_mut().unwrap().remove(field).unwrap();
        let binding = Binding::resolve(&mut input, &Config::new(), &Value::Null, "org_01").unwrap();
        assert_eq!(
            binding.check(&call()),
            Err("WARRANT_BINDING_MISMATCH"),
            "{field}"
        );
    }
}

#[test]
fn normalization_exposes_only_claims_and_consumes_the_exact_approval() {
    let vectors = crate::ledger::conformance_vectors();
    let valid = &vectors["warrants"]["valid"];
    let claims = &valid["claims"];
    let approved = normalize(
        valid["expectedToken"].clone(),
        "org_01",
        claims["actionId"].as_str().unwrap(),
        claims["payloadSha256"].as_str().unwrap(),
        Binding::resolve(
            &mut governed_input(),
            &Config::new(),
            &Value::Null,
            "org_01",
        )
        .unwrap(),
        "standard",
    )
    .unwrap();
    let public = json!(approved.claims);
    assert_eq!(public, *claims);
    assert_eq!(public.as_object().unwrap().len(), 8);
    assert!(!public.to_string().contains("war_v1."));
    let data = json!({"steps":{"approve_hold":{"output":{"warrant":public}}}});
    let read = |field| {
        eval_expr(
            &parse_expr(&format!("steps.approve_hold.output.warrant.{field}")).unwrap(),
            &data,
        )
        .unwrap()
    };
    assert_eq!(read("token"), Value::Null);
    assert_eq!(read("actionId"), claims["actionId"]);
    let mut run = FlowRun::default();
    run.approvals.insert("approve_hold".into(), approved);
    let reference =
        serde_json::from_value(json!({"$expr":"steps.approve_hold.output.warrant"})).unwrap();
    for field in ["warrantId", "actionId", "orgId", "payloadSha256"] {
        let mut altered = data.clone();
        altered["steps"]["approve_hold"]["output"]["warrant"][field] = json!("other");
        assert_eq!(
            run.consume(&reference, &altered, &call()).err(),
            Some("WARRANT_INVALID")
        );
    }
    let mut wrong_org = call();
    wrong_org.org_id = "other".into();
    assert_eq!(
        run.consume(&reference, &data, &wrong_org).err(),
        Some("WARRANT_ORG_MISMATCH")
    );
    let warrant = run.consume(&reference, &data, &call()).unwrap();
    assert_eq!(warrant.action_id, claims["actionId"]);
    assert_eq!(
        run.consume(&reference, &data, &call()).err(),
        Some("WARRANT_ALREADY_CONSUMED")
    );
}

#[test]
fn bindings_require_all_aliases_and_templated_restrictions_to_agree() {
    let data = json!({"trigger":{"name":"note","pin":"pin","args":{"y":2,"x":1.0}}});
    let extra = json!({
        "governedTool":{"$expr":"trigger.name"},
        "governedSchemaHash":{"$expr":"trigger.pin"},
        "governedArgs":{"$expr":"trigger.args"}
    });
    let extra = extra.as_object().unwrap();
    let mut input =
        json!({"tool":"note","_governed_schema_hash":"pin","_governed_args":{"x":1,"y":2}});
    let binding = Binding::resolve(&mut input, extra, &data, "org_01").unwrap();
    assert_eq!(input["governedTool"], "note");
    assert_eq!(input["governedSchemaHash"], "pin");
    assert_eq!(input["governedArgs"], data["trigger"]["args"]);
    binding.check(&call()).unwrap();
    for field in [
        "tool",
        "_governed_tool",
        "governedTool",
        "schemaHash",
        "_governed_schema_hash",
        "governedSchemaHash",
        "governedArgs",
        "_governed_args",
    ] {
        let mut changed = input.clone();
        changed[field] = json!("different");
        assert_eq!(
            Binding::resolve(&mut changed, extra, &data, "org_01").err(),
            Some(MISMATCH)
        );
    }
    let mut changed = call();
    changed.args = json!({"x":1,"y":3});
    assert_eq!(binding.check(&changed), Err(MISMATCH));
}

#[test]
fn cli_approval_includes_rendered_restrictions_and_rejects_conflicts() {
    let expected = flows_runner_archd::cli_payload_sha256(
        "org_01",
        "flows-runner-org-01",
        "echo",
        &["hello".into()],
    )
    .unwrap();
    let data = json!({"trigger":{"argument":"hello","digest":expected}});
    let extra = json!({
        "governedCliPayloadSha256":{"$expr":"trigger.digest"},
        "args":[{"$expr":"trigger.argument"}],
        "runnerQueue":"flows-runner-org-01"
    });
    let mut input = json!({"binaryId":"echo","cliPayloadSha256":expected});
    let binding =
        Binding::resolve(&mut input, extra.as_object().unwrap(), &data, "org_01").unwrap();
    assert_eq!(input["args"], json!(["hello"]));
    assert_eq!(input["governedCliPayloadSha256"], expected);
    assert_eq!(binding.cli_payload_sha256.as_ref(), Some(&expected));
    for (field, value) in [
        ("args", json!(["different"])),
        ("args", json!([1])),
        ("binaryId", json!("other")),
        ("cliPayloadSha256", json!("mismatch")),
        ("governedCliPayloadSha256", json!("mismatch")),
    ] {
        let mut changed = input.clone();
        changed[field] = value;
        assert_eq!(
            Binding::resolve(&mut changed, &Config::new(), &data, "org_01").err(),
            Some(MISMATCH)
        );
    }
    input.as_object_mut().unwrap().remove("cliPayloadSha256");
    input
        .as_object_mut()
        .unwrap()
        .remove("governedCliPayloadSha256");
    assert_eq!(
        Binding::resolve(&mut input, &Config::new(), &data, "org_01")
            .unwrap()
            .cli_payload_sha256,
        Some(expected)
    );
}

#[test]
fn cli_and_agent_consume_only_matching_approvals_and_share_replay_protection() {
    let valid = &crate::ledger::conformance_vectors()["warrants"]["valid"];
    let claims = &valid["claims"];
    let data = json!({"steps":{"review":{"output":{"warrant":claims}}}});
    let reference = serde_json::from_value(json!({"$expr":"steps.review.output.warrant"})).unwrap();
    let digest = "a".repeat(64);
    let setup = |risk: &str| {
        let binding = Binding::resolve(
            &mut json!({"governedTool":"note","cliPayloadSha256":digest}),
            &Config::new(),
            &data,
            "org_01",
        )
        .unwrap();
        let approved = normalize(
            valid["expectedToken"].clone(),
            "org_01",
            claims["actionId"].as_str().unwrap(),
            claims["payloadSha256"].as_str().unwrap(),
            binding,
            risk,
        )
        .unwrap();
        let mut run = FlowRun::default();
        run.approvals.insert("review".into(), approved);
        run
    };

    let mut run = setup("standard");
    assert_eq!(
        run.consume_for_cli(&reference, &data, "org_01", &digest)
            .err(),
        Some("CLI_HIGH_RISK_REQUIRED")
    );
    assert_eq!(
        run.consume_for_agent(&reference, &data, "org_01", &["other".into()])
            .err(),
        Some(MISMATCH)
    );
    let (agent, compensation) = run
        .consume_for_agent(&reference, &data, "org_01", &["note".into()])
        .unwrap();
    assert_eq!(agent.tool, "note");
    assert_eq!(agent.expires_at, claims["expiresAt"]);
    assert_eq!(compensation.action_id, claims["actionId"]);
    assert_eq!(
        run.consume_for_cli(&reference, &data, "org_01", &digest)
            .err(),
        Some("WARRANT_ALREADY_CONSUMED")
    );

    let mut run = setup("high");
    assert_eq!(
        run.consume_for_cli(&reference, &data, "other", &digest)
            .err(),
        Some("WARRANT_ORG_MISMATCH")
    );
    assert_eq!(
        run.consume_for_cli(&reference, &data, "org_01", "tampered")
            .err(),
        Some("CLI_WARRANT_PAYLOAD_MISMATCH")
    );
    let cli = run
        .consume_for_cli(&reference, &data, "org_01", &digest)
        .unwrap();
    assert_eq!(cli.cli_payload_sha256, digest);
    assert_eq!(cli.ledger_payload_sha256, claims["payloadSha256"]);
    assert_eq!(cli.action_id, claims["actionId"]);
    assert!(cli.expires_at_unix > 0);
    assert_eq!(
        run.consume_for_agent(&reference, &data, "org_01", &["note".into()])
            .err(),
        Some("WARRANT_ALREADY_CONSUMED")
    );
}

fn loop_pin(step: &str, tool: &str, schema_hash: &str) -> PendingWarrant {
    PendingWarrant {
        tool: tool.into(),
        reference: serde_json::from_value(json!({"$expr":format!("steps.{step}.output.warrant")}))
            .unwrap(),
        schema_hash: schema_hash.into(),
    }
}

fn loop_run(approvals: &[(&str, Value)]) -> (FlowRun, Value) {
    let valid = &crate::ledger::conformance_vectors()["warrants"]["valid"];
    let claims = &valid["claims"];
    let mut run = FlowRun::default();
    let mut steps = serde_json::Map::new();
    for (step, input) in approvals {
        let mut input = input.clone();
        let binding = Binding::resolve(&mut input, &Config::new(), &Value::Null, "org_01").unwrap();
        let approved = normalize(
            valid["expectedToken"].clone(),
            "org_01",
            claims["actionId"].as_str().unwrap(),
            claims["payloadSha256"].as_str().unwrap(),
            binding,
            "standard",
        )
        .unwrap();
        run.approvals.insert((*step).into(), approved);
        steps.insert((*step).into(), json!({"output":{"warrant":claims}}));
    }
    (run, json!({"steps":steps}))
}

#[test]
fn agent_loop_warrants_bind_tool_schema_hash_and_exact_arguments() {
    let claims = &crate::ledger::conformance_vectors()["warrants"]["valid"]["claims"];
    let pin = format!("sha256:{}", "a".repeat(64));
    let bound = json!({"governedTool":"orders.refund","governedSchemaHash":pin,
        "governedArgs":{"orderId":"ord_1","amountCents":500}});

    let (mut run, data) = loop_run(&[("review", bound)]);
    for (tool, hash) in [
        ("orders.cancel", pin.as_str()),
        ("orders.refund", "sha256:other"),
    ] {
        assert_eq!(
            run.consume_for_agent_loop(&[loop_pin("review", tool, hash)], &data, "org_01")
                .err(),
            Some(MISMATCH)
        );
    }
    let refund = [loop_pin("review", "orders.refund", &pin)];
    assert_eq!(
        run.consume_for_agent_loop(&refund, &data, "other").err(),
        Some("WARRANT_ORG_MISMATCH")
    );
    let literal = PendingWarrant {
        tool: "orders.refund".into(),
        reference: serde_json::from_value(json!("steps.review.output.warrant")).unwrap(),
        schema_hash: pin.clone(),
    };
    assert_eq!(
        run.consume_for_agent_loop(&[literal], &data, "org_01")
            .err(),
        Some("WARRANT_INVALID")
    );
    assert_eq!(
        run.consume_for_agent_loop(
            &[loop_pin("missing", "orders.refund", &pin)],
            &json!({"steps":{"missing":{"output":{"warrant":claims}}}}),
            "org_01"
        )
        .err(),
        Some("WARRANT_INVALID")
    );
    assert!(run.consumed_approvals.is_empty());
    let mut consumed = run
        .consume_for_agent_loop(&refund, &data, "org_01")
        .unwrap();
    assert_eq!(consumed.len(), 1);
    let (payload, compensation) = consumed.remove(0);
    let canonical = canonicalize_json(&json!({"amountCents":500,"orderId":"ord_1"})).unwrap();
    assert_eq!(
        payload.args_sha256,
        format!(
            "sha256:{}",
            hex::encode(Sha256::digest(canonical.as_bytes()))
        )
    );
    assert_eq!(payload.tool, "orders.refund");
    assert_eq!(payload.schema_hash, pin);
    assert_eq!(payload.action_id, claims["actionId"]);
    assert_eq!(payload.expires_at, claims["expiresAt"]);
    assert_eq!(compensation.action_id, claims["actionId"]);
    assert_eq!(
        run.consume_for_agent_loop(&refund, &data, "org_01").err(),
        Some("WARRANT_ALREADY_CONSUMED")
    );

    let (mut unbound, data) = loop_run(&[(
        "review",
        json!({"governedTool":"orders.refund","governedSchemaHash":pin}),
    )]);
    assert_eq!(
        unbound
            .consume_for_agent_loop(&refund, &data, "org_01")
            .err(),
        Some(MISMATCH)
    );
}

#[test]
fn agent_loop_warrants_are_consumed_all_or_nothing() {
    let pin = format!("sha256:{}", "a".repeat(64));
    let bound = |tool: &str| json!({"governedTool":tool,"governedSchemaHash":pin,"governedArgs":{"orderId":"ord_1"}});
    let (mut run, data) = loop_run(&[
        ("review", bound("orders.refund")),
        ("audit", bound("orders.cancel")),
    ]);
    let refund = || loop_pin("review", "orders.refund", &pin);
    let cancel = || loop_pin("audit", "orders.cancel", &pin);

    assert_eq!(
        run.consume_for_agent_loop(
            &[refund(), loop_pin("audit", "orders.cancel", "sha256:other")],
            &data,
            "org_01"
        )
        .err(),
        Some(MISMATCH)
    );
    assert!(run.consumed_approvals.is_empty());
    assert_eq!(
        run.consume_for_agent_loop(&[refund(), refund()], &data, "org_01")
            .err(),
        Some("WARRANT_ALREADY_CONSUMED")
    );
    assert!(run.consumed_approvals.is_empty());

    run.consumed_approvals.insert("audit".into());
    assert_eq!(
        run.consume_for_agent_loop(&[refund(), cancel()], &data, "org_01")
            .err(),
        Some("WARRANT_ALREADY_CONSUMED")
    );
    assert!(!run.consumed_approvals.contains("review"));
    run.consumed_approvals.clear();

    let consumed = run
        .consume_for_agent_loop(&[refund(), cancel()], &data, "org_01")
        .unwrap();
    assert_eq!(
        consumed
            .iter()
            .map(|(payload, _)| payload.tool.as_str())
            .collect::<Vec<_>>(),
        ["orders.refund", "orders.cancel"]
    );
    assert_eq!(
        run.consumed_approvals.iter().collect::<Vec<_>>(),
        ["audit", "review"]
    );
}

#[test]
fn a_validated_warranted_loop_definition_consumes_its_upstream_approval() {
    let pin = format!("sha256:{}", "a".repeat(64));
    let definition = json!({
        "schema":"archway.flows.definition.v1","title":"Triage","slug":"triage",
        "tenant":{"connectProfileSlug":"shop_a"},"trigger":{"type":"manual","id":"start"},
        "nodes":[
            {"id":"triage","type":"agent_loop","instructions":"Triage the ticket.",
                "allowedTools":["tickets.lookup","orders.refund"],"maxTurns":6,"maxTokens":8000,
                "timeoutMs":120000,"mutationPolicy":"warrant_required",
                "sideEffects":"non_idempotent",
                "idempotencyKey":{"$expr":"steps.review.output.warrant.actionId"},
                "warrants":{"orders.refund":{
                    "warrantRef":{"$expr":"steps.review.output.warrant"},"schemaHash":pin}}},
            {"id":"review","type":"approval","ledgerAction":"commerce.order.refund",
                "governedTool":"orders.refund","governedSchemaHash":pin,
                "governedArgs":{"orderId":{"$expr":"trigger.order_id"},"amountCents":500},
                "risk":"high","target":{"$expr":"concat('order:', trigger.order_id)"},
                "subject":{"$expr":"trigger.user_id"},"expiresInSec":3600,
                "input":{"orderId":{"$expr":"trigger.order_id"}}}
        ],
        "edges":[{"from":"start","port":"out","to":"review"},
            {"from":"review","port":"approved","to":"triage"}]
    });
    let report = flows_kernel::validate_flow_value(&definition);
    assert!(report.valid && report.errors.is_empty(), "{report:?}");

    let flow: flows_kernel::ir::FlowDefinitionV1 = serde_json::from_value(definition).unwrap();
    let NodeKind::Approval { input, extra, .. } = &flow.nodes[1].kind else {
        panic!("expected the approval node");
    };
    let NodeKind::AgentLoop(config) = &flow.nodes[0].kind else {
        panic!("expected the agent_loop node");
    };
    let valid = &crate::ledger::conformance_vectors()["warrants"]["valid"];
    let claims = &valid["claims"];
    let trigger = json!({"trigger":{"order_id":"ord_1","user_id":"user_1"}});
    let mut approval_input = template(input.as_ref().unwrap(), &trigger).unwrap();
    let binding = Binding::resolve(&mut approval_input, extra, &trigger, "org_01").unwrap();
    let approved = normalize(
        valid["expectedToken"].clone(),
        "org_01",
        claims["actionId"].as_str().unwrap(),
        claims["payloadSha256"].as_str().unwrap(),
        binding,
        "high",
    )
    .unwrap();
    let mut run = FlowRun::default();
    run.approvals.insert("review".into(), approved);
    let data = json!({"trigger":trigger["trigger"],
        "steps":{"review":{"output":{"decision":"approved","warrant":claims}}}});

    let declared = &config["warrants"]["orders.refund"];
    let pins = [PendingWarrant {
        tool: "orders.refund".into(),
        reference: serde_json::from_value(declared["warrantRef"].clone()).unwrap(),
        schema_hash: declared["schemaHash"].as_str().unwrap().into(),
    }];
    let consumed = run.consume_for_agent_loop(&pins, &data, "org_01").unwrap();
    let canonical = canonicalize_json(&json!({"orderId":"ord_1","amountCents":500})).unwrap();
    assert_eq!(
        consumed[0].0.args_sha256,
        format!(
            "sha256:{}",
            hex::encode(Sha256::digest(canonical.as_bytes()))
        )
    );
    assert!(run.consumed_approvals.contains("review"));
}

fn governed_loop(strategy: &str) -> NodeSpec {
    serde_json::from_value(json!({
        "id":"triage","type":"agent_loop","instructions":"Triage the ticket.",
        "allowedTools":["tickets.lookup","orders.refund"],"maxTurns":4,"maxTokens":4096,
        "timeoutMs":60000,"mutationPolicy":"warrant_required","sideEffects":"non_idempotent",
        "idempotencyKey":{"$expr":"trigger.event_id"},
        "warrants":{"orders.refund":{"warrantRef":{"$expr":"steps.review.output.warrant"},
            "schemaHash":format!("sha256:{}", "a".repeat(64))}},
        "onError":{"strategy":strategy}
    }))
    .unwrap()
}

#[test]
fn rejected_warrant_resolution_never_recovers_through_on_error() {
    use super::super::graph::recovery_port;
    let pin = format!("sha256:{}", "a".repeat(64));
    let bound = json!({"governedTool":"orders.refund","governedSchemaHash":pin,
        "governedArgs":{"orderId":"ord_1","amountCents":500}});
    for (strategy, port) in [("continue", "out"), ("route", "error")] {
        let node = governed_loop(strategy);
        assert_eq!(
            recovery_port(&node, "AGENT_TOOL_ERROR", || true),
            Some(port),
            "{strategy}"
        );

        let (mut run, data) = loop_run(&[("review", bound.clone())]);
        let mismatched = run
            .consume_for_agent_loop(
                &[loop_pin("review", "orders.refund", "sha256:other")],
                &data,
                "org_01",
            )
            .err()
            .unwrap();
        assert_eq!(mismatched, "WARRANT_BINDING_MISMATCH");
        assert_eq!(
            recovery_port(&node, mismatched, || true),
            None,
            "{strategy}"
        );

        let refund = [loop_pin("review", "orders.refund", &pin)];
        run.consume_for_agent_loop(&refund, &data, "org_01")
            .unwrap();
        let consumed = run
            .consume_for_agent_loop(&refund, &data, "org_01")
            .err()
            .unwrap();
        assert_eq!(consumed, "WARRANT_ALREADY_CONSUMED");
        assert_eq!(recovery_port(&node, consumed, || true), None, "{strategy}");

        let foreign = run
            .consume_for_agent_loop(&refund, &data, "other")
            .err()
            .unwrap();
        assert_eq!(foreign, "WARRANT_ORG_MISMATCH");
        assert_eq!(recovery_port(&node, foreign, || true), None, "{strategy}");

        let unknown = run
            .consume_for_agent_loop(
                &[loop_pin("missing", "orders.refund", &pin)],
                &data,
                "org_01",
            )
            .err()
            .unwrap();
        assert_eq!(unknown, "WARRANT_INVALID");
        assert_eq!(recovery_port(&node, unknown, || true), None, "{strategy}");

        for code in [
            "WARRANT_BINDING_MISMATCH",
            "WARRANT_INVALID",
            "WARRANT_ORG_MISMATCH",
            "WARRANT_ALREADY_CONSUMED",
            "WARRANT_EXPIRED",
            "APPROVAL_NOT_FOUND",
            "ACTION_MISMATCH",
        ] {
            assert_eq!(
                recovery_port(&node, code, || true),
                None,
                "{strategy} {code}"
            );
        }
    }
}

fn loop_item_data(index: Value) -> Value {
    json!({"trigger":{"order_id":"ord_1"},"loop":{"item":{"id":"x"},"index":index}})
}

#[test]
fn loop_item_scope_is_read_only_from_a_non_negative_loop_index() {
    assert_eq!(loop_item(&loop_item_data(json!(0))), Some(0));
    assert_eq!(loop_item(&loop_item_data(json!(7))), Some(7));
    for index in [json!(-1), json!(1.5), json!("1"), json!(null), json!([1])] {
        assert_eq!(loop_item(&loop_item_data(index.clone())), None, "{index}");
    }
    assert_eq!(loop_item(&json!({"trigger":{"loop":{"index":3}}})), None);
    assert_eq!(loop_item(&json!({"loop":{"item":1}})), None);
    assert_eq!(APPROVAL_LOOP_ITEM_KEY_V1_PATCH, "approval-loop-item-key-v1");
}

fn proposal(loop_item: Option<u64>) -> Proposal {
    Proposal {
        org_id: "org_01".into(),
        node_id: "review".into(),
        spec: json!({}),
        loop_item,
    }
}

#[test]
fn proposal_keys_stay_legacy_outside_loops_and_separate_loop_items() {
    assert_eq!(proposal(None).key("wf"), "wf:review");
    assert_eq!(proposal(Some(0)).key("wf"), "wf:review:item:0");
    assert_eq!(proposal(Some(1)).key("wf"), "wf:review:item:1");
    assert_eq!(
        json!(proposal(None)),
        json!({"org_id":"org_01","node_id":"review","spec":{}})
    );
    assert_eq!(json!(proposal(Some(4)))["loop_item"], 4);
    let legacy: Proposal =
        serde_json::from_value(json!({"org_id":"org_01","node_id":"review","spec":{}})).unwrap();
    assert_eq!(legacy.loop_item, None);
    assert_eq!(legacy.key("wf"), "wf:review");

    let outer_child = |outer: usize| format!("wf:outer:{outer}:batch:0");
    let nested: BTreeSet<String> = (0..2)
        .flat_map(|outer| (0..2).map(move |inner| (outer, inner)))
        .map(|(outer, inner)| proposal(Some(inner)).key(&outer_child(outer)))
        .collect();
    assert_eq!(nested.len(), 4);
}

struct ItemLedger {
    proposals: std::collections::BTreeMap<String, String>,
}

impl ItemLedger {
    fn propose(&mut self, key: String) -> String {
        let next = format!("act_{}", self.proposals.len());
        self.proposals.entry(key).or_insert(next).clone()
    }
}

fn run_loop_items(scoped: bool) -> (Vec<StepResult<String>>, ItemLedger) {
    let valid = &crate::ledger::conformance_vectors()["warrants"]["valid"];
    let claims = &valid["claims"];
    let pin = format!("sha256:{}", "a".repeat(64));
    let node = governed_loop("fail");
    let NodeKind::AgentLoop(config) = &node.kind else {
        panic!("expected the agent_loop node");
    };
    let declared = &config["warrants"]["orders.refund"];
    let mut ledger = ItemLedger {
        proposals: Default::default(),
    };
    let mut run = FlowRun::default();
    let mut outcomes = Vec::new();
    for index in 0..2u64 {
        let mut data = loop_item_data(json!(index));
        let item = loop_item(&data).filter(|_| scoped);
        let action_id = ledger.propose(proposal(item).key("wf:each:batch:0"));
        let outcome = (|| {
            run.inboxes.entry("review".into()).or_default().phase =
                Phase::Proposing(VecDeque::new());
            if run.already_decided(&action_id) {
                return Err("WARRANT_ALREADY_CONSUMED");
            }
            let inbox = run.inboxes.entry("review".into()).or_default();
            inbox.wait_for(&action_id);
            inbox.receive("org_01", signal(&action_id, "org_01"));
            assert!(inbox.ready());
            let decided = inbox.take().ok_or("ACTION_MISMATCH")?;
            inbox.finish(&decided.action_id);
            let mut input = json!({"governedTool":"orders.refund","governedSchemaHash":pin,
                "governedArgs":{"orderId":"ord_1","amountCents":500 + index}});
            let binding = Binding::resolve(&mut input, &Config::new(), &Value::Null, "org_01")?;
            let approved = normalize(
                valid["expectedToken"].clone(),
                "org_01",
                claims["actionId"].as_str().unwrap(),
                claims["payloadSha256"].as_str().unwrap(),
                binding,
                "high",
            )?;
            run.approvals.insert("review".into(), approved);
            data["steps"]["review"] = json!({"output":{"decision":"approved","warrant":claims}});
            let pins = [PendingWarrant {
                tool: "orders.refund".into(),
                reference: serde_json::from_value(declared["warrantRef"].clone()).unwrap(),
                schema_hash: declared["schemaHash"].as_str().unwrap().into(),
            }];
            let consumed = run.consume_for_agent_loop(&pins, &data, "org_01")?;
            assert_eq!(consumed.len(), 1);
            let expected = canonicalize_json(&json!({"orderId":"ord_1","amountCents":500 + index}))
                .map_err(|_| MISMATCH)?;
            assert_eq!(
                consumed[0].0.args_sha256,
                format!(
                    "sha256:{}",
                    hex::encode(Sha256::digest(expected.as_bytes()))
                )
            );
            Ok(action_id.clone())
        })();
        outcomes.push(outcome);
        run.finish_loop_item();
    }
    (outcomes, ledger)
}

#[test]
fn a_two_item_loop_gets_a_distinct_proposal_approval_and_warrant_per_item() {
    let (outcomes, ledger) = run_loop_items(true);
    assert_eq!(outcomes, [Ok("act_0".to_owned()), Ok("act_1".to_owned())]);
    assert_eq!(
        ledger.proposals.keys().collect::<Vec<_>>(),
        [
            "wf:each:batch:0:review:item:0",
            "wf:each:batch:0:review:item:1"
        ]
    );

    let (legacy, ledger) = run_loop_items(false);
    assert_eq!(
        legacy,
        [Ok("act_0".to_owned()), Err("WARRANT_ALREADY_CONSUMED")]
    );
    assert_eq!(
        ledger.proposals.keys().collect::<Vec<_>>(),
        ["wf:each:batch:0:review"]
    );
}

#[test]
fn finishing_a_loop_item_releases_its_approvals_but_keeps_decided_actions() {
    let pin = format!("sha256:{}", "a".repeat(64));
    let bound = json!({"governedTool":"orders.refund","governedSchemaHash":pin,
        "governedArgs":{"orderId":"ord_1","amountCents":500}});
    let (mut run, data) = loop_run(&[("review", bound)]);
    let refund = [loop_pin("review", "orders.refund", &pin)];
    run.consume_for_agent_loop(&refund, &data, "org_01")
        .unwrap();
    run.inboxes
        .entry("review".into())
        .or_default()
        .finish("act_0");
    run.finish_loop_item();
    assert!(run.approvals.is_empty() && run.consumed_approvals.is_empty());
    assert!(run.already_decided("act_0"));
    assert!(!run.already_decided("act_1"));
    assert_eq!(
        run.consume_for_agent_loop(&refund, &data, "org_01").err(),
        Some("WARRANT_INVALID")
    );
}

#[test]
fn an_oversized_resolved_warrant_rejects_without_consuming_the_approval() {
    use super::super::agent_loop::bind_warrants;
    let pin = format!("sha256:{}", "a".repeat(64));
    let huge = "h".repeat(1_100_000);
    let bound = |schema_hash: &str| {
        json!({"governedTool":"orders.refund","governedSchemaHash":schema_hash,
            "governedArgs":{"orderId":"ord_1","amountCents":500}})
    };
    let request = || -> crate::activities::AgentRunRequest {
        serde_json::from_value(json!({
            "mode":"agent_loop","orgId":"org_01","connectProfileSlug":"primary",
            "instructions":"triage","allowedTools":["orders.refund"],"maxTurns":4,
            "maxTokens":4096,"timeoutMs":60000,"mutationPolicy":"warrant_required"
        }))
        .unwrap()
    };

    let (mut run, data) = loop_run(&[("review", bound(&huge))]);
    let mut oversized = request();
    assert_eq!(
        bind_warrants(
            &mut run,
            &mut oversized,
            vec![loop_pin("review", "orders.refund", &huge)],
            &data
        )
        .err(),
        Some("PAYLOAD_TOO_LARGE")
    );
    assert!(run.consumed_approvals.is_empty());

    let (mut run, data) = loop_run(&[("review", bound(&pin))]);
    let mut fitting = request();
    let ledger = bind_warrants(
        &mut run,
        &mut fitting,
        vec![loop_pin("review", "orders.refund", &pin)],
        &data,
    )
    .unwrap();
    assert_eq!(ledger.len(), 1);
    assert!(run.consumed_approvals.contains("review"));
}

#[test]
fn decision_deserializes_both_rejected_and_declined() {
    for raw in ["rejected", "declined"] {
        let signal: LedgerDecisionSignal = serde_json::from_value(json!({
            "actionId": "local_act_0123456789abcdef",
            "decision": raw,
            "warrant": null,
            "approver": null,
            "receiptId": null,
            "reason": "no"
        }))
        .unwrap();
        assert!(matches!(signal.decision, Decision::Rejected), "{raw}");
    }
}

#[test]
fn to_warrant_embeds_claims_only_for_standalone_local_actions() {
    let secret = crate::ledger::derive_standalone_approval_secret("test-secret");
    let digest = "a".repeat(64);
    for (action_id, expect_claims) in [
        ("local_act_0123456789abcdef", true),
        ("act_0123456789abcdef", false),
    ] {
        let claims = WarrantClaims {
            warrant_id: "local_war_0123456789abcdef".into(),
            action_id: action_id.into(),
            org_id: "org_01".into(),
            agent_id: crate::ledger::STANDALONE_WARRANT_AGENT_ID.into(),
            action: "orders.refund".into(),
            payload_sha256: digest.clone(),
            issued_at: "2026-01-01T00:00:00Z".into(),
            expires_at: "2026-01-01T00:15:00Z".into(),
        };
        let token = crate::ledger::sign_warrant(&claims, &secret).unwrap();
        let reference = warrant_reference(Value::String(token));
        let approved = normalize(
            reference,
            "org_01",
            action_id,
            &digest,
            Binding::default(),
            "standard",
        )
        .unwrap();
        let warrant = approved.to_warrant();
        assert_eq!(warrant.claims.is_some(), expect_claims, "{action_id}");
        let wire = serde_json::to_value(&warrant).unwrap();
        assert_eq!(wire.get("claims").is_some(), expect_claims, "{action_id}");
    }
}

#[test]
fn standalone_child_approval_attempt_and_payload_preserve_per_item_metadata() {
    assert_eq!(child_approval_attempt("wf:loop:batch:0", Some(0)), 1);
    assert_eq!(child_approval_attempt("wf:loop:batch:1", Some(1)), 2);
    let nested_a = child_approval_attempt("wf:outer:batch:0:0:inner:batch:0", Some(0));
    let nested_b = child_approval_attempt("wf:outer:batch:1:1:inner:batch:0", Some(0));
    assert!(nested_a > 100_000 && nested_b > 100_000);
    assert_ne!(nested_a, nested_b);

    let spec = json!({
        "action": "shopify.fulfillment_order.hold",
        "target": "gid://shopify/Order/1:gid://shopify/FulfillmentOrder/95001",
        "amountCents": 125000,
        "currency": "USD",
        "input": {
            "order_id": "gid://shopify/Order/1",
            "fulfillment_order_id": "gid://shopify/FulfillmentOrder/95001",
            "governedTool": "shopify_hold_fulfillment_order",
            "governedArgs": {
                "fulfillment_order_id": "gid://shopify/FulfillmentOrder/95001",
                "reason": "HIGH_RISK_OF_FRAUD"
            }
        }
    });
    let action = ActionState {
        status: "pending_approval".into(),
        action_id: "local_act_0123456789abcdef".into(),
        payload_sha256: "b".repeat(64),
        warrant: None,
        approval_url: String::new(),
        receipt_id: None,
    };
    let pending = build_standalone_child_pending_payload(
        "approve_hold",
        "wf:loop:batch:0",
        Some(0),
        &spec,
        &action,
    );
    assert_eq!(pending["actionId"], "local_act_0123456789abcdef");
    assert_eq!(pending["nodeId"], "approve_hold");
    assert_eq!(pending["childWorkflowId"], "wf:loop:batch:0");
    assert_eq!(pending["loopIndex"], 0);
    assert_eq!(pending["governedTool"], "shopify_hold_fulfillment_order");
    assert_eq!(
        pending["governedArgs"]["fulfillment_order_id"],
        "gid://shopify/FulfillmentOrder/95001"
    );
    assert_eq!(
        pending["target"],
        "gid://shopify/Order/1:gid://shopify/FulfillmentOrder/95001"
    );
}

#[test]
fn unified_binding_alias_null_and_conflict_policy_matches_validators() {
    let valid_args = json!({"order_id": "ord_1", "amount": "920.00"});

    // V26-P2-02 exact repro: top-level governedArgs = null must NEVER fall back to input.governedArgs
    let mut input = json!({"governedArgs": valid_args.clone()});
    let extra: Config = serde_json::from_value(json!({"governedArgs": null})).unwrap();
    assert_eq!(
        Binding::resolve(&mut input, &extra, &Value::Null, "org_01").err(),
        Some(MISMATCH)
    );

    // Explicit null on top-level governedArgs alone is rejected
    let mut empty_input = json!({});
    assert_eq!(
        Binding::resolve(&mut empty_input, &extra, &Value::Null, "org_01").err(),
        Some(MISMATCH)
    );

    // Explicit null in input.governedArgs or input._governed_args is rejected
    for alias in ["governedArgs", "_governed_args"] {
        let mut inp = json!({ alias: null });
        assert_eq!(
            Binding::resolve(&mut inp, &Config::new(), &Value::Null, "org_01").err(),
            Some(MISMATCH),
            "null in input.{alias}"
        );
    }

    // Non-object governedArgs is rejected
    for bad in [json!("str"), json!(123), json!([]), json!(true)] {
        let mut inp = json!({});
        let ex: Config = serde_json::from_value(json!({"governedArgs": bad})).unwrap();
        assert_eq!(
            Binding::resolve(&mut inp, &ex, &Value::Null, "org_01").err(),
            Some(MISMATCH)
        );
    }

    // Explicit null or blank string on governedTool / governedSchemaHash never falls back
    for (field, alias, good) in [
        ("governedTool", "tool", "note"),
        ("governedSchemaHash", "schemaHash", "pin"),
    ] {
        let mut inp = json!({ alias: good });
        let ex_null: Config = serde_json::from_value(json!({ field: null })).unwrap();
        assert_eq!(
            Binding::resolve(&mut inp, &ex_null, &Value::Null, "org_01").err(),
            Some(MISMATCH)
        );
        let mut inp2 = json!({ alias: good });
        let ex_blank: Config = serde_json::from_value(json!({ field: "   " })).unwrap();
        assert_eq!(
            Binding::resolve(&mut inp2, &ex_blank, &Value::Null, "org_01").err(),
            Some(MISMATCH)
        );
    }

    // Structurally equal reordered aliases agree; unequal aliases fail with MISMATCH
    let mut equal_input = json!({
        "tool": "note",
        "schemaHash": "pin",
        "_governed_args": {"amount": "920.00", "order_id": "ord_1"}
    });
    let equal_extra: Config = serde_json::from_value(json!({
        "governedTool": "note",
        "governedSchemaHash": "pin",
        "governedArgs": valid_args
    }))
    .unwrap();
    let resolved =
        Binding::resolve(&mut equal_input, &equal_extra, &Value::Null, "org_01").unwrap();
    assert_eq!(resolved.tool.as_deref(), Some("note"));
    assert_eq!(resolved.schema_hash.as_deref(), Some("pin"));
    assert!(resolved.args.is_some());

    let mut conflict_input = json!({
        "_governed_args": {"order_id": "ord_2", "amount": "920.00"}
    });
    assert_eq!(
        Binding::resolve(&mut conflict_input, &equal_extra, &Value::Null, "org_01").err(),
        Some(MISMATCH)
    );
}

#[test]
fn unpatched_v26_binding_contract_preserves_legacy_replay_while_strict_rejects_and_matches_ecma_ws()
{
    assert_eq!(
        APPROVAL_BINDING_CONTRACT_V2_PATCH,
        "flows-approval-binding-contract-v2"
    );

    // Unpatched historical replay (c1246369) accepted governedArgs: null, governedArgs: [], governedTool: ""
    let mut null_inp = json!({});
    let null_extra: Config = serde_json::from_value(json!({"governedArgs": null})).unwrap();
    let legacy_null =
        Binding::resolve_with_contract(&mut null_inp, &null_extra, &Value::Null, "org_01", false)
            .unwrap();
    assert_eq!(legacy_null.args.as_deref(), Some("null"));

    let mut arr_inp = json!({});
    let arr_extra: Config = serde_json::from_value(json!({"governedArgs": []})).unwrap();
    let legacy_arr =
        Binding::resolve_with_contract(&mut arr_inp, &arr_extra, &Value::Null, "org_01", false)
            .unwrap();
    assert_eq!(legacy_arr.args.as_deref(), Some("[]"));

    let mut empty_tool_inp = json!({});
    let empty_tool_extra: Config = serde_json::from_value(json!({"governedTool": ""})).unwrap();
    let legacy_tool = Binding::resolve_with_contract(
        &mut empty_tool_inp,
        &empty_tool_extra,
        &Value::Null,
        "org_01",
        false,
    )
    .unwrap();
    assert_eq!(legacy_tool.tool.as_deref(), Some(""));

    // Strict patched mode rejects BOM (\u{FEFF}) and accepts NEL (\u{0085}) matching ECMAScript trim()
    let mut bom_inp = json!({});
    let bom_extra: Config = serde_json::from_value(json!({"governedTool": "\u{FEFF}"})).unwrap();
    assert_eq!(
        Binding::resolve_with_contract(&mut bom_inp, &bom_extra, &Value::Null, "org_01", true)
            .err(),
        Some(MISMATCH)
    );
    let mut nel_inp = json!({});
    let nel_extra: Config = serde_json::from_value(json!({"governedTool": "\u{0085}"})).unwrap();
    let nel_ok =
        Binding::resolve_with_contract(&mut nel_inp, &nel_extra, &Value::Null, "org_01", true)
            .unwrap();
    assert_eq!(nel_ok.tool.as_deref(), Some("\u{0085}"));
}
