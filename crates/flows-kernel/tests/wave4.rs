use flows_kernel::{ValidateOptions, validate_flow_value, validate_flow_with_schemas_opts};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn flow(trigger: Value, nodes: Value) -> Value {
    let first = nodes[0]["id"].clone();
    json!({"schema":"archway.flows.definition.v1","title":"Wave four","slug":"wave-four",
        "tenant":{"connectProfileSlug":"shop_a"},"trigger":trigger,"nodes":nodes,
        "edges":[{"from":"start","port":"out","to":first}]})
}

fn with_node(node: Value) -> Value {
    flow(json!({"type":"manual","id":"start"}), json!([node]))
}

fn with_trigger(trigger: Value) -> Value {
    flow(trigger, json!([{"id":"a","type":"noop"}]))
}

fn codes(definition: &Value) -> Vec<String> {
    validate_flow_value(definition)
        .errors
        .into_iter()
        .map(|issue| issue.code)
        .collect()
}

fn accepted(definition: &Value) {
    let report = validate_flow_value(definition);
    assert!(report.valid, "{:?}", report.errors);
}

fn rejected(definition: &Value, code: &str) {
    let found = codes(definition);
    assert!(
        found.iter().any(|c| c == code),
        "{code} not in {found:?} for {definition}"
    );
}

fn blob() -> Value {
    json!({"$blob":{"sha256":"a".repeat(64),"contentType":"text/csv","bytes":1024,"filename":"orders.csv"}})
}

fn agent_loop(llm: Value) -> Value {
    json!({"id":"a","type":"agent_loop","instructions":"Summarize the ticket.",
        "allowedTools":["tickets.lookup"],"maxTurns":4,"maxTokens":4096,"timeoutMs":60000,"llm":llm})
}

fn llm() -> Value {
    json!({"provider":"anthropic","model":"claude-sonnet-5-5","credentialRef":"connect:shop_a/anthropic_key"})
}

#[test]
fn reentry_policy_accepts_documented_shapes() {
    for policy in [
        json!("always"),
        json!("once"),
        json!({"kind":"cooldown","seconds":60}),
        json!({"kind":"cooldown","seconds":31_536_000}),
    ] {
        accepted(&with_trigger(
            json!({"type":"manual","id":"start","reentryPolicy":policy}),
        ));
    }
    accepted(&with_trigger(json!({"type":"manual","id":"start"})));
}

#[test]
fn reentry_policy_rejects_bad_shapes() {
    for policy in [
        json!("sometimes"),
        json!(null),
        json!(7),
        json!({"kind":"cooldown","seconds":59}),
        json!({"kind":"cooldown","seconds":31_536_001}),
        json!({"kind":"cooldown","seconds":90.5}),
        json!({"kind":"cooldown","seconds":"90"}),
        json!({"kind":"cooldown"}),
        json!({"kind":"once","seconds":90}),
        json!({"kind":"cooldown","seconds":90,"extra":true}),
    ] {
        rejected(
            &with_trigger(json!({"type":"manual","id":"start","reentryPolicy":policy})),
            "INVALID_REENTRY_POLICY",
        );
    }
}

#[test]
fn run_mode_applies_to_any_node() {
    for mode in ["live", "manual", "draft"] {
        accepted(&with_node(json!({"id":"a","type":"noop","runMode":mode})));
    }
    for mode in [json!("paused"), json!(1), json!(null), json!(["live"])] {
        rejected(
            &with_node(json!({"id":"a","type":"noop","runMode":mode})),
            "INVALID_RUN_MODE",
        );
    }
}

#[test]
fn email_trigger_is_validated() {
    accepted(&with_trigger(json!({"type":"email","id":"start",
        "toAddressPattern":"orders@inbound.example.com","fromAllowlist":["@vendor.example","ops@vendor.example"],
        "includeAttachments":true,"maxAttachmentBytes":26_214_400,
        "reentryPolicy":"once"})));
    accepted(&with_trigger(json!({"type":"email","id":"start"})));
    for patch in [
        json!({"toAddressPattern":""}),
        json!({"toAddressPattern":"has space"}),
        json!({"fromAllowlist":[]}),
        json!({"fromAllowlist":["no-at-sign"]}),
        json!({"fromAllowlist":"ops@vendor.example"}),
        json!({"includeAttachments":"yes"}),
        json!({"maxAttachmentBytes":0}),
        json!({"maxAttachmentBytes":26_214_401}),
    ] {
        let mut trigger = json!({"type":"email","id":"start"});
        trigger
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        rejected(&with_trigger(trigger), "INVALID_EMAIL_TRIGGER");
    }
}

#[test]
fn file_transform_accepts_each_operation() {
    for op in [
        "csv_parse",
        "csv_generate",
        "xlsx_parse",
        "xml_parse",
        "pdf_extract_text",
        "json_to_csv",
    ] {
        accepted(&with_node(
            json!({"id":"a","type":"file_transform","operation":op,
            "source":{"$expr":"trigger.attachment"},"outputMode":"json",
            "options":{"delimiter":";","sheetName":"Sheet1","headers":["a","b"],"maxRows":100},
            "maxInputBytes":1_000_000,"maxOutputBytes":52_428_800}),
        ));
    }
    accepted(&with_node(
        json!({"id":"a","type":"file_transform","operation":"csv_parse","source":blob()}),
    ));
    accepted(&with_node(
        json!({"id":"a","type":"file_transform","operation":"blob_fetch",
        "url":"https://files.example.com/a.csv","credentialRef":"connect:shop_a/files_key"}),
    ));
    accepted(&with_node(
        json!({"id":"a","type":"file_transform","operation":"blob_put",
        "source":blob(),"url":{"$expr":"trigger.upload_url"},"outputMode":"blob",
        "idempotencyKey":{"$expr":"concat('put:', trigger.event_id)"},
        "options":{"contentType":"text/csv","filename":"out.csv"}}),
    ));
}

#[test]
fn file_transform_rejects_bad_configuration() {
    let base = |patch: Value| {
        let mut node = json!({"id":"a","type":"file_transform","operation":"csv_parse",
            "source":{"$expr":"trigger.attachment"}});
        node.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        with_node(node)
    };
    for patch in [
        json!({"operation":"zip_extract"}),
        json!({"operation":null}),
        json!({"source":null}),
        json!({"source":{"$blob":{"sha256":"A".repeat(64),"contentType":"text/csv","bytes":1}}}),
        json!({"source":{"$blob":{"sha256":"a".repeat(64),"contentType":"text csv","bytes":1}}}),
        json!({"source":{"$blob":{"sha256":"a".repeat(64),"contentType":"text/csv","bytes":52_428_801}}}),
        json!({"source":{"$blob":{"sha256":"a".repeat(64),"contentType":"text/csv","bytes":-1}}}),
        json!({"source":{"$blob":{"sha256":"a".repeat(64),"contentType":"text/csv","bytes":1,"filename":"a/b.csv"}}}),
        json!({"source":{"$blob":{"sha256":"a".repeat(64),"contentType":"text/csv","bytes":1,"filename":"a\nb.csv"}}}),
        json!({"source":{"$blob":{"sha256":"a".repeat(64),"contentType":"text/csv","bytes":1,"extra":1}}}),
        json!({"source":{"$expr":"trigger.a","other":1}}),
        json!({"url":"https://files.example.com/a.csv"}),
        json!({"credentialRef":"connect:shop_a/files_key"}),
        json!({"options":{"unknown":1}}),
        json!({"options":{"delimiter":",,"}}),
        json!({"options":{"maxRows":0}}),
        json!({"options":{"contentType":"nope"}}),
        json!({"outputMode":"stream"}),
        json!({"maxInputBytes":0}),
        json!({"maxInputBytes":52_428_801}),
        json!({"maxOutputBytes":1.5}),
    ] {
        rejected(&base(patch.clone()), "INVALID_FILE_TRANSFORM");
    }
    for node in [
        json!({"id":"a","type":"file_transform","operation":"csv_parse"}),
        json!({"id":"a","type":"file_transform","operation":"blob_fetch"}),
        json!({"id":"a","type":"file_transform","operation":"blob_fetch","url":"http://files.example.com/a.csv"}),
        json!({"id":"a","type":"file_transform","operation":"blob_fetch","url":"https://user@files.example.com/a.csv"}),
        json!({"id":"a","type":"file_transform","operation":"blob_fetch","url":"https://files.example.com/a.csv","source":"x"}),
        json!({"id":"a","type":"file_transform","operation":"blob_fetch","url":"https://files.example.com/a.csv","credentialRef":"has space"}),
        json!({"id":"a","type":"file_transform","operation":"blob_put","source":blob()}),
    ] {
        rejected(&with_node(node), "INVALID_FILE_TRANSFORM");
    }
}

#[test]
fn file_transform_dynamic_fields_are_scanned() {
    let definition = with_node(
        json!({"id":"a","type":"file_transform","operation":"blob_put",
        "source":blob(),"url":"https://files.example.com/a","credentialRef":concat!("sk", "-proj-abcdefghijklmnopqrstuvwxyz0123456789")}),
    );
    assert!(!validate_flow_value(&definition).valid);
    let definition = with_node(
        json!({"id":"a","type":"file_transform","operation":"csv_parse",
        "source":{"$expr":"trigger.a +"}}),
    );
    assert!(!validate_flow_value(&definition).valid);
}

#[test]
fn llm_config_is_optional_and_backwards_compatible() {
    let mut plain = agent_loop(llm());
    plain.as_object_mut().unwrap().remove("llm");
    accepted(&with_node(plain));
    accepted(&with_node(agent_loop(llm())));
    accepted(&with_node(
        json!({"id":"a","type":"agent","instructions":"Run agent.","allowedTools":["t"],"maxSteps":3,
        "timeoutMs":1000,"outputSchema":{"type":"object"},"llm":{
        "provider":"gateway","model":"vendor/model:1","credentialRef":"connect:shop_a/gateway_key",
        "endpointUrl":"https://gateway.example.com/v1","systemPrompt":"Be brief.",
        "maxTokens":128_000,"maxCostUsd":50,"temperature":2,
        "responseSchema":{"type":"object","properties":{"a":{"type":"string"}}}}}),
    ));
}

#[test]
fn llm_config_rejects_bad_values() {
    let patch = |field: &str, value: Value| {
        let mut config = llm();
        config[field] = value;
        with_node(agent_loop(config))
    };
    for (field, value) in [
        ("provider", json!("cohere")),
        ("model", json!("")),
        ("model", json!("bad model")),
        ("model", json!("m".repeat(129))),
        ("credentialRef", json!("")),
        ("credentialRef", json!("has space")),
        ("credentialRef", json!(7)),
        ("endpointUrl", json!("https://gateway.example.com")),
        ("systemPrompt", json!("p".repeat(16_001))),
        ("systemPrompt", json!(5)),
        ("maxTokens", json!(0)),
        ("maxTokens", json!(128_001)),
        ("maxTokens", json!(10.5)),
        ("maxCostUsd", json!(0)),
        ("maxCostUsd", json!(50.01)),
        ("maxCostUsd", json!("5")),
        ("temperature", json!(-0.1)),
        ("temperature", json!(2.1)),
        ("responseSchema", json!([])),
        ("responseSchema", json!({"type":"array"})),
        (
            "responseSchema",
            json!({"type":"object","properties":{"a":{"$ref":"https://x.example/s"}}}),
        ),
        ("unknown", json!(1)),
    ] {
        rejected(&patch(field, value.clone()), "INVALID_LLM_CONFIG");
    }
    for key in [
        concat!("sk", "-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"),
        concat!("AIza", "SyA1234567890abcdefghijklmnopqrstuv"),
    ] {
        rejected(&patch("credentialRef", json!(key)), "RAW_SECRET");
    }
    let mut missing = llm();
    missing.as_object_mut().unwrap().remove("credentialRef");
    rejected(&with_node(agent_loop(missing)), "INVALID_LLM_CONFIG");
    rejected(
        &with_node(agent_loop(json!("anthropic"))),
        "INVALID_LLM_CONFIG",
    );
}

#[test]
fn llm_endpoint_requires_gateway_https_without_credentials() {
    let gateway = |url: &str| {
        let mut config = llm();
        config["provider"] = json!("gateway");
        config["endpointUrl"] = json!(url);
        with_node(agent_loop(config))
    };
    accepted(&gateway("https://gateway.example.com/v1"));
    for url in [
        "http://gateway.example.com",
        "https://user:pass@gateway.example.com",
        "https://user@gateway.example.com",
        "gateway.example.com",
    ] {
        assert!(!validate_flow_value(&gateway(url)).valid, "{url}");
    }
}

fn put(patch: Value) -> Value {
    let mut node = json!({"id":"a","type":"file_transform","operation":"blob_put","source":blob(),
        "url":"https://files.example.com/a","idempotencyKey":{"$expr":"concat('put:', trigger.event_id)"}});
    node.as_object_mut()
        .unwrap()
        .extend(patch.as_object().unwrap().clone());
    with_node(node)
}

fn fetch(patch: Value) -> Value {
    let mut node = json!({"id":"a","type":"file_transform","operation":"blob_fetch",
        "url":"https://files.example.com/a.csv"});
    node.as_object_mut()
        .unwrap()
        .extend(patch.as_object().unwrap().clone());
    with_node(node)
}

fn parse(patch: Value) -> Value {
    let mut node = json!({"id":"a","type":"file_transform","operation":"csv_parse",
        "source":{"$expr":"trigger.attachment"}});
    node.as_object_mut()
        .unwrap()
        .extend(patch.as_object().unwrap().clone());
    with_node(node)
}

fn gateway(patch: Value) -> Value {
    let mut config = json!({"provider":"gateway","model":"vendor/model:1",
        "credentialRef":"connect:shop_a/gateway_key","endpointUrl":"https://gateway.example.com/v1"});
    config
        .as_object_mut()
        .unwrap()
        .extend(patch.as_object().unwrap().clone());
    with_node(
        json!({"id":"a","type":"agent","instructions":"Run agent.","allowedTools":["t"],"maxSteps":3,
        "timeoutMs":1000,"outputSchema":{"type":"object"},"llm":config}),
    )
}

#[test]
fn legacy_wave4_option_skips_only_wave4_contracts() {
    let invalid = with_node(json!({"id":"a","type":"noop","runMode":"paused","llm":{"model":1}}));
    let legacy = ValidateOptions {
        allow_legacy_wave4: true,
        ..ValidateOptions::default()
    };
    rejected(&invalid, "INVALID_RUN_MODE");
    assert!(validate_flow_with_schemas_opts(&invalid, &BTreeMap::new(), legacy).valid);
    let trigger = with_trigger(
        json!({"type":"manual","id":"start","reentryPolicy":"never","toAddressPattern":"x"}),
    );
    assert!(!validate_flow_value(&trigger).valid);
    assert!(validate_flow_with_schemas_opts(&trigger, &BTreeMap::new(), legacy).valid);
    let broken = json!({"schema":"archway.flows.definition.v1","slug":"x"});
    assert!(!validate_flow_with_schemas_opts(&broken, &BTreeMap::new(), legacy).valid);
    let parsed: ValidateOptions = serde_json::from_value(json!({"allowLegacyWave4":true})).unwrap();
    assert!(parsed.allow_legacy_wave4);
    assert!(!ValidateOptions::default().allow_legacy_wave4);
}

#[test]
fn credential_refs_are_bound_to_the_tenant_connect_profile() {
    for good in [
        "connect:shop_a/anthropic_key",
        "connect:shop_a/team/key-1.v2",
    ] {
        accepted(&with_node(agent_loop(
            json!({"provider":"anthropic","model":"m","credentialRef":good}),
        )));
        accepted(&fetch(json!({"credentialRef":good})));
        accepted(&put(json!({"credentialRef":good})));
    }
    for bad in [
        "connect:anthropic/prod",
        "connect:shop_b/key",
        "connect:SHOP_A/key",
        "connect: shop_a/key",
        "connect:shop_a /key",
        " connect:shop_a/key",
        "connect:shop_a",
        "connect:shop_a/",
        "connect:shop_a/1key",
        "connect:shop_a/a..b",
        "connect:shop_a/../key",
        "connect:shop_a/a//b",
        "connect:shop_a/a/",
        "connect:shop_a/a\\b",
        "connect:shop_a/a b",
        "connect:shop_a/a\u{0}b",
        "connect:shop_a/a\nb",
        "connect:shop_a/a\u{202e}b",
        "connect:shop_a/\u{ff21}",
        "vault:shop_a/key",
        "prod",
    ] {
        let llm = json!({"provider":"anthropic","model":"m","credentialRef":bad});
        rejected(&with_node(agent_loop(llm)), "INVALID_LLM_CONFIG");
        rejected(
            &fetch(json!({"credentialRef":bad})),
            "INVALID_FILE_TRANSFORM",
        );
        rejected(&put(json!({"credentialRef":bad})), "INVALID_FILE_TRANSFORM");
    }
    let long = format!("connect:shop_a/k{}", "a".repeat(150));
    rejected(
        &fetch(json!({"credentialRef":long})),
        "INVALID_FILE_TRANSFORM",
    );
}

#[test]
fn raw_secrets_in_model_credential_and_url_fields_are_refused() {
    let key = concat!("sk", "-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789");
    for (model, cred) in [
        (key, "connect:shop_a/anthropic_key"),
        ("m", key),
        (
            "m",
            concat!(
                "connect:shop_a/sk",
                "-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"
            ),
        ),
    ] {
        let llm = json!({"provider":"anthropic","model":model,"credentialRef":cred});
        assert!(
            !validate_flow_value(&with_node(agent_loop(llm))).valid,
            "{model} {cred}"
        );
    }
    for url in [
        "https://user:pass@files.example.com/a",
        concat!(
            "https://files.example.com/a?x=sk",
            "-proj-abcdefghijklmnopqrstuvwxyz0123456789"
        ),
    ] {
        assert!(
            !validate_flow_value(&fetch(json!({"url":url}))).valid,
            "{url}"
        );
    }
    assert!(!validate_flow_value(&fetch(json!({"credentialRef":key}))).valid);
}

#[test]
fn llm_model_rejects_secrets_and_unsafe_characters() {
    for model in [
        "-model",
        ".model",
        "bad model",
        "m\u{202e}",
        "m\u{200b}",
        "m\n",
        "mödel",
        "m;rm",
    ] {
        rejected(
            &with_node(agent_loop(json!({"provider":"anthropic","model":model,
                "credentialRef":"connect:shop_a/anthropic_key"}))),
            "INVALID_LLM_CONFIG",
        );
    }
    for model in [
        "gpt-5",
        "vendor/model:1",
        "claude-sonnet-5-5",
        "gemini-2.5-pro.latest",
    ] {
        accepted(&with_node(agent_loop(
            json!({"provider":"openai","model":model,
            "credentialRef":"connect:shop_a/openai_key"}),
        )));
    }
}

const SSRF_URLS: &[&str] = &[
    "http://files.example.com/a",
    "ftp://files.example.com/a",
    "file:///etc/passwd",
    "https://",
    "https:///a",
    "https://127.0.0.1/a",
    "https://10.0.0.5/a",
    "https://169.254.169.254/latest/meta-data",
    "https://0.0.0.0/",
    "https://2130706433/",
    "https://0x7f000001/",
    "https://0x7f.0.0.1/",
    "https://0177.0.0.1/",
    "https://017700000001/",
    "https://127.1/",
    "https://1.2.3.4:8443/a",
    "https://[::1]/a",
    "https://[::ffff:127.0.0.1]/a",
    "https://[2001:db8::1]:443/a",
    "https://localhost/a",
    "https://LOCALHOST/a",
    "https://localhost:8080/a",
    "https://intranet/a",
    "https://metadata/a",
    "https://svc.internal/a",
    "https://svc.INTERNAL/a",
    "https://printer.local/a",
    "https://app.localhost/a",
    "https://example.com./a",
    "https://.example.com/a",
    "https://exa..mple.com/a",
    "https://-bad.example.com/a",
    "https://bad-.example.com/a",
    "https://exa_mple.com/a",
    "https://user@files.example.com/a",
    "https://files.example.com@evil.example.com/a",
    "https://files.example.com\\@evil.example.com/a",
    "https://files.example.com:0/a",
    "https://files.example.com:65536/a",
    "https://files.example.com:08080/a",
    "https://files.example.com:abc/a",
    "https://files.example.com:/a",
    "https://files.example.com/a#frag",
    "https://files.example.com/a b",
    "https://files.example.com/a\tb",
    "https://files.example.com/a\u{0}b",
    "https://files.example.com/a\u{200b}b",
    "https://files.example.com/\u{ff0e}",
    "https://fi\u{200b}les.example.com/a",
    "https://exämple.com/a",
    "https://files.example.com/a?",
    "https://files.example.com/a?&",
    "https://files.example.com/a?key=abc",
    "https://files.example.com/a?KEY=abc",
    "https://files.example.com/a?x=1&api_key=abc",
    "https://files.example.com/a?apikey=abc",
    "https://files.example.com/a?Token=abc",
    "https://files.example.com/a?access_token=abc",
    "https://files.example.com/a?secret=abc",
    "https://files.example.com/a?password=abc",
    "https://files.example.com/a?passwd=abc",
    "https://files.example.com/a?sig=abc",
    "https://files.example.com/a?signature=abc",
    "https://files.example.com/a?X-Amz-Signature=abc",
    "https://files.example.com/a?x-amz-credential=abc",
    "https://files.example.com/a?x-amz-security-token=abc",
    "https://files.example.com/a?X-Goog-Signature=abc",
    "https://files.example.com/a?auth=abc",
    "https://files.example.com/a?Authorization=abc",
    "https://files.example.com/a?key",
    "https://files.example.com?token=abc",
    "https://files.example.com/a?%6Bey=abc",
    "https://files.example.com/a?a=1&&b=2",
];

#[test]
fn remote_urls_reject_ssrf_and_credential_bearing_shapes() {
    let too_long = format!("https://files.example.com/{}", "a".repeat(2048));
    for url in SSRF_URLS.iter().copied().chain([too_long.as_str()]) {
        rejected(&fetch(json!({"url":url})), "INVALID_FILE_TRANSFORM");
        rejected(&put(json!({"url":url})), "INVALID_FILE_TRANSFORM");
        rejected(&gateway(json!({"endpointUrl":url})), "INVALID_LLM_CONFIG");
    }
    for url in [
        "https://files.example.com",
        "https://files.example.com/",
        "https://files.example.com:443/a",
        "https://files.example.com:65535/a",
        "https://a.b.example.co.uk/a/b.csv",
        "https://xn--bcher-kva.example/a",
        "https://127.0.0.1.example.com/a",
        "https://files.example.com/a@b",
        "https://files.example.com/a?page=2&sort=name",
        "https://files.example.com/a?keyword=abc&monkey=1&tokens=2",
        "https://files.example.com/a?name",
        "https://files.example.com/a?q=a%20b",
    ] {
        accepted(&fetch(json!({"url":url})));
        accepted(&put(json!({"url":url})));
        accepted(&gateway(json!({"endpointUrl":url})));
    }
}

#[test]
fn gateway_requires_endpoint_and_other_providers_forbid_it() {
    accepted(&gateway(json!({})));
    let mut missing = gateway(json!({}));
    missing["nodes"][0]["llm"]
        .as_object_mut()
        .unwrap()
        .remove("endpointUrl");
    rejected(&missing, "INVALID_LLM_CONFIG");
    rejected(&gateway(json!({"provider":"openai"})), "INVALID_LLM_CONFIG");
    rejected(&gateway(json!({"endpointUrl":null})), "INVALID_LLM_CONFIG");
}

#[test]
fn file_source_validates_nested_blob_references() {
    let bad_blob = json!({"$blob":{"sha256":"zz","contentType":"text/csv","bytes":1}});
    let good = blob();
    for source in [
        json!({"files":[bad_blob.clone()]}),
        json!([bad_blob.clone()]),
        json!({"a":{"b":{"c":bad_blob.clone()}}}),
        json!([[{"x":bad_blob.clone()}]]),
        json!({"outer":{"$blob":{"sha256":"a".repeat(64),"contentType":"text/csv","bytes":1},"extra":1}}),
        json!({"x":{"$blob":{"sha256":"a".repeat(64),"contentType":"text/csv","bytes":1,"filename":"../x"}}}),
        json!({"x":{"$blob":"not-an-object"}}),
        json!({"x":{"$expr":"trigger.a","other":1}}),
        json!({"x":[{"$expr":1}]}),
        json!({"x":{"$blob":null}}),
    ] {
        rejected(
            &parse(json!({"source":source.clone()})),
            "INVALID_FILE_TRANSFORM",
        );
        rejected(&put(json!({"source":source})), "INVALID_FILE_TRANSFORM");
    }
    for source in [
        json!({"files":[good.clone(), good.clone()]}),
        json!([{"nested":{"file":good.clone()}}]),
        json!({"rows":[1,"two",null,{"k":{"$expr":"trigger.v"}}]}),
        json!("literal"),
        json!(5),
    ] {
        accepted(&parse(json!({"source":source})));
    }
    let mut deep = good.clone();
    for _ in 0..40 {
        deep = json!({"n":deep});
    }
    rejected(&parse(json!({"source":deep})), "INVALID_FILE_TRANSFORM");
    let wide = Value::Array((0..5000).map(|_| json!(1)).collect());
    rejected(&parse(json!({"source":wide})), "INVALID_FILE_TRANSFORM");
}

#[test]
fn response_schema_reuses_the_hardened_form_schema_rules() {
    let schema = |value: Value| gateway(json!({"responseSchema":value}));
    let nest = |levels: usize| {
        let mut inner = json!({"type":"string"});
        for _ in 0..levels {
            inner = json!({"type":"object","properties":{"a":inner}});
        }
        inner
    };
    for bad in [
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"(a+)+$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"(a|aa)*b"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"(?=x)a"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"[a-z]+$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"[a-z]+b"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"a.*b"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^foo|[a-z]+$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"[a-z]{1,4096}$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^a{1,2000}a{1,2000}$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":format!("^{}!$", "a{0,2}".repeat(14))}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":format!("{}!", "a{0,64}".repeat(3))}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^.*a{0,64}a{0,64}!$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"a{0,63}!|a{0,63}!"}}}),
        json!({"type":"object","properties":{"__proto__":{"type":"string"}}}),
        json!({"type":"object","properties":{"constructor":{"type":"string"}}}),
        json!({"type":"object","properties":{"prototype":{"type":"string"}}}),
        json!({"type":"object","properties":{"a":{"type":"object","properties":{"__proto__":{"type":"string"}}}}}),
        json!({"type":"object","properties":{"a":{"type":"string"}},"required":["__proto__"]}),
        json!({"type":"object","properties":{"a":{"$ref":"#/$defs/x"}}}),
        json!({"type":"object","$ref":"#/$defs/x","properties":{"a":{"type":"string"}}}),
        json!({"type":"object","$defs":{"x":{"type":"string"}},"properties":{"a":{"type":"string"}}}),
        json!({"type":"object","$id":"https://x.example/s","properties":{"a":{"type":"string"}}}),
        json!({"type":"object","$anchor":"a","properties":{"a":{"type":"string"}}}),
        json!({"type":"object","$dynamicRef":"#x","properties":{"a":{"type":"string"}}}),
        json!({"type":"object","allOf":[{"type":"object"}],"properties":{"a":{"type":"string"}}}),
        json!({"type":"object"}),
        json!({"type":"object","properties":{}}),
        json!({"type":"object","properties":{"a":{"type":"string","format":"hostname"}}}),
        json!({"type":"object","properties":{"a":{"type":"string"}},"default":{"__proto__":1}}),
        json!({"type":"object","properties":{"a":{"type":"string","minLength":5,"maxLength":1}}}),
        nest(13),
        json!({"type":"object","properties":{"a":{"type":"string","description":"x".repeat(33_000)}}}),
    ] {
        rejected(&schema(bad.clone()), "INVALID_LLM_CONFIG");
        rejected(
            &with_node(agent_loop(
                json!({"provider":"anthropic","model":"m","credentialRef":"connect:shop_a/k","responseSchema":bad}),
            )),
            "INVALID_LLM_CONFIG",
        );
    }
    for ok in [
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^[a-z]{1,8}$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^[a-z]+$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^[A-Za-z0-9_.:-]{1,256}$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"\\d{4}-\\d{2}-\\d{2}"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"[a-z]{1,16}"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^[a-z]{1,4096}$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^\\+?[1-9]\\d{1,14}$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^[1-9][0-9]{3}\\s?[A-Z]{2}$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^[A-Z]{1,2}\\d[A-Z\\d]?\\s?\\d[A-Z]{2}$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$"}}}),
        json!({"type":"object","properties":{"a":{"type":"string","pattern":"^[A-Z]{2,3}-\\d+$"}}}),
        json!({"type":"object","properties":{"$ref":{"type":"string"},"$id":{"type":"string"},"$defs":{"type":"string"}}}),
        json!({"type":"object","properties":{"a":{"type":"array","items":{"type":"integer","minimum":0}}},"required":["a"],"additionalProperties":false}),
        json!({"type":"object","properties":{"a":{"enum":["x","y"]}}}),
        nest(4),
    ] {
        accepted(&schema(ok));
    }
}

#[test]
fn unsafe_characters_are_rejected_with_one_exact_set() {
    let unsafe_chars = [
        '\u{0}', '\u{8}', '\u{a}', '\u{1f}', '\u{7f}', '\u{80}', '\u{85}', '\u{9f}', '\u{feff}',
        '\u{200b}', '\u{200c}', '\u{200d}', '\u{200e}', '\u{200f}', '\u{202a}', '\u{202b}',
        '\u{202c}', '\u{202d}', '\u{202e}', '\u{2066}', '\u{2067}', '\u{2068}', '\u{2069}',
    ];
    let safe_chars = [
        '\u{a0}', '\u{a1}', '\u{2010}', '\u{2028}', '\u{2065}', '\u{206a}', '\u{fffd}', 'é', '日',
    ];
    for c in unsafe_chars {
        let name = format!("a{c}b.csv");
        rejected(
            &parse(
                json!({"source":{"$blob":{"sha256":"a".repeat(64),"contentType":"text/csv","bytes":1,"filename":name}}}),
            ),
            "INVALID_FILE_TRANSFORM",
        );
        rejected(
            &parse(json!({"options":{"filename":name}})),
            "INVALID_FILE_TRANSFORM",
        );
        rejected(
            &parse(json!({"options":{"sheetName":name}})),
            "INVALID_FILE_TRANSFORM",
        );
        rejected(
            &parse(json!({"options":{"headers":[name]}})),
            "INVALID_FILE_TRANSFORM",
        );
        rejected(
            &with_trigger(
                json!({"type":"email","id":"start","toAddressPattern":format!("a{c}b@x.example")}),
            ),
            "INVALID_EMAIL_TRIGGER",
        );
        rejected(
            &with_trigger(
                json!({"type":"email","id":"start","fromAllowlist":[format!("a{c}b@x.example")]}),
            ),
            "INVALID_EMAIL_TRIGGER",
        );
    }
    rejected(
        &parse(json!({"options":{"delimiter":"\u{200b}"}})),
        "INVALID_FILE_TRANSFORM",
    );
    for c in safe_chars {
        let name = format!("a{c}b.csv");
        accepted(&parse(
            json!({"options":{"filename":name,"sheetName":name,"headers":[name]}}),
        ));
    }
}

#[test]
fn filenames_reject_traversal_spoofing_and_reserved_names() {
    let as_blob = |name: &str| {
        parse(
            json!({"source":{"$blob":{"sha256":"a".repeat(64),"contentType":"text/csv","bytes":1,"filename":name}}}),
        )
    };
    let as_option = |name: &str| parse(json!({"options":{"filename":name}}));
    let long = "a".repeat(256);
    for name in [
        ".",
        "..",
        "...",
        " a.csv",
        "a.csv ",
        "\ta.csv",
        ".hidden",
        "a.csv.",
        "a.",
        "a/b",
        "../a",
        "a\\b",
        "a:b.csv",
        "C:evil.csv",
        "CON",
        "con",
        "Con.txt",
        "PRN",
        "prn.csv",
        "AUX",
        "aux.tar.gz",
        "NUL",
        "nul.txt",
        "COM1",
        "com9.csv",
        "LPT1",
        "lpt9.txt",
        "CON .txt",
        "con.",
        "a\u{3000}",
        "\u{a0}a.csv",
        long.as_str(),
        "",
    ] {
        rejected(&as_blob(name), "INVALID_FILE_TRANSFORM");
        rejected(&as_option(name), "INVALID_FILE_TRANSFORM");
    }
    for name in [
        "orders.csv",
        "a b.csv",
        "CONSOLE.txt",
        "COM0.csv",
        "COM10.csv",
        "LPT0",
        "CON-1.csv",
        "my.CON.csv",
        "report (1).csv",
        "é.csv",
        "a",
    ] {
        accepted(&as_blob(name));
        accepted(&as_option(name));
    }
    accepted(&parse(
        json!({"options":{"filename":{"$expr":"trigger.name"}}}),
    ));
}

#[test]
fn file_options_accept_expressions_for_every_key() {
    accepted(&parse(json!({"options":{
        "delimiter":{"$expr":"trigger.d"},"sheetName":{"$expr":"trigger.s"},"headers":{"$expr":"trigger.h"},
        "contentType":{"$expr":"trigger.c"},"filename":{"$expr":"trigger.f"},"maxRows":{"$expr":"trigger.m"}}})));
    rejected(
        &parse(json!({"options":{"maxRows":{"$expr":"trigger.m","extra":1}}})),
        "INVALID_FILE_TRANSFORM",
    );
    rejected(
        &parse(json!({"options":{"maxRows":{"$expr":5}}})),
        "INVALID_FILE_TRANSFORM",
    );
}

#[test]
fn email_fields_are_forbidden_on_other_triggers() {
    for kind in [
        "manual", "webhook", "schedule", "poll", "form", "chat", "subflow",
    ] {
        for patch in [
            json!({"toAddressPattern":"orders@inbound.example.com"}),
            json!({"fromAllowlist":["@vendor.example"]}),
            json!({"includeAttachments":true}),
            json!({"maxAttachmentBytes":10}),
        ] {
            let mut trigger = json!({"type":kind,"id":"start"});
            trigger
                .as_object_mut()
                .unwrap()
                .extend(patch.as_object().unwrap().clone());
            rejected(&with_trigger(trigger), "INVALID_EMAIL_TRIGGER");
        }
    }
}

#[test]
fn blob_put_requires_a_dynamic_idempotency_key() {
    let mut without = put(json!({}));
    without["nodes"][0]
        .as_object_mut()
        .unwrap()
        .remove("idempotencyKey");
    rejected(&without, "MISSING_IDEMPOTENCY_KEY");
    rejected(
        &put(json!({"idempotencyKey":"static"})),
        "INVALID_IDEMPOTENCY_KEY",
    );
    rejected(
        &put(json!({"idempotencyKey":{"$expr":"'constant'"}})),
        "INVALID_IDEMPOTENCY_KEY",
    );
    accepted(&put(json!({})));
    accepted(&fetch(json!({})));
    accepted(&parse(json!({})));
}

#[test]
fn llm_is_limited_to_agent_nodes_without_ambiguous_overrides() {
    for node in [
        json!({"id":"a","type":"noop","llm":llm()}),
        json!({"id":"a","type":"transform","expression":"1","llm":llm()}),
        json!({"id":"a","type":"file_transform","operation":"csv_parse","source":"x","llm":llm()}),
        json!({"id":"a","type":"noop","llm":"not-an-object"}),
    ] {
        rejected(&with_node(node), "INVALID_LLM_CONFIG");
    }
    for field in ["maxTokens", "temperature"] {
        let mut config = llm();
        config[field] = if field == "maxTokens" {
            json!(1024)
        } else {
            json!(0.5)
        };
        let mut node = agent_loop(config);
        node["temperature"] = json!(0.5);
        let found = codes(&with_node(node));
        assert!(
            found.iter().any(|c| c == "INVALID_LLM_CONFIG"),
            "{field} {found:?}"
        );
    }
    let mut config = llm();
    config["temperature"] = json!(0.2);
    let node = agent_loop(config);
    assert!(node.get("temperature").is_none());
    accepted(&with_node(node));
    let mut config = llm();
    config["maxTokens"] = json!(1024);
    rejected(&with_node(agent_loop(config.clone())), "INVALID_LLM_CONFIG");

    // llm.maxTokens satisfies agent_loop when top-level maxTokens is omitted.
    let mut node_without_top_tokens = agent_loop(config);
    node_without_top_tokens
        .as_object_mut()
        .unwrap()
        .remove("maxTokens");
    accepted(&with_node(node_without_top_tokens));

    // env:<NAME> credentialRef is allowed on llm configs for standalone/dev deployments.
    let mut env_llm = llm();
    env_llm["credentialRef"] = json!("env:OPENAI_API_KEY");
    accepted(&with_node(agent_loop(env_llm)));
    let mut bad_env = llm();
    bad_env["credentialRef"] = json!("env:123_BAD");
    rejected(&with_node(agent_loop(bad_env)), "INVALID_LLM_CONFIG");

    // Error trigger type is valid in the IR.
    accepted(&with_trigger(json!({"id": "start", "type": "error"})));
}

#[test]
fn legacy_patterns_option_preserves_stored_flows_and_strict_names_field_and_anchor() {
    let legacy_schema = json!({
        "type": "object",
        "properties": { "code": { "type": "string", "pattern": "\\d+" } },
        "required": ["code"],
        "additionalProperties": false
    });
    let form_flow =
        with_trigger(json!({ "id": "start", "type": "form", "inputSchema": legacy_schema }));
    let mcp_flow =
        with_trigger(json!({ "id": "start", "type": "mcp_tool", "inputSchema": legacy_schema }));
    let agent_flow = with_node(json!({
        "id": "a",
        "type": "agent",
        "instructions": "Run agent.",
        "allowedTools": ["t"],
        "maxSteps": 3,
        "timeoutMs": 1000,
        "outputSchema": legacy_schema
    }));
    let loop_flow = with_node(json!({
        "id": "a",
        "type": "agent_loop",
        "instructions": "Check order",
        "allowedTools": ["t"],
        "maxTurns": 2,
        "maxToolCalls": 2,
        "maxTokens": 1000,
        "maxCostUsd": 1.0,
        "timeoutMs": 30000,
        "mutationPolicy": "read_only",
        "outputSchema": legacy_schema
    }));
    let llm_flow = gateway(json!({ "responseSchema": legacy_schema }));

    let legacy_opts = ValidateOptions {
        allow_legacy_patterns: true,
        ..ValidateOptions::default()
    };
    for candidate in [&form_flow, &mcp_flow, &agent_flow, &loop_flow, &llm_flow] {
        let strict_report = validate_flow_value(candidate);
        assert!(!strict_report.valid);
        let msg = strict_report
            .errors
            .iter()
            .map(|e| e.message.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        assert!(msg.contains("`code`"), "{msg}");
        assert!(msg.contains("must start with ^"), "{msg}");
        assert!(msg.contains("^\\d+$"), "{msg}");

        let legacy_report = validate_flow_with_schemas_opts(
            candidate,
            &std::collections::BTreeMap::new(),
            legacy_opts,
        );
        assert!(legacy_report.valid, "{:?}", legacy_report.errors);
    }
}

#[test]
fn agent_loop_llm_max_tokens_enforces_runtime_bounds() {
    let loop_with_llm_tokens = |tokens: Value| {
        let mut config = llm();
        config["maxTokens"] = tokens;
        let mut node = agent_loop(config);
        node.as_object_mut().unwrap().remove("maxTokens");
        with_node(node)
    };

    for invalid in [json!(100), json!(511), json!(128_001)] {
        let flow = loop_with_llm_tokens(invalid);
        rejected(&flow, "INVALID_AGENT_LOOP");
        rejected(&flow, "INVALID_LLM_CONFIG");
    }
    for valid in [json!(512), json!(1024), json!(128_000)] {
        accepted(&loop_with_llm_tokens(valid));
    }

    let mut agent_llm = llm();
    agent_llm["maxTokens"] = json!(100);
    accepted(&with_node(json!({
        "id": "a",
        "type": "agent",
        "instructions": "Run agent.",
        "allowedTools": ["t"],
        "maxSteps": 2,
        "timeoutMs": 1000,
        "outputSchema": {"type": "object"},
        "llm": agent_llm,
    })));
}

#[test]
fn standalone_llm_node_validates_nested_and_flat_forms_without_allowed_tools() {
    // Nested llm: {...} form with zero allowedTools
    accepted(&with_node(json!({
        "id": "summarize",
        "type": "llm",
        "instructions": "Summarize the order",
        "input": {"order": {"$expr": "trigger.payload"}},
        "sideEffects": "none",
        "outputSchema": {"type": "object", "properties": {"summary": {"type": "string"}}, "additionalProperties": false},
        "timeoutMs": 30000,
        "llm": {
            "provider": "openai",
            "model": "gpt-5",
            "credentialRef": "env:OPENAI_API_KEY",
            "maxTokens": 100,
            "temperature": 0.3,
            "maxCostUsd": 0.5
        }
    })));

    // Concise flat top-level form with connect: credentialRef and system alias
    accepted(&with_node(json!({
        "id": "classify",
        "type": "llm",
        "instructions": {"$expr": "trigger.payload.prompt"},
        "provider": "anthropic",
        "model": "claude-sonnet-4-6",
        "credentialRef": "connect:shop_a/anthropic_key",
        "system": "Be concise.",
        "maxTokens": 1,
        "temperature": 2.0,
        "maxCostUsd": 50.0
    })));

    // Optional credentialRef (provider env default) works in both flat and nested forms
    accepted(&with_node(json!({
        "id": "default_cred_flat",
        "type": "llm",
        "instructions": "Hello",
        "provider": "openai",
        "model": "gpt-5"
    })));
    accepted(&with_node(json!({
        "id": "default_cred_nested",
        "type": "llm",
        "instructions": "Hello",
        "llm": {
            "provider": "anthropic",
            "model": "claude-sonnet-4-6"
        }
    })));

    // Gateway provider requires endpointUrl or baseUrl (never both); pinned providers forbid baseUrl too
    accepted(&with_node(json!({
        "id": "gw",
        "type": "llm",
        "instructions": "Hello",
        "provider": "gateway",
        "model": "vendor/model:1",
        "credentialRef": "env:GW_KEY",
        "endpointUrl": "https://gateway.example.com/v1"
    })));
    accepted(&with_node(json!({
        "id": "gw_base",
        "type": "llm",
        "instructions": "Hello",
        "provider": "gateway",
        "model": "vendor/model:1",
        "baseUrl": "https://gateway.example.com/v1"
    })));
    rejected(
        &with_node(json!({
            "id": "gw_both",
            "type": "llm",
            "instructions": "Hello",
            "provider": "gateway",
            "model": "vendor/model:1",
            "endpointUrl": "https://gateway.example.com/v1",
            "baseUrl": "https://gateway.example.com/v2"
        })),
        "INVALID_LLM_CONFIG",
    );
    rejected(
        &with_node(json!({
            "id": "pinned_base",
            "type": "llm",
            "instructions": "Hello",
            "provider": "openai",
            "model": "gpt-5",
            "baseUrl": "https://gateway.example.com/v1"
        })),
        "INVALID_LLM_CONFIG",
    );
    rejected(
        &with_node(json!({
            "id": "gw_bad",
            "type": "llm",
            "instructions": "Hello",
            "provider": "gateway",
            "model": "vendor/model:1",
            "credentialRef": "env:GW_KEY"
        })),
        "INVALID_LLM_CONFIG",
    );

    // Rejects sideEffects != "none"
    for bad_effect in ["idempotent", "non_idempotent"] {
        rejected(
            &with_node(json!({
                "id": "bad_eff",
                "type": "llm",
                "instructions": "Hi",
                "sideEffects": bad_effect,
                "provider": "openai",
                "model": "gpt-5",
                "credentialRef": "env:OPENAI_API_KEY"
            })),
            "INVALID_SIDE_EFFECTS",
        );
    }

    // Rejects allowedTools and mutationPolicy (pure generation only)
    for extra_key in [
        ("allowedTools", json!(["orders.read"])),
        ("mutationPolicy", json!("read_only")),
        ("warrantRef", json!({"$expr": "steps.a.output.warrant"})),
    ] {
        let mut node = json!({
            "id": "bad_tool",
            "type": "llm",
            "instructions": "Hi",
            "provider": "openai",
            "model": "gpt-5",
            "credentialRef": "env:OPENAI_API_KEY"
        });
        node[extra_key.0] = extra_key.1;
        rejected(&with_node(node), "INVALID_LLM_CONFIG");
    }

    // Rejects missing/empty instructions, out-of-range maxTokens/temperature, mixed nested+flat, dual system/systemPrompt
    for bad in [
        json!({"id":"a","type":"llm","instructions":"   ","provider":"openai","model":"gpt-5","credentialRef":"env:OPENAI_API_KEY"}),
        json!({"id":"a","type":"llm","instructions":"Hi","provider":"openai","model":"gpt-5","credentialRef":"env:OPENAI_API_KEY","maxTokens":0}),
        json!({"id":"a","type":"llm","instructions":"Hi","provider":"openai","model":"gpt-5","credentialRef":"env:OPENAI_API_KEY","maxTokens":128001}),
        json!({"id":"a","type":"llm","instructions":"Hi","provider":"openai","model":"gpt-5","credentialRef":"env:OPENAI_API_KEY","temperature":2.1}),
        json!({"id":"a","type":"llm","instructions":"Hi","provider":"openai","model":"gpt-5","credentialRef":"env:OPENAI_API_KEY","system":"a","systemPrompt":"b"}),
        json!({"id":"a","type":"llm","instructions":"Hi","provider":"openai","llm":{"provider":"openai","model":"gpt-5","credentialRef":"env:OPENAI_API_KEY"}}),
        json!({"id":"a","type":"llm","instructions":"Hi","maxTokens":10,"llm":{"provider":"openai","model":"gpt-5","credentialRef":"env:OPENAI_API_KEY","maxTokens":20}}),
    ] {
        rejected(&with_node(bad), "INVALID_LLM_CONFIG");
    }
}
