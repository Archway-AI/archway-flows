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
}
