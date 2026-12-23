use std::{
    collections::BTreeMap,
    process::{Child, Command},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{Json, Router, extract::State, http::StatusCode, response::IntoResponse, routing::post};
use flows_http::{HttpClient, HttpClientConfig, HttpRequest, SsrfPolicy};
use flows_kernel::canonical::tool_digest;
use flows_worker::{
    bridge::{WorkerConfig, WorkerServices, start_worker_and_bridge},
    connect::{ConnectClient, ConnectEndpoint, ConnectEndpointResolver},
    control_plane::{sign_internal_request, unix_secs_now},
    workflow::FlowRun,
};
use serde_json::{Value, json};
use temporalio_client::{Connection, ConnectionOptions, Url};
use temporalio_common::protos::temporal::api::history::v1::history_event::Attributes;
use tokio::{net::TcpListener, time::sleep};

struct BenchDns(std::net::SocketAddr);
#[async_trait::async_trait]
impl flows_http::DnsResolver for BenchDns {
    async fn resolve(
        &self,
        _host: &str,
        _port: u16,
    ) -> Result<Vec<std::net::SocketAddr>, flows_http::HttpError> {
        Ok(vec![self.0])
    }
}

struct Temporal(Child);
impl Drop for Temporal {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Temporal {
    async fn start() -> (Self, String) {
        let addr = TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap()
            .local_addr()
            .unwrap();
        let child = Self(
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
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap(),
        );
        let url = Url::parse(&format!("http://{addr}")).unwrap();
        for _ in 0..200 {
            if Connection::connect(ConnectionOptions::new(url.clone()).build())
                .await
                .is_ok()
            {
                return (child, addr.to_string());
            }
            sleep(Duration::from_millis(50)).await;
        }
        panic!("temporal failed to start");
    }
}

fn tool_def(name: &str) -> Value {
    json!({
        "name": name,
        "inputSchema": {"type": "object", "properties": {}},
        "annotations": {"readOnlyHint": true, "destructiveHint": false}
    })
}

async fn mcp_rpc(
    State(counter): State<Arc<AtomicUsize>>,
    Json(req): Json<Value>,
) -> impl IntoResponse {
    counter.fetch_add(1, Ordering::Relaxed);
    let result = match req["method"].as_str() {
        Some("initialize") => json!({
            "protocolVersion": req["params"]["protocolVersion"],
            "serverInfo": {"name": "bench", "version": "1.0.0"},
            "capabilities": {"tools": {}}
        }),
        Some("notifications/initialized") => return StatusCode::ACCEPTED.into_response(),
        Some("tools/list") => json!({"tools": [tool_def("bench_read"), tool_def("bench_enrich")]}),
        Some("tools/call") => {
            json!({"content": [], "structuredContent": {"ok": true, "echo": req["params"]["arguments"]}})
        }
        _ => return StatusCode::BAD_REQUEST.into_response(),
    };
    Json(json!({"jsonrpc": "2.0", "id": req["id"], "result": result})).into_response()
}

async fn step_sink(State(counter): State<Arc<AtomicUsize>>, Json(body): Json<Value>) -> StatusCode {
    if let Some(steps) = body["steps"].as_array() {
        let ids: Vec<_> = steps
            .iter()
            .map(|s| s["node_id"].as_str().unwrap())
            .collect();
        if ids.len() == 8 {
            assert_eq!(
                ids,
                [
                    "check", "split", "sort", "top", "shape", "read1", "read2", "done"
                ]
            );
            assert!(steps.iter().all(|s| s["status"] == "succeeded"));
            assert_eq!(steps[3]["output_json"][0]["price"], 80);
            assert_eq!(steps[4]["output_json"]["summary"], "order:ord-1");
            assert_eq!(steps[6]["output_json"]["echo"]["orderId"], "ord-1");
            assert_eq!(steps[7]["run_status"], "succeeded");
        } else {
            assert!(steps.iter().all(|s| s["status"] == "succeeded"));
            assert_eq!(steps.last().unwrap()["run_status"], "succeeded");
        }
    } else {
        assert!(matches!(
            body["node_id"].as_str(),
            Some("reply" | "code1" | "code2" | "http1" | "http2" | "done")
        ));
    }
    counter.fetch_add(1, Ordering::Relaxed);
    StatusCode::OK
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

#[tokio::main]
async fn main() {
    flows_worker::init_crypto_provider();

    let connect_reqs = Arc::new(AtomicUsize::new(0));
    let mcp_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mcp_url = format!("http://{}/api/mcp", mcp_listener.local_addr().unwrap());
    tokio::spawn(
        axum::serve(
            mcp_listener,
            Router::new()
                .route("/api/mcp", post(mcp_rpc))
                .with_state(connect_reqs.clone()),
        )
        .into_future(),
    );

    let step_reqs = Arc::new(AtomicUsize::new(0));
    let ping_peers = Arc::new(std::sync::Mutex::new(std::collections::HashSet::<
        std::net::SocketAddr,
    >::new()));
    let ping_peers_route = ping_peers.clone();
    let cp_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cp_addr = cp_listener.local_addr().unwrap();
    let cp_url = format!("http://{cp_addr}");
    tokio::spawn(
        axum::serve(
            cp_listener,
            Router::new()
                .route("/internal/runs/{run_id}/steps", post(step_sink))
                .route("/internal/runs/{run_id}/steps/batch", post(step_sink))
                .route(
                    "/ping",
                    axum::routing::get(
                        move |axum::extract::ConnectInfo(peer): axum::extract::ConnectInfo<
                            std::net::SocketAddr,
                        >| {
                            let peers = ping_peers_route.clone();
                            async move {
                                peers.lock().unwrap().insert(peer);
                                Json(json!({"ok": true}))
                            }
                        },
                    ),
                )
                .with_state(step_reqs.clone())
                .into_make_service_with_connect_info::<std::net::SocketAddr>(),
        )
        .into_future(),
    );

    let pin_read = tool_digest(&tool_def("bench_read")).unwrap();
    let pin_enrich = tool_digest(&tool_def("bench_enrich")).unwrap();
    for ttl in [0, 30] {
        let connect =
            ConnectClient::with_resolver(ConnectEndpointResolver::multi_tenant(BTreeMap::from([
                (
                    ("org-bench".into(), "store-primary".into()),
                    ConnectEndpoint {
                        url: mcp_url.clone(),
                        bearer: "bench-token".into(),
                    },
                ),
            ])))
            .with_schema_cache_ttl(Duration::from_secs(ttl));
        for _ in 0..3 {
            connect
                .prepare_read(
                    "org-bench",
                    "store-primary",
                    "bench_read",
                    &pin_read,
                    json!({"id": 1}),
                )
                .await
                .unwrap()
                .invoke()
                .await
                .unwrap();
        }
        connect_reqs.store(0, Ordering::Relaxed);
        let mut latencies = Vec::with_capacity(100);
        let t0 = Instant::now();
        for i in 0..100 {
            let s = Instant::now();
            let output = connect
                .prepare_read(
                    "org-bench",
                    "store-primary",
                    "bench_read",
                    &pin_read,
                    json!({"id": i}),
                )
                .await
                .unwrap()
                .invoke()
                .await
                .unwrap();
            assert_eq!(output["echo"]["id"], i);
            latencies.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        let total = t0.elapsed();
        latencies.sort_by(f64::total_cmp);
        let reqs = connect_reqs.load(Ordering::Relaxed);
        assert_eq!(reqs, if ttl == 0 { 200 } else { 100 });
        println!(
            "B1_CONNECT_SEQ_100: ttl_sec={ttl} total_ms={:.2} mean_ms={:.2} p50_ms={:.2} p95_ms={:.2} calls_per_sec={:.1} http_reqs_per_call={:.2}",
            total.as_secs_f64() * 1000.0,
            total.as_secs_f64() * 1000.0 / 100.0,
            percentile(&latencies, 0.50),
            percentile(&latencies, 0.95),
            100.0 / total.as_secs_f64(),
            reqs as f64 / 100.0
        );
    }

    let ssrf = SsrfPolicy {
        allow_insecure_http_for_test: true,
        allowed_test_addrs: std::collections::BTreeSet::from([cp_addr]),
        ..Default::default()
    };
    let http_client = HttpClient::new(HttpClientConfig {
        ssrf,
        ..Default::default()
    })
    .unwrap()
    .with_dns_resolver(Arc::new(BenchDns(cp_addr)));
    let ping_url = format!("http://bench.example.com:{}/ping", cp_addr.port());
    for _ in 0..3 {
        let response = http_client
            .execute("org-bench", HttpRequest::new(http::Method::GET, &ping_url))
            .await
            .unwrap();
        assert_eq!(response.status, StatusCode::OK);
    }
    ping_peers.lock().unwrap().clear();
    let t0 = Instant::now();
    for _ in 0..100 {
        let response = http_client
            .execute("org-bench", HttpRequest::new(http::Method::GET, &ping_url))
            .await
            .unwrap();
        assert_eq!(response.status, StatusCode::OK);
    }
    let total = t0.elapsed();
    let tcp_conns = ping_peers.lock().unwrap().len();
    assert_eq!(tcp_conns, 1, "expected HTTP keep-alive reuse");
    println!(
        "C1_HTTP_SEQ_100: total_ms={:.2} mean_ms={:.2} reqs_per_sec={:.1} tcp_conns={tcp_conns}",
        total.as_secs_f64() * 1000.0,
        total.as_secs_f64() * 1000.0 / 100.0,
        100.0 / total.as_secs_f64(),
    );

    for (activity_timeout_sec, ttl) in [(None, 0), (Some(30), 0), (Some(30), 30)] {
        let timeout = activity_timeout_sec.unwrap_or(90);
        let (_temporal, temporal_addr) = Temporal::start().await;
        let bridge_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bridge_addr = bridge_listener.local_addr().unwrap();
        drop(bridge_listener);

        let config = WorkerConfig {
            services: WorkerServices {
                connect_schema_cache_ttl: Some(Duration::from_secs(ttl)),
                http_client: http_client.clone(),
                ..WorkerServices::default()
            },
            temporal_address: temporal_addr,
            namespace: "default".into(),
            task_queue: "bench-flows".into(),
            bind: bridge_addr,
            bridge_secret: "bench-bridge-secret".into(),
            control_plane_url: cp_url.clone(),
            internal_secret: "bench-internal-secret".into(),
            connect_url: String::new(),
            connect_token: String::new(),
            connect_resolver: Some(ConnectEndpointResolver::multi_tenant(BTreeMap::from([(
                ("org-bench".into(), "store-primary".into()),
                ConnectEndpoint {
                    url: mcp_url.clone(),
                    bearer: "bench-token".into(),
                },
            )]))),
            ledger_url: cp_url.clone(),
            ledger_token: "bench-ledger-token".into(),
            poll_interval_sec: None,
            activity_timeout_sec,
        };
        let worker = start_worker_and_bridge(config).await.unwrap();
        let reqwest_client = reqwest::Client::new();

        let flow_def = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "bench-8-step",
            "title": "Bench 8 step",
            "tenant": {"connectProfileSlug": "store-primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [
                {"id": "check", "type": "branch", "condition": {"op": "gt", "path": "trigger.total", "value": 100}},
                {"id": "split", "type": "split_out", "input": {"$expr": "trigger"}, "path": "items"},
                {"id": "sort", "type": "sort", "items": {"$expr": "steps.split.output"}, "field": "price", "direction": "desc"},
                {"id": "top", "type": "limit", "items": {"$expr": "steps.sort.output"}, "limit": 3},
                {"id": "shape", "type": "transform", "input": {"items": {"$expr": "steps.top.output"}}, "fields": {"orderId": {"$expr": "trigger.orderId"}, "summary": {"$expr": "concat('order:', trigger.orderId)"}}},
                {"id": "read1", "type": "connect_tool", "tool": "bench_read", "schemaHash": pin_read, "sideEffects": "none", "args": {"orderId": {"$expr": "trigger.orderId"}}},
                {"id": "read2", "type": "connect_tool", "tool": "bench_enrich", "schemaHash": pin_enrich, "sideEffects": "none", "args": {"orderId": {"$expr": "trigger.orderId"}}},
                {"id": "done", "type": "noop"}
            ],
            "edges": [
                {"from": "start", "port": "out", "to": "check"},
                {"from": "check", "port": "true", "to": "split"},
                {"from": "check", "port": "false", "to": "done"},
                {"from": "split", "port": "out", "to": "sort"},
                {"from": "sort", "port": "out", "to": "top"},
                {"from": "top", "port": "out", "to": "shape"},
                {"from": "shape", "port": "out", "to": "read1"},
                {"from": "read1", "port": "out", "to": "read2"},
                {"from": "read2", "port": "out", "to": "done"}
            ]
        });
        let r = flows_kernel::validate_flow_value(&flow_def);
        assert!(r.valid, "{r:?}");

        let event = json!({
            "orderId": "ord-1",
            "total": 500,
            "items": [
                {"sku": "A", "price": 10},
                {"sku": "B", "price": 50},
                {"sku": "C", "price": 30},
                {"sku": "D", "price": 80},
                {"sku": "E", "price": 20}
            ]
        });

        let run_one = |wf_id: String, def: Value, ev: Value| {
            let client = reqwest_client.clone();
            let addr = worker.addr;
            let wf_client = worker.client.clone();
            async move {
                let body = serde_json::to_vec(&json!({
                    "workflowId": wf_id, "orgId": "org-bench", "flowSlug": def["slug"],
                    "flowVersionId": "v1", "runRecordId": wf_id, "definition": def, "event": ev
                }))
                .unwrap();
                let sig = sign_internal_request(
                    "bench-bridge-secret",
                    "POST",
                    "/workflows/start",
                    &body,
                    unix_secs_now(),
                );
                client
                    .post(format!("http://{addr}/workflows/start"))
                    .header("x-archway-internal-signature", sig)
                    .header("x-archway-org-id", "org-bench")
                    .header("content-type", "application/json")
                    .body(body)
                    .send()
                    .await
                    .unwrap()
                    .error_for_status()
                    .unwrap();
                let handle = wf_client.get_workflow_handle::<FlowRun>(&wf_id);
                let res = handle.get_result(Default::default()).await.unwrap();
                assert_eq!(res["status"], "succeeded");
                let events = handle
                    .fetch_history(Default::default())
                    .into_events()
                    .await
                    .unwrap();
                let remote = events
                    .iter()
                    .filter(|event| {
                        matches!(
                            event.attributes,
                            Some(Attributes::ActivityTaskScheduledEventAttributes(_))
                        )
                    })
                    .count();
                assert_eq!(
                    remote,
                    if activity_timeout_sec.is_some_and(|s| s > 30) {
                        2
                    } else {
                        0
                    }
                );
                events.len()
            }
        };

        for i in 0..2 {
            run_one(format!("warm-{i}"), flow_def.clone(), event.clone()).await;
        }

        step_reqs.store(0, Ordering::Relaxed);
        connect_reqs.store(0, Ordering::Relaxed);
        let mut flow_lat = Vec::with_capacity(20);
        let mut hist_events = 0usize;
        let t0 = Instant::now();
        for i in 0..20 {
            let s = Instant::now();
            hist_events = run_one(format!("seq-{i}"), flow_def.clone(), event.clone()).await;
            flow_lat.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        let total = t0.elapsed();
        flow_lat.sort_by(f64::total_cmp);
        println!(
            "A1_E2E_8STEP_SEQ_20: timeout_sec={timeout} ttl_sec={ttl} total_ms={:.2} mean_ms={:.2} p50_ms={:.2} p95_ms={:.2} flows_per_sec={:.1} history_events={} step_http_per_flow={:.1} connect_http_per_flow={:.1}",
            total.as_secs_f64() * 1000.0,
            total.as_secs_f64() * 1000.0 / 20.0,
            percentile(&flow_lat, 0.50),
            percentile(&flow_lat, 0.95),
            20.0 / total.as_secs_f64(),
            hist_events,
            step_reqs.load(Ordering::Relaxed) as f64 / 20.0,
            connect_reqs.load(Ordering::Relaxed) as f64 / 20.0,
        );

        assert_eq!(step_reqs.load(Ordering::Relaxed), 20);
        assert_eq!(
            connect_reqs.load(Ordering::Relaxed),
            if ttl == 0 { 80 } else { 40 }
        );
        if ttl != 0 {
            worker.shutdown().await.unwrap();
            continue;
        }

        step_reqs.store(0, Ordering::Relaxed);
        let t0 = Instant::now();
        let futs: Vec<_> = (0..20)
            .map(|i| run_one(format!("conc-{i}"), flow_def.clone(), event.clone()))
            .collect();
        futures::future::join_all(futs).await;
        let total = t0.elapsed();
        println!(
            "A2_E2E_8STEP_CONC_20: timeout_sec={timeout} total_ms={:.2} flows_per_sec={:.1} step_http_total={}",
            total.as_secs_f64() * 1000.0,
            20.0 / total.as_secs_f64(),
            step_reqs.load(Ordering::Relaxed),
        );

        assert_eq!(step_reqs.load(Ordering::Relaxed), 20);
        if activity_timeout_sec.is_none() {
            let code_def = json!({
                "schema": "archway.flows.definition.v1",
                "slug": "bench-code-2step",
                "title": "Bench Code 2 step",
                "tenant": {"connectProfileSlug": "store-primary"},
                "trigger": {"id": "start", "type": "manual"},
                "nodes": [
                    {"id": "code1", "type": "code", "transformSpec": {"IntArithmetic": {"op": "Add", "operand": 10}}, "input": {"$expr": "trigger.n"}},
                    {"id": "code2", "type": "code", "transformSpec": {"IntArithmetic": {"op": "Mul", "operand": 2}}, "input": {"$expr": "steps.code1.output"}}
                ],
                "edges": [
                    {"from": "start", "port": "out", "to": "code1"},
                    {"from": "code1", "port": "out", "to": "code2"}
                ]
            });
            assert!(flows_kernel::validate_flow_value(&code_def).valid);
            for i in 0..2 {
                run_one(format!("code-warm-{i}"), code_def.clone(), json!({"n": i})).await;
            }
            let mut code_lat = Vec::with_capacity(20);
            let mut code_hist = 0usize;
            let t0 = Instant::now();
            for i in 0..20 {
                let s = Instant::now();
                code_hist =
                    run_one(format!("code-seq-{i}"), code_def.clone(), json!({"n": i})).await;
                code_lat.push(s.elapsed().as_secs_f64() * 1000.0);
            }
            let total = t0.elapsed();
            code_lat.sort_by(f64::total_cmp);
            println!(
                "D1_CODE_E2E_SEQ_20: total_ms={:.2} mean_ms={:.2} p50_ms={:.2} p95_ms={:.2} flows_per_sec={:.1} history_events={code_hist}",
                total.as_secs_f64() * 1000.0,
                total.as_secs_f64() * 1000.0 / 20.0,
                percentile(&code_lat, 0.50),
                percentile(&code_lat, 0.95),
                20.0 / total.as_secs_f64(),
            );

            let http_def = json!({
                "schema": "archway.flows.definition.v1",
                "slug": "bench-http-read-2step",
                "title": "Bench HTTP Read 2 step",
                "tenant": {"connectProfileSlug": "store-primary"},
                "trigger": {"id": "start", "type": "manual"},
                "nodes": [
                    {"id": "http1", "type": "http_request", "method": "GET", "url": ping_url, "sideEffects": "none"},
                    {"id": "http2", "type": "http_request", "method": "GET", "url": ping_url, "sideEffects": "none"}
                ],
                "edges": [
                    {"from": "start", "port": "out", "to": "http1"},
                    {"from": "http1", "port": "out", "to": "http2"}
                ]
            });
            assert!(flows_kernel::validate_flow_value(&http_def).valid);
            for i in 0..2 {
                run_one(format!("http-warm-{i}"), http_def.clone(), json!({})).await;
            }
            let mut http_lat = Vec::with_capacity(20);
            let mut http_hist = 0usize;
            let t0 = Instant::now();
            for i in 0..20 {
                let s = Instant::now();
                http_hist = run_one(format!("http-seq-{i}"), http_def.clone(), json!({})).await;
                http_lat.push(s.elapsed().as_secs_f64() * 1000.0);
            }
            let total = t0.elapsed();
            http_lat.sort_by(f64::total_cmp);
            println!(
                "D2_HTTP_READ_E2E_SEQ_20: total_ms={:.2} mean_ms={:.2} p50_ms={:.2} p95_ms={:.2} flows_per_sec={:.1} history_events={http_hist}",
                total.as_secs_f64() * 1000.0,
                total.as_secs_f64() * 1000.0 / 20.0,
                percentile(&http_lat, 0.50),
                percentile(&http_lat, 0.95),
                20.0 / total.as_secs_f64(),
            );

            worker.shutdown().await.unwrap();
            continue;
        }

        let sync_def = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "bench-sync-webhook",
            "title": "Bench Sync Webhook",
            "tenant": {"connectProfileSlug": "store-primary"},
            "trigger": {"id": "start", "type": "webhook"},
            "nodes": [
                {"id": "reply", "type": "respond_to_webhook", "status": 200, "body": {"ok": true, "id": {"$expr": "trigger.id"}}}
            ],
            "edges": [
                {"from": "start", "port": "out", "to": "reply"}
            ]
        });
        let r = flows_kernel::validate_flow_value(&sync_def);
        assert!(r.valid, "{r:?}");
        let mut sync_lat = Vec::with_capacity(20);
        let t0 = Instant::now();
        for i in 0..20 {
            let s = Instant::now();
            let wf_id = format!("sync-{i}");
            let body = serde_json::to_vec(&json!({
            "workflowId": wf_id, "orgId": "org-bench", "flowSlug": "bench-sync-webhook",
            "flowVersionId": "v1", "runRecordId": wf_id, "definition": sync_def, "event": {"id": i}
        })).unwrap();
            let sig = sign_internal_request(
                "bench-bridge-secret",
                "POST",
                "/workflows/start-sync",
                &body,
                unix_secs_now(),
            );
            let resp: Value = reqwest_client
                .post(format!("http://{}/workflows/start-sync", worker.addr))
                .header("x-archway-internal-signature", sig)
                .header("x-archway-org-id", "org-bench")
                .header("content-type", "application/json")
                .body(body)
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(resp["response"]["status"], 200);
            sync_lat.push(s.elapsed().as_secs_f64() * 1000.0);
        }
        let total = t0.elapsed();
        sync_lat.sort_by(f64::total_cmp);
        println!(
            "E1_SYNC_WEBHOOK_SEQ_20: total_ms={:.2} mean_ms={:.2} p50_ms={:.2} p95_ms={:.2}",
            total.as_secs_f64() * 1000.0,
            total.as_secs_f64() * 1000.0 / 20.0,
            percentile(&sync_lat, 0.50),
            percentile(&sync_lat, 0.95),
        );

        worker.shutdown().await.unwrap();
    }
}
