use flows_kernel::{
    canonical::*,
    expr::{eval_expr, parse_expr},
    filter::{evaluate_filter, parse_filter},
    ir::FlowDefinitionV1,
    validate_flow, validate_flow_value,
    wasm::*,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

#[test]
fn json_decoding_preserves_binary64_with_any_crate_features() {
    for x in [
        9.054794520547945,
        -1.2345678901234567e-6,
        f64::MIN_POSITIVE,
        f64::from_bits(1),
    ] {
        let encoded = serde_json::to_string(&x).unwrap();
        assert_eq!(
            serde_json::from_str::<f64>(&encoded).unwrap().to_bits(),
            x.to_bits()
        );
    }
}

#[test]
fn every_action_ledger_digest() {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../tests/conformance/action-ledger-vectors.json"
    ))
    .unwrap();
    let cases = vectors["canonicalDigests"].as_array().unwrap();
    assert_eq!(cases.len(), 3);
    for case in cases {
        let input = &case["input"];
        let domain = case["domain"].as_str().unwrap();
        assert_eq!(canonicalize_json(input).unwrap(), case["expectedCanonical"]);
        assert_eq!(
            canonical_digest(domain, input).unwrap(),
            case["expectedSha256"]
        );
        assert_eq!(
            dispatch_canonicalize(input),
            json!({"ok":true,"value":case["expectedCanonical"]})
        );
        assert_eq!(
            dispatch_canonical_digest(&json!({"domain":domain,"value":input})),
            json!({"ok":true,"value":case["expectedSha256"]})
        );
    }
}

fn sha(s: &str) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(s.as_bytes())))
}

#[test]
fn connect_digest_projection_and_name_order() {
    let a = json!({"name":"😀","inputSchema":{"\u{e000}":-MAX_SAFE_INTEGER,"😀":MAX_SAFE_INTEGER},
        "annotations":null,"ignored":1.5});
    let b = json!({"name":"\u{e000}"});
    let first = sha(
        "{\"annotations\":null,\"inputSchema\":{\"😀\":9007199254740991,\"\u{e000}\":-9007199254740991},\"name\":\"😀\"}",
    );
    let second = sha("{\"name\":\"\u{e000}\"}");
    assert_eq!(tool_digest(&a).unwrap(), first);
    assert_eq!(dispatch_tool_digest(&a), json!({"ok":true,"value":first}));
    let expected = sha(&format!(
        "{{\"algorithm\":\"connect-tool-digest/v1\",\"tools\":[{{\"digest\":\"{first}\",\"name\":\"😀\"}},{{\"digest\":\"{second}\",\"name\":\"\u{e000}\"}}]}}"
    ));
    assert_eq!(connector_digest(&[b.clone(), a.clone()]).unwrap(), expected);
    assert_eq!(connector_digest(&[a.clone(), b]).unwrap(), expected);
    assert_eq!(
        connector_digest(&[a.clone(), a]),
        Err(CanonicalError::DuplicateName)
    );
    assert_eq!(canonicalize_json_integers_only(&json!(1.0)).unwrap(), "1");
    for bad in [
        json!({}),
        json!({"name":""}),
        json!({"name":123}),
        json!([]),
        json!({"name":"x","inputSchema":{"const":1.5}}),
        json!({"name":"x","annotations":[MAX_SAFE_INTEGER+1]}),
    ] {
        assert!(tool_digest(&bad).is_err());
    }
}

#[test]
fn commerce_order_review_roundtrips_and_executes() {
    let raw: Value = serde_json::from_str(include_str!(
        "../../../examples/commerce-order-review.flow.json"
    ))
    .unwrap();
    let flow: FlowDefinitionV1 = serde_json::from_value(raw.clone()).unwrap();
    assert_eq!(serde_json::to_value(&flow).unwrap(), raw);
    let report = validate_flow(&flow);
    assert_eq!(report, validate_flow_value(&raw));
    assert!(
        report.valid && report.errors.is_empty() && report.warnings.is_empty(),
        "{report:?}"
    );
    assert_eq!(
        dispatch_validate_flow(&raw),
        json!({"ok":true,"value":report})
    );
    let mut ctx = json!({
        "trigger":{"event_id":"ev1","identity":{"user_id":"user1"},"properties":{
            "total_cents":50000,"order_id":"123","currency":"USD","is_first_order":false,
            "line_items":[{"tags":[]},{"tags":["pre-order","vip"]}]}},
        "steps":{"fetch_order_context":{"output":{"summary":"ready"}},
            "approve_hold":{"output":{"decision":"rejected","warrant":{"actionId":"act1"}}}}
    });
    let expected = json!({
        "trigger.event_id":"ev1",
        "trigger.properties.order_id":"123",
        "concat('order:', trigger.properties.order_id)":"order:123",
        "trigger.identity.user_id":"user1",
        "trigger.properties.total_cents":50000,
        "trigger.properties.currency":"USD",
        "steps.fetch_order_context.output":{"summary":"ready"},
        "steps.approve_hold.output.warrant":{"actionId":"act1"},
        "steps.approve_hold.output.warrant.actionId":"act1",
        "concat('Approved manual hold for order ', trigger.properties.order_id)":"Approved manual hold for order 123",
        "concat('declined:', trigger.event_id)":"declined:ev1",
        "concat('Order review not approved (', steps.approve_hold.output.decision, '): ', trigger.properties.order_id)":"Order review not approved (rejected): 123"
    });
    let mut pending = vec![&raw];
    let mut count = 0;
    while let Some(value) = pending.pop() {
        if let Some(src) = value["$expr"].as_str() {
            let result = eval_expr(&parse_expr(src).unwrap(), &ctx).unwrap();
            assert_eq!(&result, expected.get(src).unwrap(), "{src}");
            assert_eq!(
                dispatch_eval_expr(&json!({"expr":src,"context":ctx})),
                json!({"ok":true,"value":result})
            );
            count += 1;
        }
        match value {
            Value::Array(a) => pending.extend(a),
            Value::Object(m) => pending.extend(m.values()),
            _ => {}
        }
    }
    assert_eq!(count, 16);
    let trigger = flow.trigger.filter.unwrap();
    let branch = parse_filter(&raw["nodes"][0]["condition"]).unwrap();
    let check = |ctx: &Value, expected: bool| {
        for (filter, context) in [(&trigger, &ctx["trigger"]), (&branch, ctx)] {
            assert_eq!(evaluate_filter(filter, context), Ok(expected));
            assert_eq!(
                dispatch_eval_filter(&json!({"filter":filter,"context":context})),
                json!({"ok":true,"value":expected})
            );
        }
    };
    check(&ctx, true);
    ctx["trigger"]["properties"]["total_cents"] = json!(49999);
    ctx["trigger"]["properties"]["line_items"][1]["tags"] = json!(["not-pre-order"]);
    check(&ctx, false);
    ctx["trigger"]["properties"]["risk_level"] = json!("high");
    ctx["trigger"]["properties"]["is_first_order"] = json!(true);
    check(&ctx, true);
}
