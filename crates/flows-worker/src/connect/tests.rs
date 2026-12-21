use std::sync::{Arc, Mutex};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
};
use serde_json::json;
use tokio::{net::TcpListener, task::JoinHandle};

use super::*;

fn echo_tool() -> Value {
    json!({"name":"echo","inputSchema":{"type":"object"}})
}

#[derive(Default)]
struct Log {
    requests: usize,
    calls: usize,
    invalid_headers: usize,
    sessions: BTreeMap<String, (String, String)>,
    listings: usize,
    tools: Option<Vec<Value>>,
    fail_next: Option<&'static str>,
    rpc_error: bool,
    require_input: bool,
    keys: BTreeMap<u64, (Option<String>, Option<String>)>,
}

#[derive(Clone)]
struct Server {
    expected: HeaderMap,
    stateful: bool,
    log: Arc<Mutex<Log>>,
}

async fn rpc(
    State(server): State<Server>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> impl IntoResponse {
    let mut log = server.log.lock().unwrap();
    log.requests += 1;
    if server
        .expected
        .iter()
        .any(|(k, v)| headers.get(k) != Some(v))
    {
        log.invalid_headers += 1;
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let method = request["method"].as_str().unwrap();
    let route = (
        headers["x-archway-org-id"].to_str().unwrap().to_owned(),
        headers["x-archway-connect-profile"]
            .to_str()
            .unwrap()
            .to_owned(),
    );
    let key = headers
        .get("idempotency-key")
        .map(|v| v.to_str().unwrap().to_owned());
    let meta = request["params"]["_meta"]["idempotencyKey"]
        .as_str()
        .map(str::to_owned);
    if method != "tools/call" && (key.is_some() || meta.is_some()) {
        log.invalid_headers += 1;
        return StatusCode::BAD_REQUEST.into_response();
    }
    if server.stateful
        && matches!(
            method,
            "tools/list" | "tools/call" | "notifications/initialized"
        )
    {
        let session = headers.get("mcp-session-id").and_then(|h| h.to_str().ok());
        if session.and_then(|id| log.sessions.get(id)) != Some(&route) {
            log.invalid_headers += 1;
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    let mut session_id = None;
    let result = match method {
        "initialize" => {
            let id = format!("session-{}", log.sessions.len());
            log.sessions.insert(id.clone(), route);
            session_id = server.stateful.then_some(id);
            json!({
                "protocolVersion": request["params"]["protocolVersion"],
                "serverInfo":{"name":"echo","version":"1.0.0"},
                "capabilities":{"tools":{}}
            })
        }
        "notifications/initialized" => return StatusCode::ACCEPTED.into_response(),
        "tools/list" => {
            log.listings += 1;
            let tools = log.tools.clone().unwrap_or_else(|| vec![echo_tool()]);
            json!({"tools":tools, "ttlMs":60000})
        }
        "tools/call" if request["params"]["name"] == "echo" => {
            log.calls += 1;
            if log.rpc_error {
                return Json(json!({
                    "jsonrpc":"2.0","id":request["id"],
                    "error":{"code":-32602,"message":"Invalid arguments"}
                }))
                .into_response();
            }
            if let Some(index) = request["params"]["arguments"]["index"].as_u64() {
                log.keys.insert(index, (key, meta));
            }
            if log.require_input {
                json!({"resultType":"input_required","requestState":"next"})
            } else {
                json!({"content":[], "structuredContent":request["params"]["arguments"]})
            }
        }
        _ => {
            return Json(json!({
                "jsonrpc":"2.0", "id":request["id"],
                "error":{"code":-32601,"message":"Method not found"}
            }))
            .into_response();
        }
    };
    if log.fail_next == Some(method) {
        log.fail_next = None;
        return StatusCode::NOT_FOUND.into_response();
    }
    let mut response =
        Json(json!({"jsonrpc":"2.0","id":request["id"],"result":result})).into_response();
    if let Some(id) = session_id {
        response
            .headers_mut()
            .insert("mcp-session-id", id.parse().unwrap());
    }
    response
}

pub(crate) struct MockConnect {
    pub endpoint: ConnectEndpoint,
    log: Arc<Mutex<Log>>,
    server: JoinHandle<()>,
}

impl Drop for MockConnect {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl MockConnect {
    pub async fn start(org: &str, profile: &str, bearer: &str) -> Self {
        Self::start_server(Some((org, profile)), bearer, false).await
    }

    async fn start_server(route: Option<(&str, &str)>, bearer: &str, stateful: bool) -> Self {
        let mut expected = HeaderMap::new();
        expected.insert("authorization", format!("Bearer {bearer}").parse().unwrap());
        if let Some((org, profile)) = route {
            expected.insert("x-archway-org-id", org.parse().unwrap());
            expected.insert("x-archway-connect-profile", profile.parse().unwrap());
        }
        let log = Arc::new(Mutex::new(Log::default()));
        let app = Router::new().route("/", post(rpc)).with_state(Server {
            expected,
            stateful,
            log: log.clone(),
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            endpoint: ConnectEndpoint {
                url,
                bearer: bearer.to_owned(),
            },
            log,
            server,
        }
    }

    pub fn pin() -> String {
        tool_digest(&echo_tool()).unwrap()
    }

    pub fn count(&self) -> usize {
        self.log.lock().unwrap().calls
    }

    pub fn requests(&self) -> usize {
        self.log.lock().unwrap().requests
    }
}

#[tokio::test]
async fn isolated_org_and_profile_endpoints_receive_only_their_own_headers() {
    let a = MockConnect::start("org-a", "primary", "first").await;
    let b = MockConnect::start("org-b", "primary", "second").await;
    let secondary = MockConnect::start("org-a", "secondary", "third").await;
    let mut resolver = ConnectEndpointResolver::multi_tenant(BTreeMap::from([(
        ("org-a".into(), "primary".into()),
        a.endpoint.clone(),
    )]));
    resolver.bind("org-b", "primary", b.endpoint.clone());
    for (org, profile) in [("org-a", "other"), ("org-c", "primary")] {
        let error = resolver.resolve(org, profile).unwrap_err();
        assert_eq!(error.code(), "CONNECT_PROFILE_UNCONFIGURED");
        assert!(error.is_provably_pre_send());
    }
    let client = ConnectClient::with_resolver(resolver.with_binding(
        "org-a",
        "secondary",
        secondary.endpoint.clone(),
    ));
    for (org, profile) in [
        ("org-a", "primary"),
        ("org-b", "primary"),
        ("org-a", "secondary"),
    ] {
        let args = json!({"source":org});
        let call = client
            .prepare(
                org,
                profile,
                "echo",
                &MockConnect::pin(),
                args.clone(),
                None,
            )
            .await
            .unwrap();
        assert_eq!(call.invoke().await.unwrap(), args);
    }
    for mock in [a, b, secondary] {
        assert!(mock.requests() >= 2);
        assert_eq!(mock.count(), 1);
        assert_eq!(mock.log.lock().unwrap().invalid_headers, 0);
    }
}

#[tokio::test]
async fn invalid_routing_identifiers_are_rejected_even_with_a_dev_fallback() {
    let mock = MockConnect::start("org", "primary", "dev").await;
    let client = ConnectClient::new(&mock.endpoint.url, &mock.endpoint.bearer);
    for (org, slug) in [
        ("", "primary"),
        ("org\n", "primary"),
        ("org:bad", "primary"),
        (&"a".repeat(129), "primary"),
        ("org", ""),
        ("org", "bad slug"),
    ] {
        assert!(matches!(
            client
                .prepare(org, slug, "echo", &MockConnect::pin(), json!({}), None)
                .await,
            Err(ConnectError::InvalidArgs)
        ));
    }
    assert_eq!(mock.requests(), 0);
}

async fn echo(client: &ConnectClient) -> Result<Value, ConnectError> {
    client
        .prepare_read("org", "primary", "echo", &MockConnect::pin(), json!({}))
        .await?
        .invoke()
        .await
}

#[tokio::test]
async fn session_reuse_reduces_warm_requests_to_list_and_call_or_just_call() {
    for (ttl, per_call) in [(Duration::ZERO, 2), (Duration::from_secs(30), 1)] {
        let mock = MockConnect::start("org", "primary", "dev").await;
        let client = ConnectClient::new(&mock.endpoint.url, "dev").with_schema_cache_ttl(ttl);
        assert_eq!(echo(&client).await.unwrap(), json!({}));
        assert_eq!(mock.requests(), 5);
        for _ in 0..4 {
            let before = mock.requests();
            assert_eq!(echo(&client.clone()).await.unwrap(), json!({}));
            assert_eq!(mock.requests() - before, per_call);
        }
        let log = mock.log.lock().unwrap();
        assert_eq!(log.sessions.len(), 1);
        assert_eq!(log.calls, 5);
    }
}

#[tokio::test]
async fn rpc_tool_error_keeps_the_session_for_the_next_call() {
    let mock = MockConnect::start_server(Some(("org", "primary")), "dev", true).await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev");
    mock.log.lock().unwrap().rpc_error = true;
    assert!(matches!(echo(&client).await, Err(ConnectError::ToolError)));
    mock.log.lock().unwrap().rpc_error = false;
    assert_eq!(echo(&client).await.unwrap(), json!({}));
    let log = mock.log.lock().unwrap();
    assert_eq!(log.calls, 2);
    assert_eq!(log.sessions.len(), 1);
}

#[tokio::test]
async fn concurrent_keys_are_per_call_and_absent_from_discovery() {
    let mock = MockConnect::start("org", "primary", "dev").await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev")
        .with_schema_cache_ttl(Duration::from_secs(30));
    let keys = [Some("first"), None, Some("third"), Some("fourth"), None];
    futures::future::join_all(keys.iter().enumerate().map(|(index, &key)| {
        let client = client.clone();
        async move {
            let args = json!({"index":index});
            let prepared = client
                .prepare(
                    "org",
                    "primary",
                    "echo",
                    &MockConnect::pin(),
                    args.clone(),
                    key,
                )
                .await
                .unwrap();
            assert_eq!(prepared.invoke().await.unwrap(), args);
        }
    }))
    .await;
    let log = mock.log.lock().unwrap();
    assert_eq!(log.invalid_headers, 0);
    assert_eq!(log.sessions.len(), 1);
    assert_eq!(log.listings, keys.len());
    for (index, key) in keys.iter().enumerate() {
        let (header, meta) = &log.keys[&(index as u64)];
        assert_eq!(header.as_deref(), *key);
        assert_eq!(meta.as_deref(), *key);
    }
}

#[tokio::test]
async fn same_endpoint_and_bearer_still_isolate_sessions_and_schema_by_org_and_profile() {
    let mock = MockConnect::start_server(None, "dev", true).await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev")
        .with_schema_cache_ttl(Duration::from_secs(30));
    let routes = [
        ("org", "primary"),
        ("org-b", "primary"),
        ("org", "secondary"),
    ];
    for (org, profile) in routes.iter().chain(routes.iter()) {
        let prepared = client
            .prepare_read(org, profile, "echo", &MockConnect::pin(), json!({}))
            .await
            .unwrap();
        prepared.invoke().await.unwrap();
    }
    let log = mock.log.lock().unwrap();
    assert_eq!(log.invalid_headers, 0);
    assert_eq!(log.calls, 6);
    assert_eq!(log.sessions.len(), 3);
    assert_eq!(log.listings, 3);
    for (org, profile) in routes {
        assert!(log.sessions.values().any(|(o, p)| o == org && p == profile));
    }
}

fn drifted() -> Value {
    let mut tool = echo_tool();
    tool["description"] = json!("changed");
    tool
}

#[tokio::test]
async fn writes_always_check_live_schema_even_after_a_cached_read() {
    let mock = MockConnect::start("org", "primary", "dev").await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev")
        .with_schema_cache_ttl(Duration::from_secs(30));
    echo(&client).await.unwrap();
    mock.log.lock().unwrap().tools = Some(vec![drifted()]);
    echo(&client).await.unwrap();
    assert_eq!(mock.log.lock().unwrap().listings, 1);
    for key in [Some("write"), None] {
        let write = client
            .prepare(
                "org",
                "primary",
                "echo",
                &MockConnect::pin(),
                json!({}),
                key,
            )
            .await;
        assert!(matches!(write, Err(ConnectError::SchemaHashMismatch)));
    }
    let log = mock.log.lock().unwrap();
    assert_eq!(log.listings, 3);
    assert_eq!(log.calls, 2);
}

#[tokio::test]
async fn drift_is_detected_immediately_by_default_and_after_ttl_even_with_server_cache_hint() {
    for ttl in [Duration::ZERO, Duration::from_millis(60)] {
        let mock = MockConnect::start("org", "primary", "dev").await;
        let mut client = ConnectClient::new(&mock.endpoint.url, "dev");
        if !ttl.is_zero() {
            client = client.with_schema_cache_ttl(ttl);
        }
        echo(&client).await.unwrap();
        mock.log.lock().unwrap().tools = Some(vec![drifted()]);
        if !ttl.is_zero() {
            echo(&client).await.unwrap();
            assert_eq!(mock.log.lock().unwrap().listings, 1);
            tokio::time::sleep(ttl).await;
        }
        assert!(matches!(
            echo(&client).await,
            Err(ConnectError::SchemaHashMismatch)
        ));
        assert_eq!(mock.log.lock().unwrap().listings, 2);
    }
}

#[tokio::test]
async fn mismatching_or_missing_cached_pin_forces_one_live_check() {
    let mock = MockConnect::start("org", "primary", "dev").await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev")
        .with_schema_cache_ttl(Duration::from_secs(30));
    echo(&client).await.unwrap();
    mock.log.lock().unwrap().tools = Some(vec![drifted()]);
    let new_pin = tool_digest(&drifted()).unwrap();
    drop(
        client
            .prepare_read("org", "primary", "echo", &new_pin, json!({}))
            .await
            .unwrap(),
    );
    assert_eq!(mock.log.lock().unwrap().listings, 2);
    mock.log.lock().unwrap().tools = Some(vec![]);
    assert!(matches!(
        echo(&client).await,
        Err(ConnectError::ToolNotFound)
    ));
    assert_eq!(mock.log.lock().unwrap().listings, 3);
    mock.log.lock().unwrap().tools = Some(vec![echo_tool(), echo_tool()]);
    assert!(matches!(
        echo(&client).await,
        Err(ConnectError::SchemaHashMismatch)
    ));
    assert_eq!(mock.log.lock().unwrap().listings, 4);
    mock.log.lock().unwrap().tools = None;
    echo(&client).await.unwrap();
    assert_eq!(mock.log.lock().unwrap().listings, 5);
    assert_eq!(mock.count(), 2);
}

#[tokio::test]
async fn expired_session_reconnects_on_list_and_never_replays_a_sent_call() {
    let mock = MockConnect::start_server(Some(("org", "primary")), "dev", true).await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev");
    echo(&client).await.unwrap();
    mock.log.lock().unwrap().fail_next = Some("tools/list");
    echo(&client).await.unwrap();
    assert_eq!(mock.log.lock().unwrap().sessions.len(), 2);
    assert_eq!(mock.log.lock().unwrap().listings, 3);
    assert_eq!(mock.count(), 2);
    mock.log.lock().unwrap().fail_next = Some("tools/call");
    let write = client
        .prepare(
            "org",
            "primary",
            "echo",
            &MockConnect::pin(),
            json!({}),
            Some("single-write"),
        )
        .await
        .unwrap();
    assert!(matches!(write.invoke().await, Err(ConnectError::Transport)));
    assert_eq!(mock.count(), 3);
    assert_eq!(mock.log.lock().unwrap().sessions.len(), 2);
    echo(&client).await.unwrap();
    assert_eq!(mock.log.lock().unwrap().sessions.len(), 3);
    assert_eq!(mock.count(), 4);
}

#[tokio::test]
async fn input_required_is_not_an_authorization_to_send_a_second_call() {
    let mock = MockConnect::start("org", "primary", "dev").await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev");
    mock.log.lock().unwrap().require_input = true;
    assert!(matches!(echo(&client).await, Err(ConnectError::Transport)));
    assert_eq!(mock.count(), 1);
}

#[tokio::test]
async fn only_the_get_stream_outlives_the_request_deadline() {
    use axum::response::sse::{Event, Sse};
    use futures::StreamExt;
    use rmcp::transport::streamable_http_client::{
        StreamableHttpClient, StreamableHttpError, StreamableHttpPostResponse,
    };

    async fn delayed_event() -> impl IntoResponse {
        Sse::new(futures::stream::once(async {
            tokio::time::sleep(TIMEOUT * 2).await;
            Ok::<_, std::convert::Infallible>(Event::default().data("alive"))
        }))
    }

    let app = Router::new()
        .route("/", post(delayed_event).get(delayed_event))
        .route(
            "/stalled",
            post(std::future::pending::<StatusCode>).delete(std::future::pending::<StatusCode>),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url: Arc<str> = format!("http://{}/", listener.local_addr().unwrap()).into();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let client = ConnectClient::new(&url, "dev");
    let http = PooledConnectHttp::new(client.http.unwrap(), "org", "primary").unwrap();
    let mut stream = http
        .get_stream(url.clone(), None, None, None, HashMap::new())
        .await
        .unwrap();
    let ping = || serde_json::from_value(json!({"jsonrpc":"2.0","id":1,"method":"ping"})).unwrap();
    let response = http
        .post_message(url.clone(), ping(), None, None, HashMap::new())
        .await
        .unwrap();
    let StreamableHttpPostResponse::Sse(mut post, _) = response else {
        panic!("expected a request-scoped SSE stream");
    };
    tokio::time::pause();
    tokio::time::advance(TIMEOUT + Duration::from_secs(1)).await;
    let event = stream.next().await.unwrap().unwrap();
    assert_eq!(event.data.as_deref(), Some("alive"));
    assert!(!matches!(post.next().await, Some(Ok(_))));

    let stalled: Arc<str> = format!("{url}stalled").into();
    let post = http.post_message(stalled.clone(), ping(), None, None, HashMap::new());
    assert!(matches!(
        timeout(TIMEOUT * 2, post).await,
        Ok(Err(StreamableHttpError::Io(error))) if error.kind() == std::io::ErrorKind::TimedOut
    ));
    let delete = http.delete_session(stalled, "session".into(), None, HashMap::new());
    assert!(matches!(
        timeout(TIMEOUT * 2, delete).await,
        Ok(Err(StreamableHttpError::Io(error))) if error.kind() == std::io::ErrorKind::TimedOut
    ));
    server.abort();
}
