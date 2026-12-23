use std::{
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Json, Router,
    response::IntoResponse,
    routing::{any, get},
};
use bytes::Bytes;
use flows_http::*;
use http::{
    HeaderMap, Method, StatusCode, Uri,
    header::{AUTHORIZATION, COOKIE, LINK, LOCATION, PROXY_AUTHORIZATION, RETRY_AFTER},
};
use serde_json::{Value, json};
use tokio::{
    net::TcpListener,
    time::{Instant, sleep, timeout},
};

const ORG: &str = "org_1";
const SECRET: &str = "synthetic-resolved-value";

struct FixedDns(Vec<SocketAddr>);

#[async_trait]
impl DnsResolver for FixedDns {
    async fn resolve(&self, _: &str, _: u16) -> Result<Vec<SocketAddr>, HttpError> {
        Ok(self.0.clone())
    }
}

struct TestServer {
    addr: SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

impl TestServer {
    async fn start(router: Router) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        Self { addr, task }
    }

    fn config(&self) -> HttpClientConfig {
        HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [self.addr].into(),
                ..SsrfPolicy::default()
            },
            ..HttpClientConfig::default()
        }
    }

    fn client(&self, config: HttpClientConfig) -> HttpClient {
        HttpClient::new(config)
            .unwrap()
            .with_dns_resolver(Arc::new(FixedDns(vec![self.addr])))
    }

    fn request(&self, path: &str) -> HttpRequest {
        HttpRequest::new(
            Method::GET,
            format!("http://source.test:{}{path}", self.addr.port()),
        )
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[tokio::test]
async fn private_hosts_are_blocked_even_with_a_public_dns_answer() {
    let policy = SsrfPolicy::default();
    let dns = FixedDns(vec!["8.8.8.8:443".parse().unwrap()]);
    for host in [
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.1.1",
        "192.88.99.1",
        "169.254.169.254",
        "100.64.0.1",
        "0.0.0.0",
        "224.0.0.1",
        "[::1]",
        "[fe80::1]",
        "[fec0::1]",
        "[feff:ffff::1]",
        "[fc00::1]",
        "[::]",
        "2130706433",
        "0x7f000001",
        "0177.0.0.1",
        "127.1",
        "[::ffff:127.0.0.1]",
        "[::ffff:169.254.169.254]",
        "api.internal",
        "api.local",
        "api.localdomain",
        "api.LAN.",
        "api.corp",
        "api.intranet",
        "api.localhost",
        "api.home.arpa",
        "LOCALHOST.",
        "metadata",
        "metadata.google.internal",
        "metadata.goog",
        "instance-data",
    ] {
        let err = validate_and_resolve_url(&format!("https://{host}/"), &policy, &dns)
            .await
            .unwrap_err();
        assert_eq!(err, HttpError::SsrfBlocked, "{host}");
    }
    for url in [
        "http://example.com",
        "ftp://example.com",
        "file:///tmp/test",
        "https://user:pass@example.com/",
    ] {
        assert_eq!(
            validate_and_resolve_url(url, &policy, &dns)
                .await
                .unwrap_err(),
            HttpError::SsrfBlocked
        );
    }
    let valid = validate_and_resolve_url("https://public.test", &policy, &dns)
        .await
        .unwrap();
    assert_eq!(valid.pinned_addrs, dns.0);
    assert_eq!(valid.port, 443);
}

#[tokio::test]
async fn pinned_dns_reaches_the_test_server_for_absolute_and_idn_hosts() {
    let server = TestServer::start(Router::new().route(
        "/",
        get(|headers: HeaderMap| async move { headers["host"].to_str().unwrap().to_owned() }),
    ))
    .await;
    let client = server.client(server.config());
    for (host, expected) in [
        ("example.test.", "example.test."),
        ("bücher.test", "xn--bcher-kva.test"),
    ] {
        let request = HttpRequest::new(Method::GET, format!("http://{host}/"));
        let response = client.execute(ORG, request).await.unwrap();
        assert_eq!(response.body, expected);
    }
}

#[tokio::test]
async fn rejects_empty_and_mixed_dns_results_in_either_order() {
    let policy = SsrfPolicy::default();
    let public = "8.8.8.8:443".parse().unwrap();
    let private = "[::1]:443".parse().unwrap();
    for (addresses, expected) in [
        (vec![public, private], HttpError::SsrfBlocked),
        (vec![private, public], HttpError::SsrfBlocked),
        (vec![], HttpError::DnsResolutionFailed),
    ] {
        let err = validate_and_resolve_url("https://source.test", &policy, &FixedDns(addresses))
            .await
            .unwrap_err();
        assert_eq!(err, expected);
    }
}

#[tokio::test]
async fn redirect_and_page_targets_are_checked_before_connecting() {
    let server = TestServer::start(
        Router::new()
            .route(
                "/metadata",
                get(|| async {
                    (
                        StatusCode::FOUND,
                        [(LOCATION, "http://169.254.169.254/latest/meta-data/")],
                    )
                }),
            )
            .route(
                "/loopback",
                get(|| async { (StatusCode::FOUND, [(LOCATION, "http://127.0.0.1/")]) }),
            )
            .route(
                "/cycle",
                get(|| async { (StatusCode::FOUND, [(LOCATION, "/cycle")]) }),
            )
            .route(
                "/link",
                get(|| async { [(LINK, "<http://127.0.0.1/>; rel=next")] }),
            ),
    )
    .await;
    let client = server.client(server.config());
    for path in ["/metadata", "/loopback"] {
        assert_eq!(
            client.execute(ORG, server.request(path)).await.unwrap_err(),
            HttpError::SsrfBlocked
        );
    }
    let err = client
        .execute_paginated(ORG, server.request("/link"), PaginationMode::LinkHeader)
        .await
        .unwrap_err();
    assert_eq!(err, HttpError::SsrfBlocked);
    assert_eq!(
        client
            .execute(ORG, server.request("/cycle"))
            .await
            .unwrap_err(),
        HttpError::TooManyRedirects
    );
}

struct SyntheticSecrets;

#[async_trait]
impl SecretResolver for SyntheticSecrets {
    async fn resolve_for_host(
        &self,
        org_id: &str,
        secret_ref: &str,
        target_host: &str,
    ) -> Result<SecretValue, HttpError> {
        assert_eq!(org_id, ORG);
        if target_host != "source.test" {
            return Err(HttpError::SecretResolutionFailed);
        }
        match secret_ref {
            "connect:test/token" => Ok(SecretValue::new(SECRET)),
            "connect:test/invalid" => Ok(SecretValue::new(format!("{SECRET}\r\n"))),
            _ => Err(HttpError::RequestFailed),
        }
    }
}

fn with_credentials(mut request: HttpRequest) -> HttpRequest {
    let auth =
        serde_json::from_value(json!({"$secretRef":"connect:test/token", "prefix":"Bearer "}))
            .unwrap();
    request.headers.insert("Authorization".into(), auth);
    for name in ["X-Api-Key", "Cookie", "Proxy-Authorization"] {
        request.headers.insert(
            name.into(),
            HeaderValueSpec::SecretRef {
                secret_ref: "connect:test/token".into(),
                prefix: None,
            },
        );
    }
    request
}

#[tokio::test]
async fn credential_headers_require_secret_references() {
    let client = HttpClient::new(HttpClientConfig::default())
        .unwrap()
        .with_dns_resolver(Arc::new(FixedDns(vec![])));
    for name in [
        "Authorization",
        "X-Api-Key",
        "Cookie",
        "proxy-AUTHORIZATION",
        "Api-Key",
        "X-Auth-Token",
        "X-Provider-KEY",
        "X-App-Token",
        "Provider-Api-Key",
        "Session-Token",
    ] {
        let mut request = HttpRequest::new(Method::GET, "https://source.test/");
        request
            .headers
            .insert(name.into(), HeaderValueSpec::Literal("test-only".into()));
        assert_eq!(
            client.execute(ORG, request).await.unwrap_err(),
            HttpError::InvalidConfig,
            "{name}"
        );
    }
}

#[tokio::test]
async fn credentials_stay_on_origin_and_diagnostics_omit_reflections() {
    let server = TestServer::start(
        Router::new()
            .route(
                "/same",
                get(|| async { (StatusCode::FOUND, [(LOCATION, "/echo")]) }),
            )
            .route(
                "/cross",
                get(|| async { (StatusCode::FOUND, [(LOCATION, "http://other.test/echo")]) }),
            )
            .route(
                "/next",
                get(|| async { [(LINK, "<http://other.test/echo>; rel=\"next\"")] }),
            )
            .route(
                "/echo",
                get(|headers: HeaderMap| async move {
                    let auth = headers
                        .get(AUTHORIZATION)
                        .map(|v| v.to_str().unwrap())
                        .unwrap_or_default();
                    let body = json!({
                        "auth": auth,
                        "cookie": headers.contains_key(COOKIE),
                        "proxy": headers.contains_key(PROXY_AUTHORIZATION),
                        "key": headers.contains_key("x-api-key"),
                    });
                    ([("x-echo", auth.to_owned())], Json(body))
                }),
            ),
    )
    .await;
    let client = server
        .client(server.config())
        .with_secret_resolver(Arc::new(SyntheticSecrets));
    let request = with_credentials(server.request("/same"));
    let response = client.execute(ORG, request.clone()).await.unwrap();
    let echoed: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(
        echoed,
        json!({"auth":format!("Bearer {SECRET}"), "cookie":true, "proxy":true, "key":true})
    );
    assert_eq!(response.trace.redirects, 1);
    let trace = serde_json::to_string(&response.trace).unwrap();
    assert!(!format!("{request:?}{response:?}{trace}").contains(SECRET));
    let redacted = SecretValue::new(SECRET);
    assert_eq!(format!("{redacted} {redacted:?}"), "[REDACTED] [REDACTED]");

    let cross = client
        .execute(ORG, with_credentials(server.request("/cross")))
        .await
        .unwrap();
    let pages = client
        .execute_paginated(
            ORG,
            with_credentials(server.request("/next")),
            PaginationMode::LinkHeader,
        )
        .await
        .unwrap();
    for response in [&cross, &pages.pages[1]] {
        assert_eq!(
            serde_json::from_slice::<Value>(&response.body).unwrap(),
            json!({"auth":"", "cookie":false, "proxy":false, "key":false})
        );
    }
    for secret_ref in ["connect:test/invalid", "connect:test/missing"] {
        let mut invalid = request.clone();
        invalid.headers.insert(
            "Authorization".into(),
            HeaderValueSpec::SecretRef {
                secret_ref: secret_ref.into(),
                prefix: None,
            },
        );
        let error = client.execute(ORG, invalid).await.unwrap_err();
        assert_eq!(error.code(), "SECRET_RESOLUTION_FAILED");
        assert!(!format!("{error:?}{error}").contains(SECRET));
    }
}

#[tokio::test]
async fn redirect_method_and_body_follow_status_semantics() {
    let server = TestServer::start(
        Router::new()
            .route(
                "/{status}",
                any(|uri: Uri| async move {
                    let status = StatusCode::from_bytes(&uri.path().as_bytes()[1..]).unwrap();
                    (status, [(LOCATION, "/echo")])
                }),
            )
            .route(
                "/echo",
                any(
                    |method: Method, headers: HeaderMap, body: Bytes| async move {
                        Json(json!([
                            method.as_str(),
                            headers.contains_key("content-type"),
                            body.len()
                        ]))
                    },
                ),
            ),
    )
    .await;
    let client = server.client(server.config());
    for (path, method, expected) in [
        ("/301", Method::POST, json!(["GET", false, 0])),
        ("/302", Method::POST, json!(["GET", false, 0])),
        ("/303", Method::PUT, json!(["GET", false, 0])),
        ("/307", Method::POST, json!(["POST", true, 3])),
        ("/308", Method::PUT, json!(["PUT", true, 3])),
    ] {
        let mut request = server.request(path);
        request.method = method;
        request.body = Some(Bytes::from_static(b"abc"));
        request.headers.insert(
            "Content-Type".into(),
            HeaderValueSpec::Literal("text/plain".into()),
        );
        let response = client.execute(ORG, request).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&response.body).unwrap(),
            expected
        );
    }
}

#[tokio::test]
async fn cross_origin_redirects_and_links_do_not_replay_writes() {
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = hits.clone();
    let server = TestServer::start(
        Router::new()
            .route(
                "/307",
                any(|| async {
                    (
                        StatusCode::TEMPORARY_REDIRECT,
                        [(LOCATION, "http://other.test/echo")],
                    )
                }),
            )
            .route(
                "/308",
                any(|| async {
                    (
                        StatusCode::PERMANENT_REDIRECT,
                        [(LOCATION, "http://other.test/echo")],
                    )
                }),
            )
            .route(
                "/link",
                any(|| async { [(LINK, "<http://other.test/echo>; rel=next")] }),
            )
            .route(
                "/echo",
                any(move |headers: HeaderMap, body: Bytes| {
                    counter.fetch_add(1, Ordering::SeqCst);
                    async move { Json(json!([body.len(), headers.contains_key("content-type")])) }
                }),
            ),
    )
    .await;
    let client = server.client(server.config());
    let write = |path| {
        let mut request = server.request(path);
        request.method = Method::POST;
        request.body = Some(Bytes::from_static(b"private"));
        request.headers.insert(
            "Content-Type".into(),
            HeaderValueSpec::Literal("text/plain".into()),
        );
        request
    };
    for path in ["/307", "/308"] {
        assert_eq!(
            client.execute(ORG, write(path)).await.unwrap_err(),
            HttpError::RedirectBlocked
        );
    }
    assert_eq!(
        client
            .execute_paginated(ORG, write("/link"), PaginationMode::LinkHeader)
            .await
            .unwrap_err(),
        HttpError::InvalidConfig
    );
    let mut marked_idempotent = write("/link");
    marked_idempotent.side_effects = Some(SideEffects::Idempotent);
    assert_eq!(
        client
            .execute_paginated(ORG, marked_idempotent, PaginationMode::LinkHeader)
            .await
            .unwrap_err(),
        HttpError::InvalidConfig
    );
    let mut non_idempotent_get = server.request("/link");
    non_idempotent_get.side_effects = Some(SideEffects::NonIdempotent);
    assert_eq!(
        client
            .execute_paginated(ORG, non_idempotent_get, PaginationMode::LinkHeader)
            .await
            .unwrap_err(),
        HttpError::InvalidConfig
    );
    assert_eq!(hits.load(Ordering::SeqCst), 0);

    let pages = client
        .execute_paginated(ORG, server.request("/link"), PaginationMode::LinkHeader)
        .await
        .unwrap();
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    assert_eq!(
        serde_json::from_slice::<Value>(&pages.pages[1].body).unwrap(),
        json!([0, false])
    );
}

#[tokio::test]
async fn response_limits_abort_before_the_server_finishes() {
    for response in [
        "HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n",
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n1234\r\n5\r\n56789\r\n",
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            stream.readable().await.unwrap();
            stream.writable().await.unwrap();
            assert_eq!(
                stream.try_write(response.as_bytes()).unwrap(),
                response.len()
            );
            std::future::pending::<()>().await;
            drop(stream);
        });
        let server = TestServer { addr, task };
        let mut config = server.config();
        config.max_response_bytes = 8;
        let client = server.client(config);
        let result = timeout(
            Duration::from_secs(3),
            client.execute(ORG, server.request("/")),
        )
        .await
        .unwrap();
        let error = result.unwrap_err();
        assert_eq!(error, HttpError::ResponseTooLarge);
        assert_eq!(error.code(), "RESPONSE_TOO_LARGE");
    }
}

#[tokio::test]
async fn too_many_requests_retries_only_safe_or_explicitly_idempotent_requests() {
    for (method, effects, expected_calls) in [
        (Method::GET, None, 2),
        (Method::POST, None, 1),
        (Method::POST, Some(SideEffects::NonIdempotent), 1),
        (Method::GET, Some(SideEffects::NonIdempotent), 1),
        (Method::POST, Some(SideEffects::Idempotent), 2),
    ] {
        let attempts = Arc::new(AtomicUsize::new(0));
        let counter = attempts.clone();
        let server = TestServer::start(Router::new().route(
            "/",
            any(move || {
                let attempt = counter.fetch_add(1, Ordering::SeqCst);
                async move {
                    let status = if attempt == 0 {
                        StatusCode::TOO_MANY_REQUESTS
                    } else {
                        StatusCode::OK
                    };
                    (status, [(RETRY_AFTER, "30")])
                }
            }),
        ))
        .await;
        let mut config = server.config();
        config.max_retry_after_sec = 0;
        let client = server.client(config);
        let mut request = server.request("/");
        request.method = method;
        request.side_effects = effects;
        let response = timeout(Duration::from_secs(3), client.execute(ORG, request))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(attempts.load(Ordering::SeqCst), expected_calls);
        assert_eq!(response.trace.retries, expected_calls - 1);
        assert_eq!(
            response.status,
            if expected_calls == 1 {
                StatusCode::TOO_MANY_REQUESTS
            } else {
                StatusCode::OK
            }
        );
    }
}

#[tokio::test]
async fn retry_budget_is_bounded_and_rechecks_dns() {
    struct ChangingDns {
        calls: AtomicUsize,
        addr: SocketAddr,
    }

    #[async_trait]
    impl DnsResolver for ChangingDns {
        async fn resolve(&self, _: &str, _: u16) -> Result<Vec<SocketAddr>, HttpError> {
            if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                Ok(vec![self.addr])
            } else {
                Ok(vec!["10.0.0.1:80".parse().unwrap()])
            }
        }
    }

    let server = TestServer::start(Router::new().route(
        "/",
        get(|| async { (StatusCode::TOO_MANY_REQUESTS, [(RETRY_AFTER, "0")]) }),
    ))
    .await;
    let mut config = server.config();
    config.max_retries = 2;
    let client = server.client(config);
    let response = client.execute(ORG, server.request("/")).await.unwrap();
    assert_eq!(response.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(response.trace.retries, 2);
    let client = client.with_dns_resolver(Arc::new(ChangingDns {
        calls: AtomicUsize::new(0),
        addr: server.addr,
    }));
    assert_eq!(
        client.execute(ORG, server.request("/")).await.unwrap_err(),
        HttpError::SsrfBlocked
    );
}

fn cursor_mode() -> PaginationMode {
    PaginationMode::JsonCursor {
        cursor_path: "meta.next".into(),
        query_param: "cursor".into(),
    }
}

#[tokio::test]
async fn pagination_follows_link_relations_and_replaces_cursor_without_losing_query() {
    let server = TestServer::start(Router::new()
        .route("/cursor", get(|uri: Uri| async move {
            let (page, next) = match uri.query() {
                Some("keep=yes&cursor=first") => (1, json!("a & b")),
                Some("keep=yes&cursor=a+%26+b") => (2, json!(3)),
                Some("keep=yes&cursor=3") => (3, Value::Null),
                _ => panic!("unexpected cursor query"),
            };
            Json(json!({"page":page, "meta":{"next":next}}))
        }))
        .route("/links", get(|| async {
            ([(LINK, r#"</prev>; rel="prev", </two,a>; title="a,b; rel=last"; rel="NEXT alternate""#)], Json(json!({"page":1})))
        }))
        .route("/two,a", get(|| async {
            ([(LINK, "</prev>; rel=prev"), (LINK, "<three>; rel=next")], Json(json!({"page":2})))
        }))
        .route("/three", get(|| async { Json(json!({"page":3})) }))).await;
    for (path, mode) in [
        ("/cursor?keep=yes&cursor=first", cursor_mode()),
        ("/links", PaginationMode::LinkHeader),
    ] {
        for cap in [1, 2, 3, 4] {
            let mut config = server.config();
            config.max_pages = cap;
            let result = server
                .client(config)
                .execute_paginated(ORG, server.request(path), mode.clone())
                .await
                .unwrap();
            assert_eq!(result.pages.len(), cap.min(3));
            assert_eq!(result.truncated, cap < 3);
            let mut bytes = 0;
            for (index, page) in result.pages.iter().enumerate() {
                assert_eq!(
                    serde_json::from_slice::<Value>(&page.body).unwrap()["page"],
                    index + 1
                );
                bytes += page.body.len();
            }
            assert_eq!(result.total_bytes, bytes);
        }
    }
}

#[tokio::test]
async fn pagination_checks_total_bytes_and_malformed_cursors() {
    let server = TestServer::start(
        Router::new()
            .route("/", get(|| async { ([(LINK, "</>; rel=next")], "1234") }))
            .route("/bad", get(|| async { Json(json!({"meta":{"next":[]}})) })),
    )
    .await;
    let mut config = server.config();
    config.max_total_bytes = 7;
    let err = server
        .client(config)
        .execute_paginated(ORG, server.request("/"), PaginationMode::LinkHeader)
        .await
        .unwrap_err();
    assert_eq!(err, HttpError::ResponseTooLarge);
    let err = server
        .client(server.config())
        .execute_paginated(ORG, server.request("/bad"), cursor_mode())
        .await
        .unwrap_err();
    assert_eq!(err, HttpError::PaginationError);
}

#[tokio::test]
async fn total_deadline_spans_redirects_retries_and_pagination() {
    let server = TestServer::start(
        Router::new()
            .route(
                "/redirect",
                get(|| async {
                    sleep(Duration::from_millis(150)).await;
                    (StatusCode::FOUND, [(LOCATION, "/end")])
                }),
            )
            .route(
                "/retry",
                get(|| async {
                    sleep(Duration::from_millis(150)).await;
                    (StatusCode::TOO_MANY_REQUESTS, [(RETRY_AFTER, "0")])
                }),
            )
            .route(
                "/pages",
                get(|| async {
                    sleep(Duration::from_millis(150)).await;
                    [(LINK, "</end>; rel=next")]
                }),
            )
            .route(
                "/end",
                get(|| async { sleep(Duration::from_millis(150)).await }),
            ),
    )
    .await;
    let mut config = server.config();
    config.max_total_ms = 240;
    let client = server.client(config);
    for path in ["/redirect", "/retry"] {
        assert_eq!(
            client.execute(ORG, server.request(path)).await.unwrap_err(),
            HttpError::Timeout
        );
    }
    assert_eq!(
        client
            .execute_paginated(ORG, server.request("/pages"), PaginationMode::LinkHeader)
            .await
            .unwrap_err(),
        HttpError::Timeout
    );
}

#[tokio::test]
async fn retry_after_larger_than_remaining_budget_fails_without_sleeping() {
    let server = TestServer::start(Router::new().route(
        "/",
        get(|| async { (StatusCode::TOO_MANY_REQUESTS, [(RETRY_AFTER, "10")]) }),
    ))
    .await;
    let mut config = server.config();
    config.max_total_ms = 5_000;
    config.max_retry_after_sec = 1;
    let client = server.client(config);
    let result = timeout(
        Duration::from_secs(2),
        client.execute(ORG, server.request("/")),
    )
    .await
    .unwrap();
    assert_eq!(result.unwrap_err(), HttpError::Timeout);
}

#[tokio::test(start_paused = true)]
async fn total_deadline_includes_dns_and_secret_resolution() {
    struct Slow;

    #[async_trait]
    impl DnsResolver for Slow {
        async fn resolve(&self, _: &str, _: u16) -> Result<Vec<SocketAddr>, HttpError> {
            sleep(Duration::from_millis(60)).await;
            Ok(vec!["8.8.8.8:443".parse().unwrap()])
        }
    }

    #[async_trait]
    impl SecretResolver for Slow {
        async fn resolve_for_host(
            &self,
            _: &str,
            _: &str,
            _: &str,
        ) -> Result<SecretValue, HttpError> {
            sleep(Duration::from_millis(60)).await;
            Err(HttpError::SecretResolutionFailed)
        }
    }

    assert!(matches!(
        HttpClient::new(HttpClientConfig {
            max_total_ms: 0,
            ..Default::default()
        }),
        Err(HttpError::InvalidConfig)
    ));
    for max_total_ms in [30, 100] {
        let client = HttpClient::new(HttpClientConfig {
            max_total_ms,
            ..Default::default()
        })
        .unwrap()
        .with_dns_resolver(Arc::new(Slow))
        .with_secret_resolver(Arc::new(Slow));
        let request = with_credentials(HttpRequest::new(Method::GET, "https://source.test/"));
        let start = Instant::now();
        assert_eq!(
            client.execute(ORG, request).await.unwrap_err(),
            HttpError::Timeout
        );
        assert!(start.elapsed() <= Duration::from_millis(max_total_ms + 1));
    }
}

#[tokio::test]
async fn rejects_invalid_configuration_and_times_out_stalled_servers() {
    for timeout_ms in [0, 60_001] {
        let config = HttpClientConfig {
            timeout_ms,
            ..HttpClientConfig::default()
        };
        assert!(matches!(
            HttpClient::new(config),
            Err(HttpError::InvalidConfig)
        ));
    }
    let server =
        TestServer::start(Router::new().route("/", get(std::future::pending::<String>))).await;
    let mut config = server.config();
    config.timeout_ms = 100;
    let client = server.client(config);
    assert_eq!(
        client.execute(ORG, server.request("/")).await.unwrap_err(),
        HttpError::Timeout
    );
    assert_eq!(
        client
            .execute("bad/org", server.request("/"))
            .await
            .unwrap_err(),
        HttpError::InvalidConfig
    );
    for name in ["Host", "Content-Length", "Transfer-Encoding"] {
        let mut request = server.request("/");
        request
            .headers
            .insert(name.to_owned(), HeaderValueSpec::Literal("bad".into()));
        assert_eq!(
            client.execute(ORG, request).await.unwrap_err(),
            HttpError::InvalidConfig
        );
    }
}

#[tokio::test]
async fn offset_pagination_honors_short_page_has_more_and_per_request_max_pages() {
    let server = TestServer::start(Router::new().route(
        "/items",
        get(|uri: Uri| async move {
            let parsed = url::Url::parse(&format!("http://source.test{uri}")).unwrap();
            let offset: usize = parsed
                .query_pairs()
                .find(|(k, _)| k == "offset")
                .and_then(|(_, v)| v.parse().ok())
                .unwrap_or(0);
            let limit: usize = parsed
                .query_pairs()
                .find(|(k, _)| k == "limit")
                .and_then(|(_, v)| v.parse().ok())
                .unwrap_or(2);
            let all = ["a", "b", "c", "d", "e"];
            let slice: Vec<&str> = all.iter().skip(offset).take(limit).copied().collect();
            let has_more = offset + slice.len() < all.len();
            Json(json!({ "items": slice, "has_more": has_more, "offset": offset }))
        }),
    ))
    .await;
    let client = server.client(server.config());
    let mode = PaginationMode::Offset {
        offset_param: "offset".into(),
        limit_param: Some("limit".into()),
        limit: 2,
        start_offset: Some(0),
        items_path: Some("items".into()),
        has_more_path: Some("has_more".into()),
    };

    let full = client
        .execute_paginated_with_limit(
            ORG,
            server.request("/items?status=open"),
            mode.clone(),
            Some(5),
        )
        .await
        .unwrap();
    assert_eq!(full.pages.len(), 3);
    assert!(!full.truncated);
    let collected: Vec<Value> = full
        .pages
        .iter()
        .map(|p| serde_json::from_slice(&p.body).unwrap())
        .collect();
    assert_eq!(collected[0]["items"], json!(["a", "b"]));
    assert_eq!(collected[1]["items"], json!(["c", "d"]));
    assert_eq!(collected[2]["items"], json!(["e"]));

    let capped = client
        .execute_paginated_with_limit(ORG, server.request("/items"), mode.clone(), Some(2))
        .await
        .unwrap();
    assert_eq!(capped.pages.len(), 2);
    assert!(capped.truncated);

    assert_eq!(
        client
            .execute_paginated_with_limit(ORG, server.request("/items"), mode.clone(), Some(0))
            .await
            .unwrap_err(),
        HttpError::InvalidConfig
    );
    assert_eq!(
        client
            .execute_paginated_with_limit(ORG, server.request("/items"), mode, Some(99))
            .await
            .unwrap_err(),
        HttpError::InvalidConfig
    );
}

#[tokio::test]
async fn retry_after_http_date_retries_read_only_requests() {
    let attempts = Arc::new(AtomicUsize::new(0));
    let counter = attempts.clone();
    let server = TestServer::start(Router::new().route(
        "/dated",
        get(move || {
            let counter = counter.clone();
            async move {
                if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                    (
                        StatusCode::TOO_MANY_REQUESTS,
                        [(RETRY_AFTER, "Thu, 01 Jan 1970 00:00:00 GMT")],
                        "slow down",
                    )
                        .into_response()
                } else {
                    (StatusCode::OK, "ok").into_response()
                }
            }
        }),
    ))
    .await;
    let client = server.client(server.config());
    let res = client.execute(ORG, server.request("/dated")).await.unwrap();
    assert_eq!(res.status, StatusCode::OK);
    assert_eq!(res.trace.retries, 1);
    assert_eq!(attempts.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn offset_pagination_continues_short_page_when_has_more_is_true() {
    let seen_offsets = Arc::new(std::sync::Mutex::new(Vec::<usize>::new()));
    let seen_offsets_ref = seen_offsets.clone();
    let server = TestServer::start(
        Router::new()
            .route(
                "/filtered",
                get(move |uri: Uri| {
                    let seen = seen_offsets_ref.clone();
                    async move {
                        let parsed = url::Url::parse(&format!("http://source.test{uri}")).unwrap();
                        let offset: usize = parsed
                            .query_pairs()
                            .find(|(k, _)| k == "page[offset]")
                            .and_then(|(_, v)| v.parse().ok())
                            .unwrap_or(0);
                        seen.lock().unwrap().push(offset);
                        match offset {
                            0 => Json(json!({ "items": ["a", "b"], "has_more": true })),
                            2 => Json(json!({ "items": ["c"], "has_more": false })),
                            _ => Json(json!({ "items": [], "has_more": false })),
                        }
                    }
                }),
            )
            .route(
                "/stalled",
                get(|| async { Json(json!({ "items": [], "has_more": true })) }),
            ),
    )
    .await;
    let client = server.client(server.config());
    let mode = PaginationMode::Offset {
        offset_param: "page[offset]".into(),
        limit_param: Some("page[limit]".into()),
        limit: 5,
        start_offset: Some(0),
        items_path: Some("items".into()),
        has_more_path: Some("has_more".into()),
    };
    let res = client
        .execute_paginated_with_limit(ORG, server.request("/filtered"), mode.clone(), Some(4))
        .await
        .unwrap();
    assert_eq!(res.pages.len(), 2);
    assert!(!res.truncated);
    assert_eq!(*seen_offsets.lock().unwrap(), vec![0, 2]);
    assert_eq!(
        serde_json::from_slice::<Value>(&res.pages[1].body).unwrap()["items"],
        json!(["c"])
    );
    assert_eq!(
        client
            .execute_paginated_with_limit(ORG, server.request("/stalled"), mode, Some(4))
            .await
            .unwrap_err(),
        HttpError::PaginationError
    );
}

#[tokio::test]
async fn secret_resolver_receives_validated_target_host() {
    struct HostBoundSecrets;

    #[async_trait]
    impl SecretResolver for HostBoundSecrets {
        async fn resolve_for_host(
            &self,
            org_id: &str,
            secret_ref: &str,
            target_host: &str,
        ) -> Result<SecretValue, HttpError> {
            assert_eq!(org_id, ORG);
            if secret_ref == "connect:test/token" && target_host == "source.test" {
                Ok(SecretValue::new(SECRET))
            } else {
                Err(HttpError::SecretResolutionFailed)
            }
        }
    }

    let server = TestServer::start(
        Router::new()
            .route(
                "/check",
                get(|headers: HeaderMap| async move {
                    Json(json!({
                        "auth": headers
                            .get(AUTHORIZATION)
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or_default(),
                        "custom": headers
                            .get("x-custom-token")
                            .and_then(|v| v.to_str().ok())
                            .unwrap_or_default(),
                    }))
                }),
            )
            .route(
                "/redirect-cross",
                get(|| async { (StatusCode::FOUND, [(LOCATION, "http://other.test/check")]) }),
            )
            .route(
                "/link-cross",
                get(|| async {
                    (
                        [(LINK, "<http://other.test/check>; rel=\"next\"")],
                        Json(json!({ "page": 1 })),
                    )
                }),
            ),
    )
    .await;
    let client = server
        .client(server.config())
        .with_secret_resolver(Arc::new(HostBoundSecrets));

    let attach_secrets = |mut req: HttpRequest| {
        req.headers.insert(
            "Authorization".into(),
            HeaderValueSpec::SecretRef {
                secret_ref: "connect:test/token".into(),
                prefix: Some("Bearer ".into()),
            },
        );
        req.headers.insert(
            "X-Custom-Token".into(),
            HeaderValueSpec::SecretRef {
                secret_ref: "connect:test/token".into(),
                prefix: None,
            },
        );
        req
    };

    let ok = client
        .execute(ORG, attach_secrets(server.request("/check")))
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&ok.body).unwrap(),
        json!({ "auth": format!("Bearer {SECRET}"), "custom": SECRET })
    );

    let redirected = client
        .execute(ORG, attach_secrets(server.request("/redirect-cross")))
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&redirected.body).unwrap(),
        json!({ "auth": "", "custom": "" })
    );

    let linked = client
        .execute_paginated(
            ORG,
            attach_secrets(server.request("/link-cross")),
            PaginationMode::LinkHeader,
        )
        .await
        .unwrap();
    assert_eq!(linked.pages.len(), 2);
    assert_eq!(
        serde_json::from_slice::<Value>(&linked.pages[1].body).unwrap(),
        json!({ "auth": "", "custom": "" })
    );

    let blocked = attach_secrets(HttpRequest::new(
        Method::GET,
        format!("http://other.test:{}/check", server.addr.port()),
    ));
    assert_eq!(
        client.execute(ORG, blocked).await.unwrap_err(),
        HttpError::SecretResolutionFailed
    );
}

#[tokio::test]
async fn http_client_preserves_connect_secret_broker_unsupported_error() {
    struct UnsupportedBrokerResolver;

    #[async_trait]
    impl SecretResolver for UnsupportedBrokerResolver {
        async fn resolve_for_host(
            &self,
            _org_id: &str,
            _secret_ref: &str,
            _target_host: &str,
        ) -> Result<SecretValue, HttpError> {
            Err(HttpError::ConnectSecretBrokerUnsupported)
        }
    }

    let server =
        TestServer::start(Router::new().route("/ok", get(|| async { StatusCode::OK }))).await;
    let client = server
        .client(server.config())
        .with_secret_resolver(Arc::new(UnsupportedBrokerResolver));
    let mut req = server.request("/ok");
    req.headers.insert(
        "authorization".into(),
        HeaderValueSpec::SecretRef {
            secret_ref: "connect:primary/stripe.key".into(),
            prefix: Some("Bearer ".into()),
        },
    );
    let err = client.execute(ORG, req).await.unwrap_err();
    assert_eq!(err, HttpError::ConnectSecretBrokerUnsupported);
    assert_eq!(err.code(), "CONNECT_SECRET_BROKER_UNSUPPORTED");
    assert!(err.to_string().contains("/api/credentials/resolve"));
}
