use std::{net::SocketAddr, thread};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{OriginalUri, Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use temporalio_client::{
    Client, ClientOptions, Connection, ConnectionOptions, Url, WorkflowIdConflictPolicy,
    WorkflowIdReusePolicy, WorkflowStartOptions, errors::WorkflowStartError,
};
use temporalio_sdk::{Runtime, Worker, WorkerOptions};
use tokio::{net::TcpListener, sync::oneshot, task::LocalSet};

use crate::{
    activities::FlowActivities,
    connect::ConnectClient,
    control_plane::{ControlPlaneClient, unix_secs_now, verify_internal_signature},
    ledger::ActionLedgerClient,
    workflow::{FlowRun, FlowRunInput, LedgerDecisionSignal},
};

type Error = Box<dyn std::error::Error + Send + Sync>;
type Response = Result<Json<Value>, StatusCode>;

#[derive(Clone)]
pub struct WorkerConfig {
    pub temporal_address: String,
    pub namespace: String,
    pub task_queue: String,
    pub bind: SocketAddr,
    pub bridge_secret: String,
    pub control_plane_url: String,
    pub internal_secret: String,
    pub connect_url: String,
    pub connect_token: String,
    pub ledger_url: String,
    pub ledger_token: String,
    pub poll_interval_sec: Option<u64>,
}

#[derive(Clone)]
struct Bridge {
    client: Client,
    task_queue: String,
    secret: String,
    poll_interval_sec: Option<u64>,
}

impl Bridge {
    fn decode<T: DeserializeOwned>(
        &self,
        path: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<T, StatusCode> {
        let signature = headers
            .get("x-archway-internal-signature")
            .and_then(|h| h.to_str().ok())
            .ok_or(StatusCode::UNAUTHORIZED)?;
        if !verify_internal_signature(&self.secret, "POST", path, body, signature, unix_secs_now())
        {
            return Err(StatusCode::UNAUTHORIZED);
        }
        serde_json::from_slice(body).map_err(|_| StatusCode::BAD_REQUEST)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartRequest {
    workflow_id: String,
    org_id: String,
    flow_slug: String,
    flow_version_id: String,
    run_record_id: String,
    definition: Value,
    event: Value,
}

async fn start(
    State(bridge): State<Bridge>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let req: StartRequest = bridge.decode(uri.path(), &headers, &body)?;
    if [
        &req.workflow_id,
        &req.org_id,
        &req.flow_slug,
        &req.flow_version_id,
        &req.run_record_id,
    ]
    .iter()
    .any(|s| s.trim().is_empty())
        || !req.definition.is_object()
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let input = FlowRunInput {
        org_id: req.org_id,
        flow_slug: req.flow_slug,
        flow_version_id: req.flow_version_id,
        run_record_id: req.run_record_id,
        definition: req.definition,
        trigger_event: req.event,
        poll_interval_sec: bridge.poll_interval_sec,
    };
    let opts = WorkflowStartOptions::new(&bridge.task_queue, &req.workflow_id)
        .id_reuse_policy(WorkflowIdReusePolicy::RejectDuplicate)
        .id_conflict_policy(WorkflowIdConflictPolicy::Fail)
        .build();
    let (run_id, duplicate) = match bridge
        .client
        .start_workflow(FlowRun::run, input, opts)
        .await
    {
        Ok(handle) => (handle.run_id().map(str::to_owned), false),
        Err(WorkflowStartError::AlreadyStarted { run_id, .. }) => (run_id, true),
        Err(_) => return Err(StatusCode::BAD_GATEWAY),
    };
    let run_id = match run_id.filter(|s| !s.is_empty()) {
        Some(id) => id,
        None => bridge
            .client
            .get_workflow_handle::<FlowRun>(&req.workflow_id)
            .describe(Default::default())
            .await
            .map_err(|_| StatusCode::BAD_GATEWAY)?
            .run_id()
            .to_owned(),
    };
    Ok(Json(
        json!({"workflowId":req.workflow_id,"runId":run_id,"alreadyExists":duplicate}),
    ))
}

async fn decision(
    State(bridge): State<Bridge>,
    Path(workflow_id): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let signal: LedgerDecisionSignal = bridge.decode(uri.path(), &headers, &body)?;
    if signal.action_id.is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    bridge
        .client
        .get_workflow_handle::<FlowRun>(workflow_id)
        .signal(FlowRun::ledger_decision, signal, Default::default())
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    Ok(Json(json!({"ok":true})))
}

pub struct WorkerHandle {
    pub addr: SocketAddr,
    pub client: Client,
    stop: oneshot::Sender<()>,
    thread: thread::JoinHandle<Result<(), Error>>,
}

impl WorkerHandle {
    pub async fn stopped(&mut self) {
        self.stop.closed().await;
    }

    pub async fn shutdown(self) -> Result<(), Error> {
        let _ = self.stop.send(());
        join(self.thread).await
    }
}

async fn join(thread: thread::JoinHandle<Result<(), Error>>) -> Result<(), Error> {
    tokio::task::spawn_blocking(move || thread.join())
        .await?
        .map_err(|_| "worker thread panicked")?
}

pub async fn start_worker_and_bridge(config: WorkerConfig) -> Result<WorkerHandle, Error> {
    crate::init_crypto_provider();
    let (ready, started) = oneshot::channel();
    let (stop, shutdown) = oneshot::channel();
    let thread = thread::Builder::new()
        .name("flows-worker".into())
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()?;
            LocalSet::new().block_on(&runtime, run(config, ready, shutdown))
        })?;
    match started.await {
        Ok((addr, client)) => Ok(WorkerHandle {
            addr,
            client,
            stop,
            thread,
        }),
        Err(_) => {
            join(thread).await?;
            Err("worker stopped during startup".into())
        }
    }
}

async fn run(
    config: WorkerConfig,
    ready: oneshot::Sender<(SocketAddr, Client)>,
    shutdown: oneshot::Receiver<()>,
) -> Result<(), Error> {
    if config.bridge_secret.is_empty()
        || config.internal_secret.is_empty()
        || config.connect_token.is_empty()
        || config.ledger_token.is_empty()
    {
        return Err("missing worker authentication settings".into());
    }
    let address = if config.temporal_address.contains("://") {
        config.temporal_address
    } else {
        format!("http://{}", config.temporal_address)
    };
    let runtime = Runtime::from_current_tokio(Default::default())?;
    let connection =
        Connection::connect(ConnectionOptions::new(Url::parse(&address)?).build()).await?;
    let client = Client::new(connection, ClientOptions::new(config.namespace).build())?;
    let activities = FlowActivities {
        connect: ConnectClient::new(&config.connect_url, &config.connect_token),
        ledger: ActionLedgerClient::new(&config.ledger_url, &config.ledger_token)?,
        control_plane: ControlPlaneClient::new(&config.control_plane_url, &config.internal_secret)?,
    };
    let options = WorkerOptions::new(&config.task_queue)
        .register_workflow::<FlowRun>()?
        .register_activities(activities)
        .build();
    let mut worker = Worker::new(&runtime, client.clone(), options)?;
    let bridge = Bridge {
        client: client.clone(),
        task_queue: config.task_queue,
        secret: config.bridge_secret,
        poll_interval_sec: config.poll_interval_sec,
    };
    let router = Router::new()
        .route("/healthz", get(async || Json(json!({"ok":true}))))
        .route("/workflows/start", post(start))
        .route("/workflows/{workflow_id}/signal/decision", post(decision))
        .with_state(bridge);
    let listener = TcpListener::bind(config.bind).await?;
    let addr = listener.local_addr()?;
    let (close, closed) = oneshot::channel();
    let server = axum::serve(listener, router)
        .with_graceful_shutdown(async {
            let _ = closed.await;
        })
        .into_future();
    let drain = worker.shutdown_handle();
    let work = worker.run();
    tokio::pin!(server, work);
    let _ = ready.send((addr, client));
    tokio::select! {
        _ = shutdown => {
            let _ = close.send(());
            drain();
            let (http,worker) = tokio::join!(server, work);
            http?;
            worker?;
        }
        exit = &mut work => {
            let _ = close.send(());
            server.await?;
            exit?;
            return Err("worker exited unexpectedly".into());
        }
        exit = &mut server => {
            drain();
            work.await?;
            exit?;
            return Err("bridge exited unexpectedly".into());
        }
    }
    Ok(())
}
