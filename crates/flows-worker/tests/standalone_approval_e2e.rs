#[allow(dead_code)]
#[path = "support/connect.rs"]
mod connect;
#[allow(dead_code)]
#[path = "support/ledger.rs"]
mod ledger;

use std::{
    process::{Child, Command},
    sync::{Arc, Mutex},
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode},
    routing::post,
};
use connect::Connect;
use flows_worker::{
    activities::{
        AGENT_LOOP_MODE, AGENT_LOOP_TRANSCRIPT_DOMAIN, AgentExecError, AgentExecutor,
        AgentLoopToolCall, AgentRunRequest, AgentRunResult,
    },
    bridge::{WorkerConfig, WorkerServices, start_worker_and_bridge},
    connect::{ConnectEndpoint, ConnectEndpointResolver},
    control_plane::{sign_internal_request, unix_secs_now, verify_internal_signature},
    ledger::{derive_standalone_approval_secret, verify_warrant_token},
    workflow::FlowRun,
};
use ledger::Ledger;
use serde_json::{Value, json};
use temporalio_client::{Connection, ConnectionOptions, Url};
use temporalio_common::protos::temporal::api::history::v1::history_event::Attributes;
use temporalio_sdk::workflow_replayer::{WorkflowReplayer, WorkflowReplayerOptions};
use tokio::{
    net::TcpListener,
    time::{sleep, timeout},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
type Records = Arc<Mutex<Vec<Value>>>;

const ORG: &str = "org-standalone";
const PROFILE: &str = "store-primary";
const WRITE: &str = "gorgias_addInternalNote";
const INTERNAL: &str = "standalone-internal-secret";
const BRIDGE: &str = "standalone-bridge-secret";
const DEADLINE: Duration = Duration::from_secs(30);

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

async fn start_control_plane() -> Result<(String, Records, tokio::task::JoinHandle<()>)> {
    let records: Records = Arc::default();
    let state = records.clone();
    let app = Router::new()
        .route(
            "/internal/runs/{run}/steps",
            post(
                |State(records): State<Records>,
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
                    records.lock().unwrap().push(value);
                    StatusCode::OK
                },
            ),
        )
        .route(
            "/internal/runs/{run}/steps/batch",
            post(
                |State(records): State<Records>,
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
                        records.lock().unwrap().extend(steps.iter().cloned());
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

async fn wait_for_pending_action(records: &Records, node_id: &str) -> Result<String> {
    timeout(DEADLINE, async {
        loop {
            if let Some(action_id) = records.lock().unwrap().iter().find_map(|rec| {
                let status = rec.get("status").and_then(Value::as_str);
                let id = rec
                    .get("nodeId")
                    .or_else(|| rec.get("node_id"))
                    .and_then(Value::as_str);
                if status == Some("waiting_approval") && id == Some(node_id) {
                    rec.get("ledger_action_id")
                        .and_then(Value::as_str)
                        .or_else(|| {
                            rec.get("output_json")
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

async fn wait_for_approval_timer_started(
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

fn governed_flow(schema_hash: &str) -> Value {
    json!({
        "schema": "archway.flows.definition.v1",
        "slug": "standalone-approval-flow",
        "title": "Standalone approval governed write",
        "tenant": { "connectProfileSlug": PROFILE },
        "trigger": { "id": "start", "type": "manual" },
        "nodes": [
            {
                "id": "approve",
                "type": "approval",
                "ledgerAction": "gorgias.add_internal_note",
                "risk": "standard",
                "target": "ticket_42",
                "subject": "Approve note",
                "governedTool": WRITE,
                "governedSchemaHash": schema_hash,
                "governedArgs": { "ticketId": "ticket_42", "note": "Approved locally" },
                "input": { "ticketId": "ticket_42" },
                "expiresInSec": 3600
            },
            {
                "id": "add_note",
                "type": "connect_tool",
                "tool": WRITE,
                "schemaHash": schema_hash,
                "sideEffects": "non_idempotent",
                "idempotencyKey": { "$expr": "concat('note:', trigger.event_id)" },
                "warrantRef": { "$expr": "steps.approve.output.warrant" },
                "args": { "ticketId": "ticket_42", "note": "Approved locally" }
            },
            {
                "id": "declined_done",
                "type": "noop"
            }
        ],
        "edges": [
            { "from": "start", "port": "out", "to": "approve" },
            { "from": "approve", "port": "approved", "to": "add_note" },
            { "from": "approve", "port": "rejected", "to": "declined_done" }
        ]
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn standalone_approval_approve_decline_and_ledger_fail_closed_e2e() -> Result<()> {
    let (_temporal, temporal_address) = Temporal::start().await?;
    let run_tag = uuid::Uuid::new_v4().simple().to_string();
    let connect = Connect::start(ORG).await;
    let pins = connect.pins().await;
    let write_hash = pins[WRITE].clone();
    let definition = governed_flow(&write_hash);
    let report = flows_kernel::validate_flow_value(&definition);
    assert!(report.valid, "definition invalid: {:?}", report.errors);

    let (control_plane_url, records, cp_handle) = start_control_plane().await?;
    let mut resolver = ConnectEndpointResolver::single_tenant_dev(ConnectEndpoint {
        url: connect.url.clone(),
        bearer: connect::BEARER.into(),
    });
    resolver = resolver.with_loopback_endpoints(true);

    let services = WorkerServices {
        standalone_approval_secret: Some(derive_standalone_approval_secret(INTERNAL)),
        ..WorkerServices::default()
    };
    let worker = start_worker_and_bridge(WorkerConfig {
        services,
        temporal_address: temporal_address.clone(),
        namespace: "default".into(),
        task_queue: format!("standalone-approval-e2e-{run_tag}"),
        bind: "127.0.0.1:0".parse()?,
        bridge_secret: BRIDGE.into(),
        control_plane_url: control_plane_url.clone(),
        internal_secret: INTERNAL.into(),
        connect_url: connect.url.clone(),
        connect_token: connect::BEARER.into(),
        connect_resolver: Some(resolver.clone()),
        ledger_url: String::new(),
        ledger_token: String::new(),
        poll_interval_sec: Some(1),
        activity_timeout_sec: Some(30),
    })
    .await?;

    let http = reqwest::Client::new();

    // 1. Standalone approve path: pauses in waiting_approval, receives Approved with warrant=null,
    // issues & verifies HMAC standalone warrant, and executes the governed Connect tool once.
    let approve_wf = format!("wf-standalone-approve-{run_tag}");
    post_bridge(
        &http,
        worker.addr,
        "/workflows/start",
        &json!({
            "workflowId": approve_wf,
            "orgId": ORG,
            "flowSlug": "standalone-approval-flow",
            "flowVersionId": "v1",
            "runRecordId": "run-approve-1",
            "definition": definition,
            "event": { "event_id": "evt_approve_1" }
        }),
    )
    .await?;
    let approve_action_id = wait_for_pending_action(&records, "approve").await?;
    assert!(
        approve_action_id.starts_with("local_act_"),
        "expected local_act_ action id, got {approve_action_id}"
    );
    assert_eq!(connect.count(WRITE), 0);

    post_bridge(
        &http,
        worker.addr,
        &format!("/workflows/{approve_wf}/signal/decision"),
        &json!({
            "orgId": ORG,
            "actionId": approve_action_id,
            "decision": "approved",
            "warrant": null
        }),
    )
    .await?;

    let approve_handle = worker
        .client
        .get_workflow_handle::<FlowRun>(approve_wf.clone());
    let approve_result = timeout(DEADLINE, approve_handle.get_result(Default::default())).await??;
    assert_eq!(approve_result["status"], "succeeded", "{approve_result}");
    assert_eq!(connect.count(WRITE), 1);

    // Replay the completed workflow history and verify deterministic replay + zero raw warrant tokens.
    let replayer = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<FlowRun>()?
            .build(),
    )?;
    let replay = replayer
        .replay_workflows([approve_handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("single replay result");
    assert_eq!(
        replay.replay_failure, None,
        "standalone approval history failed replay"
    );
    let history_debug = format!("{:?}", replay.history.events());
    assert!(
        !history_debug.contains("war_v1."),
        "raw warrant token leaked into Temporal history"
    );

    // 2. Standalone "declined" path: pauses, receives "declined", routes to rejected port,
    // and never executes the governed Connect tool.
    records.lock().unwrap().clear();
    let decline_wf = format!("wf-standalone-decline-{run_tag}");
    post_bridge(
        &http,
        worker.addr,
        "/workflows/start",
        &json!({
            "workflowId": decline_wf,
            "orgId": ORG,
            "flowSlug": "standalone-approval-flow",
            "flowVersionId": "v1",
            "runRecordId": "run-decline-1",
            "definition": definition,
            "event": { "event_id": "evt_decline_1" }
        }),
    )
    .await?;
    let decline_action_id = wait_for_pending_action(&records, "approve").await?;
    assert!(decline_action_id.starts_with("local_act_"));

    post_bridge(
        &http,
        worker.addr,
        &format!("/workflows/{decline_wf}/signal/decision"),
        &json!({
            "orgId": ORG,
            "actionId": decline_action_id,
            "decision": "declined",
            "warrant": null,
            "reason": "operator declined"
        }),
    )
    .await?;

    let decline_handle = worker
        .client
        .get_workflow_handle::<FlowRun>(decline_wf.clone());
    let decline_result = timeout(DEADLINE, decline_handle.get_result(Default::default())).await??;
    assert_eq!(decline_result["status"], "succeeded", "{decline_result}");
    assert_eq!(
        connect.count(WRITE),
        1,
        "declined workflow must not execute governed Connect tool"
    );

    worker.shutdown().await?;

    // 3. Configured Action Ledger fail-closed: even if standalone_approval_secret is populated on
    // WorkerServices, a worker with ACTION_LEDGER_URL/API_KEY configured uses the real ledger
    // (never synthesizes local_act_*) and rejects local_act_* warrants.
    records.lock().unwrap().clear();
    let mock_ledger = Ledger::new(ORG, "ledger-e2e-tok");
    let ledger_listener = TcpListener::bind("127.0.0.1:0").await?;
    let ledger_url = format!("http://{}", ledger_listener.local_addr()?);
    let ledger_router = mock_ledger.router();
    let ledger_srv =
        tokio::spawn(async move { axum::serve(ledger_listener, ledger_router).await.unwrap() });

    let ledger_worker = start_worker_and_bridge(WorkerConfig {
        services: WorkerServices {
            standalone_approval_secret: Some(derive_standalone_approval_secret(INTERNAL)),
            ..WorkerServices::default()
        },
        temporal_address,
        namespace: "default".into(),
        task_queue: format!("standalone-ledger-failclosed-e2e-{run_tag}"),
        bind: "127.0.0.1:0".parse()?,
        bridge_secret: BRIDGE.into(),
        control_plane_url,
        internal_secret: INTERNAL.into(),
        connect_url: connect.url.clone(),
        connect_token: connect::BEARER.into(),
        connect_resolver: Some(resolver),
        ledger_url,
        ledger_token: "ledger-e2e-tok".into(),
        poll_interval_sec: None,
        activity_timeout_sec: Some(30),
    })
    .await?;

    let ledger_wf = format!("wf-ledger-failclosed-{run_tag}");
    post_bridge(
        &http,
        ledger_worker.addr,
        "/workflows/start",
        &json!({
            "workflowId": ledger_wf,
            "orgId": ORG,
            "flowSlug": "standalone-approval-flow",
            "flowVersionId": "v1",
            "runRecordId": "run-ledger-1",
            "definition": definition,
            "event": { "event_id": "evt_ledger_1" }
        }),
    )
    .await?;
    let ledger_action_id = wait_for_pending_action(&records, "approve").await?;
    assert!(
        !ledger_action_id.starts_with("local_act_"),
        "configured Action Ledger must never synthesize local_act_* action IDs: {ledger_action_id}"
    );
    post_bridge(
        &http,
        ledger_worker.addr,
        &format!("/workflows/{ledger_wf}/signal/decision"),
        &json!({
            "orgId": ORG,
            "actionId": ledger_action_id,
            "decision": "declined",
            "warrant": null
        }),
    )
    .await?;
    let ledger_handle = ledger_worker
        .client
        .get_workflow_handle::<FlowRun>(ledger_wf.clone());
    let ledger_result = timeout(DEADLINE, ledger_handle.get_result(Default::default())).await??;
    assert_eq!(ledger_result["status"], "succeeded", "{ledger_result}");
    assert_eq!(connect.count(WRITE), 1);

    ledger_worker.shutdown().await?;
    ledger_srv.abort();
    cp_handle.abort();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn standalone_approval_worker_restart_durability_e2e() -> Result<()> {
    let (_temporal, temporal_address) = Temporal::start().await?;
    let run_tag = uuid::Uuid::new_v4().simple().to_string();
    let task_queue = format!("standalone-approval-restart-e2e-{run_tag}");
    let connect = Connect::start(ORG).await;
    let pins = connect.pins().await;
    let write_hash = pins[WRITE].clone();
    let definition = governed_flow(&write_hash);
    let report = flows_kernel::validate_flow_value(&definition);
    assert!(report.valid, "definition invalid: {:?}", report.errors);

    let (control_plane_url, records, cp_handle) = start_control_plane().await?;
    let http = reqwest::Client::new();

    // 1. Start Worker #1 in standalone mode (ledger = None, standalone_approval_secret = Some(...)).
    let resolver_1 = ConnectEndpointResolver::single_tenant_dev(ConnectEndpoint {
        url: connect.url.clone(),
        bearer: connect::BEARER.into(),
    })
    .with_loopback_endpoints(true);
    let worker1 = start_worker_and_bridge(WorkerConfig {
        services: WorkerServices {
            standalone_approval_secret: Some(derive_standalone_approval_secret(INTERNAL)),
            ..WorkerServices::default()
        },
        temporal_address: temporal_address.clone(),
        namespace: "default".into(),
        task_queue: task_queue.clone(),
        bind: "127.0.0.1:0".parse()?,
        bridge_secret: BRIDGE.into(),
        control_plane_url: control_plane_url.clone(),
        internal_secret: INTERNAL.into(),
        connect_url: connect.url.clone(),
        connect_token: connect::BEARER.into(),
        connect_resolver: Some(resolver_1),
        ledger_url: String::new(),
        ledger_token: String::new(),
        poll_interval_sec: Some(1),
        activity_timeout_sec: Some(30),
    })
    .await?;

    // 2. Start approval -> governed connect_tool workflow and wait until it pauses in waiting_approval.
    let restart_wf = format!("wf-standalone-restart-{run_tag}");
    post_bridge(
        &http,
        worker1.addr,
        "/workflows/start",
        &json!({
            "workflowId": restart_wf,
            "orgId": ORG,
            "flowSlug": "standalone-approval-flow",
            "flowVersionId": "v1",
            "runRecordId": "run-restart-1",
            "definition": definition,
            "event": { "event_id": "evt_restart_1" }
        }),
    )
    .await?;
    let action_id = wait_for_pending_action(&records, "approve").await?;
    assert!(
        action_id.starts_with("local_act_"),
        "expected local_act_ action id, got {action_id}"
    );
    wait_for_approval_timer_started(&worker1.client, &restart_wf).await?;
    assert_eq!(
        connect.count(WRITE),
        0,
        "governed Connect tool must not execute before approval"
    );

    // 3. Shut down Worker #1 completely to simulate a full worker restart mid-approval.
    worker1.shutdown().await?;
    assert_eq!(
        connect.count(WRITE),
        0,
        "governed Connect tool must not execute during worker shutdown"
    );

    // 4. Start brand-new Worker #2 on the same task queue with the same standalone_approval_secret
    // and zero shared in-memory state.
    let resolver_2 = ConnectEndpointResolver::single_tenant_dev(ConnectEndpoint {
        url: connect.url.clone(),
        bearer: connect::BEARER.into(),
    })
    .with_loopback_endpoints(true);
    let worker2 = start_worker_and_bridge(WorkerConfig {
        services: WorkerServices {
            standalone_approval_secret: Some(derive_standalone_approval_secret(INTERNAL)),
            ..WorkerServices::default()
        },
        temporal_address,
        namespace: "default".into(),
        task_queue,
        bind: "127.0.0.1:0".parse()?,
        bridge_secret: BRIDGE.into(),
        control_plane_url,
        internal_secret: INTERNAL.into(),
        connect_url: connect.url.clone(),
        connect_token: connect::BEARER.into(),
        connect_resolver: Some(resolver_2),
        ledger_url: String::new(),
        ledger_token: String::new(),
        poll_interval_sec: Some(1),
        activity_timeout_sec: Some(30),
    })
    .await?;

    // 5. Send the Approved decision signal (warrant: null) to Worker #2's bridge.
    post_bridge(
        &http,
        worker2.addr,
        &format!("/workflows/{restart_wf}/signal/decision"),
        &json!({
            "orgId": ORG,
            "actionId": action_id,
            "decision": "approved",
            "warrant": null
        }),
    )
    .await?;

    // 6. Assert Worker #2 replays without NDE, issues & verifies the stateless HMAC standalone
    // warrant, executes the governed Connect tool exactly once, and completes cleanly.
    let handle = worker2
        .client
        .get_workflow_handle::<FlowRun>(restart_wf.clone());
    let result = timeout(DEADLINE, handle.get_result(Default::default())).await??;
    assert_eq!(result["status"], "succeeded", "{result}");
    assert_eq!(
        connect.count(WRITE),
        1,
        "governed Connect tool must execute exactly once across worker restart"
    );
    assert!(
        records.lock().unwrap().iter().any(|rec| {
            rec.get("status").and_then(Value::as_str) == Some("succeeded")
                && rec
                    .get("nodeId")
                    .or_else(|| rec.get("node_id"))
                    .and_then(Value::as_str)
                    == Some("add_note")
        }),
        "expected succeeded control-plane record for governed step add_note"
    );

    let replayer = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<FlowRun>()?
            .build(),
    )?;
    let replay = replayer
        .replay_workflows([handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("single replay result");
    assert_eq!(
        replay.replay_failure, None,
        "post-restart standalone approval history failed deterministic replay"
    );
    assert!(
        !replay.history.events().iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::WorkflowTaskFailedEventAttributes(_))
        )),
        "Worker #2 must replay workflow history without any WorkflowTaskFailed / NDE events"
    );
    assert!(
        replay.history.events().iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::TimerStartedEventAttributes(_))
        )) && replay.history.events().iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::WorkflowExecutionSignaledEventAttributes(_))
        )) && replay.history.events().iter().any(|e| matches!(
            e.attributes,
            Some(Attributes::TimerCanceledEventAttributes(_))
        )),
        "expected approval timer start, decision signal, and timer cancel in replayed history"
    );
    let history_debug = format!("{:?}", replay.history.events());
    assert!(
        !history_debug.contains("war_v1."),
        "raw warrant token leaked into Temporal history"
    );

    worker2.shutdown().await?;
    cp_handle.abort();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ungoverned_connect_tool_simulated_meta_propagation_e2e() -> Result<()> {
    const READ: &str = "shopify_getOrder";
    let (_temporal, temporal_address) = Temporal::start().await?;
    let run_tag = uuid::Uuid::new_v4().simple().to_string();
    let connect = Connect::start(ORG).await;
    let pins = connect.pins().await;
    let read_hash = pins[READ].clone();
    let write_hash = pins[WRITE].clone();

    let definition = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "ungoverned-simulated-flow",
        "title": "Ungoverned Connect demo visibility",
        "tenant": { "connectProfileSlug": PROFILE },
        "trigger": { "id": "start", "type": "manual" },
        "nodes": [
            {
                "id": "read_order",
                "type": "connect_tool",
                "tool": READ,
                "schemaHash": read_hash,
                "sideEffects": "none",
                "args": { "orderId": { "$expr": "trigger.orderId" } }
            },
            {
                "id": "write_note",
                "type": "connect_tool",
                "tool": WRITE,
                "schemaHash": write_hash,
                "sideEffects": "non_idempotent",
                "idempotencyKey": { "$expr": "concat('note:', trigger.orderId)" },
                "args": {
                    "orderId": { "$expr": "steps.read_order.output.orderId" },
                    "note": "Checked order"
                }
            }
        ],
        "edges": [
            { "from": "start", "port": "out", "to": "read_order" },
            { "from": "read_order", "port": "out", "to": "write_note" }
        ]
    });
    let report = flows_kernel::validate_flow_value(&definition);
    assert!(report.valid, "definition invalid: {:?}", report.errors);

    let (control_plane_url, records, cp_handle) = start_control_plane().await?;
    let resolver = ConnectEndpointResolver::single_tenant_dev(ConnectEndpoint {
        url: connect.url.clone(),
        bearer: connect::BEARER.into(),
    })
    .with_loopback_endpoints(true);
    let worker = start_worker_and_bridge(WorkerConfig {
        services: WorkerServices::default(),
        temporal_address,
        namespace: "default".into(),
        task_queue: format!("ungoverned-simulated-e2e-{run_tag}"),
        bind: "127.0.0.1:0".parse()?,
        bridge_secret: BRIDGE.into(),
        control_plane_url,
        internal_secret: INTERNAL.into(),
        connect_url: connect.url.clone(),
        connect_token: connect::BEARER.into(),
        connect_resolver: Some(resolver),
        ledger_url: String::new(),
        ledger_token: String::new(),
        poll_interval_sec: None,
        activity_timeout_sec: Some(30),
    })
    .await?;

    let http = reqwest::Client::new();
    let replayer = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<FlowRun>()?
            .build(),
    )?;

    let find_step = |node_id: &str| -> Value {
        records
            .lock()
            .unwrap()
            .iter()
            .find(|rec| rec.get("node_id").and_then(Value::as_str) == Some(node_id))
            .cloned()
            .unwrap_or_else(|| panic!("missing recorded step {node_id}"))
    };

    // 1. Demo/simulated ungoverned local read + remote write: untouched output AND simulated: true on Step::record.
    let expected_read = json!({"orderId": "ord_demo_1", "found": true});
    let expected_write = json!({"added": true, "noteId": "note_demo_1"});
    connect.reply_once_with_meta(
        READ,
        expected_read.clone(),
        json!({"simulated": true, "mode": "demo"}),
    );
    connect.reply_once_with_meta(
        WRITE,
        expected_write.clone(),
        json!({"simulated": true, "mode": "demo"}),
    );
    let demo_wf = format!("wf-ungoverned-demo-{run_tag}");
    post_bridge(
        &http,
        worker.addr,
        "/workflows/start",
        &json!({
            "workflowId": demo_wf,
            "orgId": ORG,
            "flowSlug": "ungoverned-simulated-flow",
            "flowVersionId": "v1",
            "runRecordId": "run-demo-1",
            "definition": definition,
            "event": { "orderId": "ord_demo_1" }
        }),
    )
    .await?;
    let demo_handle = worker.client.get_workflow_handle::<FlowRun>(demo_wf);
    let demo_result = timeout(DEADLINE, demo_handle.get_result(Default::default())).await??;
    assert_eq!(demo_result["status"], "succeeded", "{demo_result}");
    assert_eq!(demo_result["output"], expected_write);

    let demo_read_rec = find_step("read_order");
    assert_eq!(demo_read_rec["simulated"], json!(true), "{demo_read_rec}");
    assert_eq!(demo_read_rec["output_json"], expected_read);
    let demo_write_rec = find_step("write_note");
    assert_eq!(demo_write_rec["simulated"], json!(true), "{demo_write_rec}");
    assert_eq!(demo_write_rec["output_json"], expected_write);

    let demo_replay = replayer
        .replay_workflows([demo_handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("single replay result");
    assert_eq!(demo_replay.replay_failure, None);

    // 2. Live ungoverned local read + remote write: untouched output AND NO simulated flag on Step::record.
    records.lock().unwrap().clear();
    let live_read = json!({"orderId": "ord_live_1", "found": true});
    let live_write = json!({"added": true, "noteId": "note_live_1"});
    connect.reply_once(READ, live_read.clone());
    connect.reply_once(WRITE, live_write.clone());
    let live_wf = format!("wf-ungoverned-live-{run_tag}");
    post_bridge(
        &http,
        worker.addr,
        "/workflows/start",
        &json!({
            "workflowId": live_wf,
            "orgId": ORG,
            "flowSlug": "ungoverned-simulated-flow",
            "flowVersionId": "v1",
            "runRecordId": "run-live-1",
            "definition": definition,
            "event": { "orderId": "ord_live_1" }
        }),
    )
    .await?;
    let live_handle = worker.client.get_workflow_handle::<FlowRun>(live_wf);
    let live_result = timeout(DEADLINE, live_handle.get_result(Default::default())).await??;
    assert_eq!(live_result["status"], "succeeded", "{live_result}");
    assert_eq!(live_result["output"], live_write);

    let live_read_rec = find_step("read_order");
    assert!(
        live_read_rec.get("simulated").is_none(),
        "live ungoverned read must not set simulated: {live_read_rec}"
    );
    assert_eq!(live_read_rec["output_json"], live_read);
    let live_write_rec = find_step("write_note");
    assert!(
        live_write_rec.get("simulated").is_none(),
        "live ungoverned write must not set simulated: {live_write_rec}"
    );
    assert_eq!(live_write_rec["output_json"], live_write);

    let live_replay = replayer
        .replay_workflows([live_handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("single replay result");
    assert_eq!(live_replay.replay_failure, None);

    worker.shutdown().await?;
    cp_handle.abort();
    Ok(())
}

fn extract_guide_workflow_by_slug(slug: &str) -> Value {
    let guide_path =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../docs/AGENT-FIRST-GUIDE.md");
    let markdown = std::fs::read_to_string(&guide_path)
        .unwrap_or_else(|e| panic!("failed reading {}: {e}", guide_path.display()));
    let mut in_json = false;
    let mut buf = String::new();
    for line in markdown.lines() {
        let trimmed = line.trim();
        if !in_json && trimmed == "```json" {
            in_json = true;
            buf.clear();
            continue;
        }
        if in_json && trimmed == "```" {
            in_json = false;
            if let Ok(parsed) = serde_json::from_str::<Value>(&buf)
                && parsed.get("slug").and_then(Value::as_str) == Some(slug)
            {
                return parsed;
            }
            continue;
        }
        if in_json {
            buf.push_str(line);
            buf.push('\n');
        }
    }
    panic!("workflow slug '{slug}' not found in docs/AGENT-FIRST-GUIDE.md");
}

struct RecordingGuideAgent {
    seen: Arc<Mutex<Vec<AgentRunRequest>>>,
}

#[async_trait]
impl AgentExecutor for RecordingGuideAgent {
    async fn run(
        &self,
        request: AgentRunRequest,
    ) -> std::result::Result<AgentRunResult, AgentExecError> {
        self.seen.lock().unwrap().push(request.clone());
        if request.mode.as_deref() == Some(AGENT_LOOP_MODE) {
            let warrant = request
                .resolved_warrants
                .as_ref()
                .and_then(|map| map.get("shopify_capture_payment"))
                .expect("agent_loop request must carry resolved shopify_capture_payment warrant");
            let capture_args = json!({
                "order_id": "gid://shopify/Order/5678905099",
                "amount": "920.00",
                "currency": "USD"
            });
            let transcript = json!([
                { "turn": 0, "role": "user" },
                {
                    "turn": 1,
                    "role": "assistant",
                    "toolCalls": [{
                        "id": "call_capture_1",
                        "name": "shopify_capture_payment",
                        "arguments": capture_args
                    }]
                },
                {
                    "turn": 1,
                    "role": "tool",
                    "toolCallId": "call_capture_1",
                    "tool": "shopify_capture_payment",
                    "mutating": true,
                    "isError": false
                },
                { "turn": 2, "role": "assistant" }
            ]);
            let transcript_sha256 = format!(
                "sha256:{}",
                flows_kernel::canonical::canonical_digest(
                    AGENT_LOOP_TRANSCRIPT_DOMAIN,
                    &transcript
                )
                .expect("canonical transcript digest")
            );
            return Ok(AgentRunResult {
                ok: true,
                output: Some(json!({
                    "captured": true,
                    "summary": "Captured 920.00 USD for #1042 via warranted agent_loop"
                })),
                code: None,
                message: None,
                usage: None,
                tool_audit: None,
                trace_id: None,
                status: Some("completed".into()),
                turns_used: Some(2),
                total_tokens: Some(128),
                tool_calls: Some(vec![AgentLoopToolCall {
                    turn: 1,
                    tool: "shopify_capture_payment".into(),
                    mutating: true,
                    ok: true,
                    args_sha256: warrant.args_sha256.clone(),
                    error_code: None,
                    warrant_action_id: Some(warrant.action_id.clone()),
                }]),
                transcript: Some(transcript),
                transcript_sha256: Some(transcript_sha256),
                stop_reason: None,
                uncertain_action_ids: None,
                completed_action_ids: Some(vec![warrant.action_id.clone()]),
            });
        }

        let _warrant = request
            .warrant
            .as_ref()
            .expect("agent request must carry issued standalone warrant");
        Ok(AgentRunResult {
            ok: true,
            output: Some(json!({
                "captured": true,
                "summary": "Captured 920.00 USD for #1042 via warranted agent"
            })),
            code: None,
            message: None,
            usage: None,
            tool_audit: Some(json!([])),
            trace_id: None,
            status: None,
            turns_used: None,
            total_tokens: None,
            tool_calls: None,
            transcript: None,
            transcript_sha256: None,
            stop_reason: None,
            uncertain_action_ids: None,
            completed_action_ids: None,
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn guide_governed_agent_and_agent_loop_workflows_execute_end_to_end() -> Result<()> {
    let agent_def = extract_guide_workflow_by_slug("shopify-warranted-agent-capture");
    let loop_def = extract_guide_workflow_by_slug("shopify-warranted-agent-loop-capture");

    let agent_validation = flows_kernel::validate_flow_value(&agent_def);
    assert!(
        agent_validation.valid && agent_validation.errors.is_empty(),
        "shopify-warranted-agent-capture must validate cleanly: {agent_validation:?}"
    );
    let loop_validation = flows_kernel::validate_flow_value(&loop_def);
    assert!(
        loop_validation.valid && loop_validation.errors.is_empty(),
        "shopify-warranted-agent-loop-capture must validate cleanly: {loop_validation:?}"
    );

    let (_temporal, temporal_address) = Temporal::start().await?;
    let (control_plane_url, records, cp_handle) = start_control_plane().await?;
    let connect = Connect::start(ORG).await;
    let resolver = ConnectEndpointResolver::single_tenant_dev(ConnectEndpoint {
        url: connect.url.clone(),
        bearer: connect::BEARER.into(),
    })
    .with_loopback_endpoints(true);
    let seen_requests: Arc<Mutex<Vec<AgentRunRequest>>> = Arc::default();
    let run_tag = uuid::Uuid::new_v4().simple().to_string();
    let worker = start_worker_and_bridge(WorkerConfig {
        services: WorkerServices {
            standalone_approval_secret: Some(derive_standalone_approval_secret(INTERNAL)),
            agent_executor: Some(Arc::new(RecordingGuideAgent {
                seen: seen_requests.clone(),
            })),
            ..WorkerServices::default()
        },
        temporal_address,
        namespace: "default".into(),
        task_queue: format!("guide-governed-e2e-{run_tag}"),
        bind: "127.0.0.1:0".parse()?,
        bridge_secret: BRIDGE.into(),
        control_plane_url,
        internal_secret: INTERNAL.into(),
        connect_url: connect.url.clone(),
        connect_token: connect::BEARER.into(),
        connect_resolver: Some(resolver),
        ledger_url: String::new(),
        ledger_token: String::new(),
        poll_interval_sec: None,
        activity_timeout_sec: Some(30),
    })
    .await?;

    let http = reqwest::Client::new();
    let sample_event = json!({
        "eventType": "orders/create",
        "payload": {
            "id": 5678905099_i64,
            "admin_graphql_api_id": "gid://shopify/Order/5678905099",
            "name": "#1042",
            "total_price": "920.00",
            "currency": "USD"
        }
    });
    let replayer = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<FlowRun>()?
            .build(),
    )?;

    // 1. Execute verbatim shopify-warranted-agent-capture workflow
    let agent_wf = format!("wf-guide-agent-{run_tag}");
    post_bridge(
        &http,
        worker.addr,
        "/workflows/start",
        &json!({
            "workflowId": agent_wf,
            "orgId": ORG,
            "flowSlug": "shopify-warranted-agent-capture",
            "flowVersionId": "v1",
            "runRecordId": "run-guide-agent-1",
            "definition": agent_def,
            "event": sample_event
        }),
    )
    .await?;
    let agent_action_id = wait_for_pending_action(&records, "approve_capture").await?;
    assert!(
        agent_action_id.starts_with("local_act_"),
        "expected standalone local_act_*, got {agent_action_id}"
    );
    post_bridge(
        &http,
        worker.addr,
        &format!("/workflows/{agent_wf}/signal/decision"),
        &json!({
            "orgId": ORG,
            "actionId": agent_action_id,
            "decision": "approved",
            "warrant": null,
            "reason": "operator approved agent capture"
        }),
    )
    .await?;
    let agent_handle = worker.client.get_workflow_handle::<FlowRun>(agent_wf);
    let agent_result = timeout(DEADLINE, agent_handle.get_result(Default::default())).await??;
    assert_eq!(agent_result["status"], "succeeded", "{agent_result}");
    assert_eq!(agent_result["output"]["captured"], json!(true));

    {
        let requests = seen_requests.lock().unwrap();
        assert_eq!(requests.len(), 1);
        let req = &requests[0];
        assert_eq!(req.mode, None);
        assert_eq!(
            req.input.as_ref().and_then(|v| v.get("orderId")),
            Some(&json!("gid://shopify/Order/5678905099"))
        );
        let warrant = req.warrant.as_ref().expect("warrant passed to agent");
        assert_eq!(warrant.action_id, agent_action_id);
        assert_eq!(warrant.tool, "shopify_capture_payment");
        assert_eq!(warrant.org_id, ORG);
        assert!(warrant.warrant_token.starts_with("war_v1."));
        assert!(
            warrant.claims.is_none(),
            "claims must be stripped before dispatch"
        );
        let now_iso = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap();
        let verified = verify_warrant_token(
            &warrant.warrant_token,
            &derive_standalone_approval_secret(INTERNAL),
            &now_iso,
            Some(ORG),
            Some("archway-flows-standalone"),
            None,
        )
        .expect("agent standalone warrant must verify with shared HMAC secret");
        assert_eq!(verified.action_id, agent_action_id);
    }

    let agent_replay = replayer
        .replay_workflows([agent_handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("single replay result");
    assert_eq!(agent_replay.replay_failure, None);
    assert!(!format!("{:?}", agent_replay.history.events()).contains("war_v1."));

    // 2. Execute verbatim shopify-warranted-agent-loop-capture workflow
    records.lock().unwrap().clear();
    let loop_wf = format!("wf-guide-agent-loop-{run_tag}");
    post_bridge(
        &http,
        worker.addr,
        "/workflows/start",
        &json!({
            "workflowId": loop_wf,
            "orgId": ORG,
            "flowSlug": "shopify-warranted-agent-loop-capture",
            "flowVersionId": "v1",
            "runRecordId": "run-guide-agent-loop-1",
            "definition": loop_def,
            "event": sample_event
        }),
    )
    .await?;
    let loop_action_id = wait_for_pending_action(&records, "approve_capture").await?;
    assert!(
        loop_action_id.starts_with("local_act_"),
        "expected standalone local_act_*, got {loop_action_id}"
    );
    post_bridge(
        &http,
        worker.addr,
        &format!("/workflows/{loop_wf}/signal/decision"),
        &json!({
            "orgId": ORG,
            "actionId": loop_action_id,
            "decision": "approved",
            "warrant": null,
            "reason": "operator approved agent_loop capture"
        }),
    )
    .await?;
    let loop_handle = worker.client.get_workflow_handle::<FlowRun>(loop_wf);
    let loop_result = timeout(DEADLINE, loop_handle.get_result(Default::default())).await??;
    assert_eq!(loop_result["status"], "succeeded", "{loop_result}");
    assert_eq!(loop_result["output"]["status"], json!("completed"));
    assert_eq!(loop_result["output"]["output"]["captured"], json!(true));

    {
        let requests = seen_requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        let req = &requests[1];
        assert_eq!(req.mode.as_deref(), Some(AGENT_LOOP_MODE));
        assert_eq!(req.idempotency_key.as_deref(), Some("capture:5678905099"));
        let resolved = req
            .resolved_warrants
            .as_ref()
            .and_then(|w| w.get("shopify_capture_payment"))
            .expect("resolved warrant for shopify_capture_payment");
        assert_eq!(resolved.action_id, loop_action_id);
        assert_eq!(resolved.org_id, ORG);
        assert_eq!(resolved.tool, "shopify_capture_payment");
        assert!(resolved.warrant_token.starts_with("war_v1."));
        assert!(
            resolved.claims.is_none(),
            "claims must be stripped before dispatch"
        );
        let now_iso = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap();
        let verified = verify_warrant_token(
            &resolved.warrant_token,
            &derive_standalone_approval_secret(INTERNAL),
            &now_iso,
            Some(ORG),
            Some("archway-flows-standalone"),
            None,
        )
        .expect("agent_loop standalone warrant must verify with shared HMAC secret");
        assert_eq!(verified.action_id, loop_action_id);
        let expected_canonical = flows_kernel::canonical::canonicalize_json(&json!({
            "order_id": "gid://shopify/Order/5678905099",
            "amount": "920.00",
            "currency": "USD"
        }))
        .unwrap();
        let expected_args_sha256 = format!(
            "sha256:{}",
            hex::encode(<sha2::Sha256 as sha2::Digest>::digest(
                expected_canonical.as_bytes()
            ))
        );
        assert_eq!(resolved.args_sha256, expected_args_sha256);
    }

    let loop_replay = replayer
        .replay_workflows([loop_handle.fetch_history(Default::default())])
        .await?
        .pop()
        .expect("single replay result");
    assert_eq!(loop_replay.replay_failure, None);
    assert!(!format!("{:?}", loop_replay.history.events()).contains("war_v1."));

    worker.shutdown().await?;
    cp_handle.abort();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn v27_patched_approval_binding_contract_rejects_null_array_and_empty_tool_before_propose()
-> Result<()> {
    let (_temporal, temporal_address) = Temporal::start().await?;
    let run_tag = uuid::Uuid::new_v4().simple().to_string();
    let connect = Connect::start(ORG).await;
    let (control_plane_url, records, cp_handle) = start_control_plane().await?;
    let resolver = ConnectEndpointResolver::single_tenant_dev(ConnectEndpoint {
        url: connect.url.clone(),
        bearer: connect::BEARER.into(),
    })
    .with_loopback_endpoints(true);

    let services = WorkerServices {
        standalone_approval_secret: Some(derive_standalone_approval_secret(INTERNAL)),
        ..WorkerServices::default()
    };
    let worker = start_worker_and_bridge(WorkerConfig {
        services,
        temporal_address,
        namespace: "default".into(),
        task_queue: format!("v27-approval-strict-{run_tag}"),
        bind: "127.0.0.1:0".parse()?,
        bridge_secret: BRIDGE.into(),
        control_plane_url,
        internal_secret: INTERNAL.into(),
        connect_url: connect.url.clone(),
        connect_token: connect::BEARER.into(),
        connect_resolver: Some(resolver),
        ledger_url: String::new(),
        ledger_token: String::new(),
        poll_interval_sec: Some(1),
        activity_timeout_sec: Some(30),
    })
    .await?;

    let http = reqwest::Client::new();
    for (slug_suffix, extra) in [
        ("args-null", json!({"governedArgs": null})),
        ("args-array", json!({"governedArgs": []})),
        ("tool-empty", json!({"governedTool": ""})),
    ] {
        records.lock().unwrap().clear();
        let slug = format!("v27-strict-{slug_suffix}");
        let mut approval = json!({
            "id": "approve_step",
            "type": "approval",
            "ledgerAction": "orders.review",
            "target": "ord_1",
            "expiresInSec": 3600
        });
        approval
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let definition = json!({
            "schema": "archway.flows.definition.v1",
            "slug": slug,
            "title": "V27 strict approval contract",
            "tenant": { "connectProfileSlug": PROFILE },
            "trigger": { "id": "start", "type": "manual" },
            "nodes": [
                approval,
                { "id": "done", "type": "noop", "output": { "ok": true } }
            ],
            "edges": [
                { "from": "start", "port": "out", "to": "approve_step" },
                { "from": "approve_step", "port": "approved", "to": "done" }
            ]
        });
        let wf_id = format!("wf-{slug}-{run_tag}");
        post_bridge(
            &http,
            worker.addr,
            "/workflows/start",
            &json!({
                "workflowId": wf_id,
                "orgId": ORG,
                "flowSlug": slug,
                "flowVersionId": "v1",
                "runRecordId": format!("run-{slug}"),
                "definition": definition,
                "event": { "event_id": format!("evt-{slug}") }
            }),
        )
        .await?;

        let handle = worker.client.get_workflow_handle::<FlowRun>(wf_id);
        let outcome = timeout(DEADLINE, handle.get_result(Default::default())).await?;
        let err = outcome.expect_err("strict patched run must fail with WARRANT_BINDING_MISMATCH");
        assert!(
            format!("{err:?}").contains("WARRANT_BINDING_MISMATCH"),
            "{slug_suffix}: expected WARRANT_BINDING_MISMATCH, got {err:?}"
        );
        let events = handle
            .fetch_history(Default::default())
            .into_events()
            .await?;
        let scheduled_propose = events.iter().any(|e| {
            matches!(
                &e.attributes,
                Some(Attributes::ActivityTaskScheduledEventAttributes(attr))
                    if attr.activity_type.as_ref().map(|t| t.name.as_str()) == Some("ledger.propose_action")
            )
        });
        assert!(
            !scheduled_propose,
            "{slug_suffix}: strict patched run must reject BEFORE scheduling ledger.propose_action"
        );
    }

    worker.shutdown().await?;
    cp_handle.abort();
    Ok(())
}
