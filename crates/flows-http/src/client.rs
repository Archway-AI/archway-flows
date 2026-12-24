use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    net::SocketAddr,
    sync::{Arc, Mutex, Once},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use bytes::{Bytes, BytesMut};
pub use flows_kernel::ir::SideEffects;
use http::{
    HeaderMap, HeaderName, HeaderValue, Method, StatusCode,
    header::{
        AUTHORIZATION, CONTENT_ENCODING, CONTENT_LANGUAGE, CONTENT_LENGTH, CONTENT_LOCATION,
        CONTENT_TYPE, COOKIE, HOST, LINK, LOCATION, PROXY_AUTHORIZATION, RETRY_AFTER,
        TRANSFER_ENCODING,
    },
};
use rustls_platform_verifier::ConfigVerifierExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::time::{Instant, sleep, timeout, timeout_at};
use url::Url;

use crate::{
    DnsResolver, HttpError, SsrfPolicy, SystemDnsResolver, ValidatedTarget, same_origin,
    validate_and_resolve_url,
};

pub fn init_crypto_provider() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        #[allow(
            deprecated,
            reason = "Use the ring provider required by the worker TLS profile"
        )]
        rustls::crypto::ring::default_provider()
            .install_default()
            .ok();
    });
}

pub struct SecretValue(String);

impl SecretValue {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for SecretValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

impl fmt::Debug for SecretValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

pub struct SecretScrubber {
    needles: Vec<String>,
}

impl SecretScrubber {
    fn new() -> Self {
        Self {
            needles: Vec::new(),
        }
    }

    fn push_needle(&mut self, needle: String) {
        if !needle.is_empty() && !self.needles.iter().any(|existing| existing == &needle) {
            self.needles.push(needle);
        }
    }

    fn record(&mut self, raw: &str, prefixed: Option<&str>) {
        self.push_needle(raw.to_owned());
        if let Some(full) = prefixed {
            self.push_needle(full.to_owned());
        }
        let encoded: String = url::form_urlencoded::byte_serialize(raw.as_bytes()).collect();
        self.push_needle(encoded);
        if let Ok(json_encoded) = serde_json::to_string(raw)
            && let Some(inner) = json_encoded
                .strip_prefix('"')
                .and_then(|s| s.strip_suffix('"'))
        {
            self.push_needle(inner.to_owned());
        }
    }

    pub fn contains_secret(&self, text: &str) -> bool {
        self.needles.iter().any(|needle| {
            if needle.len() < 4 {
                text == needle
            } else {
                text.contains(needle)
            }
        })
    }

    pub fn scrub_value(&self, value: &mut Value) {
        if self.needles.is_empty() {
            return;
        }
        match value {
            Value::String(text) if self.contains_secret(text) => *value = Value::Null,
            Value::Object(map) => {
                map.retain(|key, _| !self.contains_secret(key));
                for child in map.values_mut() {
                    self.scrub_value(child);
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.scrub_value(item);
                }
            }
            _ => {}
        }
    }
}

impl fmt::Debug for SecretScrubber {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretScrubber([REDACTED])")
    }
}

impl fmt::Display for SecretScrubber {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("[REDACTED]")
    }
}

#[async_trait]
pub trait SecretResolver: Send + Sync {
    async fn resolve_for_host(
        &self,
        org_id: &str,
        secret_ref: &str,
        target_host: &str,
    ) -> Result<SecretValue, HttpError>;
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum HeaderValueSpec {
    Literal(String),
    SecretRef {
        #[serde(rename = "$secretRef")]
        secret_ref: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        prefix: Option<String>,
    },
}

fn credential_header(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    matches!(
        name.as_str(),
        "authorization" | "cookie" | "proxy-authorization" | "api-key"
    ) || name.ends_with("-token")
        || name.ends_with("-api-key")
        || (name.starts_with("x-") && name.ends_with("-key"))
}

#[derive(Clone)]
pub struct HttpRequest {
    pub method: Method,
    pub url: String,
    pub headers: BTreeMap<String, HeaderValueSpec>,
    pub body: Option<Bytes>,
    pub side_effects: Option<SideEffects>,
    pub deadline_ms: Option<i64>,
}

impl HttpRequest {
    pub fn new(method: Method, url: impl Into<String>) -> Self {
        Self {
            method,
            url: url.into(),
            headers: BTreeMap::new(),
            body: None,
            side_effects: None,
            deadline_ms: None,
        }
    }

    pub fn effective_side_effects(&self) -> SideEffects {
        self.side_effects.unwrap_or(match self.method {
            Method::GET | Method::HEAD | Method::OPTIONS => SideEffects::None,
            _ => SideEffects::NonIdempotent,
        })
    }
}

impl fmt::Debug for HttpRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpRequest")
            .field("side_effects", &self.effective_side_effects())
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone)]
pub struct HttpClientConfig {
    pub ssrf: SsrfPolicy,
    pub timeout_ms: u64,
    /// Wall-clock budget for the entire operation, including all pages and retries.
    pub max_total_ms: u64,
    pub max_response_bytes: usize,
    pub max_retry_after_sec: u64,
    pub max_retries: usize,
    pub max_pages: usize,
    pub max_total_bytes: usize,
}

impl Default for HttpClientConfig {
    fn default() -> Self {
        Self {
            ssrf: SsrfPolicy::default(),
            timeout_ms: 15_000,
            max_total_ms: 60_000,
            max_response_bytes: 4 * 1024 * 1024,
            max_retry_after_sec: 30,
            max_retries: 3,
            max_pages: 10,
            max_total_bytes: 16 * 1024 * 1024,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponseTrace {
    pub status: u16,
    pub bytes: usize,
    pub redirects: usize,
    pub retries: usize,
}

pub struct HttpResponse {
    pub status: StatusCode,
    pub headers: HeaderMap,
    pub body: Bytes,
    pub trace: ResponseTrace,
}

impl fmt::Debug for HttpResponse {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HttpResponse")
            .field("trace", &self.trace)
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
pub struct PaginatedResponse {
    pub pages: Vec<HttpResponse>,
    pub truncated: bool,
    pub total_bytes: usize,
}

const MAX_POOLED_HOP_CLIENTS: usize = 256;
const MAX_POOLED_HOP_CLIENTS_PER_ORG: usize = 32;
const POOLED_HOP_CLIENT_TTL: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct HopPoolKey {
    org_id: String,
    host: String,
    pinned_addrs: Vec<SocketAddr>,
}

impl HopPoolKey {
    fn from_target(org_id: &str, target: &ValidatedTarget) -> Self {
        let mut pinned_addrs = Vec::with_capacity(target.pinned_addrs.len());
        for &addr in &target.pinned_addrs {
            if !pinned_addrs.contains(&addr) {
                pinned_addrs.push(addr);
            }
        }
        Self {
            org_id: org_id.to_owned(),
            host: target.host.clone(),
            pinned_addrs,
        }
    }
}

struct PooledHopClient {
    client: reqwest::Client,
    created_at: Instant,
    last_used: Instant,
}

#[derive(Default)]
struct HopClientPool {
    entries: Mutex<HashMap<HopPoolKey, PooledHopClient>>,
}

impl HopClientPool {
    fn lookup(&self, key: &HopPoolKey, now: Instant) -> Option<reqwest::Client> {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        let expired = entries.get(key).is_some_and(|entry| {
            now.saturating_duration_since(entry.created_at) >= POOLED_HOP_CLIENT_TTL
        });
        if expired {
            entries.remove(key);
            return None;
        }
        let entry = entries.get_mut(key)?;
        entry.last_used = now;
        Some(entry.client.clone())
    }

    fn insert(&self, key: HopPoolKey, client: reqwest::Client, now: Instant) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.retain(|_, entry| {
            now.saturating_duration_since(entry.created_at) < POOLED_HOP_CLIENT_TTL
        });
        if !entries.contains_key(&key) {
            let org_count = entries.keys().filter(|k| k.org_id == key.org_id).count();
            if org_count >= MAX_POOLED_HOP_CLIENTS_PER_ORG
                && let Some(evict) = entries
                    .iter()
                    .filter(|(k, _)| k.org_id == key.org_id)
                    .min_by_key(|(_, v)| v.last_used)
                    .map(|(k, _)| k.clone())
            {
                entries.remove(&evict);
            }
            if entries.len() >= MAX_POOLED_HOP_CLIENTS
                && let Some(evict) = entries
                    .iter()
                    .min_by_key(|(_, v)| v.last_used)
                    .map(|(k, _)| k.clone())
            {
                entries.remove(&evict);
            }
        }
        entries.insert(
            key,
            PooledHopClient {
                client,
                created_at: now,
                last_used: now,
            },
        );
    }
}

#[derive(Clone)]
pub struct HttpClient {
    tls: Arc<rustls::ClientConfig>,
    config: HttpClientConfig,
    dns: Arc<dyn DnsResolver>,
    secrets: Option<Arc<dyn SecretResolver>>,
    hop_pool: Arc<HopClientPool>,
}

struct PendingRequest {
    org_id: String,
    target: ValidatedTarget,
    method: Method,
    headers: HeaderMap,
    body: Option<Bytes>,
    side_effects: SideEffects,
    scrubber: SecretScrubber,
    deadline_ms: Option<i64>,
}

fn remaining_dedupe_window(deadline_ms: Option<i64>) -> Result<Option<Duration>, HttpError> {
    let Some(deadline_ms) = deadline_ms else {
        return Ok(None);
    };
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .ok_or(HttpError::IdempotencyWindowExceeded)?;
    if now_ms >= deadline_ms {
        return Err(HttpError::IdempotencyWindowExceeded);
    }
    Ok(Some(Duration::from_millis((deadline_ms - now_ms) as u64)))
}

enum Follow {
    Redirect(StatusCode),
    NextPage,
}

impl PendingRequest {
    fn advance(&mut self, target: ValidatedTarget, follow: Follow) -> Result<(), HttpError> {
        let cross_origin = !same_origin(&self.target.url, &target.url);
        let rewrite = match follow {
            Follow::Redirect(StatusCode::SEE_OTHER) => true,
            Follow::Redirect(StatusCode::MOVED_PERMANENTLY | StatusCode::FOUND) => {
                self.method == Method::POST
            }
            _ => false,
        };
        if cross_origin {
            if !rewrite && self.side_effects == SideEffects::NonIdempotent {
                return Err(HttpError::RedirectBlocked);
            }
            self.headers.retain(|name, value| {
                !value.is_sensitive()
                    && name != AUTHORIZATION
                    && name != COOKIE
                    && name != PROXY_AUTHORIZATION
            });
        }
        if rewrite && self.method != Method::HEAD {
            self.method = Method::GET;
        }
        if rewrite || (cross_origin && matches!(follow, Follow::NextPage)) {
            self.body = None;
            for name in [
                CONTENT_TYPE,
                CONTENT_ENCODING,
                CONTENT_LANGUAGE,
                CONTENT_LOCATION,
            ] {
                self.headers.remove(name);
            }
        }
        self.target = target;
        Ok(())
    }
}

impl HttpClient {
    pub fn new(config: HttpClientConfig) -> Result<Self, HttpError> {
        if !(1..=60_000).contains(&config.timeout_ms)
            || config.max_total_ms == 0
            || config.max_pages == 0
            || config.max_response_bytes == 0
            || config.max_total_bytes == 0
        {
            return Err(HttpError::InvalidConfig);
        }
        init_crypto_provider();
        let mut tls =
            rustls::ClientConfig::with_platform_verifier().map_err(|_| HttpError::InvalidConfig)?;
        tls.resumption = rustls::client::Resumption::disabled();
        tls.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Self {
            tls: Arc::new(tls),
            config,
            dns: Arc::new(SystemDnsResolver),
            secrets: None,
            hop_pool: Arc::new(HopClientPool::default()),
        })
    }

    pub fn with_dns_resolver(mut self, dns: Arc<dyn DnsResolver>) -> Self {
        self.dns = dns;
        self
    }

    pub fn with_secret_resolver(mut self, secrets: Arc<dyn SecretResolver>) -> Self {
        self.secrets = Some(secrets);
        self
    }

    pub fn has_secret_resolver(&self) -> bool {
        self.secrets.is_some()
    }

    fn timeout(&self) -> Duration {
        Duration::from_millis(self.config.timeout_ms)
    }

    async fn target(&self, url: &str) -> Result<ValidatedTarget, HttpError> {
        timeout(
            self.timeout(),
            validate_and_resolve_url(url, &self.config.ssrf, self.dns.as_ref()),
        )
        .await
        .map_err(|_| HttpError::Timeout)?
    }

    async fn header(
        &self,
        org_id: &str,
        spec: HeaderValueSpec,
        target_host: &str,
        scrubber: &mut SecretScrubber,
    ) -> Result<HeaderValue, HttpError> {
        match spec {
            HeaderValueSpec::Literal(value) => {
                HeaderValue::from_str(&value).map_err(|_| HttpError::InvalidConfig)
            }
            HeaderValueSpec::SecretRef { secret_ref, prefix } => {
                if secret_ref.trim().is_empty() {
                    return Err(HttpError::InvalidConfig);
                }
                let resolver = self
                    .secrets
                    .as_ref()
                    .ok_or(HttpError::SecretResolutionFailed)?;
                let secret = timeout(
                    self.timeout(),
                    resolver.resolve_for_host(org_id, &secret_ref, target_host),
                )
                .await
                .map_err(|_| HttpError::Timeout)?
                .map_err(|err| match err {
                    HttpError::SecretResolutionUnavailable
                    | HttpError::ConnectSecretBrokerUnsupported => err,
                    _ => HttpError::SecretResolutionFailed,
                })?;
                if secret.0.is_empty() {
                    return Err(HttpError::SecretResolutionFailed);
                }
                let has_prefix = prefix.as_ref().is_some_and(|p| !p.is_empty());
                let mut text = prefix.unwrap_or_default();
                text.push_str(&secret.0);
                scrubber.record(&secret.0, has_prefix.then_some(text.as_str()));
                let mut value =
                    HeaderValue::from_str(&text).map_err(|_| HttpError::SecretResolutionFailed)?;
                value.set_sensitive(true);
                Ok(value)
            }
        }
    }

    async fn prepare(
        &self,
        org_id: &str,
        request: HttpRequest,
    ) -> Result<PendingRequest, HttpError> {
        if !(1..=128).contains(&org_id.len())
            || !org_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            || request.method == Method::CONNECT
            || request.headers.iter().any(|(name, spec)| {
                matches!(spec, HeaderValueSpec::Literal(_)) && credential_header(name)
            })
        {
            return Err(HttpError::InvalidConfig);
        }
        let deadline_ms = request.deadline_ms;
        remaining_dedupe_window(deadline_ms)?;
        let target = self.target(&request.url).await?;
        remaining_dedupe_window(deadline_ms)?;
        let side_effects = request.effective_side_effects();
        let mut headers = HeaderMap::new();
        let mut scrubber = SecretScrubber::new();
        for (key, spec) in request.headers {
            let name =
                HeaderName::from_bytes(key.as_bytes()).map_err(|_| HttpError::InvalidConfig)?;
            if matches!(name, HOST | CONTENT_LENGTH | TRANSFER_ENCODING)
                || headers.contains_key(&name)
            {
                return Err(HttpError::InvalidConfig);
            }
            let value = self
                .header(org_id, spec, &target.host, &mut scrubber)
                .await?;
            remaining_dedupe_window(deadline_ms)?;
            headers
                .try_insert(name, value)
                .map_err(|_| HttpError::InvalidConfig)?;
        }
        Ok(PendingRequest {
            org_id: org_id.to_owned(),
            target,
            method: request.method,
            headers,
            body: request.body,
            side_effects,
            scrubber,
            deadline_ms,
        })
    }

    pub async fn execute(
        &self,
        org_id: &str,
        request: HttpRequest,
    ) -> Result<HttpResponse, HttpError> {
        Ok(self.execute_with_scrubber(org_id, request).await?.0)
    }

    pub async fn execute_with_scrubber(
        &self,
        org_id: &str,
        request: HttpRequest,
    ) -> Result<(HttpResponse, SecretScrubber), HttpError> {
        let (mut paginated, scrubber) = self
            .execute_paginated_inner(org_id, request, PaginationMode::None, None, false)
            .await?;
        let page = paginated.pages.pop().ok_or(HttpError::RequestFailed)?;
        Ok((page, scrubber))
    }

    pub async fn execute_paginated(
        &self,
        org_id: &str,
        request: HttpRequest,
        mode: PaginationMode,
    ) -> Result<PaginatedResponse, HttpError> {
        self.execute_paginated_with_limit(org_id, request, mode, None)
            .await
    }

    pub async fn execute_paginated_with_limit(
        &self,
        org_id: &str,
        request: HttpRequest,
        mode: PaginationMode,
        max_pages: Option<usize>,
    ) -> Result<PaginatedResponse, HttpError> {
        Ok(self
            .execute_paginated_inner(org_id, request, mode, max_pages, false)
            .await?
            .0)
    }

    pub async fn execute_paginated_with_scrubber(
        &self,
        org_id: &str,
        request: HttpRequest,
        mode: PaginationMode,
        max_pages: Option<usize>,
    ) -> Result<(PaginatedResponse, SecretScrubber), HttpError> {
        self.execute_paginated_inner(org_id, request, mode, max_pages, false)
            .await
    }

    pub async fn execute_legacy_link_paginated(
        &self,
        org_id: &str,
        request: HttpRequest,
    ) -> Result<PaginatedResponse, HttpError> {
        Ok(self
            .execute_paginated_inner(org_id, request, PaginationMode::LinkHeader, None, true)
            .await?
            .0)
    }

    pub async fn execute_legacy_link_paginated_with_scrubber(
        &self,
        org_id: &str,
        request: HttpRequest,
    ) -> Result<(PaginatedResponse, SecretScrubber), HttpError> {
        self.execute_paginated_inner(org_id, request, PaginationMode::LinkHeader, None, true)
            .await
    }

    async fn execute_paginated_inner(
        &self,
        org_id: &str,
        request: HttpRequest,
        mode: PaginationMode,
        max_pages: Option<usize>,
        allow_legacy_write_link: bool,
    ) -> Result<(PaginatedResponse, SecretScrubber), HttpError> {
        let effective_max_pages = match max_pages {
            Some(0) => return Err(HttpError::InvalidConfig),
            Some(limit) if limit > self.config.max_pages => return Err(HttpError::InvalidConfig),
            Some(limit) => limit,
            None => self.config.max_pages,
        };
        let deadline_ms = request.deadline_ms;
        let dedupe_remaining = remaining_dedupe_window(deadline_ms)?;
        let budget = Duration::from_millis(self.config.max_total_ms);
        let effective_budget = dedupe_remaining.map_or(budget, |rem| budget.min(rem));
        let deadline = Instant::now()
            .checked_add(effective_budget)
            .ok_or(HttpError::InvalidConfig)?;
        timeout_at(
            deadline,
            self.paginate(
                org_id,
                request,
                mode,
                effective_max_pages,
                deadline,
                allow_legacy_write_link,
            ),
        )
        .await
        .map_err(|_| {
            if remaining_dedupe_window(deadline_ms).is_err() {
                HttpError::IdempotencyWindowExceeded
            } else {
                HttpError::Timeout
            }
        })?
    }

    async fn paginate(
        &self,
        org_id: &str,
        mut request: HttpRequest,
        mode: PaginationMode,
        max_pages: usize,
        deadline: Instant,
        allow_legacy_write_link: bool,
    ) -> Result<(PaginatedResponse, SecretScrubber), HttpError> {
        mode.validate()?;
        if !allow_legacy_write_link
            && !matches!(mode, PaginationMode::None)
            && (!matches!(request.method, Method::GET | Method::HEAD | Method::OPTIONS)
                || request.effective_side_effects() != SideEffects::None
                || (request.method == Method::HEAD
                    && matches!(
                        mode,
                        PaginationMode::JsonCursor { .. } | PaginationMode::Offset { .. }
                    )))
        {
            return Err(HttpError::InvalidConfig);
        }
        if let Some(initial) = mode.initial_url(&request.url)? {
            request.url = initial;
        }
        let mut current_offset = match mode {
            PaginationMode::Offset { start_offset, .. } => start_offset.unwrap_or(0),
            _ => 0,
        };
        let mut pending = self.prepare(org_id, request).await?;
        let mut remaining = self.config.max_total_bytes;
        let mut pages = Vec::new();
        let truncated = loop {
            let page = self.page(&mut pending, &mut remaining, deadline).await?;
            let next = mode.next_url(&pending.target.url, &page, &mut current_offset)?;
            pages.push(page);
            let Some(next) = next else { break false };
            if pages.len() == max_pages {
                break true;
            }
            if remaining == 0 {
                return Err(HttpError::ResponseTooLarge);
            }
            pending.advance(self.target(next.as_str()).await?, Follow::NextPage)?;
        };
        Ok((
            PaginatedResponse {
                pages,
                truncated,
                total_bytes: self.config.max_total_bytes - remaining,
            },
            pending.scrubber,
        ))
    }

    fn pooled_hop_client(
        &self,
        org_id: &str,
        target: &ValidatedTarget,
    ) -> Result<reqwest::Client, HttpError> {
        let key = HopPoolKey::from_target(org_id, target);
        let now = Instant::now();
        if let Some(client) = self.hop_pool.lookup(&key, now) {
            return Ok(client);
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .tls_backend_preconfigured((*self.tls).clone())
            .no_proxy()
            .connect_timeout(self.timeout())
            .pool_idle_timeout(POOLED_HOP_CLIENT_TTL)
            .pool_max_idle_per_host(8)
            .tcp_nodelay(true)
            .resolve_to_addrs(&target.host, &key.pinned_addrs)
            .build()?;
        self.hop_pool.insert(key, client.clone(), now);
        Ok(client)
    }

    async fn page(
        &self,
        pending: &mut PendingRequest,
        remaining: &mut usize,
        deadline: Instant,
    ) -> Result<HttpResponse, HttpError> {
        let mut redirects = 0;
        let mut retries = 0;
        loop {
            let dedupe_rem = remaining_dedupe_window(pending.deadline_ms)?;
            let hop_timeout =
                dedupe_rem.map_or_else(|| self.timeout(), |rem| self.timeout().min(rem));
            let hop_deadline = Instant::now()
                .checked_add(hop_timeout)
                .map_or(deadline, |d| d.min(deadline));
            let target = &pending.target;
            let client = self.pooled_hop_client(&pending.org_id, target)?;
            let mut request = client
                .request(pending.method.clone(), target.url.clone())
                .timeout(hop_timeout)
                .headers(pending.headers.clone());
            if let Some(body) = &pending.body {
                request = request.body(body.clone());
            }
            remaining_dedupe_window(pending.deadline_ms)?;
            if Instant::now() >= deadline {
                return Err(if remaining_dedupe_window(pending.deadline_ms).is_err() {
                    HttpError::IdempotencyWindowExceeded
                } else {
                    HttpError::Timeout
                });
            }
            let mut response = request.send().await.map_err(|err| {
                if err.is_timeout() && remaining_dedupe_window(pending.deadline_ms).is_err() {
                    HttpError::IdempotencyWindowExceeded
                } else {
                    HttpError::from(err)
                }
            })?;
            let status = response.status();
            let limit = self.config.max_response_bytes.min(*remaining);
            let body = timeout_at(hop_deadline, read_body(&mut response, limit))
                .await
                .map_err(|_| {
                    if remaining_dedupe_window(pending.deadline_ms).is_err() {
                        HttpError::IdempotencyWindowExceeded
                    } else {
                        HttpError::Timeout
                    }
                })??;
            *remaining -= body.len();
            let headers = std::mem::take(response.headers_mut());
            if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
                if redirects >= self.config.ssrf.max_redirects {
                    return Err(HttpError::TooManyRedirects);
                }
                let location = headers
                    .get(LOCATION)
                    .and_then(|h| h.to_str().ok())
                    .ok_or(HttpError::InvalidUrl)?;
                let next = target
                    .url
                    .join(location)
                    .map_err(|_| HttpError::InvalidUrl)?;
                pending.advance(self.target(next.as_str()).await?, Follow::Redirect(status))?;
                redirects += 1;
                continue;
            }
            if status == StatusCode::TOO_MANY_REQUESTS
                && pending.side_effects != SideEffects::NonIdempotent
                && retries < self.config.max_retries
                && let Some(delay) =
                    retry_delay(&headers, self.config.max_retry_after_sec, deadline)?
            {
                sleep(delay).await;
                pending.target = self.target(target.url.as_str()).await?;
                retries += 1;
                continue;
            }
            let trace = ResponseTrace {
                status: status.as_u16(),
                bytes: body.len(),
                redirects,
                retries,
            };
            return Ok(HttpResponse {
                status,
                headers,
                body,
                trace,
            });
        }
    }
}

async fn read_body(response: &mut reqwest::Response, limit: usize) -> Result<Bytes, HttpError> {
    if response
        .content_length()
        .is_some_and(|len| len > limit as u64)
    {
        return Err(HttpError::ResponseTooLarge);
    }
    let mut body = BytesMut::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > limit - body.len() {
            return Err(HttpError::ResponseTooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body.freeze())
}

fn parse_digits(slice: &[u8]) -> Option<u32> {
    if slice.is_empty() || !slice.iter().all(u8::is_ascii_digit) {
        return None;
    }
    std::str::from_utf8(slice).ok()?.parse().ok()
}

fn parse_month(slice: &[u8]) -> Option<u32> {
    match slice {
        b"Jan" => Some(1),
        b"Feb" => Some(2),
        b"Mar" => Some(3),
        b"Apr" => Some(4),
        b"May" => Some(5),
        b"Jun" => Some(6),
        b"Jul" => Some(7),
        b"Aug" => Some(8),
        b"Sep" => Some(9),
        b"Oct" => Some(10),
        b"Nov" => Some(11),
        b"Dec" => Some(12),
        _ => None,
    }
}

fn unix_to_civil(unix_secs: u64) -> (i64, u32, u32, u32, u32, u32) {
    let secs_of_day = (unix_secs % 86_400) as u32;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    let z = (unix_secs / 86_400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = if month <= 2 { y + 1 } else { y };
    (year, month, day, hour, minute, second)
}

fn civil_to_unix(
    year: i64,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
) -> Option<u64> {
    if !(1..=9999).contains(&year) || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    if day < 1 || day > max_day {
        return None;
    }
    let adj_year = if month <= 2 { year - 1 } else { year };
    let era = adj_year.div_euclid(400);
    let yoe = adj_year.rem_euclid(400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe as i64 - 719_468;
    if days < 0 {
        return Some(0);
    }
    (days as u64)
        .checked_mul(86_400)?
        .checked_add(u64::from(hour) * 3600 + u64::from(minute) * 60 + u64::from(second))
}

fn parse_imf_fixdate(value: &str) -> Option<u64> {
    let bytes = value.as_bytes();
    if bytes.len() != 29
        || &bytes[3..5] != b", "
        || bytes[7] != b' '
        || bytes[11] != b' '
        || bytes[16] != b' '
        || bytes[19] != b':'
        || bytes[22] != b':'
        || &bytes[25..29] != b" GMT"
        || !matches!(
            &bytes[0..3],
            b"Mon" | b"Tue" | b"Wed" | b"Thu" | b"Fri" | b"Sat" | b"Sun"
        )
    {
        return None;
    }
    civil_to_unix(
        parse_digits(&bytes[12..16])? as i64,
        parse_month(&bytes[8..11])?,
        parse_digits(&bytes[5..7])?,
        parse_digits(&bytes[17..19])?,
        parse_digits(&bytes[20..22])?,
        parse_digits(&bytes[23..25])?,
    )
}

fn parse_rfc850_date(value: &str, now_unix: u64) -> Option<u64> {
    let (weekday, rest) = value.split_once(", ")?;
    if !matches!(
        weekday,
        "Monday" | "Tuesday" | "Wednesday" | "Thursday" | "Friday" | "Saturday" | "Sunday"
    ) {
        return None;
    }
    let bytes = rest.as_bytes();
    if bytes.len() != 22
        || bytes[2] != b'-'
        || bytes[6] != b'-'
        || bytes[9] != b' '
        || bytes[12] != b':'
        || bytes[15] != b':'
        || &bytes[18..22] != b" GMT"
    {
        return None;
    }
    let day = parse_digits(&bytes[0..2])?;
    let month = parse_month(&bytes[3..6])?;
    let yy = parse_digits(&bytes[7..9])? as i64;
    let hour = parse_digits(&bytes[10..12])?;
    let minute = parse_digits(&bytes[13..15])?;
    let second = parse_digits(&bytes[16..18])?;
    let (now_y, now_m, now_d, now_h, now_min, now_s) = unix_to_civil(now_unix);
    let mut year = (now_y / 100) * 100 + yy;
    let fifty_ahead = (now_y + 50, now_m, now_d, now_h, now_min, now_s);
    if (year, month, day, hour, minute, second) > fifty_ahead {
        year -= 100;
    } else if (year + 100, month, day, hour, minute, second) <= fifty_ahead {
        year += 100;
    }
    civil_to_unix(year, month, day, hour, minute, second)
}

fn parse_asctime_date(value: &str) -> Option<u64> {
    let bytes = value.as_bytes();
    if bytes.len() != 24
        || bytes[3] != b' '
        || bytes[7] != b' '
        || bytes[10] != b' '
        || bytes[13] != b':'
        || bytes[16] != b':'
        || bytes[19] != b' '
        || !matches!(
            &bytes[0..3],
            b"Mon" | b"Tue" | b"Wed" | b"Thu" | b"Fri" | b"Sat" | b"Sun"
        )
    {
        return None;
    }
    let day = if bytes[8] == b' ' {
        parse_digits(&bytes[9..10])?
    } else {
        parse_digits(&bytes[8..10])?
    };
    civil_to_unix(
        parse_digits(&bytes[20..24])? as i64,
        parse_month(&bytes[4..7])?,
        day,
        parse_digits(&bytes[11..13])?,
        parse_digits(&bytes[14..16])?,
        parse_digits(&bytes[17..19])?,
    )
}

fn parse_http_date(value: &str, now_unix: u64) -> Option<u64> {
    parse_imf_fixdate(value)
        .or_else(|| parse_rfc850_date(value, now_unix))
        .or_else(|| parse_asctime_date(value))
}

fn retry_delay(
    headers: &HeaderMap,
    cap: u64,
    deadline: Instant,
) -> Result<Option<Duration>, HttpError> {
    let now_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    retry_delay_at(headers, cap, deadline, now_unix)
}

fn retry_delay_at(
    headers: &HeaderMap,
    cap: u64,
    deadline: Instant,
    now_unix: u64,
) -> Result<Option<Duration>, HttpError> {
    let Some(value) = headers
        .get(RETRY_AFTER)
        .and_then(|h| h.to_str().ok())
        .map(str::trim)
    else {
        return Ok(None);
    };
    if value.is_empty() {
        return Ok(None);
    }
    let delay = if value.bytes().all(|b| b.is_ascii_digit()) {
        Duration::from_secs(value.parse::<u64>().unwrap_or(u64::MAX))
    } else if let Some(target_unix) = parse_http_date(value, now_unix) {
        Duration::from_secs(target_unix.saturating_sub(now_unix))
    } else {
        return Ok(None);
    };
    if delay >= deadline.saturating_duration_since(Instant::now()) {
        return Err(HttpError::Timeout);
    }
    Ok(Some(delay.min(Duration::from_secs(cap))))
}

fn valid_query_param(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-' | b'[' | b']'))
}

fn valid_dot_path(path: &str, allow_root: bool) -> bool {
    if allow_root && path == "$" {
        return true;
    }
    let mut segments = 0usize;
    for key in path.split('.') {
        segments += 1;
        if segments > 8
            || key.is_empty()
            || key.encode_utf16().count() > 64
            || matches!(key, "__proto__" | "constructor" | "prototype")
        {
            return false;
        }
    }
    segments > 0
}

fn resolve_dot_path<'a>(body: &'a Value, path: &str) -> Option<&'a Value> {
    if path == "$" {
        return Some(body);
    }
    path.split('.').try_fold(body, |node, key| node.get(key))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "mode",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum PaginationMode {
    #[default]
    None,
    LinkHeader,
    JsonCursor {
        cursor_path: String,
        query_param: String,
    },
    Offset {
        offset_param: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        limit_param: Option<String>,
        limit: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        start_offset: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        items_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        has_more_path: Option<String>,
    },
}

impl PaginationMode {
    pub fn validate(&self) -> Result<(), HttpError> {
        match self {
            Self::None | Self::LinkHeader => Ok(()),
            Self::JsonCursor {
                cursor_path,
                query_param,
            } => {
                if !valid_query_param(query_param) || !valid_dot_path(cursor_path, false) {
                    return Err(HttpError::InvalidConfig);
                }
                Ok(())
            }
            Self::Offset {
                offset_param,
                limit_param,
                limit,
                items_path,
                has_more_path,
                ..
            } => {
                let Some(items_p) = items_path.as_deref() else {
                    return Err(HttpError::InvalidConfig);
                };
                if !valid_query_param(offset_param)
                    || !(1..=10_000).contains(limit)
                    || !valid_dot_path(items_p, true)
                {
                    return Err(HttpError::InvalidConfig);
                }
                if let Some(lp) = limit_param
                    && (!valid_query_param(lp) || lp == offset_param)
                {
                    return Err(HttpError::InvalidConfig);
                }
                if let Some(path) = has_more_path
                    && !valid_dot_path(path, false)
                {
                    return Err(HttpError::InvalidConfig);
                }
                Ok(())
            }
        }
    }

    fn initial_url(&self, raw_url: &str) -> Result<Option<String>, HttpError> {
        let Self::Offset {
            offset_param,
            limit_param,
            limit,
            start_offset,
            ..
        } = self
        else {
            return Ok(None);
        };
        let mut parsed = Url::parse(raw_url).map_err(|_| HttpError::InvalidUrl)?;
        let existing: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        let initial_offset = start_offset.unwrap_or(0).to_string();
        let limit_text = limit.to_string();
        parsed.set_query(None);
        {
            let mut pairs = parsed.query_pairs_mut();
            for (k, v) in existing {
                if k == *offset_param || limit_param.as_deref() == Some(k.as_str()) {
                    continue;
                }
                pairs.append_pair(&k, &v);
            }
            pairs.append_pair(offset_param, &initial_offset);
            if let Some(lp) = limit_param {
                pairs.append_pair(lp, &limit_text);
            }
        }
        Ok(Some(parsed.into()))
    }

    fn next_url(
        &self,
        url: &Url,
        response: &HttpResponse,
        current_offset: &mut u64,
    ) -> Result<Option<Url>, HttpError> {
        if !response.status.is_success() || response.status == StatusCode::NO_CONTENT {
            return Ok(None);
        }
        match self {
            Self::None => Ok(None),
            Self::LinkHeader => next_link(url, &response.headers),
            Self::JsonCursor {
                cursor_path,
                query_param,
            } => {
                let body: Value = serde_json::from_slice(&response.body)
                    .map_err(|_| HttpError::PaginationError)?;
                let cursor = resolve_dot_path(&body, cursor_path);
                let text = match cursor {
                    None | Some(Value::Null) => return Ok(None),
                    Some(Value::String(s)) if s.is_empty() => return Ok(None),
                    Some(Value::String(s)) => s.clone(),
                    Some(Value::Number(n)) => n.to_string(),
                    _ => return Err(HttpError::PaginationError),
                };
                let mut next = url.clone();
                next.set_query(None);
                next.query_pairs_mut()
                    .extend_pairs(url.query_pairs().filter(|(key, _)| key != query_param))
                    .append_pair(query_param, &text);
                Ok(Some(next))
            }
            Self::Offset {
                offset_param,
                limit_param,
                limit,
                items_path,
                has_more_path,
                ..
            } => {
                let Some(items_p) = items_path.as_deref() else {
                    return Err(HttpError::InvalidConfig);
                };
                let body: Value = serde_json::from_slice(&response.body)
                    .map_err(|_| HttpError::PaginationError)?;
                let Some(Value::Array(items)) = resolve_dot_path(&body, items_p) else {
                    return Err(HttpError::PaginationError);
                };
                let step = if let Some(path) = has_more_path {
                    match resolve_dot_path(&body, path) {
                        None | Some(Value::Null) | Some(Value::Bool(false)) => return Ok(None),
                        Some(Value::Bool(true)) => {
                            if items.is_empty() {
                                return Err(HttpError::PaginationError);
                            }
                            items.len() as u64
                        }
                        _ => return Err(HttpError::PaginationError),
                    }
                } else {
                    if items.is_empty() || (items.len() as u64) < u64::from(*limit) {
                        return Ok(None);
                    }
                    items.len() as u64
                };
                let advance = current_offset
                    .checked_add(step)
                    .ok_or(HttpError::PaginationError)?;
                *current_offset = advance;
                let offset_text = advance.to_string();
                let limit_text = limit.to_string();
                let mut next = url.clone();
                next.set_query(None);
                {
                    let mut pairs = next.query_pairs_mut();
                    for (k, v) in url.query_pairs() {
                        if k == offset_param.as_str() || limit_param.as_deref() == Some(k.as_ref())
                        {
                            continue;
                        }
                        pairs.append_pair(&k, &v);
                    }
                    pairs.append_pair(offset_param, &offset_text);
                    if let Some(lp) = limit_param {
                        pairs.append_pair(lp, &limit_text);
                    }
                }
                Ok(Some(next))
            }
        }
    }
}

// RFC 8288 permits commas inside targets and quoted parameters.
fn link_parts(input: &str, separator: char) -> impl Iterator<Item = &str> {
    let mut end = None;
    let mut escaped = false;
    input.split(move |c| {
        if escaped {
            escaped = false;
        } else if let Some(delimiter) = end {
            if c == delimiter {
                end = None;
            } else if delimiter == '"' && c == '\\' {
                escaped = true;
            }
        } else {
            match c {
                '<' => end = Some('>'),
                '"' => end = Some('"'),
                _ => return c == separator,
            }
        }
        false
    })
}

fn next_link(url: &Url, headers: &HeaderMap) -> Result<Option<Url>, HttpError> {
    for header in headers.get_all(LINK) {
        let value = header.to_str().map_err(|_| HttpError::PaginationError)?;
        for link in link_parts(value, ',') {
            let (target, params) = link
                .trim()
                .strip_prefix('<')
                .and_then(|s| s.split_once('>'))
                .ok_or(HttpError::PaginationError)?;
            for param in link_parts(params, ';') {
                let Some((key, value)) = param.split_once('=') else {
                    continue;
                };
                if key.trim().eq_ignore_ascii_case("rel") {
                    let value = value.trim();
                    let rel = value
                        .strip_prefix('"')
                        .and_then(|s| s.strip_suffix('"'))
                        .unwrap_or(value);
                    if rel
                        .split_ascii_whitespace()
                        .any(|r| r.eq_ignore_ascii_case("next"))
                    {
                        return url
                            .join(target)
                            .map(Some)
                            .map_err(|_| HttpError::PaginationError);
                    }
                    break;
                }
            }
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn retry_after_must_fit_before_applying_the_sleep_cap() {
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, HeaderValue::from_static("8"));
        assert_eq!(
            retry_delay(&headers, 2, deadline),
            Ok(Some(Duration::from_secs(2)))
        );
        sleep(Duration::from_secs(3)).await;
        assert_eq!(retry_delay(&headers, 2, deadline), Err(HttpError::Timeout));
    }

    #[tokio::test(start_paused = true)]
    async fn retry_after_supports_imf_fixdate_and_past_dates() {
        assert_eq!(parse_imf_fixdate("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(
            parse_imf_fixdate("Wed, 21 Oct 2026 07:28:00 GMT"),
            Some(1_792_567_680)
        );
        assert_eq!(
            parse_imf_fixdate("Thu, 29 Feb 2024 12:00:00 GMT"),
            Some(1_709_208_000)
        );
        assert_eq!(parse_imf_fixdate("Thu, 29 Feb 2026 12:00:00 GMT"), None);
        assert_eq!(parse_imf_fixdate("not-a-date"), None);

        let deadline = Instant::now() + Duration::from_secs(10);
        let mut headers = HeaderMap::new();
        headers.insert(
            RETRY_AFTER,
            HeaderValue::from_static("Wed, 21 Oct 2026 07:28:06 GMT"),
        );
        assert_eq!(
            retry_delay_at(&headers, 3, deadline, 1_792_567_680),
            Ok(Some(Duration::from_secs(3)))
        );
        assert_eq!(
            retry_delay_at(&headers, 3, deadline, 1_792_567_690),
            Ok(Some(Duration::ZERO))
        );
        assert_eq!(
            retry_delay_at(&headers, 3, deadline, 1_792_567_670),
            Err(HttpError::Timeout)
        );
    }

    #[test]
    fn offset_pagination_validation_rejects_unsafe_configs() {
        assert_eq!(
            PaginationMode::Offset {
                offset_param: "offset".into(),
                limit_param: Some("limit".into()),
                limit: 25,
                start_offset: Some(0),
                items_path: Some("items".into()),
                has_more_path: None,
            }
            .validate(),
            Ok(())
        );
        for bad in [
            PaginationMode::Offset {
                offset_param: "".into(),
                limit_param: None,
                limit: 10,
                start_offset: None,
                items_path: Some("items".into()),
                has_more_path: None,
            },
            PaginationMode::Offset {
                offset_param: "offset".into(),
                limit_param: Some("offset".into()),
                limit: 10,
                start_offset: None,
                items_path: Some("items".into()),
                has_more_path: None,
            },
            PaginationMode::Offset {
                offset_param: "offset".into(),
                limit_param: None,
                limit: 0,
                start_offset: None,
                items_path: Some("items".into()),
                has_more_path: None,
            },
            PaginationMode::Offset {
                offset_param: "offset".into(),
                limit_param: None,
                limit: 10,
                start_offset: None,
                items_path: None,
                has_more_path: None,
            },
            PaginationMode::Offset {
                offset_param: "offset".into(),
                limit_param: None,
                limit: 10,
                start_offset: None,
                items_path: None,
                has_more_path: Some("has_more".into()),
            },
            PaginationMode::Offset {
                offset_param: "offset".into(),
                limit_param: None,
                limit: 10,
                start_offset: None,
                items_path: Some("__proto__.items".into()),
                has_more_path: None,
            },
        ] {
            assert_eq!(bad.validate(), Err(HttpError::InvalidConfig));
        }
    }

    fn target(host: &str) -> ValidatedTarget {
        ValidatedTarget {
            url: Url::parse(&format!("https://{host}/")).unwrap(),
            host: host.into(),
            port: 443,
            pinned_addrs: vec!["8.8.8.8:443".parse().unwrap()],
        }
    }

    fn pending(side_effects: SideEffects) -> PendingRequest {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("text/plain"));
        let mut key = HeaderValue::from_static("synthetic");
        key.set_sensitive(true);
        headers.insert("x-api-key", key);
        PendingRequest {
            org_id: "org-test".into(),
            target: target("source.test"),
            method: Method::POST,
            headers,
            body: Some(Bytes::from_static(b"private")),
            side_effects,
            scrubber: SecretScrubber::new(),
            deadline_ms: None,
        }
    }

    #[test]
    fn retry_after_supports_all_three_rfc9110_http_date_grammars() {
        let now_unix = parse_imf_fixdate("Tue, 22 Dec 2026 12:00:00 GMT").unwrap();
        let deadline = Instant::now() + Duration::from_secs(120);
        for (raw, expected) in [
            ("Tue, 22 Dec 2026 12:00:05 GMT", Duration::from_secs(5)),
            ("Tuesday, 22-Dec-26 12:00:07 GMT", Duration::from_secs(7)),
            ("Tue Dec 22 12:00:09 2026", Duration::from_secs(9)),
            ("Tue Dec  2 12:00:00 2026", Duration::from_secs(0)),
            ("Sunday, 06-Nov-94 08:49:37 GMT", Duration::from_secs(0)),
            ("Thursday, 31-Dec-76 00:00:00 GMT", Duration::from_secs(0)),
            ("Sun, 01 Jan 1969 00:00:00 GMT", Duration::from_secs(0)),
            ("Tue, 22 Dec 2026 12:00:60 GMT", Duration::from_secs(60)),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(RETRY_AFTER, HeaderValue::from_str(raw).unwrap());
            assert_eq!(
                retry_delay_at(&headers, 60, deadline, now_unix).unwrap(),
                Some(expected),
                "date grammar failed: {raw}"
            );
        }
        assert_eq!(
            parse_rfc850_date("Friday, 31-Dec-76 00:00:00 GMT", now_unix),
            parse_imf_fixdate("Fri, 31 Dec 1976 00:00:00 GMT")
        );
        assert_eq!(
            parse_rfc850_date("Sunday, 06-Nov-94 08:49:37 GMT", now_unix),
            parse_imf_fixdate("Sun, 06 Nov 1994 08:49:37 GMT")
        );
        let mut capped = HeaderMap::new();
        capped.insert(
            RETRY_AFTER,
            HeaderValue::from_static("Tuesday, 22-Dec-26 12:00:45 GMT"),
        );
        assert_eq!(
            retry_delay_at(&capped, 10, deadline, now_unix).unwrap(),
            Some(Duration::from_secs(10))
        );
        let mut past_deadline = HeaderMap::new();
        past_deadline.insert(
            RETRY_AFTER,
            HeaderValue::from_static("Tue Dec 22 12:05:00 2026"),
        );
        assert_eq!(
            retry_delay_at(&past_deadline, 600, deadline, now_unix),
            Err(HttpError::Timeout)
        );
        for bad in [
            "Funday, 22-Dec-26 12:00:05 GMT",
            "Tue Dec 32 12:00:05 2026",
            "not-a-date",
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(RETRY_AFTER, HeaderValue::from_str(bad).unwrap());
            assert_eq!(
                retry_delay_at(&headers, 30, deadline, now_unix).unwrap(),
                None
            );
        }
    }

    #[test]
    fn secret_scrubber_removes_resolved_opaque_values_and_keys() {
        let mut scrubber = SecretScrubber::new();
        scrubber.record("opaque-cred-9876", Some("Bearer opaque-cred-9876"));
        let mut value = serde_json::json!({
            "echo": "opaque-cred-9876",
            "wrapped": "received opaque-cred-9876 ok",
            "encoded": "opaque-cred-9876",
            "opaque-cred-9876": "drop-key",
            "safe": "untouched",
            "pages": [{"nested": ["keep", "Bearer opaque-cred-9876"]}]
        });
        scrubber.scrub_value(&mut value);
        assert_eq!(value["echo"], Value::Null);
        assert_eq!(value["wrapped"], Value::Null);
        assert_eq!(value["safe"], "untouched");
        assert!(value.get("opaque-cred-9876").is_none());
        assert_eq!(value["pages"][0]["nested"][0], "keep");
        assert_eq!(value["pages"][0]["nested"][1], Value::Null);
        assert_eq!(format!("{scrubber:?}"), "SecretScrubber([REDACTED])");
    }

    #[test]
    fn cross_origin_redirect_or_link_cannot_advance_a_write() {
        for follow in [
            Follow::Redirect(StatusCode::TEMPORARY_REDIRECT),
            Follow::Redirect(StatusCode::PERMANENT_REDIRECT),
            Follow::NextPage,
        ] {
            let mut request = pending(SideEffects::NonIdempotent);
            assert_eq!(
                request.advance(target("other.test"), follow),
                Err(HttpError::RedirectBlocked)
            );
            assert_eq!(request.target.host, "source.test");
        }
    }

    #[test]
    fn post_redirect_to_get_can_cross_origins_without_the_body() {
        let mut request = pending(SideEffects::NonIdempotent);
        request
            .advance(
                target("other.test"),
                Follow::Redirect(StatusCode::SEE_OTHER),
            )
            .unwrap();
        assert_eq!(request.method, Method::GET);
        assert!(request.body.is_none());
        assert!(request.headers.is_empty());
    }

    #[test]
    fn cross_origin_pagination_removes_body_and_sensitive_headers() {
        let mut request = pending(SideEffects::Idempotent);
        request
            .advance(target("source.test"), Follow::NextPage)
            .unwrap();
        assert!(request.body.is_some());
        assert!(request.headers.contains_key("x-api-key"));
        request
            .advance(target("other.test"), Follow::NextPage)
            .unwrap();
        assert!(request.body.is_none());
        assert!(!request.headers.contains_key(CONTENT_TYPE));
        assert!(!request.headers.contains_key("x-api-key"));
    }

    #[tokio::test(start_paused = true)]
    async fn hop_pool_enforces_ttl_and_per_org_and_global_bounds() {
        init_crypto_provider();
        let pool = HopClientPool::default();
        let client = reqwest::Client::new();
        let key = |org: &str, idx: u16| HopPoolKey {
            org_id: org.into(),
            host: format!("h{idx}.example.test"),
            pinned_addrs: vec![SocketAddr::from(([93, 184, 216, 34], 443 + idx))],
        };
        let t0 = Instant::now();
        for idx in 0..(MAX_POOLED_HOP_CLIENTS_PER_ORG as u16 + 4) {
            pool.insert(
                key("org-a", idx),
                client.clone(),
                t0 + Duration::from_millis(idx as u64),
            );
        }
        {
            let entries = pool.entries.lock().unwrap();
            assert_eq!(
                entries.keys().filter(|k| k.org_id == "org-a").count(),
                MAX_POOLED_HOP_CLIENTS_PER_ORG
            );
            assert!(!entries.contains_key(&key("org-a", 0)));
            assert!(entries.contains_key(&key("org-a", MAX_POOLED_HOP_CLIENTS_PER_ORG as u16 + 3)));
        }
        assert!(
            pool.lookup(
                &key("org-a", MAX_POOLED_HOP_CLIENTS_PER_ORG as u16 + 3),
                t0 + Duration::from_secs(10)
            )
            .is_some()
        );
        assert!(
            pool.lookup(
                &key("org-a", MAX_POOLED_HOP_CLIENTS_PER_ORG as u16 + 3),
                t0 + POOLED_HOP_CLIENT_TTL + Duration::from_secs(1)
            )
            .is_none()
        );
    }

    #[tokio::test]
    async fn hop_pool_reuses_keep_alive_per_org_and_isolates_tenants_and_dns_pins() {
        use axum::{Router, extract::ConnectInfo, routing::get};
        use std::collections::HashSet;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::net::TcpListener;

        struct SwitchDns(Arc<Mutex<Vec<SocketAddr>>>);
        #[async_trait]
        impl DnsResolver for SwitchDns {
            async fn resolve(&self, _host: &str, _port: u16) -> Result<Vec<SocketAddr>, HttpError> {
                Ok(self.0.lock().unwrap().clone())
            }
        }

        let peers_a = Arc::new(Mutex::new(HashSet::<SocketAddr>::new()));
        let peers_a_route = peers_a.clone();
        let hits_b = Arc::new(AtomicUsize::new(0));
        let hits_b_route = hits_b.clone();
        let (listener_a, listener_b) = {
            let mut pair = None;
            for _ in 0..16 {
                let a = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let port = a.local_addr().unwrap().port();
                if let Ok(b) =
                    TcpListener::bind(SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, port))).await
                {
                    pair = Some((a, b));
                    break;
                }
            }
            pair.expect("bind matching IPv4 and IPv6 loopback listeners")
        };
        let addr_a = listener_a.local_addr().unwrap();
        let addr_b = listener_b.local_addr().unwrap();
        let server_a = tokio::spawn(async move {
            let app = Router::new().route(
                "/ok",
                get(move |ConnectInfo(peer): ConnectInfo<SocketAddr>| {
                    let peers = peers_a_route.clone();
                    async move {
                        peers.lock().unwrap().insert(peer);
                        "ok"
                    }
                }),
            );
            axum::serve(
                listener_a,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let server_b = tokio::spawn(async move {
            let app = Router::new().route(
                "/ok",
                get(move || {
                    let hits = hits_b_route.clone();
                    async move {
                        hits.fetch_add(1, Ordering::Relaxed);
                        "ok-b"
                    }
                }),
            );
            axum::serve(listener_b, app).await.unwrap();
        });

        let dns_addrs = Arc::new(Mutex::new(vec![addr_a]));
        let cfg = HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [addr_a, addr_b].into(),
                ..SsrfPolicy::default()
            },
            ..HttpClientConfig::default()
        };
        let client = HttpClient::new(cfg)
            .unwrap()
            .with_dns_resolver(Arc::new(SwitchDns(dns_addrs.clone())));
        let url_a = format!("http://pool.example.test:{}/ok", addr_a.port());
        for _ in 0..8 {
            let resp = client
                .execute("org-a", HttpRequest::new(Method::GET, &url_a))
                .await
                .unwrap();
            assert_eq!(resp.status, StatusCode::OK);
        }
        assert_eq!(peers_a.lock().unwrap().len(), 1);

        let resp_other = client
            .execute("org-b", HttpRequest::new(Method::GET, &url_a))
            .await
            .unwrap();
        assert_eq!(resp_other.status, StatusCode::OK);
        assert_eq!(peers_a.lock().unwrap().len(), 2);

        *dns_addrs.lock().unwrap() = vec![addr_b];
        let resp_rotated = client
            .execute("org-a", HttpRequest::new(Method::GET, &url_a))
            .await
            .unwrap();
        assert_eq!(resp_rotated.body, Bytes::from_static(b"ok-b"));
        assert_eq!(hits_b.load(Ordering::Relaxed), 1);

        let ordered = HopPoolKey::from_target(
            "org-a",
            &ValidatedTarget {
                url: Url::parse("https://rr.example.test/").unwrap(),
                host: "rr.example.test".into(),
                port: 443,
                pinned_addrs: vec![
                    "93.184.216.35:443".parse().unwrap(),
                    "93.184.216.34:443".parse().unwrap(),
                    "93.184.216.35:443".parse().unwrap(),
                ],
            },
        );
        assert_eq!(
            ordered.pinned_addrs,
            vec![
                "93.184.216.35:443".parse().unwrap(),
                "93.184.216.34:443".parse().unwrap(),
            ]
        );

        server_a.abort();
        server_b.abort();
    }
}
