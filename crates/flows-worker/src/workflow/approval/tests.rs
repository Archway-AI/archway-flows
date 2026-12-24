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

#[test]
fn approval_idempotency_key_resolution_rejects_invalid_and_accepts_valid_values() {
    let make_node = |key: Option<Value>| -> NodeSpec {
        let mut spec = json!({
            "id": "approve_retention",
            "type": "approval",
            "ledgerAction": "subscriptions.apply.retention.offer.if.unchanged",
            "target": "contract_456"
        });
        if let Some(value) = key {
            spec["idempotencyKey"] = value;
        }
        serde_json::from_value(spec).unwrap()
    };
    let data = json!({
        "steps": {
            "derive": {
                "output": {
                    "key": "vip-rescue-approval:1234",
                    "blank": "   ",
                    "num": 42,
                    "flag": true,
                    "obj": {"a": 1},
                    "ctrl": "line1\nline2",
                    "max": "x".repeat(256),
                    "too_long": "x".repeat(257)
                }
            }
        }
    });

    assert_eq!(resolve_idempotency_key(&make_node(None), &data), Ok(None));
    assert_eq!(
        resolve_idempotency_key(&make_node(Some(json!("literal-key"))), &data),
        Ok(Some("literal-key".to_owned()))
    );
    assert_eq!(
        resolve_idempotency_key(
            &make_node(Some(json!({"$expr": "steps.derive.output.key"}))),
            &data,
        ),
        Ok(Some("vip-rescue-approval:1234".to_owned()))
    );
    assert_eq!(
        resolve_idempotency_key(
            &make_node(Some(json!({"$expr": "steps.derive.output.max"}))),
            &data,
        ),
        Ok(Some("x".repeat(256)))
    );

    for invalid in [
        json!(""),
        json!("   "),
        json!("\u{00a0}"),
        json!("a\nb"),
        json!("a\rb"),
        json!("a\tb"),
        json!("a\0b"),
        json!("a\x7fb"),
        json!("x".repeat(257)),
        json!({"$expr": "steps.derive.output.blank"}),
        json!({"$expr": "steps.derive.output.num"}),
        json!({"$expr": "steps.derive.output.flag"}),
        json!({"$expr": "steps.derive.output.obj"}),
        json!({"$expr": "steps.derive.output.ctrl"}),
        json!({"$expr": "steps.derive.output.too_long"}),
        json!({"$expr": "steps.derive.output.missing"}),
        json!({"$expr": ""}),
    ] {
        assert_eq!(
            resolve_idempotency_key(&make_node(Some(invalid.clone())), &data),
            Err("INVALID_IDEMPOTENCY_KEY"),
            "{invalid}"
        );
    }
}

#[test]
fn timed_out_poll_and_propose_outcome_handle_already_executed_and_unpatched_replay() {
    let digest = "a".repeat(64);
    let make_state = |status: &str, payload_sha256: &str| ActionState {
        status: status.to_owned(),
        action_id: "act_shared_1".to_owned(),
        payload_sha256: payload_sha256.to_owned(),
        warrant: Some(json!({"sha256": "sha256:abc"})),
        approval_url: "https://review.example/act_shared_1".to_owned(),
        receipt_id: Some("rcpt_1".to_owned()),
    };

    assert_eq!(
        resolve_timed_out_poll(make_state("approved", "wrong"), &digest, true).err(),
        Some("ACTION_MISMATCH")
    );

    let ActionOutcome::Signal(approved) =
        resolve_timed_out_poll(make_state("approved", &digest), &digest, true).unwrap()
    else {
        panic!("expected approved signal");
    };
    assert!(matches!(approved.decision, Decision::Approved));
    assert_eq!(approved.action_id, "act_shared_1");
    assert_eq!(approved.receipt_id.as_deref(), Some("rcpt_1"));

    let ActionOutcome::Signal(rejected) =
        resolve_timed_out_poll(make_state("rejected", &digest), &digest, true).unwrap()
    else {
        panic!("expected rejected signal");
    };
    assert!(matches!(rejected.decision, Decision::Rejected));

    let ActionOutcome::Signal(denied) =
        resolve_timed_out_poll(make_state("denied", &digest), &digest, true).unwrap()
    else {
        panic!("expected denied signal");
    };
    assert!(matches!(denied.decision, Decision::Rejected));

    let ActionOutcome::Signal(still_pending) =
        resolve_timed_out_poll(make_state("pending_approval", &digest), &digest, true).unwrap()
    else {
        panic!("expected expired signal");
    };
    assert!(matches!(still_pending.decision, Decision::Expired));
    assert!(still_pending.warrant.is_none());
    assert!(still_pending.receipt_id.is_none());

    for executed_status in ["succeeded", "completed", "executed"] {
        let from_propose = outcome_from_state(make_state(executed_status, &digest), true).unwrap();
        let ActionOutcome::AlreadyExecuted {
            action_id,
            receipt_id,
        } = from_propose
        else {
            panic!("expected already executed from propose for {executed_status}");
        };
        assert_eq!(action_id, "act_shared_1");
        assert_eq!(receipt_id.as_deref(), Some("rcpt_1"));

        let from_poll =
            resolve_timed_out_poll(make_state(executed_status, &digest), &digest, true).unwrap();
        let ActionOutcome::AlreadyExecuted {
            action_id: poll_id,
            receipt_id: poll_rcpt,
        } = from_poll
        else {
            panic!("expected already executed from poll for {executed_status}");
        };
        let mut step_receipt = None;
        let out = already_executed_output(
            poll_id,
            poll_rcpt,
            Some("rcpt_proposal".into()),
            &mut step_receipt,
        );
        assert_eq!(out.port, "approved");
        assert_eq!(
            out.value,
            json!({
                "decision": "approved",
                "actionId": "act_shared_1",
                "alreadyExecuted": true,
                "receiptId": "rcpt_1"
            })
        );
        assert_eq!(step_receipt.as_deref(), Some("rcpt_1"));

        assert_eq!(
            outcome_from_state(make_state(executed_status, &digest), false).err(),
            Some("ACTION_NOT_EXECUTABLE")
        );
        assert_eq!(
            resolve_timed_out_poll(make_state(executed_status, &digest), &digest, false).err(),
            Some("ACTION_NOT_EXECUTABLE")
        );
    }

    for failed_status in ["failed", "outcome_unknown"] {
        assert_eq!(
            outcome_from_state(make_state(failed_status, &digest), true).err(),
            Some("ACTION_NOT_EXECUTABLE")
        );
        assert_eq!(
            resolve_timed_out_poll(make_state(failed_status, &digest), &digest, true).err(),
            Some("ACTION_NOT_EXECUTABLE")
        );
    }

    let mut run: FlowRunInput = serde_json::from_value(json!({
        "org_id": "org_01",
        "flow_slug": "estate-vip-churn-rescue",
        "flow_version_id": "v1",
        "run_record_id": "run_1",
        "definition": {
            "schema": "archway.flows.definition.v1",
            "slug": "estate-vip-churn-rescue",
            "title": "VIP Churn Rescue",
            "tenant": {"connectProfileSlug": "store-primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [
                {
                    "id": "derive",
                    "type": "transform",
                    "output": {"key": "vip-rescue-approval:abc"}
                },
                {
                    "id": "approve_retention",
                    "type": "approval",
                    "ledgerAction": "subscriptions.apply.retention.offer.if.unchanged",
                    "target": "contract_456",
                    "idempotencyKey": {"$expr": "steps.derive.output.key"}
                },
                {"id": "done", "type": "noop"}
            ],
            "edges": [
                {"from": "start", "port": "out", "to": "derive"},
                {"from": "derive", "port": "out", "to": "approve_retention"},
                {"from": "approve_retention", "port": "approved", "to": "done"}
            ]
        },
        "trigger_event": {}
    }))
    .unwrap();
    let parsed_flow = run.take_definition(true, true, true, true).unwrap();
    assert_eq!(run.definition, Value::Null);
    let profile = parsed_flow.tenant.connect_profile_slug.as_str();
    assert_eq!(profile, "store-primary");

    let bad_node: NodeSpec = serde_json::from_value(json!({
        "id": "approve_retention",
        "type": "approval",
        "ledgerAction": "subscriptions.apply.retention.offer.if.unchanged",
        "target": "contract_456",
        "idempotencyKey": {"$expr": "steps.missing.output.key"}
    }))
    .unwrap();
    let legacy_req =
        build_proposal(&run, profile, &bad_node, &json!({}), json!({"a": 1}), false).unwrap();
    let ProposalRequest::Legacy(legacy_proposal) = legacy_req else {
        panic!("expected legacy proposal when unpatched");
    };
    let legacy_serialized = serde_json::to_value(&legacy_proposal).unwrap();
    assert_eq!(
        legacy_serialized,
        json!({"org_id": "org_01", "node_id": "approve_retention", "spec": {"a": 1}})
    );

    assert_eq!(
        build_proposal(&run, profile, &bad_node, &json!({}), json!({"a": 1}), true).err(),
        Some("INVALID_IDEMPOTENCY_KEY")
    );
    assert_eq!(
        build_proposal(
            &run,
            "   ",
            &parsed_flow.nodes[1],
            &json!({"steps": {"derive": {"output": {"key": "vip-rescue-approval:abc"}}}}),
            json!({"a": 1}),
            true,
        )
        .err(),
        Some("INVALID_IDEMPOTENCY_KEY")
    );

    let patched_req = build_proposal(
        &run,
        profile,
        &parsed_flow.nodes[1],
        &json!({"steps": {"derive": {"output": {"key": "vip-rescue-approval:abc"}}}}),
        json!({"a": 1}),
        true,
    )
    .unwrap();
    let ProposalRequest::CustomV2(patched_proposal) = patched_req else {
        panic!("expected ProposalV2 when patched with custom key");
    };
    assert_eq!(patched_proposal.idempotency_key, "vip-rescue-approval:abc");
    assert_eq!(patched_proposal.flow_slug, "estate-vip-churn-rescue");
    assert_eq!(patched_proposal.connect_profile_slug, "store-primary");
    assert_eq!(patched_proposal.org_id, "org_01");
    assert_eq!(patched_proposal.node_id, "approve_retention");
}

#[test]
fn effective_poll_interval_reconciles_custom_key_waiters_and_preserves_legacy() {
    assert_eq!(effective_poll_interval_sec(None, 86400, false), None);
    assert_eq!(effective_poll_interval_sec(Some(0), 86400, false), None);
    assert_eq!(
        effective_poll_interval_sec(Some(604801), 86400, false),
        None
    );
    assert_eq!(
        effective_poll_interval_sec(Some(15), 86400, false),
        Some(15)
    );

    assert_eq!(effective_poll_interval_sec(None, 86400, true), Some(30));
    assert_eq!(effective_poll_interval_sec(None, 12, true), Some(12));
    assert_eq!(effective_poll_interval_sec(None, 1, true), Some(1));
    assert_eq!(effective_poll_interval_sec(Some(0), 86400, true), Some(30));
    assert_eq!(
        effective_poll_interval_sec(Some(604801), 86400, true),
        Some(30)
    );
    assert_eq!(effective_poll_interval_sec(Some(10), 86400, true), Some(10));
    assert_eq!(
        effective_poll_interval_sec(Some(120), 86400, true),
        Some(120)
    );
}

#[tokio::test]
async fn execution_lease_coordinates_winner_loser_and_crash_takeover() {
    use flows_data::{DedupeDecision, InMemoryDedupeStore};
    use std::cell::Cell;

    let vectors = crate::ledger::conformance_vectors();
    let valid = &vectors["warrants"]["valid"];
    let claims = &valid["claims"];
    let action_id = claims["actionId"].as_str().unwrap();
    let digest = claims["payloadSha256"].as_str().unwrap();
    let warrant_token = valid["expectedToken"].clone();

    let approved_signal = |with_warrant: bool| LedgerDecisionSignal {
        org_id: Some("org_01".into()),
        action_id: action_id.to_owned(),
        decision: Decision::Approved,
        warrant: with_warrant.then(|| warrant_token.clone()),
        approver: None,
        receipt_id: Some("rcpt_sig".into()),
        reason: None,
    };
    let ledger_state = |status: &str, payload_sha256: &str, receipt: Option<&str>| ActionState {
        status: status.to_owned(),
        action_id: action_id.to_owned(),
        payload_sha256: payload_sha256.to_owned(),
        warrant: Some(warrant_token.clone()),
        approval_url: "https://review.example/act".to_owned(),
        receipt_id: receipt.map(str::to_owned),
    };

    let winner_sleeps = Cell::new(0usize);
    let winner_polls = Cell::new(0usize);
    let winner = acquire_execution_lease::<&'static str, _, _, _, _, _, _>(
        approved_signal(true),
        digest,
        MAX_APPROVAL_EXEC_LEASE_ROUNDS,
        Duration::from_secs(APPROVAL_EXEC_RETRY_WAIT_SEC),
        || async { Ok(true) },
        |_| {
            winner_sleeps.set(winner_sleeps.get() + 1);
            async { Ok(()) }
        },
        || {
            winner_polls.set(winner_polls.get() + 1);
            async { Ok(ledger_state("approved", digest, Some("rcpt_poll"))) }
        },
    )
    .await
    .ok()
    .expect("winner acquires lease");
    let LeaseStep::Owned(owned) = winner else {
        panic!("expected Owned for winner");
    };
    assert_eq!(winner_sleeps.get(), 0);
    assert_eq!(winner_polls.get(), 0);
    let normalized = normalize(
        owned.warrant.unwrap(),
        "org_01",
        &owned.action_id,
        digest,
        Binding::resolve(
            &mut governed_input(),
            &Config::new(),
            &Value::Null,
            "org_01",
        )
        .unwrap(),
        "high",
    )
    .unwrap();
    assert_eq!(normalized.claims.action_id, action_id);

    let loser_claims = Cell::new(0usize);
    let loser_sleeps = Cell::new(0usize);
    let loser = acquire_execution_lease::<&'static str, _, _, _, _, _, _>(
        approved_signal(true),
        digest,
        MAX_APPROVAL_EXEC_LEASE_ROUNDS,
        Duration::from_secs(APPROVAL_EXEC_RETRY_WAIT_SEC),
        || {
            loser_claims.set(loser_claims.get() + 1);
            async { Ok(false) }
        },
        |delay| {
            assert_eq!(delay, Duration::from_secs(APPROVAL_EXEC_RETRY_WAIT_SEC));
            loser_sleeps.set(loser_sleeps.get() + 1);
            async { Ok(()) }
        },
        || async { Ok(ledger_state("succeeded", digest, Some("rcpt_done"))) },
    )
    .await
    .ok()
    .expect("loser sees completed action");
    let LeaseStep::AlreadyExecuted {
        action_id: done_id,
        receipt_id: done_rcpt,
    } = loser
    else {
        panic!("expected AlreadyExecuted for loser");
    };
    assert_eq!(loser_claims.get(), 1);
    assert_eq!(loser_sleeps.get(), 1);
    let mut step_receipt = None;
    let out = already_executed_output(
        done_id,
        done_rcpt,
        Some("rcpt_prop".into()),
        &mut step_receipt,
    );
    assert_eq!(out.port, "approved");
    assert_eq!(out.value["alreadyExecuted"], json!(true));
    assert!(out.value.get("warrant").is_none());
    assert_eq!(out.value["receiptId"], json!("rcpt_done"));

    let store = InMemoryDedupeStore::new();
    let now = Cell::new(1_000u64);
    let key_hash = crate::activities::approval_exec_claim_key_hash("org_01", action_id).unwrap();
    let first_claim = store
        .check_and_mark_owned_at(
            "org_01",
            crate::activities::APPROVAL_EXEC_DEDUPE_SCOPE,
            &key_hash,
            APPROVAL_EXEC_LEASE_TTL_SEC,
            Some("crashed_owner"),
            now.get(),
        )
        .await
        .unwrap();
    assert_eq!(first_claim, DedupeDecision::Unique);

    let takeover_polls = Cell::new(0usize);
    let takeover = acquire_execution_lease::<&'static str, _, _, _, _, _, _>(
        approved_signal(false),
        digest,
        MAX_APPROVAL_EXEC_LEASE_ROUNDS,
        Duration::from_secs(APPROVAL_EXEC_RETRY_WAIT_SEC),
        || {
            let store = &store;
            let key_hash = &key_hash;
            let ts = now.get();
            async move {
                let decision = store
                    .check_and_mark_owned_at(
                        "org_01",
                        crate::activities::APPROVAL_EXEC_DEDUPE_SCOPE,
                        key_hash,
                        APPROVAL_EXEC_LEASE_TTL_SEC,
                        Some("runner_up_owner"),
                        ts,
                    )
                    .await
                    .map_err(|_| "DEDUPE_BACKEND_UNAVAILABLE")?;
                Ok(decision == DedupeDecision::Unique)
            }
        },
        |delay| {
            now.set(now.get() + delay.as_secs());
            async { Ok(()) }
        },
        || {
            takeover_polls.set(takeover_polls.get() + 1);
            async {
                Ok(ledger_state(
                    "approved",
                    digest,
                    Some("rcpt_still_approved"),
                ))
            }
        },
    )
    .await
    .ok()
    .expect("runner-up takes over after 60s lease expires");
    let LeaseStep::Owned(taken) = takeover else {
        panic!("expected Owned after crash lease expiry");
    };
    assert_eq!(takeover_polls.get(), 12);
    assert_eq!(now.get(), 1_060);
    assert!(taken.warrant.is_some());
    assert_eq!(taken.receipt_id.as_deref(), Some("rcpt_still_approved"));

    for bad_status in ["failed", "outcome_unknown"] {
        let res = acquire_execution_lease::<&'static str, _, _, _, _, _, _>(
            approved_signal(true),
            digest,
            MAX_APPROVAL_EXEC_LEASE_ROUNDS,
            Duration::from_secs(APPROVAL_EXEC_RETRY_WAIT_SEC),
            || async { Ok(false) },
            |_| async { Ok(()) },
            || async { Ok(ledger_state(bad_status, digest, None)) },
        )
        .await;
        assert!(matches!(
            res,
            Err(LeaseError::Code("ACTION_NOT_EXECUTABLE"))
        ));
    }

    let mismatch = acquire_execution_lease::<&'static str, _, _, _, _, _, _>(
        approved_signal(true),
        digest,
        MAX_APPROVAL_EXEC_LEASE_ROUNDS,
        Duration::from_secs(APPROVAL_EXEC_RETRY_WAIT_SEC),
        || async { Ok(false) },
        |_| async { Ok(()) },
        || async { Ok(ledger_state("succeeded", "wrong_digest", None)) },
    )
    .await;
    assert!(matches!(mismatch, Err(LeaseError::Code("ACTION_MISMATCH"))));

    let expired = acquire_execution_lease::<&'static str, _, _, _, _, _, _>(
        approved_signal(true),
        digest,
        MAX_APPROVAL_EXEC_LEASE_ROUNDS,
        Duration::from_secs(APPROVAL_EXEC_RETRY_WAIT_SEC),
        || async { Ok(false) },
        |_| async { Ok(()) },
        || async { Ok(ledger_state("expired", digest, None)) },
    )
    .await
    .ok()
    .unwrap();
    assert!(matches!(
        expired,
        LeaseStep::Terminal(LedgerDecisionSignal {
            decision: Decision::Expired,
            ..
        })
    ));

    let cancelled = acquire_execution_lease::<&'static str, _, _, _, _, _, _>(
        approved_signal(true),
        digest,
        MAX_APPROVAL_EXEC_LEASE_ROUNDS,
        Duration::from_secs(APPROVAL_EXEC_RETRY_WAIT_SEC),
        || async { Ok(false) },
        |_| async { Err("CANCELLED") },
        || async { Ok(ledger_state("approved", digest, None)) },
    )
    .await;
    assert!(matches!(cancelled, Err(LeaseError::Code("CANCELLED"))));

    let contended = acquire_execution_lease::<&'static str, _, _, _, _, _, _>(
        approved_signal(true),
        digest,
        3,
        Duration::from_secs(APPROVAL_EXEC_RETRY_WAIT_SEC),
        || async { Ok(false) },
        |_| async { Ok(()) },
        || async { Ok(ledger_state("approved", digest, None)) },
    )
    .await;
    assert!(matches!(
        contended,
        Err(LeaseError::Code("ACTION_NOT_EXECUTABLE"))
    ));
}
