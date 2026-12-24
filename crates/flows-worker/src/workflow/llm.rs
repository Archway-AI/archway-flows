use flows_kernel::ir::{Config, NodeKind, NodeSpec, SideEffects};
use serde_json::{Value, json};
use std::time::Duration;
use temporalio_common::ActivityCloseTimeouts;

use super::{Execution, Output, State, Step, StepResult, template};
use crate::activities::{FlowActivities, LlmCompleteInput, LlmSpec};

const INVALID: &str = "INVALID_LLM_CONFIG";
const UNSUPPORTED: &str = "LLM_NATIVE_TOOLS_UNSUPPORTED";
const MAX_INSTRUCTION_CHARS: usize = 100_000;
const DEFAULT_TIMEOUT_MS: u64 = 60_000;

struct Shape<'a> {
    config: &'a Config,
    output_schema: Option<Value>,
    timeout_ms: u64,
    max_tokens_field: &'static str,
}

fn shape(node: &NodeSpec) -> StepResult<Shape<'_>> {
    match &node.kind {
        NodeKind::Agent {
            extra,
            output_schema,
            timeout_ms,
            timeout_sec,
            timeout,
            ..
        } => Ok(Shape {
            config: extra,
            output_schema: Some(Value::Object(output_schema.clone())),
            timeout_ms: timeout_ms
                .or_else(|| timeout_sec.or(*timeout)?.checked_mul(1000))
                .unwrap_or(DEFAULT_TIMEOUT_MS),
            max_tokens_field: "maxOutputTokens",
        }),
        NodeKind::AgentLoop(config) => Ok(Shape {
            config,
            output_schema: config.get("outputSchema").cloned(),
            timeout_ms: config
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_TIMEOUT_MS),
            max_tokens_field: "maxTokens",
        }),
        _ => Err(INVALID),
    }
}

fn writes_requested(config: &Config) -> bool {
    config.get("allowGovernedWrites") == Some(&Value::Bool(true))
        || config.contains_key("warrantRef")
        || config.contains_key("warrant")
        || config
            .get("warrants")
            .and_then(Value::as_object)
            .is_some_and(|pins| !pins.is_empty())
        || config.get("mutationPolicy").and_then(Value::as_str) == Some("warrant_required")
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn native_llm(
        &self,
        node: &NodeSpec,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let Shape {
            config,
            output_schema,
            timeout_ms,
            max_tokens_field,
        } = shape(node)?;
        if writes_requested(config) || !matches!(node.side_effects, None | Some(SideEffects::None))
        {
            return Err(UNSUPPORTED);
        }
        let mut llm: LlmSpec = serde_json::from_value(config.get("llm").cloned().ok_or(INVALID)?)
            .map_err(|_| INVALID)?;
        if llm.max_tokens.is_none() {
            llm.max_tokens = config
                .get(max_tokens_field)
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());
        }
        if llm.temperature.is_none() {
            llm.temperature = config.get("temperature").and_then(Value::as_f64);
        }
        let instructions = template(config.get("instructions").ok_or(INVALID)?, data)?;
        let instructions = instructions
            .as_str()
            .map(str::trim)
            .filter(|text| !text.is_empty() && text.chars().count() <= MAX_INSTRUCTION_CHARS)
            .ok_or(INVALID)?
            .to_owned();
        let input = config
            .get("input")
            .map(|value| template(value, data))
            .transpose()?;
        let single_attempt = llm.max_cost_usd.is_some();
        step.input = json!({
            "llm": {"provider": llm.provider, "model": llm.model},
        });
        let request = LlmCompleteInput {
            org_id: self.run.org_id.clone(),
            llm,
            instructions,
            input,
            output_schema,
            timeout_ms,
        };
        let mut options = self.run.options(Some(node));
        options.cancellation_token = Some(step.cancel.clone());
        if single_attempt {
            options
                .retry_policy
                .get_or_insert_default()
                .set_maximum_attempts(1);
        }
        let minimum = Duration::from_millis(timeout_ms.min(120_000)) + Duration::from_secs(20);
        options.close_timeouts =
            ActivityCloseTimeouts::StartToClose(self.run.timeout().max(minimum));
        let result = self
            .ctx
            .execute_activity(FlowActivities::llm_complete, request, options)
            .await
            .map_err(|e| step.activity_error(self.ctx, e))?;
        step.input["llm"]["usage"] = json!(result.usage);
        step.input["llm"]["costUsd"] = json!(result.cost_usd);
        step.input["llm"]["stopReason"] = json!(result.stop_reason);
        Ok(Output::out(result.output))
    }
}
