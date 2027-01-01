use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use flows_kernel::canonical::tool_digest;
use rmcp::{
    ServiceExt,
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::oneshot, task::JoinHandle};

pub const BEARER: &str = "loopback-connect";

struct Call {
    args: Value,
    header: Option<String>,
    meta: Option<String>,
}

#[derive(Default)]
struct Tool {
    drift: bool,
    read_only_override: Option<bool>,
    input_schema_override: Option<Value>,
    next_output: Option<Value>,
    next_meta: Option<Value>,
    fail_after_send: bool,
    pause: Option<(oneshot::Sender<()>, oneshot::Receiver<()>)>,
    delay: Duration,
    calls: Vec<Call>,
}

#[derive(Default)]
pub struct InFlight {
    current: AtomicUsize,
    pub peak: AtomicUsize,
}

type Catalog = Arc<Mutex<BTreeMap<String, Tool>>>;

pub struct Connect {
    pub url: String,
    org: String,
    catalog: Catalog,
    #[allow(dead_code)]
    list_calls: Arc<AtomicUsize>,
    server: JoinHandle<()>,
}

impl Drop for Connect {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Connect {
    pub async fn start(org: &str) -> Self {
        Self::start_with_tracker(org, None).await
    }

    pub async fn start_with_tracker(org: &str, tracker: Option<Arc<InFlight>>) -> Self {
        flows_worker::init_crypto_provider();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/mcp", listener.local_addr().unwrap());
        let names = [
            "shopify_getOrder",
            "gorgias_addInternalNote",
            "slack_postMessage",
        ];
        let catalog = Arc::new(Mutex::new(
            names
                .into_iter()
                .map(|name| (name.to_owned(), Tool::default()))
                .collect(),
        ));
        let list_calls = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route("/api/mcp", post(rpc))
            .with_state(Endpoint {
                catalog: catalog.clone(),
                org: org.to_owned(),
                tracker,
                list_calls: list_calls.clone(),
            });
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            url,
            org: org.into(),
            catalog,
            list_calls,
            server,
        }
    }

    pub async fn pins(&self) -> BTreeMap<String, String> {
        let mut headers = HeaderMap::new();
        headers.insert("x-archway-org-id", self.org.parse().unwrap());
        headers.insert(
            "x-archway-connect-profile",
            "store-primary".parse().unwrap(),
        );
        let transport = StreamableHttpClientTransport::with_client(
            reqwest::Client::builder()
                .default_headers(headers)
                .build()
                .unwrap(),
            StreamableHttpClientTransportConfig::with_uri(self.url.as_str()).auth_header(BEARER),
        );
        let client = ().serve(transport).await.unwrap();
        let tools = client.list_all_tools().await.unwrap();
        client.cancel().await.unwrap();
        tools
            .iter()
            .map(|tool| {
                (
                    tool.name.to_string(),
                    tool_digest(&serde_json::to_value(tool).unwrap()).unwrap(),
                )
            })
            .collect()
    }

    pub fn drift(&self, tool: &str, enabled: bool) {
        self.catalog.lock().unwrap().get_mut(tool).unwrap().drift = enabled;
    }

    #[allow(dead_code)]
    pub fn set_read_only(&self, tool: &str, read_only: bool) {
        self.catalog
            .lock()
            .unwrap()
            .get_mut(tool)
            .unwrap()
            .read_only_override = Some(read_only);
    }

    #[allow(dead_code)]
    pub fn set_input_schema(&self, tool: &str, schema: Value) {
        self.catalog
            .lock()
            .unwrap()
            .get_mut(tool)
            .unwrap()
            .input_schema_override = Some(schema);
    }

    #[allow(dead_code)]
    pub fn list_count(&self) -> usize {
        self.list_calls.load(Ordering::SeqCst)
    }

    pub fn reply_once(&self, tool: &str, output: Value) {
        self.catalog
            .lock()
            .unwrap()
            .get_mut(tool)
            .unwrap()
            .next_output = Some(output);
    }

    #[allow(dead_code)]
    pub fn reply_once_with_meta(&self, tool: &str, output: Value, meta: Value) {
        let mut catalog = self.catalog.lock().unwrap();
        let entry = catalog.get_mut(tool).unwrap();
        entry.next_output = Some(output);
        entry.next_meta = Some(meta);
    }

    pub fn fail_after_send(&self, tool: &str, enabled: bool) {
        self.catalog
            .lock()
            .unwrap()
            .get_mut(tool)
            .unwrap()
            .fail_after_send = enabled;
    }

    pub fn pause_next(&self, tool: &str) -> (oneshot::Receiver<()>, oneshot::Sender<()>) {
        let (started, wait) = oneshot::channel();
        let (resume, paused) = oneshot::channel();
        self.catalog.lock().unwrap().get_mut(tool).unwrap().pause = Some((started, paused));
        (wait, resume)
    }

    pub fn delay(&self, tool: &str, duration: Duration) {
        self.catalog.lock().unwrap().get_mut(tool).unwrap().delay = duration;
    }

    pub fn count(&self, tool: &str) -> usize {
        self.catalog.lock().unwrap()[tool].calls.len()
    }

    pub fn args(&self, tool: &str) -> Vec<Value> {
        self.catalog.lock().unwrap()[tool]
            .calls
            .iter()
            .map(|call| call.args.clone())
            .collect()
    }

    pub fn keys(&self, tool: &str) -> Vec<(Option<String>, Option<String>)> {
        self.catalog.lock().unwrap()[tool]
            .calls
            .iter()
            .map(|call| (call.header.clone(), call.meta.clone()))
            .collect()
    }
}

#[derive(Clone)]
struct Endpoint {
    catalog: Catalog,
    org: String,
    tracker: Option<Arc<InFlight>>,
    list_calls: Arc<AtomicUsize>,
}

async fn rpc(
    State(Endpoint {
        catalog,
        org,
        tracker,
        list_calls,
    }): State<Endpoint>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    if headers
        .get("authorization")
        .is_none_or(|h| h != format!("Bearer {BEARER}").as_str())
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if headers
        .get("x-archway-org-id")
        .is_none_or(|h| h != org.as_str())
        || headers
            .get("x-archway-connect-profile")
            .is_none_or(|h| h != "store-primary")
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let id = &request["id"];
    let params = &request["params"];
    let mut pause = None;
    let mut delay = Duration::ZERO;
    let mut result = match request["method"].as_str() {
        Some("initialize") => json!({
            "protocolVersion": params["protocolVersion"],
            "serverInfo": {"name": "connect-loopback", "version": "1.0.0"},
            "capabilities": {"tools": {}}
        }),
        Some("notifications/initialized") => return StatusCode::ACCEPTED.into_response(),
        Some("tools/list") => {
            list_calls.fetch_add(1, Ordering::SeqCst);
            let tools: Vec<_> = catalog
                .lock()
                .unwrap()
                .iter()
                .map(|(name, tool)| {
                    let mut schema = tool
                        .input_schema_override
                        .clone()
                        .unwrap_or_else(|| json!({"type":"object","properties":{}}));
                    if tool.drift {
                        schema["properties"]["newField"] = json!({"type":"string"});
                    }
                    let read_only = tool
                        .read_only_override
                        .unwrap_or(name == "shopify_getOrder");
                    let idempotent = read_only || name == "slack_postMessage";
                    json!({
                        "name": name,
                        "inputSchema": schema,
                        "annotations": {
                            "readOnlyHint": read_only,
                            "idempotentHint": idempotent,
                            "destructiveHint": false
                        }
                    })
                })
                .collect();
            json!({ "tools": tools })
        }
        Some("tools/call") => {
            let name = params["name"].as_str().unwrap_or_default();
            let mut catalog = catalog.lock().unwrap();
            let Some(tool) = catalog.get_mut(name) else {
                return StatusCode::BAD_REQUEST.into_response();
            };
            tool.calls.push(Call {
                header: headers
                    .get("idempotency-key")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned),
                meta: params["_meta"]["idempotencyKey"]
                    .as_str()
                    .map(str::to_owned),
                args: params["arguments"].clone(),
            });
            if tool.fail_after_send {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            pause = tool.pause.take();
            delay = tool.delay;
            let meta = tool.next_meta.take();
            let mut call_result = if let Some(output) = tool.next_output.take() {
                json!({"content":[], "structuredContent":output})
            } else {
                match name {
                    "shopify_getOrder" => json!({
                        "structuredContent": {"orderId":params["arguments"]["orderId"], "found":true},
                        "content":[{"type":"text","text":"Fallback"}]
                    }),
                    "gorgias_addInternalNote" => {
                        json!({"content":[{"type":"text","text":r#"{"added":true}"#}]})
                    }
                    _ => json!({"content":[{"type":"text","text":"Sent"}]}),
                }
            };
            if let Some(meta) = meta {
                call_result["_meta"] = meta;
            }
            call_result
        }
        _ => {
            return Json(json!({
                "jsonrpc":"2.0", "id":id, "error":{"code":-32601,"message":"Method not found"}
            }))
            .into_response();
        }
    };
    let meter = tracker.filter(|_| request["method"] == "tools/call");
    if let Some(meter) = &meter {
        let current = meter.current.fetch_add(1, Ordering::SeqCst) + 1;
        meter.peak.fetch_max(current, Ordering::SeqCst);
        result["structuredContent"]["org"] = json!(org);
    }
    if let Some((started, paused)) = pause {
        let _ = started.send(());
        let _ = paused.await;
    }
    if !delay.is_zero() {
        tokio::time::sleep(delay).await;
    }
    if let Some(meter) = meter {
        meter.current.fetch_sub(1, Ordering::SeqCst);
    }
    Json(json!({"jsonrpc":"2.0", "id":id, "result":result})).into_response()
}
