use std::{collections::BTreeMap, fmt, time::Duration};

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
use tokio::time::{Instant, timeout, timeout_at};

const TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug)]
pub enum ConnectError {
    ProfileUnconfigured,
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
            Self::ProfileUnconfigured => "CONNECT_PROFILE_UNCONFIGURED",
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
            Self::ProfileUnconfigured
                | Self::SchemaHashMismatch
                | Self::ToolNotFound
                | Self::InvalidArgs
        )
    }
}

impl fmt::Display for ConnectError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for ConnectError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectEndpoint {
    pub url: String,
    pub bearer: String,
}

#[derive(Debug, Clone, Default)]
pub struct ConnectEndpointResolver {
    bindings: BTreeMap<(String, String), ConnectEndpoint>,
    default_fallback: Option<ConnectEndpoint>,
}

impl ConnectEndpointResolver {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn multi_tenant(bindings: BTreeMap<(String, String), ConnectEndpoint>) -> Self {
        Self {
            bindings,
            default_fallback: None,
        }
    }

    pub fn single_tenant_dev(endpoint: ConnectEndpoint) -> Self {
        Self {
            default_fallback: Some(endpoint),
            ..Self::default()
        }
    }

    pub fn with_binding(
        mut self,
        org_id: impl Into<String>,
        profile_slug: impl Into<String>,
        endpoint: ConnectEndpoint,
    ) -> Self {
        self.bind(org_id, profile_slug, endpoint);
        self
    }

    pub fn bind(
        &mut self,
        org_id: impl Into<String>,
        profile_slug: impl Into<String>,
        endpoint: ConnectEndpoint,
    ) {
        self.bindings
            .insert((org_id.into(), profile_slug.into()), endpoint);
    }

    pub fn resolve(
        &self,
        org_id: &str,
        profile_slug: &str,
    ) -> Result<&ConnectEndpoint, ConnectError> {
        if !(1..=128).contains(&org_id.len())
            || !org_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            || !(2..=63).contains(&profile_slug.len())
            || !profile_slug.starts_with(|c: char| c.is_ascii_lowercase())
            || !profile_slug
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_".contains(&b))
        {
            return Err(ConnectError::InvalidArgs);
        }
        self.bindings
            .get(&(org_id.to_owned(), profile_slug.to_owned()))
            .or(self.default_fallback.as_ref())
            .filter(|e| !e.url.trim().is_empty() && !e.bearer.trim().is_empty())
            .ok_or(ConnectError::ProfileUnconfigured)
    }
}

#[derive(Clone)]
pub struct ConnectClient {
    resolver: ConnectEndpointResolver,
}

pub struct PreparedCall {
    client: RunningService<RoleClient, ()>,
    params: CallToolRequestParams,
}

impl ConnectClient {
    pub fn new(url: &str, bearer: &str) -> Self {
        Self::with_resolver(ConnectEndpointResolver::single_tenant_dev(
            ConnectEndpoint {
                url: url.to_owned(),
                bearer: bearer.to_owned(),
            },
        ))
    }

    pub fn with_resolver(resolver: ConnectEndpointResolver) -> Self {
        crate::init_crypto_provider();
        Self { resolver }
    }

    pub async fn prepare(
        &self,
        org_id: &str,
        connect_profile_slug: &str,
        tool: &str,
        pin: &str,
        args: Value,
        key: Option<&str>,
    ) -> Result<PreparedCall, ConnectError> {
        let endpoint = self.resolver.resolve(org_id, connect_profile_slug)?;
        let Value::Object(args) = args else {
            return Err(ConnectError::InvalidArgs);
        };
        let mut params = CallToolRequestParams::new(tool.to_owned()).with_arguments(args);
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("x-archway-org-id", org_id),
            ("x-archway-connect-profile", connect_profile_slug),
        ] {
            headers.insert(
                name,
                HeaderValue::from_str(value).map_err(|_| ConnectError::InvalidArgs)?,
            );
        }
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
        let deadline = Instant::now() + TIMEOUT;
        let client = timeout_at(deadline, endpoint.session(http))
            .await
            .map_err(|_| ConnectError::Timeout)??;
        let prepared = PreparedCall { client, params };
        if let Err(error) = prepared.verify_pin(tool, pin, deadline).await {
            prepared.close().await;
            return Err(error);
        }
        Ok(prepared)
    }
}

impl ConnectEndpoint {
    async fn session(
        &self,
        http: reqwest::Client,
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
        match ().serve_with_lifecycle(transport(), lifecycle).await {
            Ok(client) => Ok(client),
            Err(_) => ().serve(transport()).await.map_err(|_| ConnectError::Transport),
        }
    }
}

impl PreparedCall {
    async fn verify_pin(
        &self,
        name: &str,
        pin: &str,
        deadline: Instant,
    ) -> Result<(), ConnectError> {
        let tools = timeout_at(deadline, self.client.list_all_tools())
            .await
            .map_err(|_| ConnectError::Timeout)?
            .map_err(|_| ConnectError::Transport)?;
        let mut matches = tools.iter().filter(|tool| tool.name == name);
        let tool = matches.next().ok_or(ConnectError::ToolNotFound)?;
        let typed = serde_json::to_value(tool).map_err(|_| ConnectError::SchemaHashMismatch)?;
        let digest = tool_digest(&typed).map_err(|_| ConnectError::SchemaHashMismatch)?;
        if digest != pin || matches.next().is_some() {
            return Err(ConnectError::SchemaHashMismatch);
        }
        Ok(())
    }

    pub async fn close(mut self) {
        let _ = self.client.close_with_timeout(Duration::from_secs(1)).await;
    }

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

#[cfg(test)]
pub(crate) mod tests;
