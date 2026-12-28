use std::{
    collections::BTreeMap,
    process::{Child, Command},
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Router,
    body::Bytes,
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode},
    routing::post,
};
use flows_kernel::validate_flow;
use flows_worker::{
    bridge::{WorkerConfig, WorkerHandle, WorkerServices, start_worker_and_bridge},
    control_plane::{sign_internal_request, unix_secs_now, verify_internal_signature},
    workflow::{ConnectionsEventSignal, FlowBatchChild, FlowRun},
};
use serde_json::{Value, json};
use temporalio_client::{
    Client, ClientOptions, Connection, ConnectionOptions, Url, WorkflowHandle,
};
use temporalio_common::protos::temporal::api::history::v1::history_event::Attributes;
use temporalio_sdk::workflow_replayer::{ReplayHistory, WorkflowReplayer, WorkflowReplayerOptions};
use tokio::{
    net::TcpListener,
    task::JoinHandle,
    time::{sleep, timeout},
};

use crate::{
    connect::{self, Connect},
    ledger::Ledger,
};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
pub const ORG: &str = "wave-test";
pub const BRIDGE: &str = "loopback-bridge";
const LEDGER_TOKEN: &str = "loopback-ledger";
const INTERNAL: &str = "loopback-control-plane";
const DEADLINE: Duration = Duration::from_secs(20);
type Records = Arc<Mutex<Vec<Value>>>;

struct Temporal(Child);

impl Drop for Temporal {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

impl Temporal {
    async fn start() -> Result<(Self, String)> {
        let output = Command::new("temporal").arg("--version").output()?;
        assert!(
            output.status.success(),
            "temporal --version failed: {output:?}"
        );
        let version = String::from_utf8(output.stdout)?;
        assert!(version.contains("Server 1."), "{version}");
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
                    return Result::Ok(());
                }
                sleep(Duration::from_millis(50)).await;
            }
        })
        .await??;
        Ok((server, addr.to_string()))
    }
}

async fn record_step(
    State(records): State<Records>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> StatusCode {
    let signature = headers["x-archway-internal-signature"].to_str().unwrap();
    assert!(verify_internal_signature(
        INTERNAL,
        "POST",
        uri.path(),
        &body,
        signature,
        unix_secs_now()
    ));
    assert_eq!(headers["x-archway-org-id"], ORG);
    let record: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(record["org_id"], ORG);
    for key in ["status", "run_status"] {
        assert!(
            matches!(
                record[key].as_str(),
                Some(
                    "pending"
                        | "running"
                        | "waiting"
                        | "waiting_approval"
                        | "succeeded"
                        | "failed"
                        | "cancelled"
                        | "skipped"
                )
            ),
            "{record}"
        );
    }
    let mut rows = records.lock().unwrap();
    rows.retain(|r| {
        !(r["run_id"] == record["run_id"]
            && r["node_id"] == record["node_id"]
            && r["status"] == "waiting")
    });
    rows.push(record);
    StatusCode::OK
}

pub struct Run {
    pub output: Value,
    pub history: ReplayHistory,
    pub records: Vec<Value>,
}

impl Run {
    pub fn local_activities(&self) -> Result<Vec<Value>> {
        let mut local = Vec::new();
        for event in self.history.events() {
            match &event.attributes {
                Some(Attributes::ActivityTaskScheduledEventAttributes(_)) => {
                    panic!("unexpected remote activity")
                }
                Some(Attributes::MarkerRecordedEventAttributes(marker))
                    if marker.marker_name == "core_local_activity" =>
                {
                    assert!(!marker.details.contains_key("input"));
                    let data = &marker.details["data"].payloads[0].data;
                    local.push(serde_json::from_slice::<Value>(data)?["activity_type"].clone());
                }
                _ => (),
            }
        }
        Ok(local)
    }

    pub fn step(&self, id: &str) -> &Value {
        self.records
            .iter()
            .find(|r| r["node_id"] == id)
            .unwrap_or_else(|| panic!("missing step {id}: {:?}", self.records))
    }
}

pub struct Harness {
    pub worker: WorkerHandle,
    config: WorkerConfig,
    pub connect: Connect,
    pub pins: BTreeMap<String, String>,
    pub replay: WorkflowReplayer,
    http: reqwest::Client,
    pub records: Records,
    pub ledger: Ledger,
    control_plane: JoinHandle<()>,
    _temporal: Temporal,
}

impl Harness {
    pub async fn new() -> Result<Self> {
        Self::with_services(WorkerServices::default()).await
    }

    pub async fn with_services(services: WorkerServices) -> Result<Self> {
        flows_worker::init_crypto_provider();
        let (temporal, temporal_address) = Temporal::start().await?;
        let connect = Connect::start(ORG).await;
        let pins = connect.pins().await;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let records = Records::default();
        let ledger = Ledger::new(ORG, LEDGER_TOKEN);
        let router = Router::new()
            .route("/internal/runs/{run}/steps", post(record_step))
            .with_state(records.clone())
            .merge(ledger.router());
        let control_plane =
            tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        let config = WorkerConfig {
            services,
            temporal_address,
            namespace: "default".into(),
            task_queue: "wave-1-1".into(),
            bind: "127.0.0.1:0".parse()?,
            bridge_secret: BRIDGE.into(),
            control_plane_url: url.clone(),
            internal_secret: INTERNAL.into(),
            connect_url: connect.url.clone(),
            connect_token: connect::BEARER.into(),
            connect_resolver: None,
            ledger_url: url,
            ledger_token: LEDGER_TOKEN.into(),
            poll_interval_sec: None,
            activity_timeout_sec: Some(2),
        };
        let worker = start_worker_and_bridge(config.clone()).await?;
        let replay = WorkflowReplayer::new(
            WorkflowReplayerOptions::new()
                .register_workflow::<FlowRun>()?
                .register_workflow::<flows_worker::workflow::FlowRunV2>()?
                .register_workflow::<FlowBatchChild>()?
                .register_workflow::<flows_worker::workflow::FlowBatchChildV2>()?
                .build(),
        )?;
        Ok(Self {
            worker,
            config,
            connect,
            pins,
            replay,
            http: reqwest::Client::builder().timeout(DEADLINE).build()?,
            records,
            ledger,
            control_plane,
            _temporal: temporal,
        })
    }

    pub async fn restart_worker(mut self, services: WorkerServices) -> Result<Self> {
        self.worker.shutdown().await?;
        self.config.services = services;
        self.worker = start_worker_and_bridge(self.config.clone()).await?;
        Ok(self)
    }

    pub async fn crash_during_write(
        mut self,
        id: &str,
        signal: ConnectionsEventSignal,
        tool: &str,
    ) -> Result<Self> {
        self.worker.shutdown().await?;
        let c = &self.config;
        let url = Url::parse(&format!("http://{}", c.temporal_address))?;
        let client = Client::connect(
            ConnectionOptions::new(url).build(),
            ClientOptions::new(c.namespace.clone()).build(),
        )
        .await?;
        let (received, reply) = self.connect.pause_next(tool);
        client
            .get_workflow_handle::<FlowRun>(id)
            .signal(FlowRun::connections_event, signal, Default::default())
            .await?;
        let mut child = Command::new(env!("CARGO_BIN_EXE_flows-worker"))
            .env_clear()
            .env("RUST_LOG", "warn")
            .env("TEMPORAL_ADDRESS", &c.temporal_address)
            .env("TEMPORAL_TASK_QUEUE", &c.task_queue)
            .env("ARCHWAY_FLOWS_BRIDGE_BIND", "127.0.0.1:0")
            .env("ARCHWAY_FLOWS_INTERNAL_SECRET", &c.internal_secret)
            .env("ARCHWAY_FLOWS_API_URL", &c.control_plane_url)
            .env("ARCHWAY_FLOWS_SINGLE_TENANT_DEV", "1")
            .env("ARCHWAY_FLOWS_ALLOW_IN_MEMORY_BLOBS", "1")
            .env("ARCHWAY_CONNECT_URL", &c.connect_url)
            .env("ARCHWAY_CONNECT_TOKEN", &c.connect_token)
            .env("ACTION_LEDGER_URL", &c.ledger_url)
            .env("ACTION_LEDGER_API_KEY", &c.ledger_token)
            .spawn()?;
        let receipt = timeout(DEADLINE, received).await;
        let stopped = child.kill();
        let exit = child.wait()?;
        stopped?;
        receipt??;
        assert!(!exit.success());
        drop(reply);
        self.worker = start_worker_and_bridge(c.clone()).await?;
        Ok(self)
    }

    pub async fn shutdown(self) -> Result<()> {
        self.worker.shutdown().await?;
        self.control_plane.abort();
        Ok(())
    }

    pub fn handle(&self, id: &str) -> WorkflowHandle<Client, FlowRun> {
        self.worker.client.get_workflow_handle::<FlowRun>(id)
    }

    pub fn signed(&self, path: &str, body: Value) -> reqwest::RequestBuilder {
        let bytes = body.to_string();
        let signature =
            sign_internal_request(BRIDGE, "POST", path, bytes.as_bytes(), unix_secs_now());
        self.http
            .post(format!("http://{}{path}", self.worker.addr))
            .header("x-archway-internal-signature", signature)
            .body(bytes)
    }

    pub async fn start(&self, id: &str, flow: Value, event: Value, subflows: Value) -> Result<()> {
        let report = validate_flow(&serde_json::from_value(flow.clone())?);
        assert!(
            report.valid && report.warnings.is_empty(),
            "{id}: {report:?}"
        );
        self.signed(
            "/workflows/start",
            json!({
                "workflowId":id, "orgId":ORG, "flowSlug":flow["slug"],
                "flowVersionId":"v1", "runRecordId":id, "definition":flow,
                "event":event, "subflows":subflows,
            }),
        )
        .send()
        .await?
        .error_for_status()?;
        Ok(())
    }

    pub async fn finish(&self, id: &str) -> Result<Run> {
        let handle = self.handle(id);
        let mut result = timeout(DEADLINE, handle.get_result(Default::default()))
            .await
            .map_err(|_| format!("{id} did not finish"))?
            .map_err(|e| format!("{id} failed: {e:?}"))?;
        assert_eq!(result["status"], "succeeded", "{id}");
        let replay = self
            .replay
            .replay_workflows([handle.fetch_history(Default::default())])
            .await?
            .pop()
            .unwrap();
        if let Some(error) = replay.replay_failure {
            return Err(format!("{id} replay: {error}").into());
        }
        let records = self
            .records
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r["run_id"] == id)
            .cloned()
            .collect::<Vec<_>>();
        if !id.contains(':') {
            assert_eq!(records.last().unwrap()["run_status"], "succeeded", "{id}");
            for record in &records[..records.len() - 1] {
                assert!(
                    matches!(
                        record["run_status"].as_str(),
                        Some("running" | "waiting_approval")
                    ) && (record["run_status"] == "running"
                        || record["status"] == "waiting_approval"),
                    "{id}: {record}"
                );
            }
        }
        Ok(Run {
            output: result["output"].take(),
            history: replay.history,
            records,
        })
    }

    pub async fn run(&self, id: &str, flow: Value, event: Value) -> Result<Run> {
        self.start(id, flow, event, json!({})).await?;
        self.finish(id).await
    }
}
