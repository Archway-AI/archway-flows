use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use flows_kernel::{canonical::tool_digest, validate::validate_static_tool_arguments};
use reqwest::header::HeaderValue;
use rmcp::{
    ClientLifecycleMode, ClientServiceExt, RoleClient, ServiceExt,
    model::{
        CallToolRequestParams, CallToolResponse, CallToolResult, ProtocolVersion, RequestMetaObject,
    },
    service::{ClientCacheConfig, RunningService, ServiceError},
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::{
    sync::{Mutex as AsyncMutex, OnceCell},
    time::{Instant, timeout, timeout_at},
};

mod http;
use http::PooledConnectHttp;

const MAX_SESSIONS: usize = 128;

const TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug)]
pub enum ConnectError {
    ProfileUnconfigured,
    SchemaHashMismatch,
    ToolNotFound,
    MutatingToolForbidden,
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
            Self::MutatingToolForbidden => "POLL_MUTATING_TOOL_FORBIDDEN",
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
                | Self::MutatingToolForbidden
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

#[derive(Clone, PartialEq, Eq)]
pub struct ConnectEndpoint {
    pub url: String,
    pub bearer: String,
}

impl fmt::Debug for ConnectEndpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConnectEndpoint").finish_non_exhaustive()
    }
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

#[derive(Clone, Eq, Hash, PartialEq)]
struct SessionKey {
    org: String,
    profile: String,
    url: String,
    bearer_sha256: [u8; 32],
}

type Client = Arc<RunningService<RoleClient, ()>>;

#[derive(Default)]
struct Session {
    client: OnceCell<Client>,
    schema: AsyncMutex<Option<Schema>>,
    invalid: AtomicBool,
}

enum ToolPin {
    Digest {
        digest: String,
        read_only: bool,
        input_schema: Option<Value>,
    },
    Invalid,
}

struct Schema {
    listed_at: Instant,
    digests: BTreeMap<String, ToolPin>,
}

impl Schema {
    fn verify(
        &self,
        name: &str,
        pin: &str,
        require_read_only: bool,
        static_args: Option<&Value>,
    ) -> Result<(), ConnectError> {
        match self.digests.get(name) {
            None => Err(ConnectError::ToolNotFound),
            Some(ToolPin::Digest {
                digest,
                read_only,
                input_schema,
            }) if digest == pin => {
                if require_read_only && !*read_only {
                    return Err(ConnectError::MutatingToolForbidden);
                }
                if let (Some(args), Some(schema)) = (static_args, input_schema)
                    && !validate_static_tool_arguments(args, schema)
                {
                    return Err(ConnectError::InvalidArgs);
                }
                Ok(())
            }
            Some(ToolPin::Digest { .. } | ToolPin::Invalid) => {
                Err(ConnectError::SchemaHashMismatch)
            }
        }
    }
}

#[derive(Default)]
struct SessionPool {
    entries: Mutex<HashMap<SessionKey, (Instant, Arc<Session>)>>,
}

impl SessionPool {
    fn get(&self, key: &SessionKey) -> Arc<Session> {
        let mut entries = self.entries.lock().unwrap();
        let now = Instant::now();
        if let Some((last_used, session)) = entries.get_mut(key) {
            *last_used = now;
            if session.invalid.load(Ordering::Acquire)
                || session
                    .client
                    .get()
                    .is_some_and(|client| client.is_closed())
            {
                *session = Arc::default();
            }
            return session.clone();
        }
        if entries.len() >= MAX_SESSIONS
            && let Some(oldest) = entries
                .iter()
                .min_by_key(|(_, (used, _))| *used)
                .map(|(key, _)| key.clone())
        {
            entries.remove(&oldest);
        }
        let session = Arc::new(Session::default());
        entries.insert(key.clone(), (now, session.clone()));
        session
    }
}

#[derive(Clone)]
pub struct ConnectClient {
    resolver: Arc<ConnectEndpointResolver>,
    http: Option<reqwest::Client>,
    sessions: Arc<SessionPool>,
    schema_ttl: Duration,
}

pub struct PreparedCall {
    client: Client,
    session: Arc<Session>,
    params: CallToolRequestParams,
}

enum CallMode<'a> {
    ReadOnly,
    PollRead,
    Live { key: Option<&'a str> },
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
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(TIMEOUT)
            .pool_max_idle_per_host(32)
            .tcp_nodelay(true)
            .build()
            .ok();
        Self {
            resolver: Arc::new(resolver),
            http,
            sessions: Arc::default(),
            schema_ttl: Duration::ZERO,
        }
    }

    pub fn with_schema_cache_ttl(mut self, ttl: Duration) -> Self {
        self.schema_ttl = ttl;
        self
    }

    /// Only explicitly side-effect-free reads may use cached schema pins.
    pub async fn prepare_read(
        &self,
        org_id: &str,
        connect_profile_slug: &str,
        tool: &str,
        pin: &str,
        args: Value,
    ) -> Result<PreparedCall, ConnectError> {
        self.prepare_call(
            org_id,
            connect_profile_slug,
            tool,
            pin,
            args,
            CallMode::ReadOnly,
        )
        .await
    }

    /// Durable polling always refreshes live MCP discovery and requires an explicit non-destructive read-only tool.
    pub async fn prepare_poll_read(
        &self,
        org_id: &str,
        connect_profile_slug: &str,
        tool: &str,
        pin: &str,
        args: Value,
    ) -> Result<PreparedCall, ConnectError> {
        self.prepare_call(
            org_id,
            connect_profile_slug,
            tool,
            pin,
            args,
            CallMode::PollRead,
        )
        .await
    }

    /// Always verify the live schema, including for writes without idempotency keys.
    pub async fn prepare(
        &self,
        org_id: &str,
        connect_profile_slug: &str,
        tool: &str,
        pin: &str,
        args: Value,
        key: Option<&str>,
    ) -> Result<PreparedCall, ConnectError> {
        self.prepare_call(
            org_id,
            connect_profile_slug,
            tool,
            pin,
            args,
            CallMode::Live { key },
        )
        .await
    }

    async fn prepare_call(
        &self,
        org_id: &str,
        connect_profile_slug: &str,
        tool: &str,
        pin: &str,
        args: Value,
        mode: CallMode<'_>,
    ) -> Result<PreparedCall, ConnectError> {
        let endpoint = self.resolver.resolve(org_id, connect_profile_slug)?;
        let Value::Object(args) = args else {
            return Err(ConnectError::InvalidArgs);
        };
        let static_args_check =
            matches!(mode, CallMode::PollRead).then(|| Value::Object(args.clone()));
        let mut params = CallToolRequestParams::new(tool.to_owned()).with_arguments(args);
        let (key, ttl, require_read_only) = match mode {
            CallMode::ReadOnly => (None, self.schema_ttl, false),
            CallMode::PollRead => (None, Duration::ZERO, true),
            CallMode::Live { key } => (key, Duration::ZERO, false),
        };
        if let Some(key) = key {
            if key.is_empty() || key.trim() != key || HeaderValue::from_str(key).is_err() {
                return Err(ConnectError::InvalidArgs);
            }
            let mut meta = RequestMetaObject::new();
            meta.insert("idempotencyKey".into(), key.into());
            params.meta = Some(meta);
        }
        let http = self.http.as_ref().ok_or(ConnectError::Transport)?;
        let route = SessionKey {
            org: org_id.into(),
            profile: connect_profile_slug.into(),
            url: endpoint.url.clone(),
            bearer_sha256: Sha256::digest(endpoint.bearer.as_bytes()).into(),
        };
        let deadline = Instant::now() + TIMEOUT;
        let mut reconnect = true;
        loop {
            let session = self.sessions.get(&route);
            let cached = session.client.initialized();
            let client = timeout_at(
                deadline,
                session.client.get_or_try_init(|| async {
                    let transport =
                        PooledConnectHttp::new(http.clone(), org_id, connect_profile_slug)?;
                    endpoint.session(transport).await
                }),
            )
            .await
            .map_err(|_| ConnectError::Timeout)??;
            let result = timeout_at(
                deadline,
                session.verify_pin(
                    client,
                    tool,
                    pin,
                    ttl,
                    require_read_only,
                    static_args_check.as_ref(),
                ),
            )
            .await;
            match result {
                Ok(Ok(())) => {
                    return Ok(PreparedCall {
                        client: client.clone(),
                        session,
                        params,
                    });
                }
                Ok(Err(ConnectError::Transport))
                    if cached && reconnect && session.invalid.load(Ordering::Acquire) =>
                {
                    reconnect = false;
                }
                Ok(Err(error)) => return Err(error),
                Err(_) => {
                    session.invalid.store(true, Ordering::Release);
                    return Err(ConnectError::Timeout);
                }
            }
        }
    }
}

impl ConnectEndpoint {
    async fn session(&self, http: PooledConnectHttp) -> Result<Client, ConnectError> {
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
        // Only our configured TTL may authorize a cached pin, never a server hint
        // or rmcp's stale-on-error cache.
        client
            .set_response_cache_config(ClientCacheConfig::disabled())
            .await;
        Ok(Arc::new(client))
    }
}

impl Session {
    async fn verify_pin(
        &self,
        client: &Client,
        name: &str,
        pin: &str,
        ttl: Duration,
        require_read_only: bool,
        static_args: Option<&Value>,
    ) -> Result<(), ConnectError> {
        let cache = if ttl.is_zero() {
            None
        } else {
            let mut cache = self.schema.lock().await;
            if self.invalid.load(Ordering::Acquire) {
                return Err(ConnectError::Transport);
            }
            if let Some(schema) = cache.as_ref()
                && schema.listed_at.elapsed() < ttl
            {
                match schema.verify(name, pin, require_read_only, static_args) {
                    Ok(()) => return Ok(()),
                    Err(
                        err @ (ConnectError::MutatingToolForbidden | ConnectError::InvalidArgs),
                    ) => {
                        return Err(err);
                    }
                    Err(_) => {}
                }
            }
            *cache = None;
            Some(cache)
        };
        let tools = client.list_all_tools().await.map_err(|error| {
            if matches!(
                error,
                ServiceError::TransportSend(_) | ServiceError::TransportClosed
            ) {
                self.invalid.store(true, Ordering::Release);
            }
            ConnectError::Transport
        })?;
        let mut digests = BTreeMap::new();
        for tool in tools {
            if ttl.is_zero() && tool.name != name {
                continue;
            }
            let read_only = tool.annotations.as_ref().is_some_and(|a| {
                a.read_only_hint == Some(true) && a.destructive_hint != Some(true)
            });
            let tool_json = serde_json::to_value(&tool).ok();
            let input_schema = tool_json
                .as_ref()
                .and_then(|value| value.get("inputSchema"))
                .filter(|v| v.is_object() || v.is_boolean())
                .cloned();
            let pin = tool_json
                .as_ref()
                .and_then(|value| tool_digest(value).ok())
                .map_or(ToolPin::Invalid, |digest| ToolPin::Digest {
                    digest,
                    read_only,
                    input_schema,
                });
            digests
                .entry(tool.name.into_owned())
                .and_modify(|entry| *entry = ToolPin::Invalid)
                .or_insert(pin);
        }
        let schema = Schema {
            listed_at: Instant::now(),
            digests,
        };
        let verified = schema.verify(name, pin, require_read_only, static_args);
        if let Some(mut cache) = cache {
            *cache = Some(schema);
        }
        verified
    }
}

impl PreparedCall {
    pub async fn invoke(self) -> Result<Value, ConnectError> {
        // RunningService::call_tool may send another tools/call for input_required.
        let result = match timeout(TIMEOUT, self.client.call_tool_once(self.params)).await {
            Ok(Ok(CallToolResponse::Complete(result))) => output(result),
            Ok(Err(ServiceError::McpError(_))) => Err(ConnectError::ToolError),
            Ok(Err(ServiceError::Timeout { .. })) | Err(_) => Err(ConnectError::Timeout),
            Ok(_) => Err(ConnectError::Transport),
        };
        if matches!(result, Err(ConnectError::Transport | ConnectError::Timeout)) {
            self.session.invalid.store(true, Ordering::Release);
        }
        result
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
