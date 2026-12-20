use std::sync::{Arc, Mutex};

use axum::{Json, Router, extract::State, http::StatusCode, response::IntoResponse, routing::post};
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
}

#[derive(Clone)]
struct Server {
    expected: HeaderMap,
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
    let result = match request["method"].as_str() {
        Some("initialize") => json!({
            "protocolVersion": request["params"]["protocolVersion"],
            "serverInfo":{"name":"echo","version":"1.0.0"},
            "capabilities":{"tools":{}}
        }),
        Some("notifications/initialized") => return StatusCode::ACCEPTED.into_response(),
        Some("tools/list") => json!({"tools":[echo_tool()]}),
        Some("tools/call") if request["params"]["name"] == "echo" => {
            log.calls += 1;
            json!({"content":[], "structuredContent":request["params"]["arguments"]})
        }
        _ => {
            return Json(json!({
                "jsonrpc":"2.0", "id":request["id"],
                "error":{"code":-32601,"message":"Method not found"}
            }))
            .into_response();
        }
    };
    Json(json!({"jsonrpc":"2.0","id":request["id"],"result":result})).into_response()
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
        let mut expected = HeaderMap::new();
        expected.insert("authorization", format!("Bearer {bearer}").parse().unwrap());
        expected.insert("x-archway-org-id", org.parse().unwrap());
        expected.insert("x-archway-connect-profile", profile.parse().unwrap());
        let log = Arc::new(Mutex::new(Log::default()));
        let app = Router::new().route("/", post(rpc)).with_state(Server {
            expected,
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
