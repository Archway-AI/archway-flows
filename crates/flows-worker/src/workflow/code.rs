use super::{Execution, Output, State, Step, StepResult, template};
use crate::activities::{FlowActivities, SandboxRunInput};
use flows_kernel::ir::{Config, NodeKind, NodeSpec};
use flows_sandbox::SandboxLimits;
use serde_json::Value;

fn prepare_sandbox(org_id: &str, config: &Config, data: &Value) -> StepResult<SandboxRunInput> {
    // The module or transform comes from the immutable definition. Only input is dynamic.
    let (wasm_base64, transform_spec) =
        match (config.get("wasmBase64"), config.get("transformSpec")) {
            (Some(Value::String(encoded)), None) if !encoded.trim().is_empty() => {
                (Some(encoded.clone()), None)
            }
            (None, Some(spec)) => (
                None,
                Some(serde_json::from_value(spec.clone()).map_err(|_| "INVALID_CONFIG")?),
            ),
            _ => return Err("INVALID_CONFIG"),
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
        let request = prepare_sandbox(&self.run.org_id, config, data)?;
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
            json!({"transformSpec":"Identity", "limits":[]}),
            json!({"transformSpec":"Identity", "limits":{"maxFuel":"500"}}),
        ] {
            assert_eq!(request(invalid).err(), Some("INVALID_CONFIG"));
        }
        let expr = json!({"$expr":"trigger.value"});
        let req = request(json!({"transformSpec":{"Constant":expr}, "input":expr})).unwrap();
        assert_eq!(req.input, json!(42));
        assert_eq!(req.transform_spec, Some(TransformSpec::Constant(expr)));
        assert_eq!(req.limits, SandboxLimits::default());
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
