use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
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
use tokio::{net::TcpListener, task::JoinHandle};

pub const BEARER: &str = "loopback-connect";

struct Call {
    args: Value,
    header: Option<String>,
    meta: Option<String>,
}

#[derive(Default)]
struct Tool {
    drift: bool,
    fail_after_send: bool,
    calls: Vec<Call>,
}

type Catalog = Arc<Mutex<BTreeMap<String, Tool>>>;

pub struct Connect {
    pub url: String,
    catalog: Catalog,
    server: JoinHandle<()>,
}

impl Drop for Connect {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Connect {
    pub async fn start() -> Self {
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
        let app = Router::new()
            .route("/api/mcp", post(rpc))
            .with_state(catalog.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            url,
            catalog,
            server,
        }
    }

    pub async fn pins(&self) -> BTreeMap<String, String> {
        let transport = StreamableHttpClientTransport::with_client(
            reqwest::Client::new(),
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

    pub fn fail_after_send(&self, tool: &str, enabled: bool) {
        self.catalog
            .lock()
            .unwrap()
            .get_mut(tool)
            .unwrap()
            .fail_after_send = enabled;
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

async fn rpc(
    State(catalog): State<Catalog>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    if headers
        .get("authorization")
        .is_none_or(|h| h != format!("Bearer {BEARER}").as_str())
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let id = &request["id"];
    let params = &request["params"];
    let mut catalog = catalog.lock().unwrap();
    let result = match request["method"].as_str() {
        Some("initialize") => json!({
            "protocolVersion": params["protocolVersion"],
            "serverInfo": {"name": "connect-loopback", "version": "1.0.0"},
            "capabilities": {"tools": {}}
        }),
        Some("notifications/initialized") => return StatusCode::ACCEPTED.into_response(),
        Some("tools/list") => {
            let tools: Vec<_> = catalog
                .iter()
                .map(|(name, tool)| {
                    let mut schema = json!({"type":"object","properties":{}});
                    if tool.drift {
                        schema["properties"]["newField"] = json!({"type":"string"});
                    }
                    json!({"name":name,"inputSchema":schema})
                })
                .collect();
            json!({ "tools": tools })
        }
        Some("tools/call") => {
            let name = params["name"].as_str().unwrap_or_default();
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
        }
        _ => {
            return Json(json!({
                "jsonrpc":"2.0", "id":id, "error":{"code":-32601,"message":"Method not found"}
            }))
            .into_response();
        }
    };
    Json(json!({"jsonrpc":"2.0", "id":id, "result":result})).into_response()
}
