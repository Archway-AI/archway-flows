use std::{
    collections::BTreeMap,
    fmt,
    sync::{Arc, Once},
    time::Duration,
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

#[async_trait]
pub trait SecretResolver: Send + Sync {
    async fn resolve(&self, org_id: &str, secret_ref: &str) -> Result<SecretValue, HttpError>;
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
}

impl HttpRequest {
    pub fn new(method: Method, url: impl Into<String>) -> Self {
        Self {
            method,
            url: url.into(),
            headers: BTreeMap::new(),
            body: None,
            side_effects: None,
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

#[derive(Clone)]
pub struct HttpClient {
    tls: Arc<rustls::ClientConfig>,
    config: HttpClientConfig,
    dns: Arc<dyn DnsResolver>,
    secrets: Option<Arc<dyn SecretResolver>>,
}

struct PendingRequest {
    target: ValidatedTarget,
    method: Method,
    headers: HeaderMap,
    body: Option<Bytes>,
    side_effects: SideEffects,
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
        // Share the platform verifier, never a connection or TLS session across DNS pins.
        let mut tls =
            rustls::ClientConfig::with_platform_verifier().map_err(|_| HttpError::InvalidConfig)?;
        tls.resumption = rustls::client::Resumption::disabled();
        tls.alpn_protocols = vec![b"http/1.1".to_vec()];
        Ok(Self {
            tls: Arc::new(tls),
            config,
            dns: Arc::new(SystemDnsResolver),
            secrets: None,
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

    async fn header(&self, org_id: &str, spec: HeaderValueSpec) -> Result<HeaderValue, HttpError> {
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
                let secret = timeout(self.timeout(), resolver.resolve(org_id, &secret_ref))
                    .await
                    .map_err(|_| HttpError::Timeout)?
                    .map_err(|_| HttpError::SecretResolutionFailed)?;
                if secret.0.is_empty() {
                    return Err(HttpError::SecretResolutionFailed);
                }
                let mut text = prefix.unwrap_or_default();
                text.push_str(&secret.0);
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
        let target = self.target(&request.url).await?;
        let side_effects = request.effective_side_effects();
        let mut headers = HeaderMap::new();
        for (key, spec) in request.headers {
            let name =
                HeaderName::from_bytes(key.as_bytes()).map_err(|_| HttpError::InvalidConfig)?;
            if matches!(name, HOST | CONTENT_LENGTH | TRANSFER_ENCODING)
                || headers.contains_key(&name)
            {
                return Err(HttpError::InvalidConfig);
            }
            let value = self.header(org_id, spec).await?;
            headers
                .try_insert(name, value)
                .map_err(|_| HttpError::InvalidConfig)?;
        }
        Ok(PendingRequest {
            target,
            method: request.method,
            headers,
            body: request.body,
            side_effects,
        })
    }

    pub async fn execute(
        &self,
        org_id: &str,
        request: HttpRequest,
    ) -> Result<HttpResponse, HttpError> {
        self.execute_paginated(org_id, request, PaginationMode::None)
            .await?
            .pages
            .pop()
            .ok_or(HttpError::RequestFailed)
    }

    pub async fn execute_paginated(
        &self,
        org_id: &str,
        request: HttpRequest,
        mode: PaginationMode,
    ) -> Result<PaginatedResponse, HttpError> {
        let deadline = Instant::now()
            .checked_add(Duration::from_millis(self.config.max_total_ms))
            .ok_or(HttpError::InvalidConfig)?;
        timeout_at(deadline, self.paginate(org_id, request, mode, deadline))
            .await
            .map_err(|_| HttpError::Timeout)?
    }

    async fn paginate(
        &self,
        org_id: &str,
        request: HttpRequest,
        mode: PaginationMode,
        deadline: Instant,
    ) -> Result<PaginatedResponse, HttpError> {
        mode.validate()?;
        let mut pending = self.prepare(org_id, request).await?;
        let mut remaining = self.config.max_total_bytes;
        let mut pages = Vec::new();
        let truncated = loop {
            let page = self.page(&mut pending, &mut remaining, deadline).await?;
            let next = mode.next_url(&pending.target.url, &page)?;
            pages.push(page);
            let Some(next) = next else { break false };
            if pages.len() == self.config.max_pages {
                break true;
            }
            if remaining == 0 {
                return Err(HttpError::ResponseTooLarge);
            }
            pending.advance(self.target(next.as_str()).await?, Follow::NextPage)?;
        };
        Ok(PaginatedResponse {
            pages,
            truncated,
            total_bytes: self.config.max_total_bytes - remaining,
        })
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
            let target = &pending.target;
            // A fresh pool per hop prevents connections from outliving their DNS pins.
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .tls_backend_preconfigured((*self.tls).clone())
                .no_proxy()
                .timeout(self.timeout())
                .resolve_to_addrs(&target.host, &target.pinned_addrs)
                .build()?;
            let mut request = client
                .request(pending.method.clone(), target.url.clone())
                .headers(pending.headers.clone());
            if let Some(body) = &pending.body {
                request = request.body(body.clone());
            }
            if Instant::now() >= deadline {
                return Err(HttpError::Timeout);
            }
            let mut response = request.send().await?;
            let status = response.status();
            let limit = self.config.max_response_bytes.min(*remaining);
            let body = read_body(&mut response, limit).await?;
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

fn retry_delay(
    headers: &HeaderMap,
    cap: u64,
    deadline: Instant,
) -> Result<Option<Duration>, HttpError> {
    let Some(value) = headers
        .get(RETRY_AFTER)
        .and_then(|h| h.to_str().ok())
        .map(str::trim)
    else {
        return Ok(None);
    };
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return Ok(None);
    }
    let delay = Duration::from_secs(value.parse::<u64>().unwrap_or(u64::MAX));
    if delay >= deadline.saturating_duration_since(Instant::now()) {
        return Err(HttpError::Timeout);
    }
    Ok(Some(delay.min(Duration::from_secs(cap))))
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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
}

impl PaginationMode {
    fn validate(&self) -> Result<(), HttpError> {
        if let Self::JsonCursor {
            cursor_path,
            query_param,
        } = self
            && (query_param.trim().is_empty()
                || cursor_path
                    .split('.')
                    .any(|key| matches!(key, "" | "__proto__" | "constructor" | "prototype")))
        {
            return Err(HttpError::InvalidConfig);
        }
        Ok(())
    }

    fn next_url(&self, url: &Url, response: &HttpResponse) -> Result<Option<Url>, HttpError> {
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
                let cursor = cursor_path
                    .split('.')
                    .try_fold(&body, |node, key| node.get(key));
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
            target: target("source.test"),
            method: Method::POST,
            headers,
            body: Some(Bytes::from_static(b"private")),
            side_effects,
        }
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
}
