use std::{
    collections::BTreeMap,
    process::{Child, Command},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use flows_kernel::canonical::tool_digest;
use flows_worker::{
    bridge::{WorkerConfig, WorkerHandle, WorkerServices, start_worker_and_bridge},
    connect::{ConnectEndpoint, ConnectEndpointResolver},
    control_plane::{sign_internal_request, unix_secs_now, verify_internal_signature},
    ledger::derive_standalone_approval_secret,
    workflow::{FlowBatchChild, FlowRun},
};
use rmcp::{
    ServiceExt,
    transport::{
        StreamableHttpClientTransport, streamable_http_client::StreamableHttpClientTransportConfig,
    },
};
use serde_json::{Value, json};
use temporalio_client::{Connection, ConnectionOptions, Url};
use temporalio_common::protos::temporal::api::history::v1::history_event::Attributes;
use temporalio_sdk::workflow_replayer::{WorkflowReplayer, WorkflowReplayerOptions};
use tokio::{
    net::TcpListener,
    task::JoinHandle,
    time::{sleep, timeout},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
type Records = Arc<Mutex<Vec<RecordedStep>>>;

const ORG: &str = "org-merchant-e2e";
const PROFILE: &str = "store-primary";
const MCP_BEARER: &str = "commerce-mcp-loopback";
const INTERNAL: &str = "merchant-e2e-internal-secret";
const BRIDGE: &str = "merchant-e2e-bridge-secret";
const DEADLINE: Duration = Duration::from_secs(30);

const TOOL_GET_ORDER: &str = "shopify_get_order";
const TOOL_ADD_TAG: &str = "shopify_add_order_tag";
const TOOL_HOLD_FO: &str = "shopify_hold_fulfillment_order";
const TOOL_SLACK_POST: &str = "slack_post_message";

#[derive(Clone, Debug)]
struct RecordedStep {
    run_id: String,
    body: Value,
}

struct Temporal(Child);
impl Drop for Temporal {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Temporal {
    fn spawn_dev(port: &str) -> std::io::Result<Child> {
        let args = [
            "server",
            "start-dev",
            "--headless",
            "--ip",
            "127.0.0.1",
            "--port",
            port,
        ];
        match Command::new("temporal").args(args).spawn() {
            Ok(child) => Ok(child),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if let Some(home) = std::env::var_os("HOME") {
                    let fallback = std::path::PathBuf::from(home).join(".temporalio/bin/temporal");
                    if fallback.is_file() {
                        return Command::new(fallback).args(args).spawn();
                    }
                }
                Err(err)
            }
            Err(err) => Err(err),
        }
    }

    async fn start() -> Result<(Option<Self>, String)> {
        flows_worker::init_crypto_provider();
        if let Ok(addr) = std::env::var("TEMPORAL_ADDRESS") {
            let addr = addr.trim();
            if !addr.is_empty() {
                return Ok((
                    None,
                    addr.trim_start_matches("http://")
                        .trim_end_matches('/')
                        .to_owned(),
                ));
            }
        }
        let addr = TcpListener::bind("127.0.0.1:0").await?.local_addr()?;
        let mut server = Self(Self::spawn_dev(&addr.port().to_string())?);
        let url = Url::parse(&format!("http://{addr}"))?;
        timeout(DEADLINE, async {
            loop {
                if let Some(status) = server.0.try_wait()? {
                    return Err(format!("Temporal exited during startup {status}").into());
                }
                if Connection::connect(ConnectionOptions::new(url.clone()).build())
                    .await
                    .is_ok()
                {
                    return Result::Ok(());
                }
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await??;
        Ok((Some(server), addr.to_string()))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum McpMode {
    Live,
    Demo,
}

#[derive(Clone, Debug)]
struct McpCall {
    tool: String,
    args: Value,
    idempotency_header: Option<String>,
    meta_idempotency_key: Option<String>,
}

struct McpState {
    org: String,
    mode: McpMode,
    orders: BTreeMap<String, Value>,
    calls: Vec<McpCall>,
}

struct CommerceMcp {
    url: String,
    org: String,
    state: Arc<Mutex<McpState>>,
    server: JoinHandle<()>,
}

impl Drop for CommerceMcp {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl CommerceMcp {
    async fn start(org: &str, mode: McpMode) -> Result<Self> {
        flows_worker::init_crypto_provider();
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}/api/mcp", listener.local_addr()?);
        let state = Arc::new(Mutex::new(McpState {
            org: org.to_owned(),
            mode,
            orders: BTreeMap::new(),
            calls: Vec::new(),
        }));
        let app = Router::new()
            .route("/api/mcp", post(commerce_mcp_rpc))
            .with_state(state.clone());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Ok(Self {
            url,
            org: org.to_owned(),
            state,
            server,
        })
    }

    fn set_order(&self, order_id: &str, order: Value) {
        self.state
            .lock()
            .unwrap()
            .orders
            .insert(order_id.to_owned(), order);
    }

    fn calls(&self, tool: &str) -> Vec<McpCall> {
        self.state
            .lock()
            .unwrap()
            .calls
            .iter()
            .filter(|call| call.tool == tool)
            .cloned()
            .collect()
    }

    async fn pins(&self) -> Result<BTreeMap<String, String>> {
        let mut headers = HeaderMap::new();
        headers.insert("x-archway-org-id", self.org.parse()?);
        headers.insert("x-archway-connect-profile", PROFILE.parse()?);
        let transport = StreamableHttpClientTransport::with_client(
            reqwest::Client::builder()
                .default_headers(headers)
                .build()?,
            StreamableHttpClientTransportConfig::with_uri(self.url.as_str())
                .auth_header(MCP_BEARER),
        );
        let client = ().serve(transport).await?;
        let tools = client.list_all_tools().await?;
        client.cancel().await?;
        let mut pins = BTreeMap::new();
        for tool in &tools {
            pins.insert(
                tool.name.to_string(),
                tool_digest(&serde_json::to_value(tool)?)?,
            );
        }
        Ok(pins)
    }
}

fn commerce_tool_catalog() -> Vec<Value> {
    vec![
        json!({
            "name": TOOL_GET_ORDER,
            "description": "Fetch a Shopify order and its fulfillment orders by order GID.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "order_id": { "type": "string" }
                },
                "required": ["order_id"]
            },
            "annotations": {
                "readOnlyHint": true,
                "idempotentHint": true,
                "destructiveHint": false
            }
        }),
        json!({
            "name": TOOL_ADD_TAG,
            "description": "Attach a tag to a Shopify order idempotently.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "order_id": { "type": "string" },
                    "tag": { "type": "string" }
                },
                "required": ["order_id", "tag"]
            },
            "annotations": {
                "readOnlyHint": false,
                "idempotentHint": true,
                "destructiveHint": false
            }
        }),
        json!({
            "name": TOOL_HOLD_FO,
            "description": "Place a fulfillment hold on an open Shopify fulfillment order.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "fulfillment_order_id": { "type": "string" },
                    "reason": { "type": "string" },
                    "reason_notes": { "type": "string" }
                },
                "required": ["fulfillment_order_id", "reason"]
            },
            "annotations": {
                "readOnlyHint": false,
                "idempotentHint": false,
                "destructiveHint": false
            }
        }),
        json!({
            "name": TOOL_SLACK_POST,
            "description": "Post an alert message to a Slack channel.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel": { "type": "string" },
                    "text": { "type": "string" }
                },
                "required": ["channel", "text"]
            },
            "annotations": {
                "readOnlyHint": false,
                "idempotentHint": true,
                "destructiveHint": false
            }
        }),
    ]
}

async fn commerce_mcp_rpc(
    State(state): State<Arc<Mutex<McpState>>>,
    headers: HeaderMap,
    Json(request): Json<Value>,
) -> Response {
    if headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .is_none_or(|h| h != format!("Bearer {MCP_BEARER}"))
    {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let expected_org = state.lock().unwrap().org.clone();
    if headers
        .get("x-archway-org-id")
        .and_then(|v| v.to_str().ok())
        .is_none_or(|h| h != expected_org)
        || headers
            .get("x-archway-connect-profile")
            .and_then(|v| v.to_str().ok())
            .is_none_or(|h| h != PROFILE)
    {
        return StatusCode::FORBIDDEN.into_response();
    }

    let id = &request["id"];
    let params = &request["params"];
    let result = match request["method"].as_str() {
        Some("initialize") => json!({
            "protocolVersion": params["protocolVersion"],
            "serverInfo": { "name": "commerce-mcp-mock", "version": "1.0.0" },
            "capabilities": { "tools": {} }
        }),
        Some("notifications/initialized") => return StatusCode::ACCEPTED.into_response(),
        Some("tools/list") => json!({ "tools": commerce_tool_catalog() }),
        Some("tools/call") => {
            let name = params["name"].as_str().unwrap_or_default().to_owned();
            let args = params["arguments"].clone();
            let mut guard = state.lock().unwrap();
            guard.calls.push(McpCall {
                tool: name.clone(),
                args: args.clone(),
                idempotency_header: headers
                    .get("idempotency-key")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned),
                meta_idempotency_key: params["_meta"]["idempotencyKey"]
                    .as_str()
                    .map(str::to_owned),
            });
            let structured = match name.as_str() {
                TOOL_GET_ORDER => {
                    let order_id = args["order_id"].as_str().unwrap_or_default();
                    match guard.orders.get(order_id) {
                        Some(order) => order.clone(),
                        None => {
                            return Json(json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "isError": true,
                                    "content": [{
                                        "type": "text",
                                        "text": format!("Order not found: {order_id}")
                                    }]
                                }
                            }))
                            .into_response();
                        }
                    }
                }
                TOOL_ADD_TAG => json!({
                    "order_id": args["order_id"],
                    "tag": args["tag"],
                    "applied": true
                }),
                TOOL_HOLD_FO => {
                    let fo_id = args["fulfillment_order_id"].as_str().unwrap_or_default();
                    let suffix = fo_id.rsplit('/').next().unwrap_or(fo_id);
                    json!({
                        "fulfillment_order_id": fo_id,
                        "hold_id": format!("gid://shopify/FulfillmentHold/{suffix}"),
                        "status": "ON_HOLD",
                        "reason": args["reason"]
                    })
                }
                TOOL_SLACK_POST => json!({
                    "channel": args["channel"],
                    "text": args["text"],
                    "ts": "1735689600.000100",
                    "ok": true
                }),
                _ => return StatusCode::BAD_REQUEST.into_response(),
            };
            let meta = match guard.mode {
                McpMode::Live => json!({ "simulated": false, "mode": "live" }),
                McpMode::Demo => json!({ "simulated": true, "mode": "demo" }),
            };
            let text = serde_json::to_string(&structured).unwrap();
            json!({
                "content": [{ "type": "text", "text": text }],
                "structuredContent": structured,
                "_meta": meta
            })
        }
        _ => {
            return Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": { "code": -32601, "message": "Method not found" }
            }))
            .into_response();
        }
    };
    Json(json!({ "jsonrpc": "2.0", "id": id, "result": result })).into_response()
}

struct MockDefinitionStore {
    active_version: String,
    versions: BTreeMap<String, Value>,
}

impl MockDefinitionStore {
    fn new(version_id: &str, definition: Value) -> Self {
        let mut versions = BTreeMap::new();
        versions.insert(version_id.to_owned(), definition);
        Self {
            active_version: version_id.to_owned(),
            versions,
        }
    }

    fn publish(&mut self, version_id: &str, definition: Value) {
        self.versions.insert(version_id.to_owned(), definition);
        self.active_version = version_id.to_owned();
    }

    fn active(&self) -> (String, Value) {
        let version = self.active_version.clone();
        let def = self.versions[&version].clone();
        (version, def)
    }
}

async fn start_control_plane() -> Result<(String, Records, JoinHandle<()>)> {
    let records: Records = Arc::default();
    let state = records.clone();
    let app = Router::new()
        .route(
            "/internal/runs/{run}/steps",
            post(
                |State(records): State<Records>,
                 Path(run_id): Path<String>,
                 OriginalUri(uri): OriginalUri,
                 headers: HeaderMap,
                 body: Bytes| async move {
                    let sig = headers["x-archway-internal-signature"].to_str().unwrap();
                    assert!(verify_internal_signature(
                        INTERNAL,
                        "POST",
                        uri.path(),
                        &body,
                        sig,
                        unix_secs_now()
                    ));
                    let value: Value = serde_json::from_slice(&body).unwrap();
                    records.lock().unwrap().push(RecordedStep {
                        run_id,
                        body: value,
                    });
                    StatusCode::OK
                },
            ),
        )
        .route(
            "/internal/runs/{run}/steps/batch",
            post(
                |State(records): State<Records>,
                 Path(run_id): Path<String>,
                 OriginalUri(uri): OriginalUri,
                 headers: HeaderMap,
                 body: Bytes| async move {
                    let sig = headers["x-archway-internal-signature"].to_str().unwrap();
                    assert!(verify_internal_signature(
                        INTERNAL,
                        "POST",
                        uri.path(),
                        &body,
                        sig,
                        unix_secs_now()
                    ));
                    let value: Value = serde_json::from_slice(&body).unwrap();
                    if let Some(steps) = value.get("steps").and_then(Value::as_array) {
                        let mut guard = records.lock().unwrap();
                        for step in steps {
                            guard.push(RecordedStep {
                                run_id: run_id.clone(),
                                body: step.clone(),
                            });
                        }
                    }
                    StatusCode::OK
                },
            ),
        )
        .with_state(state);
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}", listener.local_addr()?);
    let handle = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    Ok((url, records, handle))
}

async fn start_worker(
    temporal_address: &str,
    task_queue: &str,
    control_plane_url: &str,
    connect_url: &str,
) -> Result<WorkerHandle> {
    let resolver = ConnectEndpointResolver::single_tenant_dev(ConnectEndpoint {
        url: connect_url.to_owned(),
        bearer: MCP_BEARER.into(),
    })
    .with_loopback_endpoints(true);
    let worker = start_worker_and_bridge(WorkerConfig {
        services: WorkerServices {
            standalone_approval_secret: Some(derive_standalone_approval_secret(INTERNAL)),
            ..WorkerServices::default()
        },
        temporal_address: temporal_address.to_owned(),
        namespace: "default".into(),
        task_queue: task_queue.to_owned(),
        bind: "127.0.0.1:0".parse()?,
        bridge_secret: BRIDGE.into(),
        control_plane_url: control_plane_url.to_owned(),
        internal_secret: INTERNAL.into(),
        connect_url: connect_url.to_owned(),
        connect_token: MCP_BEARER.into(),
        connect_resolver: Some(resolver),
        ledger_url: String::new(),
        ledger_token: String::new(),
        poll_interval_sec: Some(1),
        activity_timeout_sec: Some(30),
    })
    .await?;
    Ok(worker)
}

async fn post_bridge(
    client: &reqwest::Client,
    addr: std::net::SocketAddr,
    path: &str,
    body: &Value,
) -> Result<Value> {
    let bytes = serde_json::to_vec(body)?;
    let sig = sign_internal_request(BRIDGE, "POST", path, &bytes, unix_secs_now());
    let resp = client
        .post(format!("http://{addr}{path}"))
        .header("x-archway-internal-signature", sig)
        .header("x-archway-org-id", ORG)
        .header("content-type", "application/json")
        .body(bytes)
        .send()
        .await?;
    assert_eq!(resp.status(), StatusCode::OK, "bridge POST {path} failed");
    Ok(resp.json().await?)
}

fn find_step(records: &Records, run_id: &str, node_id: &str) -> Option<Value> {
    records.lock().unwrap().iter().rev().find_map(|rec| {
        if rec.run_id != run_id {
            return None;
        }
        let id = rec
            .body
            .get("node_id")
            .or_else(|| rec.body.get("nodeId"))
            .and_then(Value::as_str);
        (id == Some(node_id)).then(|| rec.body.clone())
    })
}

async fn wait_for_pending_action(records: &Records, run_id: &str, node_id: &str) -> Result<String> {
    timeout(DEADLINE, async {
        loop {
            if let Some(action_id) = records.lock().unwrap().iter().find_map(|rec| {
                if rec.run_id != run_id {
                    return None;
                }
                let status = rec.body.get("status").and_then(Value::as_str);
                let id = rec
                    .body
                    .get("node_id")
                    .or_else(|| rec.body.get("nodeId"))
                    .and_then(Value::as_str);
                if status == Some("waiting_approval") && id == Some(node_id) {
                    rec.body
                        .get("ledger_action_id")
                        .and_then(Value::as_str)
                        .or_else(|| {
                            rec.body
                                .get("output_json")
                                .and_then(|o| o.get("actionId"))
                                .and_then(Value::as_str)
                        })
                        .map(str::to_owned)
                } else {
                    None
                }
            }) {
                return Result::Ok(action_id);
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await?
}

async fn wait_for_timer_started(
    client: &temporalio_client::Client,
    workflow_id: &str,
) -> Result<()> {
    let handle = client.get_workflow_handle::<FlowRun>(workflow_id.to_owned());
    timeout(DEADLINE, async {
        loop {
            if let Ok(events) = handle.fetch_history(Default::default()).into_events().await
                && events.iter().any(|e| {
                    matches!(
                        e.attributes,
                        Some(Attributes::TimerStartedEventAttributes(_))
                    )
                })
            {
                return Result::Ok(());
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await?
}

fn build_replayer() -> Result<WorkflowReplayer> {
    Ok(WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<FlowRun>()?
            .register_workflow::<FlowBatchChild>()?
            .build(),
    )?)
}

fn vip_spend_tier_workflow(tag_pin: &str) -> Value {
    json!({
        "schema": "archway.flows.definition.v1",
        "slug": "shopify-vip-spend-tier-tagging",
        "title": "Tag paid Shopify orders by spend tier",
        "description": "Tag paid orders as platinum from $500, gold from $200, or standard below that.",
        "tenant": { "connectProfileSlug": PROFILE },
        "trigger": {
            "id": "shopify_webhook",
            "type": "webhook",
            "provider": "shopify",
            "eventTypes": ["orders/paid"],
            "idempotencyKey": { "$expr": "trigger.event_id" }
        },
        "nodes": [
            {
                "id": "spend_tier",
                "type": "switch",
                "cases": [
                    {
                        "port": "platinum",
                        "condition": {
                            "op": "gte",
                            "path": "trigger.properties.total_cents",
                            "value": 50000
                        }
                    },
                    {
                        "port": "gold",
                        "condition": {
                            "op": "gte",
                            "path": "trigger.properties.total_cents",
                            "value": 20000
                        }
                    }
                ]
            },
            {
                "id": "tag_platinum",
                "type": "connect_tool",
                "tool": TOOL_ADD_TAG,
                "schemaHash": tag_pin,
                "sideEffects": "idempotent",
                "args": {
                    "order_id": { "$expr": "trigger.properties.order_id" },
                    "tag": "spend-platinum"
                }
            },
            {
                "id": "tag_gold",
                "type": "connect_tool",
                "tool": TOOL_ADD_TAG,
                "schemaHash": tag_pin,
                "sideEffects": "idempotent",
                "args": {
                    "order_id": { "$expr": "trigger.properties.order_id" },
                    "tag": "spend-gold"
                }
            },
            {
                "id": "tag_standard",
                "type": "connect_tool",
                "tool": TOOL_ADD_TAG,
                "schemaHash": tag_pin,
                "sideEffects": "idempotent",
                "args": {
                    "order_id": { "$expr": "trigger.properties.order_id" },
                    "tag": "spend-standard"
                }
            }
        ],
        "edges": [
            { "from": "shopify_webhook", "port": "out", "to": "spend_tier" },
            { "from": "spend_tier", "port": "platinum", "to": "tag_platinum" },
            { "from": "spend_tier", "port": "gold", "to": "tag_gold" },
            { "from": "spend_tier", "port": "default", "to": "tag_standard" }
        ]
    })
}

fn post_wait_sla_workflow(
    get_order_pin: &str,
    slack_pin: &str,
    wait_sec: u64,
    version_tag: &str,
    message_prefix: &str,
) -> Value {
    json!({
        "schema": "archway.flows.definition.v1",
        "slug": "shopify-unfulfilled-sla-escalation",
        "title": format!("Escalate unfulfilled orders ({version_tag})"),
        "tenant": { "connectProfileSlug": PROFILE },
        "trigger": {
            "id": "shopify_webhook",
            "type": "webhook",
            "provider": "shopify",
            "eventTypes": ["orders/paid"],
            "idempotencyKey": { "$expr": "trigger.event_id" }
        },
        "nodes": [
            {
                "id": "wait_sla",
                "type": "wait",
                "durationSec": wait_sec
            },
            {
                "id": "refresh_order",
                "type": "refresh_entity",
                "tool": TOOL_GET_ORDER,
                "schemaHash": get_order_pin,
                "sideEffects": "none",
                "args": {
                    "order_id": { "$expr": "trigger.properties.order_id" }
                }
            },
            {
                "id": "still_unfulfilled",
                "type": "branch",
                "condition": {
                    "op": "neq",
                    "path": "steps.refresh_order.output.fulfillment_status",
                    "value": "fulfilled"
                }
            },
            {
                "id": "notify_sla",
                "type": "connect_tool",
                "tool": TOOL_SLACK_POST,
                "schemaHash": slack_pin,
                "sideEffects": "non_idempotent",
                "idempotencyKey": { "$expr": format!("concat('sla-{version_tag}:', trigger.event_id)") },
                "args": {
                    "channel": "#fulfillment-sla",
                    "text": {
                        "$expr": format!(
                            "concat('{message_prefix} order ', steps.refresh_order.output.order_number, ' (', steps.refresh_order.output.order_id, ') status=', steps.refresh_order.output.fulfillment_status)"
                        )
                    }
                }
            }
        ],
        "edges": [
            { "from": "shopify_webhook", "port": "out", "to": "wait_sla" },
            { "from": "wait_sla", "port": "out", "to": "refresh_order" },
            { "from": "refresh_order", "port": "out", "to": "still_unfulfilled" },
            { "from": "still_unfulfilled", "port": "true", "to": "notify_sla" }
        ]
    })
}

fn multi_location_hold_workflow(get_order_pin: &str, hold_pin: &str, slack_pin: &str) -> Value {
    json!({
        "schema": "archway.flows.definition.v1",
        "slug": "shopify-high-value-multi-location-hold",
        "title": "Hold all open fulfillment orders on high-value orders",
        "tenant": { "connectProfileSlug": PROFILE },
        "trigger": {
            "id": "shopify_webhook",
            "type": "webhook",
            "provider": "shopify",
            "eventTypes": ["orders/create"],
            "idempotencyKey": { "$expr": "trigger.event_id" },
            "filter": {
                "op": "gte",
                "path": "properties.total_cents",
                "value": 50000
            }
        },
        "nodes": [
            {
                "id": "get_order",
                "type": "query",
                "tool": TOOL_GET_ORDER,
                "schemaHash": get_order_pin,
                "sideEffects": "none",
                "args": {
                    "order_id": { "$expr": "trigger.properties.order_id" }
                }
            },
            {
                "id": "approve_hold",
                "type": "approval",
                "ledgerAction": "shopify.hold_fulfillment_order",
                "risk": "high",
                "target": { "$expr": "steps.get_order.output.order_id" },
                "subject": "Approve multi-location fulfillment hold",
                "amountCents": { "$expr": "steps.get_order.output.total_cents" },
                "currency": { "$expr": "steps.get_order.output.currency" },
                "expiresInSec": 3600,
                "input": {
                    "order_id": { "$expr": "steps.get_order.output.order_id" },
                    "order_number": { "$expr": "steps.get_order.output.order_number" },
                    "total_cents": { "$expr": "steps.get_order.output.total_cents" },
                    "currency": { "$expr": "steps.get_order.output.currency" },
                    "reason": "HIGH_RISK_OF_FRAUD"
                }
            },
            {
                "id": "hold_locations",
                "type": "for_each",
                "items": { "$expr": "steps.get_order.output.fulfillment_orders" },
                "batchSize": 10,
                "maxConcurrency": 1,
                "body": {
                    "nodes": [
                        {
                            "id": "is_holdable",
                            "type": "branch",
                            "condition": {
                                "op": "in",
                                "path": "loop.item.status",
                                "values": ["OPEN", "SCHEDULED"]
                            }
                        },
                        {
                            "id": "hold_fo",
                            "type": "connect_tool",
                            "tool": TOOL_HOLD_FO,
                            "schemaHash": hold_pin,
                            "sideEffects": "non_idempotent",
                            "idempotencyKey": {
                                "$expr": "concat('hold:', trigger.event_id, ':', loop.item.id)"
                            },
                            "args": {
                                "fulfillment_order_id": { "$expr": "loop.item.id" },
                                "reason": "HIGH_RISK_OF_FRAUD",
                                "reason_notes": {
                                    "$expr": "concat('Approved ', steps.approve_hold.output.actionId, ' for order ', steps.get_order.output.order_number)"
                                }
                            }
                        },
                        {
                            "id": "skip_closed",
                            "type": "transform",
                            "output": {
                                "skipped": true,
                                "fulfillment_order_id": { "$expr": "loop.item.id" },
                                "status": { "$expr": "loop.item.status" }
                            }
                        }
                    ],
                    "edges": [
                        { "from": "is_holdable", "port": "true", "to": "hold_fo" },
                        { "from": "is_holdable", "port": "false", "to": "skip_closed" }
                    ]
                }
            },
            {
                "id": "notify_hold",
                "type": "connect_tool",
                "tool": TOOL_SLACK_POST,
                "schemaHash": slack_pin,
                "sideEffects": "idempotent",
                "idempotencyKey": { "$expr": "concat('notify-hold:', trigger.event_id)" },
                "args": {
                    "channel": "#ops-orders",
                    "text": {
                        "$expr": "concat('Held order ', steps.get_order.output.order_number, ': ', json_stringify(steps.hold_locations.output.results))"
                    }
                }
            },
            {
                "id": "declined_done",
                "type": "noop"
            }
        ],
        "edges": [
            { "from": "shopify_webhook", "port": "out", "to": "get_order" },
            { "from": "get_order", "port": "out", "to": "approve_hold" },
            { "from": "approve_hold", "port": "approved", "to": "hold_locations" },
            { "from": "approve_hold", "port": "rejected", "to": "declined_done" },
            { "from": "approve_hold", "port": "expired", "to": "declined_done" },
            { "from": "hold_locations", "port": "after_loop", "to": "notify_hold" }
        ]
    })
}

fn demo_mode_provenance_workflow(tag_pin: &str, hold_pin: &str) -> Value {
    json!({
        "schema": "archway.flows.definition.v1",
        "slug": "shopify-demo-simulated-provenance",
        "title": "Demo mode simulated provenance across ungoverned and governed writes",
        "tenant": { "connectProfileSlug": PROFILE },
        "trigger": {
            "id": "shopify_webhook",
            "type": "webhook",
            "provider": "shopify",
            "eventTypes": ["orders/create"],
            "idempotencyKey": { "$expr": "trigger.event_id" }
        },
        "nodes": [
            {
                "id": "tag_order",
                "type": "connect_tool",
                "tool": TOOL_ADD_TAG,
                "schemaHash": tag_pin,
                "sideEffects": "idempotent",
                "args": {
                    "order_id": { "$expr": "trigger.properties.order_id" },
                    "tag": "high-value-demo"
                }
            },
            {
                "id": "approve_hold",
                "type": "approval",
                "ledgerAction": "shopify.hold_fulfillment_order",
                "risk": "high",
                "target": { "$expr": "trigger.properties.fulfillment_order_id" },
                "subject": "Approve governed fulfillment hold in demo mode",
                "governedTool": TOOL_HOLD_FO,
                "governedSchemaHash": hold_pin,
                "governedArgs": {
                    "fulfillment_order_id": { "$expr": "trigger.properties.fulfillment_order_id" },
                    "reason": "HIGH_RISK_OF_FRAUD",
                    "reason_notes": "Demo mode governed hold"
                },
                "input": {
                    "order_id": { "$expr": "trigger.properties.order_id" },
                    "fulfillment_order_id": { "$expr": "trigger.properties.fulfillment_order_id" }
                },
                "expiresInSec": 3600
            },
            {
                "id": "hold_fulfillment",
                "type": "connect_tool",
                "tool": TOOL_HOLD_FO,
                "schemaHash": hold_pin,
                "sideEffects": "non_idempotent",
                "idempotencyKey": { "$expr": "steps.approve_hold.output.warrant.actionId" },
                "warrantRef": { "$expr": "steps.approve_hold.output.warrant" },
                "args": {
                    "fulfillment_order_id": { "$expr": "trigger.properties.fulfillment_order_id" },
                    "reason": "HIGH_RISK_OF_FRAUD",
                    "reason_notes": "Demo mode governed hold"
                }
            },
            {
                "id": "declined_done",
                "type": "noop"
            }
        ],
        "edges": [
            { "from": "shopify_webhook", "port": "out", "to": "tag_order" },
            { "from": "tag_order", "port": "out", "to": "approve_hold" },
            { "from": "approve_hold", "port": "approved", "to": "hold_fulfillment" },
            { "from": "approve_hold", "port": "rejected", "to": "declined_done" },
            { "from": "approve_hold", "port": "expired", "to": "declined_done" }
        ]
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn merchant_vip_order_tag_live_e2e() -> Result<()> {
    const ORDER_GID: &str = "gid://shopify/Order/820982911946154501";
    let (_temporal, temporal_address) = Temporal::start().await?;
    let run_tag = uuid::Uuid::new_v4().simple().to_string();
    let mcp = CommerceMcp::start(ORG, McpMode::Live).await?;
    let pins = mcp.pins().await?;

    let definition = vip_spend_tier_workflow(&pins[TOOL_ADD_TAG]);
    let report = flows_kernel::validate_flow_value(&definition);
    assert!(
        report.valid && report.warnings.is_empty(),
        "VIP workflow invalid: {report:?}"
    );

    let (control_plane_url, records, cp_handle) = start_control_plane().await?;
    let worker = start_worker(
        &temporal_address,
        &format!("merchant-vip-live-e2e-{run_tag}"),
        &control_plane_url,
        &mcp.url,
    )
    .await?;
    let http = reqwest::Client::new();

    let wf_id = format!("wf-merchant-vip-{run_tag}");
    let run_id = "run-merchant-vip-1";
    post_bridge(
        &http,
        worker.addr,
        "/workflows/start",
        &json!({
            "workflowId": wf_id,
            "orgId": ORG,
            "flowSlug": "shopify-vip-spend-tier-tagging",
            "flowVersionId": "v1",
            "runRecordId": run_id,
            "definition": definition,
            "event": {
                "event_id": "sh_paid_820982911946154501",
                "provider": "shopify",
                "topic": "orders/paid",
                "properties": {
                    "order_id": ORDER_GID,
                    "order_number": "10482",
                    "total_cents": 61000,
                    "currency": "USD",
                    "financial_status": "paid",
                    "fulfillment_status": "unfulfilled"
                }
            }
        }),
    )
    .await?;

    let handle = worker.client.get_workflow_handle::<FlowRun>(wf_id);
    let result = timeout(DEADLINE, handle.get_result(Default::default())).await??;
    let expected_output = json!({
        "order_id": ORDER_GID,
        "tag": "spend-platinum",
        "applied": true
    });
    assert_eq!(result["status"], "succeeded", "{result}");
    assert_eq!(result["output"], expected_output);

    let tag_calls = mcp.calls(TOOL_ADD_TAG);
    assert_eq!(tag_calls.len(), 1, "expected exactly 1 tag call");
    assert_eq!(
        tag_calls[0].args,
        json!({ "order_id": ORDER_GID, "tag": "spend-platinum" })
    );

    let tag_step = find_step(&records, run_id, "tag_platinum").expect("missing tag_platinum step");
    assert_eq!(tag_step["status"], "succeeded");
    assert_eq!(tag_step["output_json"], expected_output);
    assert!(
        !tag_step
            .get("simulated")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "live Shopify MCP response must not mark step simulated: {tag_step}"
    );
    assert!(
        tag_step.get("simulated").is_none(),
        "live step record should omit simulated flag: {tag_step}"
    );

    let replay = build_replayer()?
        .replay_workflows([handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("single replay result");
    assert_eq!(replay.replay_failure, None);

    worker.shutdown().await?;
    cp_handle.abort();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn merchant_post_wait_refresh_worker_restart_version_pin_e2e() -> Result<()> {
    const ORDER_FULFILLED: &str = "gid://shopify/Order/820982911946154510";
    const ORDER_UNFULFILLED: &str = "gid://shopify/Order/820982911946154511";

    let (_temporal, temporal_address) = Temporal::start().await?;
    let run_tag = uuid::Uuid::new_v4().simple().to_string();
    let task_queue = format!("merchant-wait-refresh-pin-e2e-{run_tag}");
    let mcp = CommerceMcp::start(ORG, McpMode::Live).await?;
    let pins = mcp.pins().await?;

    let def_v1 = post_wait_sla_workflow(
        &pins[TOOL_GET_ORDER],
        &pins[TOOL_SLACK_POST],
        4,
        "v1",
        "[v1] SLA breach:",
    );
    let def_v2 = post_wait_sla_workflow(
        &pins[TOOL_GET_ORDER],
        &pins[TOOL_SLACK_POST],
        0,
        "v2",
        "[v2] NEW TEMPLATE SLA breach:",
    );
    for (label, def) in [("v1", &def_v1), ("v2", &def_v2)] {
        let report = flows_kernel::validate_flow_value(def);
        assert!(
            report.valid && report.warnings.is_empty(),
            "{label} workflow invalid: {report:?}"
        );
    }

    let mut store = MockDefinitionStore::new("v1", def_v1);
    mcp.set_order(
        ORDER_FULFILLED,
        json!({
            "order_id": ORDER_FULFILLED,
            "order_number": "5010",
            "fulfillment_status": "unfulfilled",
            "display_fulfillment_status": "UNFULFILLED"
        }),
    );
    mcp.set_order(
        ORDER_UNFULFILLED,
        json!({
            "order_id": ORDER_UNFULFILLED,
            "order_number": "5011",
            "fulfillment_status": "unfulfilled",
            "display_fulfillment_status": "UNFULFILLED"
        }),
    );

    let (control_plane_url, records, cp_handle) = start_control_plane().await?;
    let http = reqwest::Client::new();

    // 1. Start Worker #1 and launch both runs pinned to v1 from the definition store.
    let worker1 =
        start_worker(&temporal_address, &task_queue, &control_plane_url, &mcp.url).await?;
    let (v1_id, v1_snapshot) = store.active();
    assert_eq!(v1_id, "v1");

    let wf_fulfilled = format!("wf-sla-fulfilled-{run_tag}");
    let wf_unfulfilled = format!("wf-sla-unfulfilled-{run_tag}");
    for (wf_id, run_id, event_id, order_id, order_number) in [
        (
            &wf_fulfilled,
            "run-fulfilled-v1",
            "evt_sla_fulfilled_5010",
            ORDER_FULFILLED,
            "5010",
        ),
        (
            &wf_unfulfilled,
            "run-unfulfilled-v1",
            "evt_sla_unfulfilled_5011",
            ORDER_UNFULFILLED,
            "5011",
        ),
    ] {
        post_bridge(
            &http,
            worker1.addr,
            "/workflows/start",
            &json!({
                "workflowId": wf_id,
                "orgId": ORG,
                "flowSlug": "shopify-unfulfilled-sla-escalation",
                "flowVersionId": v1_id,
                "runRecordId": run_id,
                "definition": v1_snapshot,
                "event": {
                    "event_id": event_id,
                    "provider": "shopify",
                    "topic": "orders/paid",
                    "properties": {
                        "order_id": order_id,
                        "order_number": order_number,
                        "fulfillment_status": "unfulfilled"
                    }
                }
            }),
        )
        .await?;
    }

    // Wait until BOTH runs are sleeping inside the durable Temporal wait timer.
    wait_for_timer_started(&worker1.client, &wf_fulfilled).await?;
    wait_for_timer_started(&worker1.client, &wf_unfulfilled).await?;
    assert!(
        mcp.calls(TOOL_GET_ORDER).is_empty(),
        "refresh_entity must not run before wait completes"
    );
    assert!(
        mcp.calls(TOOL_SLACK_POST).is_empty(),
        "Slack alert must not fire before wait completes"
    );

    // 2. Shut down Worker #1 mid-wait, publish v2 to the definition store, mutate Shopify state
    // so order_fulfilled is now FULFILLED, and start fresh Worker #2.
    worker1.shutdown().await?;
    assert!(
        mcp.calls(TOOL_GET_ORDER).is_empty(),
        "sleeping runs must not refresh before worker restart"
    );
    assert!(
        mcp.calls(TOOL_SLACK_POST).is_empty(),
        "sleeping runs must not notify before worker restart"
    );
    store.publish("v2", def_v2);
    assert_eq!(store.active().0, "v2");

    mcp.set_order(
        ORDER_FULFILLED,
        json!({
            "order_id": ORDER_FULFILLED,
            "order_number": "5010",
            "fulfillment_status": "fulfilled",
            "display_fulfillment_status": "FULFILLED"
        }),
    );
    mcp.set_order(
        ORDER_UNFULFILLED,
        json!({
            "order_id": ORDER_UNFULFILLED,
            "order_number": "5011",
            "fulfillment_status": "unfulfilled",
            "display_fulfillment_status": "UNFULFILLED"
        }),
    );

    let worker2 =
        start_worker(&temporal_address, &task_queue, &control_plane_url, &mcp.url).await?;

    // 3. Both sleeping runs resume on Worker #2 using their pinned v1 snapshot.
    let handle_fulfilled = worker2
        .client
        .get_workflow_handle::<FlowRun>(wf_fulfilled.clone());
    let handle_unfulfilled = worker2
        .client
        .get_workflow_handle::<FlowRun>(wf_unfulfilled.clone());

    let res_fulfilled =
        timeout(DEADLINE, handle_fulfilled.get_result(Default::default())).await??;
    let res_unfulfilled =
        timeout(DEADLINE, handle_unfulfilled.get_result(Default::default())).await??;
    assert_eq!(res_fulfilled["status"], "succeeded", "{res_fulfilled}");
    assert_eq!(res_unfulfilled["status"], "succeeded", "{res_unfulfilled}");

    // Both runs refreshed fresh order state from Shopify MCP after waking up.
    let refresh_calls = mcp.calls(TOOL_GET_ORDER);
    assert_eq!(refresh_calls.len(), 2, "expected 2 post-wait refresh calls");
    let refreshed_ids: Vec<&str> = refresh_calls
        .iter()
        .filter_map(|c| c.args["order_id"].as_str())
        .collect();
    assert!(refreshed_ids.contains(&ORDER_FULFILLED));
    assert!(refreshed_ids.contains(&ORDER_UNFULFILLED));

    // order_fulfilled saw refreshed FULFILLED state -> 0 Slack calls.
    let fulfilled_refresh =
        find_step(&records, "run-fulfilled-v1", "refresh_order").expect("missing refresh step");
    assert_eq!(
        fulfilled_refresh["output_json"]["fulfillment_status"],
        "fulfilled"
    );
    assert_eq!(
        fulfilled_refresh["output_json"]["display_fulfillment_status"],
        "FULFILLED"
    );
    assert!(
        find_step(&records, "run-fulfilled-v1", "notify_sla").is_none(),
        "fulfilled order must exit with 0 Slack calls"
    );

    // order_unfulfilled saw refreshed UNFULFILLED state -> sent v1 Slack message (NOT v2!).
    let unfulfilled_refresh =
        find_step(&records, "run-unfulfilled-v1", "refresh_order").expect("missing refresh step");
    assert_eq!(
        unfulfilled_refresh["output_json"]["fulfillment_status"],
        "unfulfilled"
    );
    assert_eq!(
        unfulfilled_refresh["output_json"]["display_fulfillment_status"],
        "UNFULFILLED"
    );

    let slack_calls = mcp.calls(TOOL_SLACK_POST);
    assert_eq!(
        slack_calls.len(),
        1,
        "expected exactly 1 Slack call across both runs (0 for fulfilled, 1 for unfulfilled)"
    );
    let v1_text = slack_calls[0].args["text"]
        .as_str()
        .expect("Slack text missing");
    assert_eq!(
        v1_text,
        format!("[v1] SLA breach: order 5011 ({ORDER_UNFULFILLED}) status=unfulfilled"),
        "sleeping v1 run must stay pinned to v1 template across worker restart"
    );
    assert!(
        !v1_text.contains("[v2]"),
        "v1 run must never adopt v2 template after restart: {v1_text}"
    );
    assert_eq!(
        slack_calls[0].idempotency_header.as_deref(),
        Some("sla-v1:evt_sla_unfulfilled_5011")
    );
    assert_eq!(
        slack_calls[0].meta_idempotency_key.as_deref(),
        Some("sla-v1:evt_sla_unfulfilled_5011")
    );

    // Replay both post-restart histories and assert zero NDE / WorkflowTaskFailed events.
    let replayer = build_replayer()?;
    for (label, handle) in [
        ("order_fulfilled", &handle_fulfilled),
        ("order_unfulfilled", &handle_unfulfilled),
    ] {
        let replay = replayer
            .replay_workflows([handle.fetch_history(Default::default())])
            .await?
            .pop()
            .expect("single replay result");
        assert_eq!(replay.replay_failure, None, "{label} failed replay");
        assert!(
            !replay.history.events().iter().any(|e| matches!(
                e.attributes,
                Some(Attributes::WorkflowTaskFailedEventAttributes(_))
            )),
            "{label} had WorkflowTaskFailed / NDE after worker restart"
        );
        assert!(
            replay.history.events().iter().any(|e| matches!(
                e.attributes,
                Some(Attributes::TimerStartedEventAttributes(_))
            )) && replay
                .history
                .events()
                .iter()
                .any(|e| matches!(e.attributes, Some(Attributes::TimerFiredEventAttributes(_)))),
            "{label} missing durable TimerStarted/TimerFired events"
        );
    }

    // 4. Confirm the mock definition store really rolled forward: a brand-new run picks up v2.
    let (v2_id, v2_snapshot) = store.active();
    assert_eq!(v2_id, "v2");
    let wf_v2 = format!("wf-sla-new-v2-{run_tag}");
    post_bridge(
        &http,
        worker2.addr,
        "/workflows/start",
        &json!({
            "workflowId": wf_v2,
            "orgId": ORG,
            "flowSlug": "shopify-unfulfilled-sla-escalation",
            "flowVersionId": v2_id,
            "runRecordId": "run-unfulfilled-v2",
            "definition": v2_snapshot,
            "event": {
                "event_id": "evt_sla_unfulfilled_5011_v2",
                "provider": "shopify",
                "topic": "orders/paid",
                "properties": {
                    "order_id": ORDER_UNFULFILLED,
                    "order_number": "5011",
                    "fulfillment_status": "unfulfilled"
                }
            }
        }),
    )
    .await?;
    let res_v2 = timeout(
        DEADLINE,
        worker2
            .client
            .get_workflow_handle::<FlowRun>(wf_v2)
            .get_result(Default::default()),
    )
    .await??;
    assert_eq!(res_v2["status"], "succeeded", "{res_v2}");
    let all_slack = mcp.calls(TOOL_SLACK_POST);
    assert_eq!(all_slack.len(), 2);
    assert_eq!(
        all_slack[1].args["text"],
        json!(format!(
            "[v2] NEW TEMPLATE SLA breach: order 5011 ({ORDER_UNFULFILLED}) status=unfulfilled"
        ))
    );

    worker2.shutdown().await?;
    cp_handle.abort();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn merchant_high_value_multi_location_hold_approval_restart_e2e() -> Result<()> {
    const ORDER_GID: &str = "gid://shopify/Order/820982911946154520";
    const FO_CLOSED: &str = "gid://shopify/FulfillmentOrder/95000";
    const FO_OPEN_1: &str = "gid://shopify/FulfillmentOrder/95001";
    const FO_OPEN_2: &str = "gid://shopify/FulfillmentOrder/95002";
    const HOLD_1: &str = "gid://shopify/FulfillmentHold/95001";
    const HOLD_2: &str = "gid://shopify/FulfillmentHold/95002";

    let (_temporal, temporal_address) = Temporal::start().await?;
    let run_tag = uuid::Uuid::new_v4().simple().to_string();
    let task_queue = format!("merchant-multi-loc-hold-e2e-{run_tag}");
    let mcp = CommerceMcp::start(ORG, McpMode::Live).await?;
    let pins = mcp.pins().await?;

    mcp.set_order(
        ORDER_GID,
        json!({
            "order_id": ORDER_GID,
            "order_number": "9001",
            "total_cents": 125000,
            "currency": "USD",
            "fulfillment_status": "partial",
            "fulfillment_orders": [
                {
                    "id": FO_CLOSED,
                    "status": "CLOSED",
                    "assigned_location": "Warehouse East"
                },
                {
                    "id": FO_OPEN_1,
                    "status": "OPEN",
                    "assigned_location": "Warehouse West"
                },
                {
                    "id": FO_OPEN_2,
                    "status": "OPEN",
                    "assigned_location": "Warehouse Central"
                }
            ]
        }),
    );

    let definition = multi_location_hold_workflow(
        &pins[TOOL_GET_ORDER],
        &pins[TOOL_HOLD_FO],
        &pins[TOOL_SLACK_POST],
    );
    let report = flows_kernel::validate_flow_value(&definition);
    assert!(
        report.valid && report.warnings.is_empty(),
        "multi-location hold workflow invalid: {report:?}"
    );

    let (control_plane_url, records, cp_handle) = start_control_plane().await?;
    let http = reqwest::Client::new();

    // 1. Start Worker #1 and trigger high-value order workflow until it pauses at standalone approval.
    let worker1 =
        start_worker(&temporal_address, &task_queue, &control_plane_url, &mcp.url).await?;
    let wf_id = format!("wf-multi-loc-hold-{run_tag}");
    let run_id = "run-multi-loc-hold-1";
    post_bridge(
        &http,
        worker1.addr,
        "/workflows/start",
        &json!({
            "workflowId": wf_id,
            "orgId": ORG,
            "flowSlug": "shopify-high-value-multi-location-hold",
            "flowVersionId": "v1",
            "runRecordId": run_id,
            "definition": definition,
            "event": {
                "event_id": "sh_create_820982911946154520",
                "provider": "shopify",
                "topic": "orders/create",
                "properties": {
                    "order_id": ORDER_GID,
                    "order_number": "9001",
                    "total_cents": 125000,
                    "currency": "USD"
                }
            }
        }),
    )
    .await?;

    let action_id = wait_for_pending_action(&records, run_id, "approve_hold").await?;
    assert!(
        action_id.starts_with("local_act_"),
        "expected standalone local_act_ action id, got {action_id}"
    );
    wait_for_timer_started(&worker1.client, &wf_id).await?;
    assert_eq!(mcp.calls(TOOL_GET_ORDER).len(), 1);
    assert!(
        mcp.calls(TOOL_HOLD_FO).is_empty(),
        "fulfillment holds must not execute before approval"
    );
    assert!(mcp.calls(TOOL_SLACK_POST).is_empty());

    // 2. Restart worker completely mid-approval (zero shared in-memory state).
    worker1.shutdown().await?;
    assert!(mcp.calls(TOOL_HOLD_FO).is_empty());

    let worker2 =
        start_worker(&temporal_address, &task_queue, &control_plane_url, &mcp.url).await?;

    // 3. Deliver the signed Approve decision signal to Worker #2.
    post_bridge(
        &http,
        worker2.addr,
        &format!("/workflows/{wf_id}/signal/decision"),
        &json!({
            "orgId": ORG,
            "actionId": action_id,
            "decision": "approved",
            "warrant": null
        }),
    )
    .await?;

    let handle = worker2.client.get_workflow_handle::<FlowRun>(wf_id.clone());
    let result = timeout(DEADLINE, handle.get_result(Default::default())).await??;
    assert_eq!(result["status"], "succeeded", "{result}");

    // 4. Assert BOTH open fulfillment orders received hold calls while closed 95000 was untouched.
    let hold_calls = mcp.calls(TOOL_HOLD_FO);
    assert_eq!(
        hold_calls.len(),
        2,
        "expected holds on 95001 and 95002 only, got: {hold_calls:?}"
    );
    assert_eq!(hold_calls[0].args["fulfillment_order_id"], FO_OPEN_1);
    assert_eq!(hold_calls[0].args["reason"], "HIGH_RISK_OF_FRAUD");
    assert_eq!(
        hold_calls[0].idempotency_header.as_deref(),
        Some("hold:sh_create_820982911946154520:gid://shopify/FulfillmentOrder/95001")
    );
    assert_eq!(
        hold_calls[0].meta_idempotency_key.as_deref(),
        Some("hold:sh_create_820982911946154520:gid://shopify/FulfillmentOrder/95001")
    );
    assert_eq!(hold_calls[1].args["fulfillment_order_id"], FO_OPEN_2);
    assert_eq!(hold_calls[1].args["reason"], "HIGH_RISK_OF_FRAUD");
    assert_eq!(
        hold_calls[1].idempotency_header.as_deref(),
        Some("hold:sh_create_820982911946154520:gid://shopify/FulfillmentOrder/95002")
    );
    assert_eq!(
        hold_calls[1].meta_idempotency_key.as_deref(),
        Some("hold:sh_create_820982911946154520:gid://shopify/FulfillmentOrder/95002")
    );
    assert!(
        hold_calls
            .iter()
            .all(|call| call.args["fulfillment_order_id"] != FO_CLOSED),
        "closed fulfillment order 95000 must remain untouched"
    );

    // 5. Assert BOTH hold IDs are recorded in the for_each step record and Slack summary.
    let loop_step =
        find_step(&records, run_id, "hold_locations").expect("missing hold_locations step");
    assert_eq!(loop_step["status"], "succeeded");
    assert_eq!(loop_step["output_json"]["count"], 3);
    assert_eq!(
        loop_step["output_json"]["results"],
        json!([
            {
                "skipped": true,
                "fulfillment_order_id": FO_CLOSED,
                "status": "CLOSED"
            },
            {
                "fulfillment_order_id": FO_OPEN_1,
                "hold_id": HOLD_1,
                "status": "ON_HOLD",
                "reason": "HIGH_RISK_OF_FRAUD"
            },
            {
                "fulfillment_order_id": FO_OPEN_2,
                "hold_id": HOLD_2,
                "status": "ON_HOLD",
                "reason": "HIGH_RISK_OF_FRAUD"
            }
        ])
    );

    let slack_calls = mcp.calls(TOOL_SLACK_POST);
    assert_eq!(slack_calls.len(), 1);
    let slack_text = slack_calls[0].args["text"].as_str().unwrap();
    assert!(slack_text.contains(HOLD_1), "{slack_text}");
    assert!(slack_text.contains(HOLD_2), "{slack_text}");

    // 6. Replay parent FlowRun and child FlowBatchChild cleanly with zero NDEs and zero raw warrant leak.
    let replayer = build_replayer()?;
    let parent_replay = replayer
        .replay_workflows([handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("parent replay result");
    assert_eq!(parent_replay.replay_failure, None);
    assert!(
        !parent_replay.history.events().iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::WorkflowTaskFailedEventAttributes(_))
        )),
        "parent workflow must replay cleanly after restart without NDEs"
    );
    assert!(
        parent_replay.history.events().iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::TimerStartedEventAttributes(_))
        )) && parent_replay.history.events().iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::WorkflowExecutionSignaledEventAttributes(_))
        )) && parent_replay.history.events().iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::TimerCanceledEventAttributes(_))
        )),
        "expected approval timer start, decision signal, and timer cancel in parent history"
    );
    let history_debug = format!("{:?}", parent_replay.history.events());
    assert!(
        !history_debug.contains("war_v1."),
        "raw warrant token leaked into Temporal history"
    );

    let batch_handle = worker2
        .client
        .get_workflow_handle::<FlowBatchChild>(format!("{wf_id}:hold_locations:batch:0"));
    let batch_replay = replayer
        .replay_workflows([batch_handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("batch child replay result");
    assert_eq!(batch_replay.replay_failure, None);

    worker2.shutdown().await?;
    cp_handle.abort();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn merchant_demo_mode_simulated_provenance_e2e() -> Result<()> {
    const ORDER_GID: &str = "gid://shopify/Order/820982911946154530";
    const FO_GID: &str = "gid://shopify/FulfillmentOrder/96001";
    const HOLD_GID: &str = "gid://shopify/FulfillmentHold/96001";

    let (_temporal, temporal_address) = Temporal::start().await?;
    let run_tag = uuid::Uuid::new_v4().simple().to_string();
    let mcp = CommerceMcp::start(ORG, McpMode::Demo).await?;
    let pins = mcp.pins().await?;

    let definition = demo_mode_provenance_workflow(&pins[TOOL_ADD_TAG], &pins[TOOL_HOLD_FO]);
    let report = flows_kernel::validate_flow_value(&definition);
    assert!(
        report.valid && report.warnings.is_empty(),
        "demo provenance workflow invalid: {report:?}"
    );

    let (control_plane_url, records, cp_handle) = start_control_plane().await?;
    let worker = start_worker(
        &temporal_address,
        &format!("merchant-demo-sim-e2e-{run_tag}"),
        &control_plane_url,
        &mcp.url,
    )
    .await?;
    let http = reqwest::Client::new();

    let wf_id = format!("wf-demo-sim-{run_tag}");
    let run_id = "run-demo-sim-1";
    post_bridge(
        &http,
        worker.addr,
        "/workflows/start",
        &json!({
            "workflowId": wf_id,
            "orgId": ORG,
            "flowSlug": "shopify-demo-simulated-provenance",
            "flowVersionId": "v1",
            "runRecordId": run_id,
            "definition": definition,
            "event": {
                "event_id": "sh_create_demo_96001",
                "provider": "shopify",
                "topic": "orders/create",
                "properties": {
                    "order_id": ORDER_GID,
                    "fulfillment_order_id": FO_GID
                }
            }
        }),
    )
    .await?;

    // Wait for governed approval gate; ungoverned tag_order has already executed in demo mode.
    let action_id = wait_for_pending_action(&records, run_id, "approve_hold").await?;
    assert!(action_id.starts_with("local_act_"));
    assert_eq!(mcp.calls(TOOL_ADD_TAG).len(), 1);
    assert!(mcp.calls(TOOL_HOLD_FO).is_empty());

    // Deliver signed approval decision so governed hold_fulfillment runs in demo mode.
    post_bridge(
        &http,
        worker.addr,
        &format!("/workflows/{wf_id}/signal/decision"),
        &json!({
            "orgId": ORG,
            "actionId": action_id,
            "decision": "approved",
            "warrant": null
        }),
    )
    .await?;

    let handle = worker.client.get_workflow_handle::<FlowRun>(wf_id);
    let result = timeout(DEADLINE, handle.get_result(Default::default())).await??;
    let expected_hold = json!({
        "fulfillment_order_id": FO_GID,
        "hold_id": HOLD_GID,
        "status": "ON_HOLD",
        "reason": "HIGH_RISK_OF_FRAUD"
    });
    assert_eq!(result["status"], "succeeded", "{result}");
    assert_eq!(result["output"], expected_hold);
    assert_eq!(mcp.calls(TOOL_HOLD_FO).len(), 1);

    // Assert BOTH ungoverned connect_tool AND governed approval->connect_tool persist simulated: true.
    let tag_step = find_step(&records, run_id, "tag_order").expect("missing tag_order step");
    assert_eq!(tag_step["status"], "succeeded");
    assert_eq!(
        tag_step["simulated"],
        json!(true),
        "ungoverned connect_tool must persist simulated: true: {tag_step}"
    );
    assert_eq!(
        tag_step["output_json"],
        json!({
            "order_id": ORDER_GID,
            "tag": "high-value-demo",
            "applied": true
        })
    );

    let hold_step =
        find_step(&records, run_id, "hold_fulfillment").expect("missing hold_fulfillment step");
    assert_eq!(hold_step["status"], "succeeded");
    assert_eq!(
        hold_step["simulated"],
        json!(true),
        "governed connect_tool must persist simulated: true: {hold_step}"
    );
    assert_eq!(hold_step["ledger_action_id"], json!(action_id));
    assert!(
        hold_step["ledger_receipt_id"]
            .as_str()
            .is_some_and(|r| r.starts_with("local_rcpt_")),
        "expected standalone receipt id: {hold_step}"
    );
    assert_eq!(hold_step["output_json"], expected_hold);

    let approval_step =
        find_step(&records, run_id, "approve_hold").expect("missing approve_hold step");
    assert!(
        approval_step.get("simulated").is_none(),
        "approval gate step itself must not be flagged simulated: {approval_step}"
    );

    let replay = build_replayer()?
        .replay_workflows([handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("single replay result");
    assert_eq!(replay.replay_failure, None);
    let history_debug = format!("{:?}", replay.history.events());
    assert!(
        !history_debug.contains("war_v1."),
        "raw warrant token leaked into Temporal history"
    );

    worker.shutdown().await?;
    cp_handle.abort();
    Ok(())
}

fn shopify_webhook_high_value_hold_slack_workflow(
    get_order_pin: &str,
    hold_pin: &str,
    tag_pin: &str,
    slack_pin: &str,
) -> Value {
    let loop_body = json!({
        "entry": "approve_hold",
        "nodes": [
            {
                "id": "approve_hold",
                "type": "approval",
                "ledgerAction": "shopify.fulfillment_order.hold",
                "governedTool": TOOL_HOLD_FO,
                "governedSchemaHash": hold_pin,
                "governedArgs": {
                    "fulfillment_order_id": { "$expr": "loop.item.id" },
                    "reason": "HIGH_RISK_OF_FRAUD",
                    "reason_notes": "Order exceeded $500 review threshold."
                },
                "risk": "standard",
                "target": { "$expr": "concat(steps.get_order.output.order_id, ':', loop.item.id)" },
                "amountCents": { "$expr": "steps.get_order.output.total_cents" },
                "currency": { "$expr": "steps.get_order.output.currency" },
                "expiresInSec": 3600,
                "input": {
                    "order_id": { "$expr": "steps.get_order.output.order_id" },
                    "order_number": { "$expr": "steps.get_order.output.order_number" },
                    "fulfillment_order_id": { "$expr": "loop.item.id" },
                    "fulfillment_order_status": { "$expr": "loop.item.status" },
                    "total_cents": { "$expr": "steps.get_order.output.total_cents" }
                }
            },
            {
                "id": "hold_fulfillment",
                "type": "connect_tool",
                "tool": TOOL_HOLD_FO,
                "schemaHash": hold_pin,
                "sideEffects": "non_idempotent",
                "idempotencyKey": { "$expr": "concat(steps.approve_hold.output.warrant.actionId, ':', loop.item.id)" },
                "warrantRef": { "$expr": "steps.approve_hold.output.warrant" },
                "args": {
                    "fulfillment_order_id": { "$expr": "loop.item.id" },
                    "reason": "HIGH_RISK_OF_FRAUD",
                    "reason_notes": "Order exceeded $500 review threshold."
                }
            },
            {
                "id": "tag_declined",
                "type": "connect_tool",
                "tool": TOOL_ADD_TAG,
                "schemaHash": tag_pin,
                "sideEffects": "idempotent",
                "args": {
                    "order_id": { "$expr": "steps.get_order.output.order_id" },
                    "tag": "hold-not-approved"
                }
            }
        ],
        "edges": [
            { "from": "approve_hold", "port": "approved", "to": "hold_fulfillment" },
            { "from": "approve_hold", "port": "rejected", "to": "tag_declined" },
            { "from": "approve_hold", "port": "expired", "to": "tag_declined" }
        ]
    });
    json!({
        "schema": "archway.flows.definition.v1",
        "slug": "shopify-webhook-high-value-hold-slack",
        "title": "Hold high-value Shopify orders and notify Slack",
        "tenant": {
            "connectProfileSlug": PROFILE,
            "consentPolicy": {
                "cancelOnWithdrawal": true
            }
        },
        "trigger": {
            "id": "on_shopify_order_created",
            "type": "webhook",
            "provider": "shopify",
            "eventTypes": ["orders/create"]
        },
        "nodes": [
            {
                "id": "extract_order",
                "type": "transform",
                "output": {
                    "order_id": {
                        "$expr": "str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))"
                    }
                }
            },
            {
                "id": "has_order_id",
                "type": "branch",
                "condition": {
                    "op": "neq",
                    "path": "steps.extract_order.output.order_id",
                    "value": ""
                }
            },
            {
                "id": "missing_order_id",
                "type": "stop_and_error",
                "message": "Shopify orders/create webhook payload is missing an order ID."
            },
            {
                "id": "get_order",
                "type": "query",
                "tool": TOOL_GET_ORDER,
                "schemaHash": get_order_pin,
                "sideEffects": "none",
                "args": {
                    "order_id": { "$expr": "steps.extract_order.output.order_id" }
                }
            },
            {
                "id": "is_high_value",
                "type": "branch",
                "condition": {
                    "op": "gte",
                    "path": "steps.get_order.output.total_cents",
                    "value": 50000
                }
            },
            {
                "id": "count_holdable_fulfillment_orders",
                "type": "transform",
                "output": {
                    "count": { "$expr": "len(steps.get_order.output.holdable_fulfillment_orders)" }
                }
            },
            {
                "id": "has_fulfillment_order",
                "type": "branch",
                "condition": {
                    "op": "gt",
                    "path": "steps.count_holdable_fulfillment_orders.output.count",
                    "value": 0
                }
            },
            {
                "id": "notify_slack",
                "type": "connect_tool",
                "tool": TOOL_SLACK_POST,
                "schemaHash": slack_pin,
                "sideEffects": "non_idempotent",
                "idempotencyKey": { "$expr": "concat('shopify-hold-review:', steps.get_order.output.order_id)" },
                "args": {
                    "channel": "#ops-orders",
                    "text": {
                        "$expr": "concat('High-value Shopify order ', steps.get_order.output.order_number, ' ($', steps.get_order.output.total_price, ' ', steps.get_order.output.currency, ') queued for fulfillment hold approval across ', str(steps.count_holdable_fulfillment_orders.output.count), ' eligible fulfillment order(s).')"
                    }
                }
            },
            {
                "id": "hold_each_fulfillment_order",
                "type": "for_each",
                "items": { "$expr": "steps.get_order.output.holdable_fulfillment_orders" },
                "maxItems": 50,
                "body": loop_body
            },
            {
                "id": "skip_standard_order",
                "type": "noop"
            },
            {
                "id": "skip_no_fulfillment_order",
                "type": "noop"
            }
        ],
        "edges": [
            { "from": "on_shopify_order_created", "port": "out", "to": "extract_order" },
            { "from": "extract_order", "port": "out", "to": "has_order_id" },
            { "from": "has_order_id", "port": "true", "to": "get_order" },
            { "from": "has_order_id", "port": "false", "to": "missing_order_id" },
            { "from": "get_order", "port": "out", "to": "is_high_value" },
            { "from": "is_high_value", "port": "true", "to": "count_holdable_fulfillment_orders" },
            { "from": "is_high_value", "port": "false", "to": "skip_standard_order" },
            { "from": "count_holdable_fulfillment_orders", "port": "out", "to": "has_fulfillment_order" },
            { "from": "has_fulfillment_order", "port": "true", "to": "notify_slack" },
            { "from": "has_fulfillment_order", "port": "false", "to": "skip_no_fulfillment_order" },
            { "from": "notify_slack", "port": "out", "to": "hold_each_fulfillment_order" }
        ]
    })
}

async fn wait_for_pending_actions(
    records: &Records,
    run_id: &str,
    node_id: &str,
    expected_count: usize,
) -> Result<Vec<Value>> {
    timeout(DEADLINE, async {
        loop {
            let pending: Vec<Value> = records
                .lock()
                .unwrap()
                .iter()
                .filter_map(|rec| {
                    if rec.run_id != run_id {
                        return None;
                    }
                    let status = rec.body.get("status").and_then(Value::as_str);
                    let id = rec
                        .body
                        .get("node_id")
                        .or_else(|| rec.body.get("nodeId"))
                        .and_then(Value::as_str);
                    (status == Some("waiting_approval") && id == Some(node_id))
                        .then(|| rec.body.clone())
                })
                .collect();
            if pending.len() >= expected_count {
                return Result::Ok(pending);
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await?
}

async fn wait_for_child_timer_started(
    client: &temporalio_client::Client,
    workflow_id: &str,
) -> Result<()> {
    let handle = client.get_workflow_handle::<FlowBatchChild>(workflow_id.to_owned());
    timeout(DEADLINE, async {
        loop {
            if let Ok(events) = handle.fetch_history(Default::default()).into_events().await
                && events.iter().any(|e| {
                    matches!(
                        e.attributes,
                        Some(Attributes::TimerStartedEventAttributes(_))
                    )
                })
            {
                return Result::Ok(());
            }
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn merchant_nested_for_each_standalone_approval_restart_e2e() -> Result<()> {
    const ORDER_GID: &str = "gid://shopify/Order/820982911946154540";
    const FO_CLOSED: &str = "gid://shopify/FulfillmentOrder/95000";
    const FO_OPEN_1: &str = "gid://shopify/FulfillmentOrder/95001";
    const FO_OPEN_2: &str = "gid://shopify/FulfillmentOrder/95002";
    const HOLD_1: &str = "gid://shopify/FulfillmentHold/95001";

    let (_temporal, temporal_address) = Temporal::start().await?;
    let run_tag = uuid::Uuid::new_v4().simple().to_string();
    let task_queue = format!("merchant-nested-approval-e2e-{run_tag}");
    let mcp = CommerceMcp::start(ORG, McpMode::Live).await?;
    let pins = mcp.pins().await?;

    mcp.set_order(
        ORDER_GID,
        json!({
            "order_id": ORDER_GID,
            "order_number": "#9002",
            "total_cents": 125000,
            "total_price": "1250.00",
            "currency": "USD",
            "fulfillment_status": "partial",
            "fulfillment_orders": [
                {
                    "id": FO_CLOSED,
                    "status": "CLOSED",
                    "assigned_location": "Warehouse East"
                },
                {
                    "id": FO_OPEN_1,
                    "status": "OPEN",
                    "assigned_location": "Warehouse West"
                },
                {
                    "id": FO_OPEN_2,
                    "status": "OPEN",
                    "assigned_location": "Warehouse Central"
                }
            ],
            "holdable_fulfillment_orders": [
                {
                    "id": FO_OPEN_1,
                    "status": "OPEN",
                    "assigned_location": "Warehouse West"
                },
                {
                    "id": FO_OPEN_2,
                    "status": "OPEN",
                    "assigned_location": "Warehouse Central"
                }
            ]
        }),
    );

    let definition = shopify_webhook_high_value_hold_slack_workflow(
        &pins[TOOL_GET_ORDER],
        &pins[TOOL_HOLD_FO],
        &pins[TOOL_ADD_TAG],
        &pins[TOOL_SLACK_POST],
    );
    let report = flows_kernel::validate_flow_value(&definition);
    assert!(
        report.valid,
        "shipped shopify-webhook-high-value-hold-slack workflow invalid: {report:?}"
    );

    let (control_plane_url, records, cp_handle) = start_control_plane().await?;
    let http = reqwest::Client::new();

    // 1. Start Worker #1 and trigger the exact flagship workflow topology.
    let worker1 =
        start_worker(&temporal_address, &task_queue, &control_plane_url, &mcp.url).await?;
    let wf_id = format!("wf-nested-hold-{run_tag}");
    let run_id = "run-nested-hold-1";
    post_bridge(
        &http,
        worker1.addr,
        "/workflows/start",
        &json!({
            "workflowId": wf_id,
            "orgId": ORG,
            "flowSlug": "shopify-webhook-high-value-hold-slack",
            "flowVersionId": "v1",
            "runRecordId": run_id,
            "definition": definition,
            "event": {
                "provider": "shopify",
                "eventType": "orders/create",
                "deliveryId": "del_9002_create",
                "verified": true,
                "payload": {
                    "id": 820982911946154540u64,
                    "admin_graphql_api_id": ORDER_GID,
                    "name": "#9002",
                    "order_number": 9002,
                    "total_price": "1250.00",
                    "currency": "USD"
                }
            }
        }),
    )
    .await?;

    // 2. Verify BOTH pending standalone approvals appear on the parent run with distinct action_ids
    // bound to 95001 and 95002.
    let pending_steps = wait_for_pending_actions(&records, run_id, "approve_hold", 2).await?;
    assert_eq!(
        pending_steps.len(),
        2,
        "expected exactly 2 pending standalone approval steps on parent run: {pending_steps:?}"
    );
    let pending_for = |fo_id: &str| -> Value {
        pending_steps
            .iter()
            .find(|step| {
                step["output_json"]["governedArgs"]["fulfillment_order_id"] == json!(fo_id)
            })
            .cloned()
            .unwrap_or_else(|| panic!("missing pending approval for {fo_id}: {pending_steps:?}"))
    };
    let pending_1 = pending_for(FO_OPEN_1);
    let pending_2 = pending_for(FO_OPEN_2);
    let action_id_1 = pending_1["ledger_action_id"]
        .as_str()
        .expect("missing ledger_action_id for 95001")
        .to_owned();
    let action_id_2 = pending_2["ledger_action_id"]
        .as_str()
        .expect("missing ledger_action_id for 95002")
        .to_owned();
    assert!(action_id_1.starts_with("local_act_"), "{action_id_1}");
    assert!(action_id_2.starts_with("local_act_"), "{action_id_2}");
    assert_ne!(action_id_1, action_id_2);
    assert_eq!(pending_1["attempt"], json!(1));
    assert_eq!(pending_2["attempt"], json!(2));
    let child_wf_0 = format!("{wf_id}:hold_each_fulfillment_order:batch:0");
    let child_wf_1 = format!("{wf_id}:hold_each_fulfillment_order:batch:1");
    assert_eq!(
        pending_1["output_json"]["childWorkflowId"],
        json!(child_wf_0)
    );
    assert_eq!(
        pending_2["output_json"]["childWorkflowId"],
        json!(child_wf_1)
    );
    assert_eq!(pending_1["output_json"]["nodeId"], json!("approve_hold"));
    assert_eq!(pending_2["output_json"]["nodeId"], json!("approve_hold"));
    assert_eq!(
        pending_1["output_json"]["target"],
        json!(format!("{ORDER_GID}:{FO_OPEN_1}"))
    );
    assert_eq!(
        pending_2["output_json"]["target"],
        json!(format!("{ORDER_GID}:{FO_OPEN_2}"))
    );
    assert_eq!(
        pending_1["output_json"]["governedTool"],
        json!(TOOL_HOLD_FO)
    );
    assert_eq!(
        pending_2["output_json"]["governedTool"],
        json!(TOOL_HOLD_FO)
    );

    // Confirm both child approval expiry timers are live and zero mutations ran before decisions.
    wait_for_child_timer_started(&worker1.client, &child_wf_0).await?;
    wait_for_child_timer_started(&worker1.client, &child_wf_1).await?;
    assert_eq!(mcp.calls(TOOL_GET_ORDER).len(), 1);
    assert_eq!(mcp.calls(TOOL_SLACK_POST).len(), 1);
    assert!(mcp.calls(TOOL_HOLD_FO).is_empty());
    assert!(mcp.calls(TOOL_ADD_TAG).is_empty());

    // 3. Kill and completely restart Worker #1 -> Worker #2 BEFORE approval 1 while BOTH 95001 and 95002 wait.
    worker1.shutdown().await?;
    assert!(mcp.calls(TOOL_HOLD_FO).is_empty());
    assert!(mcp.calls(TOOL_ADD_TAG).is_empty());
    let worker2 =
        start_worker(&temporal_address, &task_queue, &control_plane_url, &mcp.url).await?;

    // 4. Deliver signed Approve for 95001 to the PARENT FlowRun workflow ID on Worker #2.
    post_bridge(
        &http,
        worker2.addr,
        &format!("/workflows/{wf_id}/signal/decision"),
        &json!({
            "orgId": ORG,
            "actionId": action_id_1,
            "decision": "approved",
            "warrant": null
        }),
    )
    .await?;

    // Wait for batch:0 (95001) to finish holding while batch:1 (95002) remains waiting.
    let child_0_result = timeout(
        DEADLINE,
        worker2
            .client
            .get_workflow_handle::<FlowBatchChild>(child_wf_0.clone())
            .get_result(Default::default()),
    )
    .await??;
    assert!(
        child_0_result.to_string().contains(HOLD_1),
        "expected batch:0 to complete with hold for 95001: {child_0_result}"
    );
    let holds_after_first = mcp.calls(TOOL_HOLD_FO);
    assert_eq!(
        holds_after_first.len(),
        1,
        "approving 95001 must ONLY hold 95001, got: {holds_after_first:?}"
    );
    assert_eq!(holds_after_first[0].args["fulfillment_order_id"], FO_OPEN_1);
    assert!(mcp.calls(TOOL_ADD_TAG).is_empty());

    // Confirm item 1 resolved to succeeded on parent run steps while item 2 has not resolved yet.
    {
        let guard = records.lock().unwrap();
        let resolved_1 = guard.iter().any(|rec| {
            rec.run_id == run_id
                && rec.body["node_id"] == "approve_hold"
                && rec.body["attempt"] == json!(1)
                && rec.body["status"] == "succeeded"
                && rec.body["output_json"]["decision"] == "approved"
        });
        let resolved_2 = guard.iter().any(|rec| {
            rec.run_id == run_id
                && rec.body["node_id"] == "approve_hold"
                && rec.body["attempt"] == json!(2)
                && rec.body["status"] == "succeeded"
        });
        assert!(
            resolved_1,
            "item 1 approval must record succeeded on parent run"
        );
        assert!(!resolved_2, "item 2 approval must still be waiting");
    }

    // 5. Kill and completely restart Worker #2 -> Worker #3 BETWEEN approval 1 and decline 2 while 95002 waits.
    worker2.shutdown().await?;
    assert_eq!(mcp.calls(TOOL_HOLD_FO).len(), 1);
    assert!(mcp.calls(TOOL_ADD_TAG).is_empty());

    let worker3 =
        start_worker(&temporal_address, &task_queue, &control_plane_url, &mcp.url).await?;

    // 6. Deliver signed Decline (rejected) for 95002 to the PARENT FlowRun workflow ID on Worker #3.
    post_bridge(
        &http,
        worker3.addr,
        &format!("/workflows/{wf_id}/signal/decision"),
        &json!({
            "orgId": ORG,
            "actionId": action_id_2,
            "decision": "rejected",
            "warrant": null
        }),
    )
    .await?;

    let parent_handle = worker3.client.get_workflow_handle::<FlowRun>(wf_id.clone());
    let result = timeout(DEADLINE, parent_handle.get_result(Default::default())).await??;
    assert_eq!(result["status"], "succeeded", "{result}");

    // 6. Verify exact side effects:
    // - 95001 held with exact governed warrant + idempotency key binding
    // - 95002 took declined branch (shopify_add_order_tag with hold-not-approved, NO hold)
    // - 95000 (closed) completely untouched
    let hold_calls = mcp.calls(TOOL_HOLD_FO);
    assert_eq!(
        hold_calls.len(),
        1,
        "only 95001 should receive a fulfillment hold: {hold_calls:?}"
    );
    assert_eq!(hold_calls[0].args["fulfillment_order_id"], FO_OPEN_1);
    assert_eq!(hold_calls[0].args["reason"], "HIGH_RISK_OF_FRAUD");
    assert_eq!(
        hold_calls[0].args["reason_notes"],
        "Order exceeded $500 review threshold."
    );
    assert_eq!(
        hold_calls[0].idempotency_header.as_deref(),
        Some(action_id_1.as_str())
    );
    assert_eq!(
        hold_calls[0].meta_idempotency_key.as_deref(),
        Some(action_id_1.as_str())
    );
    assert!(
        hold_calls.iter().all(|call| {
            call.args["fulfillment_order_id"] != FO_OPEN_2
                && call.args["fulfillment_order_id"] != FO_CLOSED
        }),
        "95002 and closed 95000 must never be held"
    );

    let tag_calls = mcp.calls(TOOL_ADD_TAG);
    assert_eq!(
        tag_calls.len(),
        1,
        "declined 95002 must trigger tag_declined exactly once: {tag_calls:?}"
    );
    assert_eq!(
        tag_calls[0].args,
        json!({ "order_id": ORDER_GID, "tag": "hold-not-approved" })
    );

    let loop_step = find_step(&records, run_id, "hold_each_fulfillment_order")
        .expect("missing hold_each_fulfillment_order step");
    assert_eq!(loop_step["status"], "succeeded");
    assert_eq!(loop_step["output_json"]["count"], 2);
    assert_eq!(
        loop_step["output_json"]["results"],
        json!([
            {
                "fulfillment_order_id": FO_OPEN_1,
                "hold_id": HOLD_1,
                "status": "ON_HOLD",
                "reason": "HIGH_RISK_OF_FRAUD"
            },
            {
                "order_id": ORDER_GID,
                "tag": "hold-not-approved",
                "applied": true
            }
        ])
    );

    // Confirm item 2 resolution was also recorded on parent run steps.
    assert!(
        records.lock().unwrap().iter().any(|rec| {
            rec.run_id == run_id
                && rec.body["node_id"] == "approve_hold"
                && rec.body["attempt"] == json!(2)
                && rec.body["status"] == "succeeded"
                && rec.body["ledger_action_id"] == json!(action_id_2)
                && rec.body["output_json"]["decision"] == "rejected"
        }),
        "item 2 decline must record succeeded with decision=rejected on parent run"
    );

    // 7. Replay parent FlowRun AND BOTH FlowBatchChild histories cleanly with zero NDEs and zero war_v1. leak.
    let replayer = build_replayer()?;
    let parent_replay = replayer
        .replay_workflows([parent_handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("parent replay result");
    assert_eq!(parent_replay.replay_failure, None);
    assert!(
        !parent_replay.history.events().iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::WorkflowTaskFailedEventAttributes(_))
        )),
        "parent FlowRun had WorkflowTaskFailed / NDE after worker restart"
    );
    assert!(
        parent_replay.history.events().iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::SignalExternalWorkflowExecutionInitiatedEventAttributes(_))
        )),
        "expected parent FlowRun to forward approval signals to child workflows"
    );
    let parent_debug = format!("{:?}", parent_replay.history.events());
    assert!(
        !parent_debug.contains("war_v1."),
        "raw warrant token leaked into parent Temporal history"
    );

    for (label, child_wf_id) in [
        ("batch:0 (95001)", child_wf_0),
        ("batch:1 (95002)", child_wf_1),
    ] {
        let child_handle = worker3
            .client
            .get_workflow_handle::<FlowBatchChild>(child_wf_id);
        let child_replay = replayer
            .replay_workflows([child_handle.fetch_history(Default::default())])
            .await?
            .pop()
            .expect("child replay result");
        assert_eq!(child_replay.replay_failure, None, "{label} failed replay");
        assert!(
            !child_replay.history.events().iter().any(|e| matches!(
                e.attributes,
                Some(Attributes::WorkflowTaskFailedEventAttributes(_))
            )),
            "{label} had WorkflowTaskFailed / NDE after worker restart"
        );
        assert!(
            child_replay.history.events().iter().any(|e| matches!(
                e.attributes,
                Some(Attributes::TimerStartedEventAttributes(_))
            )) && child_replay.history.events().iter().any(|e| matches!(
                e.attributes,
                Some(Attributes::WorkflowExecutionSignaledEventAttributes(_))
            )) && child_replay.history.events().iter().any(|e| matches!(
                e.attributes,
                Some(Attributes::TimerCanceledEventAttributes(_))
            )),
            "{label} missing approval timer start, forwarded decision signal, or timer cancel"
        );
        let child_debug = format!("{:?}", child_replay.history.events());
        assert!(
            !child_debug.contains("war_v1."),
            "raw warrant token leaked into {label} Temporal history"
        );
    }

    worker3.shutdown().await?;
    cp_handle.abort();
    Ok(())
}
