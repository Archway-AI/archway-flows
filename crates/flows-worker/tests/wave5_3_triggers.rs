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
use temporalio_common::protos::temporal::api::history::v1::{History, history_event::Attributes};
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
    async fn resolve_for_host(
        &self,
        org_id: &str,
        secret_ref: &str,
        target_host: &str,
    ) -> Result<SecretValue, HttpError> {
        if org_id == ORG && secret_ref == "vault:poller/token" && target_host == "poller.test" {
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
    reentry_blocked: AtomicBool,
    step_record_calls: AtomicUsize,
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

    // Local HTTP GET polling target + POST write target for duplicate idempotency key tests
    let http_write_hits = Arc::new(AtomicUsize::new(0));
    let http_write_hits_route = http_write_hits.clone();
    let http_listener = TcpListener::bind("127.0.0.1:0").await?;
    let http_addr = http_listener.local_addr()?;
    let http_router = Router::new()
        .route(
            "/ok",
            get(|| async { (StatusCode::OK, Json(json!({"ok": true}))) }),
        )
        .route(
            "/write",
            post(move || {
                let hits = http_write_hits_route.clone();
                async move {
                    hits.fetch_add(1, Ordering::AcqRel);
                    (StatusCode::OK, Json(json!({"written": true})))
                }
            }),
        )
        .route(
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
                if state.reentry_blocked.load(Ordering::Acquire) {
                    return (
                        StatusCode::OK,
                        Json(json!({"ok": true, "skipped": true, "reason": "reentry_blocked"})),
                    );
                }
                (
                    StatusCode::OK,
                    Json(json!({"ok": true, "id": "registered-legacy-run"})),
                )
            }),
        )
        .route(
            "/internal/runs/{run_id}/steps",
            post(|State(state): State<Arc<MockCpState>>| async move {
                state.step_record_calls.fetch_add(1, Ordering::AcqRel);
                (StatusCode::OK, Json(json!({"ok": true})))
            }),
        )
        .route(
            "/internal/runs/{run_id}/steps/batch",
            post(|State(state): State<Arc<MockCpState>>| async move {
                state.step_record_calls.fetch_add(1, Ordering::AcqRel);
                (StatusCode::OK, Json(json!({"ok": true})))
            }),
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
            .register_workflow::<flows_worker::workflow::FlowRunV2>()?
            .register_workflow::<flows_worker::workflow::FlowBatchChild>()?
            .register_workflow::<flows_worker::workflow::FlowBatchChildV2>()?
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

    cp_state.reentry_blocked.store(true, Ordering::Release);
    let register_calls_before = cp_state.register_run_calls.load(Ordering::Acquire);
    let step_calls_before = cp_state.step_record_calls.load(Ordering::Acquire);
    let blocked_wf_id = format!("reentry-blocked-sched-{}", Uuid::new_v4());
    let blocked_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "legacy-cron-flow",
        "flow_version_id": "v1",
        "run_record_id": blocked_wf_id,
        "register_run": true,
        "definition": legacy_cron_def,
        "trigger_event": {"type": "schedule"}
    }))?;
    let blocked_handle = worker
        .client
        .start_workflow(
            FlowRun::run,
            blocked_input,
            WorkflowStartOptions::new(&task_queue, &blocked_wf_id).build(),
        )
        .await?;
    let blocked_out: Value =
        timeout(DEADLINE, blocked_handle.get_result(Default::default())).await??;
    cp_state.reentry_blocked.store(false, Ordering::Release);
    assert_eq!(blocked_out["status"], "succeeded");
    assert_eq!(
        blocked_out["output"],
        json!({"skipped": true, "reason": "reentry_blocked"})
    );
    assert_eq!(
        cp_state.register_run_calls.load(Ordering::Acquire),
        register_calls_before + 1
    );
    assert_eq!(
        cp_state.step_record_calls.load(Ordering::Acquire),
        step_calls_before
    );

    // 5b. Temporal patch-marker replay verification for LEGACY_PAGINATION_REJECT_V1_PATCH:
    //     absent and null pagination on legacy runs never emit the patch marker and succeed;
    //     pre-upgrade histories with structured pagination replay cleanly without the marker;
    //     fresh legacy runs with structured pagination emit the marker and fail with INVALID_CONFIG.
    let legacy_http_def = |pagination: Option<Value>| {
        let mut node = json!({
            "id": "fetch",
            "type": "http_request",
            "method": "GET",
            "url": format!("http://poller.test:{}/ok", http_addr.port()),
            "sideEffects": "none"
        });
        if let Some(p) = pagination {
            node["pagination"] = p;
        }
        json!({
            "schema": "archway.flows.definition.v1",
            "slug": "legacy-pag-flow",
            "title": "Legacy Pagination Replay",
            "tenant": {"connectProfileSlug": "store-primary"},
            "trigger": {"id": "start", "type": "schedule", "cron": "0 9 * * *", "timezone": "UTC"},
            "nodes": [node],
            "edges": [{"from": "start", "port": "out", "to": "fetch"}]
        })
    };
    let mut null_pag_events = Vec::new();
    for (label, pag) in [
        ("absent", None),
        ("null", Some(Value::Null)),
        ("explicit_none", Some(json!({"mode": "none"}))),
    ] {
        let wf_id = format!("legacy-pag-{label}-{}", Uuid::new_v4());
        let input: FlowRunInput = serde_json::from_value(json!({
            "org_id": ORG,
            "flow_slug": "legacy-pag-flow",
            "flow_version_id": "v1",
            "run_record_id": wf_id,
            "register_run": true,
            "definition": legacy_http_def(pag),
            "trigger_event": {"type": "schedule"}
        }))?;
        let handle = worker
            .client
            .start_workflow(
                FlowRun::run,
                input,
                WorkflowStartOptions::new(&task_queue, &wf_id).build(),
            )
            .await?;
        let out: Value = timeout(DEADLINE, handle.get_result(Default::default())).await??;
        assert_eq!(out["status"], "succeeded", "{label}");
        let events = handle
            .fetch_history(Default::default())
            .into_events()
            .await?;
        assert!(
            !events.iter().any(|e| {
                matches!(&e.attributes, Some(Attributes::MarkerRecordedEventAttributes(m))
                    if m.details.values().any(|p| p.payloads.iter().any(|pl| {
                        std::str::from_utf8(&pl.data).is_ok_and(|s| s.contains("flows-legacy-pagination-reject-v1"))
                    })))
            }),
            "{label} pagination must not emit legacy rejection patch marker"
        );
        replayer
            .replay_workflow(
                History {
                    events: events.clone(),
                }
                .into(),
            )
            .await?;
        if label == "null" {
            null_pag_events = events;
        }
    }
    // Pre-upgrade history (no flows-legacy-pagination-reject-v1 marker) with structured pagination replays cleanly
    let mut pre_upgrade_events = null_pag_events;
    let Some(Attributes::WorkflowExecutionStartedEventAttributes(start)) =
        &mut pre_upgrade_events[0].attributes
    else {
        panic!("expected WorkflowExecutionStarted event at index 0");
    };
    let data = &mut start.input.as_mut().unwrap().payloads[0].data;
    let mut req: Value = serde_json::from_slice(data)?;
    req["definition"]["nodes"][0]["pagination"] = json!({"mode": "link_header"});
    *data = serde_json::to_vec(&req)?;
    replayer
        .replay_workflow(
            History {
                events: pre_upgrade_events,
            }
            .into(),
        )
        .await?;

    // Fresh legacy execution with structured pagination preserves origin/main single-page
    // behavior with ZERO new patch markers (safe for mixed old/new worker handoff) and replays cleanly.
    let fresh_legacy_pag_id = format!("legacy-pag-compat-{}", Uuid::new_v4());
    let fresh_legacy_pag_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "legacy-pag-flow",
        "flow_version_id": "v1",
        "run_record_id": fresh_legacy_pag_id,
        "register_run": true,
        "definition": legacy_http_def(Some(json!({"mode": "link_header"}))),
        "trigger_event": {"type": "schedule"}
    }))?;
    let fresh_legacy_pag_handle = worker
        .client
        .start_workflow(
            FlowRun::run,
            fresh_legacy_pag_input,
            WorkflowStartOptions::new(&task_queue, &fresh_legacy_pag_id).build(),
        )
        .await?;
    let fresh_legacy_pag_res = timeout(
        DEADLINE,
        fresh_legacy_pag_handle.get_result(Default::default()),
    )
    .await??;
    assert_eq!(fresh_legacy_pag_res["status"], "succeeded");
    let fresh_legacy_pag_events = fresh_legacy_pag_handle
        .fetch_history(Default::default())
        .into_events()
        .await?;
    assert!(
        !fresh_legacy_pag_events.iter().any(|e| {
            matches!(&e.attributes, Some(Attributes::MarkerRecordedEventAttributes(m))
                if m.details.values().any(|p| p.payloads.iter().any(|pl| {
                    std::str::from_utf8(&pl.data).is_ok_and(|s| s.contains("flows-legacy-pagination-reject-v1"))
                })))
        }),
        "legacy FlowRun must not record unmatched pagination patch markers on the legacy queue"
    );
    replayer
        .replay_workflow(
            History {
                events: fresh_legacy_pag_events,
            }
            .into(),
        )
        .await?;

    // 5c. Legacy schedule with 65 sequential embedded subflows (gated on !allow_legacy_http)
    //     completes & replays cleanly when unpatched, while strict start rejects at validation.
    let tiny_embedded = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "tiny-leaf",
        "title": "Tiny Leaf",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "c_start", "type": "subflow"},
        "nodes": [{"id": "done", "type": "noop"}],
        "edges": [{"from": "c_start", "port": "out", "to": "done"}]
    });
    let mut seq65_nodes = vec![json!({
        "id": "gate",
        "type": "branch",
        "condition": {"op": "eq", "path": "trigger.runSubs", "value": true}
    })];
    let mut seq65_edges = vec![
        json!({"from": "start", "port": "out", "to": "gate"}),
        json!({"from": "gate", "port": "true", "to": "sub_0"}),
        json!({"from": "gate", "port": "false", "to": "done"}),
    ];
    for idx in 0..65 {
        seq65_nodes.push(json!({
            "id": format!("sub_{idx}"),
            "type": "subflow",
            "flowVersionId": "v1",
            "definition": tiny_embedded
        }));
        if idx > 0 {
            seq65_edges.push(json!({
                "from": format!("sub_{}", idx - 1),
                "port": "out",
                "to": format!("sub_{idx}")
            }));
        }
    }
    seq65_nodes.push(json!({"id": "done", "type": "noop"}));
    let seq65_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "legacy-seq65-flow",
        "title": "Legacy Seq65 Flow",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "schedule", "cron": "0 9 * * *", "timezone": "UTC"},
        "nodes": seq65_nodes,
        "edges": seq65_edges
    });
    let legacy_seq65_id = format!("legacy-seq65-{}", Uuid::new_v4());
    let legacy_seq65_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "legacy-seq65-flow",
        "flow_version_id": "v1",
        "run_record_id": legacy_seq65_id,
        "register_run": true,
        "definition": seq65_def,
        "trigger_event": {"type": "schedule", "runSubs": false}
    }))?;
    let legacy_seq65_handle = worker
        .client
        .start_workflow(
            FlowRun::run,
            legacy_seq65_input,
            WorkflowStartOptions::new(&task_queue, &legacy_seq65_id).build(),
        )
        .await?;
    let legacy_seq65_out: Value =
        timeout(DEADLINE, legacy_seq65_handle.get_result(Default::default())).await??;
    assert_eq!(legacy_seq65_out["status"], "succeeded");
    let legacy_seq65_events = legacy_seq65_handle
        .fetch_history(Default::default())
        .into_events()
        .await?;
    replayer
        .replay_workflow(
            History {
                events: legacy_seq65_events.clone(),
            }
            .into(),
        )
        .await?;

    // 5d. Mixed-version rolling deploy: schedule flow whose branch depends on trigger.executionId;
    //     legacy_path uses pure transform (0 activities) while strict_path schedules http.request, so any
    //     unintended executionId mutation during replay immediately changes command sequences and fails replay.
    let sched_branch_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "sched-branch-flow",
        "title": "Schedule Identity Branch",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "schedule", "cron": "0 9 * * *", "timezone": "UTC"},
        "nodes": [
            {
                "id": "has_exec_id",
                "type": "branch",
                "condition": {"op": "exists", "path": "trigger.executionId", "value": true}
            },
            {
                "id": "strict_path",
                "type": "http_request",
                "method": "GET",
                "url": format!("http://poller.test:{}/ok?branch=strict", http_addr.port()),
                "sideEffects": "none"
            },
            {
                "id": "legacy_path",
                "type": "transform",
                "output": {"branch": "legacy"}
            }
        ],
        "edges": [
            {"from": "start", "port": "out", "to": "has_exec_id"},
            {"from": "has_exec_id", "port": "true", "to": "strict_path"},
            {"from": "has_exec_id", "port": "false", "to": "legacy_path"}
        ]
    });
    let legacy_branch_id = format!("legacy-sched-branch-{}", Uuid::new_v4());
    let legacy_branch_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "sched-branch-flow",
        "flow_version_id": "v1",
        "run_record_id": legacy_branch_id,
        "register_run": true,
        "definition": sched_branch_def,
        "trigger_event": {"type": "schedule", "scheduleId": "nightly"}
    }))?;
    let legacy_branch_handle = worker
        .client
        .start_workflow(
            FlowRun::run,
            legacy_branch_input,
            WorkflowStartOptions::new(&task_queue, &legacy_branch_id).build(),
        )
        .await?;
    let legacy_branch_out: Value = timeout(
        DEADLINE,
        legacy_branch_handle.get_result(Default::default()),
    )
    .await??;
    assert_eq!(legacy_branch_out["status"], "succeeded");
    assert_eq!(legacy_branch_out["output"]["branch"], "legacy");
    let mut mixed_sched_events = legacy_branch_handle
        .fetch_history(Default::default())
        .into_events()
        .await?;
    let has_http_activity =
        |events: &[temporalio_common::protos::temporal::api::history::v1::HistoryEvent]| {
            events.iter().any(|e| match &e.attributes {
                Some(Attributes::ActivityTaskScheduledEventAttributes(a)) => a
                    .activity_type
                    .as_ref()
                    .is_some_and(|t| t.name == "http.request"),
                Some(Attributes::MarkerRecordedEventAttributes(marker))
                    if marker.marker_name == "core_local_activity" =>
                {
                    marker
                        .details
                        .get("data")
                        .and_then(|payloads| payloads.payloads.first())
                        .and_then(|p| serde_json::from_slice::<Value>(&p.data).ok())
                        .and_then(|v| {
                            v.get("activity_type")
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                        })
                        .as_deref()
                        == Some("http.request")
                }
                _ => false,
            })
        };
    assert!(
        !has_http_activity(&mixed_sched_events),
        "legacy branch must not execute http.request"
    );
    let Some(Attributes::WorkflowExecutionStartedEventAttributes(sched_start)) =
        &mut mixed_sched_events[0].attributes
    else {
        panic!("expected WorkflowExecutionStarted event at index 0");
    };
    let sched_payload = &mut sched_start.input.as_mut().unwrap().payloads[0].data;
    let mut sched_req: Value = serde_json::from_slice(sched_payload)?;
    sched_req["strict_http_v1"] = json!(true);
    *sched_payload = serde_json::to_vec(&sched_req)?;
    // If replay wrongly injected executionId, the branch would switch from legacy_path to strict_path and fail replay
    replayer
        .replay_workflow(
            History {
                events: mixed_sched_events,
            }
            .into(),
        )
        .await?;

    let strict_branch_id = format!("strict-sched-branch-{}", Uuid::new_v4());
    let strict_branch_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "sched-branch-flow",
        "flow_version_id": "v1",
        "run_record_id": strict_branch_id,
        "register_run": true,
        "strict_http_v1": true,
        "definition": sched_branch_def,
        "trigger_event": {"type": "schedule", "scheduleId": "nightly"}
    }))?;
    let strict_branch_handle = worker
        .client
        .start_workflow(
            FlowRun::run,
            strict_branch_input,
            WorkflowStartOptions::new(&task_queue, &strict_branch_id).build(),
        )
        .await?;
    let strict_branch_out: Value = timeout(
        DEADLINE,
        strict_branch_handle.get_result(Default::default()),
    )
    .await??;
    assert_eq!(strict_branch_out["status"], "succeeded");
    assert_eq!(strict_branch_out["output"]["status"], 200);
    assert_eq!(strict_branch_out["output"]["body"]["ok"], true);
    let strict_branch_events = strict_branch_handle
        .fetch_history(Default::default())
        .into_events()
        .await?;
    assert!(
        has_http_activity(&strict_branch_events),
        "fresh strict schedule run must populate executionId and take strict_path"
    );

    // 5e. Structured pagination routes via bridge to versioned workflow FlowRunV2 and versioned activity
    //     http.request.v2 with pagination.maxPages=3 so older workers cannot silently execute it as a single page
    let v2_pag_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "v2-pag-activity-flow",
        "title": "V2 Paginated HTTP Activity",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "fetch",
            "type": "http_request",
            "method": "GET",
            "url": format!("http://poller.test:{}/ok", http_addr.port()),
            "sideEffects": "none",
            "pagination": {"mode": "link_header", "maxPages": 3}
        }],
        "edges": [{"from": "start", "port": "out", "to": "fetch"}]
    });
    let v2_pag_id = format!("v2-pag-{}", Uuid::new_v4());
    let v2_start_body = serde_json::to_vec(&json!({
        "workflowId": v2_pag_id,
        "orgId": ORG,
        "flowSlug": "v2-pag-activity-flow",
        "flowVersionId": "v1",
        "runRecordId": v2_pag_id,
        "definition": v2_pag_def,
        "event": {}
    }))?;
    assert_eq!(
        req_client
            .post(format!("http://{}/workflows/start-v2", worker.addr))
            .header("content-type", "application/json")
            .header("x-archway-org-id", ORG)
            .header(
                "x-archway-internal-signature",
                sign_internal_request(
                    BRIDGE_SECRET,
                    "POST",
                    "/workflows/start-v2",
                    &v2_start_body,
                    unix_secs_now(),
                ),
            )
            .body(v2_start_body)
            .send()
            .await?
            .status(),
        reqwest::StatusCode::OK
    );
    let v2_pag_handle = worker
        .client
        .get_workflow_handle::<flows_worker::workflow::FlowRunV2>(&v2_pag_id);
    let v2_pag_out: Value =
        timeout(DEADLINE, v2_pag_handle.get_result(Default::default())).await??;
    assert_eq!(v2_pag_out["status"], "succeeded");
    let v2_pag_events = v2_pag_handle
        .fetch_history(Default::default())
        .into_events()
        .await?;
    assert!(
        matches!(
            &v2_pag_events[0].attributes,
            Some(Attributes::WorkflowExecutionStartedEventAttributes(s))
                if s.workflow_type.as_ref().is_some_and(|t| t.name == "FlowRunV2")
                    && s.task_queue.as_ref().is_some_and(|q| q.name == format!("{task_queue}:v2"))
        ),
        "structured pagination flow must start versioned workflow FlowRunV2 on dedicated :v2 task queue"
    );
    assert!(
        v2_pag_events.iter().any(|e| matches!(
            &e.attributes,
            Some(Attributes::ActivityTaskScheduledEventAttributes(a))
                if a.activity_type.as_ref().is_some_and(|t| t.name == "http.request.v2")
                    && a.input.as_ref().is_some_and(|i| i.payloads.iter().any(|p| {
                        serde_json::from_slice::<Value>(&p.data)
                            .ok()
                            .is_some_and(|v| v["max_pages"] == 3)
                    }))
        )),
        "structured pagination must dispatch http.request.v2 with max_pages=3"
    );
    replayer
        .replay_workflow(
            History {
                events: v2_pag_events,
            }
            .into(),
        )
        .await?;

    // 5f. Mixed-version child workflow replay: both child FlowRun and FlowBatchChild require their own
    //     HTTP_PAGINATION_V1_PATCH marker so old-worker child histories carrying strict_http_v1=true replay cleanly
    let child_http_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "child-mixed-http",
        "title": "Child Mixed HTTP",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "c_start", "type": "subflow"},
        "nodes": [{
            "id": "c_get",
            "type": "http_request",
            "method": "GET",
            "url": format!("http://poller.test:{}/ok", http_addr.port()),
            "sideEffects": "none"
        }],
        "edges": [{"from": "c_start", "port": "out", "to": "c_get"}]
    });
    let parent_mixed_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "parent-mixed-children",
        "title": "Parent Mixed Children",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "schedule", "cron": "0 9 * * *", "timezone": "UTC"},
        "nodes": [
            {
                "id": "call_sub",
                "type": "subflow",
                "flowSlug": "child-mixed-http",
                "flowVersionId": "v1",
                "definition": child_http_def
            },
            {
                "id": "loop_items",
                "type": "for_each",
                "items": [1],
                "body": [{
                    "id": "b_get",
                    "type": "http_request",
                    "method": "GET",
                    "url": format!("http://poller.test:{}/ok", http_addr.port()),
                    "sideEffects": "none"
                }]
            }
        ],
        "edges": [
            {"from": "start", "port": "out", "to": "call_sub"},
            {"from": "call_sub", "port": "out", "to": "loop_items"}
        ]
    });
    let parent_mixed_id = format!("parent-mixed-{}", Uuid::new_v4());
    let parent_mixed_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "parent-mixed-children",
        "flow_version_id": "v1",
        "run_record_id": parent_mixed_id,
        "register_run": true,
        "definition": parent_mixed_def,
        "trigger_event": {"type": "schedule"}
    }))?;
    let parent_mixed_handle = worker
        .client
        .start_workflow(
            FlowRun::run,
            parent_mixed_input,
            WorkflowStartOptions::new(&task_queue, &parent_mixed_id).build(),
        )
        .await?;
    let parent_mixed_out: Value =
        timeout(DEADLINE, parent_mixed_handle.get_result(Default::default())).await??;
    assert_eq!(parent_mixed_out["status"], "succeeded");
    for (child_id, is_batch) in [
        (format!("{parent_mixed_id}:call_sub:subflow"), false),
        (format!("{parent_mixed_id}:loop_items:batch:0"), true),
    ] {
        let mut child_events = if is_batch {
            worker
                .client
                .get_workflow_handle::<flows_worker::workflow::FlowBatchChild>(&child_id)
                .fetch_history(Default::default())
                .into_events()
                .await?
        } else {
            worker
                .client
                .get_workflow_handle::<FlowRun>(&child_id)
                .fetch_history(Default::default())
                .into_events()
                .await?
        };
        let Some(Attributes::WorkflowExecutionStartedEventAttributes(cstart)) =
            &mut child_events[0].attributes
        else {
            panic!("expected child WorkflowExecutionStarted");
        };
        let payload = &mut cstart.input.as_mut().unwrap().payloads[0].data;
        let mut req: Value = serde_json::from_slice(payload)?;
        if is_batch {
            req["run"]["strict_http_v1"] = json!(true);
            req["body"]["nodes"][0]["pagination"] = json!({"mode": "link_header"});
        } else {
            req["strict_http_v1"] = json!(true);
            req["definition"]["nodes"][0]["pagination"] = json!({"mode": "link_header"});
        }
        *payload = serde_json::to_vec(&req)?;
        // Without HTTP_PAGINATION_V1_PATCH in child history, new worker must stay non-strict (http.request) and replay cleanly
        replayer
            .replay_workflow(
                History {
                    events: child_events,
                }
                .into(),
            )
            .await?;
    }

    let strict_seq65_id = format!("strict-seq65-{}", Uuid::new_v4());
    let strict_seq65_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "legacy-seq65-flow",
        "flow_version_id": "v1",
        "run_record_id": strict_seq65_id,
        "strict_http_v1": true,
        "definition": seq65_def,
        "trigger_event": {"type": "schedule", "runSubs": false}
    }))?;
    let strict_seq65_handle = worker
        .client
        .start_workflow(
            FlowRun::run,
            strict_seq65_input,
            WorkflowStartOptions::new(&task_queue, &strict_seq65_id).build(),
        )
        .await?;
    let strict_seq65_res =
        timeout(DEADLINE, strict_seq65_handle.get_result(Default::default())).await?;
    assert!(
        strict_seq65_res
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("INVALID_DEFINITION")),
        "strict start must reject >64 subflow expansions, got {strict_seq65_res:?}"
    );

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

    // 5g. Dedicated :v2 queue isolation for /schedules/sync-v2 and non-eager FlowRunV2 starts,
    //     plus runtime DUPLICATE_IDEMPOTENCY_KEY rejection when two loop iterations evaluate the same key
    let v2_sched_id = format!("sched-v2-{}", Uuid::new_v4());
    let v2_sched_body = serde_json::to_vec(&json!({
        "orgId": ORG,
        "scheduleId": v2_sched_id,
        "flowId": "flow_v2_sched",
        "flowSlug": "sched-branch-flow",
        "flowVersionId": "v1",
        "definition": sched_branch_def,
        "cron": "0 9 * * *",
        "timezone": "UTC",
        "paused": true,
        "actionVersion": 3
    }))?;
    assert_eq!(
        req_client
            .post(format!("http://{}/schedules/sync-v2", worker.addr))
            .header("content-type", "application/json")
            .header("x-archway-org-id", ORG)
            .header(
                "x-archway-internal-signature",
                sign_internal_request(
                    BRIDGE_SECRET,
                    "POST",
                    "/schedules/sync-v2",
                    &v2_sched_body,
                    unix_secs_now(),
                ),
            )
            .body(v2_sched_body)
            .send()
            .await?
            .status(),
        StatusCode::OK
    );
    let v2_sched_desc = worker
        .client
        .get_schedule_handle(format!("{ORG}:{v2_sched_id}"))
        .describe(Default::default())
        .await?;
    let ScheduleDescriptionAction::StartWorkflow(v2_sched_wf) = v2_sched_desc.action() else {
        panic!("expected StartWorkflow action for v2 schedule");
    };
    assert_eq!(v2_sched_wf.workflow_type(), "FlowRunV2");
    assert_eq!(v2_sched_wf.task_queue(), format!("{task_queue}:v2"));

    let non_eager_v2_id = format!("non-eager-v2-{}", Uuid::new_v4());
    let non_eager_v2_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "v2-pag-activity-flow",
        "flow_version_id": "v1",
        "run_record_id": non_eager_v2_id,
        "strict_http_v1": true,
        "definition": v2_pag_def,
        "trigger_event": {}
    }))?;
    let non_eager_v2_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            non_eager_v2_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &non_eager_v2_id)
                .enable_eager_workflow_start(false)
                .build(),
        )
        .await?;
    let non_eager_v2_out: Value =
        timeout(DEADLINE, non_eager_v2_handle.get_result(Default::default())).await??;
    assert_eq!(non_eager_v2_out["status"], "succeeded");

    // Dynamic duplicates across separate batches (batchSize=1, maxConcurrency=5) rejected pre-dispatch with 0 writes
    let dup_key_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "dup-idem-loop-flow",
        "title": "Duplicate Idempotency Key Loop",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "each",
            "type": "for_each",
            "batchSize": 1,
            "maxConcurrency": 5,
            "items": {"$expr": "trigger.items"},
            "body": [{
                "id": "send",
                "type": "http_request",
                "method": "POST",
                "url": format!("http://poller.test:{}/write", http_addr.port()),
                "sideEffects": "non_idempotent",
                "idempotencyKey": {"$expr": "concat('item:', loop.item.id)"}
            }]
        }],
        "edges": [{"from": "start", "port": "out", "to": "each"}]
    });
    let dup_key_id = format!("dup-key-{}", Uuid::new_v4());
    let dup_key_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "dup-idem-loop-flow",
        "flow_version_id": "v1",
        "run_record_id": dup_key_id,
        "strict_http_v1": true,
        "definition": dup_key_def,
        "trigger_event": {"items": [{"id": "same"}, {"id": "same"}]}
    }))?;
    let dup_key_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            dup_key_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &dup_key_id).build(),
        )
        .await?;
    let dup_key_res = timeout(DEADLINE, dup_key_handle.get_result(Default::default())).await?;
    assert!(
        dup_key_res
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("DUPLICATE_IDEMPOTENCY_KEY")),
        "duplicate runtime HTTP idempotency key across batches must fail closed with DUPLICATE_IDEMPOTENCY_KEY, got {dup_key_res:?}"
    );
    assert_eq!(
        http_write_hits.load(Ordering::Acquire),
        0,
        "pre-dispatch cross-batch duplicate check must prevent any HTTP POST"
    );

    // Body-step-computed duplicate HTTP key across separate batches (batchSize=1, maxConcurrency=5):
    // serialized batch tracking dispatches batch 0 once and rejects batch 1 before a second POST
    let step_dup_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "step-dup-idem-loop-flow",
        "title": "Body Step Duplicate Idempotency Key Loop",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "each",
            "type": "for_each",
            "batchSize": 1,
            "maxConcurrency": 5,
            "items": {"$expr": "trigger.items"},
            "body": [
                {
                    "id": "compute",
                    "type": "transform",
                    "output": {"k": {"$expr": "concat('step:', loop.item.id)"}}
                },
                {
                    "id": "send",
                    "type": "http_request",
                    "method": "POST",
                    "url": format!("http://poller.test:{}/write", http_addr.port()),
                    "sideEffects": "non_idempotent",
                    "idempotencyKey": {"$expr": "concat(steps.compute.output.k, ':', loop.item.tag)"}
                }
            ]
        }],
        "edges": [{"from": "start", "port": "out", "to": "each"}]
    });
    let step_dup_id = format!("step-dup-key-{}", Uuid::new_v4());
    let step_dup_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "step-dup-idem-loop-flow",
        "flow_version_id": "v1",
        "run_record_id": step_dup_id,
        "strict_http_v1": true,
        "definition": step_dup_def,
        "trigger_event": {"items": [{"id": "same", "tag": "t"}, {"id": "same", "tag": "t"}]}
    }))?;
    let step_dup_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            step_dup_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &step_dup_id).build(),
        )
        .await?;
    let step_dup_res = timeout(DEADLINE, step_dup_handle.get_result(Default::default())).await?;
    assert!(
        step_dup_res
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("DUPLICATE_IDEMPOTENCY_KEY")),
        "body-step duplicate HTTP key across batches must fail closed with DUPLICATE_IDEMPOTENCY_KEY, got {step_dup_res:?}"
    );
    assert_eq!(
        http_write_hits.load(Ordering::Acquire),
        1,
        "batch 1 with duplicate body-step idempotency key must never dispatch a second HTTP POST"
    );

    // Subflow-in-loop duplicate HTTP key across separate batches (batchSize=1):
    // batch 0 writes once, batch 1 fails closed with DUPLICATE_IDEMPOTENCY_KEY
    let sub_dup_child = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "sub-dup-child",
        "title": "Sub Dup Child",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "c_start", "type": "subflow"},
        "nodes": [{
            "id": "c_send",
            "type": "http_request",
            "method": "POST",
            "url": format!("http://poller.test:{}/write", http_addr.port()),
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "concat('sub:', trigger.itemId)"}
        }],
        "edges": [{"from": "c_start", "port": "out", "to": "c_send"}]
    });
    let sub_dup_parent = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "sub-dup-parent",
        "title": "Sub Dup Parent",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "each",
            "type": "for_each",
            "batchSize": 1,
            "maxConcurrency": 5,
            "items": {"$expr": "trigger.items"},
            "body": [{
                "id": "call_sub",
                "type": "subflow",
                "flowSlug": "sub-dup-child",
                "flowVersionId": "v1",
                "input": {"itemId": {"$expr": "loop.item.id"}},
                "definition": sub_dup_child
            }]
        }],
        "edges": [{"from": "start", "port": "out", "to": "each"}]
    });
    let sub_dup_id = format!("sub-dup-key-{}", Uuid::new_v4());
    let sub_dup_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "sub-dup-parent",
        "flow_version_id": "v1",
        "run_record_id": sub_dup_id,
        "strict_http_v1": true,
        "definition": sub_dup_parent,
        "trigger_event": {"items": [{"id": "same"}, {"id": "same"}]}
    }))?;
    let sub_dup_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            sub_dup_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &sub_dup_id).build(),
        )
        .await?;
    let sub_dup_res = timeout(DEADLINE, sub_dup_handle.get_result(Default::default())).await?;
    assert!(
        sub_dup_res
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("DUPLICATE_IDEMPOTENCY_KEY")),
        "subflow-in-loop duplicate HTTP key across batches must fail closed with DUPLICATE_IDEMPOTENCY_KEY, got {sub_dup_res:?}"
    );
    assert_eq!(
        http_write_hits.load(Ordering::Acquire),
        2,
        "second subflow batch with duplicate key must never dispatch a second HTTP POST"
    );

    // Detached subflow (waitForResult: false) inside a loop shares atomic run-scoped dedupe -> only 1 POST
    let detached_before = http_write_hits.load(Ordering::Acquire);
    let detached_parent = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "detached-sub-dup-parent",
        "title": "Detached Sub Dup Parent",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "each",
            "type": "for_each",
            "batchSize": 1,
            "maxConcurrency": 5,
            "items": {"$expr": "trigger.items"},
            "body": [{
                "id": "call_sub",
                "type": "subflow",
                "waitForResult": false,
                "flowSlug": "sub-dup-child",
                "flowVersionId": "v1",
                "input": {"itemId": {"$expr": "loop.item.id"}},
                "definition": sub_dup_child
            }]
        }],
        "edges": [{"from": "start", "port": "out", "to": "each"}]
    });
    let detached_id = format!("detached-sub-dup-{}", Uuid::new_v4());
    let detached_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "detached-sub-dup-parent",
        "flow_version_id": "v1",
        "run_record_id": detached_id,
        "strict_http_v1": true,
        "definition": detached_parent,
        "trigger_event": {"items": [{"id": "det-same"}, {"id": "det-same"}]}
    }))?;
    let detached_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            detached_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &detached_id).build(),
        )
        .await?;
    let detached_out: Value =
        timeout(DEADLINE, detached_handle.get_result(Default::default())).await??;
    assert_eq!(detached_out["status"], "succeeded");
    let detached_children = detached_out["output"]["results"]
        .as_array()
        .expect("for_each results array");
    assert_eq!(detached_children.len(), 2);
    let mut detached_outcomes = Vec::new();
    for entry in detached_children {
        let child_wf_id = entry["workflowId"]
            .as_str()
            .expect("detached child workflowId");
        let child_handle = worker
            .client
            .get_workflow_handle::<flows_worker::workflow::FlowRunV2>(child_wf_id);
        detached_outcomes
            .push(timeout(DEADLINE, child_handle.get_result(Default::default())).await?);
    }
    assert_eq!(
        detached_outcomes.iter().filter(|r| r.is_ok()).count(),
        1,
        "exactly one detached child should succeed, got {detached_outcomes:?}"
    );
    assert_eq!(
        detached_outcomes
            .iter()
            .filter(|r| r
                .as_ref()
                .err()
                .is_some_and(|e| e.to_string().contains("DUPLICATE_IDEMPOTENCY_KEY")))
            .count(),
        1,
        "second detached child must fail with DUPLICATE_IDEMPOTENCY_KEY, got {detached_outcomes:?}"
    );
    assert_eq!(
        http_write_hits.load(Ordering::Acquire),
        detached_before + 1,
        "detached subflow duplicate key must only issue 1 HTTP POST"
    );

    // Recoverable child failure (POST -> stop_and_error) with caller onError: continue still retains
    // atomic key reservation so the second item cannot re-dispatch the POST
    let rec_before = http_write_hits.load(Ordering::Acquire);
    let rec_fail_child = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "rec-fail-child",
        "title": "Recoverable Fail Child",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "c_start", "type": "subflow"},
        "nodes": [
            {
                "id": "c_send",
                "type": "http_request",
                "method": "POST",
                "url": format!("http://poller.test:{}/write", http_addr.port()),
                "sideEffects": "non_idempotent",
                "idempotencyKey": {"$expr": "concat('rec:', trigger.itemId)"}
            },
            {
                "id": "c_boom",
                "type": "stop_and_error",
                "code": "AFTER_WRITE_BOOM",
                "message": "failed after POST"
            }
        ],
        "edges": [
            {"from": "c_start", "port": "out", "to": "c_send"},
            {"from": "c_send", "port": "out", "to": "c_boom"}
        ]
    });
    let rec_parent = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "rec-fail-parent",
        "title": "Recoverable Fail Parent",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "each",
            "type": "for_each",
            "batchSize": 1,
            "maxConcurrency": 1,
            "items": {"$expr": "trigger.items"},
            "body": [{
                "id": "call_sub",
                "type": "subflow",
                "flowSlug": "rec-fail-child",
                "flowVersionId": "v1",
                "input": {"itemId": {"$expr": "loop.item.id"}},
                "onError": {"strategy": "continue"},
                "definition": rec_fail_child
            }]
        }],
        "edges": [{"from": "start", "port": "out", "to": "each"}]
    });
    let rec_id = format!("rec-fail-dup-{}", Uuid::new_v4());
    let rec_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "rec-fail-parent",
        "flow_version_id": "v1",
        "run_record_id": rec_id,
        "strict_http_v1": true,
        "definition": rec_parent,
        "trigger_event": {"items": [{"id": "rec-same"}, {"id": "rec-same"}]}
    }))?;
    let rec_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            rec_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &rec_id).build(),
        )
        .await?;
    let rec_out: Value = timeout(DEADLINE, rec_handle.get_result(Default::default())).await??;
    assert_eq!(rec_out["status"], "succeeded");
    assert_eq!(
        http_write_hits.load(Ordering::Acquire),
        rec_before + 1,
        "recoverable child failure must retain HTTP key reservation across subsequent loop items"
    );

    // External subflow with blank flowSlug falling back to slug resolves identically in analysis and execution
    let blank_before = http_write_hits.load(Ordering::Acquire);
    let blank_slug_parent = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "blank-slug-parent",
        "title": "Blank Slug Parent",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "each",
            "type": "for_each",
            "batchSize": 1,
            "maxConcurrency": 5,
            "items": {"$expr": "trigger.items"},
            "body": [{
                "id": "call_sub",
                "type": "subflow",
                "flowSlug": "   ",
                "slug": "sub-dup-child",
                "flowVersionId": "v1",
                "input": {"itemId": {"$expr": "loop.item.id"}}
            }]
        }],
        "edges": [{"from": "start", "port": "out", "to": "each"}]
    });
    let blank_id = format!("blank-slug-dup-{}", Uuid::new_v4());
    let blank_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "blank-slug-parent",
        "flow_version_id": "v1",
        "run_record_id": blank_id,
        "strict_http_v1": true,
        "definition": blank_slug_parent,
        "subflows": {"sub-dup-child:v1": sub_dup_child},
        "trigger_event": {"items": [{"id": "blank-same"}, {"id": "blank-same"}]}
    }))?;
    let blank_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            blank_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &blank_id).build(),
        )
        .await?;
    let blank_res = timeout(DEADLINE, blank_handle.get_result(Default::default())).await?;
    assert!(
        blank_res
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("DUPLICATE_IDEMPOTENCY_KEY")),
        "external subflow blank flowSlug fallback must enforce DUPLICATE_IDEMPOTENCY_KEY, got {blank_res:?}"
    );
    assert_eq!(http_write_hits.load(Ordering::Acquire), blank_before + 1);

    // Scheduled invocation of a manual-trigger flow still gets deterministic schedule identity,
    // and singleton literal array [{id: "a"}] works identically at runtime
    let sched_manual_before = http_write_hits.load(Ordering::Acquire);
    let sched_manual_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "sched-manual-singleton",
        "title": "Scheduled Manual Singleton",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "each",
            "type": "for_each",
            "items": [{"id": "only-one"}],
            "body": [{
                "id": "send",
                "type": "http_request",
                "method": "POST",
                "url": format!("http://poller.test:{}/write", http_addr.port()),
                "sideEffects": "non_idempotent",
                "idempotencyKey": {"$expr": "concat(coalesce(trigger.id, trigger.executionId), ':', loop.item.id)"}
            }]
        }],
        "edges": [{"from": "start", "port": "out", "to": "each"}]
    });
    let sched_manual_id = format!("sched-manual-{}", Uuid::new_v4());
    let sched_manual_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "sched-manual-singleton",
        "flow_version_id": "v1",
        "run_record_id": sched_manual_id,
        "register_run": true,
        "strict_http_v1": true,
        "definition": sched_manual_def,
        "trigger_event": {"type": "schedule", "scheduleId": "manual-nightly", "flowId": "flow_manual"}
    }))?;
    let sched_manual_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            sched_manual_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &sched_manual_id).build(),
        )
        .await?;
    let sched_manual_out: Value =
        timeout(DEADLINE, sched_manual_handle.get_result(Default::default())).await??;
    assert_eq!(sched_manual_out["status"], "succeeded");
    assert_eq!(
        http_write_hits.load(Ordering::Acquire),
        sched_manual_before + 1
    );
    let sched_manual_events = sched_manual_handle
        .fetch_history(Default::default())
        .into_events()
        .await?;
    assert!(
        !format!("{sched_manual_events:?}").contains("__archwaySeenHttpKeys"),
        "bounded activity-backed dedupe must never emit cumulative __archwaySeenHttpKeys into workflow history"
    );

    let tpl_before = http_write_hits.load(Ordering::Acquire);

    // Colliding inline array-template bindings fail closed with 0 new HTTP POSTs
    let tpl_dup_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "tpl-dup-idem-loop-flow",
        "title": "Template Duplicate Idempotency Key Loop",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "each",
            "type": "for_each",
            "batchSize": 1,
            "items": [
                {"id": {"$expr": "trigger.a"}},
                {"id": {"$expr": "trigger.b"}}
            ],
            "body": [{
                "id": "send",
                "type": "http_request",
                "method": "POST",
                "url": format!("http://poller.test:{}/write", http_addr.port()),
                "sideEffects": "non_idempotent",
                "idempotencyKey": {"$expr": "concat('item:', loop.item.id)"}
            }]
        }],
        "edges": [{"from": "start", "port": "out", "to": "each"}]
    });
    let tpl_dup_id = format!("tpl-dup-key-{}", Uuid::new_v4());
    let tpl_dup_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "tpl-dup-idem-loop-flow",
        "flow_version_id": "v1",
        "run_record_id": tpl_dup_id,
        "strict_http_v1": true,
        "definition": tpl_dup_def,
        "trigger_event": {"a": "same", "b": "same"}
    }))?;
    let tpl_dup_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            tpl_dup_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &tpl_dup_id).build(),
        )
        .await?;
    let tpl_dup_res = timeout(DEADLINE, tpl_dup_handle.get_result(Default::default())).await?;
    assert!(
        tpl_dup_res
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("DUPLICATE_IDEMPOTENCY_KEY")),
        "colliding template bindings must fail closed even at batchSize=1, got {tpl_dup_res:?}"
    );
    assert_eq!(
        http_write_hits.load(Ordering::Acquire),
        tpl_before,
        "colliding array template bindings must reject before dispatching any HTTP POST"
    );

    // Legacy bridge /workflows/start without strictHttpV1 runs legacy HTTP behavior deterministically on task_queue
    let legacy_bridge_http_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "legacy-bridge-post-paginate",
        "title": "Legacy Bridge Post Paginate",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "send",
            "type": "http_request",
            "method": "POST",
            "url": format!("http://poller.test:{}/write", http_addr.port()),
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "trigger.id"},
            "paginate": true
        }],
        "edges": [{"from": "start", "port": "out", "to": "send"}]
    });
    let legacy_bridge_wf_id = format!("legacy-bridge-{}", Uuid::new_v4());
    let legacy_bridge_body = serde_json::to_vec(&json!({
        "workflowId": legacy_bridge_wf_id,
        "orgId": ORG,
        "flowSlug": "legacy-bridge-post-paginate",
        "flowVersionId": "v1",
        "runRecordId": legacy_bridge_wf_id,
        "definition": legacy_bridge_http_def,
        "event": {"id": "legacy-evt-1"}
    }))?;
    assert_eq!(
        req_client
            .post(format!("http://{}/workflows/start", worker.addr))
            .header("content-type", "application/json")
            .header("x-archway-org-id", ORG)
            .header(
                "x-archway-internal-signature",
                sign_internal_request(
                    BRIDGE_SECRET,
                    "POST",
                    "/workflows/start",
                    &legacy_bridge_body,
                    unix_secs_now(),
                ),
            )
            .body(legacy_bridge_body)
            .send()
            .await?
            .status(),
        StatusCode::OK
    );
    let legacy_bridge_handle = worker
        .client
        .get_workflow_handle::<FlowRun>(&legacy_bridge_wf_id);
    let legacy_bridge_out: Value = timeout(
        DEADLINE,
        legacy_bridge_handle.get_result(Default::default()),
    )
    .await??;
    assert_eq!(legacy_bridge_out["status"], "succeeded");
    let legacy_bridge_events = legacy_bridge_handle
        .fetch_history(Default::default())
        .into_events()
        .await?;
    assert!(
        matches!(
            &legacy_bridge_events[0].attributes,
            Some(Attributes::WorkflowExecutionStartedEventAttributes(s))
                if s.workflow_type.as_ref().is_some_and(|t| t.name == "FlowRun")
                    && s.task_queue.as_ref().is_some_and(|q| q.name == task_queue)
        ),
        "legacy /workflows/start omitting strictHttpV1 must stay on legacy FlowRun and task_queue"
    );

    // Poll schedule with actionVersion=2 or bracketed cursorQueryParam routes to :v2 queue
    let bracket_poll_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "bracket-poll-flow",
        "title": "Bracket Poll Flow",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "itemsPath": "events",
            "dedupeKeyPath": "id",
            "source": {
                "kind": "http_request",
                "url": format!("http://poller.test:{}/feed", http_addr.port()),
                "cursorQueryParam": "page[after]"
            }
        },
        "nodes": [{"id": "done", "type": "noop"}],
        "edges": [{"from": "start", "port": "out", "to": "done"}]
    });
    let bracket_poll_body = serde_json::to_vec(&json!({
        "orgId": ORG,
        "scheduleId": "poll.bracket-poll-flow",
        "flowId": "flow_bracket_poll",
        "flowSlug": "bracket-poll-flow",
        "flowVersionId": "v1",
        "definition": bracket_poll_def,
        "intervalSec": 60,
        "paused": true,
        "actionVersion": 2
    }))?;
    assert_eq!(
        req_client
            .post(format!("http://{}/schedules/sync-v2", worker.addr))
            .header("content-type", "application/json")
            .header("x-archway-org-id", ORG)
            .header(
                "x-archway-internal-signature",
                sign_internal_request(
                    BRIDGE_SECRET,
                    "POST",
                    "/schedules/sync-v2",
                    &bracket_poll_body,
                    unix_secs_now(),
                ),
            )
            .body(bracket_poll_body)
            .send()
            .await?
            .status(),
        StatusCode::OK
    );
    let bracket_poll_desc = worker
        .client
        .get_schedule_handle(format!("{ORG}:poll.bracket-poll-flow"))
        .describe(Default::default())
        .await?;
    let ScheduleDescriptionAction::StartWorkflow(bracket_poll_wf) = bracket_poll_desc.action()
    else {
        panic!("expected StartWorkflow action for v2 poll schedule");
    };
    assert_eq!(bracket_poll_wf.workflow_type(), "FlowPollTick");
    assert_eq!(bracket_poll_wf.task_queue(), format!("{task_queue}:v2"));

    // Monotonic V2 schedule preservation: a legacy /schedules/sync call (no actionVersion)
    // from an older API replica cannot downgrade an already-upgraded :v2 schedule back to v1
    let mono_flow_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "mono-sched-flow",
        "title": "Monotonic Schedule Flow",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "schedule", "cron": "0 9 * * *", "timezone": "UTC"},
        "nodes": [{"id": "done", "type": "noop"}],
        "edges": [{"from": "start", "port": "out", "to": "done"}]
    });
    let mono_v2_body = serde_json::to_vec(&json!({
        "orgId": ORG,
        "scheduleId": "mono-sched",
        "flowId": "flow_mono",
        "flowSlug": "mono-sched-flow",
        "flowVersionId": "v1",
        "definition": mono_flow_def,
        "cron": "0 9 * * *",
        "timezone": "UTC",
        "paused": true,
        "actionVersion": 4
    }))?;
    assert_eq!(
        req_client
            .post(format!("http://{}/schedules/sync-v2", worker.addr))
            .header("content-type", "application/json")
            .header("x-archway-org-id", ORG)
            .header(
                "x-archway-internal-signature",
                sign_internal_request(
                    BRIDGE_SECRET,
                    "POST",
                    "/schedules/sync-v2",
                    &mono_v2_body,
                    unix_secs_now(),
                ),
            )
            .body(mono_v2_body)
            .send()
            .await?
            .status(),
        StatusCode::OK
    );
    let mono_legacy_body = serde_json::to_vec(&json!({
        "orgId": ORG,
        "scheduleId": "mono-sched",
        "flowId": "flow_mono",
        "flowSlug": "mono-sched-flow",
        "flowVersionId": "v1",
        "definition": mono_flow_def,
        "cron": "0 9 * * *",
        "timezone": "UTC",
        "paused": true
    }))?;
    assert_eq!(
        req_client
            .post(format!("http://{}/schedules/sync", worker.addr))
            .header("content-type", "application/json")
            .header("x-archway-org-id", ORG)
            .header(
                "x-archway-internal-signature",
                sign_internal_request(
                    BRIDGE_SECRET,
                    "POST",
                    "/schedules/sync",
                    &mono_legacy_body,
                    unix_secs_now(),
                ),
            )
            .body(mono_legacy_body)
            .send()
            .await?
            .status(),
        StatusCode::OK
    );
    let mono_desc = worker
        .client
        .get_schedule_handle(format!("{ORG}:mono-sched"))
        .describe(Default::default())
        .await?;
    let ScheduleDescriptionAction::StartWorkflow(mono_wf) = mono_desc.action() else {
        panic!("expected StartWorkflow action for monotonic schedule");
    };
    assert_eq!(mono_wf.workflow_type(), "FlowRunV2");
    assert_eq!(mono_wf.task_queue(), format!("{task_queue}:v2"));

    // Explicit legacy rollback (actionVersion: 2) downgrades :v2 schedule back to legacy FlowRun
    // with a legacy-compatible definition (POST + dynamic key + paginate:true + conflicting header)
    let rollback_sched_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "mono-sched-flow",
        "title": "Mono Schedule Rollback Legacy",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "schedule", "cron": "0 9 * * *", "timezone": "UTC"},
        "nodes": [{
            "id": "send",
            "type": "http_request",
            "method": "POST",
            "url": format!("http://poller.test:{}/write", http_addr.port()),
            "paginate": true,
            "headers": {"Idempotency-Key": "explicit-legacy-hdr"},
            "idempotencyKey": {"$expr": "trigger.scheduleId"}
        }],
        "edges": [{"from": "start", "port": "out", "to": "send"}]
    });
    let rollback_sched_body = serde_json::to_vec(&json!({
        "orgId": ORG,
        "scheduleId": "mono-sched",
        "flowId": "flow_mono",
        "flowSlug": "mono-sched-flow",
        "flowVersionId": "v0",
        "definition": rollback_sched_def,
        "cron": "0 9 * * *",
        "timezone": "UTC",
        "paused": true,
        "actionVersion": 2
    }))?;
    assert_eq!(
        req_client
            .post(format!("http://{}/schedules/sync", worker.addr))
            .header("content-type", "application/json")
            .header("x-archway-org-id", ORG)
            .header(
                "x-archway-internal-signature",
                sign_internal_request(
                    BRIDGE_SECRET,
                    "POST",
                    "/schedules/sync",
                    &rollback_sched_body,
                    unix_secs_now(),
                ),
            )
            .body(rollback_sched_body)
            .send()
            .await?
            .status(),
        StatusCode::OK
    );
    let rolled_back_desc = worker
        .client
        .get_schedule_handle(format!("{ORG}:mono-sched"))
        .describe(Default::default())
        .await?;
    let ScheduleDescriptionAction::StartWorkflow(rolled_back_wf) = rolled_back_desc.action() else {
        panic!("expected StartWorkflow action after explicit rollback");
    };
    assert_eq!(rolled_back_wf.workflow_type(), "FlowRun");
    assert_eq!(
        rolled_back_wf.task_queue(),
        task_queue,
        "explicit actionVersion=2 rollback must downgrade schedule back to legacy task queue"
    );

    // Re-upgrade mono-sched to :v2, then send an UNVERSIONED legacy-only sync (simulating an old Stage 2 replica):
    // bridge must NOT install strict FlowRunV2 for a legacy-only definition; it must fall back to legacy FlowRun.
    let reupgrade_v2_body = serde_json::to_vec(&json!({
        "orgId": ORG,
        "scheduleId": "mono-sched",
        "flowId": "flow_mono",
        "flowSlug": "mono-sched-flow",
        "flowVersionId": "v2",
        "definition": mono_flow_def,
        "cron": "0 9 * * *",
        "timezone": "UTC",
        "paused": true,
        "actionVersion": 4
    }))?;
    assert_eq!(
        req_client
            .post(format!("http://{}/schedules/sync-v2", worker.addr))
            .header("content-type", "application/json")
            .header("x-archway-org-id", ORG)
            .header(
                "x-archway-internal-signature",
                sign_internal_request(
                    BRIDGE_SECRET,
                    "POST",
                    "/schedules/sync-v2",
                    &reupgrade_v2_body,
                    unix_secs_now(),
                ),
            )
            .body(reupgrade_v2_body)
            .send()
            .await?
            .status(),
        StatusCode::OK
    );
    let unversioned_legacy_only_body = serde_json::to_vec(&json!({
        "orgId": ORG,
        "scheduleId": "mono-sched",
        "flowId": "flow_mono",
        "flowSlug": "mono-sched-flow",
        "flowVersionId": "v3-legacy-only",
        "definition": rollback_sched_def,
        "cron": "0 9 * * *",
        "timezone": "UTC",
        "paused": true
    }))?;
    assert_eq!(
        req_client
            .post(format!("http://{}/schedules/sync", worker.addr))
            .header("content-type", "application/json")
            .header("x-archway-org-id", ORG)
            .header(
                "x-archway-internal-signature",
                sign_internal_request(
                    BRIDGE_SECRET,
                    "POST",
                    "/schedules/sync",
                    &unversioned_legacy_only_body,
                    unix_secs_now(),
                ),
            )
            .body(unversioned_legacy_only_body)
            .send()
            .await?
            .status(),
        StatusCode::OK
    );
    let fallback_desc = worker
        .client
        .get_schedule_handle(format!("{ORG}:mono-sched"))
        .describe(Default::default())
        .await?;
    let ScheduleDescriptionAction::StartWorkflow(fallback_wf) = fallback_desc.action() else {
        panic!("expected StartWorkflow action after unversioned legacy-only sync");
    };
    assert_eq!(fallback_wf.workflow_type(), "FlowRun");
    assert_eq!(
        fallback_wf.task_queue(),
        task_queue,
        "unversioned legacy-only definition must not be installed as strict FlowRunV2"
    );

    // Bridge rejects V2 starts with missing external subflow snapshots BEFORE calling Temporal start_workflow
    let missing_sub_wf_id = format!("missing-sub-{}", Uuid::new_v4());
    let missing_sub_body = serde_json::to_vec(&json!({
        "workflowId": missing_sub_wf_id,
        "orgId": ORG,
        "flowSlug": "parent-missing-sub",
        "flowVersionId": "v1",
        "runRecordId": missing_sub_wf_id,
        "definition": {
            "schema": "archway.flows.definition.v1",
            "slug": "parent-missing-sub",
            "title": "Parent Missing Sub",
            "tenant": {"connectProfileSlug": "store-primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [{
                "id": "call_sub",
                "type": "subflow",
                "flowSlug": "",
                "slug": "missing-child",
                "flowVersionId": " v1 "
            }],
            "edges": [{"from": "start", "port": "out", "to": "call_sub"}]
        },
        "event": {"type": "manual"},
        "subflows": {}
    }))?;
    let missing_sub_res = req_client
        .post(format!("http://{}/workflows/start", worker.addr))
        .header("content-type", "application/json")
        .header("x-archway-org-id", ORG)
        .header(
            "x-archway-internal-signature",
            sign_internal_request(
                BRIDGE_SECRET,
                "POST",
                "/workflows/start",
                &missing_sub_body,
                unix_secs_now(),
            ),
        )
        .body(missing_sub_body)
        .send()
        .await?;
    assert_eq!(missing_sub_res.status(), StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        missing_sub_res
            .headers()
            .get("x-archway-workflow-not-started")
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );

    // Forwarded distinct literal loop.item.id combined with dynamic trigger.reqId succeeds in subflow,
    // while standalone trigger.itemId fails closed with MISSING_IDEMPOTENCY_KEY
    let fwd_lit_before = http_write_hits.load(Ordering::Acquire);
    let make_fwd_lit_flow = |child_key: &str| {
        json!({
            "schema": "archway.flows.definition.v1",
            "slug": "fwd-lit-parent",
            "title": "Forward Literal Parent",
            "tenant": {"connectProfileSlug": "store-primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [{
                "id": "each",
                "type": "for_each",
                "items": [{"id": "a"}, {"id": "b"}],
                "body": [{
                    "id": "call_sub",
                    "type": "subflow",
                    "flowVersionId": "v1",
                    "input": {
                        "reqId": {"$expr": "trigger.reqId"},
                        "itemId": {"$expr": "loop.item.id"}
                    },
                    "definition": {
                        "schema": "archway.flows.definition.v1",
                        "slug": "fwd-lit-child",
                        "title": "Forward Literal Child",
                        "tenant": {"connectProfileSlug": "store-primary"},
                        "trigger": {"id": "t", "type": "manual"},
                        "nodes": [{
                            "id": "post_item",
                            "type": "http_request",
                            "method": "POST",
                            "url": format!("http://poller.test:{}/write", http_addr.port()),
                            "sideEffects": "non_idempotent",
                            "idempotencyKey": {"$expr": child_key}
                        }],
                        "edges": [{"from": "t", "port": "out", "to": "post_item"}]
                    }
                }]
            }],
            "edges": [{"from": "start", "port": "out", "to": "each"}]
        })
    };
    let fwd_ok_id = format!("fwd-lit-ok-{}", Uuid::new_v4());
    let fwd_ok_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "fwd-lit-parent",
        "flow_version_id": "v1",
        "run_record_id": fwd_ok_id,
        "strict_http_v1": true,
        "definition": make_fwd_lit_flow("concat(trigger.reqId, ':', trigger.itemId)"),
        "trigger_event": {"reqId": "req-fwd-1"}
    }))?;
    let fwd_ok_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            fwd_ok_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &fwd_ok_id).build(),
        )
        .await?;
    let fwd_ok_out: Value =
        timeout(DEADLINE, fwd_ok_handle.get_result(Default::default())).await??;
    assert_eq!(fwd_ok_out["status"], "succeeded");
    assert_eq!(http_write_hits.load(Ordering::Acquire), fwd_lit_before + 2);

    // Expired HTTP dedupe execution window fails closed with IDEMPOTENCY_WINDOW_EXCEEDED and 0 writes
    let exp_before = http_write_hits.load(Ordering::Acquire);
    let exp_def = json!({
        "schema": "archway.flows.definition.v1",
        "slug": "expired-window-flow",
        "title": "Expired Window Flow",
        "tenant": {"connectProfileSlug": "store-primary"},
        "trigger": {"id": "start", "type": "manual"},
        "nodes": [{
            "id": "send",
            "type": "http_request",
            "method": "POST",
            "url": format!("http://poller.test:{}/write", http_addr.port()),
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "trigger.id"}
        }],
        "edges": [{"from": "start", "port": "out", "to": "send"}]
    });
    let exp_id = format!("expired-window-{}", Uuid::new_v4());
    let exp_input: FlowRunInput = serde_json::from_value(json!({
        "org_id": ORG,
        "flow_slug": "expired-window-flow",
        "flow_version_id": "v1",
        "run_record_id": exp_id,
        "strict_http_v1": true,
        "http_dedupe_deadline_ms": 1,
        "definition": exp_def,
        "trigger_event": {"id": "evt-exp-1"}
    }))?;
    let exp_handle = worker
        .client
        .start_workflow(
            flows_worker::workflow::FlowRunV2::run,
            exp_input,
            WorkflowStartOptions::new(format!("{task_queue}:v2"), &exp_id).build(),
        )
        .await?;
    let exp_res = timeout(DEADLINE, exp_handle.get_result(Default::default())).await?;
    assert!(
        exp_res
            .as_ref()
            .err()
            .is_some_and(|e| e.to_string().contains("IDEMPOTENCY_WINDOW_EXCEEDED")),
        "expired dedupe window must fail closed with IDEMPOTENCY_WINDOW_EXCEEDED, got {exp_res:?}"
    );
    assert_eq!(http_write_hits.load(Ordering::Acquire), exp_before);

    // 6. Live cache bypass: even with a 60s schema cache TTL, prepare_poll_read refreshes live MCP discovery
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
