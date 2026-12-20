use std::{fmt, time::Duration};

use flows_kernel::canonical::tool_digest;
use reqwest::header::{HeaderMap, HeaderValue};
use rmcp::{
    ClientLifecycleMode, ClientServiceExt, RoleClient, ServiceExt,
    model::{CallToolRequestParams, CallToolResult, ProtocolVersion, RequestMetaObject},
    service::RunningService,
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::Value;
use tokio::time::timeout;

const TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug)]
pub enum ConnectError {
    SchemaHashMismatch,
    ToolNotFound,
    InvalidArgs,
    Transport,
    Timeout,
    ToolError,
}

impl ConnectError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::SchemaHashMismatch => "SCHEMA_HASH_MISMATCH",
            Self::ToolNotFound => "TOOL_NOT_FOUND",
            Self::InvalidArgs => "INVALID_ARGS",
            Self::Transport => "CONNECT_TRANSPORT",
            Self::Timeout => "CONNECT_TIMEOUT",
            Self::ToolError => "CONNECT_TOOL_ERROR",
        }
    }

    pub fn is_provably_pre_send(&self) -> bool {
        matches!(
            self,
            Self::SchemaHashMismatch | Self::ToolNotFound | Self::InvalidArgs
        )
    }
}

impl fmt::Display for ConnectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for ConnectError {}

#[derive(Clone)]
pub struct ConnectClient {
    url: String,
    bearer: String,
}

pub struct PreparedCall {
    client: RunningService<RoleClient, ()>,
    params: CallToolRequestParams,
}

impl ConnectClient {
    pub fn new(url: &str, bearer: &str) -> Self {
        crate::init_crypto_provider();
        Self {
            url: url.to_owned(),
            bearer: bearer.to_owned(),
        }
    }

    pub async fn prepare(
        &self,
        tool: &str,
        pin: &str,
        args: Value,
        key: Option<&str>,
    ) -> Result<PreparedCall, ConnectError> {
        let Value::Object(args) = args else {
            return Err(ConnectError::InvalidArgs);
        };
        let mut params = CallToolRequestParams::new(tool.to_owned()).with_arguments(args);
        let mut headers = HeaderMap::new();
        if let Some(key) = key {
            if key.is_empty() || key.trim() != key {
                return Err(ConnectError::InvalidArgs);
            }
            let header = HeaderValue::from_str(key).map_err(|_| ConnectError::InvalidArgs)?;
            headers.insert("idempotency-key", header);
            let mut meta = RequestMetaObject::new();
            meta.insert("idempotencyKey".into(), key.into());
            params.meta = Some(meta);
        }
        let http = reqwest::Client::builder()
            .default_headers(headers)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(TIMEOUT)
            .build()
            .map_err(|_| ConnectError::Transport)?;
        let client = timeout(TIMEOUT, self.pinned_session(http, tool, pin))
            .await
            .map_err(|_| ConnectError::Timeout)??;
        Ok(PreparedCall { client, params })
    }

    async fn pinned_session(
        &self,
        http: reqwest::Client,
        name: &str,
        pin: &str,
    ) -> Result<RunningService<RoleClient, ()>, ConnectError> {
        let transport = || {
            StreamableHttpClientTransport::with_client(
                http.clone(),
                StreamableHttpClientTransportConfig::with_uri(self.url.as_str())
                    .auth_header(self.bearer.as_str())
                    .reinit_on_expired_session(false),
            )
        };
        let lifecycle = ClientLifecycleMode::Auto {
            preferred_versions: vec![ProtocolVersion::LATEST],
            legacy_version: Some(ProtocolVersion::LATEST_WITH_INITIALIZE),
        };
        let client = match ().serve_with_lifecycle(transport(), lifecycle).await {
            Ok(client) => client,
            Err(_) => ().serve(transport()).await.map_err(|_| ConnectError::Transport)?,
        };
        let tools = client
            .list_all_tools()
            .await
            .map_err(|_| ConnectError::Transport)?;
        let mut matches = tools.iter().filter(|tool| tool.name == name);
        let tool = matches.next().ok_or(ConnectError::ToolNotFound)?;
        let typed = serde_json::to_value(tool).map_err(|_| ConnectError::SchemaHashMismatch)?;
        let digest = tool_digest(&typed).map_err(|_| ConnectError::SchemaHashMismatch)?;
        if digest != pin || matches.next().is_some() {
            return Err(ConnectError::SchemaHashMismatch);
        }
        Ok(client)
    }
}

impl PreparedCall {
    pub async fn invoke(mut self) -> Result<Value, ConnectError> {
        let result = timeout(TIMEOUT, self.client.call_tool(self.params)).await;
        let _ = self.client.close_with_timeout(Duration::from_secs(1)).await;
        let result = result
            .map_err(|_| ConnectError::Timeout)?
            .map_err(|_| ConnectError::Transport)?;
        output(result)
    }
}

fn output(result: CallToolResult) -> Result<Value, ConnectError> {
    if result.is_error == Some(true) {
        return Err(ConnectError::ToolError);
    }
    if let Some(value) = result.structured_content {
        return Ok(value);
    }
    let text = result
        .content
        .iter()
        .find_map(|block| block.as_text())
        .ok_or(ConnectError::ToolError)?;
    Ok(serde_json::from_str(&text.text).unwrap_or_else(|_| Value::String(text.text.clone())))
}
