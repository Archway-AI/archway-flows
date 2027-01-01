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
    json!({
        "name": "echo",
        "inputSchema": {"type": "object"},
        "annotations": {"readOnlyHint": true, "destructiveHint": false}
    })
}

#[derive(Default)]
struct Log {
    requests: usize,
    calls: usize,
    invalid_headers: usize,
    sessions: BTreeMap<String, (String, String)>,
    listings: usize,
    tools: Option<Vec<Value>>,
    list_meta: Option<Value>,
    initialize_meta: Option<Value>,
    fail_next: Option<&'static str>,
    rpc_error: bool,
    tool_result: Option<Value>,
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
            let mut init = json!({
                "protocolVersion": request["params"]["protocolVersion"],
                "serverInfo":{"name":"echo","version":"1.0.0"},
                "capabilities":{"tools":{}}
            });
            if let Some(meta) = log.initialize_meta.clone() {
                init["_meta"] = meta;
            }
            init
        }
        "notifications/initialized" => return StatusCode::ACCEPTED.into_response(),
        "tools/list" => {
            log.listings += 1;
            let tools = log.tools.clone().unwrap_or_else(|| vec![echo_tool()]);
            let mut res = json!({"tools":tools, "ttlMs":60000});
            if let Some(meta) = log.list_meta.clone() {
                res["_meta"] = meta;
            }
            res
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
            if let Some(custom) = log.tool_result.clone() {
                custom
            } else if log.require_input {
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

    pub fn set_tool_result(&self, result: Option<Value>) {
        self.log.lock().unwrap().tool_result = result;
    }

    pub fn set_list_meta(&self, meta: Option<Value>) {
        self.log.lock().unwrap().list_meta = meta;
    }

    pub fn set_initialize_meta(&self, meta: Option<Value>) {
        self.log.lock().unwrap().initialize_meta = meta;
    }

    pub fn set_tools(&self, tools: Option<Vec<Value>>) {
        self.log.lock().unwrap().tools = tools;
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
    let err = echo(&client).await.unwrap_err();
    assert_eq!(err.code(), "CONNECT_TOOL_ERROR");
    assert_eq!(err.detail(), Some("Invalid arguments"));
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

#[tokio::test]
async fn list_tools_returns_canonical_digests_skips_duplicates_and_enforces_tenant_isolation() {
    let valid_tool = json!({
        "name": "shopify_get_order",
        "title": "Get Order",
        "description": "Fetch an order by ID",
        "inputSchema": {
            "type": "object",
            "properties": { "order_id": { "type": "string" } },
            "required": ["order_id"]
        },
        "outputSchema": {
            "type": "object",
            "properties": { "id": { "type": "string" }, "total_cents": { "type": "integer" } }
        },
        "annotations": {
            "readOnlyHint": true,
            "destructiveHint": false,
            "idempotentHint": true,
            "openWorldHint": false
        }
    });
    let expected_hash = tool_digest(&valid_tool).unwrap();
    let unannotated_tool = json!({
        "name": "plain_lookup",
        "description": "  Keep leading and trailing whitespace  ",
        "inputSchema": { "type": "object", "properties": { "id": { "type": "string" } } }
    });
    let expected_unannotated_hash = tool_digest(&unannotated_tool).unwrap();
    let dup_a = json!({"name": "dup_tool", "inputSchema": {"type": "object"}});
    let dup_b = json!({"name": "dup_tool", "inputSchema": {"type": "object"}});
    let bad_name = json!({"name": "bad tool name!", "inputSchema": {"type": "object"}});
    let server = MockConnect::start_server(Some(("org_a", "primary")), "tok", true).await;
    server.log.lock().unwrap().tools =
        Some(vec![valid_tool, unannotated_tool, dup_a, dup_b, bad_name]);

    let mut resolver = ConnectEndpointResolver::new();
    resolver.bind("org_a", "primary", server.endpoint.clone());
    let client = ConnectClient::with_resolver(resolver);

    let discovery = client.list_tools("org_a", "primary").await.unwrap();
    assert_eq!(discovery.tools.len(), 2);
    assert_eq!(discovery.skipped_count, 3);
    assert!(!discovery.truncated);

    assert_eq!(discovery.tools[0].name, "shopify_get_order");
    assert_eq!(discovery.tools[0].schema_hash, expected_hash);
    assert_eq!(
        tool_digest(&serde_json::to_value(&discovery.tools[0]).unwrap()).unwrap(),
        expected_hash
    );
    assert_eq!(
        discovery.tools[0]
            .annotations
            .as_ref()
            .and_then(|a| a.get("readOnlyHint")),
        Some(&json!(true))
    );
    assert!(discovery.tools[0].output_schema.is_some());

    assert_eq!(discovery.tools[1].name, "plain_lookup");
    assert_eq!(
        expected_unannotated_hash,
        "sha256:4024f2b3f31425b37019f4b0efae1843db554cef52d8bda9f0b355e5c69db3d2"
    );
    assert_eq!(discovery.tools[1].schema_hash, expected_unannotated_hash);
    assert_eq!(discovery.tools[1].annotations, None);
    assert_eq!(
        discovery.tools[1].description.as_deref(),
        Some("  Keep leading and trailing whitespace  ")
    );
    assert_eq!(
        tool_digest(&serde_json::to_value(&discovery.tools[1]).unwrap()).unwrap(),
        expected_unannotated_hash
    );

    // Unannotated tools must fail closed on read-only execution and only run on the live write path.
    let read_rejected = client
        .prepare_read(
            "org_a",
            "primary",
            "plain_lookup",
            &expected_unannotated_hash,
            json!({"id": "1"}),
        )
        .await;
    assert!(matches!(
        read_rejected,
        Err(ConnectError::MutatingToolForbidden)
    ));
    assert_eq!(server.count(), 0);

    // Discovery uses a dedicated session pool separate from workflow execution sessions.
    let exec_call = client
        .prepare(
            "org_a",
            "primary",
            "plain_lookup",
            &expected_unannotated_hash,
            json!({"id": "1"}),
            None,
        )
        .await;
    assert!(exec_call.is_ok());
    assert_eq!(server.log.lock().unwrap().sessions.len(), 2);

    assert!(matches!(
        client.list_tools("org_b", "primary").await,
        Err(ConnectError::ProfileUnconfigured)
    ));
}

#[tokio::test]
async fn prepare_read_rejects_mutating_destructive_and_partial_annotations() {
    for annotations in [
        json!({"readOnlyHint": false, "destructiveHint": false}),
        json!({"readOnlyHint": true, "destructiveHint": true}),
        json!({"idempotentHint": true}),
        json!({}),
    ] {
        let tool = json!({
            "name": "echo",
            "inputSchema": {"type": "object"},
            "annotations": annotations
        });
        let pin = tool_digest(&tool).unwrap();
        let mock = MockConnect::start("org", "primary", "dev").await;
        mock.log.lock().unwrap().tools = Some(vec![tool]);
        let client = ConnectClient::new(&mock.endpoint.url, "dev");
        let res = client
            .prepare_read("org", "primary", "echo", &pin, json!({}))
            .await;
        assert!(matches!(res, Err(ConnectError::MutatingToolForbidden)));
        let live_ro_res = client
            .prepare_classified(
                "org",
                "primary",
                "echo",
                &pin,
                json!({}),
                LiveCallOptions {
                    idempotency_key: Some("k1"),
                    policy: CallPolicy {
                        require_read_only: true,
                        require_idempotent: false,
                    },
                },
            )
            .await;
        assert!(matches!(
            live_ro_res,
            Err(ConnectError::MutatingToolForbidden)
        ));
        assert_eq!(mock.count(), 0);
    }

    for non_idemp_tool in [
        json!({"name": "echo", "inputSchema": {"type": "object"}}),
        json!({"name": "echo", "inputSchema": {"type": "object"}, "annotations": {}}),
        json!({"name": "echo", "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": false, "destructiveHint": false}}),
        json!({"name": "echo", "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": false, "idempotentHint": false, "destructiveHint": false}}),
        json!({"name": "echo", "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": false, "idempotentHint": true, "destructiveHint": true}}),
    ] {
        let pin = tool_digest(&non_idemp_tool).unwrap();
        let mock = MockConnect::start("org", "primary", "dev").await;
        mock.log.lock().unwrap().tools = Some(vec![non_idemp_tool]);
        let client = ConnectClient::new(&mock.endpoint.url, "dev");
        let rejected = client
            .prepare_classified(
                "org",
                "primary",
                "echo",
                &pin,
                json!({}),
                LiveCallOptions {
                    idempotency_key: None,
                    policy: CallPolicy {
                        require_read_only: false,
                        require_idempotent: true,
                    },
                },
            )
            .await;
        assert!(matches!(rejected, Err(ConnectError::MutatingToolForbidden)));
        assert_eq!(mock.count(), 0);
    }

    // Legacy read preparation without strict policy stays compatible with pre-deploy unannotated tools.
    let legacy_unannotated = json!({"name": "echo", "inputSchema": {"type": "object"}});
    let legacy_pin = tool_digest(&legacy_unannotated).unwrap();
    let legacy_mock = MockConnect::start("org", "primary", "dev").await;
    legacy_mock.log.lock().unwrap().tools = Some(vec![legacy_unannotated]);
    let legacy_client = ConnectClient::new(&legacy_mock.endpoint.url, "dev");
    assert!(
        legacy_client
            .prepare_read_with_policy(
                "org",
                "primary",
                "echo",
                &legacy_pin,
                json!({}),
                CallPolicy::default(),
            )
            .await
            .is_ok()
    );

    let idemp_tool = json!({
        "name": "echo",
        "inputSchema": {"type": "object"},
        "annotations": {"readOnlyHint": false, "idempotentHint": true, "destructiveHint": false}
    });
    let idemp_pin = tool_digest(&idemp_tool).unwrap();
    let mock = MockConnect::start("org", "primary", "dev").await;
    mock.log.lock().unwrap().tools = Some(vec![idemp_tool]);
    let client = ConnectClient::new(&mock.endpoint.url, "dev");
    assert!(
        client
            .prepare_classified(
                "org",
                "primary",
                "echo",
                &idemp_pin,
                json!({}),
                LiveCallOptions {
                    idempotency_key: None,
                    policy: CallPolicy {
                        require_read_only: false,
                        require_idempotent: true,
                    },
                },
            )
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn dynamic_store_outage_falls_back_only_in_single_tenant_dev() {
    let endpoint = ConnectEndpoint {
        url: "http://127.0.0.1:9/mcp".into(),
        bearer: "dev".into(),
    };
    let down = || Arc::new(ConnectBindingStore::new("http://127.0.0.1:1", "secret"));
    let dev =
        ConnectEndpointResolver::single_tenant_dev(endpoint.clone()).with_dynamic_bindings(down());
    let resolved = dev.resolve_endpoint("shop", "primary").await.unwrap();
    assert_eq!(resolved.bearer, "dev");
    let prod = ConnectEndpointResolver::multi_tenant(BTreeMap::new()).with_dynamic_bindings(down());
    assert_eq!(
        prod.resolve_endpoint("shop", "primary")
            .await
            .unwrap_err()
            .code(),
        "CONNECT_TRANSPORT"
    );
}

#[tokio::test]
async fn mcp_tool_error_preserves_safe_structured_provider_detail() {
    let mock = MockConnect::start("org", "primary", "dev").await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev");

    // Structured JSON payload in structuredContent.
    mock.log.lock().unwrap().tool_result = Some(json!({
        "isError": true,
        "content": [],
        "structuredContent": {
            "code": "PROVIDER_UNCONFIGURED",
            "message": "Slack token not set"
        }
    }));
    let err = echo(&client).await.unwrap_err();
    assert_eq!(err.code(), "CONNECT_TOOL_ERROR");
    assert!(!err.is_provably_pre_send());
    assert_eq!(
        err.detail(),
        Some("PROVIDER_UNCONFIGURED: Slack token not set")
    );
    assert_eq!(
        err.to_string(),
        "CONNECT_TOOL_ERROR: PROVIDER_UNCONFIGURED: Slack token not set"
    );

    // Structured JSON encoded inside MCP text content block (e.g. Shopify userErrors).
    mock.log.lock().unwrap().tool_result = Some(json!({
        "isError": true,
        "content": [{
            "type": "text",
            "text": serde_json::to_string(&json!({
                "code": "SHOPIFY_USER_ERRORS",
                "userErrors": [{"field": ["id"], "message": "Order already refunded"}]
            })).unwrap()
        }]
    }));
    let err = echo(&client).await.unwrap_err();
    assert_eq!(err.code(), "CONNECT_TOOL_ERROR");
    assert_eq!(
        err.detail(),
        Some("SHOPIFY_USER_ERRORS: Order already refunded")
    );

    // Plain multi-line text content block is collapsed to a single line and bounded to 300 chars.
    let long_tail = "x".repeat(350);
    mock.log.lock().unwrap().tool_result = Some(json!({
        "isError": true,
        "content": [{
            "type": "text",
            "text": format!("PROVIDER_UNCONFIGURED:\n\tSlack token not set {long_tail}")
        }]
    }));
    let err = echo(&client).await.unwrap_err();
    assert_eq!(err.code(), "CONNECT_TOOL_ERROR");
    let detail = err.detail().expect("bounded detail");
    assert!(detail.starts_with("PROVIDER_UNCONFIGURED: Slack token not set "));
    assert!(!detail.contains('\n'));
    assert!(!detail.contains('\t'));
    assert_eq!(detail.chars().count(), MAX_TOOL_ERROR_DETAIL_CHARS);
}

#[tokio::test]
async fn mcp_tool_error_redacts_raw_secrets_fail_closed() {
    let mock = MockConnect::start("org", "primary", "dev").await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev");

    let shpat = format!("{}{}", "shpat_", "0123456789abcdef".repeat(2));
    let sk_proj = format!("{}{}", "sk-proj-", "a".repeat(30));
    let late_secret_padding = "a".repeat(320);

    for (label, payload) in [
        (
            "shopify_admin_token_in_text",
            json!({
                "isError": true,
                "content": [{
                    "type": "text",
                    "text": format!("Shopify auth failed for token {shpat}")
                }]
            }),
        ),
        (
            "openai_project_key_in_structured_json",
            json!({
                "isError": true,
                "content": [],
                "structuredContent": {
                    "code": "INVALID_API_KEY",
                    "message": format!("Rejected key {sk_proj}")
                }
            }),
        ),
        (
            "secret_past_truncation_boundary",
            json!({
                "isError": true,
                "content": [{
                    "type": "text",
                    "text": format!("Upstream error {late_secret_padding} {shpat}")
                }]
            }),
        ),
        (
            "raw_json_fallback_with_sensitive_key",
            json!({
                "isError": true,
                "content": [],
                "structuredContent": {
                    "apiKey": "raw-unprefixed-secret-value"
                }
            }),
        ),
    ] {
        mock.log.lock().unwrap().tool_result = Some(payload);
        let err = echo(&client).await.unwrap_err();
        assert_eq!(err.code(), "CONNECT_TOOL_ERROR", "{label}");
        assert_eq!(err.detail(), Some(REDACTED_TOOL_ERROR_DETAIL), "{label}");
        let rendered = err.to_string();
        assert!(!rendered.contains("shpat_"), "{label}: {rendered}");
        assert!(!rendered.contains("sk-proj-"), "{label}: {rendered}");
        assert!(
            !rendered.contains("raw-unprefixed-secret-value"),
            "{label}: {rendered}"
        );
    }
}

#[test]
fn extract_tool_output_with_meta_detects_simulated_demo_calls_without_mutating_value() {
    #[derive(Clone, Default)]
    struct BufferWriter(Arc<Mutex<Vec<u8>>>);

    struct BufferGuard(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for BufferGuard {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for BufferWriter {
        type Writer = BufferGuard;

        fn make_writer(&'a self) -> Self::Writer {
            BufferGuard(self.0.clone())
        }
    }

    let run_with_logs = |tool: &str, payload: Value| -> (ToolCallOutput, String) {
        let buffer = BufferWriter::default();
        let subscriber = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::WARN)
            .with_ansi(false)
            .with_writer(buffer.clone())
            .finish();
        let parsed: CallToolResult = serde_json::from_value(payload).unwrap();
        let out = tracing::subscriber::with_default(subscriber, || {
            extract_tool_output_with_meta(tool, parsed)
        })
        .unwrap();
        let logs = String::from_utf8(buffer.0.lock().unwrap().clone()).unwrap();
        (out, logs)
    };

    // 1. `_meta: { simulated: true, mode: "demo" }` marks `simulated = true` while preserving `value` untouched.
    let expected = json!({"refundId": "ref_demo_1", "amountCents": 1500});
    let (demo_structured, demo_logs) = run_with_logs(
        "shopify.create_refund",
        json!({
            "content": [],
            "structuredContent": expected,
            "_meta": {"simulated": true, "mode": "demo"}
        }),
    );
    assert!(demo_structured.simulated);
    assert_eq!(demo_structured.value, expected);
    assert!(
        demo_logs.contains(
            "connect tool executed in demo/simulated mode; no external provider mutation occurred"
        ),
        "expected simulated warning log, got: {demo_logs}"
    );
    assert!(demo_logs.contains("shopify.create_refund"), "{demo_logs}");
    assert!(demo_logs.contains("simulated=true"), "{demo_logs}");

    // 2. JSON text content block with `_meta.simulated: true` also sets `simulated = true` and preserves `value`.
    let (demo_text, text_logs) = run_with_logs(
        "stripe.issue_refund",
        json!({
            "content": [{"type": "text", "text": serde_json::to_string(&expected).unwrap()}],
            "_meta": {"simulated": true}
        }),
    );
    assert!(demo_text.simulated);
    assert_eq!(demo_text.value, expected);
    assert!(text_logs.contains("stripe.issue_refund"), "{text_logs}");

    // 3. `_meta.mode == "demo"` alone also triggers `simulated = true`.
    let (mode_only, mode_logs) = run_with_logs(
        "shopify.cancel_order",
        json!({
            "content": [],
            "structuredContent": expected,
            "_meta": {"mode": "demo"}
        }),
    );
    assert!(mode_only.simulated);
    assert_eq!(mode_only.value, expected);
    assert!(mode_logs.contains("shopify.cancel_order"), "{mode_logs}");

    // 4. Normal live CallToolResult without `_meta.simulated` sets `simulated = false` and emits no warning.
    for (label, payload) in [
        (
            "no_meta",
            json!({
                "content": [],
                "structuredContent": expected
            }),
        ),
        (
            "live_meta",
            json!({
                "content": [],
                "structuredContent": expected,
                "_meta": {"simulated": false, "mode": "live"}
            }),
        ),
    ] {
        let (live, live_logs) = run_with_logs("shopify.create_refund", payload);
        assert!(!live.simulated, "{label}");
        assert_eq!(live.value, expected, "{label}");
        assert!(
            live_logs.is_empty(),
            "{label}: unexpected warn logs: {live_logs}"
        );
    }
}

#[tokio::test]
async fn invoke_with_meta_propagates_simulated_flag_over_mcp_wire_without_mutating_value() {
    let mock = MockConnect::start("org", "primary", "dev").await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev");

    // Demo/simulated MCP response over Streamable HTTP JSON-RPC.
    let expected = json!({"orderId": "ord_42", "status": "refunded"});
    mock.set_tool_result(Some(json!({
        "content": [],
        "structuredContent": expected,
        "_meta": {"simulated": true, "mode": "demo"}
    })));
    let demo_out = client
        .prepare(
            "org",
            "primary",
            "echo",
            &MockConnect::pin(),
            json!({}),
            None,
        )
        .await
        .unwrap()
        .invoke_with_meta()
        .await
        .unwrap();
    assert!(demo_out.simulated);
    assert_eq!(demo_out.value, expected);

    // Normal live MCP response without `_meta.simulated`.
    mock.set_tool_result(Some(json!({
        "content": [],
        "structuredContent": expected
    })));
    let live_out = client
        .prepare(
            "org",
            "primary",
            "echo",
            &MockConnect::pin(),
            json!({}),
            None,
        )
        .await
        .unwrap()
        .invoke_with_meta()
        .await
        .unwrap();
    assert!(!live_out.simulated);
    assert_eq!(live_out.value, expected);
}

#[tokio::test]
async fn list_tools_propagates_demo_and_live_runtime_mode_metadata() {
    let mock = MockConnect::start("org", "primary", "dev").await;
    let client = ConnectClient::new(&mock.endpoint.url, "dev");

    // 1. Combined demo metadata on tools/list sets demo_mode = true and runtime_mode = Some("demo").
    mock.set_list_meta(Some(json!({
        "mode": "demo",
        "demoMode": true,
        "simulated": true
    })));
    let demo = client.list_tools("org", "primary").await.unwrap();
    assert!(demo.demo_mode);
    assert_eq!(demo.runtime_mode.as_deref(), Some("demo"));
    let demo_json = serde_json::to_value(&demo).unwrap();
    assert_eq!(demo_json["demoMode"], json!(true));
    assert_eq!(demo_json["runtimeMode"], json!("demo"));

    // 2. Explicit live metadata on tools/list sets demo_mode = false and runtime_mode = Some("live").
    mock.set_list_meta(Some(json!({
        "mode": "live",
        "demoMode": false
    })));
    let live = client.list_tools("org", "primary").await.unwrap();
    assert!(!live.demo_mode);
    assert_eq!(live.runtime_mode.as_deref(), Some("live"));
    let live_json = serde_json::to_value(&live).unwrap();
    assert_eq!(live_json["demoMode"], json!(false));
    assert_eq!(live_json["runtimeMode"], json!("live"));

    // 3. Individual demo signals and contradictory live+demo metadata all resolve fail-closed to demo.
    for (label, meta) in [
        ("demoMode_only", json!({"demoMode": true})),
        ("mode_demo_only", json!({"mode": "demo"})),
        ("simulated_only", json!({"simulated": true})),
        (
            "contradictory_live_and_demo",
            json!({"mode": "live", "demoMode": true}),
        ),
    ] {
        mock.set_list_meta(Some(meta));
        let discovered = client.list_tools("org", "primary").await.unwrap();
        assert!(discovered.demo_mode, "{label}");
        assert_eq!(discovered.runtime_mode.as_deref(), Some("demo"), "{label}");
    }

    // 4. Absent or non-explicit metadata resolves to demo_mode = false and runtime_mode = None.
    for (label, meta) in [
        ("no_meta", None),
        ("demoMode_false_only", Some(json!({"demoMode": false}))),
    ] {
        mock.set_list_meta(meta);
        let unspecified = client.list_tools("org", "primary").await.unwrap();
        assert!(!unspecified.demo_mode, "{label}");
        assert_eq!(unspecified.runtime_mode, None, "{label}");
        let serialized = serde_json::to_value(&unspecified).unwrap();
        assert_eq!(serialized["demoMode"], json!(false), "{label}");
        assert!(serialized.get("runtimeMode").is_none(), "{label}");
    }

    // 5. Legacy ConnectToolDiscovery JSON without demoMode/runtimeMode still deserializes cleanly.
    let legacy: ConnectToolDiscovery = serde_json::from_value(json!({
        "tools": [],
        "skippedCount": 0,
        "truncated": false
    }))
    .unwrap();
    assert!(!legacy.demo_mode);
    assert_eq!(legacy.runtime_mode, None);

    // 6. Tool-level _meta demo markers override absent or live list-level _meta.
    let mut demo_tool = echo_tool();
    demo_tool["_meta"] = json!({"demoMode": true});
    mock.set_tools(Some(vec![demo_tool]));
    mock.set_list_meta(Some(json!({"mode": "live", "demoMode": false})));
    let tool_meta_demo = client.list_tools("org", "primary").await.unwrap();
    assert!(tool_meta_demo.demo_mode);
    assert_eq!(tool_meta_demo.runtime_mode.as_deref(), Some("demo"));

    let mut simulated_tool = echo_tool();
    simulated_tool["_meta"] = json!({"simulated": true});
    mock.set_tools(Some(vec![simulated_tool]));
    mock.set_list_meta(None);
    let tool_meta_simulated = client.list_tools("org", "primary").await.unwrap();
    assert!(tool_meta_simulated.demo_mode);
    assert_eq!(tool_meta_simulated.runtime_mode.as_deref(), Some("demo"));

    // 7. Initialize-level _meta demo markers also surface during discovery.
    let init_mock = MockConnect::start("org", "primary", "dev").await;
    init_mock.set_initialize_meta(Some(json!({"mode": "demo"})));
    let init_client = ConnectClient::new(&init_mock.endpoint.url, "dev");
    let init_demo = init_client.list_tools("org", "primary").await.unwrap();
    assert!(init_demo.demo_mode);
    assert_eq!(init_demo.runtime_mode.as_deref(), Some("demo"));
}
