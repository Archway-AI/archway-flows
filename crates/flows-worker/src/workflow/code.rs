use super::{
    Execution, Output, State, Step, StepResult,
    step::{local_activity_timeout, reconcile_local_payload, within_local_read_limits},
    template,
};
use crate::activities::{FlowActivities, SandboxRunInput};
use flows_kernel::ir::{Config, NodeKind, NodeSpec};
use flows_sandbox::{DEFAULT_TIMEOUT_MS, JsLanguage, JsSource, SandboxLimits};
use serde_json::Value;
use std::time::Duration;
use temporalio_common::RetryPolicy;
use temporalio_sdk::{ActivityOptions, LocalActivityOptions};

const LOCAL_CODE_V1_PATCH: &str = "flows-local-code-v1";
const CODE_TIMEOUT_V2_PATCH: &str = "flows-code-timeout-v2";
const LEGACY_DEFAULT_TIMEOUT_MS: u64 = 250;
const LOCAL_CODE_ACTIVITY_TIMEOUT: Duration = Duration::from_secs(15);

fn eligible_local_code(
    node: &NodeSpec,
    request: &SandboxRunInput,
    local_timeout: Duration,
    options: &ActivityOptions,
    max_local_timeout_ms: u64,
) -> bool {
    node.retry.is_none()
        && request.limits.timeout_ms <= max_local_timeout_ms
        && within_local_read_limits(local_timeout, options)
}

fn trim_ascii_ws(s: &str) -> &str {
    s.trim_matches(|c: char| matches!(c, ' ' | '\t' | '\n' | '\r'))
}

fn legacy_transform_spec_ok(spec: &Value) -> bool {
    if let Some(arith) = spec.get("IntArithmetic").and_then(Value::as_object)
        && let Some(operand) = arith.get("operand")
    {
        return operand.is_i64();
    }
    true
}

fn prepare_sandbox(
    org_id: &str,
    config: &Config,
    data: &Value,
    inline_js: bool,
    timeout_v2: bool,
) -> StepResult<SandboxRunInput> {
    let (wasm_base64, transform_spec, js_source) = if !inline_js {
        // Legacy pre-Wave-5.1 replay path: ignore extra `language` / `code` fields
        // and preserve original i64-only TransformSpec operand decoding.
        match (config.get("wasmBase64"), config.get("transformSpec")) {
            (Some(Value::String(encoded)), None) if !encoded.trim().is_empty() => {
                (Some(encoded.clone()), None, None)
            }
            (None, Some(spec)) if legacy_transform_spec_ok(spec) => (
                None,
                Some(serde_json::from_value(spec.clone()).map_err(|_| "INVALID_CONFIG")?),
                None,
            ),
            _ => return Err("INVALID_CONFIG"),
        }
    } else {
        match (
            config.get("wasmBase64"),
            config.get("transformSpec"),
            config.get("code"),
        ) {
            (Some(Value::String(encoded)), None, None) if !trim_ascii_ws(encoded).is_empty() => {
                if config
                    .get("language")
                    .is_some_and(|v| v.as_str() != Some("wasm"))
                {
                    return Err("INVALID_CONFIG");
                }
                (Some(encoded.clone()), None, None)
            }
            (None, Some(spec), None) => {
                if config
                    .get("language")
                    .is_some_and(|v| v.as_str() != Some("wasm"))
                {
                    return Err("INVALID_CONFIG");
                }
                (
                    None,
                    Some(serde_json::from_value(spec.clone()).map_err(|_| "INVALID_CONFIG")?),
                    None,
                )
            }
            (None, None, Some(Value::String(code))) if !trim_ascii_ws(code).is_empty() => {
                let language = match config.get("language") {
                    None => JsLanguage::JavaScript,
                    Some(Value::String(label)) => {
                        JsLanguage::parse_label(label).ok_or("INVALID_CONFIG")?
                    }
                    Some(_) => return Err("INVALID_CONFIG"),
                };
                (
                    None,
                    None,
                    Some(JsSource {
                        language,
                        code: code.clone(),
                    }),
                )
            }
            _ => return Err("INVALID_CONFIG"),
        }
    };
    let input = config
        .get("input")
        .map(|v| template(v, data))
        .transpose()?
        .unwrap_or_default();
    let fields = match config.get("limits") {
        Some(Value::Object(fields)) => fields.clone(),
        Some(_) => return Err("INVALID_CONFIG"),
        None => ["maxFuel", "maxMemoryBytes", "timeoutMs"]
            .into_iter()
            .filter_map(|name| {
                config
                    .get(name)
                    .map(|value| (name.to_owned(), value.clone()))
            })
            .collect(),
    };
    let has_explicit_timeout =
        fields.contains_key("timeoutMs") || fields.contains_key("timeout_ms");
    let mut limits = serde_json::from_value::<SandboxLimits>(Value::Object(fields))
        .map_err(|_| "INVALID_CONFIG")?
        .clamped();
    if !timeout_v2 && !has_explicit_timeout {
        limits.timeout_ms = LEGACY_DEFAULT_TIMEOUT_MS;
    }
    Ok(SandboxRunInput {
        org_id: org_id.to_owned(),
        wasm_base64,
        transform_spec,
        js_source,
        input,
        limits,
    })
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn code(
        &self,
        node: &NodeSpec,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let NodeKind::Code(config) = &node.kind else {
            return Err("UNSUPPORTED_NODE");
        };
        let inline_js = self.ctx.state(|state| state.flow().inline_js_code);
        let timeout_v2 = self.ctx.patched(CODE_TIMEOUT_V2_PATCH);
        let max_local_timeout_ms = if timeout_v2 {
            DEFAULT_TIMEOUT_MS
        } else {
            LEGACY_DEFAULT_TIMEOUT_MS
        };
        let request = prepare_sandbox(&self.run.org_id, config, data, inline_js, timeout_v2)?;
        step.input = request.input.clone();
        let mut options = self.run.options(Some(node));
        options.cancellation_token = Some(step.cancel.clone());
        let local_timeout = local_activity_timeout(self.run, LOCAL_CODE_ACTIVITY_TIMEOUT);
        let history_length = self.ctx.history_length();
        if eligible_local_code(
            node,
            &request,
            local_timeout,
            &options,
            max_local_timeout_ms,
        ) && self
            .ctx
            .state(|s| s.flow().can_reserve_local_activity(history_length))
            && self.ctx.patched(LOCAL_CODE_V1_PATCH)
            && let Some(reserved_task) = self
                .ctx
                .state_mut(|s| s.flow_mut().try_reserve_local_activity(history_length))
        {
            let local = LocalActivityOptions::builder()
                .start_to_close_timeout(local_timeout)
                .retry_policy(RetryPolicy::builder().maximum_attempts(1).build())
                .include_arguments_in_marker(false)
                .cancellation_token(step.cancel.clone())
                .build();
            match self
                .ctx
                .execute_local_activity(FlowActivities::sandbox_run, request.clone(), local)
                .await
            {
                Ok(value) => {
                    reconcile_local_payload(self.ctx, reserved_task, &value)?;
                    return Ok(Output::out(value));
                }
                Err(e) => {
                    self.ctx.state_mut(|s| {
                        s.flow_mut()
                            .reconcile_local_activity_bytes(reserved_task, 0)
                    });
                    if step.cancel.is_cancelled() {
                        return Err("CANCELLED");
                    }
                    let code = step.local_activity_error(self.ctx, e);
                    if !matches!(code, "TENANT_CONCURRENCY_LIMITED" | "TIMEOUT") {
                        return Err(code);
                    }
                }
            }
        }
        self.ctx
            .execute_activity(FlowActivities::sandbox_run, request, options)
            .await
            .map(Output::out)
            .map_err(|e| step.activity_error(self.ctx, e))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flows_sandbox::{
        HARD_MAX_FUEL, HARD_MAX_MEMORY_BYTES, HARD_MAX_TIMEOUT_MS, SandboxError, TransformSpec,
    };
    use serde_json::json;

    fn request(config: Value) -> StepResult<SandboxRunInput> {
        prepare_sandbox(
            "org",
            config.as_object().unwrap(),
            &json!({"trigger":{"value":42}}),
            true,
            true,
        )
    }

    #[test]
    fn code_requires_exactly_one_pinned_source_and_only_templates_input() {
        for invalid in [
            json!({}),
            json!({"wasmBase64": " "}),
            json!({"wasmBase64": {"$expr":"trigger.value"}}),
            json!({"transformSpec": "unknown"}),
            json!({"wasmBase64":"AA==", "transformSpec":"Identity"}),
            json!({"wasmBase64":null, "transformSpec":"Identity"}),
            json!({"code": " "}),
            json!({"code": {"$expr":"trigger.value"}}),
            json!({"code": "return 1;", "language": "python"}),
            json!({"code": "return 1;", "wasmBase64": "AA=="}),
            json!({"code": "return 1;", "transformSpec": "Identity"}),
            json!({"wasmBase64": "AA==", "language": "javascript"}),
            json!({"transformSpec":"Identity", "limits":[]}),
            json!({"transformSpec":"Identity", "limits":{"maxFuel":"500"}}),
        ] {
            assert_eq!(request(invalid).err(), Some("INVALID_CONFIG"));
        }
        let expr = json!({"$expr":"trigger.value"});
        let req = request(json!({"transformSpec":{"Constant":expr}, "input":expr})).unwrap();
        assert_eq!(req.input, json!(42));
        assert_eq!(req.transform_spec, Some(TransformSpec::Constant(expr)));
        assert_eq!(req.js_source, None);
        assert_eq!(req.limits, SandboxLimits::default());

        let js_req =
            request(json!({"code": "return { v: input };", "input": {"$expr":"trigger.value"}}))
                .unwrap();
        assert_eq!(js_req.input, json!(42));
        assert_eq!(
            js_req.js_source,
            Some(JsSource::javascript("return { v: input };"))
        );
        let ts_req = request(json!({
            "language": "typescript",
            "code": "export default function run(input: number) { return input + 1; }",
            "input": {"$expr":"trigger.value"}
        }))
        .unwrap();
        assert_eq!(
            ts_req.js_source,
            Some(JsSource::typescript(
                "export default function run(input: number) { return input + 1; }"
            ))
        );
    }

    #[test]
    fn unpatched_replay_preserves_legacy_code_node_selection() {
        let data = json!({"trigger":{"value":42}});
        let legacy_wasm = json!({"wasmBase64":"AA==","language":"rust","code":"ignored"});
        let req =
            prepare_sandbox("org", legacy_wasm.as_object().unwrap(), &data, false, false).unwrap();
        assert_eq!(req.wasm_base64.as_deref(), Some("AA=="));
        assert_eq!(req.js_source, None);
        assert_eq!(
            prepare_sandbox("org", legacy_wasm.as_object().unwrap(), &data, true, true).err(),
            Some("INVALID_CONFIG")
        );

        let legacy_transform = json!({"transformSpec":"Identity","language":"rust"});
        let req = prepare_sandbox(
            "org",
            legacy_transform.as_object().unwrap(),
            &data,
            false,
            false,
        )
        .unwrap();
        assert_eq!(req.transform_spec, Some(TransformSpec::Identity));
        assert_eq!(
            prepare_sandbox(
                "org",
                legacy_transform.as_object().unwrap(),
                &data,
                true,
                true
            )
            .err(),
            Some("INVALID_CONFIG")
        );

        let code_only = json!({"code":"return 1;"});
        assert_eq!(
            prepare_sandbox("org", code_only.as_object().unwrap(), &data, false, false).err(),
            Some("INVALID_CONFIG")
        );
        assert!(prepare_sandbox("org", code_only.as_object().unwrap(), &data, true, true).is_ok());

        // Pre-Wave-5.1 histories rejected float spellings (5.0, 5e0) in IntArithmetic.operand.
        for raw in [
            r#"{"transformSpec":{"IntArithmetic":{"op":"Add","operand":5.0}}}"#,
            r#"{"transformSpec":{"IntArithmetic":{"op":"Add","operand":5e0}}}"#,
        ] {
            let cfg: Value = serde_json::from_str(raw).unwrap();
            assert_eq!(
                prepare_sandbox("org", cfg.as_object().unwrap(), &data, false, false).err(),
                Some("INVALID_CONFIG")
            );
            assert!(prepare_sandbox("org", cfg.as_object().unwrap(), &data, true, true).is_ok());
        }
    }

    #[test]
    fn code_caps_both_limit_spellings_and_preserves_explicit_zero() {
        let expected = SandboxLimits {
            max_fuel: HARD_MAX_FUEL,
            max_memory_bytes: HARD_MAX_MEMORY_BYTES,
            timeout_ms: HARD_MAX_TIMEOUT_MS,
            ..Default::default()
        };
        let req = request(json!({
            "wasmBase64":"AA==","maxFuel":10000000,"maxMemoryBytes":32000000,"timeoutMs":6000
        }))
        .unwrap();
        assert_eq!(req.input, Value::Null);
        assert_eq!(req.limits, expected);
        let req = request(json!({
            "transformSpec":"Identity",
            "limits":{
                "max_fuel":10000000,"maxMemoryBytes":32000000,"timeout_ms":6000,
                "maxModuleBytes":1,"max_input_bytes":2,"maxOutputBytes":3,
                "maxTables":8,"max_instances":2,"maxTableElements":0
            }
        }))
        .unwrap();
        assert_eq!(
            req.limits,
            SandboxLimits {
                max_module_bytes: 1,
                max_input_bytes: 2,
                max_output_bytes: 3,
                max_table_elements: 0,
                ..expected
            }
        );
        assert_eq!(req.limits.validate(), Err(SandboxError::InvalidLimits));
    }

    #[test]
    fn local_code_eligibility_bounds_timeout_and_respects_retry_and_explicit_long_timeouts() {
        use crate::workflow::FlowRunInput;

        let run = |timeout_sec: Option<u64>| {
            serde_json::from_value::<FlowRunInput>(json!({
                "org_id": "org",
                "flow_slug": "f",
                "flow_version_id": "v1",
                "run_record_id": "r1",
                "definition": {},
                "trigger_event": {},
                "activity_timeout_sec": timeout_sec
            }))
            .unwrap()
        };
        let default_run = run(None);
        let fast_node: NodeSpec = serde_json::from_value(json!({
            "id": "c1",
            "type": "code",
            "language": "javascript",
            "code": "return { ok: true };"
        }))
        .unwrap();
        let NodeKind::Code(ref cfg) = fast_node.kind else {
            unreachable!()
        };
        let fast_req = prepare_sandbox("org", cfg, &Value::Null, true, true).unwrap();
        let fast_opts = default_run.options(Some(&fast_node));
        assert!(eligible_local_code(
            &fast_node,
            &fast_req,
            local_activity_timeout(&default_run, LOCAL_CODE_ACTIVITY_TIMEOUT),
            &fast_opts,
            DEFAULT_TIMEOUT_MS,
        ));

        let slow_node: NodeSpec = serde_json::from_value(json!({
            "id": "c2",
            "type": "code",
            "language": "javascript",
            "code": "return { ok: true };",
            "limits": { "timeoutMs": 5000 }
        }))
        .unwrap();
        let NodeKind::Code(ref slow_cfg) = slow_node.kind else {
            unreachable!()
        };
        let slow_req = prepare_sandbox("org", slow_cfg, &Value::Null, true, true).unwrap();
        assert!(!eligible_local_code(
            &slow_node,
            &slow_req,
            local_activity_timeout(&default_run, LOCAL_CODE_ACTIVITY_TIMEOUT),
            &default_run.options(Some(&slow_node)),
            DEFAULT_TIMEOUT_MS,
        ));

        let retry_node: NodeSpec = serde_json::from_value(json!({
            "id": "c3",
            "type": "code",
            "transformSpec": "Identity",
            "retry": { "maxAttempts": 2 }
        }))
        .unwrap();
        assert!(!eligible_local_code(
            &retry_node,
            &fast_req,
            local_activity_timeout(&default_run, LOCAL_CODE_ACTIVITY_TIMEOUT),
            &default_run.options(Some(&retry_node)),
            DEFAULT_TIMEOUT_MS,
        ));

        let long_run = run(Some(60));
        assert!(!eligible_local_code(
            &fast_node,
            &fast_req,
            local_activity_timeout(&long_run, LOCAL_CODE_ACTIVITY_TIMEOUT),
            &long_run.options(Some(&fast_node)),
            DEFAULT_TIMEOUT_MS,
        ));
    }
}
