use std::{
    collections::BTreeMap,
    net::IpAddr,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use async_trait::async_trait;
use flows_http::{HttpError, SecretResolver, SecretValue};
use reqwest::{
    Url,
    header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue},
};
use serde::Deserialize;
use serde_json::json;
use tokio::time::timeout;

use crate::connect::{ConnectEndpointResolver, ConnectError};

const BROKER_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BROKER_RESPONSE_BYTES: usize = 16 * 1024;
const MAX_ALLOWED_HOSTS: usize = 32;

#[derive(Clone)]
pub enum BoundSecretSource {
    EnvVar(String),
    #[cfg(test)]
    Static(String),
}

#[derive(Clone)]
pub struct BoundSecret {
    pub source: BoundSecretSource,
    pub allowed_hosts: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrokerResponse {
    value: String,
    #[serde(default)]
    allowed_hosts: Vec<String>,
    #[serde(default)]
    expires_at: Option<u64>,
}

pub struct CompositeSecretResolver {
    dev_bindings: BTreeMap<(String, String), BoundSecret>,
    connect_resolver: Option<Arc<ConnectEndpointResolver>>,
    http: Option<reqwest::Client>,
}

impl CompositeSecretResolver {
    pub fn new(
        dev_bindings: BTreeMap<(String, String), BoundSecret>,
        connect_resolver: Option<Arc<ConnectEndpointResolver>>,
    ) -> Self {
        crate::init_crypto_provider();
        let allow_loopback = connect_resolver
            .as_ref()
            .is_some_and(|resolver| resolver.allows_loopback());
        let http = crate::outbound::guarded_client_builder(allow_loopback)
            .connect_timeout(BROKER_TIMEOUT)
            .timeout(BROKER_TIMEOUT)
            .build()
            .ok();
        Self {
            dev_bindings,
            connect_resolver,
            http,
        }
    }

    async fn resolve_connect_broker(
        &self,
        org_id: &str,
        profile_slug: &str,
        credential_key: &str,
        target_host: &str,
    ) -> Result<SecretValue, HttpError> {
        let Some(resolver) = self.connect_resolver.as_ref() else {
            return Err(HttpError::SecretResolutionFailed);
        };
        let endpoint = resolver
            .resolve_endpoint(org_id, profile_slug)
            .await
            .map_err(|error| match error {
                ConnectError::Transport | ConnectError::Timeout => {
                    HttpError::SecretResolutionUnavailable
                }
                _ => HttpError::SecretResolutionFailed,
            })?;
        let broker_url = connect_credential_broker_url(&endpoint.url)?;
        let http = self
            .http
            .as_ref()
            .ok_or(HttpError::SecretResolutionFailed)?;
        let mut headers = HeaderMap::new();
        let mut auth = HeaderValue::from_str(&format!("Bearer {}", endpoint.bearer))
            .map_err(|_| HttpError::SecretResolutionFailed)?;
        auth.set_sensitive(true);
        headers.insert(AUTHORIZATION, auth);
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(
            HeaderName::from_static("x-archway-org-id"),
            HeaderValue::from_str(org_id).map_err(|_| HttpError::SecretResolutionFailed)?,
        );
        headers.insert(
            HeaderName::from_static("x-archway-connect-profile"),
            HeaderValue::from_str(profile_slug).map_err(|_| HttpError::SecretResolutionFailed)?,
        );
        let mut response = timeout(
            BROKER_TIMEOUT,
            http.post(broker_url)
                .headers(headers)
                .json(&json!({ "credentialKey": credential_key, "targetHost": target_host }))
                .send(),
        )
        .await
        .map_err(|_| HttpError::SecretResolutionUnavailable)?
        .map_err(|_| HttpError::SecretResolutionUnavailable)?;
        let status = response.status();
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS || status.is_server_error() {
            return Err(HttpError::SecretResolutionUnavailable);
        }
        if matches!(
            status,
            reqwest::StatusCode::NOT_FOUND | reqwest::StatusCode::METHOD_NOT_ALLOWED
        ) {
            return Err(HttpError::ConnectSecretBrokerUnsupported);
        }
        if !status.is_success() {
            return Err(HttpError::SecretResolutionFailed);
        }
        if response
            .content_length()
            .is_some_and(|len| len > MAX_BROKER_RESPONSE_BYTES as u64)
        {
            return Err(HttpError::SecretResolutionFailed);
        }
        let mut body = Vec::new();
        while let Some(chunk) = timeout(BROKER_TIMEOUT, response.chunk())
            .await
            .map_err(|_| HttpError::SecretResolutionUnavailable)?
            .map_err(|_| HttpError::SecretResolutionUnavailable)?
        {
            if chunk.len() > MAX_BROKER_RESPONSE_BYTES.saturating_sub(body.len()) {
                return Err(HttpError::SecretResolutionFailed);
            }
            body.extend_from_slice(&chunk);
        }
        let parsed: BrokerResponse =
            serde_json::from_slice(&body).map_err(|_| HttpError::SecretResolutionFailed)?;
        validate_secret_material(&parsed.value)?;
        let allowed_hosts = normalize_allowed_hosts(&parsed.allowed_hosts)?;
        let now_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs();
        if parsed.expires_at.is_some_and(|exp| exp <= now_unix) {
            return Err(HttpError::SecretResolutionFailed);
        }
        if !host_matches_allowlist(target_host, &allowed_hosts) {
            return Err(HttpError::SecretResolutionFailed);
        }
        Ok(SecretValue::new(parsed.value))
    }
}

pub fn normalize_allowed_hosts(raw: &[String]) -> Result<Vec<String>, HttpError> {
    if raw.is_empty() || raw.len() > MAX_ALLOWED_HOSTS {
        return Err(HttpError::SecretResolutionFailed);
    }
    let mut normalized = Vec::with_capacity(raw.len());
    for entry in raw {
        let trimmed = entry.trim().trim_end_matches('.').to_ascii_lowercase();
        if !valid_allowed_host_pattern(&trimmed) {
            return Err(HttpError::SecretResolutionFailed);
        }
        normalized.push(trimmed);
    }
    Ok(normalized)
}

fn valid_allowed_host_pattern(pattern: &str) -> bool {
    if pattern.is_empty() || pattern.len() > 253 {
        return false;
    }
    let (wildcard, host) = match pattern.strip_prefix("*.") {
        Some(rest) => (true, rest),
        None => (false, pattern),
    };
    if host.contains('*') || host.parse::<IpAddr>().is_ok() {
        return false;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if wildcard && labels.len() < 2 {
        return false;
    }
    if !wildcard && host != "localhost" && labels.len() < 2 {
        return false;
    }
    labels.iter().all(|label| {
        (1..=63).contains(&label.len())
            && label.as_bytes()[0].is_ascii_alphanumeric()
            && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

pub fn host_matches_allowlist(target_host: &str, allowed_hosts: &[String]) -> bool {
    let target = target_host
        .trim()
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if target.is_empty() {
        return false;
    }
    allowed_hosts.iter().any(|pattern| {
        if let Some(suffix) = pattern.strip_prefix("*.") {
            target
                .strip_suffix(suffix)
                .is_some_and(|prefix| prefix.ends_with('.') && prefix.len() > 1)
        } else {
            target == *pattern
        }
    })
}

fn validate_secret_material(value: &str) -> Result<(), HttpError> {
    if value.is_empty() || value.len() > 8192 || value.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(HttpError::SecretResolutionFailed);
    }
    Ok(())
}

fn connect_credential_broker_url(endpoint_url: &str) -> Result<Url, HttpError> {
    let mut parsed = Url::parse(endpoint_url).map_err(|_| HttpError::SecretResolutionFailed)?;
    let is_loopback = parsed
        .host_str()
        .is_some_and(|h| matches!(h, "127.0.0.1" | "localhost" | "[::1]" | "::1"));
    match parsed.scheme() {
        "https" => {}
        "http" if is_loopback => {}
        _ => return Err(HttpError::SecretResolutionFailed),
    }
    let trimmed = parsed.path().trim_end_matches('/');
    let broker_path = if let Some(prefix) = trimmed.strip_suffix("/api/mcp") {
        format!("{prefix}/api/credentials/resolve")
    } else if trimmed.is_empty() {
        "/api/credentials/resolve".to_owned()
    } else {
        format!("{trimmed}/api/credentials/resolve")
    };
    parsed.set_path(&broker_path);
    parsed.set_query(None);
    parsed.set_fragment(None);
    Ok(parsed)
}

pub fn parse_connect_secret_ref(secret_ref: &str) -> Option<(&str, &str)> {
    let rest = secret_ref.strip_prefix("connect:")?;
    if rest.len() > 161 {
        return None;
    }
    let (profile, key) = rest.split_once('/')?;
    let valid_profile = (2..=63).contains(&profile.len())
        && profile.as_bytes()[0].is_ascii_lowercase()
        && profile
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'));
    let valid_key = (1..=128).contains(&key.len())
        && key.as_bytes()[0].is_ascii_alphabetic()
        && !key.contains("..")
        && !key.starts_with('/')
        && !key.ends_with('/')
        && !key.contains("//")
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'/'));
    (valid_profile && valid_key).then_some((profile, key))
}

#[async_trait]
impl SecretResolver for CompositeSecretResolver {
    async fn resolve_for_host(
        &self,
        org_id: &str,
        secret_ref: &str,
        target_host: &str,
    ) -> Result<SecretValue, HttpError> {
        if !(1..=128).contains(&org_id.len())
            || !org_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            || target_host.trim().is_empty()
        {
            return Err(HttpError::SecretResolutionFailed);
        }
        if let Some((profile_slug, credential_key)) = parse_connect_secret_ref(secret_ref) {
            return self
                .resolve_connect_broker(org_id, profile_slug, credential_key, target_host)
                .await;
        }
        if let Some(bound) = self
            .dev_bindings
            .get(&(org_id.to_owned(), secret_ref.to_owned()))
        {
            if !host_matches_allowlist(target_host, &bound.allowed_hosts) {
                return Err(HttpError::SecretResolutionFailed);
            }
            let value = match &bound.source {
                BoundSecretSource::EnvVar(env_name) => {
                    std::env::var(env_name).map_err(|_| HttpError::SecretResolutionFailed)?
                }
                #[cfg(test)]
                BoundSecretSource::Static(val) => val.clone(),
            };
            validate_secret_material(&value)?;
            return Ok(SecretValue::new(value));
        }
        Err(HttpError::SecretResolutionFailed)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::{Json, Router, extract::State, http::StatusCode, routing::post};
    use tokio::net::TcpListener;

    use super::*;
    use crate::connect::ConnectEndpoint;

    #[test]
    fn parse_connect_secret_ref_enforces_profile_and_key_bounds() {
        assert_eq!(
            parse_connect_secret_ref("connect:store-primary/stripe.api_key"),
            Some(("store-primary", "stripe.api_key"))
        );
        for bad in [
            "vault:store-primary/stripe",
            "connect:store-primary",
            "connect:Store/key",
            "connect:a/key",
            "connect:store-primary/../secret",
            "connect:store-primary/a//b",
            "connect:store-primary/key/",
            &format!("connect:{}/{}", "a".repeat(33), "b".repeat(128)),
        ] {
            assert_eq!(
                parse_connect_secret_ref(bad),
                None,
                "unexpectedly parsed {bad}"
            );
        }
        assert_eq!(
            connect_credential_broker_url("https://connect.example.com/tenant-a/api/mcp")
                .unwrap()
                .as_str(),
            "https://connect.example.com/tenant-a/api/credentials/resolve"
        );
    }

    #[test]
    fn allowed_host_patterns_reject_wildcards_and_enforce_boundaries() {
        assert!(normalize_allowed_hosts(&[]).is_err());
        for bad in [
            "*",
            "*.com",
            "127.0.0.1",
            "foo.*.example.com",
            "singlelabel",
        ] {
            assert!(
                normalize_allowed_hosts(&[bad.into()]).is_err(),
                "accepted unsafe pattern {bad}"
            );
        }
        let hosts =
            normalize_allowed_hosts(&["api.stripe.com".into(), "*.myshopify.com".into()]).unwrap();
        assert!(host_matches_allowlist("api.stripe.com", &hosts));
        assert!(host_matches_allowlist("API.STRIPE.COM.", &hosts));
        assert!(!host_matches_allowlist("evilapi.stripe.com", &hosts));
        assert!(host_matches_allowlist("shop.myshopify.com", &hosts));
        assert!(!host_matches_allowlist("myshopify.com", &hosts));
        assert!(!host_matches_allowlist("evilmyshopify.com", &hosts));
    }

    #[tokio::test]
    async fn composite_resolver_enforces_tenant_isolation_and_destination_host_binding() {
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let app = Router::new()
            .route(
                "/api/credentials/resolve",
                post(
                    move |State(hits): State<Arc<AtomicUsize>>,
                          headers: HeaderMap,
                          Json(body): Json<serde_json::Value>| async move {
                        if headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok())
                            != Some("Bearer connect-token")
                            || headers
                                .get("x-archway-org-id")
                                .and_then(|v| v.to_str().ok())
                                != Some("org_a")
                            || headers
                                .get("x-archway-connect-profile")
                                .and_then(|v| v.to_str().ok())
                                != Some("primary")
                        {
                            return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "denied" })));
                        }
                        if body["credentialKey"] == "transient_outage" {
                            return (
                                StatusCode::SERVICE_UNAVAILABLE,
                                Json(json!({ "error": "temporarily unavailable" })),
                            );
                        }
                        if body["credentialKey"] == "missing_hosts" {
                            return (StatusCode::OK, Json(json!({ "value": "no-hosts-val" })));
                        }
                        if body["credentialKey"] == "expired_key" {
                            return (
                                StatusCode::OK,
                                Json(json!({
                                    "value": "expired-val",
                                    "allowedHosts": ["api.stripe.com"],
                                    "expiresAt": 1
                                })),
                            );
                        }
                        if body["credentialKey"] != "stripe_key" {
                            return (StatusCode::NOT_FOUND, Json(json!({ "error": "missing" })));
                        }
                        hits.fetch_add(1, Ordering::SeqCst);
                        (
                            StatusCode::OK,
                            Json(json!({
                                "value": "brokered-secret-val",
                                "allowedHosts": ["api.stripe.com"],
                                "expiresAt": 4_102_444_800u64
                            })),
                        )
                    },
                ),
            )
            .with_state(counter);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let mut connect = ConnectEndpointResolver::new();
        connect.bind(
            "org_a",
            "primary",
            ConnectEndpoint {
                url: format!("http://{addr}/api/mcp"),
                bearer: "connect-token".into(),
            },
        );
        let mut bindings = BTreeMap::new();
        bindings.insert(
            ("org_a".into(), "vault:billing/key".into()),
            BoundSecret {
                source: BoundSecretSource::Static("bound-secret".into()),
                allowed_hosts: vec!["api.billing.example".into()],
            },
        );
        let resolver = CompositeSecretResolver::new(bindings, Some(Arc::new(connect)));

        // Bound secret succeeds only for org_a and allowed host
        assert!(
            resolver
                .resolve_for_host("org_a", "vault:billing/key", "api.billing.example")
                .await
                .is_ok()
        );
        assert_eq!(
            resolver
                .resolve_for_host("org_a", "vault:billing/key", "attacker.example")
                .await
                .unwrap_err(),
            HttpError::SecretResolutionFailed
        );
        assert_eq!(
            resolver
                .resolve_for_host("org_b", "vault:billing/key", "api.billing.example")
                .await
                .unwrap_err(),
            HttpError::SecretResolutionFailed
        );

        // Brokered Connect secret resolves on demand per activity (no cross-activity raw secret cache)
        assert!(
            resolver
                .resolve_for_host("org_a", "connect:primary/stripe_key", "api.stripe.com")
                .await
                .is_ok()
        );
        assert!(
            resolver
                .resolve_for_host("org_a", "connect:primary/stripe_key", "api.stripe.com")
                .await
                .is_ok()
        );
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        assert_eq!(
            resolver
                .resolve_for_host("org_a", "connect:primary/stripe_key", "attacker.example")
                .await
                .unwrap_err(),
            HttpError::SecretResolutionFailed
        );
        // Expired broker responses fail closed
        assert_eq!(
            resolver
                .resolve_for_host("org_a", "connect:primary/expired_key", "api.stripe.com")
                .await
                .unwrap_err(),
            HttpError::SecretResolutionFailed
        );
        // Broker response lacking allowedHosts fails closed
        assert_eq!(
            resolver
                .resolve_for_host("org_a", "connect:primary/missing_hosts", "api.stripe.com")
                .await
                .unwrap_err(),
            HttpError::SecretResolutionFailed
        );
        // Transient broker 503 maps to retryable SecretResolutionUnavailable
        assert_eq!(
            resolver
                .resolve_for_host(
                    "org_a",
                    "connect:primary/transient_outage",
                    "api.stripe.com"
                )
                .await
                .unwrap_err(),
            HttpError::SecretResolutionUnavailable
        );
        // Tenant B cannot use Tenant A's Connect profile
        assert_eq!(
            resolver
                .resolve_for_host("org_b", "connect:primary/stripe_key", "api.stripe.com")
                .await
                .unwrap_err(),
            HttpError::SecretResolutionFailed
        );
        handle.abort();
    }

    #[tokio::test]
    async fn connect_secret_broker_returns_actionable_non_retryable_error_on_404_and_405() {
        use axum::routing::get;

        let missing_app = Router::new().route("/api/mcp", post(|| async { StatusCode::OK }));
        let missing_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let missing_addr = missing_listener.local_addr().unwrap();
        let missing_handle = tokio::spawn(async move {
            let _ = axum::serve(missing_listener, missing_app).await;
        });

        let method_not_allowed_app =
            Router::new().route("/api/credentials/resolve", get(|| async { StatusCode::OK }));
        let method_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let method_addr = method_listener.local_addr().unwrap();
        let method_handle = tokio::spawn(async move {
            let _ = axum::serve(method_listener, method_not_allowed_app).await;
        });

        let mut connect = ConnectEndpointResolver::new();
        connect.bind(
            "org_a",
            "no_broker",
            ConnectEndpoint {
                url: format!("http://{missing_addr}/api/mcp"),
                bearer: "connect-token".into(),
            },
        );
        connect.bind(
            "org_a",
            "get_only_broker",
            ConnectEndpoint {
                url: format!("http://{method_addr}/api/mcp"),
                bearer: "connect-token".into(),
            },
        );
        let resolver = CompositeSecretResolver::new(BTreeMap::new(), Some(Arc::new(connect)));

        for profile in ["no_broker", "get_only_broker"] {
            let err = resolver
                .resolve_for_host(
                    "org_a",
                    &format!("connect:{profile}/stripe_key"),
                    "api.stripe.com",
                )
                .await
                .unwrap_err();
            assert_eq!(err, HttpError::ConnectSecretBrokerUnsupported);
            assert_eq!(err.code(), "CONNECT_SECRET_BROKER_UNSUPPORTED");
            let diagnostic = err.to_string();
            assert!(diagnostic.contains("/api/credentials/resolve"));
            assert!(diagnostic.contains("env:"));
            assert!(diagnostic.contains("MCP"));
        }

        missing_handle.abort();
        method_handle.abort();
    }
}
