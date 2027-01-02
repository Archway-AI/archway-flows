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

#[test]
fn v26_plain_approval_governed_agent_and_unified_alias_contracts() {
    let plain_flow = |approval: Value| {
        json!({
            "schema": "archway.flows.definition.v1",
            "title": "Plain Approval Check",
            "slug": "plain-approval-check",
            "tenant": { "connectProfileSlug": "store-primary" },
            "trigger": { "id": "start", "type": "manual" },
            "nodes": [approval],
            "edges": [{ "from": "start", "port": "out", "to": "a" }]
        })
    };

    // V26-P1-01: all five runtime-fatal plain approval shapes are rejected at publish time
    for (label, approval, expected_code, expected_path) in [
        (
            "bare approval",
            json!({"id":"a","type":"approval"}),
            "INVALID_APPROVAL",
            "nodes[0].ledgerAction",
        ),
        (
            "only target",
            json!({"id":"a","type":"approval","target":"ord_1"}),
            "INVALID_APPROVAL",
            "nodes[0].ledgerAction",
        ),
        (
            "only ledgerAction",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review"}),
            "INVALID_APPROVAL",
            "nodes[0].target",
        ),
        (
            "blank ledgerAction",
            json!({"id":"a","type":"approval","ledgerAction":"   ","target":"ord_1"}),
            "INVALID_APPROVAL",
            "nodes[0].ledgerAction",
        ),
        (
            "null ledgerAction",
            json!({"id":"a","type":"approval","ledgerAction":null,"target":"ord_1"}),
            "INVALID_APPROVAL",
            "nodes[0].ledgerAction",
        ),
        (
            "null target",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":null}),
            "INVALID_APPROVAL",
            "nodes[0].target",
        ),
        (
            "expiry 0",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","expiresInSec":0}),
            "INVALID_EXPIRY",
            "nodes[0].expiresInSec",
        ),
        (
            "expiry negative",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","expiresInSec":-1}),
            "INVALID_EXPIRY",
            "nodes[0].expiresInSec",
        ),
        (
            "expiry float",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","expiresInSec":1.5}),
            "INVALID_EXPIRY",
            "nodes[0].expiresInSec",
        ),
        (
            "expiry > 604800",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","expiresInSec":604801}),
            "INVALID_EXPIRY",
            "nodes[0].expiresInSec",
        ),
        (
            "expiry null",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","expiresInSec":null}),
            "INVALID_EXPIRY",
            "nodes[0].expiresInSec",
        ),
        (
            "expiry string",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","expiresInSec":"3600"}),
            "INVALID_EXPIRY",
            "nodes[0].expiresInSec",
        ),
        (
            "input array",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","input":[]}),
            "INVALID_APPROVAL",
            "nodes[0].input",
        ),
        (
            "input null",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","input":null}),
            "INVALID_APPROVAL",
            "nodes[0].input",
        ),
        (
            "input string",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","input":"str"}),
            "INVALID_APPROVAL",
            "nodes[0].input",
        ),
        (
            "input number",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","input":123}),
            "INVALID_APPROVAL",
            "nodes[0].input",
        ),
    ] {
        let report = validate_flow_value(&plain_flow(approval));
        assert!(!report.valid, "{label} must fail: {report:?}");
        assert!(
            report
                .errors
                .iter()
                .any(|e| e.code == expected_code && e.path == expected_path),
            "{label}: expected ({expected_code}, {expected_path}), got {report:?}"
        );
    }

    // Valid plain approvals (default expiry, min=1, max=604800, plain object input) pass
    for valid_approval in [
        json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1"}),
        json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":{"$expr":"trigger.id"},"expiresInSec":1,"input":{}}),
        json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"ord_1","expiresInSec":604800,"input":{"orderId":"ord_1"}}),
    ] {
        let report = validate_flow_value(&plain_flow(valid_approval.clone()));
        assert!(
            report.valid,
            "valid approval {valid_approval} failed: {report:?}"
        );
    }

    // Legacy replay opt-out preserves historical bare approvals
    let legacy_opts = ValidateOptions {
        allow_legacy_approvals: true,
        ..ValidateOptions::default()
    };
    assert!(
        validate_flow_with_schemas_opts(
            &plain_flow(json!({"id":"a","type":"approval"})),
            &Default::default(),
            legacy_opts
        )
        .valid
    );

    // V26-P1-02: governed `agent` (shopify-warranted-agent-capture) tool-binding parity
    let shopify_agent_flow = |approval: Value, agent_override: Option<Value>| {
        let mut agent = json!({
            "id": "triage_and_capture",
            "type": "agent",
            "instructions": "Inspect the Shopify order and capture the approved payment only if the authorized balance is still open.",
            "input": { "orderId": { "$expr": "trigger.payload.id" } },
            "allowedTools": ["shopify_get_order", "shopify_capture_payment"],
            "schemaHashes": {
                "shopify_get_order": "sha256:60b186462a419b272936f5f8bd73ba31c6d04f92778aeb4cd3fc77be39db7dc0",
                "shopify_capture_payment": "sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca"
            },
            "allowGovernedWrites": true,
            "warrantRef": { "$expr": "steps.approve_capture.output.warrant" },
            "sideEffects": "non_idempotent",
            "idempotencyKey": { "$expr": "concat('capture:', trigger.payload.id)" },
            "maxSteps": 4,
            "timeoutMs": 30000,
            "outputSchema": {
                "type": "object",
                "properties": {
                    "captured": { "type": "boolean" },
                    "summary": { "type": "string" }
                },
                "required": ["captured", "summary"],
                "additionalProperties": false
            }
        });
        if let Some(patch) = agent_override {
            for (k, v) in patch.as_object().unwrap() {
                agent[k] = v.clone();
            }
        }
        json!({
            "schema": "archway.flows.definition.v1",
            "slug": "shopify-warranted-agent-capture",
            "title": "Warranted Agent Payment Capture",
            "tenant": { "connectProfileSlug": "store-primary" },
            "trigger": {
                "id": "on_order_created",
                "type": "webhook",
                "provider": "shopify",
                "eventTypes": ["orders/create"]
            },
            "nodes": [approval, agent],
            "edges": [
                { "from": "on_order_created", "port": "out", "to": "approve_capture" },
                { "from": "approve_capture", "port": "approved", "to": "triage_and_capture" }
            ]
        })
    };

    let base_shopify_approval = json!({
        "id": "approve_capture",
        "type": "approval",
        "ledgerAction": "shopify.order.capture_payment",
        "target": { "$expr": "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
        "governedTool": "shopify_capture_payment",
        "governedSchemaHash": "sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca",
        "governedArgs": {
            "order_id": { "$expr": "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))" },
            "amount": { "$expr": "trigger.payload.total_price" },
            "currency": { "$expr": "trigger.payload.currency" }
        },
        "expiresInSec": 3600
    });

    assert!(validate_flow_value(&shopify_agent_flow(base_shopify_approval.clone(), None)).valid);

    let mut missing_tool = base_shopify_approval.clone();
    missing_tool.as_object_mut().unwrap().remove("governedTool");
    let report = validate_flow_value(&shopify_agent_flow(missing_tool.clone(), None));
    assert!(
        !report.valid,
        "missing governedTool on governed agent must fail"
    );
    assert!(
        report
            .errors
            .iter()
            .any(|e| e.code == "INVALID_AGENT" && e.path == "nodes[1].warrantRef"),
        "{report:?}"
    );
    // Legacy replay opt-out still allows missing governedTool on historical snapshots
    assert!(
        validate_flow_with_schemas_opts(
            &shopify_agent_flow(missing_tool.clone(), None),
            &Default::default(),
            legacy_opts
        )
        .valid
    );

    let mut not_in_allowlist = base_shopify_approval.clone();
    not_in_allowlist["governedTool"] = json!("not_in_allowlist");
    let report = validate_flow_value(&shopify_agent_flow(not_in_allowlist, None));
    assert!(!report.valid, "governedTool outside allowedTools must fail");
    assert!(
        report
            .errors
            .iter()
            .any(|e| e.code == "INVALID_AGENT" && e.path == "nodes[1].warrantRef"),
        "{report:?}"
    );

    // Single valid alias in input.tool passes cleanly
    let mut input_tool_only = missing_tool.clone();
    input_tool_only["input"] = json!({"tool": "shopify_capture_payment"});
    assert!(
        validate_flow_value(&shopify_agent_flow(input_tool_only, None)).valid,
        "single valid input.tool alias must pass"
    );

    // Top-level null governedTool must NOT fall back to input.governedTool
    let mut null_top_tool = base_shopify_approval.clone();
    null_top_tool["governedTool"] = json!(null);
    null_top_tool["input"] = json!({"governedTool": "shopify_capture_payment"});
    assert!(!validate_flow_value(&shopify_agent_flow(null_top_tool, None)).valid);

    // Conflicting governedTool vs input.tool must fail
    let mut conflict_tool = base_shopify_approval.clone();
    conflict_tool["input"] = json!({"tool": "shopify_get_order"});
    assert!(!validate_flow_value(&shopify_agent_flow(conflict_tool, None)).valid);

    // Mismatched governedSchemaHash vs agent.schemaHashes[governedTool] must fail
    let mut mismatch_hash = base_shopify_approval.clone();
    mismatch_hash["governedSchemaHash"] = json!(pin("f"));
    assert!(!validate_flow_value(&shopify_agent_flow(mismatch_hash, None)).valid);

    // V26-P2-02: exact governedArgs null + input.governedArgs repro and conflict matrix on agent_loop
    let mut repro = flow(warranted());
    let saved_args = repro["nodes"][1]["governedArgs"].clone();
    repro["nodes"][1]["input"] = json!({"governedArgs": saved_args});
    repro["nodes"][1]["governedArgs"] = json!(null);
    let report = validate_flow_value(&repro);
    assert!(
        !report.valid,
        "governedArgs: null + input.governedArgs must fail"
    );

    let mut null_in_input = flow(warranted());
    null_in_input["nodes"][1]["input"] = json!({"governedArgs": null});
    assert!(!validate_flow_value(&null_in_input).valid);

    let mut conflict_args = flow(warranted());
    conflict_args["nodes"][1]["input"] = json!({"_governed_args": {"orderId": "other"}});
    assert!(!validate_flow_value(&conflict_args).valid);

    let mut equal_reordered_args = flow(warranted());
    equal_reordered_args["nodes"][1]["input"] = json!({
        "_governed_args": {"amountCents": 500, "orderId": {"$expr": "trigger.order_id"}}
    });
    assert!(
        validate_flow_value(&equal_reordered_args).valid,
        "structurally equal reordered _governed_args alias must pass"
    );
}

#[test]
fn v27_static_approval_expr_governed_dominance_agent_bounds_and_whitespace_parity() {
    let valid_pin = pin("a");
    let plain_approval = |approval: Value| {
        json!({
            "schema": "archway.flows.definition.v1",
            "slug": "v27-approval-check",
            "title": "V27 Approval Check",
            "tenant": { "connectProfileSlug": "store-primary" },
            "trigger": { "id": "start", "type": "manual" },
            "nodes": [approval],
            "edges": [{ "from": "start", "port": "out", "to": "a" }]
        })
    };

    // V27-P1-02: statically-constant $expr type checks on approval fields
    for (label, approval) in [
        (
            "input static int",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","input":{"$expr":"1"}}),
        ),
        (
            "input static null",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","input":{"$expr":"null"}}),
        ),
        (
            "input static array",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","input":{"$expr":"split('a,b', ',')"}}),
        ),
        (
            "input static string",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","input":{"$expr":"'x'"}}),
        ),
        (
            "governedArgs static null",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","governedArgs":{"$expr":"null"}}),
        ),
        (
            "governedArgs static array",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","governedArgs":{"$expr":"split('a,b', ',')"}}),
        ),
        (
            "governedArgs static int",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","governedArgs":{"$expr":"1"}}),
        ),
        (
            "target static int",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":{"$expr":"1"}}),
        ),
        (
            "target static blank",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":{"$expr":"'   '"}}),
        ),
        (
            "target static bom",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":{"$expr":"'\u{FEFF}'"}}),
        ),
        (
            "governedTool static blank",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","governedTool":{"$expr":"'\u{FEFF}'"}}),
        ),
        (
            "governedSchemaHash static bad",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","governedSchemaHash":{"$expr":"'not-a-hash'"}}),
        ),
        // V27-P2-03: BOM rejected, non-string risk rejected
        (
            "ledgerAction BOM",
            json!({"id":"a","type":"approval","ledgerAction":"\u{FEFF}","target":"order"}),
        ),
        (
            "risk integer",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","risk":12}),
        ),
        (
            "risk null",
            json!({"id":"a","type":"approval","ledgerAction":"orders.review","target":"order","risk":null}),
        ),
    ] {
        let report = validate_flow_value(&plain_approval(approval));
        assert!(!report.valid, "expected reject for {label}: {report:?}");
    }

    // V27-P2-03: U+0085 NEL is NOT ECMAScript whitespace (accepted identically to TS .trim())
    assert!(
        validate_flow_value(&plain_approval(json!({
            "id":"a","type":"approval","ledgerAction":"\u{0085}","target":"\u{0085}","risk":"high"
        })))
        .valid,
        "U+0085 NEL must match ECMAScript String.prototype.trim()"
    );
    // Dynamic $expr on approval fields remain valid
    assert!(
        validate_flow_value(&plain_approval(json!({
            "id":"a","type":"approval","ledgerAction":"orders.review",
            "target":{"$expr":"trigger.order_id"},
            "input":{"$expr":"trigger.payload"},
            "governedArgs":{"$expr":"trigger.args"},
            "governedTool":{"$expr":"trigger.tool"},
            "governedSchemaHash":{"$expr":"trigger.hash"}
        })))
        .valid
    );

    // V27-P1-03: governed agent schemaHashes pin requirement + approved-port dominance
    let make_agent_flow = |agent: Value, edges: Value| {
        json!({
            "schema": "archway.flows.definition.v1",
            "slug": "v27-governed-agent",
            "title": "V27 Governed Agent",
            "tenant": { "connectProfileSlug": "store-primary" },
            "trigger": { "id": "start", "type": "manual" },
            "nodes": [
                {
                    "id": "approve_capture",
                    "type": "approval",
                    "ledgerAction": "shopify.order.capture_payment",
                    "target": "ord_1",
                    "governedTool": "shopify_capture_payment",
                    "governedSchemaHash": valid_pin,
                    "governedArgs": { "order_id": "ord_1" },
                    "expiresInSec": 3600
                },
                agent
            ],
            "edges": edges
        })
    };
    let good_agent = json!({
        "id": "triage",
        "type": "agent",
        "instructions": "Capture approved order.",
        "allowedTools": ["shopify_get_order", "shopify_capture_payment"],
        "schemaHashes": {
            "shopify_get_order": pin("b"),
            "shopify_capture_payment": valid_pin
        },
        "allowGovernedWrites": true,
        "warrantRef": { "$expr": "steps.approve_capture.output.warrant" },
        "sideEffects": "non_idempotent",
        "idempotencyKey": { "$expr": "trigger.id" },
        "maxSteps": 4,
        "timeoutMs": 30000,
        "outputSchema": { "type": "object", "properties": { "ok": { "type": "boolean" } }, "additionalProperties": false }
    });
    let good_edges = json!([
        { "from": "start", "port": "out", "to": "approve_capture" },
        { "from": "approve_capture", "port": "approved", "to": "triage" }
    ]);
    assert!(validate_flow_value(&make_agent_flow(good_agent.clone(), good_edges.clone())).valid);

    // Deleting schemaHashes.shopify_capture_payment or entire schemaHashes must fail
    let mut missing_write_pin = good_agent.clone();
    missing_write_pin["schemaHashes"]
        .as_object_mut()
        .unwrap()
        .remove("shopify_capture_payment");
    assert!(!validate_flow_value(&make_agent_flow(missing_write_pin, good_edges.clone())).valid);

    let mut no_hashes = good_agent.clone();
    no_hashes.as_object_mut().unwrap().remove("schemaHashes");
    assert!(!validate_flow_value(&make_agent_flow(no_hashes, good_edges.clone())).valid);

    // Rejected/expired/bypass edges must fail for governed agent
    for bad_edges in [
        json!([
            { "from": "start", "port": "out", "to": "approve_capture" },
            { "from": "approve_capture", "port": "rejected", "to": "triage" }
        ]),
        json!([
            { "from": "start", "port": "out", "to": "approve_capture" },
            { "from": "approve_capture", "port": "expired", "to": "triage" }
        ]),
        json!([
            { "from": "start", "port": "out", "to": "approve_capture" },
            { "from": "approve_capture", "port": "approved", "to": "triage" },
            { "from": "start", "port": "out", "to": "triage" }
        ]),
    ] {
        assert!(
            !validate_flow_value(&make_agent_flow(good_agent.clone(), bad_edges)).valid,
            "non-approved or bypassed path to governed agent must fail"
        );
    }

    // V27-P1-03: approved-port dominance on warranted agent_loop
    for bad_port in ["rejected", "expired"] {
        let mut bad_loop = flow(warranted());
        bad_loop["edges"][1]["port"] = json!(bad_port);
        assert!(
            !validate_flow_value(&bad_loop).valid,
            "agent_loop reachable via {bad_port} must fail"
        );
    }
    let mut bypassed_loop = flow(warranted());
    bypassed_loop["edges"].as_array_mut().unwrap().push(json!({
        "from": "start", "port": "out", "to": "triage"
    }));
    assert!(!validate_flow_value(&bypassed_loop).valid);

    // V27-P1-04: publish-time agent execution bounds
    let base_ro_agent = json!({
        "id": "ro",
        "type": "agent",
        "instructions": "Inspect order.",
        "allowedTools": ["shopify_get_order"],
        "maxSteps": 4,
        "timeoutMs": 30000,
        "outputSchema": { "type": "object", "properties": { "ok": { "type": "boolean" } }, "additionalProperties": false }
    });
    let wrap_ro = |agent: Value| {
        json!({
            "schema": "archway.flows.definition.v1",
            "slug": "v27-agent-bounds",
            "title": "V27 Agent Bounds",
            "tenant": { "connectProfileSlug": "store-primary" },
            "trigger": { "id": "start", "type": "manual" },
            "nodes": [agent],
            "edges": [{ "from": "start", "port": "out", "to": "ro" }]
        })
    };
    assert!(validate_flow_value(&wrap_ro(base_ro_agent.clone())).valid);

    let mut missing_instr = base_ro_agent.clone();
    missing_instr
        .as_object_mut()
        .unwrap()
        .remove("instructions");
    let cases = [
        ("maxSteps 26", {
            let mut a = base_ro_agent.clone();
            a["maxSteps"] = json!(26);
            a
        }),
        ("maxSteps 0", {
            let mut a = base_ro_agent.clone();
            a["maxSteps"] = json!(0);
            a
        }),
        ("maxSteps float", {
            let mut a = base_ro_agent.clone();
            a["maxSteps"] = json!(2.5);
            a
        }),
        ("timeoutMs 50", {
            let mut a = base_ro_agent.clone();
            a["timeoutMs"] = json!(50);
            a
        }),
        ("timeoutMs 300001", {
            let mut a = base_ro_agent.clone();
            a["timeoutMs"] = json!(300_001);
            a
        }),
        ("missing instructions", missing_instr),
        ("blank instructions", {
            let mut a = base_ro_agent.clone();
            a["instructions"] = json!("\u{FEFF}");
            a
        }),
        ("allowGovernedWrites string", {
            let mut a = base_ro_agent.clone();
            a["allowGovernedWrites"] = json!("true");
            a
        }),
        ("duplicate allowedTools", {
            let mut a = base_ro_agent.clone();
            a["allowedTools"] = json!(["shopify_get_order", "shopify_get_order"]);
            a
        }),
        ("too many allowedTools", {
            let mut a = base_ro_agent.clone();
            a["allowedTools"] = Value::Array((0..65).map(|i| json!(format!("tool_{i}"))).collect());
            a
        }),
        ("malformed read schemaHash", {
            let mut a = base_ro_agent.clone();
            a["schemaHashes"] = json!({"shopify_get_order": "sha256:bad"});
            a
        }),
        ("unknown tool in schemaHashes", {
            let mut a = base_ro_agent.clone();
            a["schemaHashes"] = json!({"other_tool": valid_pin});
            a
        }),
    ];
    for (label, agent) in cases {
        assert!(
            !validate_flow_value(&wrap_ro(agent)).valid,
            "expected reject for {label}"
        );
    }

    // Legacy replay opt-out still allows historical agent definitions missing instructions/bounds
    let mut legacy_agent = base_ro_agent.clone();
    legacy_agent.as_object_mut().unwrap().remove("instructions");
    legacy_agent["maxSteps"] = json!(26);
    let legacy_report = flows_kernel::validate_flow_with_schemas_opts(
        &wrap_ro(legacy_agent),
        &std::collections::BTreeMap::new(),
        ValidateOptions {
            allow_legacy_approvals: true,
            ..ValidateOptions::default()
        },
    );
    assert!(
        legacy_report.valid,
        "legacy replay must stay compatible: {legacy_report:?}"
    );
}

#[test]
fn v27_p2_02_ecma_regex_quantifier_and_assertion_syntax_parity() {
    let form_with_pattern = |pattern: &str| {
        json!({
            "schema": "archway.flows.definition.v1",
            "slug": "v27-regex-parity",
            "title": "V27 Regex Parity",
            "tenant": { "connectProfileSlug": "store-primary" },
            "trigger": {
                "id": "start",
                "type": "form",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "code": { "type": "string", "pattern": pattern }
                    },
                    "required": ["code"],
                    "additionalProperties": false
                }
            },
            "nodes": [{ "id": "done", "type": "noop" }],
            "edges": [{ "from": "start", "port": "out", "to": "done" }]
        })
    };

    for bad in [
        "^a{1}{2}$",
        "^a?{2}$",
        "^a??+$",
        "^a$?",
        "^\\b?$",
        "^\\B+$",
        "^*$",
        "^a{1,2}??$",
    ] {
        let rep = validate_flow_value(&form_with_pattern(bad));
        assert!(
            !rep.valid,
            "expected invalid regex rejection for {bad}: {rep:?}"
        );
    }
    for good in [
        "^a{1,2}?$",
        "^a+?$",
        "^a*?$",
        "^a??$",
        "^a{1}?$",
        "^[a-z]+?$",
    ] {
        let rep = validate_flow_value(&form_with_pattern(good));
        assert!(
            rep.valid,
            "expected valid lazy regex acceptance for {good}: {rep:?}"
        );
    }
}
