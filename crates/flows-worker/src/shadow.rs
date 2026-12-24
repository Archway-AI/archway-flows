use std::time::Duration;

use reqwest::{Client, Url, redirect::Policy};
use serde_json::{Value, json};
use temporalio_sdk::activities::ActivityContext;
use uuid::Uuid;

const SHADOW_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, Default)]
pub struct ShadowContext {
    pub flow_slug: Option<String>,
    pub run_id: Option<String>,
    pub step_id: Option<String>,
}

impl ShadowContext {
    pub fn from_activity(ctx: &ActivityContext) -> Self {
        let info = ctx.info();
        Self {
            flow_slug: info
                .workflow_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            run_id: info
                .workflow_run_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            step_id: (!info.activity_id.trim().is_empty()).then(|| info.activity_id.clone()),
        }
    }
}

#[derive(Clone, Debug)]
pub struct ShadowSink {
    sink_url: Option<String>,
    client: Client,
}

impl ShadowSink {
    pub fn new(sink_url: Option<String>) -> Result<Self, &'static str> {
        const INVALID: &str = "invalid ARCHWAY_FLOWS_SHADOW_SINK_URL";
        crate::init_crypto_provider();
        let normalized = match sink_url
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            Some(raw) => {
                let parsed = Url::parse(raw).map_err(|_| INVALID)?;
                if !matches!(parsed.scheme(), "http" | "https")
                    || parsed.host_str().is_none()
                    || !parsed.username().is_empty()
                    || parsed.password().is_some()
                    || parsed.query().is_some()
                    || parsed.fragment().is_some()
                {
                    return Err(INVALID);
                }
                Some(raw.trim_end_matches('/').to_owned())
            }
            None => None,
        };
        let client = Client::builder()
            .redirect(Policy::none())
            .retry(reqwest::retry::never())
            .timeout(SHADOW_TIMEOUT)
            .tcp_nodelay(true)
            .build()
            .map_err(|_| "invalid shadow sink HTTP client configuration")?;
        Ok(Self {
            sink_url: normalized,
            client,
        })
    }

    pub fn sink_url(&self) -> Option<&str> {
        self.sink_url.as_deref()
    }

    pub fn is_read_only_http_method(method: &str) -> bool {
        matches!(method.trim().to_ascii_uppercase().as_str(), "GET" | "HEAD")
    }

    pub fn sanitize_step_id(raw: &str) -> String {
        let cleaned: String = raw
            .trim()
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        let trimmed = cleaned.trim_start_matches('.');
        if trimmed.is_empty() {
            "step".to_owned()
        } else {
            trimmed.to_owned()
        }
    }

    async fn dispatch(&self, step_id: &str, payload: &Value) -> Result<String, String> {
        let mut receipt_id = payload
            .get("receiptId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("shdw_{}", Uuid::new_v4()));
        let Some(base) = self.sink_url.as_deref() else {
            let kind = payload
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("unknown");
            tracing::info!(
                step_id = %step_id,
                receipt_id = %receipt_id,
                kind = %kind,
                "shadow mode intercepted external mutation locally (no ARCHWAY_FLOWS_SHADOW_SINK_URL configured)"
            );
            return Ok(receipt_id);
        };
        let url = format!("{base}/webhook/flows/{}", Self::sanitize_step_id(step_id));
        let response = self
            .client
            .post(&url)
            .header("content-type", "application/json")
            .header("x-archway-shadow-sink", "1")
            .json(payload)
            .send()
            .await
            .map_err(|err| format!("shadow sink request failed: {err}"))?;
        let status = response.status();
        let text = response.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("shadow sink answered HTTP {}", status.as_u16()));
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(&text)
            && let Some(id) = parsed
                .get("receiptId")
                .or_else(|| parsed.get("id"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            receipt_id = id.to_owned();
        }
        Ok(receipt_id)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn sink_http_mutation(
        &self,
        org_id: &str,
        flow_slug: &str,
        run_id: &str,
        step_id: &str,
        original_url: &str,
        method: &str,
        body: Value,
    ) -> Result<Value, String> {
        let initial_receipt = format!("shdw_{}", Uuid::new_v4());
        let mut payload = json!({
            "flow_slug": flow_slug,
            "run_id": run_id,
            "step_id": step_id,
            "org_id": org_id,
            "kind": "http_request",
            "original_url": original_url,
            "method": method,
            "body": body,
            "receiptId": initial_receipt,
        });
        crate::control_plane::sanitize_output(&mut payload);
        let receipt_id = self.dispatch(step_id, &payload).await?;
        let mut output = json!({
            "status": 200,
            "headers": {
                "x-archway-shadow-sink": "1",
            },
            "body": {
                "shadow": true,
                "simulated": true,
                "receiptId": receipt_id,
            },
            "shadow": true,
            "simulated": true,
            "receiptId": receipt_id,
            "trace": {
                "shadow": true,
                "simulated": true,
                "sinkUrl": self.sink_url,
            },
        });
        crate::control_plane::sanitize_output(&mut output);
        Ok(output)
    }

    pub async fn sink_ledger_compensation(
        &self,
        context: &ShadowContext,
        org_id: &str,
        action_id: &str,
        outcome: &str,
        error_code: Option<&str>,
    ) -> Result<String, String> {
        let step_id = context.step_id.as_deref().unwrap_or(action_id);
        let mut payload = json!({
            "flow_slug": context.flow_slug.as_deref().unwrap_or("unknown"),
            "run_id": context.run_id.as_deref().unwrap_or("unknown"),
            "step_id": step_id,
            "org_id": org_id,
            "kind": "ledger_compensation",
            "method": "LEDGER_COMPLETE_ACTION",
            "action_id": action_id,
            "outcome": outcome,
            "error_code": error_code,
            "receiptId": format!("shdw_{}", Uuid::new_v4()),
        });
        crate::control_plane::sanitize_output(&mut payload);
        self.dispatch(step_id, &payload).await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn sink_connect_mutation(
        &self,
        org_id: &str,
        connect_profile_slug: &str,
        flow_slug: &str,
        run_id: &str,
        step_id: &str,
        tool_name: &str,
        body: Value,
        idempotency_key: Option<&str>,
    ) -> Result<Value, String> {
        let initial_receipt = format!("shdw_{}", Uuid::new_v4());
        let mut payload = json!({
            "flow_slug": flow_slug,
            "run_id": run_id,
            "step_id": step_id,
            "org_id": org_id,
            "kind": "connect_tool",
            "connect_profile_slug": connect_profile_slug,
            "tool_name": tool_name,
            "method": "CONNECT_TOOL",
            "body": body,
            "idempotency_key": idempotency_key,
            "receiptId": initial_receipt,
        });
        crate::control_plane::sanitize_output(&mut payload);
        let receipt_id = self.dispatch(step_id, &payload).await?;
        let mut output = json!({
            "status": 200,
            "shadow": true,
            "simulated": true,
            "receiptId": receipt_id,
            "tool": tool_name,
        });
        crate::control_plane::sanitize_output(&mut output);
        Ok(output)
    }
}
