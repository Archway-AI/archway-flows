use std::{collections::BTreeMap, time::Duration};

use bytes::Bytes;
use flows_http::{HeaderValueSpec, HttpRequest};
use flows_kernel::validate::validate_static_tool_arguments;
use http::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_sdk::activities::ActivityError;

use super::{FlowActivities, data::data_error, failure, hydrate, request::http_error};

pub const MAX_LLM_RESPONSE_BYTES: usize = 512 * 1024;
const DEFAULT_MAX_TOKENS: u32 = 4096;
const MAX_TOKENS_CEILING: u32 = 128_000;
const MAX_PROMPT_BYTES: usize = 1024 * 1024;
const MAX_LLM_TIMEOUT_MS: u64 = 120_000;
const ANTHROPIC_VERSION: &str = "2023-06-01";
const SCHEMA_DIRECTIVE: &str = "Respond with a single JSON value that satisfies the following JSON Schema and nothing else (no prose, no code fences).";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LlmProvider {
    Anthropic,
    Openai,
    Gemini,
    Openrouter,
    Gateway,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LlmSpec {
    pub provider: LlmProvider,
    pub model: String,
    pub credential_ref: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_cost_usd: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_schema: Option<Value>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmCompleteInput {
    pub org_id: String,
    pub llm: LlmSpec,
    pub instructions: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
    pub timeout_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmCompleteResult {
    pub output: Value,
    pub usage: LlmUsage,
    pub cost_usd: f64,
    pub provider: LlmProvider,
    pub model: String,
    pub stop_reason: Option<String>,
}

struct Pricing {
    input_per_million: f64,
    output_per_million: f64,
}

const FALLBACK_PRICING: Pricing = Pricing {
    input_per_million: 15.0,
    output_per_million: 75.0,
};

fn anthropic_pricing(model: &str) -> Option<Pricing> {
    let (input_per_million, output_per_million) = match () {
        () if model.contains("haiku") => (1.0, 5.0),
        () if model.contains("sonnet") => (3.0, 15.0),
        () if model.contains("opus") => (15.0, 75.0),
        () => return None,
    };
    Some(Pricing {
        input_per_million,
        output_per_million,
    })
}

fn openai_pricing(model: &str) -> Option<Pricing> {
    let has_segment = |needle: &str| {
        model
            .split(['-', '.', ':', '_'])
            .any(|segment| segment == needle)
    };
    if has_segment("pro") {
        return None;
    }
    let (input_per_million, output_per_million) = match () {
        () if model.starts_with("o3-mini") || model.starts_with("o4-mini") => (1.1, 4.4),
        () if has_segment("nano") => (0.1, 0.4),
        () if has_segment("mini") => (0.4, 1.6),
        () if model.starts_with("gpt-4o") => (2.5, 10.0),
        () if model.starts_with("gpt-4.1") => (2.0, 8.0),
        () if model.starts_with("gpt-5") => (1.25, 10.0),
        () if model.starts_with("o1") => (15.0, 60.0),
        () if model.starts_with("o3") => (2.0, 8.0),
        () if model.starts_with("o4") => (1.1, 4.4),
        () => return None,
    };
    Some(Pricing {
        input_per_million,
        output_per_million,
    })
}

fn gemini_pricing(model: &str) -> Option<Pricing> {
    let (input_per_million, output_per_million) = match () {
        () if model.contains("flash") => (0.3, 2.5),
        () if model.contains("pro") => (1.25, 10.0),
        () => return None,
    };
    Some(Pricing {
        input_per_million,
        output_per_million,
    })
}

fn known_pricing(provider: LlmProvider, model: &str) -> Option<Pricing> {
    let model = model.to_ascii_lowercase();
    let model = model.rsplit('/').next().unwrap_or(&model);
    match provider {
        LlmProvider::Anthropic => anthropic_pricing(model),
        LlmProvider::Openai => openai_pricing(model),
        LlmProvider::Gemini => gemini_pricing(model),
        LlmProvider::Openrouter | LlmProvider::Gateway => anthropic_pricing(model)
            .or_else(|| {
                model
                    .starts_with("gemini")
                    .then(|| gemini_pricing(model))
                    .flatten()
            })
            .or_else(|| openai_pricing(model)),
    }
}

pub fn estimate_cost_usd(
    provider: LlmProvider,
    model: &str,
    input_tokens: u64,
    output_tokens: u64,
) -> f64 {
    let price = known_pricing(provider, model).unwrap_or(FALLBACK_PRICING);
    (input_tokens as f64 * price.input_per_million
        + output_tokens as f64 * price.output_per_million)
        / 1_000_000.0
}

struct Encoded {
    url: String,
    headers: BTreeMap<String, HeaderValueSpec>,
    body: Value,
}

fn secret(reference: &str, prefix: Option<&str>) -> HeaderValueSpec {
    HeaderValueSpec::SecretRef {
        secret_ref: reference.to_owned(),
        prefix: prefix.map(str::to_owned),
    }
}

fn gateway_url(endpoint: &str) -> String {
    let base = endpoint.trim_end_matches('/');
    if base.ends_with("/chat/completions") {
        base.to_owned()
    } else if base.ends_with("/v1") {
        format!("{base}/chat/completions")
    } else {
        format!("{base}/v1/chat/completions")
    }
}

fn model_path_segment(model: &str) -> Option<&str> {
    (!model.is_empty()
        && model
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-')))
    .then_some(model)
}

struct Prompt<'a> {
    spec: &'a LlmSpec,
    system: Option<String>,
    user: String,
    max_tokens: u32,
    structured: bool,
}

fn encode(prompt: &Prompt<'_>) -> Result<Encoded, ActivityError> {
    let spec = prompt.spec;
    let invalid = || failure("LLM_INVALID_REQUEST", true);
    let mut headers = BTreeMap::new();
    let mut messages = Vec::new();
    if let Some(system) = &prompt.system {
        messages.push(json!({"role": "system", "content": system}));
    }
    messages.push(json!({"role": "user", "content": prompt.user}));
    let (default_url, body) = match spec.provider {
        LlmProvider::Anthropic => {
            headers.insert("x-api-key".into(), secret(&spec.credential_ref, None));
            headers.insert(
                "anthropic-version".into(),
                HeaderValueSpec::Literal(ANTHROPIC_VERSION.into()),
            );
            let mut body = json!({
                "model": spec.model,
                "max_tokens": prompt.max_tokens,
                "messages": [{"role": "user", "content": prompt.user}],
            });
            if let Some(system) = &prompt.system {
                body["system"] = json!(system);
            }
            if let Some(temperature) = spec.temperature {
                body["temperature"] = json!(temperature);
            }
            ("https://api.anthropic.com/v1/messages".to_owned(), body)
        }
        LlmProvider::Gemini => {
            headers.insert("x-goog-api-key".into(), secret(&spec.credential_ref, None));
            let model = model_path_segment(&spec.model).ok_or_else(invalid)?;
            let mut generation = json!({"maxOutputTokens": prompt.max_tokens});
            if let Some(temperature) = spec.temperature {
                generation["temperature"] = json!(temperature);
            }
            if prompt.structured {
                generation["responseMimeType"] = json!("application/json");
            }
            let mut body = json!({
                "contents": [{"role": "user", "parts": [{"text": prompt.user}]}],
                "generationConfig": generation,
            });
            if let Some(system) = &prompt.system {
                body["systemInstruction"] = json!({"parts": [{"text": system}]});
            }
            (
                format!(
                    "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
                ),
                body,
            )
        }
        LlmProvider::Openai | LlmProvider::Openrouter | LlmProvider::Gateway => {
            headers.insert(
                "authorization".into(),
                secret(&spec.credential_ref, Some("Bearer ")),
            );
            let token_field = if spec.provider == LlmProvider::Openai {
                "max_completion_tokens"
            } else {
                "max_tokens"
            };
            let mut body = json!({"model": spec.model, "messages": messages});
            body[token_field] = json!(prompt.max_tokens);
            if let Some(temperature) = spec.temperature {
                body["temperature"] = json!(temperature);
            }
            if prompt.structured {
                body["response_format"] = json!({"type": "json_object"});
            }
            let url = match spec.provider {
                LlmProvider::Openai => "https://api.openai.com/v1/chat/completions".to_owned(),
                LlmProvider::Openrouter => {
                    "https://openrouter.ai/api/v1/chat/completions".to_owned()
                }
                _ => gateway_url(spec.endpoint_url.as_deref().ok_or_else(invalid)?),
            };
            (url, body)
        }
    };
    Ok(Encoded {
        url: default_url,
        headers,
        body,
    })
}

struct Decoded {
    text: String,
    usage: LlmUsage,
    usage_reported: bool,
    stop_reason: Option<String>,
}

fn count(value: Option<&Value>) -> u64 {
    value.and_then(Value::as_u64).unwrap_or(0)
}

fn usage_at(body: &Value, input: &str, output: &str) -> (LlmUsage, bool) {
    let input_tokens = body.pointer(input);
    let output_tokens = body.pointer(output);
    let reported =
        input_tokens.is_some_and(Value::is_u64) && output_tokens.is_some_and(Value::is_u64);
    (
        LlmUsage {
            input_tokens: count(input_tokens),
            output_tokens: count(output_tokens),
        },
        reported,
    )
}

fn decode(provider: LlmProvider, body: &Value) -> Option<Decoded> {
    match provider {
        LlmProvider::Anthropic => {
            let text = body
                .get("content")?
                .as_array()?
                .iter()
                .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<String>();
            let (usage, usage_reported) =
                usage_at(body, "/usage/input_tokens", "/usage/output_tokens");
            Some(Decoded {
                text,
                usage,
                usage_reported,
                stop_reason: body
                    .get("stop_reason")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            })
        }
        LlmProvider::Gemini => {
            let candidate = body.get("candidates")?.as_array()?.first()?;
            let text = candidate
                .pointer("/content/parts")?
                .as_array()?
                .iter()
                .filter_map(|part| part.get("text").and_then(Value::as_str))
                .collect::<String>();
            let (usage, usage_reported) = usage_at(
                body,
                "/usageMetadata/promptTokenCount",
                "/usageMetadata/candidatesTokenCount",
            );
            Some(Decoded {
                text,
                usage,
                usage_reported,
                stop_reason: candidate
                    .get("finishReason")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            })
        }
        LlmProvider::Openai | LlmProvider::Openrouter | LlmProvider::Gateway => {
            let choice = body.get("choices")?.as_array()?.first()?;
            let text = choice.pointer("/message/content")?.as_str()?.to_owned();
            let (usage, usage_reported) =
                usage_at(body, "/usage/prompt_tokens", "/usage/completion_tokens");
            Some(Decoded {
                text,
                usage,
                usage_reported,
                stop_reason: choice
                    .get("finish_reason")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            })
        }
    }
}

fn parse_structured(text: &str) -> Option<Value> {
    let trimmed = text.trim();
    let unfenced = trimmed
        .strip_prefix("```")
        .map(|rest| rest.split_once('\n').map_or(rest, |(_, body)| body))
        .and_then(|rest| rest.trim_end().strip_suffix("```"))
        .unwrap_or(trimmed);
    serde_json::from_str(unfenced.trim()).ok()
}

fn user_prompt(instructions: &str, input: Option<&Value>) -> Result<String, ActivityError> {
    let mut prompt = instructions.trim().to_owned();
    if let Some(input) = input {
        let rendered =
            serde_json::to_string(input).map_err(|_| failure("LLM_INVALID_REQUEST", true))?;
        prompt.push_str("\n\nInput (JSON):\n");
        prompt.push_str(&rendered);
    }
    if prompt.is_empty() || prompt.len() > MAX_PROMPT_BYTES {
        return Err(failure("LLM_INVALID_REQUEST", true));
    }
    Ok(prompt)
}

fn compose_system(spec: &LlmSpec, schemas: &[&Value]) -> Option<String> {
    let mut system = spec.system_prompt.clone().unwrap_or_default();
    for schema in schemas {
        if !system.is_empty() {
            system.push_str("\n\n");
        }
        system.push_str(SCHEMA_DIRECTIVE);
        system.push('\n');
        system.push_str(&schema.to_string());
    }
    (!system.is_empty()).then_some(system)
}

impl FlowActivities {
    pub(super) async fn complete_llm(
        &self,
        request: LlmCompleteInput,
    ) -> Result<LlmCompleteResult, ActivityError> {
        let LlmCompleteInput {
            org_id,
            llm: spec,
            instructions,
            input,
            output_schema,
            timeout_ms,
        } = request;
        let invalid = || failure("LLM_INVALID_REQUEST", true);
        let env_ref_ok = self.has_dev_secret_bindings
            && spec
                .credential_ref
                .strip_prefix("env:")
                .is_some_and(|name| {
                    (1..=128).contains(&name.len())
                        && name
                            .as_bytes()
                            .first()
                            .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
                        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                });
        if !(spec.credential_ref.starts_with("connect:") || env_ref_ok)
            || spec.model.is_empty()
            || spec
                .max_cost_usd
                .is_some_and(|c| !c.is_finite() || c <= 0.0)
            || spec
                .temperature
                .is_some_and(|t| !t.is_finite() || !(0.0..=2.0).contains(&t))
        {
            return Err(invalid());
        }
        if (spec.provider == LlmProvider::Gateway) != spec.endpoint_url.is_some() {
            return Err(invalid());
        }
        let _permit = self
            .acquire_connector(&org_id, &format!("llm:{:?}", spec.provider))
            .await?;
        let input = match input {
            Some(value) => Some(
                hydrate(&*self.blob_store, &org_id, value)
                    .await
                    .map_err(data_error)?,
            ),
            None => None,
        };
        let max_tokens = spec
            .max_tokens
            .unwrap_or(DEFAULT_MAX_TOKENS)
            .clamp(1, MAX_TOKENS_CEILING);
        let schemas: Vec<&Value> = spec
            .response_schema
            .iter()
            .chain(
                output_schema
                    .iter()
                    .filter(|s| s.as_object().is_some_and(|m| !m.is_empty())),
            )
            .collect();
        let user = user_prompt(&instructions, input.as_ref())?;
        let system = compose_system(&spec, &schemas);
        let prompt = Prompt {
            spec: &spec,
            system,
            user,
            max_tokens,
            structured: !schemas.is_empty(),
        };
        let prompt_bytes = prompt.user.len() + prompt.system.as_ref().map_or(0, String::len);
        let worst_case_usage = LlmUsage {
            input_tokens: prompt_bytes as u64,
            output_tokens: u64::from(max_tokens),
        };
        if let Some(budget) = spec.max_cost_usd {
            if known_pricing(spec.provider, &spec.model).is_none() {
                return Err(failure("LLM_PRICING_UNKNOWN", true));
            }
            let worst_case = estimate_cost_usd(
                spec.provider,
                &spec.model,
                worst_case_usage.input_tokens,
                worst_case_usage.output_tokens,
            );
            if worst_case > budget {
                return Err(failure("LLM_BUDGET_EXCEEDED", true));
            }
        }
        let encoded = encode(&prompt)?;
        let mut http_request = HttpRequest::new(Method::POST, encoded.url);
        http_request.headers = encoded.headers;
        http_request.headers.insert(
            "content-type".into(),
            HeaderValueSpec::Literal("application/json".into()),
        );
        http_request.headers.insert(
            "accept".into(),
            HeaderValueSpec::Literal("application/json".into()),
        );
        http_request.body = Some(Bytes::from(
            serde_json::to_vec(&encoded.body).map_err(|_| invalid())?,
        ));
        let timeout = Duration::from_millis(timeout_ms.clamp(1_000, MAX_LLM_TIMEOUT_MS));
        let client = self
            .outbound
            .client(MAX_LLM_RESPONSE_BYTES, timeout)
            .map_err(http_error)?;
        let (response, scrubber) = client
            .execute_with_scrubber(&org_id, http_request)
            .await
            .map_err(http_error)?;
        let status = response.status;
        if status.as_u16() == 429 || status.is_server_error() {
            return Err(failure("LLM_PROVIDER_UNAVAILABLE", false));
        }
        if !status.is_success() {
            return Err(failure("LLM_PROVIDER_REJECTED", true));
        }
        let body: Value = serde_json::from_slice(&response.body)
            .map_err(|_| failure("LLM_PROVIDER_REJECTED", true))?;
        let decoded =
            decode(spec.provider, &body).ok_or_else(|| failure("LLM_PROVIDER_REJECTED", true))?;
        let usage = if decoded.usage_reported || spec.max_cost_usd.is_none() {
            decoded.usage
        } else {
            worst_case_usage
        };
        if usage.output_tokens > u64::from(max_tokens) {
            return Err(failure("LLM_TOKEN_LIMIT_EXCEEDED", true));
        }
        let cost_usd = estimate_cost_usd(
            spec.provider,
            &spec.model,
            usage.input_tokens,
            usage.output_tokens,
        );
        if spec.max_cost_usd.is_some_and(|budget| cost_usd > budget) {
            return Err(failure("LLM_BUDGET_EXCEEDED", true));
        }
        let mut output = if schemas.is_empty() {
            json!({"text": decoded.text})
        } else {
            let parsed = parse_structured(&decoded.text)
                .ok_or_else(|| failure("LLM_OUTPUT_INVALID", true))?;
            if schemas
                .iter()
                .any(|schema| !validate_static_tool_arguments(&parsed, schema))
            {
                return Err(failure("LLM_OUTPUT_INVALID", true));
            }
            parsed
        };
        scrubber.scrub_value(&mut output);
        flows_kernel::validate::secrets::inspect(&output)
            .map_err(|_| failure("LLM_SECRET_DETECTED", true))?;
        let output = self.externalize(&org_id, output).await?;
        Ok(LlmCompleteResult {
            output,
            usage,
            cost_usd,
            provider: spec.provider,
            model: spec.model,
            stop_reason: decoded.stop_reason,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::activities::outbound_testkit::{
        API_KEY, Mock, Seen, expect_code, flow_activities, json_reply, mock, strict_activities,
    };
    use std::sync::Arc;

    fn spec(model: &str, endpoint: &Mock, changes: Value) -> LlmSpec {
        let mut base = json!({
            "provider": "gateway", "model": model,
            "credentialRef": "connect:primary/llm-key",
            "endpointUrl": endpoint.url("/v1"),
        });
        base.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    fn request(spec: LlmSpec, schema: Option<Value>) -> LlmCompleteInput {
        LlmCompleteInput {
            org_id: "org".into(),
            llm: spec,
            instructions: "Summarize the ticket".into(),
            input: Some(json!({"ticket": 42})),
            output_schema: schema,
            timeout_ms: 5_000,
        }
    }

    fn chat(text: &str, prompt: u64, completion: u64) -> Value {
        json!({
            "choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": prompt, "completion_tokens": completion},
        })
    }

    fn pretty(provider: LlmProvider, model: &str, extra: Value) -> LlmSpec {
        let mut base = json!({
            "provider": provider, "model": model,
            "credentialRef": "connect:primary/llm-key",
        });
        base.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(base).unwrap()
    }

    fn prompt(spec: &LlmSpec) -> Prompt<'_> {
        Prompt {
            spec,
            system: Some("be brief".into()),
            user: "hello".into(),
            max_tokens: 256,
            structured: true,
        }
    }

    #[test]
    fn providers_encode_their_native_wire_formats() {
        let anthropic = pretty(
            LlmProvider::Anthropic,
            "claude-sonnet-x",
            json!({"temperature": 0.5}),
        );
        let encoded = encode(&prompt(&anthropic)).unwrap();
        assert_eq!(encoded.url, "https://api.anthropic.com/v1/messages");
        assert!(matches!(
            encoded.headers.get("x-api-key"),
            Some(HeaderValueSpec::SecretRef { prefix: None, .. })
        ));
        assert_eq!(encoded.body["system"], "be brief");
        assert_eq!(encoded.body["max_tokens"], 256);
        assert_eq!(encoded.body["messages"][0]["role"], "user");
        assert_eq!(encoded.body["temperature"], 0.5);

        let openai = pretty(LlmProvider::Openai, "gpt-4o", json!({}));
        let encoded = encode(&prompt(&openai)).unwrap();
        assert_eq!(encoded.url, "https://api.openai.com/v1/chat/completions");
        assert_eq!(encoded.body["messages"][0]["role"], "system");
        assert_eq!(encoded.body["max_completion_tokens"], 256);
        assert_eq!(encoded.body["response_format"]["type"], "json_object");
        assert!(matches!(
            encoded.headers.get("authorization"),
            Some(HeaderValueSpec::SecretRef { prefix: Some(p), .. }) if p == "Bearer "
        ));

        let router = pretty(LlmProvider::Openrouter, "anthropic/claude-x", json!({}));
        let encoded = encode(&prompt(&router)).unwrap();
        assert_eq!(encoded.url, "https://openrouter.ai/api/v1/chat/completions");
        assert_eq!(encoded.body["max_tokens"], 256);

        let gemini = pretty(LlmProvider::Gemini, "gemini-2.5-pro", json!({}));
        let encoded = encode(&prompt(&gemini)).unwrap();
        assert_eq!(
            encoded.url,
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent"
        );
        assert!(encoded.headers.contains_key("x-goog-api-key"));
        assert_eq!(
            encoded.body["systemInstruction"]["parts"][0]["text"],
            "be brief"
        );
        assert_eq!(encoded.body["generationConfig"]["maxOutputTokens"], 256);
        assert_eq!(
            encoded.body["generationConfig"]["responseMimeType"],
            "application/json"
        );
        let traversal = pretty(LlmProvider::Gemini, "../../etc", json!({}));
        assert!(encode(&prompt(&traversal)).is_err());
    }

    #[test]
    fn gateway_urls_are_normalised_to_the_chat_completions_route() {
        for (endpoint, expected) in [
            (
                "https://gw.example.com",
                "https://gw.example.com/v1/chat/completions",
            ),
            (
                "https://gw.example.com/",
                "https://gw.example.com/v1/chat/completions",
            ),
            (
                "https://gw.example.com/v1",
                "https://gw.example.com/v1/chat/completions",
            ),
            (
                "https://gw.example.com/openai/chat/completions",
                "https://gw.example.com/openai/chat/completions",
            ),
        ] {
            assert_eq!(gateway_url(endpoint), expected);
        }
    }

    #[test]
    fn provider_responses_decode_text_usage_and_stop_reason() {
        let anthropic = decode(
            LlmProvider::Anthropic,
            &json!({"content":[{"type":"text","text":"a"},{"type":"tool_use"},{"type":"text","text":"b"}],
                "usage":{"input_tokens":3,"output_tokens":4},"stop_reason":"end_turn"}),
        )
        .unwrap();
        assert_eq!(
            (
                anthropic.text.as_str(),
                anthropic.usage.input_tokens,
                anthropic.usage.output_tokens
            ),
            ("ab", 3, 4)
        );
        let gemini = decode(
            LlmProvider::Gemini,
            &json!({"candidates":[{"content":{"parts":[{"text":"x"},{"text":"y"}]},"finishReason":"STOP"}],
                "usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":6}}),
        )
        .unwrap();
        assert_eq!(
            (gemini.text.as_str(), gemini.usage.output_tokens),
            ("xy", 6)
        );
        assert_eq!(gemini.stop_reason.as_deref(), Some("STOP"));
        let openai = decode(LlmProvider::Openai, &chat("z", 1, 2)).unwrap();
        assert_eq!((openai.text.as_str(), openai.usage.input_tokens), ("z", 1));
        assert!(decode(LlmProvider::Openai, &json!({"choices": []})).is_none());
        assert!(decode(LlmProvider::Anthropic, &json!({})).is_none());
    }

    #[tokio::test]
    async fn gateway_completion_resolves_the_credential_at_run_time_and_never_returns_it() {
        let server = mock(json_reply(200, chat("done", 20, 5))).await;
        let activities = flow_activities(&[server.addr], None);
        let result = activities
            .complete_llm(request(
                spec("gpt-test", &server, json!({"systemPrompt": "terse"})),
                None,
            ))
            .await
            .unwrap();
        assert_eq!(result.output, json!({"text": "done"}));
        assert_eq!(result.usage.output_tokens, 5);
        assert!(result.cost_usd > 0.0);
        let seen = server.requests();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].path, "/v1/chat/completions");
        assert_eq!(
            seen[0].headers["authorization"].to_str().unwrap(),
            format!("Bearer {API_KEY}")
        );
        let body: Value = serde_json::from_slice(&seen[0].body).unwrap();
        assert_eq!(body["model"], "gpt-test");
        assert_eq!(body["messages"][0]["content"], "terse");
        assert!(
            body["messages"][1]["content"]
                .as_str()
                .unwrap()
                .contains("\"ticket\":42")
        );
        assert!(!serde_json::to_string(&result).unwrap().contains(API_KEY));
        assert!(
            !serde_json::to_string(&request(spec("gpt-test", &server, json!({})), None))
                .unwrap()
                .contains(API_KEY)
        );
    }

    #[tokio::test]
    async fn echoed_credentials_are_scrubbed_from_the_output() {
        let leak = format!("{{\"note\":\"{API_KEY}\",\"ok\":true}}");
        let server = mock(json_reply(200, chat(&leak, 1, 1))).await;
        let activities = flow_activities(&[server.addr], None);
        let schema = json!({"type":"object"});
        let result = activities
            .complete_llm(request(spec("gpt-test", &server, json!({})), Some(schema)))
            .await
            .unwrap();
        assert_eq!(result.output, json!({"note": null, "ok": true}));
        let plain = format!("the key is {API_KEY}");
        let server = mock(json_reply(200, chat(&plain, 1, 1))).await;
        let result = activities
            .complete_llm(request(spec("gpt-test", &server, json!({})), None))
            .await;
        let leaked = result
            .map(|r| serde_json::to_string(&r).unwrap())
            .unwrap_or_default();
        assert!(!leaked.contains(API_KEY));
    }

    #[tokio::test]
    async fn structured_output_must_satisfy_the_response_schema() {
        let schema =
            json!({"type":"object","required":["id"],"properties":{"id":{"type":"integer"}}});
        let good = mock(json_reply(200, chat("```json\n{\"id\": 7}\n```", 1, 1))).await;
        let activities = flow_activities(&[good.addr], None);
        let result = activities
            .complete_llm(request(
                spec("gpt-test", &good, json!({"responseSchema": schema.clone()})),
                None,
            ))
            .await
            .unwrap();
        assert_eq!(result.output, json!({"id": 7}));
        let body: Value = serde_json::from_slice(&good.requests()[0].body).unwrap();
        assert!(
            body["messages"][0]["content"]
                .as_str()
                .unwrap()
                .contains("JSON Schema")
        );
        assert_eq!(body["response_format"]["type"], "json_object");
        for text in ["{\"id\": \"seven\"}", "{}", "not json", "{\"$expr\":\"x\"}"] {
            let bad = mock(json_reply(200, chat(text, 1, 1))).await;
            let activities = flow_activities(&[bad.addr], None);
            expect_code(
                activities
                    .complete_llm(request(
                        spec("gpt-test", &bad, json!({})),
                        Some(schema.clone()),
                    ))
                    .await,
                "LLM_OUTPUT_INVALID",
                true,
            );
        }
    }

    #[tokio::test]
    async fn budgets_fail_closed_before_and_after_the_call() {
        let server = mock(json_reply(200, chat("ok", 2_000_000, 1_000))).await;
        let activities = flow_activities(&[server.addr], None);
        let worst_case = spec(
            "gpt-4o",
            &server,
            json!({"maxCostUsd": 0.0001, "maxTokens": 4096}),
        );
        expect_code(
            activities.complete_llm(request(worst_case, None)).await,
            "LLM_BUDGET_EXCEEDED",
            true,
        );
        assert!(server.requests().is_empty());
        let actual = spec(
            "gpt-4o",
            &server,
            json!({"maxCostUsd": 50.0, "maxTokens": 1000}),
        );
        let ok = activities
            .complete_llm(request(actual, None))
            .await
            .unwrap();
        assert!(ok.cost_usd < 50.0);
        let overrun = spec(
            "gpt-4o",
            &server,
            json!({"maxCostUsd": 1.0, "maxTokens": 1000}),
        );
        expect_code(
            activities.complete_llm(request(overrun, None)).await,
            "LLM_BUDGET_EXCEEDED",
            true,
        );
    }

    #[tokio::test]
    async fn unknown_models_fail_closed_when_a_cost_budget_is_set() {
        let server = mock(json_reply(200, chat("ok", 1, 1))).await;
        let activities = flow_activities(&[server.addr], None);
        let budgeted = spec("frontier-x", &server, json!({"maxCostUsd": 1000.0}));
        expect_code(
            activities.complete_llm(request(budgeted, None)).await,
            "LLM_PRICING_UNKNOWN",
            true,
        );
        assert!(server.requests().is_empty());
        let unbudgeted = spec("frontier-x", &server, json!({}));
        assert!(
            activities
                .complete_llm(request(unbudgeted, None))
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn preflight_bounds_prompt_tokens_by_bytes() {
        let server = mock(json_reply(200, chat("ok", 1, 1))).await;
        let activities = flow_activities(&[server.addr], None);
        let tight = spec(
            "gpt-4o",
            &server,
            json!({"maxCostUsd": 0.005, "maxTokens": 1}),
        );
        let mut large = request(tight, None);
        large.input = Some(json!("x".repeat(3_000)));
        expect_code(
            activities.complete_llm(large).await,
            "LLM_BUDGET_EXCEEDED",
            true,
        );
        assert!(server.requests().is_empty());
    }

    #[tokio::test]
    async fn omitted_usage_is_priced_at_the_worst_case_under_a_budget() {
        let body = json!({
            "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
        });
        let server = mock(json_reply(200, body)).await;
        let activities = flow_activities(&[server.addr], None);
        let budgeted = spec(
            "gpt-4o",
            &server,
            json!({"maxCostUsd": 5.0, "maxTokens": 1000}),
        );
        let result = activities
            .complete_llm(request(budgeted, None))
            .await
            .unwrap();
        assert_eq!(result.usage.output_tokens, 1000);
        assert!(result.usage.input_tokens > 0);
        assert!(result.cost_usd >= 1000.0 * 10.0 / 1_000_000.0);
        let unbudgeted = spec("gpt-4o", &server, json!({"maxTokens": 1000}));
        let result = activities
            .complete_llm(request(unbudgeted, None))
            .await
            .unwrap();
        assert_eq!(result.usage.output_tokens, 0);
    }

    #[tokio::test]
    async fn token_limits_and_provider_failures_are_classified() {
        let over = mock(json_reply(200, chat("ok", 1, 500))).await;
        let activities = flow_activities(&[over.addr], None);
        expect_code(
            activities
                .complete_llm(request(
                    spec("gpt-test", &over, json!({"maxTokens": 100})),
                    None,
                ))
                .await,
            "LLM_TOKEN_LIMIT_EXCEEDED",
            true,
        );
        for (status, code, permanent) in [
            (429, "LLM_PROVIDER_UNAVAILABLE", false),
            (503, "LLM_PROVIDER_UNAVAILABLE", false),
            (401, "LLM_PROVIDER_REJECTED", true),
            (400, "LLM_PROVIDER_REJECTED", true),
        ] {
            let server = mock(json_reply(status, json!({"error": API_KEY}))).await;
            let activities = flow_activities(&[server.addr], None);
            let result = activities
                .complete_llm(request(spec("gpt-test", &server, json!({})), None))
                .await;
            if let Err(ActivityError::Application(error)) = &result {
                assert!(!error.to_string().contains(API_KEY));
            }
            expect_code(result, code, permanent);
        }
    }

    #[tokio::test]
    async fn transport_is_https_only_ssrf_checked_and_never_follows_redirects() {
        let activities = strict_activities();
        let server = mock(json_reply(200, chat("ok", 1, 1))).await;
        let plain_http = spec("gpt-test", &server, json!({}));
        expect_code(
            activities.complete_llm(request(plain_http, None)).await,
            "SSRF_BLOCKED",
            true,
        );
        for endpoint in [
            "https://169.254.169.254/v1",
            "https://127.0.0.1/v1",
            "https://10.0.0.8/v1",
            "https://[::1]/v1",
            "https://metadata.google.internal/v1",
            "https://localhost/v1",
        ] {
            let mut blocked = spec("gpt-test", &server, json!({}));
            blocked.endpoint_url = Some(endpoint.into());
            expect_code(
                activities.complete_llm(request(blocked, None)).await,
                "SSRF_BLOCKED",
                true,
            );
        }
        let target = mock(json_reply(200, chat("ok", 1, 1))).await;
        let location = target.url("/v1/chat/completions");
        let redirecting = mock(Arc::new(move |_: &Seen| {
            (
                axum::http::StatusCode::TEMPORARY_REDIRECT,
                vec![("location", location.clone())],
                Vec::new(),
            )
        }))
        .await;
        let activities = flow_activities(&[redirecting.addr, target.addr], None);
        expect_code(
            activities
                .complete_llm(request(spec("gpt-test", &redirecting, json!({})), None))
                .await,
            "TOO_MANY_REDIRECTS",
            true,
        );
        assert!(target.requests().is_empty());
    }

    #[tokio::test]
    async fn oversized_provider_responses_are_refused() {
        let huge = "x".repeat(MAX_LLM_RESPONSE_BYTES + 1);
        let server = mock(json_reply(200, chat(&huge, 1, 1))).await;
        let activities = flow_activities(&[server.addr], None);
        expect_code(
            activities
                .complete_llm(request(spec("gpt-test", &server, json!({})), None))
                .await,
            "RESPONSE_TOO_LARGE",
            true,
        );
    }

    #[tokio::test]
    async fn requests_with_raw_or_foreign_credentials_are_rejected() {
        let server = mock(json_reply(200, chat("ok", 1, 1))).await;
        let activities = flow_activities(&[server.addr], None);
        let mut raw = spec("gpt-test", &server, json!({}));
        raw.credential_ref = "sk-live-raw-key".into();
        expect_code(
            activities.complete_llm(request(raw, None)).await,
            "LLM_INVALID_REQUEST",
            true,
        );
        let mut foreign = spec("gpt-test", &server, json!({}));
        foreign.credential_ref = "connect:other/llm-key".into();
        expect_code(
            activities.complete_llm(request(foreign, None)).await,
            "SECRET_RESOLUTION_FAILED",
            true,
        );
        let mut missing = spec("gpt-test", &server, json!({}));
        missing.endpoint_url = None;
        expect_code(
            activities.complete_llm(request(missing, None)).await,
            "LLM_INVALID_REQUEST",
            true,
        );
        assert!(server.requests().is_empty());
    }

    #[test]
    fn cost_estimates_are_conservative_for_unknown_models() {
        let known = estimate_cost_usd(
            LlmProvider::Anthropic,
            "claude-haiku-9",
            1_000_000,
            1_000_000,
        );
        let unknown = estimate_cost_usd(LlmProvider::Gateway, "mystery", 1_000_000, 1_000_000);
        assert!((known - 6.0).abs() < 1e-9);
        assert!((unknown - 90.0).abs() < 1e-9);
        assert_eq!(
            estimate_cost_usd(LlmProvider::Openai, "gpt-4o-mini", 0, 0),
            0.0
        );
    }

    #[test]
    fn gemini_models_are_never_priced_as_openai_mini() {
        for provider in [
            LlmProvider::Gateway,
            LlmProvider::Openrouter,
            LlmProvider::Gemini,
        ] {
            let cost = estimate_cost_usd(provider, "google/gemini-2.5-pro", 1_000_000, 1_000_000);
            assert!((cost - 11.25).abs() < 1e-9, "{provider:?}");
        }
        let input = estimate_cost_usd(LlmProvider::Gateway, "google/gemini-2.5-pro", 1_000_000, 0);
        let output = estimate_cost_usd(LlmProvider::Gateway, "google/gemini-2.5-pro", 0, 1_000_000);
        assert!((input - 1.25).abs() < 1e-9);
        assert!((output - 10.0).abs() < 1e-9);
        let budget = 0.05;
        assert!(
            estimate_cost_usd(LlmProvider::Gateway, "google/gemini-2.5-pro", 0, 10_000) > budget
        );
        assert!(estimate_cost_usd(LlmProvider::Gateway, "gpt-4o-mini", 0, 10_000) < budget);
        for mini in ["gpt-4o-mini", "gpt-5-mini", "openai/gpt-4.1-mini"] {
            let cost = estimate_cost_usd(LlmProvider::Gateway, mini, 1_000_000, 1_000_000);
            assert!((cost - 2.0).abs() < 1e-9, "{mini}");
        }
        for (model, expected) in [
            ("gpt-4.1", 10.0),
            ("gpt-5", 11.25),
            ("o1-preview", 75.0),
            ("o3", 10.0),
            ("o4", 5.5),
            ("gpt-4.1-nano", 0.5),
        ] {
            let cost = estimate_cost_usd(LlmProvider::Openai, model, 1_000_000, 1_000_000);
            assert!(
                (cost - expected).abs() < 1e-9,
                "{model}: {cost} != {expected}"
            );
        }
    }

    #[tokio::test]
    async fn openai_pro_models_fail_closed_and_reasoning_minis_use_reasoning_rates() {
        for provider in [
            LlmProvider::Openai,
            LlmProvider::Gateway,
            LlmProvider::Openrouter,
        ] {
            for pro in [
                "gpt-5-pro",
                "o1-pro",
                "o3-pro",
                "openai/gpt-5-pro",
                "openai/o1-pro",
                "openai/o3-pro",
            ] {
                assert!(
                    known_pricing(provider, pro).is_none(),
                    "{provider:?} {pro} should fail closed"
                );
            }
            for reasoning_mini in [
                "o3-mini",
                "o4-mini",
                "openai/o3-mini",
                "openai/o4-mini",
                "o3-mini-2025-01-31",
            ] {
                let input = estimate_cost_usd(provider, reasoning_mini, 1_000_000, 0);
                let output = estimate_cost_usd(provider, reasoning_mini, 0, 1_000_000);
                assert!(
                    (input - 1.1).abs() < 1e-9,
                    "{provider:?} {reasoning_mini} input: {input}"
                );
                assert!(
                    (output - 4.4).abs() < 1e-9,
                    "{provider:?} {reasoning_mini} output: {output}"
                );
            }
        }

        let server = mock(json_reply(200, chat("ok", 1, 1))).await;
        let activities = flow_activities(&[server.addr], None);
        for pro in ["gpt-5-pro", "o1-pro", "o3-pro"] {
            let budgeted_gateway = spec(pro, &server, json!({"maxCostUsd": 1000.0}));
            expect_code(
                activities
                    .complete_llm(request(budgeted_gateway, None))
                    .await,
                "LLM_PRICING_UNKNOWN",
                true,
            );
            let budgeted_openai = pretty(LlmProvider::Openai, pro, json!({"maxCostUsd": 1000.0}));
            expect_code(
                activities
                    .complete_llm(request(budgeted_openai, None))
                    .await,
                "LLM_PRICING_UNKNOWN",
                true,
            );
        }
        assert!(server.requests().is_empty());
    }

    #[tokio::test]
    async fn env_secret_ref_requires_dev_secret_bindings_and_resolves_when_enabled() {
        use crate::{
            activities::{FlowActivities, WorkerServices, outbound_testkit::outbound_for},
            connect::ConnectClient,
            control_plane::ControlPlaneClient,
            secrets::{BoundSecret, BoundSecretSource, CompositeSecretResolver},
        };
        use std::collections::BTreeMap;

        let server = mock(json_reply(200, chat("ok", 3, 2))).await;
        let mut s = spec("gpt-4.1-mini", &server, json!({}));
        s.credential_ref = "env:OPENAI_API_KEY".into();

        // Rejected when dev_secret_bindings are not configured.
        let without_dev = flow_activities(&[server.addr], None);
        expect_code(
            without_dev.complete_llm(request(s.clone(), None)).await,
            "LLM_INVALID_REQUEST",
            true,
        );
        assert!(server.requests().is_empty());

        // Succeeds when dev_secret_bindings are configured and allowedHosts match.
        let mut bindings = BTreeMap::new();
        bindings.insert(
            ("org".to_owned(), "env:OPENAI_API_KEY".to_owned()),
            BoundSecret {
                source: BoundSecretSource::Static(API_KEY.to_owned()),
                allowed_hosts: vec!["mock.test".to_owned()],
            },
        );
        let resolver = Arc::new(CompositeSecretResolver::new(bindings.clone(), None));
        let services = WorkerServices {
            dev_secret_bindings: bindings,
            outbound: outbound_for(&[server.addr]).with_secret_resolver(resolver),
            ..WorkerServices::default()
        };
        let with_dev = FlowActivities::new(
            &services,
            ConnectClient::new("", ""),
            None,
            ControlPlaneClient::new("", "").unwrap(),
        );
        let out = with_dev.complete_llm(request(s, None)).await.unwrap();
        assert_eq!(out.output, json!({"text": "ok"}));
        assert_eq!(server.requests().len(), 1);
    }
}
