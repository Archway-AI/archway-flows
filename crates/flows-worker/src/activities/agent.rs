use std::{collections::BTreeMap, time::Duration};

use async_trait::async_trait;
use reqwest::{Client, StatusCode, Url, header::CONTENT_TYPE};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use temporalio_sdk::activities::ActivityError;
use uuid::Uuid;

use super::{FlowActivities, data_error, failure, hydrate};
use crate::control_plane::{sign_internal_request, unix_secs_now};

const AGENT_PATH: &str = "/activities/agent.run";
const MAX_AGENT_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_AGENT_TIMEOUT_MS: u64 = 300_000;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentWarrantPayload {
    pub action_id: String,
    pub warrant_token: String,
    pub org_id: String,
    pub tool: String,
    pub expires_at: String,
}

fn present_json<'de, D: Deserializer<'de>>(de: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(de).map(Some)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunRequest {
    pub org_id: String,
    pub connect_profile_slug: String,
    pub instructions: String,
    #[serde(
        default,
        deserialize_with = "present_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub input: Option<Value>,
    pub allowed_tools: Vec<String>,
    pub max_steps: u32,
    pub timeout_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_total_tokens: Option<u32>,
    pub output_schema: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_governed_writes: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warrant: Option<AgentWarrantPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_hashes: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tool_output_bytes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preload_tool_schemas: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_result_secret_policy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tool_calls_per_turn: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunResult {
    pub ok: bool,
    #[serde(
        default,
        deserialize_with = "present_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub output: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_audit: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
}

fn contains_secret_ref(value: &Value) -> bool {
    match value {
        Value::Object(map) => {
            map.contains_key("$secretRef") || map.values().any(contains_secret_ref)
        }
        Value::Array(items) => items.iter().any(contains_secret_ref),
        _ => false,
    }
}

impl AgentRunResult {
    pub(crate) fn take_output(&mut self) -> Result<Value, &'static str> {
        if !self.ok {
            let code = [
                "AGENT_TOOL_NOT_ALLOWED",
                "AGENT_TOOL_NOT_READ_ONLY",
                "AGENT_SELF_APPROVAL_BLOCKED",
                "AGENT_MAX_STEPS_EXCEEDED",
                "AGENT_TOKEN_BUDGET_EXCEEDED",
                "AGENT_OUTPUT_SCHEMA_INVALID",
                "AGENT_RESPONSE_TOO_LARGE",
                "AGENT_SECRET_DETECTED",
                "AGENT_TENANT_MISMATCH",
                "AGENT_TIMEOUT",
                "AGENT_EXECUTOR_UNCONFIGURED",
            ]
            .into_iter()
            .find(|&code| self.code.as_deref() == Some(code))
            .unwrap_or("AGENT_MODEL_ERROR");
            return Err(code);
        }
        let output = self.output.take().ok_or("AGENT_OUTPUT_SCHEMA_INVALID")?;
        flows_kernel::validate::secrets::inspect(&output).map_err(|_| "AGENT_SECRET_DETECTED")?;
        if contains_secret_ref(&output) {
            return Err("AGENT_SECRET_DETECTED");
        }
        Ok(output)
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AgentExecError {
    #[error("agent worker rejected the request")]
    Rejected,
    #[error("agent tenant mismatch")]
    TenantMismatch,
    #[error("agent model error")]
    ModelError,
    #[error("agent response too large")]
    ResponseTooLarge,
    #[error("agent request timed out")]
    Timeout,
}

impl AgentExecError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::TenantMismatch => "AGENT_TENANT_MISMATCH",
            Self::Rejected | Self::ModelError => "AGENT_MODEL_ERROR",
            Self::ResponseTooLarge => "AGENT_RESPONSE_TOO_LARGE",
            Self::Timeout => "AGENT_TIMEOUT",
        }
    }

    pub fn is_retryable(&self) -> bool {
        matches!(self, Self::ModelError | Self::Timeout)
    }

    fn from_status(status: StatusCode) -> Self {
        match status {
            StatusCode::FORBIDDEN => Self::TenantMismatch,
            StatusCode::REQUEST_TIMEOUT | StatusCode::GATEWAY_TIMEOUT => Self::Timeout,
            StatusCode::CONFLICT | StatusCode::TOO_MANY_REQUESTS => Self::ModelError,
            status if status.is_server_error() => Self::ModelError,
            _ => Self::Rejected,
        }
    }
}

impl From<reqwest::Error> for AgentExecError {
    fn from(error: reqwest::Error) -> Self {
        if error.is_timeout() {
            Self::Timeout
        } else if error.is_builder() {
            Self::Rejected
        } else {
            Self::ModelError
        }
    }
}

#[async_trait]
pub trait AgentExecutor: Send + Sync {
    async fn run(&self, request: AgentRunRequest) -> Result<AgentRunResult, AgentExecError>;
}

pub struct HttpAgentExecutor {
    client: Client,
    endpoint: Url,
    secret: String,
}

impl HttpAgentExecutor {
    pub fn new(
        base_url: impl AsRef<str>,
        internal_secret: impl Into<String>,
    ) -> Result<Self, &'static str> {
        const INVALID: &str = "invalid ARCHWAY_FLOWS_AGENT_WORKER_URL";
        let base_url = base_url.as_ref();
        let mut endpoint = Url::parse(base_url).map_err(|_| INVALID)?;
        let loopback = matches!(
            endpoint.host_str(),
            Some("127.0.0.1" | "[::1]" | "localhost")
        );
        if !(endpoint.scheme() == "https" || (endpoint.scheme() == "http" && loopback))
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.path() != "/"
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
        {
            return Err(INVALID);
        }
        endpoint.set_path(AGENT_PATH);
        crate::init_crypto_provider();
        Ok(Self {
            client: Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .pool_max_idle_per_host(16)
                .tcp_nodelay(true)
                .build()
                .map_err(|_| "invalid agent HTTP client configuration")?,
            endpoint,
            secret: internal_secret.into(),
        })
    }
}

#[async_trait]
impl AgentExecutor for HttpAgentExecutor {
    async fn run(&self, mut request: AgentRunRequest) -> Result<AgentRunResult, AgentExecError> {
        request.timeout_ms = request.timeout_ms.min(MAX_AGENT_TIMEOUT_MS);
        let bytes = serde_json::to_vec(&request).map_err(|_| AgentExecError::Rejected)?;
        let signature =
            sign_internal_request(&self.secret, "POST", AGENT_PATH, &bytes, unix_secs_now());
        if signature.is_empty() {
            return Err(AgentExecError::Rejected);
        }
        let mut response = self
            .client
            .post(self.endpoint.clone())
            .header("x-archway-internal-signature", signature)
            .header("x-archway-org-id", &request.org_id)
            .header("x-archway-request-id", Uuid::new_v4().to_string())
            .header("content-type", "application/json")
            .timeout(Duration::from_millis(
                request.timeout_ms.saturating_add(15_000),
            ))
            .body(bytes)
            .send()
            .await?;
        if response.status() != StatusCode::OK {
            return Err(AgentExecError::from_status(response.status()));
        }
        let media_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next());
        if !media_type.is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json")) {
            return Err(AgentExecError::Rejected);
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_AGENT_RESPONSE_BYTES as u64)
        {
            return Err(AgentExecError::ResponseTooLarge);
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if chunk.len() > MAX_AGENT_RESPONSE_BYTES - body.len() {
                return Err(AgentExecError::ResponseTooLarge);
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).map_err(|_| AgentExecError::ModelError)
    }
}

impl FlowActivities {
    pub(super) async fn run_agent(
        &self,
        mut req: AgentRunRequest,
    ) -> Result<AgentRunResult, ActivityError> {
        let _permit = self
            .acquire_connector(&req.org_id, &format!("agent:{}", req.connect_profile_slug))
            .await?;
        let executor = self
            .agent_executor
            .as_ref()
            .ok_or_else(|| failure("AGENT_EXECUTOR_UNCONFIGURED", true))?;
        let org_id = req.org_id.clone();
        if self.shadow_sink.is_some() {
            req.allow_governed_writes = Some(false);
            req.warrant = None;
        }
        if let Some(input) = req.input.take() {
            req.input = Some(
                hydrate(&*self.blob_store, &org_id, input)
                    .await
                    .map_err(data_error)?,
            );
        }
        if let Some(warrant) = &mut req.warrant {
            if warrant.org_id != org_id {
                return Err(failure("WARRANT_ORG_MISMATCH", true));
            }
            warrant.warrant_token = self
                .ledger
                .resolve_warrant(&org_id, &warrant.action_id, &warrant.warrant_token)
                .await
                .map_err(|_| failure("WARRANT_INVALID", true))?;
        }
        let mut result = executor
            .run(req)
            .await
            .map_err(|err| failure(err.code(), !err.is_retryable()))?;
        let output = result.take_output().map_err(|code| {
            failure(code, !matches!(code, "AGENT_MODEL_ERROR" | "AGENT_TIMEOUT"))
        })?;
        result.output = Some(self.externalize(&org_id, output).await?);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        activities::WorkerServices,
        connect::ConnectClient,
        control_plane::ControlPlaneClient,
        ledger::ActionLedgerClient,
        limits::{ConnectorRateLimiter, TenantConcurrencyLimiter},
    };
    use serde_json::json;
    use std::sync::Arc;

    struct EchoAgent(TenantConcurrencyLimiter);

    #[async_trait]
    impl AgentExecutor for EchoAgent {
        async fn run(&self, request: AgentRunRequest) -> Result<AgentRunResult, AgentExecError> {
            assert!(
                self.0
                    .try_acquire_or_wait(&request.org_id, Duration::ZERO)
                    .await
                    .is_err()
            );
            let input = request.input.unwrap();
            assert_eq!(input["order"]["id"], 42);
            Ok(AgentRunResult {
                ok: true,
                output: Some(input),
                ..Default::default()
            })
        }
    }

    #[tokio::test]
    async fn local_agent_hydrates_under_permit_then_externalizes_and_throttles() {
        let tenant_limiter = TenantConcurrencyLimiter::new(1, 1);
        let services = WorkerServices {
            agent_executor: Some(Arc::new(EchoAgent(tenant_limiter.clone()))),
            tenant_limiter: tenant_limiter.clone(),
            tenant_acquire_timeout: Duration::from_millis(50),
            connector_rate_limiter: ConnectorRateLimiter::new(1.0, 0.001),
            ..WorkerServices::default()
        };
        let activities = FlowActivities::new(
            &services,
            ConnectClient::new("", ""),
            ActionLedgerClient::new("", "").unwrap(),
            ControlPlaneClient::new("", "").unwrap(),
        );
        let order = json!({"id":42,"details":"x".repeat(70_000)});
        let blob = activities.externalize("org", order.clone()).await.unwrap();
        assert!(blob.get("$blobRef").is_some());
        let request: AgentRunRequest = serde_json::from_value(json!({
            "orgId":"org","connectProfileSlug":"primary","instructions":"return order",
            "input":{"order":blob},"allowedTools":["order.fetch"],"maxSteps":2,
            "timeoutMs":1000,"outputSchema":{"type":"object"}
        }))
        .unwrap();
        let output = activities
            .run_agent(request.clone())
            .await
            .unwrap()
            .output
            .unwrap();
        assert!(output.get("$blobRef").is_some());
        let hydrated = hydrate(&*activities.blob_store, "org", output)
            .await
            .unwrap();
        assert_eq!(hydrated["order"], order);
        let _held = tenant_limiter
            .try_acquire_or_wait("org", Duration::ZERO)
            .await
            .unwrap();
        let Err(ActivityError::Application(error)) = activities.run_agent(request).await else {
            panic!("expected rate limiting before tenant acquisition")
        };
        assert_eq!(error.type_name(), Some("CONNECTOR_RATE_LIMITED"));
        assert!(!error.is_non_retryable());
        assert!(error.next_retry_delay().unwrap() > Duration::ZERO);
        let Err(ActivityError::Application(tenant)) = activities
            .acquire_connector("org", "http:example.test")
            .await
        else {
            panic!("expected tenant concurrency limit");
        };
        assert_eq!(tenant.type_name(), Some("TENANT_CONCURRENCY_LIMITED"));
        assert!(!tenant.is_non_retryable());
        assert!(tenant.next_retry_delay().is_none());
    }

    #[test]
    fn agent_endpoint_requires_an_origin_and_limits_cleartext_to_loopback() {
        for base in [
            "https://agent.example",
            "https://agent.example:8443/",
            "http://localhost",
            "http://127.0.0.1:8080/",
            "http://[::1]:8080",
        ] {
            let agent = HttpAgentExecutor::new(base, "test").unwrap();
            assert_eq!(agent.endpoint.path(), AGENT_PATH);
        }
        for base in [
            "invalid",
            "http://agent.example",
            "http://localhost.example",
            "http://[::2]",
            "ftp://localhost",
            "https://user@agent.example",
            "https://:pass@agent.example",
            "https://agent.example/prefix/",
            "https://agent.example/?query",
            "https://agent.example/#fragment",
        ] {
            assert!(HttpAgentExecutor::new(base, "test").is_err(), "{base}");
        }
    }

    #[tokio::test]
    async fn http_agent_bounds_chunked_json_and_clamps_the_signed_request() {
        use axum::{Json, Router, body::Body, routing::post};
        use std::convert::Infallible;
        use tokio::net::TcpListener;

        let app = Router::new().route(
            AGENT_PATH,
            post(async |Json(req): Json<AgentRunRequest>| {
                assert_eq!(req.timeout_ms, 300_000);
                let json = r#"{"ok":true,"output":42}"#;
                let (content_type, body) = match req.instructions.as_str() {
                    "text" => ("text/plain", Body::from(json)),
                    "oversized" => (
                        "application/json",
                        Body::from(" ".repeat(MAX_AGENT_RESPONSE_BYTES + 1)),
                    ),
                    mode => {
                        let padding = MAX_AGENT_RESPONSE_BYTES - json.len();
                        let chunks = [
                            json.to_owned(),
                            " ".repeat(padding),
                            if mode == "extra" { " " } else { "" }.to_owned(),
                        ];
                        let stream = futures::stream::iter(chunks.map(Ok::<_, Infallible>));
                        ("Application/JSON; charset=utf-8", Body::from_stream(stream))
                    }
                };
                ([(CONTENT_TYPE, content_type)], body)
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let agent = HttpAgentExecutor::new(base, "test").unwrap();
        let request = |mode: &str| {
            serde_json::from_value(json!({
                "orgId":"org","connectProfileSlug":"primary","instructions":mode,
                "allowedTools":["read"],"maxSteps":1,"timeoutMs":u64::MAX,
                "outputSchema":{"type":"number"}
            }))
            .unwrap()
        };
        let result = agent.run(request("exact")).await.unwrap();
        assert_eq!(result.output, Some(json!(42)));
        for mode in ["extra", "oversized"] {
            let error = agent.run(request(mode)).await.err().unwrap();
            assert_eq!(error.code(), "AGENT_RESPONSE_TOO_LARGE");
            assert!(!error.is_retryable());
        }
        assert_eq!(
            agent.run(request("text")).await.err().unwrap().code(),
            "AGENT_MODEL_ERROR"
        );
        server.abort();
    }

    #[test]
    fn retry_only_transient_http_errors() {
        for status in [400, 401, 403, 413, 307] {
            assert!(
                !AgentExecError::from_status(StatusCode::from_u16(status).unwrap()).is_retryable()
            );
        }
        for status in [409, 429, 500, 503, 504] {
            assert!(
                AgentExecError::from_status(StatusCode::from_u16(status).unwrap()).is_retryable()
            );
        }
        assert_eq!(
            AgentExecError::from_status(StatusCode::FORBIDDEN).code(),
            "AGENT_TENANT_MISMATCH"
        );
    }

    #[test]
    fn agent_results_preserve_json_null_and_reject_missing_outputs_and_raw_secrets() {
        let result = |v| {
            serde_json::from_value::<AgentRunResult>(v)
                .unwrap()
                .take_output()
        };
        assert_eq!(result(json!({"ok":true,"output":null})), Ok(Value::Null));
        assert_eq!(
            result(json!({"ok":true})),
            Err("AGENT_OUTPUT_SCHEMA_INVALID")
        );
        assert_eq!(
            result(json!({"ok":true,"output":{"nested":[{"password":"literal"}]}})),
            Err("AGENT_SECRET_DETECTED")
        );
        for output in [
            json!({"$secretRef":"vault:orders/key"}),
            json!({"nested":[{"more":[{"$secretRef":"env:SHOP_API"}]}]}),
            json!([{"$secretRef":null}]),
        ] {
            assert_eq!(
                result(json!({"ok":true,"output":output})),
                Err("AGENT_SECRET_DETECTED")
            );
        }
        assert_eq!(
            result(json!({"ok":true,"output":"$secretRef"})),
            Ok(json!("$secretRef"))
        );
        assert_eq!(
            result(json!({"ok":false,"code":"AGENT_SELF_APPROVAL_BLOCKED"})),
            Err("AGENT_SELF_APPROVAL_BLOCKED")
        );
        assert_eq!(
            result(json!({"ok":false,"code":"untrusted"})),
            Err("AGENT_MODEL_ERROR")
        );
    }
}
