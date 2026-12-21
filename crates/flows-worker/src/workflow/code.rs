use super::{Execution, Output, State, Step, StepResult, template};
use crate::activities::{FlowActivities, SandboxRunInput};
use flows_kernel::ir::{Config, NodeKind, NodeSpec};
use flows_sandbox::{JsLanguage, JsSource, SandboxLimits};
use serde_json::Value;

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
    let limits = serde_json::from_value::<SandboxLimits>(Value::Object(fields))
        .map_err(|_| "INVALID_CONFIG")?
        .clamped();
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
        let request = prepare_sandbox(&self.run.org_id, config, data, inline_js)?;
        step.input = request.input.clone();
        let mut options = self.run.options(Some(node));
        options.cancellation_token = Some(step.cancel.clone());
        self.ctx
            .execute_activity(FlowActivities::sandbox_run, request, options)
            .await
            .map(Output::out)
            .map_err(|e| step.activity_error(e))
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
        let req = prepare_sandbox("org", legacy_wasm.as_object().unwrap(), &data, false).unwrap();
        assert_eq!(req.wasm_base64.as_deref(), Some("AA=="));
        assert_eq!(req.js_source, None);
        assert_eq!(
            prepare_sandbox("org", legacy_wasm.as_object().unwrap(), &data, true).err(),
            Some("INVALID_CONFIG")
        );

        let legacy_transform = json!({"transformSpec":"Identity","language":"rust"});
        let req =
            prepare_sandbox("org", legacy_transform.as_object().unwrap(), &data, false).unwrap();
        assert_eq!(req.transform_spec, Some(TransformSpec::Identity));
        assert_eq!(
            prepare_sandbox("org", legacy_transform.as_object().unwrap(), &data, true).err(),
            Some("INVALID_CONFIG")
        );

        let code_only = json!({"code":"return 1;"});
        assert_eq!(
            prepare_sandbox("org", code_only.as_object().unwrap(), &data, false).err(),
            Some("INVALID_CONFIG")
        );
        assert!(prepare_sandbox("org", code_only.as_object().unwrap(), &data, true).is_ok());

        // Pre-Wave-5.1 histories rejected float spellings (5.0, 5e0) in IntArithmetic.operand.
        for raw in [
            r#"{"transformSpec":{"IntArithmetic":{"op":"Add","operand":5.0}}}"#,
            r#"{"transformSpec":{"IntArithmetic":{"op":"Add","operand":5e0}}}"#,
        ] {
            let cfg: Value = serde_json::from_str(raw).unwrap();
            assert_eq!(
                prepare_sandbox("org", cfg.as_object().unwrap(), &data, false).err(),
                Some("INVALID_CONFIG")
            );
            assert!(prepare_sandbox("org", cfg.as_object().unwrap(), &data, true).is_ok());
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
}
