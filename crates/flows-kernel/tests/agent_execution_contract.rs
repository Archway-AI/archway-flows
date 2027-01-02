use std::collections::BTreeMap;

use flows_kernel::{ValidateOptions, validate_flow_value, validate_flow_with_schemas_opts};
use serde_json::Value;

fn load_suite() -> Value {
    serde_json::from_str(include_str!(
        "../../../tests/conformance/agent-execution-contract-vectors.json"
    ))
    .expect("valid agent-execution-contract-vectors.json")
}

#[test]
fn native_rust_kernel_matches_every_execution_contract_vector() {
    let suite = load_suite();
    assert_eq!(
        suite["schema"].as_str(),
        Some("archway.flows.agent-execution-contract-vectors.v1")
    );
    let vectors = suite["flowValidationVectors"]
        .as_array()
        .expect("flowValidationVectors array");
    assert!(vectors.len() >= 40);

    for vector in vectors {
        let id = vector["id"].as_str().expect("vector id");
        let expect_valid = vector["expectValid"].as_bool().expect("expectValid bool");
        let report = validate_flow_value(&vector["flow"]);
        assert_eq!(
            report.valid, expect_valid,
            "[{id}] expected valid={expect_valid}, got errors={:?}",
            report.errors
        );
        if !expect_valid && let Some(expected_codes) = vector["expectedKernelCodes"].as_array() {
            let actual_codes: Vec<&str> = report.errors.iter().map(|e| e.code.as_str()).collect();
            for expected in expected_codes {
                let code = expected.as_str().expect("expectedKernelCodes string");
                assert!(
                    actual_codes.contains(&code),
                    "[{id}] expected kernel code {code}, got {actual_codes:?}"
                );
            }
        }
    }
}

#[test]
fn replay_legacy_options_preserve_compatibility_for_new_v30_guards() {
    let suite = load_suite();
    let vectors = suite["flowValidationVectors"].as_array().unwrap();
    let legacy_replay_opts = ValidateOptions {
        allow_legacy_approvals: true,
        allow_legacy_patterns: true,
        ..ValidateOptions::default()
    };
    let legacy_wave4_opts = ValidateOptions {
        allow_legacy_wave4: true,
        allow_legacy_patterns: true,
        ..ValidateOptions::default()
    };
    for target_id in [
        "governed_agent_with_native_llm_rejected",
        "warranted_agent_loop_with_native_llm_rejected",
        "agent_task_queue_disallowed_rejected",
        "agent_loop_task_queue_disallowed_rejected",
        "agent_loop_model_blank_rejected",
        "agent_loop_instructions_static_expr_number_rejected",
    ] {
        let vector = vectors
            .iter()
            .find(|v| v["id"].as_str() == Some(target_id))
            .unwrap_or_else(|| panic!("missing vector {target_id}"));
        let report =
            validate_flow_with_schemas_opts(&vector["flow"], &BTreeMap::new(), legacy_replay_opts);
        assert!(
            report.valid,
            "[{target_id}] expected allow_legacy_approvals=true to stay replay-compatible, got {:?}",
            report.errors
        );
        if target_id.contains("native_llm") {
            let w4 = validate_flow_with_schemas_opts(
                &vector["flow"],
                &BTreeMap::new(),
                legacy_wave4_opts,
            );
            assert!(
                w4.valid,
                "[{target_id}] expected allow_legacy_wave4=true to stay replay-compatible, got {:?}",
                w4.errors
            );
        }
    }

    // V30-P2-05: standalone llm static-expr instruction validation stays gated behind legacy approval/wave4 options
    for target_id in [
        "standalone_llm_instructions_static_expr_number_rejected",
        "standalone_llm_instructions_static_expr_null_rejected",
        "standalone_llm_instructions_static_expr_blank_rejected",
    ] {
        let vector = vectors
            .iter()
            .find(|v| v["id"].as_str() == Some(target_id))
            .unwrap_or_else(|| panic!("missing vector {target_id}"));
        let r_appr =
            validate_flow_with_schemas_opts(&vector["flow"], &BTreeMap::new(), legacy_replay_opts);
        assert!(
            r_appr.valid,
            "[{target_id}] expected allow_legacy_approvals=true to stay replay-compatible, got {:?}",
            r_appr.errors
        );
        let r_w4 =
            validate_flow_with_schemas_opts(&vector["flow"], &BTreeMap::new(), legacy_wave4_opts);
        assert!(
            r_w4.valid,
            "[{target_id}] expected allow_legacy_wave4=true to stay replay-compatible, got {:?}",
            r_w4.errors
        );
    }

    // V31-P2-02: whitespace semantics are split cleanly into allow_legacy_whitespace so patched worker
    // executions (allow_legacy_approvals=true, allow_legacy_whitespace=false) accept published U+0085
    // and reject U+FEFF, while unpatched historical replays (allow_legacy_whitespace=true) preserve
    // legacy Rust str::trim() semantics.
    let legacy_ws_opts = ValidateOptions {
        allow_legacy_approvals: true,
        allow_legacy_patterns: true,
        allow_legacy_whitespace: true,
        ..ValidateOptions::default()
    };
    let bom_llm_vector = vectors
        .iter()
        .find(|v| v["id"].as_str() == Some("standalone_llm_instructions_bom_rejected"))
        .expect("missing standalone_llm_instructions_bom_rejected");
    assert!(
        !validate_flow_with_schemas_opts(
            &bom_llm_vector["flow"],
            &BTreeMap::new(),
            legacy_replay_opts
        )
        .valid,
        "patched worker mode (allow_legacy_whitespace=false) must reject standalone llm U+FEFF"
    );
    assert!(
        validate_flow_with_schemas_opts(&bom_llm_vector["flow"], &BTreeMap::new(), legacy_ws_opts)
            .valid,
        "legacy whitespace mode (allow_legacy_whitespace=true) must accept historical standalone llm U+FEFF"
    );
    assert!(
        validate_flow_with_schemas_opts(
            &bom_llm_vector["flow"],
            &BTreeMap::new(),
            legacy_wave4_opts
        )
        .valid,
        "allow_legacy_wave4=true must continue skipping wave4 checks"
    );

    let make_loop_flow = |instructions: &str, stop: Option<&str>| {
        let mut loop_node = serde_json::json!({
            "id": "run_loop",
            "type": "agent_loop",
            "instructions": instructions,
            "allowedTools": ["shopify_get_order"],
            "maxTurns": 2,
            "maxTokens": 1024,
            "timeoutMs": 5000
        });
        if let Some(phrase) = stop {
            loop_node["stopCondition"] = serde_json::json!(phrase);
        }
        serde_json::json!({
            "schema": "archway.flows.definition.v1",
            "slug": "whitespace-replay-check",
            "title": "Whitespace replay check",
            "tenant": { "connectProfileSlug": "store-primary" },
            "trigger": { "id": "start", "type": "manual" },
            "nodes": [loop_node],
            "edges": [{ "from": "start", "port": "out", "to": "run_loop" }]
        })
    };

    // BOM literal instructions & stopCondition: rejected strictly AND under patched worker mode,
    // accepted ONLY under allow_legacy_whitespace=true (pre-patch historical replay).
    let bom_instr = make_loop_flow("\u{FEFF}", None);
    assert!(!validate_flow_value(&bom_instr).valid);
    assert!(
        !validate_flow_with_schemas_opts(&bom_instr, &BTreeMap::new(), legacy_replay_opts).valid
    );
    assert!(validate_flow_with_schemas_opts(&bom_instr, &BTreeMap::new(), legacy_ws_opts).valid);

    let bom_stop = make_loop_flow("Check order", Some("\u{FEFF}"));
    assert!(!validate_flow_value(&bom_stop).valid);
    assert!(
        !validate_flow_with_schemas_opts(&bom_stop, &BTreeMap::new(), legacy_replay_opts).valid
    );
    assert!(validate_flow_with_schemas_opts(&bom_stop, &BTreeMap::new(), legacy_ws_opts).valid);

    // NEL literal instructions & stopCondition: accepted strictly AND under patched worker mode,
    // rejected ONLY under allow_legacy_whitespace=true (pre-patch historical replay).
    let nel_instr = make_loop_flow("\u{0085}", None);
    assert!(validate_flow_value(&nel_instr).valid);
    assert!(
        validate_flow_with_schemas_opts(&nel_instr, &BTreeMap::new(), legacy_replay_opts).valid
    );
    assert!(!validate_flow_with_schemas_opts(&nel_instr, &BTreeMap::new(), legacy_ws_opts).valid);

    let nel_stop = make_loop_flow("Check order", Some("\u{0085}"));
    assert!(validate_flow_value(&nel_stop).valid);
    assert!(validate_flow_with_schemas_opts(&nel_stop, &BTreeMap::new(), legacy_replay_opts).valid);
    assert!(!validate_flow_with_schemas_opts(&nel_stop, &BTreeMap::new(), legacy_ws_opts).valid);
}

#[test]
fn native_rust_kernel_validates_descriptor_pin_vectors() {
    let suite = load_suite();
    let vectors = suite["descriptorPinVectors"]
        .as_array()
        .expect("descriptorPinVectors array");
    assert!(vectors.len() >= 7);

    for vector in vectors {
        let id = vector["id"].as_str().expect("vector id");
        let expect_valid = vector["expectValid"].as_bool().expect("expectValid bool");
        let schemas: BTreeMap<String, Value> = vector["descriptors"]
            .as_object()
            .expect("descriptors object")
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let report = validate_flow_with_schemas_opts(
            &vector["flow"],
            &schemas,
            ValidateOptions {
                strict_tools: true,
                ..ValidateOptions::default()
            },
        );
        assert_eq!(
            report.valid, expect_valid,
            "[{id}] expected valid={expect_valid}, got errors={:?}",
            report.errors
        );
        if !expect_valid && let Some(expected_codes) = vector["expectedKernelCodes"].as_array() {
            let actual_codes: Vec<&str> = report.errors.iter().map(|e| e.code.as_str()).collect();
            for expected in expected_codes {
                let code = expected.as_str().expect("expectedKernelCodes string");
                assert!(
                    actual_codes.contains(&code),
                    "[{id}] expected kernel code {code}, got {actual_codes:?}"
                );
            }
        }
    }
}
