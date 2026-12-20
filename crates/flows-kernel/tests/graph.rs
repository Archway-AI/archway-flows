use flows_kernel::validate_flow_value;
use serde_json::{Value, json};

fn edge(from: &str, port: &str, to: &str) -> Value {
    json!({"from":from, "port":port, "to":to})
}

fn flow(nodes: Value, edges: Value) -> Value {
    json!({
        "schema":"archway.flows.definition.v1", "title":"Review", "slug":"review",
        "tenant":{"connectProfileSlug":"shop"}, "trigger":{"type":"manual","id":"start"},
        "nodes":nodes, "edges":edges
    })
}

fn check(flow: &Value, errors: &[&str]) {
    let report = validate_flow_value(flow);
    assert_eq!(report.valid, errors.is_empty(), "{report:?}");
    assert_eq!(
        report
            .errors
            .iter()
            .map(|e| e.code.as_str())
            .collect::<Vec<_>>(),
        errors,
        "{report:?}"
    );
}

#[test]
fn only_successful_predecessors_supply_outputs() {
    let mut def = flow(
        json!([
            {"id":"a","type":"noop"},
            {"id":"recover","type":"noop"},
            {"id":"b","type":"transform","output":{"$expr":"steps.a.error.reason"}}
        ]),
        json!([
            edge("start", "out", "a"),
            edge("a", "error", "recover"),
            edge("recover", "out", "b")
        ]),
    );
    for (source, errors) in [
        ("steps.a.error.reason", &[][..]),
        ("steps.a.status", &[]),
        ("steps.recover.output", &[]),
        ("steps.a.output.data", &["ERROR_PORT_OUTPUT"]),
        ("coalesce(steps.a.output, null)", &["ERROR_PORT_OUTPUT"]),
        ("coalesce(steps.unknown.error, null)", &["NOT_UPSTREAM"]),
    ] {
        def["nodes"][2]["output"]["$expr"] = json!(source);
        check(&def, errors);
    }
    def["edges"]
        .as_array_mut()
        .unwrap()
        .push(edge("a", "out", "b"));
    def["nodes"][2]["output"]["$expr"] = json!("steps.a.output");
    check(&def, &["NON_DOMINATING_STEP_REF"]);
    def["nodes"][2]["output"]["$expr"] = json!("coalesce(steps.a.output, steps.a.error)");
    check(&def, &[]);
}

#[test]
fn joins_and_inline_loops_preserve_path_provenance() {
    let mut def = flow(
        json!([
            {"id":"items","type":"for_each","body":[{"id":"inner","type":"transform","output":{}}]},
            {"id":"root","type":"noop"},
            {"id":"a","type":"noop"},
            {"id":"b","type":"noop"}
        ]),
        json!([
            edge("start", "out", "root"),
            edge("root", "out", "a"),
            edge("root", "out", "b"),
            edge("a", "out", "items"),
            edge("b", "out", "items")
        ]),
    );
    for source in [
        "steps.root.output",
        "coalesce(steps.a.output, coalesce(steps.b.output.x, null))",
        "str(coalesce(steps.a.output, steps.b.output))",
    ] {
        def["nodes"][0]["body"][0]["output"] = json!({"$expr":source});
        check(&def, &[]);
    }
    for source in [
        "steps.a.output",
        "coalesce(str(steps.a.output), null)",
        "concat(coalesce(steps.a.output, ''), steps.a.output)",
    ] {
        def["nodes"][0]["body"][0]["output"] = json!({"$expr":source});
        check(&def, &["NON_DOMINATING_STEP_REF"]);
    }
    def["edges"][3]["port"] = json!("error");
    def["nodes"][0]["body"][0]["output"] = json!({"$expr":"steps.a.output"});
    check(&def, &["ERROR_PORT_OUTPUT"]);
}

#[test]
fn forks_need_distinct_targets_and_a_feasible_quorum() {
    let mut def = flow(
        json!([
            {"id":"fork","type":"parallel"}, {"id":"a","type":"noop"},
            {"id":"b","type":"noop"}, {"id":"join","type":"merge","mode":"n_of","n":2}
        ]),
        json!([
            edge("start", "out", "fork"),
            edge("fork", "branch_a", "a"),
            edge("fork", "branch_b", "b"),
            edge("a", "out", "join"),
            edge("b", "out", "join")
        ]),
    );
    for n in [0, 3] {
        def["nodes"][3]["n"] = json!(n);
        check(&def, &["INVALID_MERGE"]);
    }
    for n in [1, 2] {
        def["nodes"][3]["n"] = json!(n);
        check(&def, &[]);
    }
    def["edges"][1]["port"] = json!("out");
    check(&def, &["INVALID_PORT"]);
    def["edges"][2]["port"] = json!("out");
    check(&def, &[]);
    def["nodes"][0]["branches"] = json!(["out", "other", "third"]);
    def["edges"][2]["port"] = json!("other");
    def["edges"]
        .as_array_mut()
        .unwrap()
        .push(edge("fork", "third", "a"));
    check(&def, &["INVALID_BRANCH"]);
}

fn expect_stale(nodes: &[Value], ids: &[&str]) {
    let mut from = "start";
    let mut port = "out";
    let mut edges = vec![];
    for node in nodes {
        let id = node["id"].as_str().unwrap();
        edges.push(edge(from, port, id));
        from = id;
        port = if node["type"] == "approval" {
            "approved"
        } else {
            "out"
        };
    }
    let report = validate_flow_value(&flow(json!(nodes), json!(edges)));
    assert!(report.valid, "{report:?}");
    assert_eq!(report.warnings.len(), ids.len(), "{report:?}");
    for (warning, id) in report.warnings.iter().zip(ids) {
        assert_eq!(warning.code, "STALE_TRIGGER_AFTER_WAIT");
        assert_eq!(warning.node_id.as_deref(), Some(*id));
    }
}

#[test]
fn approval_checks_incoming_freshness_then_makes_state_stale() {
    let wait = json!({"id":"pause","type":"wait"});
    let branch =
        json!({"id":"choose","type":"branch","condition":{"op":"eq","path":"trigger.x","value":1}});
    for field in ["target", "subject", "amountCents", "currency", "input"] {
        let approval = json!({"id":"review","type":"approval",(field):[{"$expr":"trigger.properties.status"}]});
        expect_stale(&[approval.clone(), branch.clone()], &["choose"]);
        expect_stale(
            &[wait.clone(), approval, branch.clone()],
            &["review", "choose"],
        );
    }
    let mut lookup = json!({"id":"lookup","type":"connect_tool","tool":"shopify_getOrder",
        "schemaHash":format!("sha256:{}", "0".repeat(64)),"sideEffects":"none",
        "args":{"orderId":{"$expr":"trigger.properties.order_id"}}});
    expect_stale(&[wait.clone(), lookup.clone(), branch.clone()], &[]);
    lookup["args"]["value"] = json!({"$expr":"str(trigger.properties.total_cents)"});
    expect_stale(&[wait.clone(), lookup.clone(), branch.clone()], &["lookup"]);
    lookup["sideEffects"] = json!("idempotent");
    expect_stale(&[wait, lookup, branch], &["lookup", "choose"]);
}

#[test]
fn only_a_read_clears_a_wait() {
    let wait = json!({"id":"pause","type":"wait"});
    let check = json!({"id":"choose","type":"switch","cases":[{"port":"match","when":{"$expr":"trigger.x"}}]});
    for refresh in [
        json!({"id":"refresh","type":"http_request","method":"gEt"}),
        json!({"id":"refresh","type":"http_request","method":"HEAD"}),
        json!({"id":"refresh","type":"http_request","sideEffects":"none"}),
    ] {
        expect_stale(&[wait.clone(), refresh, check.clone()], &[]);
    }
    for action in [
        json!({"id":"run","type":"subflow"}),
        json!({"id":"run","type":"http_request","method":"OPTIONS"}),
        json!({"id":"run","type":"http_request","idempotencyKey":{"$expr":"trigger.id"}}),
        json!({"id":"run","type":"http_request","method":"POST","sideEffects":"idempotent"}),
        json!({"id":"run","type":"http_request","method":"GET","sideEffects":"non_idempotent",
            "idempotencyKey":{"$expr":"trigger.id"}}),
    ] {
        expect_stale(&[wait.clone(), action, check.clone()], &["choose"]);
    }
}

#[test]
fn refresh_reads_are_checked_before_they_clear_stale_data() {
    let wait = json!({"id":"pause","type":"wait","durationSec":1});
    let branch = json!({"id":"choose","type":"branch","condition":{"$expr":"trigger.active"}});
    for kind in ["query", "refresh_entity"] {
        for field in ["args", "params", "query"] {
            let mut read = json!({
                "id":"refresh","type":kind,"tool":"read",
                "schemaHash":format!("sha256:{}", "0".repeat(64)),
                (field):{"id":{"$expr":"trigger.properties.order_id"}}
            });
            expect_stale(&[wait.clone(), read.clone(), branch.clone()], &[]);
            read["sideEffects"] = json!("none");
            read[field]["status"] = json!({"$expr":"trigger.properties.status"});
            expect_stale(&[wait.clone(), read.clone(), branch.clone()], &["refresh"]);
            read["sideEffects"] = json!("idempotent");
            expect_stale(
                &[wait.clone(), read, branch.clone()],
                &["refresh", "choose"],
            );
        }
    }
}

#[test]
fn routed_error_does_not_count_as_a_parallel_branch() {
    let mut def = flow(
        json!([
            {"id":"fork","type":"parallel","branches":["a","b"],"onError":{"strategy":"route"}},
            {"id":"left","type":"noop"},
            {"id":"right","type":"noop"},
            {"id":"join","type":"merge","mode":"join_by_key","joinKey":{"$expr":"loop.item.id"}},
            {"id":"recover","type":"transform","output":{"$expr":"steps.fork.error.code"}}
        ]),
        json!([
            edge("start", "out", "fork"),
            edge("fork", "a", "left"),
            edge("fork", "b", "right"),
            edge("left", "out", "join"),
            edge("right", "out", "join"),
            edge("fork", "error", "recover")
        ]),
    );
    check(&def, &[]);
    def["nodes"][3]["other"] = json!({"$expr":"loop.item.id"});
    check(&def, &["LOOP_SCOPE"]);
}

#[test]
fn event_metadata_and_entity_ids_survive_approval() {
    let approval = json!({"id":"review","type":"approval"});
    for path in [
        "trigger.id",
        "trigger.event_id",
        "trigger.eventId",
        "trigger.event_name",
        "trigger.eventName",
        "trigger.type",
        "trigger.timestamp",
        "trigger.occurred_at",
        "trigger.occurredAt",
        "trigger.idempotency_key",
        "trigger.idempotencyKey",
        "trigger.properties.order_id",
        "trigger.identity.user_id",
        "trigger.properties.orderId",
        "trigger.customer.id",
    ] {
        let switch = json!({"id":"choose","type":"switch","selector":{"$expr":path},
            "cases":[{"port":"yes","condition":{"op":"exists","path":path,"value":true},
                "label":{"$expr":"trigger.x"}}]});
        expect_stale(&[approval.clone(), switch], &[]);
    }
    for path in [
        "trigger",
        "trigger.properties.is_first_order",
        "trigger.properties.line_items",
        "trigger.properties.event_name",
        "trigger.properties.order_id.value",
        "trigger.x",
    ] {
        let branch = json!({"id":"choose","type":"branch","condition":{"$expr":path}});
        expect_stale(&[approval.clone(), branch], &["choose"]);
    }
}
