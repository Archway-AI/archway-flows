use std::{
    collections::{BTreeMap, HashMap},
    fmt,
    net::IpAddr,
    sync::Mutex,
    time::Duration,
};

use flows_http::ssrf::{is_blocked_hostname, is_private_ip};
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
    #[serde(alias = "bearer")]
    token: String,
}

struct CachedOrg {
    fetched: Instant,
    bindings: BTreeMap<String, ConnectEndpoint>,
}

pub struct ConnectBindingStore {
    http: Option<reqwest::Client>,
    api_url: String,
    secret: String,
    ttl: Duration,
    allow_loopback: bool,
    cache: Mutex<HashMap<String, CachedOrg>>,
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
            allow_loopback: false,
            cache: Mutex::default(),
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

    pub fn invalidate(&self, org_id: &str) -> bool {
        self.cache.lock().unwrap().remove(org_id).is_some()
    }

    pub async fn resolve(
        &self,
        org_id: &str,
        profile_slug: &str,
    ) -> Result<Option<ConnectEndpoint>, ConnectError> {
        if let Some(bindings) = self.fresh(org_id) {
            return Ok(bindings.get(profile_slug).cloned());
        }
        let bindings = self.fetch(org_id).await?;
        let found = bindings.get(profile_slug).cloned();
        self.store(org_id, bindings);
        Ok(found)
    }

    fn fresh(&self, org_id: &str) -> Option<BTreeMap<String, ConnectEndpoint>> {
        let mut cache = self.cache.lock().unwrap();
        match cache.get(org_id) {
            Some(entry) if entry.fetched.elapsed() < self.ttl => Some(entry.bindings.clone()),
            Some(_) => {
                cache.remove(org_id);
                None
            }
            None => None,
        }
    }

    pub(crate) fn store(&self, org_id: &str, bindings: BTreeMap<String, ConnectEndpoint>) {
        let mut cache = self.cache.lock().unwrap();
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

    async fn fetch(&self, org_id: &str) -> Result<BTreeMap<String, ConnectEndpoint>, ConnectError> {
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
            StatusCode::NOT_FOUND => return Ok(BTreeMap::new()),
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
        let mut bindings = BTreeMap::new();
        for binding in parsed.bindings {
            if !valid_profile(&binding.profile_slug)
                || binding.token.trim().is_empty()
                || binding.token.len() > MAX_TOKEN_BYTES
                || binding.token.chars().any(|c| c.is_control())
                || !self.safe_endpoint(&binding.url).await
            {
                continue;
            }
            bindings.insert(
                binding.profile_slug,
                ConnectEndpoint {
                    url: binding.url,
                    bearer: binding.token,
                },
            );
        }
        Ok(bindings)
    }

    async fn safe_endpoint(&self, raw: &str) -> bool {
        let Ok(url) = Url::parse(raw) else {
            return false;
        };
        if !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return false;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        let loopback = is_loopback_host(host);
        if self.allow_loopback && loopback {
            return matches!(url.scheme(), "http" | "https");
        }
        if url.scheme() != "https" || is_blocked_hostname(host) {
            return false;
        }
        let Some(port) = url.port_or_known_default() else {
            return false;
        };
        if host.parse::<IpAddr>().is_ok() || host.starts_with('[') {
            return true;
        }
        match tokio::net::lookup_host((host, port)).await {
            Ok(addrs) => {
                let addrs: Vec<_> = addrs.collect();
                !addrs.is_empty() && addrs.iter().all(|addr| !is_private_ip(addr.ip()))
            }
            Err(_) => false,
        }
    }
}

fn valid_profile(slug: &str) -> bool {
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
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    struct Api {
        url: String,
        hits: Arc<AtomicUsize>,
        body: Arc<Mutex<Value>>,
    }

    async fn api(initial: Value) -> Api {
        #[derive(Clone)]
        struct Shared {
            hits: Arc<AtomicUsize>,
            body: Arc<Mutex<Value>>,
        }
        let shared = Shared {
            hits: Arc::default(),
            body: Arc::new(Mutex::new(initial)),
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
                        (axum::http::StatusCode::OK, Json(body))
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
        }
    }

    fn binding(profile: &str, url: &str, token: &str) -> Value {
        json!({"profileSlug": profile, "url": url, "token": token})
    }

    fn store(api: &Api) -> ConnectBindingStore {
        ConnectBindingStore::new(&api.url, "secret").allow_loopback_endpoints(true)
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
        assert_eq!(store.cache.lock().unwrap().len(), MAX_CACHED_ORGS);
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
