use flows_kernel::ir::{Config, NodeKind, NodeSpec, SideEffects};
use serde_json::{Value, json};
use std::time::Duration;
use temporalio_common::ActivityCloseTimeouts;

use super::{
    Execution, Output, State, Step, StepResult,
    step::{ECMA_WHITESPACE_STEP_LLM_V1_PATCH, trim_step_or_llm_str},
    template,
};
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
    standalone_llm: bool,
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
            standalone_llm: false,
        }),
        NodeKind::AgentLoop(config) => Ok(Shape {
            config,
            output_schema: config.get("outputSchema").cloned(),
            timeout_ms: config
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_TIMEOUT_MS),
            max_tokens_field: "maxTokens",
            standalone_llm: false,
        }),
        NodeKind::Llm(config) => Ok(Shape {
            config,
            output_schema: config.get("outputSchema").cloned(),
            timeout_ms: config
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(DEFAULT_TIMEOUT_MS),
            max_tokens_field: "maxTokens",
            standalone_llm: true,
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

fn default_provider_credential_ref(provider: &str) -> Option<&'static str> {
    match provider {
        "anthropic" => Some("env:ANTHROPIC_API_KEY"),
        "openai" => Some("env:OPENAI_API_KEY"),
        "gemini" => Some("env:GEMINI_API_KEY"),
        "openrouter" => Some("env:OPENROUTER_API_KEY"),
        "gateway" => Some("env:LLM_GATEWAY_API_KEY"),
        _ => None,
    }
}

fn render_standalone_system_prompt(raw: &Value, data: &Value) -> StepResult<String> {
    let rendered = template(raw, data)?;
    let text = rendered
        .as_str()
        .filter(|s| s.chars().count() <= 16_000)
        .ok_or(INVALID)?;
    Ok(text.to_owned())
}

fn normalize_standalone_llm_object(map: &Config, data: &Value) -> StepResult<LlmSpec> {
    if map.contains_key("system") && map.contains_key("systemPrompt") {
        return Err(INVALID);
    }
    if map.contains_key("baseUrl") && map.contains_key("endpointUrl") {
        return Err(INVALID);
    }
    if map.contains_key("outputSchema") && map.contains_key("responseSchema") {
        return Err(INVALID);
    }
    let mut normalized = serde_json::Map::new();
    for key in [
        "provider",
        "model",
        "credentialRef",
        "endpointUrl",
        "maxTokens",
        "maxCostUsd",
        "temperature",
        "responseSchema",
    ] {
        if let Some(val) = map.get(key) {
            normalized.insert(key.to_owned(), val.clone());
        }
    }
    if let Some(raw_sys) = map.get("systemPrompt").or_else(|| map.get("system")) {
        let text = render_standalone_system_prompt(raw_sys, data)?;
        normalized.insert("systemPrompt".to_owned(), Value::String(text));
    }
    if !normalized.contains_key("endpointUrl")
        && let Some(base_url) = map.get("baseUrl")
    {
        normalized.insert("endpointUrl".to_owned(), base_url.clone());
    }
    if !normalized.contains_key("credentialRef") {
        let provider = normalized
            .get("provider")
            .and_then(Value::as_str)
            .ok_or(INVALID)?;
        let default_ref = default_provider_credential_ref(provider).ok_or(INVALID)?;
        normalized.insert(
            "credentialRef".to_owned(),
            Value::String(default_ref.to_owned()),
        );
    }
    serde_json::from_value(Value::Object(normalized)).map_err(|_| INVALID)
}

fn extract_llm_spec(
    config: &Config,
    max_tokens_field: &str,
    standalone_llm: bool,
    data: &Value,
) -> StepResult<LlmSpec> {
    if standalone_llm
        && ((config.contains_key("system") && config.contains_key("systemPrompt"))
            || (config.contains_key("baseUrl") && config.contains_key("endpointUrl")))
    {
        return Err(INVALID);
    }
    if let Some(raw_llm) = config.get("llm") {
        if standalone_llm
            && [
                "provider",
                "model",
                "credentialRef",
                "endpointUrl",
                "baseUrl",
            ]
            .iter()
            .any(|key| config.contains_key(*key))
        {
            return Err(INVALID);
        }
        let mut llm: LlmSpec = if standalone_llm {
            let map = raw_llm.as_object().ok_or(INVALID)?;
            if map.keys().any(|k| {
                !matches!(
                    k.as_str(),
                    "provider"
                        | "model"
                        | "credentialRef"
                        | "endpointUrl"
                        | "baseUrl"
                        | "system"
                        | "systemPrompt"
                        | "maxTokens"
                        | "maxCostUsd"
                        | "temperature"
                        | "responseSchema"
                )
            }) {
                return Err(INVALID);
            }
            normalize_standalone_llm_object(map, data)?
        } else {
            serde_json::from_value(raw_llm.clone()).map_err(|_| INVALID)?
        };
        if llm.max_tokens.is_none() {
            llm.max_tokens = config
                .get(max_tokens_field)
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok());
        }
        if llm.temperature.is_none() {
            llm.temperature = config.get("temperature").and_then(Value::as_f64);
        }
        if standalone_llm {
            if llm.max_cost_usd.is_none() {
                llm.max_cost_usd = config.get("maxCostUsd").and_then(Value::as_f64);
            }
            if config.contains_key("outputSchema")
                && (config.contains_key("responseSchema") || llm.response_schema.is_some())
            {
                return Err(INVALID);
            }
            if llm.system_prompt.is_none()
                && let Some(raw_sys) = config.get("systemPrompt").or_else(|| config.get("system"))
            {
                llm.system_prompt = Some(render_standalone_system_prompt(raw_sys, data)?);
            }
            if llm.response_schema.is_none() {
                llm.response_schema = config.get("responseSchema").cloned();
            }
        }
        return Ok(llm);
    }
    if !standalone_llm {
        return Err(INVALID);
    }
    normalize_standalone_llm_object(config, data)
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
            standalone_llm,
        } = shape(node)?;
        if writes_requested(config)
            || !matches!(node.side_effects, None | Some(SideEffects::None))
            || (standalone_llm
                && (config.contains_key("allowedTools") || config.contains_key("mutationPolicy")))
        {
            return Err(UNSUPPORTED);
        }
        let llm = extract_llm_spec(config, max_tokens_field, standalone_llm, data)?;
        let instructions = template(config.get("instructions").ok_or(INVALID)?, data)?;
        let instructions = instructions
            .as_str()
            .map(|s| {
                trim_step_or_llm_str(s, || self.ctx.patched(ECMA_WHITESPACE_STEP_LLM_V1_PATCH))
            })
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::activities::LlmProvider;

    #[test]
    fn standalone_llm_normalizes_nested_and_flat_shapes() {
        let nested: NodeSpec = serde_json::from_value(json!({
            "id": "summarize",
            "type": "llm",
            "instructions": "Summarize the order",
            "sideEffects": "none",
            "timeoutMs": 15000,
            "system": "Be concise.",
            "maxTokens": 256,
            "temperature": 0.2,
            "maxCostUsd": 0.5,
            "outputSchema": {"type": "object", "properties": {"summary": {"type": "string"}}},
            "llm": {
                "provider": "openai",
                "model": "gpt-5",
                "credentialRef": "env:OPENAI_API_KEY"
            }
        }))
        .unwrap();
        let s = shape(&nested).unwrap();
        assert!(s.standalone_llm);
        assert_eq!(s.timeout_ms, 15_000);
        assert!(s.output_schema.is_some());
        let spec =
            extract_llm_spec(s.config, s.max_tokens_field, s.standalone_llm, &json!({})).unwrap();
        assert_eq!(spec.provider, LlmProvider::Openai);
        assert_eq!(spec.model, "gpt-5");
        assert_eq!(spec.credential_ref, "env:OPENAI_API_KEY");
        assert_eq!(spec.system_prompt.as_deref(), Some("Be concise."));
        assert_eq!(spec.max_tokens, Some(256));
        assert_eq!(spec.temperature, Some(0.2));
        assert_eq!(spec.max_cost_usd, Some(0.5));

        let flat: NodeSpec = serde_json::from_value(json!({
            "id": "classify",
            "type": "llm",
            "instructions": "Classify ticket",
            "provider": "anthropic",
            "model": "claude-sonnet-4-6",
            "credentialRef": "connect:store-primary/anthropic_key",
            "system": "Return JSON only.",
            "maxTokens": 512,
            "temperature": 0.0,
            "maxCostUsd": 1.0
        }))
        .unwrap();
        let s = shape(&flat).unwrap();
        assert!(s.standalone_llm);
        let spec =
            extract_llm_spec(s.config, s.max_tokens_field, s.standalone_llm, &json!({})).unwrap();
        assert_eq!(spec.provider, LlmProvider::Anthropic);
        assert_eq!(spec.model, "claude-sonnet-4-6");
        assert_eq!(spec.credential_ref, "connect:store-primary/anthropic_key");
        assert_eq!(spec.system_prompt.as_deref(), Some("Return JSON only."));
        assert_eq!(spec.max_tokens, Some(512));
        assert_eq!(spec.temperature, Some(0.0));
        assert_eq!(spec.max_cost_usd, Some(1.0));

        // Omitted credentialRef defaults to provider env ref and baseUrl maps to endpointUrl.
        let gateway_default: NodeSpec = serde_json::from_value(json!({
            "id": "gw",
            "type": "llm",
            "instructions": "Route",
            "provider": "gateway",
            "model": "openai/gpt-5",
            "baseUrl": "https://gateway.example.com/v1"
        }))
        .unwrap();
        let s = shape(&gateway_default).unwrap();
        let spec =
            extract_llm_spec(s.config, s.max_tokens_field, s.standalone_llm, &json!({})).unwrap();
        assert_eq!(spec.provider, LlmProvider::Gateway);
        assert_eq!(spec.credential_ref, "env:LLM_GATEWAY_API_KEY");
        assert_eq!(
            spec.endpoint_url.as_deref(),
            Some("https://gateway.example.com/v1")
        );
    }

    #[test]
    fn standalone_llm_rejects_mixed_or_ambiguous_system_and_provider_fields() {
        let mixed: NodeSpec = serde_json::from_value(json!({
            "id": "bad",
            "type": "llm",
            "instructions": "Hi",
            "provider": "openai",
            "llm": {
                "provider": "openai",
                "model": "gpt-5",
                "credentialRef": "env:OPENAI_API_KEY"
            }
        }))
        .unwrap();
        let s = shape(&mixed).unwrap();
        assert_eq!(
            extract_llm_spec(s.config, s.max_tokens_field, s.standalone_llm, &json!({})).err(),
            Some(INVALID)
        );

        let dual_sys: NodeSpec = serde_json::from_value(json!({
            "id": "bad_sys",
            "type": "llm",
            "instructions": "Hi",
            "provider": "openai",
            "model": "gpt-5",
            "credentialRef": "env:OPENAI_API_KEY",
            "system": "A",
            "systemPrompt": "B"
        }))
        .unwrap();
        let s = shape(&dual_sys).unwrap();
        assert_eq!(
            extract_llm_spec(s.config, s.max_tokens_field, s.standalone_llm, &json!({})).err(),
            Some(INVALID)
        );
    }

    #[test]
    fn native_llm_instructions_ecma_whitespace_parity_and_patch_gating() {
        let resolve_trimmed = |raw: &str, patched: bool| -> (Option<String>, bool) {
            let mut consulted = false;
            let trimmed = trim_step_or_llm_str(raw, || {
                consulted = true;
                patched
            });
            let out = (!trimmed.is_empty() && trimmed.chars().count() <= MAX_INSTRUCTION_CHARS)
                .then(|| trimmed.to_owned());
            (out, consulted)
        };

        // Normal ASCII never consults the Temporal patch gate.
        assert_eq!(
            resolve_trimmed("  Summarize order  ", true),
            (Some("Summarize order".to_owned()), false)
        );
        // U+FEFF (BOM): rejected when patched, preserved on legacy unpatched replay.
        assert_eq!(resolve_trimmed("\u{FEFF}", true), (None, true));
        assert_eq!(
            resolve_trimmed("\u{FEFF}", false),
            (Some("\u{FEFF}".to_owned()), true)
        );
        // U+0085 (NEL): accepted when patched, rejected on legacy unpatched replay.
        assert_eq!(
            resolve_trimmed("\u{0085}", true),
            (Some("\u{0085}".to_owned()), true)
        );
        assert_eq!(resolve_trimmed("\u{0085}", false), (None, true));
    }
}
