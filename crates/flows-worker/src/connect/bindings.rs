use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    net::IpAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use flows_http::{
    HttpError, SecretResolver,
    ssrf::{is_blocked_hostname, is_private_ip},
};
use reqwest::{StatusCode, Url};
use serde::Deserialize;
use tokio::time::Instant;

use super::{ConnectEndpoint, ConnectError};
use crate::control_plane::{sign_internal_request, unix_secs_now};

pub const DEFAULT_BINDING_TTL: Duration = Duration::from_secs(60);
pub const MAX_CACHED_ORGS: usize = 1024;
const MAX_BINDINGS_PER_ORG: usize = 64;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;
const MAX_TOKEN_BYTES: usize = 4096;
const FETCH_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_FETCH_ATTEMPTS: usize = 3;
pub const DEFAULT_NEGATIVE_TTL: Duration = Duration::from_secs(5);
pub const BINDING_RESOLVE_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BindingsResponse {
    #[serde(default)]
    org_id: Option<String>,
    bindings: Vec<RemoteBinding>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteBinding {
    profile_slug: String,
    url: String,
    #[serde(default)]
    auth_kind: Option<String>,
    #[serde(default)]
    credential_ref: Option<String>,
    #[serde(default, alias = "bearer")]
    token: Option<String>,
    #[serde(default = "default_enabled")]
    enabled: bool,
}

fn default_enabled() -> bool {
    true
}

fn valid_token(token: &str) -> bool {
    !token.trim().is_empty()
        && token.len() <= MAX_TOKEN_BYTES
        && !token.chars().any(|c| c.is_control())
}

#[derive(Clone)]
enum ResolvedBinding {
    Ready(ConnectEndpoint),
    TransientError { at: Instant },
}

type OrgBindings = BTreeMap<String, ResolvedBinding>;

struct CachedOrg {
    fetched: Instant,
    bindings: OrgBindings,
}

#[derive(Default)]
struct State {
    cache: HashMap<String, CachedOrg>,
    failures: HashMap<String, Instant>,
    generations: HashMap<String, u64>,
    flights: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
}

pub struct ConnectBindingStore {
    http: Option<reqwest::Client>,
    api_url: String,
    secret: String,
    ttl: Duration,
    negative_ttl: Duration,
    resolve_timeout: Duration,
    allow_loopback: bool,
    secret_resolver: Option<Arc<dyn SecretResolver>>,
    state: Mutex<State>,
}

impl fmt::Debug for ConnectBindingStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ConnectBindingStore")
            .finish_non_exhaustive()
    }
}

impl ConnectBindingStore {
    pub fn new(api_url: &str, internal_secret: &str) -> Self {
        crate::init_crypto_provider();
        Self {
            http: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .connect_timeout(FETCH_TIMEOUT)
                .timeout(FETCH_TIMEOUT)
                .build()
                .ok(),
            api_url: api_url.trim_end_matches('/').to_owned(),
            secret: internal_secret.to_owned(),
            ttl: DEFAULT_BINDING_TTL,
            negative_ttl: DEFAULT_NEGATIVE_TTL,
            resolve_timeout: BINDING_RESOLVE_TIMEOUT,
            allow_loopback: false,
            secret_resolver: None,
            state: Mutex::default(),
        }
    }

    pub fn with_ttl(mut self, ttl: Duration) -> Self {
        self.ttl = ttl;
        self
    }

    pub fn allow_loopback_endpoints(mut self, allow: bool) -> Self {
        self.allow_loopback = allow;
        self
    }

    pub fn with_secret_resolver(mut self, resolver: Arc<dyn SecretResolver>) -> Self {
        self.secret_resolver = Some(resolver);
        self
    }

    pub fn with_negative_ttl(mut self, ttl: Duration) -> Self {
        self.negative_ttl = ttl;
        self
    }

    pub fn with_resolve_timeout(mut self, timeout: Duration) -> Self {
        self.resolve_timeout = timeout;
        self
    }

    pub fn invalidate(&self, org_id: &str) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.failures.remove(org_id);
        if state.flights.contains_key(org_id) {
            *state.generations.entry(org_id.to_owned()).or_default() += 1;
        }
        state.cache.remove(org_id).is_some()
    }

    pub async fn resolve(
        &self,
        org_id: &str,
        profile_slug: &str,
    ) -> Result<Option<ConnectEndpoint>, ConnectError> {
        if let Some(settled) = self.settled(org_id, profile_slug) {
            return Self::endpoint_for(settled, profile_slug);
        }
        let gate = self.enter_flight(org_id);
        let result = self.resolve_in_flight(org_id, profile_slug, &gate).await;
        self.leave_flight(org_id, gate);
        Self::endpoint_for(result, profile_slug)
    }

    fn endpoint_for(
        settled: Result<OrgBindings, ConnectError>,
        profile_slug: &str,
    ) -> Result<Option<ConnectEndpoint>, ConnectError> {
        match settled?.get(profile_slug) {
            Some(ResolvedBinding::Ready(endpoint)) => Ok(Some(endpoint.clone())),
            Some(ResolvedBinding::TransientError { .. }) => Err(ConnectError::Transport),
            None => Ok(None),
        }
    }

    async fn resolve_in_flight(
        &self,
        org_id: &str,
        profile_slug: &str,
        gate: &Arc<tokio::sync::Mutex<()>>,
    ) -> Result<OrgBindings, ConnectError> {
        let _turn = gate.lock().await;
        for _ in 0..MAX_FETCH_ATTEMPTS {
            if let Some(settled) = self.settled(org_id, profile_slug) {
                return settled;
            }
            let generation = self.generation(org_id);
            match self.fetch(org_id).await {
                Ok(bindings) => {
                    if self.store_if_current(org_id, generation, &bindings) {
                        return Ok(bindings);
                    }
                }
                Err(error) => {
                    if let Some(cached) = self.refresh_transient(org_id, profile_slug) {
                        return Ok(cached);
                    }
                    self.record_failure(org_id);
                    return Err(error);
                }
            }
        }
        Err(ConnectError::Transport)
    }

    fn settled(
        &self,
        org_id: &str,
        profile_slug: &str,
    ) -> Option<Result<OrgBindings, ConnectError>> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match state.cache.get(org_id) {
            Some(entry) if entry.fetched.elapsed() < self.ttl => {
                let stale = matches!(
                    entry.bindings.get(profile_slug),
                    Some(ResolvedBinding::TransientError { at }) if at.elapsed() >= self.negative_ttl
                );
                return (!stale).then(|| Ok(entry.bindings.clone()));
            }
            Some(_) => {
                state.cache.remove(org_id);
            }
            None => {}
        }
        match state.failures.get(org_id) {
            Some(failed) if failed.elapsed() < self.negative_ttl => {
                Some(Err(ConnectError::Transport))
            }
            Some(_) => {
                state.failures.remove(org_id);
                None
            }
            None => None,
        }
    }

    fn enter_flight(&self, org_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        state.flights.entry(org_id.to_owned()).or_default().clone()
    }

    fn leave_flight(&self, org_id: &str, gate: Arc<tokio::sync::Mutex<()>>) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if Arc::strong_count(&gate) <= 2 {
            state.flights.remove(org_id);
            state.generations.remove(org_id);
        }
    }

    fn generation(&self, org_id: &str) -> u64 {
        self.state
            .lock()
            .unwrap()
            .generations
            .get(org_id)
            .copied()
            .unwrap_or_default()
    }

    fn store_if_current(&self, org_id: &str, generation: u64, bindings: &OrgBindings) -> bool {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let current = state.generations.get(org_id).copied().unwrap_or_default();
        if current != generation {
            return false;
        }
        state.failures.remove(org_id);
        Self::insert(&mut state.cache, org_id, bindings.clone());
        true
    }

    fn refresh_transient(&self, org_id: &str, profile_slug: &str) -> Option<OrgBindings> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let entry = state
            .cache
            .get_mut(org_id)
            .filter(|entry| entry.fetched.elapsed() < self.ttl)?;
        if let Some(ResolvedBinding::TransientError { at }) = entry.bindings.get_mut(profile_slug) {
            *at = Instant::now();
        }
        Some(entry.bindings.clone())
    }

    fn record_failure(&self, org_id: &str) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let negative_ttl = self.negative_ttl;
        state
            .failures
            .retain(|_, failed| failed.elapsed() < negative_ttl);
        if state.failures.len() >= MAX_CACHED_ORGS
            && !state.failures.contains_key(org_id)
            && let Some(oldest) = state
                .failures
                .iter()
                .min_by_key(|(_, failed)| **failed)
                .map(|(org, _)| org.clone())
        {
            state.failures.remove(&oldest);
        }
        state.failures.insert(org_id.to_owned(), Instant::now());
    }

    #[cfg(test)]
    pub(crate) fn store(&self, org_id: &str, bindings: BTreeMap<String, ConnectEndpoint>) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let ready = bindings
            .into_iter()
            .map(|(profile, endpoint)| (profile, ResolvedBinding::Ready(endpoint)))
            .collect();
        Self::insert(&mut state.cache, org_id, ready);
    }

    fn insert(cache: &mut HashMap<String, CachedOrg>, org_id: &str, bindings: OrgBindings) {
        if cache.len() >= MAX_CACHED_ORGS
            && !cache.contains_key(org_id)
            && let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, entry)| entry.fetched)
                .map(|(org, _)| org.clone())
        {
            cache.remove(&oldest);
        }
        cache.insert(
            org_id.to_owned(),
            CachedOrg {
                fetched: Instant::now(),
                bindings,
            },
        );
    }

    async fn fetch(&self, org_id: &str) -> Result<OrgBindings, ConnectError> {
        let http = self.http.as_ref().ok_or(ConnectError::Transport)?;
        let path = format!("/v1/internal/connect-bindings/{org_id}");
        let signature = sign_internal_request(&self.secret, "GET", &path, &[], unix_secs_now());
        if signature.is_empty() {
            return Err(ConnectError::Transport);
        }
        let mut response = http
            .get(format!("{}{path}", self.api_url))
            .header("x-archway-internal-signature", signature)
            .header("x-archway-org-id", org_id)
            .send()
            .await
            .map_err(|_| ConnectError::Transport)?;
        match response.status() {
            StatusCode::OK => {}
            _ => return Err(ConnectError::Transport),
        }
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| ConnectError::Transport)?
        {
            if chunk.len() > MAX_RESPONSE_BYTES.saturating_sub(body.len()) {
                return Err(ConnectError::Transport);
            }
            body.extend_from_slice(&chunk);
        }
        let parsed: BindingsResponse =
            serde_json::from_slice(&body).map_err(|_| ConnectError::Transport)?;
        if parsed.org_id.as_deref().is_some_and(|org| org != org_id)
            || parsed.bindings.len() > MAX_BINDINGS_PER_ORG
        {
            return Err(ConnectError::Transport);
        }
        let resolved = futures::future::join_all(
            parsed
                .bindings
                .into_iter()
                .filter(|binding| binding.enabled && valid_profile(&binding.profile_slug))
                .map(|binding| self.resolve_binding(org_id, binding)),
        )
        .await;
        let stored_at = Instant::now();
        Ok(resolved
            .into_iter()
            .flatten()
            .map(|(profile, outcome)| {
                let resolved = match outcome {
                    Ok(endpoint) => ResolvedBinding::Ready(endpoint),
                    Err(_) => ResolvedBinding::TransientError { at: stored_at },
                };
                (profile, resolved)
            })
            .collect())
    }

    async fn resolve_binding(
        &self,
        org_id: &str,
        binding: RemoteBinding,
    ) -> Option<(String, Result<ConnectEndpoint, ConnectError>)> {
        let outcome = tokio::time::timeout(
            self.resolve_timeout,
            self.binding_endpoint(org_id, &binding),
        )
        .await
        .unwrap_or(Some(Err(ConnectError::Transport)))?;
        Some((binding.profile_slug, outcome))
    }

    async fn binding_endpoint(
        &self,
        org_id: &str,
        binding: &RemoteBinding,
    ) -> Option<Result<ConnectEndpoint, ConnectError>> {
        match self.safe_endpoint(&binding.url).await {
            Ok(true) => {}
            Ok(false) => return None,
            Err(error) => return Some(Err(error)),
        }
        self.bearer_for(org_id, binding)
            .await
            .transpose()
            .map(|bearer| {
                bearer.map(|bearer| ConnectEndpoint {
                    url: binding.url.clone(),
                    bearer,
                })
            })
    }

    async fn bearer_for(
        &self,
        org_id: &str,
        binding: &RemoteBinding,
    ) -> Result<Option<String>, ConnectError> {
        if let Some(token) = binding.token.as_deref() {
            return Ok(valid_token(token).then(|| token.to_owned()));
        }
        let prefix = format!("connect:{}/", binding.profile_slug);
        let secret_ref = match binding.credential_ref.as_deref() {
            Some(reference) if reference.starts_with(&prefix) => reference.to_owned(),
            Some(_) => return Ok(None),
            None if matches!(
                binding.auth_kind.as_deref(),
                Some("console_oauth" | "connect_managed")
            ) =>
            {
                format!("{prefix}access_token")
            }
            None => return Ok(None),
        };
        let Some(host) = Url::parse(&binding.url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
        else {
            return Ok(None);
        };
        let Some(resolver) = self.secret_resolver.as_ref() else {
            return Ok(None);
        };
        match resolver.resolve_for_host(org_id, &secret_ref, &host).await {
            Ok(value) => {
                let token = value.expose().to_owned();
                Ok(valid_token(&token).then_some(token))
            }
            Err(HttpError::SecretResolutionUnavailable) => Err(ConnectError::Transport),
            Err(_) => Ok(None),
        }
    }

    async fn safe_endpoint(&self, raw: &str) -> Result<bool, ConnectError> {
        let Ok(url) = Url::parse(raw) else {
            return Ok(false);
        };
        if !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Ok(false);
        }
        let Some(host) = url.host_str() else {
            return Ok(false);
        };
        let loopback = is_loopback_host(host);
        if self.allow_loopback && loopback {
            return Ok(matches!(url.scheme(), "http" | "https"));
        }
        if url.scheme() != "https" || is_blocked_hostname(host) {
            return Ok(false);
        }
        let Some(port) = url.port_or_known_default() else {
            return Ok(false);
        };
        if host.parse::<IpAddr>().is_ok() || host.starts_with('[') {
            return Ok(true);
        }
        let addrs: Vec<_> = tokio::net::lookup_host((host, port))
            .await
            .map_err(|_| ConnectError::Transport)?
            .collect();
        Ok(!addrs.is_empty() && addrs.iter().all(|addr| !is_private_ip(addr.ip())))
    }
}

pub(crate) fn valid_profile(slug: &str) -> bool {
    (2..=63).contains(&slug.len())
        && slug.starts_with(|c: char| c.is_ascii_lowercase())
        && slug
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-_".contains(&b))
}

fn is_loopback_host(host: &str) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    host == "localhost" || bare.parse::<IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        connect::ConnectEndpointResolver,
        control_plane::{unix_secs_now, verify_internal_signature},
    };
    use axum::{Json, Router, extract::State, http::HeaderMap, routing::get};
    use serde_json::{Value, json};
    use std::sync::atomic::{AtomicBool, AtomicU16, AtomicUsize, Ordering};

    struct Api {
        url: String,
        hits: Arc<AtomicUsize>,
        body: Arc<Mutex<Value>>,
        status: Arc<AtomicU16>,
        hold_first: Arc<AtomicBool>,
        release: Arc<tokio::sync::Notify>,
    }

    async fn api(initial: Value) -> Api {
        #[derive(Clone)]
        struct Shared {
            hits: Arc<AtomicUsize>,
            body: Arc<Mutex<Value>>,
            status: Arc<AtomicU16>,
            hold_first: Arc<AtomicBool>,
            release: Arc<tokio::sync::Notify>,
        }
        let shared = Shared {
            hits: Arc::default(),
            body: Arc::new(Mutex::new(initial)),
            status: Arc::new(AtomicU16::new(200)),
            hold_first: Arc::default(),
            release: Arc::default(),
        };
        let app = Router::new()
            .route(
                "/v1/internal/connect-bindings/{org}",
                get(
                    |State(state): State<Shared>,
                     axum::extract::Path(org): axum::extract::Path<String>,
                     headers: HeaderMap| async move {
                        state.hits.fetch_add(1, Ordering::SeqCst);
                        let signature = headers
                            .get("x-archway-internal-signature")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or_default();
                        let path = format!("/v1/internal/connect-bindings/{org}");
                        if !verify_internal_signature(
                            "secret",
                            "GET",
                            &path,
                            &[],
                            signature,
                            unix_secs_now(),
                        ) || headers
                            .get("x-archway-org-id")
                            .and_then(|v| v.to_str().ok())
                            != Some(org.as_str())
                        {
                            return (axum::http::StatusCode::UNAUTHORIZED, Json(json!({})));
                        }
                        let mut body = state.body.lock().unwrap().clone();
                        if body.get(&org).is_some() {
                            body = body[&org].clone();
                        }
                        if state.hold_first.swap(false, Ordering::SeqCst) {
                            state.release.notified().await;
                        }
                        let status =
                            axum::http::StatusCode::from_u16(state.status.load(Ordering::SeqCst))
                                .unwrap();
                        (status, Json(body))
                    },
                ),
            )
            .with_state(shared.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        Api {
            url,
            hits: shared.hits,
            body: shared.body,
            status: shared.status,
            hold_first: shared.hold_first,
            release: shared.release,
        }
    }

    fn binding(profile: &str, url: &str, token: &str) -> Value {
        json!({"profileSlug": profile, "url": url, "token": token})
    }

    fn store(api: &Api) -> ConnectBindingStore {
        ConnectBindingStore::new(&api.url, "secret").allow_loopback_endpoints(true)
    }

    struct StubSecrets {
        calls: Mutex<Vec<(String, String, String)>>,
    }

    #[async_trait::async_trait]
    impl SecretResolver for StubSecrets {
        async fn resolve_for_host(
            &self,
            org_id: &str,
            secret_ref: &str,
            target_host: &str,
        ) -> Result<flows_http::SecretValue, flows_http::HttpError> {
            self.calls.lock().unwrap().push((
                org_id.to_owned(),
                secret_ref.to_owned(),
                target_host.to_owned(),
            ));
            match secret_ref {
                "connect:stripe/api_token" => Ok(flows_http::SecretValue::new("stripe-token")),
                "connect:shopify/access_token" => Ok(flows_http::SecretValue::new("oauth-token")),
                "connect:blank/api_token" => Ok(flows_http::SecretValue::new("")),
                "connect:ctrl/api_token" => Ok(flows_http::SecretValue::new("a\nb")),
                _ => Err(flows_http::HttpError::SecretResolutionFailed),
            }
        }
    }

    fn wave4b_binding(profile: &str, kind: &str, reference: Option<&str>, enabled: bool) -> Value {
        let mut value = json!({
            "profileSlug": profile,
            "displayName": profile,
            "url": "http://127.0.0.1:9/mcp",
            "authKind": kind,
            "enabled": enabled,
            "status": "connected",
        });
        if let Some(reference) = reference {
            value["credentialRef"] = json!(reference);
        }
        value
    }

    #[tokio::test]
    async fn wave4b_contract_resolves_credential_refs_through_the_secret_resolver() {
        let api = api(json!({
            "ok": true,
            "orgId": "org_acme",
            "bindings": [
                {
                    "profileSlug": "stripe",
                    "displayName": "Stripe",
                    "url": "http://127.0.0.1:9/mcp",
                    "authKind": "header_ref",
                    "credentialRef": "connect:stripe/api_token",
                    "enabled": true,
                    "status": "connected"
                },
                wave4b_binding("crossed", "header_ref", Some("connect:other/api_token"), true),
                wave4b_binding("disabled", "header_ref", Some("connect:disabled/api_token"), false),
                wave4b_binding("shopify", "console_oauth", None, true),
                wave4b_binding("managed", "connect_managed", None, true),
                wave4b_binding("manual", "header_ref", None, true),
                wave4b_binding("blank", "header_ref", Some("connect:blank/api_token"), true),
                wave4b_binding("ctrl", "header_ref", Some("connect:ctrl/api_token"), true),
                wave4b_binding("missing", "header_ref", Some("connect:missing/api_token"), true),
            ]
        }))
        .await;
        let secrets = Arc::new(StubSecrets {
            calls: Mutex::default(),
        });
        let store = store(&api).with_secret_resolver(secrets.clone());
        let stripe = store.resolve("org_acme", "stripe").await.unwrap().unwrap();
        assert_eq!(stripe.bearer, "stripe-token");
        assert_eq!(stripe.url, "http://127.0.0.1:9/mcp");
        assert!(
            store
                .resolve("org_acme", "crossed")
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .resolve("org_acme", "disabled")
                .await
                .unwrap()
                .is_none()
        );
        let oauth = store.resolve("org_acme", "shopify").await.unwrap();
        assert_eq!(oauth.unwrap().bearer, "oauth-token");
        for skipped in ["managed", "manual", "blank", "ctrl", "missing"] {
            assert!(
                store.resolve("org_acme", skipped).await.unwrap().is_none(),
                "{skipped}"
            );
        }
        let calls = secrets.calls.lock().unwrap().clone();
        assert!(
            calls
                .iter()
                .all(|(org, _, host)| org == "org_acme" && host == "127.0.0.1")
        );
        let refs: Vec<&str> = calls.iter().map(|(_, r, _)| r.as_str()).collect();
        assert!(refs.contains(&"connect:stripe/api_token"));
        assert!(refs.contains(&"connect:shopify/access_token"));
        assert!(refs.contains(&"connect:managed/access_token"));
        assert!(!refs.contains(&"connect:other/api_token"));
        assert!(!refs.contains(&"connect:disabled/api_token"));
        assert_eq!(api.hits.load(Ordering::SeqCst), 1);
    }

    struct FlakySecrets {
        unavailable: AtomicBool,
    }

    #[async_trait::async_trait]
    impl SecretResolver for FlakySecrets {
        async fn resolve_for_host(
            &self,
            _org_id: &str,
            _secret_ref: &str,
            _target_host: &str,
        ) -> Result<flows_http::SecretValue, flows_http::HttpError> {
            if self.unavailable.load(Ordering::SeqCst) {
                Err(flows_http::HttpError::SecretResolutionUnavailable)
            } else {
                Ok(flows_http::SecretValue::new("stripe-token"))
            }
        }
    }

    #[tokio::test]
    async fn transient_secret_broker_failure_is_a_short_lived_transport_error() {
        let api = api(json!({"bindings":[
            wave4b_binding("stripe", "header_ref", Some("connect:stripe/api_token"), true),
        ]}))
        .await;
        let secrets = Arc::new(FlakySecrets {
            unavailable: AtomicBool::new(true),
        });
        let store = store(&api)
            .with_secret_resolver(secrets.clone())
            .with_negative_ttl(Duration::from_millis(60));
        let error = store.resolve("org_acme", "stripe").await.unwrap_err();
        assert_eq!(error.code(), ConnectError::Transport.code());
        assert!(matches!(
            store.state.lock().unwrap().cache["org_acme"].bindings["stripe"],
            ResolvedBinding::TransientError { .. }
        ));
        secrets.unavailable.store(false, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let endpoint = store.resolve("org_acme", "stripe").await.unwrap().unwrap();
        assert_eq!(endpoint.bearer, "stripe-token");
        assert_eq!(api.hits.load(Ordering::SeqCst), 2);
    }

    struct SelectiveSecrets {
        failing: Mutex<Vec<String>>,
    }

    #[async_trait::async_trait]
    impl SecretResolver for SelectiveSecrets {
        async fn resolve_for_host(
            &self,
            _org_id: &str,
            secret_ref: &str,
            _target_host: &str,
        ) -> Result<flows_http::SecretValue, flows_http::HttpError> {
            if self.failing.lock().unwrap().iter().any(|r| r == secret_ref) {
                Err(flows_http::HttpError::SecretResolutionUnavailable)
            } else {
                Ok(flows_http::SecretValue::new("tok"))
            }
        }
    }

    #[tokio::test]
    async fn a_broker_failure_for_one_profile_does_not_break_healthy_profiles() {
        let api = api(json!({"bindings":[
            wave4b_binding("stripe", "header_ref", Some("connect:stripe/api_token"), true),
            wave4b_binding("hubspot", "header_ref", Some("connect:hubspot/api_token"), true),
        ]}))
        .await;
        let secrets = Arc::new(SelectiveSecrets {
            failing: Mutex::new(vec!["connect:hubspot/api_token".to_owned()]),
        });
        let store = store(&api)
            .with_secret_resolver(secrets.clone())
            .with_negative_ttl(Duration::from_millis(60));
        assert_eq!(
            store
                .resolve("org", "stripe")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "tok"
        );
        assert_eq!(
            store.resolve("org", "hubspot").await.unwrap_err().code(),
            ConnectError::Transport.code()
        );
        assert_eq!(
            store.resolve("org", "hubspot").await.unwrap_err().code(),
            ConnectError::Transport.code()
        );
        assert_eq!(api.hits.load(Ordering::SeqCst), 1);
        secrets.failing.lock().unwrap().clear();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            store
                .resolve("org", "hubspot")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "tok"
        );
        assert_eq!(api.hits.load(Ordering::SeqCst), 2);
        assert!(store.resolve("org", "stripe").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn a_dead_host_for_one_profile_does_not_break_healthy_profiles() {
        let api = api(json!({"bindings":[
            binding("stripe", "https://93.184.216.34/mcp", "good"),
            binding("hubspot", "https://dead-host.invalid/mcp", "bad"),
        ]}))
        .await;
        let store = ConnectBindingStore::new(&api.url, "secret")
            .with_negative_ttl(Duration::from_millis(60));
        assert_eq!(
            store
                .resolve("org", "stripe")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "good"
        );
        assert_eq!(
            store.resolve("org", "hubspot").await.unwrap_err().code(),
            ConnectError::Transport.code()
        );
        assert_eq!(api.hits.load(Ordering::SeqCst), 1);
        *api.body.lock().unwrap() = json!({"bindings":[
            binding("stripe", "https://93.184.216.34/mcp", "good"),
            binding("hubspot", "https://93.184.216.35/mcp", "fixed"),
        ]});
        assert!(store.resolve("org", "hubspot").await.is_err());
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert_eq!(
            store
                .resolve("org", "hubspot")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "fixed"
        );
        assert_eq!(
            store
                .resolve("org", "stripe")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "good"
        );
        assert_eq!(api.hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_failed_profile_refetch_keeps_healthy_bindings_cached() {
        let api = api(json!({"bindings":[
            wave4b_binding("stripe", "header_ref", Some("connect:stripe/api_token"), true),
            wave4b_binding("hubspot", "header_ref", Some("connect:hubspot/api_token"), true),
        ]}))
        .await;
        let secrets = Arc::new(SelectiveSecrets {
            failing: Mutex::new(vec!["connect:hubspot/api_token".to_owned()]),
        });
        let store = Arc::new(
            store(&api)
                .with_secret_resolver(secrets)
                .with_negative_ttl(Duration::from_millis(60)),
        );
        assert!(store.resolve("org", "stripe").await.unwrap().is_some());
        assert!(store.resolve("org", "hubspot").await.is_err());
        assert_eq!(api.hits.load(Ordering::SeqCst), 1);
        tokio::time::sleep(Duration::from_millis(100)).await;
        api.status.store(500, Ordering::SeqCst);
        api.hold_first.store(true, Ordering::SeqCst);
        let refetch = {
            let store = store.clone();
            tokio::spawn(async move { store.resolve("org", "hubspot").await })
        };
        while api.hits.load(Ordering::SeqCst) < 2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(
            store
                .resolve("org", "stripe")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "tok"
        );
        api.release.notify_one();
        assert_eq!(
            refetch.await.unwrap().unwrap_err().code(),
            ConnectError::Transport.code()
        );
        assert_eq!(
            store
                .resolve("org", "stripe")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "tok"
        );
        assert!(store.resolve("org", "hubspot").await.is_err());
        assert_eq!(api.hits.load(Ordering::SeqCst), 2);
        assert!(store.state.lock().unwrap().failures.is_empty());
    }

    struct HangingSecrets;

    #[async_trait::async_trait]
    impl SecretResolver for HangingSecrets {
        async fn resolve_for_host(
            &self,
            _org_id: &str,
            _secret_ref: &str,
            _target_host: &str,
        ) -> Result<flows_http::SecretValue, flows_http::HttpError> {
            std::future::pending().await
        }
    }

    #[tokio::test]
    async fn hung_bindings_resolve_concurrently_and_share_one_negative_window() {
        let api = api(json!({"bindings":[
            wave4b_binding("stripe", "header_ref", Some("connect:stripe/api_token"), true),
            wave4b_binding("hubspot", "header_ref", Some("connect:hubspot/api_token"), true),
        ]}))
        .await;
        let timeout = Duration::from_millis(300);
        let store = store(&api)
            .with_secret_resolver(Arc::new(HangingSecrets))
            .with_resolve_timeout(timeout)
            .with_negative_ttl(Duration::from_millis(250));
        let started = Instant::now();
        assert!(store.resolve("org", "stripe").await.is_err());
        assert!(started.elapsed() < timeout * 2);
        let stamps: Vec<Instant> = store.state.lock().unwrap().cache["org"]
            .bindings
            .values()
            .map(|binding| match binding {
                ResolvedBinding::TransientError { at } => *at,
                ResolvedBinding::Ready(_) => panic!("expected a transient error"),
            })
            .collect();
        assert_eq!(stamps.len(), 2);
        assert_eq!(stamps[0], stamps[1]);
        assert!(stamps[0] >= started + timeout);
        assert!(store.resolve("org", "hubspot").await.is_err());
        assert_eq!(api.hits.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn credential_refs_without_a_secret_resolver_are_skipped() {
        let api = api(json!({"bindings":[
            wave4b_binding("stripe", "header_ref", Some("connect:stripe/api_token"), true),
        ]}))
        .await;
        let store = store(&api);
        assert!(store.resolve("shop", "stripe").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn fetches_signed_per_org_and_serves_the_cache_until_expiry() {
        let api =
            api(json!({"bindings":[binding("primary","http://127.0.0.1:9/mcp","tok")]})).await;
        let store = store(&api).with_ttl(Duration::from_millis(80));
        let first = store.resolve("shop", "primary").await.unwrap().unwrap();
        assert_eq!(first.bearer, "tok");
        assert_eq!(first.url, "http://127.0.0.1:9/mcp");
        store.resolve("shop", "primary").await.unwrap();
        assert!(store.resolve("shop", "missing").await.unwrap().is_none());
        assert_eq!(api.hits.load(Ordering::SeqCst), 1);
        tokio::time::sleep(Duration::from_millis(120)).await;
        store.resolve("shop", "primary").await.unwrap();
        assert_eq!(api.hits.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn invalidation_applies_updates_without_waiting_for_the_ttl() {
        let api = api(json!({"bindings":[binding("primary","http://127.0.0.1:9/a","one")]})).await;
        let store = store(&api);
        assert_eq!(
            store
                .resolve("shop", "primary")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "one"
        );
        *api.body.lock().unwrap() =
            json!({"bindings":[binding("primary","http://127.0.0.1:9/a","two")]});
        assert_eq!(
            store
                .resolve("shop", "primary")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "one"
        );
        assert!(store.invalidate("shop"));
        assert!(!store.invalidate("shop"));
        assert_eq!(
            store
                .resolve("shop", "primary")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "two"
        );
        *api.body.lock().unwrap() = json!({"bindings":[]});
        store.invalidate("shop");
        assert!(store.resolve("shop", "primary").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn orgs_are_isolated_and_a_mismatched_org_payload_is_rejected() {
        let api = api(json!({
            "org-a": {"orgId":"org-a","bindings":[binding("primary","http://127.0.0.1:9/a","a")]},
            "org-b": {"orgId":"org-a","bindings":[binding("primary","http://127.0.0.1:9/b","b")]},
        }))
        .await;
        let store = store(&api);
        assert_eq!(
            store
                .resolve("org-a", "primary")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "a"
        );
        let error = store.resolve("org-b", "primary").await.unwrap_err();
        assert_eq!(error.code(), "CONNECT_TRANSPORT");
        assert!(store.resolve("org-c", "primary").await.is_err());
    }

    #[tokio::test]
    async fn unsafe_or_malformed_dynamic_endpoints_are_dropped() {
        let api = api(json!({"bindings":[
            binding("metadata","https://169.254.169.254/mcp","t"),
            binding("private","https://10.0.0.5/mcp","t"),
            binding("localhost","https://localhost/mcp","t"),
            binding("plain","http://example.com/mcp","t"),
            binding("userinfo","https://user:pw@example.com/mcp","t"),
            binding("query","https://example.com/mcp?k=v","t"),
            binding("blank","https://93.184.216.34/mcp","  "),
            binding("Bad_Slug","https://93.184.216.34/mcp","t"),
            binding("public","https://93.184.216.34/mcp","t"),
        ]}))
        .await;
        let store = ConnectBindingStore::new(&api.url, "secret");
        for profile in [
            "metadata",
            "private",
            "localhost",
            "plain",
            "userinfo",
            "query",
            "blank",
        ] {
            assert!(
                store.resolve("shop", profile).await.unwrap().is_none(),
                "{profile}"
            );
        }
        assert!(store.resolve("shop", "public").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn loopback_endpoints_need_the_dev_override() {
        let api = api(json!({"bindings":[binding("primary","http://127.0.0.1:9/mcp","t")]})).await;
        let strict = ConnectBindingStore::new(&api.url, "secret");
        assert!(strict.resolve("shop", "primary").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn control_plane_failures_and_bad_signatures_surface_as_transport_errors() {
        let api = api(json!({"bindings":[]})).await;
        let wrong = ConnectBindingStore::new(&api.url, "other-secret");
        assert_eq!(
            wrong.resolve("shop", "primary").await.unwrap_err().code(),
            "CONNECT_TRANSPORT"
        );
        let down = ConnectBindingStore::new("http://127.0.0.1:1", "secret");
        assert!(down.resolve("shop", "primary").await.is_err());
    }

    #[tokio::test]
    async fn cache_is_bounded_by_org_count() {
        let api = api(json!({"bindings":[]})).await;
        let store = store(&api);
        for n in 0..MAX_CACHED_ORGS + 5 {
            store.resolve(&format!("org-{n}"), "primary").await.unwrap();
        }
        assert_eq!(store.state.lock().unwrap().cache.len(), MAX_CACHED_ORGS);
    }

    #[tokio::test]
    async fn not_found_is_a_transport_error_and_never_cached_as_empty() {
        let api = api(json!({"bindings":[binding("primary","http://127.0.0.1:9/a","one")]})).await;
        api.status.store(404, Ordering::SeqCst);
        let store = store(&api).with_negative_ttl(Duration::from_millis(40));
        let error = store.resolve("shop", "primary").await.unwrap_err();
        assert_eq!(error.code(), "CONNECT_TRANSPORT");
        api.status.store(200, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            store
                .resolve("shop", "primary")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "one"
        );
    }

    #[tokio::test]
    async fn failures_are_negatively_cached_briefly() {
        let api = api(json!({"bindings":[binding("primary","http://127.0.0.1:9/a","one")]})).await;
        api.status.store(500, Ordering::SeqCst);
        let store = store(&api).with_negative_ttl(Duration::from_millis(60));
        for _ in 0..4 {
            assert!(store.resolve("shop", "primary").await.is_err());
        }
        assert_eq!(api.hits.load(Ordering::SeqCst), 1);
        assert!(store.resolve("other", "primary").await.is_err());
        assert_eq!(api.hits.load(Ordering::SeqCst), 2);
        api.status.store(200, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(store.resolve("shop", "primary").await.unwrap().is_some());
        assert_eq!(api.hits.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn invalidation_resets_the_negative_cache() {
        let api = api(json!({"bindings":[binding("primary","http://127.0.0.1:9/a","one")]})).await;
        api.status.store(500, Ordering::SeqCst);
        let store = store(&api);
        assert!(store.resolve("shop", "primary").await.is_err());
        api.status.store(200, Ordering::SeqCst);
        store.invalidate("shop");
        assert!(store.resolve("shop", "primary").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn concurrent_resolves_share_one_fetch() {
        let api = api(json!({"bindings":[binding("primary","http://127.0.0.1:9/a","one")]})).await;
        api.hold_first.store(true, Ordering::SeqCst);
        let store = Arc::new(store(&api));
        let tasks: Vec<_> = (0..8)
            .map(|_| {
                let store = store.clone();
                tokio::spawn(async move { store.resolve("shop", "primary").await })
            })
            .collect();
        while api.hits.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        api.release.notify_one();
        for task in tasks {
            assert_eq!(task.await.unwrap().unwrap().unwrap().bearer, "one");
        }
        assert_eq!(api.hits.load(Ordering::SeqCst), 1);
        assert!(store.state.lock().unwrap().flights.is_empty());
    }

    #[tokio::test]
    async fn invalidation_during_an_inflight_fetch_discards_the_stale_result() {
        let api =
            api(json!({"bindings":[binding("primary","http://127.0.0.1:9/a","revoked")]})).await;
        api.hold_first.store(true, Ordering::SeqCst);
        let store = Arc::new(store(&api));
        let pending = {
            let store = store.clone();
            tokio::spawn(async move { store.resolve("shop", "primary").await })
        };
        while api.hits.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        *api.body.lock().unwrap() =
            json!({"bindings":[binding("primary","http://127.0.0.1:9/a","rotated")]});
        store.invalidate("shop");
        api.release.notify_one();
        assert_eq!(pending.await.unwrap().unwrap().unwrap().bearer, "rotated");
        assert_eq!(api.hits.load(Ordering::SeqCst), 2);
        assert_eq!(
            store
                .resolve("shop", "primary")
                .await
                .unwrap()
                .unwrap()
                .bearer,
            "rotated"
        );
        assert_eq!(api.hits.load(Ordering::SeqCst), 2);
        assert!(store.state.lock().unwrap().generations.is_empty());
    }

    #[tokio::test]
    async fn static_bindings_win_and_dynamic_ones_fill_the_gaps() {
        let api = api(json!({"bindings":[
            binding("primary","http://127.0.0.1:9/dynamic","dyn"),
            binding("extra","http://127.0.0.1:9/extra","dyn2"),
        ]}))
        .await;
        let resolver = ConnectEndpointResolver::new()
            .with_binding(
                "shop",
                "primary",
                ConnectEndpoint {
                    url: "https://static.example/mcp".into(),
                    bearer: "static".into(),
                },
            )
            .with_dynamic_bindings(Arc::new(store(&api)));
        assert_eq!(
            resolver
                .resolve_endpoint("shop", "primary")
                .await
                .unwrap()
                .bearer,
            "static"
        );
        assert_eq!(
            resolver
                .resolve_endpoint("shop", "extra")
                .await
                .unwrap()
                .bearer,
            "dyn2"
        );
        assert_eq!(
            resolver
                .resolve_endpoint("shop", "absent")
                .await
                .unwrap_err()
                .code(),
            "CONNECT_PROFILE_UNCONFIGURED"
        );
        assert_eq!(
            resolver
                .resolve_endpoint("shop/../x", "extra")
                .await
                .unwrap_err()
                .code(),
            "INVALID_ARGS"
        );
        assert!(resolver.invalidate_org("shop"));
    }
}
