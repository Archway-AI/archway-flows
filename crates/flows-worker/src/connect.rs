use std::{
    collections::{BTreeMap, HashMap, HashSet},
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
        CallToolRequestParams, CallToolResponse, CallToolResult, ErrorData, MetaObject,
        PaginatedRequestParams, ProtocolVersion, RequestMetaObject,
    },
    service::{ClientCacheConfig, RunningService, ServiceError},
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    sync::{Mutex as AsyncMutex, OnceCell},
    time::{Instant, timeout, timeout_at},
};

mod bindings;
mod http;
pub(crate) use bindings::valid_profile;
pub use bindings::{ConnectBindingStore, DEFAULT_BINDING_TTL, MAX_CACHED_ORGS};
use http::PooledConnectHttp;

const MAX_SESSIONS: usize = 128;
const MAX_DISCOVERED_TOOLS: usize = 500;
const MAX_DISCOVERY_BYTES: usize = 1_500_000;
const MAX_DISCOVERY_PAGES: usize = 20;
const MAX_TOOL_ERROR_DETAIL_CHARS: usize = 300;
pub(crate) const REDACTED_TOOL_ERROR_DETAIL: &str = "connect tool error (redacted)";

const TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredConnectTool {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub input_schema: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annotations: Option<Value>,
    pub schema_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectToolDiscovery {
    pub tools: Vec<DiscoveredConnectTool>,
    pub skipped_count: usize,
    pub truncated: bool,
    #[serde(default, rename = "demoMode")]
    pub demo_mode: bool,
    #[serde(
        default,
        rename = "runtimeMode",
        skip_serializing_if = "Option::is_none"
    )]
    pub runtime_mode: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ToolCallOutput {
    pub value: Value,
    #[serde(default, skip_serializing_if = "is_false")]
    pub simulated: bool,
}

#[derive(Debug)]
pub enum ConnectError {
    ProfileUnconfigured,
    SchemaHashMismatch,
    ToolNotFound,
    MutatingToolForbidden,
    InvalidArgs,
    Transport,
    Timeout,
    ToolError(Option<String>),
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
            Self::ToolError(_) => "CONNECT_TOOL_ERROR",
        }
    }

    pub fn detail(&self) -> Option<&str> {
        match self {
            Self::ToolError(detail) => detail.as_deref(),
            _ => None,
        }
    }

    pub fn into_detail(self) -> Option<String> {
        match self {
            Self::ToolError(detail) => detail,
            _ => None,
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
        match self.detail() {
            Some(detail) => write!(f, "{}: {detail}", self.code()),
            None => f.write_str(self.code()),
        }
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
    dynamic: Option<Arc<ConnectBindingStore>>,
    allow_loopback: bool,
}

impl ConnectEndpointResolver {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn multi_tenant(bindings: BTreeMap<(String, String), ConnectEndpoint>) -> Self {
        Self {
            bindings,
            default_fallback: None,
            dynamic: None,
            allow_loopback: false,
        }
    }

    pub fn with_loopback_endpoints(mut self, allow: bool) -> Self {
        self.allow_loopback = allow;
        self
    }

    pub(crate) fn allows_loopback(&self) -> bool {
        self.allow_loopback
    }

    pub fn with_dynamic_bindings(mut self, store: Arc<ConnectBindingStore>) -> Self {
        self.dynamic = Some(store);
        self
    }

    pub fn with_broker_fallback(mut self, endpoint: ConnectEndpoint) -> Self {
        self.default_fallback = Some(endpoint);
        self
    }

    pub fn invalidate_org(&self, org_id: &str) -> bool {
        self.dynamic
            .as_ref()
            .is_some_and(|store| store.invalidate(org_id))
    }

    pub fn single_tenant_dev(endpoint: ConnectEndpoint) -> Self {
        Self {
            default_fallback: Some(endpoint),
            allow_loopback: true,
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

    fn validate_names(org_id: &str, profile_slug: &str) -> Result<(), ConnectError> {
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
        Ok(())
    }

    fn usable(endpoint: &ConnectEndpoint) -> bool {
        !endpoint.url.trim().is_empty() && !endpoint.bearer.trim().is_empty()
    }

    pub fn resolve(
        &self,
        org_id: &str,
        profile_slug: &str,
    ) -> Result<&ConnectEndpoint, ConnectError> {
        Self::validate_names(org_id, profile_slug)?;
        self.bindings
            .get(&(org_id.to_owned(), profile_slug.to_owned()))
            .or(self.default_fallback.as_ref())
            .filter(|e| Self::usable(e))
            .ok_or(ConnectError::ProfileUnconfigured)
    }

    pub async fn resolve_endpoint(
        &self,
        org_id: &str,
        profile_slug: &str,
    ) -> Result<ConnectEndpoint, ConnectError> {
        Self::validate_names(org_id, profile_slug)?;
        if let Some(endpoint) = self
            .bindings
            .get(&(org_id.to_owned(), profile_slug.to_owned()))
            .filter(|e| Self::usable(e))
        {
            return Ok(endpoint.clone());
        }
        if let Some(store) = &self.dynamic {
            match store.resolve(org_id, profile_slug).await {
                Ok(Some(endpoint)) => return Ok(endpoint),
                Ok(None) => {}
                Err(error) if self.default_fallback.is_none() => return Err(error),
                Err(_) => {}
            }
        }
        self.default_fallback
            .as_ref()
            .filter(|e| Self::usable(e))
            .cloned()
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
        idempotent: bool,
        input_schema: Option<Value>,
    },
    Invalid,
}

struct Schema {
    listed_at: Instant,
    digests: BTreeMap<String, ToolPin>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CallPolicy {
    pub require_read_only: bool,
    pub require_idempotent: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct LiveCallOptions<'a> {
    pub idempotency_key: Option<&'a str>,
    pub policy: CallPolicy,
}

impl Schema {
    fn verify(
        &self,
        name: &str,
        pin: &str,
        policy: CallPolicy,
        static_args: Option<&Value>,
    ) -> Result<(), ConnectError> {
        match self.digests.get(name) {
            None => Err(ConnectError::ToolNotFound),
            Some(ToolPin::Digest {
                digest,
                read_only,
                idempotent,
                input_schema,
            }) if digest == pin => {
                if (policy.require_read_only && !*read_only)
                    || (policy.require_idempotent && !*idempotent)
                {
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
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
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
    discovery_sessions: Arc<SessionPool>,
    schema_ttl: Duration,
}

pub struct PreparedCall {
    client: Client,
    session: Arc<Session>,
    params: CallToolRequestParams,
}

enum CallMode<'a> {
    ReadOnly {
        policy: CallPolicy,
    },
    PollRead,
    Live {
        key: Option<&'a str>,
        policy: CallPolicy,
    },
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
        Self::with_shared_resolver(Arc::new(resolver))
    }

    pub fn with_shared_resolver(resolver: Arc<ConnectEndpointResolver>) -> Self {
        crate::init_crypto_provider();
        let http = crate::outbound::guarded_client_builder(resolver.allows_loopback())
            .connect_timeout(TIMEOUT)
            .pool_max_idle_per_host(32)
            .tcp_nodelay(true)
            .build()
            .ok();
        Self {
            resolver,
            http,
            sessions: Arc::default(),
            discovery_sessions: Arc::default(),
            schema_ttl: Duration::ZERO,
        }
    }

    pub fn with_schema_cache_ttl(mut self, ttl: Duration) -> Self {
        self.schema_ttl = ttl;
        self
    }

    pub async fn list_tools(
        &self,
        org_id: &str,
        connect_profile_slug: &str,
    ) -> Result<ConnectToolDiscovery, ConnectError> {
        let endpoint = self
            .resolver
            .resolve_endpoint(org_id, connect_profile_slug)
            .await?;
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
            let session = self.discovery_sessions.get(&route);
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

            let mut discovered: Vec<DiscoveredConnectTool> = Vec::new();
            let mut seen_names: HashSet<String> = HashSet::new();
            let mut seen_index: HashMap<String, usize> = HashMap::new();
            let mut duplicate_names: HashSet<String> = HashSet::new();
            let mut skipped_count = 0usize;
            let mut truncated = false;
            let mut total_bytes = 0usize;
            let mut cursor: Option<String> = None;
            let mut seen_cursors: HashSet<String> = HashSet::new();
            let mut transport_retry = false;
            let mut runtime_mode = DiscoveryRuntimeMode::Unspecified;
            if let Some(peer_info) = client.peer_info() {
                runtime_mode.observe_meta(peer_info.meta.as_ref());
            }

            for page_idx in 0..MAX_DISCOVERY_PAGES {
                let params = cursor.as_ref().map(|c| {
                    let mut p = PaginatedRequestParams::default();
                    p.cursor = Some(c.clone());
                    p
                });
                let page = match timeout_at(deadline, client.list_tools(params)).await {
                    Ok(Ok(page)) => page,
                    Ok(Err(error)) => {
                        if matches!(
                            error,
                            ServiceError::TransportSend(_) | ServiceError::TransportClosed
                        ) {
                            session.invalid.store(true, Ordering::Release);
                        }
                        if page_idx == 0
                            && cached
                            && reconnect
                            && session.invalid.load(Ordering::Acquire)
                        {
                            reconnect = false;
                            transport_retry = true;
                            break;
                        }
                        return Err(ConnectError::Transport);
                    }
                    Err(_) => {
                        session.invalid.store(true, Ordering::Release);
                        return Err(ConnectError::Timeout);
                    }
                };
                runtime_mode.observe_meta(page.meta.as_ref());
                for tool in &page.tools {
                    runtime_mode.observe_meta(tool.meta.as_ref());
                }
                for tool in page.tools {
                    let name = tool.name.as_ref();
                    if name.is_empty()
                        || name.len() > 128
                        || !name.bytes().all(|b| {
                            b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':')
                        })
                    {
                        skipped_count += 1;
                        continue;
                    }
                    if duplicate_names.contains(name) {
                        skipped_count += 1;
                        continue;
                    }
                    if !seen_names.insert(name.to_owned()) {
                        duplicate_names.insert(name.to_owned());
                        if let Some(prev_idx) = seen_index.remove(name) {
                            if let Some(removed) = discovered.get(prev_idx) {
                                let removed_bytes =
                                    serde_json::to_vec(removed).map(|b| b.len()).unwrap_or(0);
                                total_bytes = total_bytes.saturating_sub(removed_bytes);
                            }
                            discovered.remove(prev_idx);
                            for idx in seen_index.values_mut() {
                                if *idx > prev_idx {
                                    *idx -= 1;
                                }
                            }
                            skipped_count += 2;
                        } else {
                            skipped_count += 1;
                        }
                        continue;
                    }
                    let Ok(tool_json) = serde_json::to_value(&tool) else {
                        skipped_count += 1;
                        continue;
                    };
                    let Some(input_schema) = tool_json
                        .get("inputSchema")
                        .filter(|v| v.is_object() || v.is_boolean())
                        .cloned()
                    else {
                        skipped_count += 1;
                        continue;
                    };
                    let Ok(schema_hash) = tool_digest(&tool_json) else {
                        skipped_count += 1;
                        continue;
                    };
                    let output_schema = tool_json
                        .get("outputSchema")
                        .filter(|v| !v.is_null())
                        .cloned();
                    let annotations = tool_json
                        .get("annotations")
                        .filter(|v| !v.is_null())
                        .cloned();
                    let description = tool_json
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::to_owned);
                    let entry = DiscoveredConnectTool {
                        name: name.to_owned(),
                        title: tool
                            .title
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned),
                        description,
                        input_schema,
                        output_schema,
                        annotations,
                        schema_hash,
                    };
                    let entry_bytes = serde_json::to_vec(&entry)
                        .map(|b| b.len())
                        .unwrap_or(usize::MAX);
                    if discovered.len() >= MAX_DISCOVERED_TOOLS
                        || total_bytes.saturating_add(entry_bytes) > MAX_DISCOVERY_BYTES
                    {
                        truncated = true;
                        break;
                    }
                    total_bytes += entry_bytes;
                    let idx = discovered.len();
                    seen_index.insert(entry.name.clone(), idx);
                    discovered.push(entry);
                }
                if truncated {
                    break;
                }
                match page.next_cursor {
                    Some(next) if !next.is_empty() => {
                        if !seen_cursors.insert(next.clone()) {
                            return Err(ConnectError::Transport);
                        }
                        if page_idx + 1 == MAX_DISCOVERY_PAGES {
                            truncated = true;
                            break;
                        }
                        cursor = Some(next);
                    }
                    _ => break,
                }
            }
            if transport_retry {
                continue;
            }
            let demo_mode = runtime_mode.demo_mode();
            let runtime_mode = runtime_mode.runtime_mode();
            if demo_mode {
                tracing::warn!(
                    org_id = %org_id,
                    profile = %connect_profile_slug,
                    demo_mode = true,
                    "connect tool discovery returned demo/simulated runtime metadata"
                );
            }
            return Ok(ConnectToolDiscovery {
                tools: discovered,
                skipped_count,
                truncated,
                demo_mode,
                runtime_mode,
            });
        }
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
        self.prepare_read_with_policy(
            org_id,
            connect_profile_slug,
            tool,
            pin,
            args,
            CallPolicy {
                require_read_only: true,
                require_idempotent: false,
            },
        )
        .await
    }

    /// Cached read preparation using an explicit caller policy (allows unpatched legacy runs to opt out).
    pub async fn prepare_read_with_policy(
        &self,
        org_id: &str,
        connect_profile_slug: &str,
        tool: &str,
        pin: &str,
        args: Value,
        policy: CallPolicy,
    ) -> Result<PreparedCall, ConnectError> {
        self.prepare_call(
            org_id,
            connect_profile_slug,
            tool,
            pin,
            args,
            CallMode::ReadOnly { policy },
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
            CallMode::Live {
                key,
                policy: CallPolicy::default(),
            },
        )
        .await
    }

    /// Always verify the live schema and enforce the caller's semantic side-effect classification.
    pub async fn prepare_classified(
        &self,
        org_id: &str,
        connect_profile_slug: &str,
        tool: &str,
        pin: &str,
        args: Value,
        options: LiveCallOptions<'_>,
    ) -> Result<PreparedCall, ConnectError> {
        self.prepare_call(
            org_id,
            connect_profile_slug,
            tool,
            pin,
            args,
            CallMode::Live {
                key: options.idempotency_key,
                policy: options.policy,
            },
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
        let endpoint = self
            .resolver
            .resolve_endpoint(org_id, connect_profile_slug)
            .await?;
        let Value::Object(args) = args else {
            return Err(ConnectError::InvalidArgs);
        };
        let static_args_check =
            matches!(mode, CallMode::PollRead).then(|| Value::Object(args.clone()));
        let mut params = CallToolRequestParams::new(tool.to_owned()).with_arguments(args);
        let (key, ttl, policy) = match mode {
            CallMode::ReadOnly { policy } => (None, self.schema_ttl, policy),
            CallMode::PollRead => (
                None,
                Duration::ZERO,
                CallPolicy {
                    require_read_only: true,
                    require_idempotent: false,
                },
            ),
            CallMode::Live { key, policy } => (key, Duration::ZERO, policy),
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
                session.verify_pin(client, tool, pin, ttl, policy, static_args_check.as_ref()),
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
        policy: CallPolicy,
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
                match schema.verify(name, pin, policy, static_args) {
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
            let idempotent = tool.annotations.as_ref().is_some_and(|a| {
                (a.idempotent_hint == Some(true) || a.read_only_hint == Some(true))
                    && a.destructive_hint != Some(true)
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
                    idempotent,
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
        let verified = schema.verify(name, pin, policy, static_args);
        if let Some(mut cache) = cache {
            *cache = Some(schema);
        }
        verified
    }
}

impl PreparedCall {
    pub async fn invoke(self) -> Result<Value, ConnectError> {
        self.invoke_with_meta().await.map(|out| out.value)
    }

    pub async fn invoke_with_meta(self) -> Result<ToolCallOutput, ConnectError> {
        let tool_name = self.params.name.to_string();
        // RunningService::call_tool may send another tools/call for input_required.
        let result = match timeout(TIMEOUT, self.client.call_tool_once(self.params)).await {
            Ok(Ok(CallToolResponse::Complete(result))) => {
                extract_tool_output_with_meta(&tool_name, result)
            }
            Ok(Err(ServiceError::McpError(err))) => {
                Err(ConnectError::ToolError(extract_mcp_error(&err)))
            }
            Ok(Err(ServiceError::Timeout { .. })) | Err(_) => Err(ConnectError::Timeout),
            Ok(_) => Err(ConnectError::Transport),
        };
        if matches!(result, Err(ConnectError::Transport | ConnectError::Timeout)) {
            self.session.invalid.store(true, Ordering::Release);
        }
        result
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
enum DiscoveryRuntimeMode {
    #[default]
    Unspecified,
    Live,
    Demo,
}

impl DiscoveryRuntimeMode {
    fn observe_meta(&mut self, meta: Option<&MetaObject>) {
        let Some(meta) = meta else {
            return;
        };
        if is_demo_meta(meta) {
            *self = Self::Demo;
            return;
        }
        if *self == Self::Unspecified && is_explicit_live_meta(meta) {
            *self = Self::Live;
        }
    }

    fn demo_mode(self) -> bool {
        matches!(self, Self::Demo)
    }

    fn runtime_mode(self) -> Option<String> {
        match self {
            Self::Demo => Some("demo".to_owned()),
            Self::Live => Some("live".to_owned()),
            Self::Unspecified => None,
        }
    }
}

fn meta_str_eq_ignore_ascii_case(meta: &MetaObject, key: &str, expected: &str) -> bool {
    meta.get(key)
        .and_then(Value::as_str)
        .is_some_and(|value| value.trim().eq_ignore_ascii_case(expected))
}

fn is_demo_meta(meta: &MetaObject) -> bool {
    meta.get("demoMode").and_then(Value::as_bool) == Some(true)
        || meta.get("demo_mode").and_then(Value::as_bool) == Some(true)
        || meta.get("simulated").and_then(Value::as_bool) == Some(true)
        || meta_str_eq_ignore_ascii_case(meta, "mode", "demo")
        || meta_str_eq_ignore_ascii_case(meta, "runtimeMode", "demo")
}

fn is_explicit_live_meta(meta: &MetaObject) -> bool {
    meta_str_eq_ignore_ascii_case(meta, "mode", "live")
        || meta_str_eq_ignore_ascii_case(meta, "runtimeMode", "live")
}

fn is_simulated_result(result: &CallToolResult) -> bool {
    let Some(meta) = result.meta.as_ref() else {
        return false;
    };
    if meta.get("simulated").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    meta.get("mode")
        .and_then(Value::as_str)
        .is_some_and(|mode| mode.trim().eq_ignore_ascii_case("demo"))
}

pub(crate) fn extract_tool_output_with_meta(
    tool_name: &str,
    result: CallToolResult,
) -> Result<ToolCallOutput, ConnectError> {
    if result.is_error == Some(true) {
        return Err(ConnectError::ToolError(extract_call_tool_error(&result)));
    }
    let simulated = is_simulated_result(&result);
    let value = if let Some(value) = result.structured_content {
        value
    } else {
        let text = result
            .content
            .iter()
            .find_map(|block| block.as_text())
            .ok_or(ConnectError::ToolError(None))?;
        serde_json::from_str(&text.text).unwrap_or_else(|_| Value::String(text.text.clone()))
    };
    if simulated {
        tracing::warn!(
            tool = %tool_name,
            simulated = true,
            "connect tool executed in demo/simulated mode; no external provider mutation occurred"
        );
    }
    Ok(ToolCallOutput { value, simulated })
}

fn is_bidi_or_control(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{200B}'..='\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2066}'..='\u{2069}'
                | '\u{FEFF}'
        )
}

fn normalize_single_line(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(MAX_TOOL_ERROR_DETAIL_CHARS * 2));
    let mut prev_space = true;
    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                out.push(' ');
                prev_space = true;
            }
        } else if !is_bidi_or_control(ch) {
            out.push(ch);
            prev_space = false;
        }
    }
    out.trim().to_owned()
}

fn sanitize_tool_error_detail(raw: &str) -> Option<String> {
    if raw.trim().is_empty() {
        return None;
    }
    let single_line = normalize_single_line(raw);
    if flows_kernel::validate::secrets::inspect(&json!(raw)).is_err()
        || flows_kernel::validate::secrets::inspect(&json!(&single_line)).is_err()
    {
        return Some(REDACTED_TOOL_ERROR_DETAIL.to_owned());
    }
    if single_line.is_empty() {
        return None;
    }
    let bounded = single_line
        .chars()
        .take(MAX_TOOL_ERROR_DETAIL_CHARS)
        .collect::<String>()
        .trim_end()
        .to_owned();
    if bounded.is_empty() {
        return None;
    }
    if flows_kernel::validate::secrets::inspect(&json!(&bounded)).is_err() {
        return Some(REDACTED_TOOL_ERROR_DETAIL.to_owned());
    }
    Some(bounded)
}

fn non_empty_str(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn combine_code_and_message(code: Option<&str>, message: Option<&str>) -> Option<String> {
    match (code, message) {
        (Some(code), Some(message)) => {
            if message == code || message.starts_with(&format!("{code}:")) {
                Some(message.to_owned())
            } else {
                Some(format!("{code}: {message}"))
            }
        }
        (Some(code), None) => Some(code.to_owned()),
        (None, Some(message)) => Some(message.to_owned()),
        (None, None) => None,
    }
}

fn extract_object_message(obj: &serde_json::Map<String, Value>) -> Option<String> {
    for key in [
        "message",
        "detail",
        "reason",
        "description",
        "errorMessage",
        "error_message",
    ] {
        if let Some(msg) = obj.get(key).and_then(non_empty_str) {
            return Some(msg.to_owned());
        }
    }
    for list_key in ["userErrors", "user_errors", "errors"] {
        if let Some(items) = obj.get(list_key).and_then(Value::as_array) {
            let msgs: Vec<&str> = items
                .iter()
                .filter_map(|item| {
                    non_empty_str(item).or_else(|| {
                        item.as_object()
                            .and_then(|o| o.get("message").or_else(|| o.get("detail")))
                            .and_then(non_empty_str)
                    })
                })
                .take(3)
                .collect();
            if !msgs.is_empty() {
                return Some(msgs.join("; "));
            }
        }
    }
    None
}

fn extract_json_error_detail(value: &Value, depth: usize) -> Option<String> {
    if depth >= 4 {
        return None;
    }
    match value {
        Value::Null => None,
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                None
            } else if let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
                && parsed.is_object()
            {
                extract_json_error_detail(&parsed, depth + 1)
            } else {
                Some(trimmed.to_owned())
            }
        }
        Value::Object(obj) => {
            if let Some(nested) = obj.get("error").filter(|v| v.is_object())
                && let Some(detail) = extract_json_error_detail(nested, depth + 1)
            {
                return Some(detail);
            }
            let code = ["code", "errorCode", "error_code", "type"]
                .iter()
                .find_map(|key| obj.get(*key).and_then(non_empty_str))
                .map(str::to_owned)
                .or_else(|| {
                    obj.get("code")
                        .and_then(Value::as_i64)
                        .map(|n| n.to_string())
                });
            let message = extract_object_message(obj);
            let error_str = obj.get("error").and_then(non_empty_str);
            let combined = match (code.as_deref(), message.as_deref(), error_str) {
                (Some(c), Some(m), _) => combine_code_and_message(Some(c), Some(m)),
                (Some(c), None, Some(e)) => combine_code_and_message(Some(c), Some(e)),
                (Some(c), None, None) => Some(c.to_owned()),
                (None, Some(m), Some(e)) => combine_code_and_message(Some(e), Some(m)),
                (None, Some(m), None) => Some(m.to_owned()),
                (None, None, Some(e)) => Some(e.to_owned()),
                (None, None, None) => None,
            };
            if combined.is_some() {
                return combined;
            }
            if flows_kernel::validate::secrets::inspect(value).is_err() {
                return Some(REDACTED_TOOL_ERROR_DETAIL.to_owned());
            }
            Some(value.to_string())
        }
        _ => {
            if flows_kernel::validate::secrets::inspect(value).is_err() {
                return Some(REDACTED_TOOL_ERROR_DETAIL.to_owned());
            }
            Some(value.to_string())
        }
    }
}

fn extract_text_error_detail(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed)
        && (parsed.is_object() || parsed.is_string() || parsed.is_array())
    {
        return extract_json_error_detail(&parsed, 0);
    }
    Some(trimmed.to_owned())
}

fn extract_call_tool_error(result: &CallToolResult) -> Option<String> {
    if let Some(structured) = result.structured_content.as_ref()
        && let Some(raw) = extract_json_error_detail(structured, 0)
        && let Some(detail) = sanitize_tool_error_detail(&raw)
    {
        return Some(detail);
    }
    let parts: Vec<String> = result
        .content
        .iter()
        .filter_map(|block| block.as_text())
        .filter_map(|block| extract_text_error_detail(&block.text))
        .collect();
    if parts.is_empty() {
        return None;
    }
    sanitize_tool_error_detail(&parts.join("; "))
}

fn extract_mcp_error(err: &ErrorData) -> Option<String> {
    let msg = extract_text_error_detail(err.message.as_ref());
    let data = err
        .data
        .as_ref()
        .and_then(|value| extract_json_error_detail(value, 0));
    let combined = match (data.as_deref(), msg.as_deref()) {
        (Some(d), Some(m)) => {
            if d == REDACTED_TOOL_ERROR_DETAIL {
                Some(REDACTED_TOOL_ERROR_DETAIL.to_owned())
            } else if d.contains(m) {
                Some(d.to_owned())
            } else if m.contains(d) {
                Some(m.to_owned())
            } else {
                combine_code_and_message(Some(d), Some(m))
            }
        }
        (Some(d), None) => Some(d.to_owned()),
        (None, Some(m)) => Some(m.to_owned()),
        (None, None) => None,
    }?;
    sanitize_tool_error_detail(&combined)
}

#[cfg(test)]
pub(crate) mod tests;
