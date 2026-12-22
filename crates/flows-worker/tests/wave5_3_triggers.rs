#[allow(dead_code)]
#[path = "support/connect.rs"]
mod connect;

use std::{
    collections::BTreeSet,
    net::SocketAddr,
    process::{Child, Command},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use connect::Connect;
use flows_http::{
    DnsResolver, HttpClient, HttpClientConfig, HttpError, SecretResolver, SecretValue, SsrfPolicy,
};
use flows_worker::{
    activities::{PollTickInput, PollTickOutput},
    bridge::{WorkerConfig, WorkerServices, start_worker_and_bridge},
    connect::{ConnectClient, ConnectError},
    control_plane::{sign_internal_request, unix_secs_now, verify_internal_org_signature},
    workflow::{FlowPollTick, FlowRun, FlowRunInput},
};
use serde_json::{Value, json};
use temporalio_client::{
    Connection, ConnectionOptions, Url, WorkflowStartOptions, schedules::ScheduleDescriptionAction,
};
use temporalio_common::protos::temporal::api::history::v1::History;
use temporalio_sdk::workflow_replayer::{WorkflowReplayer, WorkflowReplayerOptions};
use tokio::{
    net::TcpListener,
    time::{sleep, timeout},
};
use uuid::Uuid;

type TestResult<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

const ORG: &str = "w53-org";
const BRIDGE_SECRET: &str = "w53-bridge-secret";
const INTERNAL_SECRET: &str = "w53-internal-secret";
const DEADLINE: Duration = Duration::from_secs(20);

struct Temporal(Child);

impl Drop for Temporal {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Temporal {
    async fn start() -> TestResult<(Option<Self>, String)> {
        if let Ok(addr) = std::env::var("TEMPORAL_ADDRESS") {
            return Ok((
                None,
                addr.trim_start_matches("http://")
                    .trim_end_matches('/')
                    .to_owned(),
            ));
        }
        let addr = TcpListener::bind("127.0.0.1:0").await?.local_addr()?;
        let mut server = Self(
            Command::new("temporal")
                .args([
                    "server",
                    "start-dev",
                    "--headless",
                    "--ip",
                    "127.0.0.1",
                    "--port",
                    &addr.port().to_string(),
                ])
                .spawn()?,
        );
        let url = Url::parse(&format!("http://{addr}"))?;
        timeout(DEADLINE, async {
            loop {
                if let Some(status) = server.0.try_wait()? {
                    return Err(format!("Temporal exited at startup: {status}").into());
                }
                if Connection::connect(ConnectionOptions::new(url.clone()).build())
                    .await
                    .is_ok()
                {
                    return TestResult::Ok(());
                }
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await??;
        Ok((Some(server), addr.to_string()))
    }
}

struct PollTestResolver(SocketAddr);

#[async_trait]
impl DnsResolver for PollTestResolver {
    async fn resolve(&self, host: &str, port: u16) -> Result<Vec<SocketAddr>, HttpError> {
        if host == "poller.test" && port == self.0.port() {
            Ok(vec![self.0])
        } else {
            Err(HttpError::DnsResolutionFailed)
        }
    }
}

#[async_trait]
impl SecretResolver for PollTestResolver {
    async fn resolve(&self, org_id: &str, secret_ref: &str) -> Result<SecretValue, HttpError> {
        if org_id == ORG && secret_ref == "vault:poller/token" {
            Ok(SecretValue::new("resolved-poll-token"))
        } else {
            Err(HttpError::SecretResolutionFailed)
        }
    }
}

#[derive(Default)]
struct MockCpState {
    cursor: Mutex<Option<String>>,
    revision: Mutex<u64>,
    seen_keys: Mutex<BTreeSet<String>>,
    batches: Mutex<Vec<Value>>,
    fail_once: AtomicBool,
    register_run_calls: AtomicUsize,
}

#[tokio::test]
async fn wave5_3_durable_polling_schedules_and_human_signal_resume() -> TestResult<()> {
    flows_worker::init_crypto_provider();
    let (_temporal, temporal_address) = Temporal::start().await?;
    let connect = Arc::new(Connect::start(ORG).await);
    let tool_hash = connect.pins().await["shopify_getOrder"].clone();
    let connect_page = json!({
        "orders": [
            {"order_id": "ord_101", "total_cents": 25000},
            {"order_id": "ord_102", "total_cents": 500}
        ],
        "next_cursor": "mcp_cur_1"
    });
    let connect_for_cp = connect.clone();
    let connect_page_for_cp = connect_page.clone();

    // Local HTTP GET polling target
    let http_listener = TcpListener::bind("127.0.0.1:0").await?;
    let http_addr = http_listener.local_addr()?;
    let http_router = Router::new().route(
        "/feed",
        get(
            |headers: HeaderMap,
             Query(params): Query<std::collections::BTreeMap<String, String>>| async move {
                let auth_ok = headers.get("authorization").and_then(|v| v.to_str().ok())
                    == Some("Bearer resolved-poll-token");
                if !auth_ok {
                    return (
                        StatusCode::UNAUTHORIZED,
                        Json(json!({"error": "unauthorized"})),
                    );
                }
                let after = params.get("after").map(String::as_str);
                let body = match after {
                    None => json!({
                        "events": [
                            {"id": "evt with spaces / 1", "amount": 500},
                            {"id": "evt_2", "amount": 100}
                        ],
                        "next": "http_cur_1"
                    }),
                    Some("http_cur_1") => json!({
                        "events": [
                            {"id": "evt_2", "amount": 100},
                            {"id": "evt_3", "amount": 900}
                        ],
                        "next": "http_cur_2"
                    }),
                    _ => json!({"events": [], "next": null}),
                };
                (StatusCode::OK, Json(body))
            },
        ),
    );
    let http_server =
        tokio::spawn(async move { axum::serve(http_listener, http_router).await.unwrap() });

    // Local mock control plane verifying per-org HMAC subkey signatures, version pin, CAS revision, dedupe, and transient 503
    let cp_state = Arc::new(MockCpState::default());
    let cp_listener = TcpListener::bind("127.0.0.1:0").await?;
    let cp_addr = cp_listener.local_addr()?;
    let cp_router = Router::new()
        .route(
            "/internal/triggers/poll/{org_id}/{flow_slug}/cursor",
            post(|State(state): State<Arc<MockCpState>>, axum::extract::Path((org_id, _flow_slug)): axum::extract::Path<(String, String)>, OriginalUri(uri): OriginalUri, headers: HeaderMap, body: Bytes| async move {
                let sig = headers
                    .get("x-archway-internal-signature")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                let org_hdr = headers
                    .get("x-archway-org-id")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("");
                if org_hdr != org_id
                    || !verify_internal_org_signature(
                        INTERNAL_SECRET,
                        &org_id,
                        "POST",
                        uri.path(),
                        &body,
                        sig,
                        unix_secs_now(),
                    )
                {
                    return (StatusCode::UNAUTHORIZED, Json(json!({"ok": false})));
                }
                let parsed: Value = serde_json::from_slice(&body).unwrap_or_default();
                if parsed.get("flowVersionId").and_then(Value::as_str) == Some("ver-stale") {
                    return (StatusCode::CONFLICT, Json(json!({"ok": false, "error": "flow_version_superseded"})));
                }
                let cursor = state.cursor.lock().unwrap().clone();
                let revision = *state.revision.lock().unwrap();
                (StatusCode::OK, Json(json!({"ok": true, "cursor": cursor, "revision": revision})))
            }),
        )
        .route(
            "/internal/triggers/poll/{org_id}/{flow_slug}",
            post(move |State(state): State<Arc<MockCpState>>, axum::extract::Path((org_id, _flow_slug)): axum::extract::Path<(String, String)>, OriginalUri(uri): OriginalUri, headers: HeaderMap, body: Bytes| {
                let connect_retry = connect_for_cp.clone();
                let page_retry = connect_page_for_cp.clone();
                async move {
                    let sig = headers
                        .get("x-archway-internal-signature")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    let org_hdr = headers
                        .get("x-archway-org-id")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if org_hdr != org_id
                        || !verify_internal_org_signature(
                            INTERNAL_SECRET,
                            &org_id,
                            "POST",
                            uri.path(),
                            &body,
                            sig,
                            unix_secs_now(),
                        )
                    {
                        return (StatusCode::UNAUTHORIZED, Json(json!({"ok": false})));
                    }
                    if state.fail_once.swap(false, Ordering::AcqRel) {
                        connect_retry.reply_once("shopify_getOrder", page_retry);
                        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"ok": false, "status": "retryable_error"})));
                    }
                    let parsed: Value = serde_json::from_slice(&body).unwrap();
                    let expected_rev = parsed.get("expectedRevision").and_then(Value::as_u64);
                    let cur_rev = *state.revision.lock().unwrap();
                    if expected_rev.is_some_and(|r| r != cur_rev) {
                        return (StatusCode::CONFLICT, Json(json!({"ok": false, "error": "poll_cursor_conflict"})));
                    }
                    let mut started = Vec::new();
                    let mut duplicates = Vec::new();
                    {
                        let mut seen = state.seen_keys.lock().unwrap();
                        for item in parsed["items"].as_array().cloned().unwrap_or_default() {
                            let key = item["key"].as_str().unwrap().to_owned();
                            if seen.insert(key.clone()) {
                                started.push(json!({"key": key}));
                            } else {
                                duplicates.push(json!({"key": key}));
                            }
                        }
                    }
                    if let Some(next) = parsed.get("nextCursor").and_then(Value::as_str) {
                        *state.cursor.lock().unwrap() = Some(next.to_owned());
                        *state.revision.lock().unwrap() = cur_rev + 1;
                    }
                    state.batches.lock().unwrap().push(parsed);
                    let cursor = state.cursor.lock().unwrap().clone();
                    let revision = *state.revision.lock().unwrap();
                    (StatusCode::ACCEPTED, Json(json!({"ok": true, "started": started, "duplicates": duplicates, "cursor": cursor, "revision": revision})))
                }
            }),
        )
        .route(
            "/internal/runs/register",
            post(|State(state): State<Arc<MockCpState>>| async move {
                state.register_run_calls.fetch_add(1, Ordering::AcqRel);
                (
                    StatusCode::OK,
                    Json(json!({"ok": true, "id": "registered-legacy-run"})),
                )
            }),
        )
        .route(
            "/internal/runs/{run_id}/steps",
            post(|| async { (StatusCode::OK, Json(json!({"ok": true}))) }),
        )
        .route(
            "/internal/runs/{run_id}/steps/batch",
            post(|| async { (StatusCode::OK, Json(json!({"ok": true}))) }),
        )
        .with_state(cp_state.clone());
    let cp_server = tokio::spawn(async move { axum::serve(cp_listener, cp_router).await.unwrap() });

    let resolver = Arc::new(PollTestResolver(http_addr));
    let http_client = HttpClient::new(HttpClientConfig {
        ssrf: SsrfPolicy {
            allow_insecure_http_for_test: true,
            allowed_test_addrs: [http_addr].into(),
            ..SsrfPolicy::default()
        },
        timeout_ms: 2_000,
        ..HttpClientConfig::default()
    })?
    .with_dns_resolver(resolver.clone())
    .with_secret_resolver(resolver);

    let task_queue = format!("w53-tq-{}", Uuid::new_v4());
    let worker = start_worker_and_bridge(WorkerConfig {
        services: WorkerServices {
            http_client,
            ..WorkerServices::default()
        },
        temporal_address,
        namespace: "default".into(),
        task_queue: task_queue.clone(),
        bind: "127.0.0.1:0".parse()?,
        bridge_secret: BRIDGE_SECRET.into(),
        control_plane_url: format!("http://{cp_addr}"),
        internal_secret: INTERNAL_SECRET.into(),
        connect_url: connect.url.clone(),
        connect_token: connect::BEARER.into(),
        connect_resolver: None,
        ledger_url: format!("http://{cp_addr}"),
        ledger_token: "unused".into(),
        poll_interval_sec: Some(1),
        activity_timeout_sec: Some(15),
    })
    .await?;

    // 1. Connect tool durable polling with filter, transient 503 retry without cursor advance, and dedupe
    connect.reply_once("shopify_getOrder", connect_page);
    cp_state.fail_once.store(true, Ordering::Release);

    let connect_poll_trigger = json!({
        "id": "poll_orders",
        "type": "poll",
        "intervalSec": 60,
        "source": {
            "kind": "connect_tool",
            "tool": "shopify_getOrder",
            "schemaHash": tool_hash,
            "args": {"limit": 10},
            "cursorParam": "after",
            "sideEffects": "none"
        },
        "itemsPath": "orders",
        "cursorPath": "next_cursor",
        "dedupeKeyPath": "order_id",
        "filter": {"op": "gte", "path": "total_cents", "value": 10000},
        "maxItemsPerPoll": 20
    });

    let tick1_id = format!("poll-tick-1-{}", Uuid::new_v4());
    let tick1_handle = worker
        .client
        .start_workflow(
            FlowPollTick::run,
            PollTickInput {
                org_id: ORG.into(),
                flow_id: "flow-poll-1".into(),
                flow_slug: "orders-poll".into(),
                flow_version_id: "ver-1".into(),
                connect_profile_slug: "store-primary".into(),
                trigger: connect_poll_trigger.clone(),
            },
            WorkflowStartOptions::new(&task_queue, &tick1_id).build(),
        )
        .await?;
    let tick1_out: PollTickOutput =
        timeout(DEADLINE, tick1_handle.get_result(Default::default())).await??;
    assert_eq!(tick1_out.items_fetched, 2);
    assert_eq!(tick1_out.items_matched, 1);
    assert_eq!(tick1_out.started, 1);
    assert_eq!(tick1_out.duplicates, 0);
    assert_eq!(tick1_out.next_cursor.as_deref(), Some("mcp_cur_1"));
    assert_eq!(
        cp_state.cursor.lock().unwrap().as_deref(),
        Some("mcp_cur_1")
    );

    // 1b. Missing itemsPath fails permanently (POLL_INVALID_RESPONSE) and never advances cursor
    connect.reply_once(
        "shopify_getOrder",
        json!({"unexpected_field": [], "next_cursor": "bad_cur_must_not_commit"}),
    );
    let bad_page_id = format!("poll-bad-page-{}", Uuid::new_v4());
    let bad_page_handle = worker
        .client
        .start_workflow(
            FlowPollTick::run,
            PollTickInput {
                org_id: ORG.into(),
                flow_id: "flow-poll-1".into(),
                flow_slug: "orders-poll".into(),
                flow_version_id: "ver-1".into(),
                connect_profile_slug: "store-primary".into(),
                trigger: connect_poll_trigger.clone(),
            },
            WorkflowStartOptions::new(&task_queue, &bad_page_id).build(),
        )
        .await?;
    assert!(
        timeout(DEADLINE, bad_page_handle.get_result(Default::default()))
            .await?
            .is_err()
    );
    assert_eq!(
        cp_state.cursor.lock().unwrap().as_deref(),
        Some("mcp_cur_1")
    );

    // 1c. Oversized page (55 items, maxItemsPerPoll=20) splits across 3 sequential chunks and commits nextCursor only on the last chunk
    let big_orders: Vec<Value> = (0..55)
        .map(|i| json!({"order_id": format!("big_ord_{i}"), "total_cents": 20000}))
        .collect();
    connect.reply_once(
        "shopify_getOrder",
        json!({"orders": big_orders, "next_cursor": "big_cur_1"}),
    );
    let batches_before_big = cp_state.batches.lock().unwrap().len();
    let big_tick_id = format!("poll-big-page-{}", Uuid::new_v4());
    let big_tick_handle = worker
        .client
        .start_workflow(
            FlowPollTick::run,
            PollTickInput {
                org_id: ORG.into(),
                flow_id: "flow-poll-1".into(),
                flow_slug: "orders-poll".into(),
                flow_version_id: "ver-1".into(),
                connect_profile_slug: "store-primary".into(),
                trigger: connect_poll_trigger.clone(),
            },
            WorkflowStartOptions::new(&task_queue, &big_tick_id).build(),
        )
        .await?;
    let big_out: PollTickOutput =
        timeout(DEADLINE, big_tick_handle.get_result(Default::default())).await??;
    assert_eq!(big_out.items_fetched, 55);
    assert_eq!(big_out.items_matched, 55);
    assert_eq!(big_out.started, 55);
    assert_eq!(big_out.next_cursor.as_deref(), Some("big_cur_1"));
    {
        let batches = cp_state.batches.lock().unwrap();
        let added = &batches[batches_before_big..];
        assert_eq!(added.len(), 3);
        assert!(added[0].get("nextCursor").is_none());
        assert!(added[1].get("nextCursor").is_none());
        assert_eq!(added[2]["nextCursor"].as_str(), Some("big_cur_1"));
    }

    // 1d. H11: Mutating Connect tool rejected at execution even with valid schemaHash and self-declared sideEffects="none"
    let mutating_hash = connect.pins().await["gorgias_addInternalNote"].clone();
    let mutating_poll_trigger = json!({
        "id": "poll_mutating",
        "type": "poll",
        "intervalSec": 60,
        "source": {
            "kind": "connect_tool",
            "tool": "gorgias_addInternalNote",
            "schemaHash": mutating_hash,
            "sideEffects": "none"
        },
        "itemsPath": "items",
        "dedupeKeyPath": "id"
    });
    let mutating_tick_id = format!("poll-mutating-{}", Uuid::new_v4());
    let mutating_handle = worker
        .client
        .start_workflow(
            FlowPollTick::run,
            PollTickInput {
                org_id: ORG.into(),
                flow_id: "flow-poll-mutating".into(),
                flow_slug: "orders-poll".into(),
                flow_version_id: "ver-1".into(),
                connect_profile_slug: "store-primary".into(),
                trigger: mutating_poll_trigger,
            },
            WorkflowStartOptions::new(&task_queue, &mutating_tick_id).build(),
        )
        .await?;
    assert!(
        timeout(DEADLINE, mutating_handle.get_result(Default::default()))
            .await?
            .is_err(),
        "mutating Connect tool must fail permanently before invocation"
    );
    assert_eq!(connect.count("gorgias_addInternalNote"), 0);

    // 2. HTTP GET durable polling with $secretRef header, cursorQueryParam, and deterministic hashing for keys with spaces
    *cp_state.cursor.lock().unwrap() = None;
    let http_poll_trigger = json!({
        "id": "poll_http",
        "type": "poll",
        "intervalSec": 60,
        "source": {
            "kind": "http_request",
            "method": "GET",
            "url": format!("http://poller.test:{}/feed", http_addr.port()),
            "headers": {"Authorization": {"$secretRef": "vault:poller/token", "prefix": "Bearer "}},
            "cursorQueryParam": "after"
        },
        "itemsPath": "events",
        "cursorPath": "next",
        "dedupeKeyPath": "id",
        "maxItemsPerPoll": 20
    });

    let tick2_id = format!("poll-http-1-{}", Uuid::new_v4());
    let tick2_handle = worker
        .client
        .start_workflow(
            FlowPollTick::run,
            PollTickInput {
                org_id: ORG.into(),
                flow_id: "flow-poll-http".into(),
                flow_slug: "http-poll".into(),
                flow_version_id: "ver-1".into(),
                connect_profile_slug: "store-primary".into(),
                trigger: http_poll_trigger.clone(),
            },
            WorkflowStartOptions::new(&task_queue, &tick2_id).build(),
        )
        .await?;
    let tick2_out: PollTickOutput =
        timeout(DEADLINE, tick2_handle.get_result(Default::default())).await??;
    assert_eq!(tick2_out.started, 2);
    assert_eq!(tick2_out.next_cursor.as_deref(), Some("http_cur_1"));
    let last_batch = cp_state.batches.lock().unwrap().last().cloned().unwrap();
    let first_key = last_batch["items"][0]["key"].as_str().unwrap();
    assert!(
        first_key.starts_with("sha256:"),
        "unsafe key must be hashed: {first_key}"
    );

    // Second HTTP tick reads cursor=http_cur_1, dedupes evt_2, starts evt_3, advances to http_cur_2
    let tick3_id = format!("poll-http-2-{}", Uuid::new_v4());
    let tick3_handle = worker
        .client
        .start_workflow(
            FlowPollTick::run,
            PollTickInput {
                org_id: ORG.into(),
                flow_id: "flow-poll-http".into(),
                flow_slug: "http-poll".into(),
                flow_version_id: "ver-1".into(),
                connect_profile_slug: "store-primary".into(),
                trigger: http_poll_trigger.clone(),
            },
            WorkflowStartOptions::new(&task_queue, &tick3_id).build(),
        )
        .await?;
    let tick3_out: PollTickOutput =
        timeout(DEADLINE, tick3_handle.get_result(Default::default())).await??;
    assert_eq!(tick3_out.started, 1);
    assert_eq!(tick3_out.duplicates, 1);
    assert_eq!(tick3_out.next_cursor.as_deref(), Some("http_cur_2"));

    // 3. Bridge /schedules/sync accepts authenticated HTTP poll with prefixed $secretRef header AND subsequent independent poll schedule
    let req_client = reqwest::Client::new();
    let http_poll_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "http-auth-poll",
        "title": "Authenticated HTTP Poll",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": http_poll_trigger,
        "nodes": [{"id": "done", "type": "noop"}],
        "edges": [{"from": "poll_http", "port": "out", "to": "done"}]
    });
    let http_sync_body = serde_json::to_vec(&json!({
        "orgId": ORG,
        "scheduleId": "poll.http-auth-poll",
        "flowId": "flow-poll-http",
        "flowSlug": "http-auth-poll",
        "flowVersionId": "ver-1",
        "intervalSec": 60,
        "paused": true,
        "definition": http_poll_def
    }))?;
    let http_sync_sig = sign_internal_request(
        BRIDGE_SECRET,
        "POST",
        "/schedules/sync",
        &http_sync_body,
        unix_secs_now(),
    );
    let http_sync_res = req_client
        .post(format!("http://{}/schedules/sync", worker.addr))
        .header("x-archway-internal-signature", http_sync_sig)
        .header("x-archway-org-id", ORG)
        .body(http_sync_body)
        .send()
        .await?;
    assert_eq!(http_sync_res.status(), StatusCode::OK);
    let http_del_path = "/schedules/poll.http-auth-poll";
    let http_del_sig =
        sign_internal_request(BRIDGE_SECRET, "DELETE", http_del_path, b"", unix_secs_now());
    assert_eq!(
        req_client
            .delete(format!("http://{}{http_del_path}", worker.addr))
            .header("x-archway-internal-signature", http_del_sig)
            .header("x-archway-org-id", ORG)
            .send()
            .await?
            .status(),
        StatusCode::OK
    );

    let poll_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "orders-poll",
        "title": "Orders Poll",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": connect_poll_trigger,
        "nodes": [{"id": "done", "type": "noop"}],
        "edges": [{"from": "poll_orders", "port": "out", "to": "done"}]
    });
    let sync_body = serde_json::to_vec(&json!({
        "orgId": ORG,
        "scheduleId": "poll.orders-poll",
        "flowId": "flow-poll-1",
        "flowSlug": "orders-poll",
        "flowVersionId": "ver-1",
        "intervalSec": 60,
        "paused": true,
        "definition": poll_def
    }))?;
    let sync_sig = sign_internal_request(
        BRIDGE_SECRET,
        "POST",
        "/schedules/sync",
        &sync_body,
        unix_secs_now(),
    );
    let sync_res = req_client
        .post(format!("http://{}/schedules/sync", worker.addr))
        .header("x-archway-internal-signature", sync_sig)
        .header("x-archway-org-id", ORG)
        .body(sync_body)
        .send()
        .await?;
    assert_eq!(sync_res.status(), StatusCode::OK);

    let sched_id = format!("{ORG}:poll.orders-poll");
    let sched_desc = worker
        .client
        .get_schedule_handle(&sched_id)
        .describe(Default::default())
        .await?;
    let ScheduleDescriptionAction::StartWorkflow(action) = sched_desc.action() else {
        panic!("expected StartWorkflow schedule action");
    };
    assert_eq!(action.workflow_type(), "FlowPollTick");
    let interval_secs = sched_desc
        .raw()
        .schedule
        .as_ref()
        .unwrap()
        .spec
        .as_ref()
        .unwrap()
        .interval[0]
        .interval
        .as_ref()
        .unwrap()
        .seconds;
    assert_eq!(interval_secs, 60);

    let del_path = "/schedules/poll.orders-poll";
    let del_sig = sign_internal_request(BRIDGE_SECRET, "DELETE", del_path, b"", unix_secs_now());
    let del_res = req_client
        .delete(format!("http://{}{del_path}", worker.addr))
        .header("x-archway-internal-signature", del_sig)
        .header("x-archway-org-id", ORG)
        .send()
        .await?;
    assert_eq!(del_res.status(), StatusCode::OK);

    // 4. Mid-flow human resume via POST /workflows/{id}/signal/event resuming hold_until
    let hold_wf_id = format!("hold-human-{}", Uuid::new_v4());
    let hold_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "human-resume-flow",
        "title": "Human Resume Flow",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [
            {
                "id": "wait_human",
                "type": "hold_until",
                "eventName": "warehouse.ack",
                "timeoutSec": 60,
                "filter": {"op": "eq", "path": "status", "value": "acknowledged"}
            },
            {
                "id": "resumed",
                "type": "transform",
                "output": {"ackBy": {"$expr": "steps.wait_human.output.payload.operator"}}
            },
            {"id": "timed_out", "type": "noop"}
        ],
        "edges": [
            {"from": "start", "port": "out", "to": "wait_human"},
            {"from": "wait_human", "port": "matched", "to": "resumed"},
            {"from": "wait_human", "port": "timeout", "to": "timed_out"}
        ]
    });
    let start_body = serde_json::to_vec(&json!({
        "workflowId": hold_wf_id,
        "orgId": ORG,
        "flowSlug": "human-resume-flow",
        "flowVersionId": "v1",
        "runRecordId": hold_wf_id,
        "definition": hold_def,
        "event": {}
    }))?;
    let start_sig = sign_internal_request(
        BRIDGE_SECRET,
        "POST",
        "/workflows/start",
        &start_body,
        unix_secs_now(),
    );
    let start_res = req_client
        .post(format!("http://{}/workflows/start", worker.addr))
        .header("x-archway-internal-signature", start_sig)
        .header("x-archway-org-id", ORG)
        .body(start_body)
        .send()
        .await?;
    assert_eq!(start_res.status(), StatusCode::OK);

    let sig_path = format!("/workflows/{hold_wf_id}/signal/event");
    let sig_body = serde_json::to_vec(&json!({
        "orgId": ORG,
        "eventName": "warehouse.ack",
        "eventId": "human-evt-1",
        "payload": {"status": "acknowledged", "operator": "alice"}
    }))?;
    let event_sig =
        sign_internal_request(BRIDGE_SECRET, "POST", &sig_path, &sig_body, unix_secs_now());
    let sig_res = req_client
        .post(format!("http://{}{sig_path}", worker.addr))
        .header("x-archway-internal-signature", event_sig)
        .header("x-archway-org-id", ORG)
        .body(sig_body)
        .send()
        .await?;
    assert_eq!(sig_res.status(), StatusCode::OK);

    let wf_handle = worker
        .client
        .get_workflow_handle::<<FlowRun as temporalio_workflow::common::HasWorkflowDefinition>::Run>(
            &hold_wf_id,
        );
    let wf_out: Value = timeout(DEADLINE, wf_handle.get_result(Default::default())).await??;
    assert_eq!(wf_out["status"], "succeeded");
    assert_eq!(wf_out["output"]["ackBy"], "alice");

    // 5. B3 + H13 + L6: Pre-Wave-5.3 schedule snapshot (register_run: true, strict_trigger_validation omitted, cron: "0 9 * * MON-FRI")
    //    executes register_run and succeeds on fresh runs AND replays cleanly from unedited Temporal history, while post-Wave-5.3 starts reject it.
    let legacy_cron_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "legacy-cron-flow",
        "title": "Legacy Cron Flow",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "schedule", "cron": "0 9 * * MON-FRI", "timezone": "UTC"},
        "nodes": [{"id": "done", "type": "noop"}],
        "edges": [{"from": "start", "port": "out", "to": "done"}]
    });
    let legacy_wf_id = format!("legacy-cron-sched-{}", Uuid::new_v4());
    let legacy_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "legacy-cron-flow",
        "flow_version_id": "v1",
        "run_record_id": legacy_wf_id,
        "register_run": true,
        "definition": legacy_cron_def,
        "trigger_event": {"type": "schedule"}
    }))?;
    let legacy_handle = worker
        .client
        .start_workflow(
            FlowRun::run,
            legacy_input,
            WorkflowStartOptions::new(&task_queue, &legacy_wf_id).build(),
        )
        .await?;
    let legacy_out: Value =
        timeout(DEADLINE, legacy_handle.get_result(Default::default())).await??;
    assert_eq!(legacy_out["status"], "succeeded");
    assert_eq!(cp_state.register_run_calls.load(Ordering::Acquire), 1);

    let unedited_events = legacy_handle
        .fetch_history(Default::default())
        .into_events()
        .await?;
    let replayer = WorkflowReplayer::new(
        WorkflowReplayerOptions::new()
            .register_workflow::<FlowRun>()?
            .build(),
    )?;
    replayer
        .replay_workflow(
            History {
                events: unedited_events,
            }
            .into(),
        )
        .await?;

    // Post-Wave-5.3 bridge start sets strict_trigger_validation=true and rejects non-numeric MON-FRI cron
    let strict_wf_id = format!("strict-cron-reject-{}", Uuid::new_v4());
    let strict_start_body = serde_json::to_vec(&json!({
        "workflowId": strict_wf_id,
        "orgId": ORG,
        "flowSlug": "legacy-cron-flow",
        "flowVersionId": "v1",
        "runRecordId": strict_wf_id,
        "definition": legacy_cron_def,
        "event": {}
    }))?;
    let strict_start_sig = sign_internal_request(
        BRIDGE_SECRET,
        "POST",
        "/workflows/start",
        &strict_start_body,
        unix_secs_now(),
    );
    assert_eq!(
        req_client
            .post(format!("http://{}/workflows/start", worker.addr))
            .header("x-archway-internal-signature", strict_start_sig)
            .header("x-archway-org-id", ORG)
            .body(strict_start_body)
            .send()
            .await?
            .status(),
        StatusCode::OK
    );
    let strict_handle = worker
        .client
        .get_workflow_handle::<<FlowRun as temporalio_workflow::common::HasWorkflowDefinition>::Run>(
            &strict_wf_id,
        );
    assert!(
        timeout(DEADLINE, strict_handle.get_result(Default::default()))
            .await?
            .is_err(),
        "post-Wave-5.3 strict start must reject MON-FRI cron"
    );

    // 6. H11 live cache bypass: even with a 60s schema cache TTL, prepare_poll_read refreshes live MCP discovery
    //    and immediately rejects a tool whose annotations turn non-read-only without waiting for TTL expiry.
    let ttl_connect = Connect::start(ORG).await;
    let initial_pins = ttl_connect.pins().await;
    let ro_pin = initial_pins["shopify_getOrder"].clone();
    let cached_client = ConnectClient::new(&ttl_connect.url, connect::BEARER)
        .with_schema_cache_ttl(Duration::from_secs(60));
    let before_lists = ttl_connect.list_count();
    cached_client
        .prepare_read(ORG, "store-primary", "shopify_getOrder", &ro_pin, json!({}))
        .await?;
    assert_eq!(ttl_connect.list_count(), before_lists + 1);
    cached_client
        .prepare_read(ORG, "store-primary", "shopify_getOrder", &ro_pin, json!({}))
        .await?;
    assert_eq!(
        ttl_connect.list_count(),
        before_lists + 1,
        "prepare_read must reuse warm schema cache"
    );
    cached_client
        .prepare_poll_read(ORG, "store-primary", "shopify_getOrder", &ro_pin, json!({}))
        .await?;
    assert_eq!(
        ttl_connect.list_count(),
        before_lists + 2,
        "prepare_poll_read must bypass schema cache TTL and refresh live discovery"
    );
    ttl_connect.set_read_only("shopify_getOrder", false);
    let mutated_pins = ttl_connect.pins().await;
    let mutated_pin = mutated_pins["shopify_getOrder"].clone();
    let err = match cached_client
        .prepare_poll_read(
            ORG,
            "store-primary",
            "shopify_getOrder",
            &mutated_pin,
            json!({}),
        )
        .await
    {
        Ok(_) => panic!("prepare_poll_read must reject mutated tool"),
        Err(err) => err,
    };
    assert!(
        matches!(err, ConnectError::MutatingToolForbidden),
        "expected MutatingToolForbidden, got {err}"
    );

    // 7. Worker prepare_poll_read enforces live inputSchema bounds, required fields, types, additionalProperties, and isolated object-field runtime templates BEFORE tools/call
    let bounded_connect = Connect::start(ORG).await;
    bounded_connect.set_input_schema(
        "shopify_getOrder",
        json!({
            "type": "object",
            "properties": {
                "channel": {"type": "string", "minLength": 1, "maxLength": 64},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                "tags": {"type": "array", "minItems": 1, "maxItems": 2, "items": {"type": "string"}},
                "filter": {"type": "object"}
            },
            "required": ["channel"],
            "additionalProperties": false
        }),
    );
    let bounded_pin = bounded_connect.pins().await["shopify_getOrder"].clone();
    let bounded_client = ConnectClient::new(&bounded_connect.url, connect::BEARER);
    for bad_args in [
        json!({"channel": ""}),
        json!({"channel": "c".repeat(65)}),
        json!({"channel": "#ops", "tags": []}),
        json!({"channel": "#ops", "tags": ["a", "b", "c"]}),
        json!({"channel": "#ops", "limit": 0}),
        json!({"channel": "#ops", "limit": 101}),
        json!({}),
        json!({"channel": 123}),
        json!({"channel": "#ops", "limit": "5"}),
        json!({"channel": "#ops", "extra": "disallowed"}),
        json!({"channel": "#ops", "filter": {"$expr": "vars.f"}}),
        json!({"channel": "#ops", "filter": {"$secretRef": "vault:slack/f"}}),
    ] {
        let res = bounded_client
            .prepare_poll_read(
                ORG,
                "store-primary",
                "shopify_getOrder",
                &bounded_pin,
                bad_args.clone(),
            )
            .await;
        assert!(
            matches!(res, Err(ConnectError::InvalidArgs)),
            "expected InvalidArgs for {bad_args}"
        );
    }
    assert_eq!(bounded_connect.count("shopify_getOrder"), 0);
    bounded_client
        .prepare_poll_read(
            ORG,
            "store-primary",
            "shopify_getOrder",
            &bounded_pin,
            json!({"channel": "#ops", "limit": 25, "tags": ["urgent"], "filter": {"status": "open"}}),
        )
        .await?;

    worker.shutdown().await?;
    cp_server.abort();
    http_server.abort();
    Ok(())
}
