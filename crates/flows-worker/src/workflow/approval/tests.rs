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
