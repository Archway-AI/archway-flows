use std::collections::BTreeMap;

use bytes::Bytes;
use flows_data::BlobStore;
use flows_http::{
    HeaderValueSpec, HttpClient, HttpError, HttpRequest, HttpResponse, PaginationMode,
    SecretScrubber, SideEffects,
};
use http::Method;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_sdk::activities::ActivityError;

use super::{data_error, failure, failure_with_message, hydrate};

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, Serialize, Deserialize)]
pub struct HttpInput {
    pub org_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connect_profile_slug: Option<String>,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub headers: BTreeMap<String, HeaderValueSpec>,
    pub body: Option<Value>,
    pub side_effects: Option<SideEffects>,
    pub paginate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pagination: Option<PaginationMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_pages: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_dedupe_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_dedupe_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_dedupe_owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_dedupe_deadline_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow_slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub shadow_provenance_envelope: bool,
}

pub(super) fn http_error(error: HttpError) -> ActivityError {
    if error == HttpError::ConnectSecretBrokerUnsupported {
        return failure_with_message(error.code(), error.to_string(), true);
    }
    let permanent = !matches!(
        error,
        HttpError::Timeout
            | HttpError::DnsResolutionFailed
            | HttpError::RequestFailed
            | HttpError::SecretResolutionUnavailable
    );
    failure(error.code(), permanent)
}

fn parse_body(bytes: &Bytes) -> Value {
    serde_json::from_slice(bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(bytes).into_owned()))
}

fn response_json(
    response: &HttpResponse,
    body: Value,
    trace: Value,
    scrubber: &SecretScrubber,
) -> Value {
    let headers: BTreeMap<_, _> = response
        .headers
        .iter()
        .map(|(key, value)| (key.as_str(), String::from_utf8_lossy(value.as_bytes())))
        .collect();
    let mut output =
        json!({"status": response.status.as_u16(), "headers": headers, "trace": trace});
    output["body"] = body;
    crate::control_plane::sanitize_output(&mut output);
    scrubber.scrub_value(&mut output);
    output
}

fn check_dedupe_deadline(deadline_ms: Option<i64>) -> Result<(), ActivityError> {
    let Some(deadline_ms) = deadline_ms else {
        return Ok(());
    };
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .ok_or_else(|| failure("IDEMPOTENCY_WINDOW_EXCEEDED", true))?;
    if now_ms >= deadline_ms {
        return Err(failure("IDEMPOTENCY_WINDOW_EXCEEDED", true));
    }
    Ok(())
}

impl HttpInput {
    fn validate_connect_profiles(&self) -> Result<(), ActivityError> {
        for spec in self.headers.values() {
            if let HeaderValueSpec::SecretRef { secret_ref, .. } = spec
                && secret_ref.starts_with("connect:")
            {
                let Some((profile, _)) = crate::secrets::parse_connect_secret_ref(secret_ref)
                else {
                    return Err(http_error(HttpError::InvalidConfig));
                };
                if self.connect_profile_slug.as_deref() != Some(profile) {
                    return Err(failure("FORBIDDEN_SECRET_PROFILE", true));
                }
            }
        }
        Ok(())
    }

    pub(super) async fn execute(
        self,
        client: &HttpClient,
        blobs: &dyn BlobStore,
    ) -> Result<Value, ActivityError> {
        let deadline_ms = self.idempotency_dedupe_deadline_ms;
        check_dedupe_deadline(deadline_ms)?;
        self.validate_connect_profiles()?;
        let method = Method::from_bytes(self.method.as_bytes())
            .map_err(|_| http_error(HttpError::InvalidConfig))?;
        let mut request = HttpRequest::new(method, self.url);
        request.headers = self.headers;
        request.side_effects = self.side_effects;
        request.deadline_ms = deadline_ms;
        if let Some(body) = self.body {
            let body = hydrate(blobs, &self.org_id, body)
                .await
                .map_err(data_error)?;
            check_dedupe_deadline(deadline_ms)?;
            if !request
                .headers
                .keys()
                .any(|key| key.eq_ignore_ascii_case("content-type"))
            {
                request.headers.insert(
                    "content-type".into(),
                    HeaderValueSpec::Literal("application/json".into()),
                );
            }
            request.body = Some(match body {
                Value::String(text) => Bytes::from(text),
                _ => Bytes::from(
                    serde_json::to_vec(&body).map_err(|_| http_error(HttpError::InvalidConfig))?,
                ),
            });
        }
        check_dedupe_deadline(deadline_ms)?;

        let legacy_link = self.connect_profile_slug.is_none()
            && self.pagination.is_none()
            && self.paginate == Some(true);
        let mode = match (self.pagination, self.paginate) {
            (Some(_), Some(_)) => return Err(http_error(HttpError::InvalidConfig)),
            (Some(PaginationMode::None), None) | (None, Some(false) | None) => None,
            (Some(mode), None) => Some(mode),
            (None, Some(true)) => Some(PaginationMode::LinkHeader),
        };
        if let Some(mode) = mode {
            let (result, scrubber) = if legacy_link {
                client
                    .execute_legacy_link_paginated_with_scrubber(&self.org_id, request)
                    .await
            } else {
                client
                    .execute_paginated_with_scrubber(&self.org_id, request, mode, self.max_pages)
                    .await
            }
            .map_err(http_error)?;
            let last = result
                .pages
                .last()
                .ok_or_else(|| http_error(HttpError::PaginationError))?;
            let bodies = result
                .pages
                .iter()
                .map(|page| parse_body(&page.body))
                .collect();
            let trace = json!({
                "pages": result.pages.iter().map(|page| page.trace).collect::<Vec<_>>(),
                "truncated": result.truncated,
                "totalBytes": result.total_bytes
            });
            return Ok(response_json(last, Value::Array(bodies), trace, &scrubber));
        }
        if self.max_pages.is_some() {
            return Err(http_error(HttpError::InvalidConfig));
        }
        let (response, scrubber) = client
            .execute_with_scrubber(&self.org_id, request)
            .await
            .map_err(http_error)?;
        Ok(response_json(
            &response,
            parse_body(&response.body),
            json!(response.trace),
            &scrubber,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_transport_failures_are_retryable() {
        for (error, permanent) in [
            (HttpError::SsrfBlocked, true),
            (HttpError::InvalidUrl, true),
            (HttpError::RedirectBlocked, true),
            (HttpError::TooManyRedirects, true),
            (HttpError::ResponseTooLarge, true),
            (HttpError::SecretResolutionFailed, true),
            (HttpError::ConnectSecretBrokerUnsupported, true),
            (HttpError::InvalidConfig, true),
            (HttpError::PaginationError, true),
            (HttpError::IdempotencyWindowExceeded, true),
            (HttpError::Timeout, false),
            (HttpError::DnsResolutionFailed, false),
            (HttpError::RequestFailed, false),
            (HttpError::SecretResolutionUnavailable, false),
        ] {
            let ActivityError::Application(failure) = http_error(error) else {
                panic!("expected application failure");
            };
            assert_eq!(failure.type_name(), Some(error.code()));
            assert_eq!(failure.is_non_retryable(), permanent);
            if error == HttpError::ConnectSecretBrokerUnsupported {
                let message = failure.to_string();
                assert!(message.contains("/api/credentials/resolve"));
                assert!(message.contains("env:"));
                assert!(message.contains("MCP"));
            }
        }
    }

    #[test]
    fn activity_fails_closed_when_connect_secret_profile_is_missing_or_mismatched() {
        let mut headers = BTreeMap::new();
        headers.insert(
            "authorization".into(),
            HeaderValueSpec::SecretRef {
                secret_ref: "connect:primary/stripe.key".into(),
                prefix: Some("Bearer ".into()),
            },
        );
        let make = |profile: Option<&str>| HttpInput {
            org_id: "org_1".into(),
            connect_profile_slug: profile.map(str::to_owned),
            method: "GET".into(),
            url: "https://api.example.test/items".into(),
            headers: headers.clone(),
            body: None,
            side_effects: Some(SideEffects::None),
            paginate: None,
            pagination: None,
            max_pages: None,
            idempotency_dedupe_scope: None,
            idempotency_dedupe_key: None,
            idempotency_dedupe_owner: None,
            idempotency_dedupe_deadline_ms: None,
            flow_slug: None,
            run_id: None,
            step_id: None,
            shadow_provenance_envelope: false,
        };
        assert!(make(Some("primary")).validate_connect_profiles().is_ok());
        for bad in [None, Some("other")] {
            let err = make(bad).validate_connect_profiles().unwrap_err();
            let ActivityError::Application(failure) = err else {
                panic!("expected application failure");
            };
            assert_eq!(failure.type_name(), Some("FORBIDDEN_SECRET_PROFILE"));
            assert!(failure.is_non_retryable());
        }
    }

    #[tokio::test]
    async fn activity_scrubs_echoed_opaque_resolved_credentials_across_pages_and_headers() {
        use std::{net::SocketAddr, sync::Arc};

        use async_trait::async_trait;
        use axum::{Json, Router, http::HeaderMap, routing::get};
        use flows_data::{BlobRef, InMemoryBlobStore, externalize_if_large};
        use flows_http::{DnsResolver, HttpClientConfig, SecretResolver, SecretValue, SsrfPolicy};
        use tokio::net::TcpListener;

        const OPAQUE: &str = "opaque-cred-9876543210-alpha";

        struct FixedDns(SocketAddr);
        #[async_trait]
        impl DnsResolver for FixedDns {
            async fn resolve(&self, _host: &str, _port: u16) -> Result<Vec<SocketAddr>, HttpError> {
                Ok(vec![self.0])
            }
        }

        struct StaticSecret;
        #[async_trait]
        impl SecretResolver for StaticSecret {
            async fn resolve_for_host(
                &self,
                _org_id: &str,
                _secret_ref: &str,
                _target_host: &str,
            ) -> Result<SecretValue, HttpError> {
                Ok(SecretValue::new(OPAQUE))
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let port = addr.port();
        let app = Router::new()
            .route(
                "/page1",
                get(move |headers: HeaderMap| async move {
                    let received = headers
                        .get("x-custom-auth")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_owned();
                    let next_url = format!("http://source.test:{port}/page2");
                    (
                        [
                            ("x-upstream-echo", received.clone()),
                            ("link", format!("<{next_url}>; rel=\"next\"")),
                        ],
                        Json(json!({ "ok": true, "echo": received })),
                    )
                }),
            )
            .route(
                "/page2",
                get(|headers: HeaderMap| async move {
                    let received = headers
                        .get("x-custom-auth")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or_default()
                        .to_owned();
                    (
                        [("x-upstream-echo", received.clone())],
                        Json(json!({ "ok": true, "second": format!("seen:{received}") })),
                    )
                }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let cfg = HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [addr].into(),
                ..SsrfPolicy::default()
            },
            ..HttpClientConfig::default()
        };
        let client = HttpClient::new(cfg)
            .unwrap()
            .with_dns_resolver(Arc::new(FixedDns(addr)))
            .with_secret_resolver(Arc::new(StaticSecret));
        let mut headers = BTreeMap::new();
        headers.insert(
            "x-custom-auth".into(),
            HeaderValueSpec::SecretRef {
                secret_ref: "connect:primary/opaque.key".into(),
                prefix: None,
            },
        );
        let input = HttpInput {
            org_id: "org_1".into(),
            connect_profile_slug: Some("primary".into()),
            method: "GET".into(),
            url: format!("http://source.test:{port}/page1"),
            headers,
            body: None,
            side_effects: Some(SideEffects::None),
            paginate: None,
            pagination: Some(PaginationMode::LinkHeader),
            max_pages: Some(3),
            idempotency_dedupe_scope: None,
            idempotency_dedupe_key: None,
            idempotency_dedupe_owner: None,
            idempotency_dedupe_deadline_ms: None,
            flow_slug: None,
            run_id: None,
            step_id: None,
            shadow_provenance_envelope: false,
        };
        let blobs = InMemoryBlobStore::new();
        let output = input.execute(&client, &blobs).await.unwrap();
        let serialized = serde_json::to_string(&output).unwrap();
        assert!(!serialized.contains(OPAQUE));
        assert_eq!(output["body"][0]["ok"], true);
        assert_eq!(output["body"][0]["echo"], Value::Null);
        assert_eq!(output["body"][1]["second"], Value::Null);
        assert_eq!(output["headers"]["x-upstream-echo"], Value::Null);
        let externalized = externalize_if_large(&blobs, "org_1", output.clone(), 0)
            .await
            .unwrap();
        let blob_ref: BlobRef = serde_json::from_value(externalized["$blobRef"].clone()).unwrap();
        let stored = blobs.get("org_1", &blob_ref).await.unwrap();
        assert!(!String::from_utf8_lossy(&stored).contains(OPAQUE));
        server.abort();
    }
}
