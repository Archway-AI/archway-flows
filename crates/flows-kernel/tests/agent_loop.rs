use flows_kernel::{
    ValidateOptions, ir::FlowDefinitionV1, validate_flow_value, validate_flow_with_schemas_opts,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn pin(fill: &str) -> String {
    format!("sha256:{}", fill.repeat(64))
}

fn review() -> Value {
    json!({"id":"review","type":"approval","ledgerAction":"commerce.order.refund",
        "governedTool":"orders.refund","governedSchemaHash":pin("a"),
        "governedArgs":{"orderId":{"$expr":"trigger.order_id"},"amountCents":500},
        "risk":"high","target":{"$expr":"concat('order:', trigger.order_id)"},
        "subject":{"$expr":"trigger.user_id"},"expiresInSec":3600,
        "input":{"orderId":{"$expr":"trigger.order_id"}}})
}

fn flow(node: Value) -> Value {
    let mut definition = json!({"schema":"archway.flows.definition.v1","title":"Triage",
        "slug":"triage","tenant":{"connectProfileSlug":"shop_a"},
        "trigger":{"type":"manual","id":"start"},
        "nodes":[node],"edges":[{"from":"start","port":"out","to":"triage"}]});
    if definition["nodes"][0]["mutationPolicy"] == "warrant_required" {
        definition["nodes"].as_array_mut().unwrap().push(review());
        definition["edges"] = json!([{"from":"start","port":"out","to":"review"},
            {"from":"review","port":"approved","to":"triage"}]);
    }
    definition
}

fn approval_ref() -> Value {
    json!({"$expr":"steps.review.output.warrant"})
}

fn read_only() -> Value {
    json!({"id":"triage","type":"agent_loop","instructions":"Triage the ticket and summarize it.",
        "allowedTools":["tickets.lookup","orders.lookup"],"maxTurns":6,"maxTokens":8000,
        "timeoutMs":120000})
}

fn warranted() -> Value {
    let mut node = read_only();
    node.as_object_mut().unwrap().extend(
        json!({"allowedTools":["tickets.lookup","orders.refund"],
            "mutationPolicy":"warrant_required","sideEffects":"non_idempotent",
            "idempotencyKey":{"$expr":"steps.review.output.warrant.actionId"},
            "warrants":{"orders.refund":{"warrantRef":approval_ref(),
                "schemaHash":pin("a")}}})
        .as_object()
        .unwrap()
        .clone(),
    );
    node
}

fn with(mut node: Value, field: &str, value: Value) -> Value {
    node[field] = value;
    node
}

fn without(mut node: Value, field: &str) -> Value {
    node.as_object_mut().unwrap().remove(field);
    node
}

fn accepts(node: Value) {
    let report = validate_flow_value(&flow(node));
    assert!(report.valid && report.errors.is_empty(), "{report:?}");
}

fn rejects_at(node: Value, field: &str) {
    let report = validate_flow_value(&flow(node));
    let path = format!("nodes[0].{field}");
    assert!(
        !report.valid
            && report
                .errors
                .iter()
                .any(|issue| issue.code == "INVALID_AGENT_LOOP" && issue.path == path),
        "expected INVALID_AGENT_LOOP at {path}, got {report:?}"
    );
}

fn rejects(node: Value) {
    let report = validate_flow_value(&flow(node));
    assert!(!report.valid && !report.errors.is_empty(), "{report:?}");
}

fn loop_host(body: Value) -> Value {
    json!({"schema":"archway.flows.definition.v1","title":"Triage","slug":"triage",
        "tenant":{"connectProfileSlug":"shop_a"},
        "trigger":{"type":"manual","id":"start"},
        "nodes":[{"id":"each","type":"for_each","items":{"$expr":"trigger.tickets"},
            "maxItems":5,"body":body}],
        "edges":[{"from":"start","port":"out","to":"each"}]})
}

fn gated_body(key: &str) -> Value {
    json!({"nodes":[review(), with(warranted(), "idempotencyKey", json!({"$expr":key}))],
        "edges":[{"from":"review","port":"approved","to":"triage"}],"entry":"review"})
}

fn nested_gated_body(key: &str) -> Value {
    json!({"nodes":[{"id":"lines","type":"for_each","items":{"$expr":"loop.item.lines"},
        "maxItems":5,"body":gated_body(key)}],"entry":"lines"})
}

fn issues_at(definition: &Value, path: &str) -> Vec<(String, String)> {
    validate_flow_value(definition)
        .errors
        .iter()
        .filter(|issue| issue.path == path)
        .map(|issue| (issue.code.clone(), issue.message.clone()))
        .collect()
}

fn accepts_definition(definition: &Value) {
    let report = validate_flow_value(definition);
    assert!(report.valid && report.errors.is_empty(), "{report:?}");
}

#[test]
fn accepts_bounded_read_only_and_warranted_loops() {
    accepts(read_only());
    accepts(with(read_only(), "mutationPolicy", json!("read_only")));
    accepts(with(read_only(), "sideEffects", json!("none")));
    accepts(with(
        read_only(),
        "instructions",
        json!({"$expr":"trigger.goal"}),
    ));
    accepts(with(
        read_only(),
        "input",
        json!({"ticket":{"$expr":"trigger.ticket_id"}}),
    ));
    accepts(with(read_only(), "stopCondition", json!("TRIAGE_COMPLETE")));
    accepts(with(
        read_only(),
        "stopCondition",
        json!({"op":"gte","path":"turn","value":3}),
    ));
    accepts(with(
        read_only(),
        "outputSchema",
        json!({"type":"object","required":["summary"],"additionalProperties":false,
            "properties":{"summary":{"type":"string","maxLength":2000}}}),
    ));
    accepts(warranted());
    for (field, bound) in [
        ("maxTurns", 1),
        ("maxTurns", 25),
        ("maxTokens", 512),
        ("maxTokens", 200_000),
        ("timeoutMs", 1_000),
        ("timeoutMs", 300_000),
    ] {
        accepts(with(read_only(), field, json!(bound)));
    }
    let decoded: FlowDefinitionV1 = serde_json::from_value(flow(warranted())).unwrap();
    assert_eq!(serde_json::to_value(decoded).unwrap(), flow(warranted()));
}

#[test]
fn rejects_missing_or_out_of_range_bounds() {
    for field in ["maxTurns", "maxTokens", "timeoutMs"] {
        rejects_at(without(read_only(), field), field);
        for bad in [json!(null), json!("5"), json!(2.5), json!(-1), json!(true)] {
            rejects_at(with(read_only(), field, bad), field);
        }
    }
    for (field, bad) in [
        ("maxTurns", 0),
        ("maxTurns", 26),
        ("maxTokens", 511),
        ("maxTokens", 200_001),
        ("timeoutMs", 999),
        ("timeoutMs", 300_001),
    ] {
        rejects_at(with(read_only(), field, json!(bad)), field);
    }
}

#[test]
fn rejects_unbounded_instructions_and_tool_lists() {
    rejects_at(without(read_only(), "instructions"), "instructions");
    for bad in [
        json!(""),
        json!("   "),
        json!("x".repeat(16_001)),
        json!(7),
        json!({"$expr":"trigger.goal","extra":true}),
    ] {
        rejects_at(with(read_only(), "instructions", bad), "instructions");
    }
    accepts(with(read_only(), "instructions", json!("x".repeat(16_000))));
    rejects_at(without(read_only(), "allowedTools"), "allowedTools");
    let many: Vec<String> = (0..33).map(|i| format!("tool.read_{i}")).collect();
    for bad in [
        json!([]),
        json!("tickets.lookup"),
        json!([""]),
        json!(["bad tool"]),
        json!([42]),
        json!(["tickets.lookup", "tickets.lookup"]),
        json!(many),
    ] {
        rejects_at(with(read_only(), "allowedTools", bad), "allowedTools");
    }
    accepts(with(read_only(), "allowedTools", json!(many[..32])));
}

#[test]
fn mutation_policy_binds_warrants_side_effects_and_idempotency() {
    rejects_at(
        with(read_only(), "mutationPolicy", json!("always")),
        "mutationPolicy",
    );
    rejects_at(
        with(read_only(), "mutationPolicy", json!(null)),
        "mutationPolicy",
    );
    rejects_at(
        with(read_only(), "sideEffects", json!("non_idempotent")),
        "sideEffects",
    );
    rejects_at(
        with(read_only(), "warrants", warranted()["warrants"].clone()),
        "warrants",
    );
    rejects_at(without(warranted(), "warrants"), "warrants");
    rejects_at(with(warranted(), "warrants", json!({})), "warrants");
    rejects_at(without(warranted(), "sideEffects"), "sideEffects");
    rejects_at(
        with(warranted(), "sideEffects", json!("none")),
        "sideEffects",
    );
    rejects(without(warranted(), "idempotencyKey"));
    rejects(with(warranted(), "idempotencyKey", json!("literal")));
    for bad in [
        json!({"orders.cancel":{"warrantRef":approval_ref(),"schemaHash":pin("a")}}),
        json!({"orders.refund":{"warrantRef":approval_ref()}}),
        json!({"orders.refund":{"schemaHash":pin("a")}}),
        json!({"orders.refund":{"warrantRef":"","schemaHash":pin("a")}}),
        json!({"orders.refund":{"warrantRef":approval_ref(),"schemaHash":"sha256:abc"}}),
        json!({"orders.refund":{"warrantRef":approval_ref(),"schemaHash":pin("A")}}),
        json!({"orders.refund":{"warrantRef":approval_ref(),"schemaHash":pin("a"),
            "extra":1}}),
        json!([{"warrantRef":approval_ref(),"schemaHash":pin("a")}]),
    ] {
        rejects_at(with(warranted(), "warrants", bad), "warrants");
    }
}

#[test]
fn warrant_refs_must_name_an_upstream_approval_warrant() {
    for bad in [
        json!("steps.review.output.warrant"),
        json!("approval-step"),
        json!({"$expr":"trigger.warrant"}),
        json!({"$expr":"steps.review.output"}),
        json!({"$expr":"steps.review.output.warrant.actionId"}),
        json!({"$expr":"steps.review.output.decision"}),
        json!({"$expr":"steps.missing.output.warrant"}),
        json!({"$expr":"steps.triage.output.warrant"}),
        json!({"$expr":"coalesce(steps.review.output.warrant, trigger.warrant)"}),
        json!({"$expr":" steps.review.output.warrant"}),
    ] {
        rejects_at(
            with(
                warranted(),
                "warrants",
                json!({"orders.refund":{"warrantRef":bad,"schemaHash":pin("a")}}),
            ),
            "warrants",
        );
    }
    let mut detached = flow(warranted());
    detached["edges"] = json!([{"from":"start","port":"out","to":"triage"},
        {"from":"start","port":"out","to":"review"}]);
    let report = validate_flow_value(&detached);
    assert!(!report.valid, "{report:?}");
}

#[test]
fn rejects_unsafe_output_schemas_and_stop_conditions() {
    for bad in [
        json!({}),
        json!({"type":"string"}),
        json!({"type":"object"}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"(a+)+$"}}}),
        json!({"type":"object","properties":{"a":{"$ref":"#/defs/a"}}}),
        json!({"type":"object","properties":{"a":{"type":"decimal"}}}),
        json!([]),
        json!(null),
    ] {
        rejects_at(with(read_only(), "outputSchema", bad), "outputSchema");
    }
    for bad in [json!(""), json!("  "), json!("x".repeat(257))] {
        rejects_at(with(read_only(), "stopCondition", bad), "stopCondition");
    }
    rejects(with(read_only(), "stopCondition", json!({"op":"matches"})));
    rejects(with(read_only(), "stopCondition", json!(7)));
}

#[test]
fn rejects_raw_secrets_and_unknown_references() {
    let token = ["sk", "live", "123456789012345678901234"].join("_");
    rejects(with(
        read_only(),
        "instructions",
        json!(format!("Authenticate with {token}")),
    ));
    rejects(with(read_only(), "input", json!({"note": token})));
    rejects(with(
        read_only(),
        "instructions",
        json!({"$expr":"steps.missing.output.goal"}),
    ));
    rejects(with(
        read_only(),
        "input",
        json!({"x":{"$expr":"loop.item.id"}}),
    ));
}

#[test]
fn bounds_apply_inside_loop_bodies() {
    let mut inner = with(read_only(), "id", json!("inner"));
    inner["input"] = json!({"item":{"$expr":"loop.item.id"}});
    let host = |inner: Value| {
        let mut wrapped = flow(json!({"id":"triage","type":"for_each",
            "items":{"$expr":"trigger.tickets"},"body":[inner]}));
        wrapped["nodes"][0]["maxItems"] = json!(5);
        wrapped
    };
    let report = validate_flow_value(&host(inner.clone()));
    assert!(report.valid, "{report:?}");
    let report = validate_flow_value(&host(with(inner, "maxTurns", json!(99))));
    assert!(
        report
            .errors
            .iter()
            .any(|issue| issue.code == "INVALID_AGENT_LOOP"),
        "{report:?}"
    );
}

#[test]
fn graph_form_loop_bodies_expose_their_approvals_to_warranted_loops() {
    let host = |body: Value| {
        json!({"schema":"archway.flows.definition.v1","title":"Triage","slug":"triage",
            "tenant":{"connectProfileSlug":"shop_a"},
            "trigger":{"type":"manual","id":"start"},
            "nodes":[{"id":"each","type":"for_each","items":{"$expr":"trigger.tickets"},
                "maxItems":5,"body":body}],
            "edges":[{"from":"start","port":"out","to":"each"}]})
    };
    let edges = json!([{"from":"review","port":"approved","to":"triage"}]);
    let keyed = with(
        warranted(),
        "idempotencyKey",
        json!({"$expr":"concat(steps.review.output.warrant.actionId, ':', loop.index)"}),
    );
    let graph = host(json!({"nodes":[review(), keyed],"edges":edges,"entry":"review"}));
    let report = validate_flow_value(&graph);
    assert!(report.valid && report.errors.is_empty(), "{report:?}");
    serde_json::from_value::<FlowDefinitionV1>(graph).unwrap();

    let mut detached = warranted();
    detached["warrants"]["orders.refund"]["warrantRef"] =
        json!({"$expr":"steps.missing.output.warrant"});
    let report = validate_flow_value(&host(
        json!({"nodes":[review(), detached],"edges":edges,"entry":"review"}),
    ));
    assert!(
        report
            .errors
            .iter()
            .any(|issue| issue.code == "INVALID_AGENT_LOOP"
                && issue.path == "nodes[0].body.nodes[1].warrants"),
        "{report:?}"
    );
}

#[test]
fn loop_body_agent_loops_only_see_approvals_from_their_own_body() {
    let host = |body: Value| {
        json!({"schema":"archway.flows.definition.v1","title":"Triage","slug":"triage",
            "tenant":{"connectProfileSlug":"shop_a"},
            "trigger":{"type":"manual","id":"start"},
            "nodes":[review(), {"id":"each","type":"for_each",
                "items":{"$expr":"trigger.tickets"},"maxItems":5,"body":body}],
            "edges":[{"from":"start","port":"out","to":"review"},
                {"from":"review","port":"approved","to":"each"}]})
    };
    let rejected_at = |definition: &Value, path: &str| {
        let report = validate_flow_value(definition);
        assert!(
            !report.valid
                && report
                    .errors
                    .iter()
                    .any(|issue| issue.code == "INVALID_AGENT_LOOP" && issue.path == path),
            "expected INVALID_AGENT_LOOP at {path}, got {report:?}"
        );
    };
    rejected_at(
        &host(json!({"nodes":[warranted()],"entry":"triage"})),
        "nodes[1].body.nodes[0].warrants",
    );
    rejected_at(&host(json!([warranted()])), "nodes[1].body[0].warrants");

    let inner = json!({"id":"inner","type":"for_each","items":{"$expr":"loop.item.lines"},
        "maxItems":5,"body":{"nodes":[warranted()],"entry":"triage"}});
    let mut nested = host(json!({"nodes":[with(review(), "id", json!("gate")), inner],
        "edges":[{"from":"gate","port":"approved","to":"inner"}],"entry":"gate"}));
    nested["nodes"][1]["body"]["nodes"][1]["body"]["nodes"][0]["warrants"]["orders.refund"]["warrantRef"] =
        json!({"$expr":"steps.gate.output.warrant"});
    rejected_at(&nested, "nodes[1].body.nodes[1].body.nodes[0].warrants");

    let mut scoped = review();
    scoped["id"] = json!("gate");
    let mut local = warranted();
    local["warrants"]["orders.refund"]["warrantRef"] = json!({"$expr":"steps.gate.output.warrant"});
    local["idempotencyKey"] =
        json!({"$expr":"concat(steps.gate.output.warrant.actionId, ':', loop.index)"});
    let accepted = host(json!({"nodes":[scoped, local],
        "edges":[{"from":"gate","port":"approved","to":"triage"}],"entry":"gate"}));
    let report = validate_flow_value(&accepted);
    assert!(
        !report
            .errors
            .iter()
            .any(|issue| issue.code == "INVALID_AGENT_LOOP"),
        "{report:?}"
    );
}

#[test]
fn warranted_loops_in_for_each_bodies_need_per_item_idempotency_keys() {
    let direct = "nodes[0].body.nodes[1].idempotencyKey";
    let nested = "nodes[0].body.nodes[0].body.nodes[1].idempotencyKey";
    assert_eq!(
        issues_at(&loop_host(gated_body("trigger.event_id")), direct),
        [(
            "LOOP_INVARIANT_IDEMPOTENCY_KEY".to_string(),
            "Warranted agent loop mutation inside a for_each loop must include per-item identity (such as concat(trigger.event_id, ':', loop.item.id) or concat(trigger.event_id, ':', loop.index)) in idempotencyKey.".to_string()
        )]
    );
    assert_eq!(
        issues_at(&loop_host(nested_gated_body("trigger.event_id")), nested),
        [(
            "NESTED_LOOP_IDEMPOTENCY_KEY".to_string(),
            "Warranted agent loop mutation inside nested for_each loops must include a globally unique per-item field (such as concat(trigger.event_id, ':', loop.item.id)) because inner loop.index resets per outer iteration.".to_string()
        )]
    );
    assert_eq!(
        issues_at(
            &loop_host(nested_gated_body(
                "concat(trigger.event_id, ':', loop.index)"
            )),
            nested
        )
        .iter()
        .map(|(code, _)| code.as_str())
        .collect::<Vec<_>>(),
        ["NESTED_LOOP_IDEMPOTENCY_KEY"]
    );
    for body in [
        gated_body("concat(trigger.event_id, ':', loop.index)"),
        gated_body("concat(trigger.event_id, ':', loop.item.id)"),
        nested_gated_body("concat(trigger.event_id, ':', loop.item.id)"),
        json!([read_only()]),
    ] {
        accepts_definition(&loop_host(body));
    }
    accepts(with(
        warranted(),
        "idempotencyKey",
        json!({"$expr":"trigger.event_id"}),
    ));
}

#[test]
fn legacy_http_replay_still_enforces_per_item_warranted_loop_keys() {
    let report = validate_flow_with_schemas_opts(
        &loop_host(gated_body("trigger.event_id")),
        &BTreeMap::new(),
        ValidateOptions {
            allow_legacy_http: true,
            ..ValidateOptions::default()
        },
    );
    assert!(
        !report.valid
            && report.errors.iter().any(|issue| {
                issue.code == "LOOP_INVARIANT_IDEMPOTENCY_KEY"
                    && issue.path == "nodes[0].body.nodes[1].idempotencyKey"
            }),
        "{report:?}"
    );
}

fn edge_defined_loop(nodes: Value, edges: Value) -> Value {
    json!({"schema":"archway.flows.definition.v1","title":"Triage","slug":"triage",
        "tenant":{"connectProfileSlug":"shop_a"},
        "trigger":{"type":"manual","id":"start"},
        "nodes":nodes,"edges":edges})
}

#[test]
fn edge_defined_for_each_scopes_warrant_approvals_to_the_loop_body() {
    let each = json!({"id":"each","type":"for_each","items":{"$expr":"trigger.tickets"},
        "maxItems":5});
    let per_item = |step: &str| json!({"$expr":format!("concat(steps.{step}.output.warrant.actionId, ':', loop.index)")});
    let before_loop = edge_defined_loop(
        json!([
            review(),
            each,
            with(warranted(), "idempotencyKey", per_item("review"))
        ]),
        json!([{"from":"start","port":"out","to":"review"},
            {"from":"review","port":"approved","to":"each"},
            {"from":"each","port":"item","to":"triage"}]),
    );
    let report = validate_flow_value(&before_loop);
    assert!(
        !report.valid
            && report.errors.iter().any(
                |issue| issue.code == "INVALID_AGENT_LOOP" && issue.path == "nodes[2].warrants"
            ),
        "{report:?}"
    );

    let mut gate = review();
    gate["id"] = json!("gate");
    let mut inside = with(warranted(), "idempotencyKey", per_item("gate"));
    inside["warrants"]["orders.refund"]["warrantRef"] =
        json!({"$expr":"steps.gate.output.warrant"});
    accepts_definition(&edge_defined_loop(
        json!([each, gate, inside]),
        json!([{"from":"start","port":"out","to":"each"},
            {"from":"each","port":"item","to":"gate"},
            {"from":"gate","port":"approved","to":"triage"}]),
    ));
}

#[test]
fn sequence_form_loop_bodies_reject_approval_nodes() {
    let key = "concat(steps.review.output.warrant.actionId, ':', loop.index)";
    let sequence = loop_host(json!([
        review(),
        with(warranted(), "idempotencyKey", json!({ "$expr": key }))
    ]));
    let report = validate_flow_value(&sequence);
    assert!(
        !report.valid
            && report
                .errors
                .iter()
                .any(|issue| issue.code == "INVALID_APPROVAL_SCOPE"
                    && issue.path == "nodes[0].body[0]"),
        "{report:?}"
    );
    accepts_definition(&loop_host(gated_body(key)));
}

#[test]
fn warranted_tool_mappings_must_match_the_approval_governed_binding() {
    let rejected = |definition: &Value| {
        let report = validate_flow_value(definition);
        assert!(
            !report.valid
                && report
                    .errors
                    .iter()
                    .any(|issue| issue.code == "INVALID_AGENT_LOOP"
                        && issue.path == "nodes[0].warrants"),
            "{report:?}"
        );
    };
    let mut other_tool = flow(warranted());
    other_tool["nodes"][1]["governedTool"] = json!("orders.cancel");
    rejected(&other_tool);
    let mut other_hash = flow(warranted());
    other_hash["nodes"][1]["governedSchemaHash"] = json!(pin("b"));
    rejected(&other_hash);
}

#[test]
fn integral_float_bounds_validate_exactly_like_the_worker_parses_them() {
    let mut exact = read_only();
    exact["maxTurns"] = json!(4.0);
    exact["maxTokens"] = json!(1024.0);
    exact["timeoutMs"] = json!(30000.0);
    accepts(exact);
    for (field, value) in [
        ("maxTurns", json!(4.5)),
        ("maxTurns", json!(-4.0)),
        ("maxTokens", json!(1024.5)),
        ("timeoutMs", json!(30000.25)),
        ("timeoutMs", json!(1e19)),
    ] {
        rejects_at(with(read_only(), field, value), field);
    }
}

fn legacy_http() -> Value {
    json!({"id":"notify","type":"http_request","method":"GET",
        "url":"https://api.example.com/notify","sideEffects":"none"})
}

#[test]
fn approval_scope_only_rejects_sequence_bodies_that_contain_an_agent_loop() {
    accepts_definition(&loop_host(json!([review(), legacy_http()])));
    accepts_definition(&loop_host(
        json!({"nodes":[review(), legacy_http()],"entry":"review"}),
    ));

    let sequence = loop_host(json!([review(), read_only_loop()]));
    let graph_without_edges = loop_host(json!({"nodes":[review(), read_only_loop()],
        "entry":"review"}));
    for (definition, path) in [
        (sequence, "nodes[0].body[0]"),
        (graph_without_edges, "nodes[0].body.nodes[0]"),
    ] {
        let report = validate_flow_value(&definition);
        assert!(
            !report.valid
                && report
                    .errors
                    .iter()
                    .any(|issue| issue.code == "INVALID_APPROVAL_SCOPE" && issue.path == path),
            "{report:?}"
        );
    }
}

fn read_only_loop() -> Value {
    with(read_only(), "id", json!("inner"))
}

#[test]
fn tool_output_temperature_and_unicode_whitespace_bounds_are_enforced() {
    accepts(with(read_only(), "maxToolOutputBytes", json!(1)));
    accepts(with(read_only(), "maxToolOutputBytes", json!(524_288)));
    accepts(with(read_only(), "temperature", json!(0)));
    accepts(with(read_only(), "temperature", json!(2.0)));
    for bytes in [json!(0), json!(524_289), json!(-1), json!(1.5), json!("9")] {
        rejects_at(
            with(read_only(), "maxToolOutputBytes", bytes),
            "maxToolOutputBytes",
        );
    }
    for temperature in [json!(-0.1), json!(2.01), json!("0.5"), json!(null)] {
        rejects_at(with(read_only(), "temperature", temperature), "temperature");
    }
    rejects_at(
        with(read_only(), "instructions", json!("\u{a0}\u{2003}")),
        "instructions",
    );
    rejects_at(
        with(read_only(), "stopCondition", json!("\u{a0}")),
        "stopCondition",
    );
}

#[test]
fn a_warranted_loop_requires_a_dynamic_idempotency_key_at_its_own_path() {
    rejects_at(without(warranted(), "idempotencyKey"), "idempotencyKey");
    rejects_at(
        with(warranted(), "idempotencyKey", json!({"$expr":"'fixed'"})),
        "idempotencyKey",
    );
    rejects_at(
        with(warranted(), "idempotencyKey", json!("literal")),
        "idempotencyKey",
    );
}

#[test]
fn approval_target_and_warranted_agent_loop_governed_args_are_enforced_with_legacy_opt_out() {
    // Missing target on approval gating warranted agent_loop
    let mut missing_target = flow(warranted());
    missing_target["nodes"][1]
        .as_object_mut()
        .unwrap()
        .remove("target");
    let report = validate_flow_value(&missing_target);
    assert!(!report.valid, "missing target must fail");
    assert!(
        report
            .errors
            .iter()
            .any(|e| e.code == "INVALID_APPROVAL" && e.path == "nodes[1].target"),
        "{report:?}"
    );

    // Blank / non-string / non-expr target on approval
    for bad_target in [json!(""), json!("   "), json!(null), json!(42), json!({})] {
        let mut bad = flow(warranted());
        bad["nodes"][1]["target"] = bad_target.clone();
        let report = validate_flow_value(&bad);
        assert!(
            report
                .errors
                .iter()
                .any(|e| e.code == "INVALID_APPROVAL" && e.path == "nodes[1].target"),
            "bad target {bad_target}: {report:?}"
        );
    }

    // Missing or empty governedArgs on approval gating warranted agent_loop
    let mut missing_args = flow(warranted());
    missing_args["nodes"][1]
        .as_object_mut()
        .unwrap()
        .remove("governedArgs");
    let report = validate_flow_value(&missing_args);
    assert!(!report.valid, "missing governedArgs must fail");
    assert!(
        report
            .errors
            .iter()
            .any(|e| e.code == "INVALID_AGENT_LOOP" && e.path == "nodes[0].warrants"),
        "{report:?}"
    );

    let mut empty_args = flow(warranted());
    empty_args["nodes"][1]["governedArgs"] = json!({});
    let report = validate_flow_value(&empty_args);
    assert!(!report.valid, "empty governedArgs must fail");
    assert!(
        report
            .errors
            .iter()
            .any(|e| e.code == "INVALID_AGENT_LOOP" && e.path == "nodes[0].warrants"),
        "{report:?}"
    );

    // Missing governedTool / governedSchemaHash on approval gating warranted agent_loop
    let mut missing_tool = flow(warranted());
    missing_tool["nodes"][1]
        .as_object_mut()
        .unwrap()
        .remove("governedTool");
    let report = validate_flow_value(&missing_tool);
    assert!(
        report
            .errors
            .iter()
            .any(|e| e.code == "INVALID_AGENT_LOOP" && e.path == "nodes[0].warrants"),
        "{report:?}"
    );

    // Legacy replay option keeps historical snapshots replaying cleanly
    let legacy_opts = ValidateOptions {
        allow_legacy_approvals: true,
        ..ValidateOptions::default()
    };
    assert!(
        validate_flow_with_schemas_opts(&missing_target, &Default::default(), legacy_opts).valid
    );
    assert!(validate_flow_with_schemas_opts(&missing_args, &Default::default(), legacy_opts).valid);

    // WASM dispatch refuses allowLegacyApprovals
    let wasm_res = flows_kernel::wasm::dispatch_validate_flow_with_schemas(&json!({
        "flow": missing_target,
        "schemas": {},
        "options": { "allowLegacyApprovals": true }
    }));
    assert_eq!(wasm_res["ok"], json!(false));
    assert_eq!(wasm_res["error"]["code"], json!("INVALID_INPUT"));
}
