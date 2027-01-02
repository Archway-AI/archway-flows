use flows_kernel::{
    ValidateOptions,
    canonical::tool_digest,
    ir::{FlowDefinitionV1, OnErrorStrategy},
    validate::Severity,
    validate_flow_value, validate_flow_with_schemas, validate_flow_with_schemas_opts,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn edge(from: &str, port: &str, to: &str) -> Value {
    json!({"from":from,"port":port,"to":to})
}

fn flow(nodes: Value) -> Value {
    let mut last = "start";
    let mut edges = Vec::new();
    for node in nodes.as_array().unwrap() {
        let id = node["id"].as_str().unwrap();
        edges.push(edge(last, "out", id));
        last = id;
    }
    json!({"schema":"archway.flows.definition.v1","title":"Review","slug":"review",
        "tenant":{"connectProfileSlug":"shop_a"},"trigger":{"type":"manual","id":"start"},
        "nodes":nodes,"edges":edges})
}

fn simple() -> Value {
    flow(json!([{"id":"a","type":"noop"}]))
}
fn clean(v: &Value) {
    let r = validate_flow_value(v);
    assert!(
        r.valid && r.errors.is_empty() && r.warnings.is_empty(),
        "{r:?}"
    );
}
fn invalid(v: &Value) {
    let r = validate_flow_value(v);
    assert!(
        !r.valid
            && !r.errors.is_empty()
            && r.errors
                .iter()
                .all(|e| e.severity == Severity::Error && !e.path.is_empty()),
        "{r:?}"
    );
}
fn rejects(v: &Value, code: &str) {
    let r = validate_flow_value(v);
    assert!(
        !r.valid && r.errors.iter().any(|issue| issue.code == code),
        "expected {code}, got {r:?}"
    );
}
fn read() -> Value {
    json!({"id":"lookup","type":"connect_tool","tool":"read","schemaHash":format!("sha256:{}","a".repeat(64)),"sideEffects":"none"})
}
fn condition() -> Value {
    json!({"op":"exists","value":true,"path":"trigger.x"})
}

#[test]
fn envelope_ids_and_endpoints() {
    clean(&simple());
    for (path, bad) in [
        ("/schema", json!("v1")),
        ("/slug", json!("a")),
        ("/slug", json!("a_b")),
        ("/slug", json!("a".repeat(64))),
        ("/title", json!("")),
        ("/title", json!("a".repeat(161))),
        ("/tenant/connectProfileSlug", json!("12")),
        ("/trigger/id", json!("Bad")),
        ("/nodes/0/id", json!("start")),
        ("/nodes/0/type", json!("unknown")),
        ("/trigger/type", json!("event")),
        ("/edges/0/to", json!("start")),
        ("/edges/0/from", json!("missing")),
        ("/edges/0/port", json!("error")),
        ("/nodes", json!([])),
        ("/nodes", json!(vec![json!({"id":"a","type":"noop"}); 201])),
        ("/edges", json!(vec![edge("start", "out", "a"); 401])),
    ] {
        let mut v = simple();
        *v.pointer_mut(path).unwrap() = bad;
        invalid(&v);
    }
    for (key, value) in [
        ("errorFlowSlug", json!("_other")),
        ("pinData", json!(null)),
        ("unknown", json!(true)),
        ("description", json!("x".repeat(1001))),
    ] {
        let mut v = simple();
        v[key] = value;
        invalid(&v);
    }
    let mut v = simple();
    v["trigger"]["eventName"] = json!("order_created");
    v["errorFlowSlug"] = json!("other-flow");
    v["tenant"]["consentPolicy"] = json!({"cancelOnWithdrawal":false});
    clean(&v);
    v["nodes"][0]["id"] = json!("bad-id");
    rejects(&v, "INVALID_ID");
    rejects(
        &flow(json!([{"id":"a","type":"noop"},{"id":"a","type":"noop"}])),
        "DUPLICATE_ID",
    );
}

#[test]
fn ports_by_kind() {
    for (node, ports) in [
        (
            json!({"id":"a","type":"branch","condition":condition()}),
            vec!["true", "false"],
        ),
        (
            json!({"id":"a","type":"switch","cases":[{"port":"red","condition":condition()}]}),
            vec!["red", "default"],
        ),
        (
            json!({"id":"a","type":"approval","ledgerAction":"org.action.review","target":"item:1"}),
            vec!["approved", "expired", "rejected", "error"],
        ),
        (
            json!({"id":"a","type":"for_each"}),
            vec!["item", "done", "after_loop", "out", "error"],
        ),
        (
            json!({"id":"a","type":"hold_until"}),
            vec!["matched", "timeout", "error"],
        ),
        (json!({"id":"a","type":"stop_and_error"}), vec![]),
        (
            json!({"id":"a","type":"respond_to_webhook"}),
            vec!["out", "error"],
        ),
        (
            json!({"id":"a","type":"code","transformSpec":"Identity"}),
            vec!["out", "error"],
        ),
    ] {
        let mut v = flow(json!([node,{"id":"b","type":"noop"}]));
        for p in ports {
            v["edges"][1]["port"] = json!(p);
            clean(&v);
        }
        v["edges"][1]["port"] = json!("bogus");
        rejects(&v, "INVALID_PORT");
    }
}

#[test]
fn dag_and_strict_upstream_refs() {
    let mut v = flow(
        json!([{"id":"a","type":"transform"},{"id":"b","type":"noop"},
        {"id":"c","type":"subflow","input":[{"nested":{"$expr":"steps.a.output"}}]}]),
    );
    clean(&v);
    v["edges"][2] = edge("a", "out", "c");
    clean(&v);
    for source in [
        "steps.b.output",
        "steps.c.output",
        "steps.unknown",
        "loop.index",
        "now()",
    ] {
        v["nodes"][2]["input"][0]["nested"]["$expr"] = json!(source);
        invalid(&v);
    }
    v["nodes"][2]["input"] = Value::Null;
    v["nodes"][0]["output"] = json!({"$expr":"steps.c.output"});
    rejects(&v, "NOT_UPSTREAM");
    v["edges"][1] = edge("b", "out", "b");
    rejects(&v, "CYCLE");
    v["edges"][1] = edge("a", "out", "c");
    rejects(&v, "UNREACHABLE");
    for source in ["steps.a.output", "loop.item"] {
        let mut v = simple();
        v["trigger"]["nested"] = json!([{"$expr":source}]);
        invalid(&v);
    }
}

#[test]
fn item_bindings_do_not_leak_after_a_join() {
    let mut v = flow(json!([{"id":"items","type":"for_each"},
        {"id":"each","type":"transform","output":{"$expr":"loop.item.id"}},
        {"id":"complete","type":"noop"}]));
    v["edges"][1]["port"] = json!("item");
    v["edges"]
        .as_array_mut()
        .unwrap()
        .push(edge("items", "done", "complete"));
    clean(&v);
    v["nodes"][2]["result"] = json!({"$expr":"loop.index"});
    rejects(&v, "LOOP_SCOPE");
    let mut inline = flow(json!([{"id":"items","type":"for_each","body":[
        {"id":"inner","type":"transform","output":{"$expr":"loop.item"}},
        {"id":"next","type":"transform","output":{"$expr":"steps.inner.output"}}]}]));
    clean(&inline);
    inline["nodes"][0]["body"][0]["output"] = json!({"$expr":"steps.next.output"});
    rejects(&inline, "NOT_UPSTREAM");
    inline["nodes"][0]["body"][0]["output"] = json!({"$expr":"loop.index"});
    inline["nodes"][0]["body"][1]["sideEffects"] = json!("non_idempotent");
    rejects(&inline, "MISSING_IDEMPOTENCY_KEY");
}

#[test]
fn all_filter_locations_bounded_before_ir_decode() {
    let mut f = condition();
    for _ in 0..10 {
        f = json!({"op":"any","path":"items","where":f});
    }
    let mut v = simple();
    v["trigger"]["filter"] = f.clone();
    rejects(&v, "INVALID_FILTER");
    for node in [
        json!({"id":"a","type":"branch","condition":f}),
        json!({"id":"a","type":"branch","condition":{"$expr":1,"op":"not","child":f}}),
        json!({"id":"a","type":"switch","cases":[{"port":"ok","when":{"$expr":"trigger.x","op":"not","child":f}}]}),
        json!({"id":"a","type":"switch","cases":[{"port":"ok","condition":f}]}),
        json!({"id":"a","type":"hold_until","filter":f}),
    ] {
        rejects(&flow(json!([node])), "INVALID_FILTER");
    }
}

#[test]
fn writes_and_schema_pins() {
    for kind in ["http_request", "subflow", "code", "noop"] {
        let mut node = json!({"id":"write","type":kind,"sideEffects":"non_idempotent"});
        if kind == "code" {
            node["transformSpec"] = json!("Identity");
        }
        let mut v = flow(json!([node]));
        rejects(&v, "MISSING_IDEMPOTENCY_KEY");
        for bad in [json!("  "), json!({"$expr":""}), json!({"x":true})] {
            v["nodes"][0]["idempotencyKey"] = bad;
            invalid(&v);
        }
        for key in [
            json!("order"),
            json!({"$expr":"x"}),
            json!({"$expr":"'x'"}),
            json!({"$expr":"concat('a','b')"}),
            json!({"$expr":"concat(a,b)"}),
            json!({"$expr":"vars.k"}),
        ] {
            v["nodes"][0]["idempotencyKey"] = key;
            rejects(&v, "INVALID_IDEMPOTENCY_KEY");
        }
        v["nodes"][0]["idempotencyKey"] = json!({"$expr":"trigger.event_id"});
        clean(&v);
    }
    let mut v = flow(json!([read()]));
    let schemas = BTreeMap::from([(
        "read".into(),
        json!({"inputSchema":{
        "required":["id"],"properties":{"id":{}},"additionalProperties":false}}),
    )]);
    assert!(!validate_flow_with_schemas(&v, &schemas).valid);
    v["nodes"][0]["args"] = json!({"id":{"$expr":"trigger.id"}});
    assert!(validate_flow_with_schemas(&v, &schemas).valid);
    v["nodes"][0]["args"]["extra"] = json!(true);
    assert!(!validate_flow_with_schemas(&v, &schemas).valid);
    clean(&v);
    for hash in [
        "sha256:abc".into(),
        "a".repeat(64),
        format!("sha256:{}", "A".repeat(64)),
    ] {
        v["nodes"][0]["schemaHash"] = json!(hash);
        rejects(&v, "INVALID_SCHEMA_HASH");
    }
    v["nodes"][0]["tool"] = json!(" ");
    rejects(&v, "INVALID_TOOL");
}

#[test]
fn write_defaults_and_runtime_keys() {
    let mut tool = read();
    tool.as_object_mut().unwrap().remove("sideEffects");
    rejects(&flow(json!([tool])), "MISSING_SIDE_EFFECTS");
    for mut node in [
        json!({"id":"a","type":"cli","risk":"high","runnerQueue":"flows-runner-shop"}),
        json!({"id":"a","type":"http_request"}),
        json!({"id":"a","type":"http_request","method":"POST"}),
        json!({"id":"a","type":"http_request","method":"GET","sideEffects":"non_idempotent"}),
        json!({"id":"a","type":"http_request","method":{"$expr":"vars.method"}}),
    ] {
        rejects(&flow(json!([node])), "MISSING_IDEMPOTENCY_KEY");
        node["idempotencyKey"] = json!({"$expr":"concat('key:', steps.lookup.output.id)"});
        clean(&flow(json!([read(), node])));
        if node["type"] == "http_request" {
            node["idempotencyKey"] = json!({"$expr":"loop.index"});
            rejects(
                &flow(json!([{"id":"items","type":"for_each","body":[node]}])),
                "INVALID_IDEMPOTENCY_KEY",
            );
        }
        node["idempotencyKey"] = json!({"$expr":"concat('key:', loop.index)"});
        clean(&flow(
            json!([{"id":"items","type":"for_each","body":[node]}]),
        ));
    }
    for method in ["get", "HeAd", "OPTIONS"] {
        clean(&flow(
            json!([{"id":"a","type":"http_request","method":method}]),
        ));
    }
}

#[test]
fn strict_tools_and_descriptor_pins_apply_in_inline_bodies() {
    let options = ValidateOptions {
        strict_tools: true,
        ..ValidateOptions::default()
    };
    let descriptor = json!({
        "name": "read",
        "inputSchema": {"type": "object"},
        "annotations": {"readOnlyHint": true, "destructiveHint": false}
    });
    let mut tool = read();
    tool["schemaHash"] = json!(tool_digest(&descriptor).unwrap());
    let mut v = flow(json!([{"id":"items","type":"for_each","body":[tool]}]));
    assert!(validate_flow_with_schemas(&v, &BTreeMap::new()).valid);
    let report = validate_flow_with_schemas_opts(&v, &BTreeMap::new(), options);
    assert_eq!(report.errors[0].code, "UNKNOWN_TOOL");
    let check = |v: &Value, entry: &Value| {
        validate_flow_with_schemas_opts(
            v,
            &BTreeMap::from([("read".into(), entry.clone())]),
            options,
        )
    };
    assert!(check(&v, &descriptor).valid);
    for entry in [
        json!({"name":"read","inputSchema":{"type":"object"},"description":"changed"}),
        json!({"name":"read","annotations":{"bad":1.5}}),
        json!({"name":null}),
    ] {
        assert_eq!(check(&v, &entry).errors[0].code, "SCHEMA_HASH_MISMATCH");
    }
    let other = json!({"name":"other"});
    v["nodes"][0]["body"][0]["schemaHash"] = json!(tool_digest(&other).unwrap());
    assert_eq!(check(&v, &other).errors[0].code, "SCHEMA_HASH_MISMATCH");
}

#[test]
fn refresh_and_error_policies_roundtrip() {
    for kind in ["query", "refresh_entity"] {
        for (strategy, expected) in [
            ("fail", OnErrorStrategy::Fail),
            ("route", OnErrorStrategy::Route),
            ("continue", OnErrorStrategy::Continue),
        ] {
            let mut v = flow(json!([{
                "id":"a","type":kind,"entity":"order","args":null,"custom":true,
                "tool":"read","schemaHash":format!("sha256:{}", "a".repeat(64)),
                "onError":{"strategy":strategy,"annotation":"test"}
            }, {"id":"next","type":"noop"}]));
            if expected == OnErrorStrategy::Route {
                v["edges"][1]["port"] = json!("error");
            }
            clean(&v);
            let typed: FlowDefinitionV1 = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(typed.nodes[0].on_error.as_ref().unwrap().strategy, expected);
            assert_eq!(serde_json::to_value(typed).unwrap(), v);
        }
        let mut v = flow(json!([{"id":"a","type":kind}]));
        rejects(&v, "INVALID_TOOL");
        rejects(&v, "INVALID_SCHEMA_HASH");
        v["nodes"][0]["onError"] = json!({"strategy":"skip"});
        rejects(&v, "INVALID_NODE");
    }
    let mut routed = flow(json!([
        {"id":"a","type":"stop_and_error","onError":{"strategy":"route"}},
        {"id":"b","type":"transform","output":{"$expr":"steps.a.error.message"}}
    ]));
    routed["edges"][1]["port"] = json!("error");
    clean(&routed);
    let mut continued = routed.clone();
    continued["nodes"][0]["onError"]["strategy"] = json!("continue");
    continued["edges"][1]["port"] = json!("out");
    clean(&continued);
    routed["nodes"][1]["output"] = json!({"$expr":"steps.a.output"});
    rejects(&routed, "ERROR_PORT_OUTPUT");
}

#[test]
fn refresh_tools_require_a_name_and_a_valid_schema_pin() {
    for kind in ["query", "refresh_entity"] {
        let mut node = read();
        node["type"] = json!(kind);
        clean(&flow(json!([node])));
        for (field, code) in [
            ("tool", "INVALID_TOOL"),
            ("schemaHash", "INVALID_SCHEMA_HASH"),
        ] {
            let mut broken = node.clone();
            broken.as_object_mut().unwrap().remove(field);
            rejects(&flow(json!([broken])), code);
            for blank in ["", "  "] {
                broken[field] = json!(blank);
                rejects(&flow(json!([broken])), code);
            }
        }
    }
}

#[test]
fn refresh_tools_are_read_only() {
    for kind in ["query", "refresh_entity"] {
        let mut node = read();
        node["type"] = json!(kind);
        node.as_object_mut().unwrap().remove("sideEffects");
        clean(&flow(json!([node])));
        node["sideEffects"] = json!("none");
        clean(&flow(json!([node])));
        for effects in ["idempotent", "non_idempotent", "unknown"] {
            node["sideEffects"] = json!(effects);
            rejects(&flow(json!([node])), "INVALID_SIDE_EFFECTS");
            node["idempotencyKey"] = json!({"$expr":"trigger.id"});
            rejects(&flow(json!([node])), "INVALID_SIDE_EFFECTS");
            node.as_object_mut().unwrap().remove("idempotencyKey");
        }
    }
}

#[test]
fn refresh_argument_names_are_mutually_exclusive_even_for_null() {
    for kind in ["query", "refresh_entity"] {
        for (a, b) in [("args", "params"), ("args", "query"), ("params", "query")] {
            let mut node = read();
            node["type"] = json!(kind);
            node[a] = json!({"id":1});
            clean(&flow(json!([node])));
            node[b] = Value::Null;
            rejects(&flow(json!([node])), "INVALID_ARGUMENTS");
            node[b] = node[a].clone();
            rejects(&flow(json!([node])), "INVALID_ARGUMENTS");
        }
    }
}

#[test]
fn refresh_tools_check_descriptor_pins_and_effective_arguments() {
    let descriptor = json!({
        "name": "read",
        "inputSchema": {"type": "object", "required": ["id"]},
        "annotations": {"readOnlyHint": true, "destructiveHint": false}
    });
    let schemas = BTreeMap::from([("read".into(), descriptor.clone())]);
    let check = |v: &Value| {
        validate_flow_with_schemas_opts(
            v,
            &schemas,
            ValidateOptions {
                strict_tools: true,
                ..ValidateOptions::default()
            },
        )
    };
    for kind in ["query", "refresh_entity"] {
        let mut v = flow(json!([{"id":"refresh","type":kind,"tool":"read"}]));
        assert_eq!(check(&v).errors[0].code, "INVALID_SCHEMA_HASH");
        v["nodes"][0]["schemaHash"] = json!("bad");
        rejects(&v, "INVALID_SCHEMA_HASH");
        v["nodes"][0]["schemaHash"] = json!(tool_digest(&descriptor).unwrap());
        v["nodes"][0]["tool"] = json!(" ");
        rejects(&v, "INVALID_TOOL");
        v["nodes"][0]["tool"] = json!("unknown");
        assert_eq!(check(&v).errors[0].code, "UNKNOWN_TOOL");
        v["nodes"][0]["tool"] = json!("read");
        assert_eq!(check(&v).errors[0].code, "INVALID_ARGUMENTS");
        for field in ["query", "params", "args"] {
            v["nodes"][0][field] = json!({"id":{"$expr":"trigger.id"}});
            assert!(check(&v).valid);
            v["nodes"][0][field] = json!(null);
            assert_eq!(check(&v).errors[0].code, "INVALID_ARGUMENTS");
            v["nodes"][0].as_object_mut().unwrap().remove(field);
        }
        v["nodes"][0]["schemaHash"] = json!(format!("sha256:{}", "0".repeat(64)));
        assert_eq!(check(&v).errors[0].code, "SCHEMA_HASH_MISMATCH");
    }
}

#[test]
fn embedded_subflows_have_independent_provenance_and_bounded_recursion() {
    let embed = |child: Value| {
        flow(json!([
            {"id":"parent","type":"noop"},
            {"id":"call","type":"subflow","input":{"$expr":"steps.parent.output"},"definition":child}
        ]))
    };
    let mut def = embed(flow(json!([
        {"id":"child","type":"noop"},
        {"id":"call","type":"transform","output":{"$expr":"steps.child.output"}}
    ])));
    clean(&def);
    def["nodes"][1]["definition"]["nodes"][1]["output"] = json!({"$expr":"steps.parent.output"});
    let report = validate_flow_value(&def);
    assert_eq!(report.errors[0].code, "NOT_UPSTREAM");
    assert_eq!(report.errors[0].path, "nodes[1].definition.nodes[1].output");
    let mut def = embed(flow(json!([read()])));
    let report = validate_flow_with_schemas_opts(
        &def,
        &BTreeMap::new(),
        ValidateOptions {
            strict_tools: true,
            ..ValidateOptions::default()
        },
    );
    assert_eq!(report.errors[0].code, "UNKNOWN_TOOL");
    def["nodes"][1]["input"] = json!({"$expr":"steps.lookup.output"});
    rejects(&def, "NOT_UPSTREAM");
    let mut nested = simple();
    for _ in 0..4 {
        nested = embed(nested);
    }
    clean(&nested);
    rejects(&embed(nested), "SUBFLOW_DEPTH");
}

#[test]
fn tool_schemas_check_static_fields_and_defer_only_dynamic_leaves() {
    let schema = json!({
        "type":"object","required":["items"],"additionalProperties":false,
        "properties":{
            "items":{"type":"array","items":{
                "type":"object","required":["qty","sku"],
                "properties":{
                    "qty":{"type":"integer"},"sku":{"type":"string","enum":["A","B"]},
                    "price":{"type":"number"},"flag":{"type":["boolean","null"]},
                    "kind":{"const":"order"},"disabled":false,"any":true
                },"additionalProperties":{"type":"string"}
            }}
        }
    });
    let check = |schema: &Value, args: Value| {
        let mut v = flow(json!([read()]));
        v["nodes"][0]["args"] = args;
        validate_flow_with_schemas(&v, &BTreeMap::from([("read".into(), schema.clone())]))
    };
    let item = json!({"qty":2.0,"sku":"A","price":1.5,"flag":null,"kind":"order","extra":"x","any":[false]});
    assert!(check(&schema, json!({"items":[item]})).valid);
    for leaf in [
        json!({"$expr":"trigger.x"}),
        json!({"$secretRef":"vault:orders/key"}),
    ] {
        assert!(check(&schema, leaf.clone()).valid);
        assert!(check(&schema, json!({"items":[leaf,{"qty":leaf,"sku":leaf}]})).valid);
        assert_eq!(
            check(&schema, json!({"items":[leaf,{"qty":1.5,"sku":leaf}]})).errors[0].code,
            "INVALID_ARGUMENTS"
        );
        assert_eq!(
            check(&schema, json!({"items":[],"extra":leaf})).errors[0].code,
            "INVALID_ARGUMENTS"
        );
    }
    for (key, bad) in [
        ("qty", json!("1")),
        ("qty", json!(true)),
        ("qty", json!(1.5)),
        ("price", json!(false)),
        ("sku", json!("C")),
        ("flag", json!(0)),
        ("kind", json!("item")),
        ("extra", json!(1)),
        ("disabled", json!(null)),
    ] {
        let mut broken = item.clone();
        broken[key] = bad;
        assert_eq!(
            check(&schema, json!({"items":[broken]})).errors[0].code,
            "INVALID_ARGUMENTS"
        );
    }
    for args in [
        json!({"items":[{"qty":1}]}),
        json!({"items":{}}),
        json!([]),
        json!(null),
    ] {
        assert_eq!(check(&schema, args).errors[0].code, "INVALID_ARGUMENTS");
    }
    assert!(check(&json!({"const":[2]}), json!([2.0])).valid);
    assert!(check(&json!(true), json!(null)).valid);
    assert_eq!(
        check(&json!(false), json!({})).errors[0].code,
        "INVALID_ARGUMENTS"
    );
    let mut nested = json!({"type":"integer"});
    let mut value = json!(1);
    for _ in 0..64 {
        nested = json!({"items":nested});
        value = json!([value]);
    }
    assert!(check(&nested, value.clone()).valid);
    assert_eq!(
        check(&json!({"items":nested}), json!([value])).errors[0].code,
        "INVALID_ARGUMENTS"
    );
}

#[test]
fn explicit_parallel_convergence_and_merge_modes() {
    let mut v = flow(
        json!([{"id":"fork","type":"parallel","branches":["one","two"]},
        {"id":"a","type":"noop"},{"id":"b","type":"noop"},
        {"id":"join","type":"merge","mode":"first_completed"}]),
    );
    v["edges"] = json!([
        edge("start", "out", "fork"),
        edge("fork", "one", "a"),
        edge("fork", "two", "b"),
        edge("a", "out", "join"),
        edge("b", "out", "join")
    ]);
    clean(&v);
    v["nodes"][3]["mode"] = json!("n_of");
    rejects(&v, "INVALID_MERGE");
    v["nodes"][3]["n"] = json!(1);
    clean(&v);
    v["nodes"][3]["mode"] = json!("join_by_key");
    rejects(&v, "INVALID_MERGE");
    v["nodes"][3]["joinKey"] = json!("id");
    clean(&v);
    v["nodes"][3]["mode"] = json!("unknown");
    invalid(&v);
    v["nodes"][3]["mode"] = json!("wait_all_reachable");
    v["edges"][2]["port"] = json!("branch_b");
    rejects(&v, "INVALID_PORT");
    v["edges"][2]["port"] = json!("two");
    v["edges"][4] = edge("start", "out", "join");
    rejects(&v, "MISSING_MERGE");
    v["edges"].as_array_mut().unwrap().pop();
    rejects(&v, "INVALID_MERGE");
}

#[test]
fn agent_and_cli_limits() {
    let v = flow(
        json!([{"id":"agent","type":"agent","instructions":"Read the record.","allowedTools":["read"],"maxSteps":2,"timeoutSec":1,
        "outputSchema":{"type":"object"}},{"id":"cli","type":"cli","risk":"high","runnerQueue":"flows-runner-shop",
        "idempotencyKey":{"$expr":"trigger.event_id"}}]),
    );
    clean(&v);
    for (path, bad) in [
        ("/nodes/0/allowedTools", json!([""])),
        ("/nodes/0/maxSteps", json!(0)),
        ("/nodes/0/timeoutSec", json!(0)),
        ("/nodes/0/outputSchema", json!({})),
        ("/nodes/1/runnerQueue", json!("flows-runner-")),
        ("/nodes/1/runnerQueue", json!("default")),
        ("/nodes/1/risk", json!("low")),
    ] {
        let mut broken = v.clone();
        *broken.pointer_mut(path).unwrap() = bad;
        invalid(&broken);
    }
}

#[test]
fn secret_patterns_and_references() {
    let mut samples: Vec<_> = [
        "sk_live_",
        "sk_test_",
        "pk_live_",
        "pk_test_",
        "rk_live_",
        "rk_test_",
        "sk-",
        "shpat_",
        "shpca_",
        "shpss_",
        "whsec_",
        "aw_live_",
        "aw_test_",
        "al_live_",
        "al_test_",
        "arch_sk_",
        "klaviyo_",
        "xoxb-",
        "xoxa-",
        "xoxp-",
        "xoxr-",
        "xoxs-",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
    ]
    .iter()
    .map(|prefix| format!("{prefix}{}", "z".repeat(24)))
    .collect();
    samples.extend([
        format!("AKIA{}", "A1".repeat(8)),
        format!("ASIA{}", "B2".repeat(8)),
        format!("mcp_{}", "0".repeat(32)),
        format!("ctk_{}", "F".repeat(64)),
        "war_v1.example.signature".into(),
        "eyJheader.payloa.signat".into(),
        "-----BEGIN RSA PRIVATE KEY-----".into(),
        "-----BEGIN PRIVATE KEY-----".into(),
        "Authorization: Bearer fake".into(),
        "authorization: basic fake".into(),
    ]);
    for s in samples {
        let mut v = simple();
        v["ui"] = json!({"x":[format!("prefix {s} suffix")]});
        rejects(&v, "RAW_SECRET");
        v["ui"] = json!({(s):"value"});
        rejects(&v, "RAW_SECRET");
    }
    let mut v = simple();
    v["pinData"] = json!({"headers":{"Authorization":"Bearer example"}});
    rejects(&v, "RAW_SECRET");
    for scheme in ["env", "custody", "connect", "vault", "secret"] {
        v["pinData"] = json!({"key":{"$secretRef":format!("{scheme}:shop/token")}});
        clean(&v);
    }
    for bad in ["plain:text", "env:", "connect:spaces in path", "no_scheme"] {
        v["pinData"] = json!({"key":{"$secretRef":bad}});
        rejects(&v, "INVALID_SECRET_REF");
    }
}

#[test]
fn wait_warnings_follow_every_unrefreshed_path() {
    for (pause, port) in [("wait", "out"), ("hold_until", "matched")] {
        for check in [
            json!({"id":"check","type":"branch","condition":condition()}),
            json!({"id":"check","type":"switch","expression":{"$expr":"trigger.x"},"cases":[]}),
        ] {
            for lookup in [
                read(),
                json!({"type":"http_request","id":"lookup","method":"GET"}),
                json!({"type":"http_request","id":"lookup","method":"HEAD"}),
            ] {
                let mut v = flow(json!([{"id":"pause","type":pause},lookup,check]));
                v["edges"][1]["port"] = json!(port);
                clean(&v);
                v["edges"]
                    .as_array_mut()
                    .unwrap()
                    .push(edge("pause", port, "check"));
                let report = validate_flow_value(&v);
                assert!(report.valid && report.errors.is_empty());
                assert_eq!(report.warnings.len(), 1);
                assert_eq!(report.warnings[0].code, "STALE_TRIGGER_AFTER_WAIT");
                assert_eq!(report.warnings[0].severity, Severity::Warning);
                assert_eq!(report.warnings[0].node_id.as_deref(), Some("check"));
            }
        }
    }
}

#[test]
fn positional_arrays_cannot_replace_objects_or_bypass_expression_checks() {
    for (path, value) in [
        (
            "/tenant",
            json!({"connectProfileSlug":"shop","consentPolicy":[true]}),
        ),
        ("/edges/0", json!(["start", "out", "a"])),
        (
            "/trigger",
            json!({"id":"start","type":"manual","idempotencyKey":["steps.a"]}),
        ),
        (
            "/nodes/0",
            json!({"id":"a","type":"http_request","sideEffects":"non_idempotent","idempotencyKey":["steps.a"]}),
        ),
    ] {
        let mut v = simple();
        *v.pointer_mut(path).unwrap() = value;
        invalid(&v);
    }
}

#[test]
fn a_reachable_cycle_is_not_disconnected() {
    let mut v = simple();
    v["edges"]
        .as_array_mut()
        .unwrap()
        .push(edge("a", "out", "a"));
    let r = validate_flow_value(&v);
    assert_eq!(r.errors.len(), 1);
    assert_eq!(r.errors[0].code, "CYCLE");
}

#[test]
fn unrelated_merge_input_does_not_join_parallel_paths() {
    let mut v = flow(json!([
        {"id":"fork","type":"parallel"},
        {"id":"a","type":"noop"},{"id":"b","type":"noop"},
        {"id":"middle","type":"noop"},
        {"id":"join","type":"merge","mode":"first_completed"}
    ]));
    v["edges"] = json!([
        edge("start", "out", "fork"),
        edge("fork", "branch_a", "a"),
        edge("fork", "branch_b", "b"),
        edge("a", "out", "middle"),
        edge("b", "out", "middle"),
        edge("middle", "out", "join"),
        edge("start", "out", "join")
    ]);
    rejects(&v, "MISSING_MERGE");
}

#[test]
fn stale_warning_ignores_non_condition_templates_and_local_quantifier_paths() {
    let mut v = flow(json!([{"id":"pause","type":"wait"},
        {"id":"choice","type":"branch","label":{"$expr":"trigger.x"},
         "condition":{"op":"any","path":"vars.rows","where":{"op":"eq","path":"trigger.x","value":true}}}]));
    clean(&v);
    v["nodes"][1]["condition"] = json!({"$expr":"trigger.enabled"});
    assert_eq!(validate_flow_value(&v).warnings.len(), 1);
}

#[test]
fn shaping_and_webhook_nodes_can_terminate_continue_or_route_errors() {
    for kind in [
        "split_out",
        "aggregate",
        "sort",
        "limit",
        "dedupe",
        "compare_datasets",
        "respond_to_webhook",
    ] {
        let mut node = json!({"id":"a", "type":kind});
        if kind == "dedupe" {
            node["keyExpr"] = json!({"$expr":"loop.item.id"});
        }
        clean(&flow(json!([node])));
        let mut v = flow(json!([node, {"id":"next","type":"noop"}]));
        clean(&v);
        v["nodes"][0]["onError"] = json!({"strategy":"route"});
        v["edges"][1]["port"] = json!("error");
        clean(&v);
        v["edges"][1]["port"] = json!("other");
        invalid(&v);
    }
}

#[test]
fn dedupe_item_scope_is_limited_to_its_key() {
    let mut v = flow(json!([{"id":"uniq","type":"dedupe","key":{"$expr":"loop.item"}}]));
    clean(&v);
    v["nodes"][0]["key"] = json!("steps.unavailable.output.id");
    rejects(&v, "NOT_UPSTREAM");
    v["nodes"][0]["key"] = json!("loop.item.id");
    clean(&v);
    v["nodes"][0]["input"] = json!({"$expr":"loop.item"});
    rejects(&v, "LOOP_SCOPE");
}

#[test]
fn dedupe_field_is_a_plain_item_path_even_when_a_key_is_supplied() {
    let mut v = flow(json!([{"id":"uniq","type":"dedupe","field":"_account.User2.id_3"}]));
    clean(&v);
    for field in [
        "",
        ".id",
        "id.",
        "a..b",
        "a.2id",
        "id ",
        "a-b",
        "a[0]",
        "name+1",
        "lower(id)",
        "a,trigger.id",
        "__proto__",
        "a.constructor",
        "a.prototype.id",
        "café",
    ] {
        v["nodes"][0]["field"] = json!(field);
        rejects(&v, "INVALID_FIELD");
    }
    v["nodes"][0]["keyExpr"] = json!("loop.item.id");
    for field in [Value::Null, json!({"$expr":"trigger.id"}), json!("a+b")] {
        v["nodes"][0]["field"] = field;
        rejects(&v, "INVALID_FIELD");
    }
}

#[test]
fn write_labels_cannot_disable_key_validation() {
    for effects in ["none", "idempotent"] {
        for mut node in [
            json!({"type":"cli","risk":"high","runnerQueue":"flows-runner-shop"}),
            json!({"type":"http_request","method":"post"}),
            json!({"type":"http_request","method":"PaTcH"}),
            json!({"type":"http_request","method":{"$expr":"trigger.method"}}),
            json!({"type":"http_request","url":"https://example.org"}),
        ] {
            node["id"] = json!("write");
            node["sideEffects"] = json!(effects);
            rejects(&flow(json!([node])), "MISSING_IDEMPOTENCY_KEY");
            node["idempotencyKey"] = json!({"$expr":"trigger.id"});
            clean(&flow(json!([node])));
        }
    }
    rejects(
        &flow(json!([{"type":"http_request","id":"get","url":"https://example.org"}])),
        "MISSING_IDEMPOTENCY_KEY",
    );
}

#[test]
fn http_get_accepts_prefixed_references_and_rejects_secret_prefixes() {
    let mut v = flow(
        json!([{"id":"fetch","type":"http_request","method":"GET","url":"https://example.org",
        "headers":{"Authorization":{"$secretRef":"vault:orders/key","prefix":"Bearer "}}}]),
    );
    clean(&v);
    for prefix in ["sk_live_1234567890abcdef", "Bearer \r\n"] {
        v["nodes"][0]["headers"]["Authorization"]["prefix"] = json!(prefix);
        rejects(&v, "INVALID_SECRET_REF");
    }
}

#[test]
fn code_node_validates_sources_sizes_ascii_whitespace_and_legacy_option() {
    for valid in [
        json!({"id":"c","type":"code","code":"return input;"}),
        json!({"id":"c","type":"code","language":"ts","code":"export default function run(x: unknown) { return x; }"}),
        json!({"id":"c","type":"code","language":"wasm","wasmBase64":"AA=="}),
        json!({"id":"c","type":"code","transformSpec":"Identity"}),
        json!({"id":"c","type":"code","transformSpec":{"Constant":42}}),
        json!({"id":"c","type":"code","transformSpec":{"Wrap":{"key":"out"}}}),
        json!({"id":"c","type":"code","transformSpec":{"IntArithmetic":{"op":"Add","operand":5}}}),
        // Integral float spellings (5.0, 5e0) match JS Number.isSafeInteger parity
        serde_json::from_str(r#"{"id":"c","type":"code","transformSpec":{"IntArithmetic":{"op":"Add","operand":5.0}}}"#).unwrap(),
        serde_json::from_str(r#"{"id":"c","type":"code","transformSpec":{"IntArithmetic":{"op":"Add","operand":5e0}}}"#).unwrap(),
        // Non-ASCII U+FEFF and U+0085 match JS ASCII-trim policy identically
        json!({"id":"c","type":"code","code":"\u{FEFF}"}),
        json!({"id":"c","type":"code","code":"\u{0085}"}),
    ] {
        clean(&flow(json!([valid])));
    }

    let oversized = "a".repeat(512 * 1024 + 1);
    for bad in [
        json!({"id":"c","type":"code"}),
        json!({"id":"c","type":"code","code":" \t\r\n "}),
        json!({"id":"c","type":"code","code":oversized}),
        json!({"id":"c","type":"code","wasmBase64":"  "}),
        json!({"id":"c","type":"code","transformSpec":null}),
        json!({"id":"c","type":"code","transformSpec":"Unknown"}),
        json!({"id":"c","type":"code","transformSpec":{"Wrap":{"key":""}}}),
        json!({"id":"c","type":"code","code":"return 1;","wasmBase64":"AA=="}),
        json!({"id":"c","type":"code","code":"return 1;","language":"wasm"}),
        json!({"id":"c","type":"code","wasmBase64":"AA==","language":"javascript"}),
    ] {
        rejects(&flow(json!([bad])), "INVALID_CODE");
    }

    // Legacy replay option preserves pre-Wave-5.1 acceptance of extra language/code keys
    let legacy = flow(json!([{"id":"c","type":"code","wasmBase64":"AA==","language":"rust"}]));
    rejects(&legacy, "INVALID_CODE");
    let report = flows_kernel::validate_flow_with_schemas_opts(
        &legacy,
        &BTreeMap::new(),
        flows_kernel::ValidateOptions {
            strict_tools: false,
            allow_legacy_code: true,
            ..flows_kernel::ValidateOptions::default()
        },
    );
    assert!(report.valid, "{report:?}");
}

#[test]
fn webhook_trigger_validates_declared_providers_and_event_types() {
    for provider in [
        "archway",
        "shopify",
        "stripe",
        "slack",
        "github",
        "linear",
        "gorgias",
        "zendesk",
        "intercom",
        "hubspot",
        "klaviyo",
        "resend",
        "postmark",
        "twilio",
        "standard_webhooks",
    ] {
        let mut f = flow(json!([{"id":"done","type":"noop"}]));
        f["trigger"] = json!({
            "id": "start",
            "type": "webhook",
            "provider": provider,
            "eventTypes": ["orders/create", "payment_intent.succeeded", "zen:event-type:ticket.created"]
        });
        clean(&f);
    }

    for bad_trigger in [
        json!({"id":"start","type":"webhook","provider":"unknown_saas"}),
        json!({"id":"start","type":"webhook","provider":null}),
        json!({"id":"start","type":"webhook","provider":123}),
        json!({"id":"start","type":"webhook","provider":"shopify","eventTypes":[]}),
        json!({"id":"start","type":"webhook","provider":"shopify","eventTypes":["dup","dup"]}),
        json!({"id":"start","type":"webhook","provider":"shopify","eventTypes":["bad space"]}),
        json!({"id":"start","type":"webhook","provider":"shopify","eventTypes":"orders/create"}),
        json!({"id":"start","type":"manual","provider":"shopify"}),
        json!({"id":"start","type":"manual","provider":null}),
        json!({"id":"start","type":"manual","provider":"constructor"}),
        json!({"id":"start","type":"manual","eventTypes":[]}),
    ] {
        let mut f = flow(json!([{"id":"done","type":"noop"}]));
        f["trigger"] = bad_trigger;
        rejects(&f, "INVALID_WEBHOOK_TRIGGER");
    }
}

#[test]
fn dynamic_governed_agent_requires_full_schema_hash_coverage_and_optional_bounds() {
    let pin_read = format!("sha256:{}", "a".repeat(64));
    let pin_write = format!("sha256:{}", "b".repeat(64));
    let pin_other = format!("sha256:{}", "c".repeat(64));

    let make_dynamic_gov_flow = |approval_extra: serde_json::Map<String, Value>,
                                 agent_extra: serde_json::Map<String, Value>,
                                 include_hashes: bool| {
        let mut approval = json!({
            "id": "approve",
            "type": "approval",
            "ledgerAction": "shopify.order.capture_payment",
            "target": "ord_1",
            "governedTool": {"$expr": "trigger.tool"},
            "governedArgs": {"order_id": "ord_1"}
        });
        approval.as_object_mut().unwrap().extend(approval_extra);
        let mut agent = json!({
            "id": "triage",
            "type": "agent",
            "instructions": "Inspect and capture.",
            "allowedTools": ["shopify_get_order", "shopify_capture_payment"],
            "allowGovernedWrites": true,
            "warrantRef": {"$expr": "steps.approve.output.warrant"},
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "trigger.id"},
            "maxSteps": 4,
            "timeoutMs": 30000,
            "outputSchema": {"type": "object", "properties": {"ok": {"type": "boolean"}}, "additionalProperties": false}
        });
        if include_hashes {
            agent["schemaHashes"] = json!({
                "shopify_get_order": pin_read,
                "shopify_capture_payment": pin_write
            });
        }
        agent.as_object_mut().unwrap().extend(agent_extra);
        json!({
            "schema": "archway.flows.definition.v1",
            "slug": "v28-dynamic-governed-agent",
            "title": "V28 Dynamic Governed Agent",
            "tenant": {"connectProfileSlug": "store-primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [approval, agent],
            "edges": [
                {"from": "start", "port": "out", "to": "approve"},
                {"from": "approve", "port": "approved", "to": "triage"}
            ]
        })
    };

    // Missing schemaHashes -> rejected
    let missing_hashes = make_dynamic_gov_flow(Default::default(), Default::default(), false);
    rejects(&missing_hashes, "INVALID_AGENT");

    // Partial schemaHashes (only read tool pinned) -> rejected
    let mut partial_extra = serde_json::Map::new();
    partial_extra.insert(
        "schemaHashes".into(),
        json!({"shopify_get_order": pin_read}),
    );
    rejects(
        &make_dynamic_gov_flow(Default::default(), partial_extra, false),
        "INVALID_AGENT",
    );

    // All allowedTools pinned -> accepted (absent, dynamic, or matching static governedSchemaHash)
    clean(&make_dynamic_gov_flow(
        Default::default(),
        Default::default(),
        true,
    ));
    let mut dyn_hash = serde_json::Map::new();
    dyn_hash.insert(
        "governedSchemaHash".into(),
        json!({"$expr": "trigger.schemaHash"}),
    );
    clean(&make_dynamic_gov_flow(dyn_hash, Default::default(), true));
    let mut match_hash = serde_json::Map::new();
    match_hash.insert("governedSchemaHash".into(), json!(pin_write));
    clean(&make_dynamic_gov_flow(match_hash, Default::default(), true));

    // Static governedSchemaHash matching none of schemaHashes -> rejected
    let mut mismatch_hash = serde_json::Map::new();
    mismatch_hash.insert("governedSchemaHash".into(), json!(pin_other));
    rejects(
        &make_dynamic_gov_flow(mismatch_hash, Default::default(), true),
        "INVALID_AGENT",
    );

    // Legacy replay opt-out still accepts historical dynamic flow without schemaHashes
    let legacy_report = flows_kernel::validate_flow_with_schemas_opts(
        &missing_hashes,
        &BTreeMap::new(),
        flows_kernel::ValidateOptions {
            allow_legacy_approvals: true,
            ..flows_kernel::ValidateOptions::default()
        },
    );
    assert!(legacy_report.valid, "{legacy_report:?}");

    // V28-P2-01: all 8 optional agent bounds + static $expr instructions
    let make_agent = |extra: Value| {
        let mut node = json!({
            "id": "ag",
            "type": "agent",
            "instructions": "Inspect order.",
            "allowedTools": ["shopify_get_order"],
            "maxSteps": 4,
            "timeoutMs": 30000,
            "outputSchema": {"type": "object", "properties": {"ok": {"type": "boolean"}}, "additionalProperties": false}
        });
        node.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        flow(json!([node]))
    };

    for valid in [
        json!({"maxTotalTokens": 1}),
        json!({"maxTotalTokens": 250_000}),
        json!({"maxOutputTokens": 1}),
        json!({"maxOutputTokens": 250_000}),
        json!({"maxToolOutputBytes": 1}),
        json!({"maxToolOutputBytes": 524_288}),
        json!({"maxToolCallsPerTurn": 1}),
        json!({"maxToolCallsPerTurn": 16}),
        json!({"temperature": 0}),
        json!({"temperature": 0.7}),
        json!({"temperature": 2}),
        json!({"model": "gpt-4o-mini"}),
        json!({"model": "\u{0085}"}),
        json!({"preloadToolSchemas": true}),
        json!({"preloadToolSchemas": false}),
        json!({"toolResultSecretPolicy": "redact"}),
        json!({"toolResultSecretPolicy": "fail_closed"}),
        json!({"instructions": {"$expr": "trigger.instruction"}}),
    ] {
        clean(&make_agent(valid));
    }

    for invalid in [
        json!({"maxTotalTokens": 0}),
        json!({"maxTotalTokens": -1}),
        json!({"maxTotalTokens": 250_001}),
        json!({"maxTotalTokens": 1.5}),
        json!({"maxTotalTokens": "100"}),
        json!({"maxTotalTokens": null}),
        json!({"maxOutputTokens": 0}),
        json!({"maxOutputTokens": 250_001}),
        json!({"maxOutputTokens": 2.5}),
        json!({"maxToolOutputBytes": 0}),
        json!({"maxToolOutputBytes": 524_289}),
        json!({"maxToolOutputBytes": 1.5}),
        json!({"maxToolCallsPerTurn": 0}),
        json!({"maxToolCallsPerTurn": 17}),
        json!({"maxToolCallsPerTurn": 2.5}),
        json!({"temperature": -0.1}),
        json!({"temperature": 3}),
        json!({"temperature": "0.5"}),
        json!({"temperature": null}),
        json!({"model": ""}),
        json!({"model": "   "}),
        json!({"model": "\u{FEFF}"}),
        json!({"model": 123}),
        json!({"preloadToolSchemas": 1}),
        json!({"preloadToolSchemas": "true"}),
        json!({"preloadToolSchemas": null}),
        json!({"toolResultSecretPolicy": "xxx"}),
        json!({"toolResultSecretPolicy": 123}),
        json!({"toolResultSecretPolicy": null}),
        json!({"instructions": {"$expr": "'   '"}}),
        json!({"instructions": {"$expr": "'\u{FEFF}'"}}),
        json!({"instructions": {"$expr": "42"}}),
    ] {
        rejects(&make_agent(invalid), "INVALID_AGENT");
    }

    let legacy_bounds = flows_kernel::validate_flow_with_schemas_opts(
        &make_agent(json!({"maxTotalTokens": 0})),
        &BTreeMap::new(),
        flows_kernel::ValidateOptions {
            allow_legacy_approvals: true,
            ..flows_kernel::ValidateOptions::default()
        },
    );
    assert!(legacy_bounds.valid, "{legacy_bounds:?}");
}
