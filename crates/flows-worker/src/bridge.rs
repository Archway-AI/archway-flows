mod cli;
mod schedules;

pub use cli::{
    CliRunnerActivities, CliRunnerWorkerConfig, CliRunnerWorkerHandle, register_cli_runner_worker,
    start_cli_runner_worker,
};

use std::{collections::BTreeMap, net::SocketAddr, sync::Arc, thread, time::Duration};

use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, OriginalUri, Path, State},
    http::{HeaderMap, StatusCode},
    routing::{delete, get, post},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use temporalio_client::{
    Client, ClientOptions, Connection, ConnectionOptions, Url, WorkflowCancelOptions,
    WorkflowHandle, WorkflowIdConflictPolicy, WorkflowIdReusePolicy, WorkflowStartOptions,
    errors::{ClientConnectError, WorkflowStartError},
};
use temporalio_sdk::{Runtime, Worker, WorkerOptions};
use tokio::{net::TcpListener, sync::oneshot, task::LocalSet};

pub use crate::activities::WorkerServices;
use crate::{
    activities::FlowActivities,
    connect::{ConnectClient, ConnectEndpoint, ConnectEndpointResolver, ConnectError},
    control_plane::{ControlPlaneClient, unix_secs_now, verify_internal_signature},
    ledger::ActionLedgerClient,
    secrets::CompositeSecretResolver,
    workflow::{
        ConnectionsEventSignal, ConsentWithdrawalSignal, FlowBatchChild, FlowPollTick, FlowRun,
        FlowRunInput, LedgerDecisionSignal, ReplaySeed, WebhookResponse, WebhookWaiterGuard,
        register_webhook_waiter,
    },
};

type Error = Box<dyn std::error::Error + Send + Sync>;
// Use Temporal's Send run marker for HTTP handlers. The workflow state owns a local cancellation token.
type RunMarker = <FlowRun as temporalio_workflow::common::HasWorkflowDefinition>::Run;
#[derive(Debug)]
struct BridgeErr {
    status: StatusCode,
    started_header: Option<(&'static str, &'static str)>,
    output_rejected: bool,
}

impl PartialEq<StatusCode> for BridgeErr {
    fn eq(&self, other: &StatusCode) -> bool {
        self.status == *other
    }
}

impl From<StatusCode> for BridgeErr {
    fn from(status: StatusCode) -> Self {
        Self {
            status,
            started_header: None,
            output_rejected: false,
        }
    }
}

impl axum::response::IntoResponse for BridgeErr {
    fn into_response(self) -> axum::response::Response {
        match (self.started_header, self.output_rejected) {
            (Some(header), true) => {
                (self.status, [header, ("x-archway-output-rejected", "1")]).into_response()
            }
            (Some(header), false) => (self.status, [header]).into_response(),
            (None, true) => (self.status, [("x-archway-output-rejected", "1")]).into_response(),
            (None, false) => self.status.into_response(),
        }
    }
}

type Response = Result<Json<Value>, StatusCode>;
type StartResponse = Result<Json<Value>, BridgeErr>;

fn status_err(status: StatusCode) -> BridgeErr {
    BridgeErr::from(status)
}

fn status_err_with_header(
    status: StatusCode,
    header_name: &'static str,
    header_value: &'static str,
) -> BridgeErr {
    BridgeErr {
        status,
        started_header: Some((header_name, header_value)),
        output_rejected: false,
    }
}

#[derive(Clone)]
pub struct WorkerConfig {
    pub services: WorkerServices,
    pub temporal_address: String,
    pub namespace: String,
    pub task_queue: String,
    pub bind: SocketAddr,
    pub bridge_secret: String,
    pub control_plane_url: String,
    pub internal_secret: String,
    pub connect_url: String,
    pub connect_token: String,
    pub connect_resolver: Option<ConnectEndpointResolver>,
    pub ledger_url: String,
    pub ledger_token: String,
    pub poll_interval_sec: Option<u64>,
    pub activity_timeout_sec: Option<u64>,
}

#[derive(Clone)]
struct Bridge {
    connect_resolver: Arc<ConnectEndpointResolver>,
    agent_task_queue: Option<String>,
    org_runner_queues: BTreeMap<String, String>,
    client: Client,
    connect: ConnectClient,
    task_queue: String,
    secret: String,
    poll_interval_sec: Option<u64>,
    activity_timeout_sec: Option<u64>,
}

impl Bridge {
    pub(super) fn v2_task_queue(&self) -> String {
        format!("{}:v2", self.task_queue)
    }

    fn runner_queues(&self, org: &str) -> BTreeMap<String, String> {
        self.org_runner_queues
            .get_key_value(org)
            .map(|(id, queue)| (id.clone(), queue.clone()))
            .into_iter()
            .collect()
    }

    fn verify(
        &self,
        method: &str,
        path: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<(), StatusCode> {
        let signature = headers
            .get("x-archway-internal-signature")
            .and_then(|h| h.to_str().ok())
            .ok_or(StatusCode::UNAUTHORIZED)?;
        if !verify_internal_signature(&self.secret, method, path, body, signature, unix_secs_now())
        {
            return Err(StatusCode::UNAUTHORIZED);
        }
        Ok(())
    }

    fn decode<T: DeserializeOwned>(
        &self,
        path: &str,
        headers: &HeaderMap,
        body: &[u8],
    ) -> Result<T, StatusCode> {
        self.verify("POST", path, headers, body)?;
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
    #[serde(default)]
    person_key: Option<String>,
    #[serde(default)]
    cancel_on_withdrawal: Option<bool>,
    #[serde(default)]
    replay: Option<ReplaySeed>,
    #[serde(default)]
    subflows: BTreeMap<String, Value>,
    #[serde(default)]
    strict_http_v1: Option<bool>,
}

async fn start(
    State(bridge): State<Bridge>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> StartResponse {
    let req: StartRequest = bridge.decode(uri.path(), &headers, &body)?;
    start_workflow(&bridge, &headers, req, None, false).await
}

async fn start_v2(
    State(bridge): State<Bridge>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> StartResponse {
    let req: StartRequest = bridge.decode(uri.path(), &headers, &body)?;
    start_workflow(&bridge, &headers, req, None, true).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncRequest {
    #[serde(flatten)]
    start: StartRequest,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

async fn start_sync(
    State(bridge): State<Bridge>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> StartResponse {
    let req: SyncRequest = bridge.decode(uri.path(), &headers, &body)?;
    let timeout_ms = req.timeout_ms.unwrap_or(10_000).min(30_000);
    if timeout_ms == 0 {
        return Err(status_err_with_header(
            StatusCode::BAD_REQUEST,
            "x-archway-workflow-not-started",
            "1",
        ));
    }
    start_workflow(
        &bridge,
        &headers,
        req.start,
        Some(Duration::from_millis(timeout_ms)),
        false,
    )
    .await
}

async fn start_sync_v2(
    State(bridge): State<Bridge>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> StartResponse {
    let req: SyncRequest = bridge.decode(uri.path(), &headers, &body)?;
    let timeout_ms = req.timeout_ms.unwrap_or(10_000).min(30_000);
    if timeout_ms == 0 {
        return Err(status_err_with_header(
            StatusCode::BAD_REQUEST,
            "x-archway-workflow-not-started",
            "1",
        ));
    }
    start_workflow(
        &bridge,
        &headers,
        req.start,
        Some(Duration::from_millis(timeout_ms)),
        true,
    )
    .await
}

async fn start_workflow(
    bridge: &Bridge,
    headers: &HeaderMap,
    req: StartRequest,
    sync_timeout: Option<Duration>,
    force_v2: bool,
) -> StartResponse {
    let org_id = signal_org(headers, Some(req.org_id)).map_err(status_err)?;
    if [
        &req.workflow_id,
        &req.flow_slug,
        &req.flow_version_id,
        &req.run_record_id,
    ]
    .iter()
    .any(|s| s.trim().is_empty())
        || !req.definition.is_object()
    {
        return Err(status_err_with_header(
            StatusCode::BAD_REQUEST,
            "x-archway-workflow-not-started",
            "1",
        ));
    }
    // A workflow validation failure cannot undo credentials already persisted in the start event.
    for definition in std::iter::once(&req.definition).chain(req.subflows.values()) {
        flows_kernel::validate::secrets::inspect(definition).map_err(|_| {
            status_err_with_header(
                StatusCode::UNPROCESSABLE_ENTITY,
                "x-archway-workflow-not-started",
                "1",
            )
        })?;
    }
    flows_kernel::validate::secrets::inspect(&req.event).map_err(|_| {
        status_err_with_header(
            StatusCode::UNPROCESSABLE_ENTITY,
            "x-archway-workflow-not-started",
            "1",
        )
    })?;
    if let Some(seed) = &req.replay {
        flows_kernel::validate::secrets::inspect(&json!(seed)).map_err(|_| {
            status_err_with_header(
                StatusCode::UNPROCESSABLE_ENTITY,
                "x-archway-workflow-not-started",
                "1",
            )
        })?;
    }
    let has_respond_node = definition_has_respond_node(&req.definition)
        || req.subflows.values().any(definition_has_respond_node);
    let local_waiter = (sync_timeout.is_some() && has_respond_node)
        .then(|| register_webhook_waiter(&org_id, &req.workflow_id))
        .flatten();
    let requires_v2 =
        crate::workflow::definition_requires_v2_worker(&req.definition, &req.subflows);
    let use_v2 = force_v2 || requires_v2 || req.strict_http_v1 == Some(true);
    if use_v2 && has_missing_external_subflow_snapshots(&req.definition, &req.subflows) {
        return Err(status_err_with_header(
            StatusCode::UNPROCESSABLE_ENTITY,
            "x-archway-workflow-not-started",
            "1",
        ));
    }
    let target_queue = if use_v2 {
        bridge.v2_task_queue()
    } else {
        bridge.task_queue.clone()
    };
    let input = FlowRunInput {
        org_id: org_id.clone(),
        person_key: req.person_key,
        replay: req.replay,
        flow_slug: req.flow_slug,
        flow_version_id: req.flow_version_id,
        run_record_id: req.run_record_id,
        definition: req.definition,
        trigger_event: req.event,
        subflows: req.subflows,
        record_steps: None,
        register_run: None,
        cancel_on_withdrawal: req.cancel_on_withdrawal,
        poll_interval_sec: bridge.poll_interval_sec,
        activity_timeout_sec: bridge.activity_timeout_sec,
        agent_task_queue: bridge.agent_task_queue.clone(),
        org_runner_queues: bridge.runner_queues(&org_id),
        inline_js_code: None,
        strict_trigger_validation: Some(true),
        strict_http_v1: use_v2.then_some(true),
        trigger_identity: None,
        http_key_scope: None,
        http_dedupe_run_scope: None,
        http_dedupe_deadline_ms: None,
    };
    let opts = WorkflowStartOptions::new(&target_queue, &req.workflow_id)
        .enable_eager_workflow_start(true)
        .id_reuse_policy(WorkflowIdReusePolicy::RejectDuplicate)
        .id_conflict_policy(WorkflowIdConflictPolicy::Fail)
        .build();
    let start_res = if use_v2 {
        bridge
            .client
            .start_workflow(crate::workflow::FlowRunV2::run, input, opts)
            .await
            .map(|handle| handle.run_id().map(str::to_owned))
    } else {
        bridge
            .client
            .start_workflow(FlowRun::run, input, opts)
            .await
            .map(|handle| handle.run_id().map(str::to_owned))
    };
    let (run_id, duplicate) = match start_res {
        Ok(run_id) => (run_id, false),
        Err(WorkflowStartError::AlreadyStarted { run_id, .. }) => (run_id, true),
        Err(_) => return Err(status_err(StatusCode::BAD_GATEWAY)),
    };
    let started_err =
        |status: StatusCode| status_err_with_header(status, "x-archway-workflow-started", "1");
    let run_id = match run_id.filter(|s| !s.is_empty()) {
        Some(id) => id,
        None => bridge
            .client
            .get_workflow_handle::<RunMarker>(&req.workflow_id)
            .describe(Default::default())
            .await
            .map_err(|_| started_err(StatusCode::BAD_GATEWAY))?
            .run_id()
            .to_owned(),
    };
    let mut response =
        json!({"workflowId":req.workflow_id,"runId":run_id,"alreadyExists":duplicate});
    if !duplicate && sync_timeout.is_none() {
        return Ok(Json(response));
    }
    let mut info = bridge
        .client
        .get_workflow_handle::<RunMarker>(req.workflow_id)
        .info()
        .clone();
    info.run_id = Some(run_id.clone());
    let handle = WorkflowHandle::new(bridge.client.clone(), info);
    let finish = async {
        if duplicate {
            check_owner(&handle, &org_id).await.map_err(started_err)?;
        }
        if let Some(timeout) = sync_timeout {
            let may_have_respond_node = duplicate || has_respond_node;
            let outcome = await_webhook(
                &handle,
                &run_id,
                duplicate,
                timeout,
                may_have_respond_node,
                local_waiter,
            )
            .await
            .map_err(|err| match err {
                SyncWebhookError::Status(status) => started_err(status),
                SyncWebhookError::OutputRejected => BridgeErr {
                    status: StatusCode::UNPROCESSABLE_ENTITY,
                    started_header: Some(("x-archway-workflow-started", "1")),
                    output_rejected: true,
                },
            })?;
            response["response"] = json!(outcome.response);
            response["runStatus"] = json!(outcome.run_status);
            if let Some(output) = outcome.output {
                response["output"] = output;
            }
        }
        Ok(Json(response))
    };
    match sync_timeout {
        Some(timeout) => tokio::time::timeout(timeout, finish)
            .await
            .map_err(|_| started_err(StatusCode::GATEWAY_TIMEOUT))?,
        None => finish.await,
    }
}

fn has_missing_external_subflow_snapshots(
    definition: &Value,
    subflows: &BTreeMap<String, Value>,
) -> bool {
    fn check_def(
        def: &Value,
        subflows: &BTreeMap<String, Value>,
        depth: usize,
        visited_pins: &mut std::collections::BTreeSet<String>,
    ) -> bool {
        if depth > 8 {
            return false;
        }
        let mut stack: Vec<&Value> = Vec::new();
        if let Some(nodes) = def.get("nodes").and_then(Value::as_array) {
            stack.extend(nodes);
        }
        let mut steps = 0usize;
        while let Some(node) = stack.pop() {
            steps += 1;
            if steps > 10_000 {
                return true;
            }
            let Some(obj) = node.as_object() else {
                continue;
            };
            match obj.get("type").and_then(Value::as_str) {
                Some("for_each") => {
                    if let Some(body) = obj.get("body") {
                        if let Some(arr) = body.as_array() {
                            stack.extend(arr);
                        } else if let Some(nodes) = body.get("nodes").and_then(Value::as_array) {
                            stack.extend(nodes);
                        }
                    }
                }
                Some("subflow") => {
                    if let Some(inline) = obj.get("definition").filter(|v| v.is_object()) {
                        if check_def(inline, subflows, depth + 1, visited_pins) {
                            return true;
                        }
                        continue;
                    }
                    let slug = obj
                        .get("flowSlug")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .or_else(|| {
                            obj.get("slug")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                        });
                    let version = obj
                        .get("flowVersionId")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if let (Some(slug), Some(version)) = (slug, version) {
                        let pin = format!("{slug}:{version}");
                        let Some(snapshot) = subflows.get(&pin) else {
                            return true;
                        };
                        if visited_pins.insert(pin)
                            && check_def(snapshot, subflows, depth + 1, visited_pins)
                        {
                            return true;
                        }
                    }
                }
                _ => {}
            }
        }
        false
    }
    let mut visited = std::collections::BTreeSet::new();
    check_def(definition, subflows, 0, &mut visited)
}

fn definition_has_respond_node(definition: &Value) -> bool {
    fn has_in_nodes(nodes: &[Value]) -> bool {
        nodes.iter().any(|node| {
            let kind = node.get("type").and_then(Value::as_str);
            if kind == Some("respond_to_webhook") {
                return true;
            }
            if kind == Some("for_each") {
                if let Some(body) = node.get("body").and_then(Value::as_array)
                    && has_in_nodes(body)
                {
                    return true;
                }
                if let Some(body) = node
                    .get("body")
                    .and_then(|b| b.get("nodes"))
                    .and_then(Value::as_array)
                    && has_in_nodes(body)
                {
                    return true;
                }
            }
            if kind == Some("subflow")
                && let Some(sub) = node
                    .get("definition")
                    .and_then(|d| d.get("nodes"))
                    .and_then(Value::as_array)
                && has_in_nodes(sub)
            {
                return true;
            }
            false
        })
    }
    definition
        .get("nodes")
        .and_then(Value::as_array)
        .is_some_and(|nodes| has_in_nodes(nodes))
}

fn webhook_poll_delay(attempt: usize, has_local_waiter: bool, remaining: Duration) -> Duration {
    let raw = if !has_local_waiter {
        let millis = [2, 5, 10, 25, 50, 100].get(attempt).copied().unwrap_or(250);
        Duration::from_millis(millis)
    } else if attempt == 0 {
        Duration::from_millis(15)
    } else {
        let millis = [50, 100, 250].get(attempt - 1).copied().unwrap_or(250);
        Duration::from_millis(millis)
    };
    let cap = (remaining / 4).max(Duration::from_millis(1));
    raw.min(cap)
}

const MAX_CONSECUTIVE_QUERY_ERRORS: usize = 5;
const MIN_QUERY_ERROR_WINDOW: Duration = Duration::from_secs(2);

struct SyncWebhookOutcome {
    response: WebhookResponse,
    run_status: &'static str,
    output: Option<Value>,
}

#[derive(Debug, PartialEq, Eq)]
enum SyncWebhookError {
    Status(StatusCode),
    OutputRejected,
}

async fn await_webhook(
    handle: &WorkflowHandle<Client, RunMarker>,
    expected_run_id: &str,
    duplicate: bool,
    sync_timeout: Duration,
    may_have_respond_node: bool,
    local_waiter: Option<(WebhookWaiterGuard, oneshot::Receiver<String>)>,
) -> Result<SyncWebhookOutcome, SyncWebhookError> {
    let query = || handle.query(FlowRun::webhook_response, (), Default::default());
    let mut result = if !may_have_respond_node {
        handle.get_result(Default::default()).await.map_err(|err| {
            if err.is_workflow_outcome() {
                SyncWebhookError::Status(StatusCode::UNPROCESSABLE_ENTITY)
            } else {
                SyncWebhookError::Status(StatusCode::BAD_GATEWAY)
            }
        })?
    } else {
        let (_guard, mut local_rx) = match local_waiter {
            Some((guard, rx)) => (Some(guard), Some(rx)),
            None => (None, None),
        };
        let has_local_waiter = !duplicate && local_rx.is_some();
        let deadline = tokio::time::Instant::now() + sync_timeout;
        let poll = async {
            let mut attempt = 0usize;
            let mut consecutive_errors = 0usize;
            let mut first_error_at: Option<tokio::time::Instant> = None;
            let mut immediate = duplicate || local_rx.is_none();
            loop {
                let slept = !immediate;
                if slept {
                    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                    let sleep = tokio::time::sleep(webhook_poll_delay(
                        attempt,
                        has_local_waiter,
                        remaining,
                    ));
                    tokio::pin!(sleep);
                    match local_rx.as_mut() {
                        Some(rx) => {
                            tokio::select! {
                                res = rx => {
                                    local_rx = None;
                                    if res.ok().as_deref() != Some(expected_run_id) {
                                        sleep.await;
                                    }
                                }
                                () = &mut sleep => {}
                            }
                        }
                        None => sleep.await,
                    }
                }
                immediate = false;
                match query().await {
                    Ok(Some(response)) => return Ok(response),
                    Ok(None) => {
                        consecutive_errors = 0;
                        first_error_at = None;
                    }
                    Err(_) => {
                        consecutive_errors += 1;
                        let since = *first_error_at.get_or_insert_with(tokio::time::Instant::now);
                        if consecutive_errors >= MAX_CONSECUTIVE_QUERY_ERRORS
                            && since.elapsed() >= MIN_QUERY_ERROR_WINDOW
                        {
                            return Err(StatusCode::BAD_GATEWAY);
                        }
                    }
                }
                if slept {
                    attempt = attempt.saturating_add(1);
                }
            }
        };
        tokio::select! {
            polled = poll => return Ok(SyncWebhookOutcome {
                response: polled.map_err(SyncWebhookError::Status)?,
                run_status: "running",
                output: None,
            }),
            result = handle.get_result(Default::default()) => result.map_err(|err| {
                if err.is_workflow_outcome() {
                    SyncWebhookError::Status(StatusCode::UNPROCESSABLE_ENTITY)
                } else {
                    SyncWebhookError::Status(StatusCode::BAD_GATEWAY)
                }
            })?,
        }
    };
    let run_status = match result.get("status").and_then(Value::as_str) {
        Some("cancelled") => "cancelled",
        Some("failed") => "failed",
        _ => "succeeded",
    };
    let output = result.get_mut("output").map(Value::take);
    if let Some(ref value) = output {
        flows_kernel::validate::secrets::inspect(value)
            .map_err(|_| SyncWebhookError::OutputRejected)?;
    }
    if may_have_respond_node {
        if let Some(raw_response) = result.get_mut("webhookResponse").map(Value::take) {
            let response: WebhookResponse = serde_json::from_value(raw_response)
                .map_err(|_| SyncWebhookError::Status(StatusCode::BAD_GATEWAY))?;
            flows_kernel::validate::secrets::inspect(&json!({
                "headers": &response.headers,
                "body": &response.body
            }))
            .map_err(|_| SyncWebhookError::OutputRejected)?;
            return Ok(SyncWebhookOutcome {
                response,
                run_status,
                output,
            });
        }
        if let Some(response) = query()
            .await
            .map_err(|_| SyncWebhookError::Status(StatusCode::BAD_GATEWAY))?
        {
            return Ok(SyncWebhookOutcome {
                response,
                run_status,
                output,
            });
        }
    }
    let body = output.clone().unwrap_or_default();
    Ok(SyncWebhookOutcome {
        response: WebhookResponse {
            status: 200,
            headers: BTreeMap::new(),
            body,
        },
        run_status,
        output,
    })
}

fn signal_org(headers: &HeaderMap, mut org_id: Option<String>) -> Result<String, StatusCode> {
    if org_id.as_deref().is_some_and(|id| id.trim().is_empty()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    for header in headers.get_all("x-archway-org-id") {
        let id = header.to_str().map_err(|_| StatusCode::BAD_REQUEST)?;
        if id.trim().is_empty() {
            return Err(StatusCode::BAD_REQUEST);
        }
        if org_id.as_deref().is_some_and(|org| org != id) {
            return Err(StatusCode::FORBIDDEN);
        }
        org_id.get_or_insert_with(|| id.to_owned());
    }
    org_id.ok_or(StatusCode::BAD_REQUEST)
}

async fn owned_workflow(
    bridge: &Bridge,
    workflow_id: String,
    headers: &HeaderMap,
    body_org: Option<String>,
) -> Result<(WorkflowHandle<Client, RunMarker>, String), StatusCode> {
    let org_id = signal_org(headers, body_org)?;
    let handle = bridge.client.get_workflow_handle::<RunMarker>(workflow_id);
    check_owner(&handle, &org_id).await?;
    Ok((handle, org_id))
}

async fn check_owner(
    handle: &WorkflowHandle<Client, RunMarker>,
    org_id: &str,
) -> Result<(), StatusCode> {
    let owner = handle
        .query(FlowRun::org_id, (), Default::default())
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if owner.as_deref() != Some(org_id) {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(())
}

async fn consent_withdrawal(
    State(bridge): State<Bridge>,
    Path(workflow_id): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let mut signal: ConsentWithdrawalSignal = bridge.decode(uri.path(), &headers, &body)?;
    if signal.person_key.trim().is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (handle, org_id) = owned_workflow(&bridge, workflow_id, &headers, signal.org_id).await?;
    signal.org_id = Some(org_id);
    handle
        .signal(FlowRun::consent_withdrawn, signal, Default::default())
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    Ok(Json(json!({"ok":true})))
}

async fn event(
    State(bridge): State<Bridge>,
    Path(workflow_id): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let mut signal: ConnectionsEventSignal = bridge.decode(uri.path(), &headers, &body)?;
    if signal.event_name.trim().is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (handle, org_id) = owned_workflow(&bridge, workflow_id, &headers, signal.org_id).await?;
    signal.org_id = Some(org_id);
    flows_kernel::validate::secrets::inspect(&json!(signal))
        .map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)?;
    handle
        .signal(FlowRun::connections_event, signal, Default::default())
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    Ok(Json(json!({"ok":true})))
}

async fn decision(
    State(bridge): State<Bridge>,
    Path(workflow_id): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let mut signal: LedgerDecisionSignal = bridge.decode(uri.path(), &headers, &body)?;
    if signal.action_id.trim().is_empty() {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (handle, org_id) = owned_workflow(&bridge, workflow_id, &headers, signal.org_id).await?;
    signal.org_id = Some(org_id);
    signal.warrant = signal.warrant.map(crate::ledger::warrant_reference);
    flows_kernel::validate::secrets::inspect(&json!(signal))
        .map_err(|_| StatusCode::UNPROCESSABLE_ENTITY)?;
    handle
        .signal(FlowRun::ledger_decision, signal, Default::default())
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CancelWorkflowRequest {
    #[serde(default)]
    org_id: Option<String>,
    #[serde(default)]
    workflow_id: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

async fn cancel_workflow(
    State(bridge): State<Bridge>,
    Path(workflow_id): Path<String>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let req: CancelWorkflowRequest = bridge.decode(uri.path(), &headers, &body)?;
    if req
        .workflow_id
        .as_deref()
        .is_some_and(|id| id != workflow_id)
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let (handle, _) = owned_workflow(&bridge, workflow_id, &headers, req.org_id).await?;
    let options = WorkflowCancelOptions::builder()
        .reason(req.reason.unwrap_or_default())
        .build();
    handle
        .cancel(options)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    Ok(Json(json!({"ok":true})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConnectToolsRequest {
    org_id: String,
    connect_profile_slug: String,
}

async fn connect_tools(
    State(bridge): State<Bridge>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let req: ConnectToolsRequest = bridge.decode(uri.path(), &headers, &body)?;
    let org_id = signal_org(&headers, Some(req.org_id))?;
    match bridge
        .connect
        .list_tools(&org_id, &req.connect_profile_slug)
        .await
    {
        Ok(discovery) => {
            let mut payload = json!({
                "ok": true,
                "liveAvailable": true,
                "profile": req.connect_profile_slug,
                "tools": discovery.tools,
                "skippedCount": discovery.skipped_count,
                "truncated": discovery.truncated,
                "demoMode": discovery.demo_mode,
            });
            if let Some(runtime_mode) = discovery.runtime_mode {
                payload["runtimeMode"] = Value::String(runtime_mode);
            }
            Ok(Json(payload))
        }
        Err(ConnectError::ProfileUnconfigured) => Ok(Json(json!({
            "ok": true,
            "liveAvailable": false,
            "reason": "connect_profile_unconfigured",
            "profile": req.connect_profile_slug,
            "tools": [],
            "skippedCount": 0,
            "truncated": false,
            "demoMode": false,
        }))),
        Err(ConnectError::InvalidArgs) => Err(StatusCode::BAD_REQUEST),
        Err(ConnectError::Timeout) => Err(StatusCode::GATEWAY_TIMEOUT),
        Err(_) => Err(StatusCode::BAD_GATEWAY),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InvalidateBindingsRequest {
    org_id: String,
    #[serde(default)]
    profile_slug: Option<String>,
}

async fn invalidate_connect_bindings(
    State(bridge): State<Bridge>,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let req: InvalidateBindingsRequest = bridge.decode(uri.path(), &headers, &body)?;
    if req
        .profile_slug
        .as_deref()
        .is_some_and(|slug| !crate::connect::valid_profile(slug))
    {
        return Err(StatusCode::BAD_REQUEST);
    }
    let org_id = signal_org(&headers, Some(req.org_id))?;
    let evicted = bridge.connect_resolver.invalidate_org(&org_id);
    Ok(Json(json!({"ok": true, "evicted": evicted})))
}

fn router(bridge: Bridge) -> Router {
    Router::new()
        .route("/healthz", get(async || Json(json!({"ok":true}))))
        .route("/connect/tools", post(connect_tools))
        .route(
            "/internal/connect-bindings/invalidate",
            post(invalidate_connect_bindings),
        )
        .route("/workflows/start", post(start))
        .route("/workflows/start-v2", post(start_v2))
        .route("/workflows/start-sync", post(start_sync))
        .route("/workflows/start-sync-v2", post(start_sync_v2))
        .route(
            "/workflows/{workflow_id}/signal/consent-withdrawal",
            post(consent_withdrawal),
        )
        .route("/workflows/{workflow_id}/signal/decision", post(decision))
        .route("/workflows/{workflow_id}/signal/event", post(event))
        .route("/workflows/{workflow_id}/cancel", post(cancel_workflow))
        .route(
            "/schedules/sync",
            post(schedules::sync).delete(schedules::delete),
        )
        .route(
            "/schedules/sync-v2",
            post(schedules::sync_v2).delete(schedules::delete),
        )
        .route("/schedules/{schedule_id}", delete(schedules::delete))
        .route("/schedules/", delete(schedules::delete))
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .with_state(bridge)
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
    let threads = config.services.worker_threads.unwrap_or_else(|| {
        thread::available_parallelism()
            .map(|n| n.get().clamp(2, 32))
            .unwrap_or(4)
    });
    if threads == 0 {
        return Err("worker_threads must be positive".into());
    }
    let thread = thread::Builder::new()
        .name("flows-worker".into())
        .spawn(move || {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(threads)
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

const TEMPORAL_CONNECT_BACKOFFS: &[Duration] = &[
    Duration::from_millis(200),
    Duration::from_millis(500),
    Duration::from_secs(1),
];
const TEMPORAL_CONNECT_MIN_ATTEMPT_WINDOW: Duration = Duration::from_millis(50);

fn is_retryable_temporal_connect_error(error: &ClientConnectError) -> bool {
    use temporalio_client::tonic::Code;
    match error {
        ClientConnectError::TonicTransportError(_)
        | ClientConnectError::DnsResolutionError { .. } => true,
        ClientConnectError::SystemInfoCallError(status) => matches!(
            status.code(),
            Code::Unavailable
                | Code::DeadlineExceeded
                | Code::Unknown
                | Code::Aborted
                | Code::Internal
                | Code::ResourceExhausted
        ),
        _ => false,
    }
}

async fn retry_startup_connect<T, E, F, Fut>(
    timeout: Duration,
    shutdown: &mut oneshot::Receiver<()>,
    mut is_retryable: impl FnMut(&E) -> bool,
    mut attempt_fn: F,
) -> Result<T, Error>
where
    E: std::error::Error + Send + Sync + 'static,
    F: FnMut(Option<Duration>) -> Fut,
    Fut: std::future::Future<Output = Result<T, E>>,
{
    let deadline = (!timeout.is_zero()).then(|| tokio::time::Instant::now() + timeout);
    let mut attempt: usize = 0;
    loop {
        attempt += 1;
        let per_attempt_timeout = deadline.map(|d| {
            d.saturating_duration_since(tokio::time::Instant::now())
                .max(Duration::from_millis(1))
        });
        let connect_future = attempt_fn(per_attempt_timeout);
        let result = if let Some(d) = deadline {
            tokio::select! {
                biased;
                _ = &mut *shutdown => {
                    return Err("worker stopped while connecting to Temporal".into());
                }
                outcome = tokio::time::timeout_at(d, connect_future) => match outcome {
                    Ok(res) => res,
                    Err(_) => {
                        return Err(format!(
                            "timed out connecting to Temporal after {}ms",
                            timeout.as_millis()
                        )
                        .into());
                    }
                }
            }
        } else {
            tokio::select! {
                biased;
                _ = &mut *shutdown => {
                    return Err("worker stopped while connecting to Temporal".into());
                }
                res = connect_future => res,
            }
        };
        match result {
            Ok(conn) => return Ok(conn),
            Err(err) => {
                let Some(d) = deadline else {
                    return Err(err.into());
                };
                if !is_retryable(&err) {
                    return Err(err.into());
                }
                let remaining = d.saturating_duration_since(tokio::time::Instant::now());
                let max_delay = remaining.saturating_sub(TEMPORAL_CONNECT_MIN_ATTEMPT_WINDOW);
                if max_delay.is_zero() {
                    return Err(err.into());
                }
                let backoff = TEMPORAL_CONNECT_BACKOFFS
                    [(attempt - 1).min(TEMPORAL_CONNECT_BACKOFFS.len() - 1)];
                let delay = backoff.min(max_delay);
                tracing::warn!(
                    attempt,
                    delay_ms = delay.as_millis() as u64,
                    remaining_ms = remaining.as_millis() as u64,
                    error = %err,
                    "Temporal connection failed during startup; retrying"
                );
                tokio::select! {
                    biased;
                    _ = &mut *shutdown => {
                        return Err("worker stopped while connecting to Temporal".into());
                    }
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        }
    }
}

async fn connect_temporal_with_retry(
    url: Url,
    timeout: Duration,
    shutdown: &mut oneshot::Receiver<()>,
) -> Result<Connection, Error> {
    retry_startup_connect(
        timeout,
        shutdown,
        is_retryable_temporal_connect_error,
        move |attempt_timeout| {
            let options = match attempt_timeout {
                Some(limit) => ConnectionOptions::new(url.clone())
                    .connect_timeout(limit)
                    .build(),
                None => ConnectionOptions::new(url.clone()).build(),
            };
            async move { Connection::connect(options).await }
        },
    )
    .await
}

async fn run(
    config: WorkerConfig,
    ready: oneshot::Sender<(SocketAddr, Client)>,
    mut shutdown: oneshot::Receiver<()>,
) -> Result<(), Error> {
    if config.bridge_secret.is_empty() || config.internal_secret.is_empty() {
        return Err("missing worker authentication settings".into());
    }
    let connect_resolver = match config.connect_resolver {
        Some(resolver) => Arc::new(resolver),
        None if config.connect_url.trim().is_empty() || config.connect_token.trim().is_empty() => {
            return Err("missing Connect URL or token".into());
        }
        None => Arc::new(ConnectEndpointResolver::single_tenant_dev(
            ConnectEndpoint {
                url: config.connect_url.clone(),
                bearer: config.connect_token.clone(),
            },
        )),
    };
    let connect = ConnectClient::with_shared_resolver(connect_resolver.clone())
        .with_schema_cache_ttl(config.services.connect_schema_cache_ttl.unwrap_or_default());
    let mut services = config.services;
    let secret_resolver = Arc::new(CompositeSecretResolver::new(
        services.dev_secret_bindings.clone(),
        Some(connect_resolver.clone()),
    ));
    if !services.http_client.has_secret_resolver() {
        services.http_client = services
            .http_client
            .with_secret_resolver(secret_resolver.clone());
    }
    if !services.outbound.has_secret_resolver() {
        services.outbound = services.outbound.with_secret_resolver(secret_resolver);
    }
    let address = if config.temporal_address.contains("://") {
        config.temporal_address
    } else {
        format!("http://{}", config.temporal_address)
    };
    let url = Url::parse(&address)?;
    let runtime = Runtime::from_current_tokio(Default::default())?;
    let connection =
        connect_temporal_with_retry(url, services.temporal_connect_timeout, &mut shutdown).await?;
    let client = Client::new(connection, ClientOptions::new(config.namespace).build())?;
    let ledger_client =
        ActionLedgerClient::from_optional(&config.ledger_url, &config.ledger_token)?;
    if ledger_client.is_some() {
        services.standalone_approval_secret = None;
    }
    let control_plane_client =
        ControlPlaneClient::new(&config.control_plane_url, &config.internal_secret)?;
    let activities_v1 = FlowActivities::new(
        &services,
        connect.clone(),
        ledger_client.clone(),
        control_plane_client.clone(),
    );
    let activities_v2 = FlowActivities::new(
        &services,
        connect.clone(),
        ledger_client,
        control_plane_client,
    );
    let v2_queue = format!("{}:v2", config.task_queue);
    let options = WorkerOptions::new(&config.task_queue)
        .default_heartbeat_throttle_interval(Duration::from_millis(250))
        .max_heartbeat_throttle_interval(Duration::from_millis(250))
        .register_workflow::<FlowRun>()?
        .register_workflow::<crate::workflow::FlowRunV2>()?
        .register_workflow::<FlowBatchChild>()?
        .register_workflow::<crate::workflow::FlowBatchChildV2>()?
        .register_workflow::<FlowPollTick>()?
        .register_activities(activities_v1)
        .build();
    let options_v2 = WorkerOptions::new(&v2_queue)
        .default_heartbeat_throttle_interval(Duration::from_millis(250))
        .max_heartbeat_throttle_interval(Duration::from_millis(250))
        .register_workflow::<FlowRun>()?
        .register_workflow::<crate::workflow::FlowRunV2>()?
        .register_workflow::<FlowBatchChild>()?
        .register_workflow::<crate::workflow::FlowBatchChildV2>()?
        .register_workflow::<FlowPollTick>()?
        .register_activities(activities_v2)
        .build();
    let mut worker = Worker::new(&runtime, client.clone(), options)?;
    let mut worker_v2 = Worker::new(&runtime, client.clone(), options_v2)?;
    let bridge = Bridge {
        connect_resolver: connect_resolver.clone(),
        agent_task_queue: services.agent_task_queue,
        org_runner_queues: services.org_runner_queues,
        client: client.clone(),
        connect,
        task_queue: config.task_queue,
        secret: config.bridge_secret,
        poll_interval_sec: config.poll_interval_sec,
        activity_timeout_sec: config.activity_timeout_sec,
    };
    let listener = TcpListener::bind(config.bind).await?;
    let addr = listener.local_addr()?;
    let (close, closed) = oneshot::channel();
    let server = tokio::spawn(
        axum::serve(listener, router(bridge))
            .with_graceful_shutdown(async {
                let _ = closed.await;
            })
            .into_future(),
    );
    let drain = worker.shutdown_handle();
    let drain_v2 = worker_v2.shutdown_handle();
    let work = worker.run();
    let work_v2 = worker_v2.run();
    tokio::pin!(server, work, work_v2);
    let _ = ready.send((addr, client));
    tokio::select! {
        _ = shutdown => {
            let _ = close.send(());
            drain();
            drain_v2();
            let (http, w1, w2) = tokio::join!(server, work, work_v2);
            http??;
            w1?;
            w2?;
        }
        exit = &mut work => {
            let _ = close.send(());
            drain_v2();
            let (http, w2) = tokio::join!(server, work_v2);
            http??;
            w2?;
            exit?;
            return Err("worker exited unexpectedly".into());
        }
        exit = &mut work_v2 => {
            let _ = close.send(());
            drain();
            let (http, w1) = tokio::join!(server, work);
            http??;
            w1?;
            exit?;
            return Err("v2 worker exited unexpectedly".into());
        }
        exit = &mut server => {
            drain();
            drain_v2();
            let (w1, w2) = tokio::join!(work, work_v2);
            w1?;
            w2?;
            exit??;
            return Err("bridge exited unexpectedly".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{body::Body, http::Request};
    use prost::Message;
    use std::sync::Arc;
    use temporalio_client::callback_based::{CallbackBasedGrpcService, GrpcSuccessResponse};
    use tower::ServiceExt;

    #[test]
    fn webhook_polling_delays_preserve_remote_speed_and_cap_steady_state() {
        for (attempt, millis) in [2, 5, 10, 25, 50, 100, 250].into_iter().enumerate() {
            assert_eq!(
                webhook_poll_delay(attempt, false, Duration::from_secs(30)),
                Duration::from_millis(millis)
            );
        }
        assert_eq!(
            webhook_poll_delay(0, true, Duration::from_secs(30)),
            Duration::from_millis(15)
        );
        assert_eq!(
            webhook_poll_delay(0, true, Duration::from_millis(40)),
            Duration::from_millis(10)
        );
        assert_eq!(
            webhook_poll_delay(1, true, Duration::from_millis(30)),
            Duration::from_micros(7_500)
        );
        for (attempt, millis) in [50, 100, 250, 250].into_iter().enumerate() {
            assert_eq!(
                webhook_poll_delay(attempt + 1, true, Duration::from_secs(30)),
                Duration::from_millis(millis)
            );
        }
        assert_eq!(
            webhook_poll_delay(usize::MAX, true, Duration::from_secs(30)),
            Duration::from_millis(250)
        );
    }

    #[test]
    fn respond_node_detection_inspects_top_level_loops_and_subflows() {
        assert!(definition_has_respond_node(&json!({
            "nodes": [{"id": "reply", "type": "respond_to_webhook"}]
        })));
        assert!(!definition_has_respond_node(&json!({
            "nodes": [{"id": "done", "type": "noop"}]
        })));
        assert!(definition_has_respond_node(&json!({
            "nodes": [{
                "id": "each",
                "type": "for_each",
                "body": [{"id": "reply", "type": "respond_to_webhook"}]
            }]
        })));
    }

    #[test]
    fn decision_uses_only_nonempty_agreeing_org_ids() {
        let mut headers = HeaderMap::new();
        let org = "shop".to_owned();
        assert_eq!(signal_org(&headers, None), Err(StatusCode::BAD_REQUEST));
        assert_eq!(signal_org(&headers, Some(org.clone())), Ok(org.clone()));
        assert_eq!(
            signal_org(&headers, Some(" ".into())),
            Err(StatusCode::BAD_REQUEST)
        );
        headers.insert("x-archway-org-id", "".parse().unwrap());
        assert_eq!(signal_org(&headers, None), Err(StatusCode::BAD_REQUEST));
        headers.insert("x-archway-org-id", "shop".parse().unwrap());
        assert_eq!(signal_org(&headers, None), Ok(org.clone()));
        assert_eq!(signal_org(&headers, Some(org.clone())), Ok(org));
        assert_eq!(
            signal_org(&headers, Some("other".into())),
            Err(StatusCode::FORBIDDEN)
        );
        headers.append("x-archway-org-id", "other".parse().unwrap());
        assert_eq!(signal_org(&headers, None), Err(StatusCode::FORBIDDEN));
    }

    async fn stub_bridge() -> Result<Bridge, Error> {
        use temporalio_common::protos::{
            coresdk::AsJsonPayloadExt,
            temporal::api::{
                common::v1::WorkflowExecution,
                workflow::v1::WorkflowExecutionInfo,
                workflowservice::v1::{
                    DescribeWorkflowExecutionResponse, QueryWorkflowRequest, QueryWorkflowResponse,
                },
            },
        };

        crate::init_crypto_provider();
        let options = ConnectionOptions::new(Url::parse("http://localhost:7233")?)
            .dns_load_balancing(None)
            .service_override(CallbackBasedGrpcService {
                callback: Arc::new(|request| {
                    Box::pin(async move {
                        let proto = match request.rpc.as_str() {
                            "GetSystemInfo"
                            | "CreateSchedule"
                            | "RequestCancelWorkflowExecution" => Vec::new(),
                            "StartWorkflowExecution" => {
                                return Err(temporalio_client::tonic::Status::already_exists(
                                    "duplicate",
                                ));
                            }
                            "DescribeWorkflowExecution" => DescribeWorkflowExecutionResponse {
                                workflow_execution_info: Some(WorkflowExecutionInfo {
                                    execution: Some(WorkflowExecution {
                                        workflow_id: "shared".into(),
                                        run_id: "existing".into(),
                                    }),
                                    ..Default::default()
                                }),
                                ..Default::default()
                            }
                            .encode_to_vec(),
                            "QueryWorkflow" => {
                                let query = QueryWorkflowRequest::decode(request.proto).unwrap();
                                assert!(matches!(
                                    query.execution.unwrap().run_id.as_str(),
                                    "" | "existing"
                                ));
                                assert_eq!(query.query.unwrap().query_type, "org_id");
                                QueryWorkflowResponse {
                                    query_result: Some("shop".as_json_payload().unwrap().into()),
                                    ..Default::default()
                                }
                                .encode_to_vec()
                            }
                            rpc => panic!("unexpected RPC {rpc}"),
                        };
                        Ok(GrpcSuccessResponse {
                            headers: HeaderMap::new(),
                            proto,
                        })
                    })
                }),
            })
            .build();
        Ok(Bridge {
            connect_resolver: Arc::default(),
            agent_task_queue: None,
            org_runner_queues: BTreeMap::new(),
            client: Client::connect(options, ClientOptions::new("default").build()).await?,
            connect: ConnectClient::with_resolver(ConnectEndpointResolver::new()),
            task_queue: "test".into(),
            secret: "test".into(),
            poll_interval_sec: None,
            activity_timeout_sec: None,
        })
    }

    #[tokio::test]
    async fn async_duplicate_start_only_returns_the_run_to_its_owner() -> Result<(), Error> {
        let bridge = stub_bridge().await?;
        for (org, expected) in [("other", StatusCode::FORBIDDEN), ("shop", StatusCode::OK)] {
            let body = json!({
                "workflowId":"shared", "orgId":org, "flowSlug":"daily",
                "flowVersionId":"v1", "runRecordId":"record", "definition":{}, "event":{}
            });
            let status = signed_post(&bridge, "/workflows/start", body).await?;
            assert_eq!(status, expected, "{org}");
        }
        Ok(())
    }

    #[tokio::test]
    async fn schedule_sync_rejects_colons_in_each_id_component() -> Result<(), Error> {
        let bridge = stub_bridge().await?;
        let definition = json!({
            "schema":"archway.flows.definition.v1", "slug":"daily", "title":"Daily",
            "tenant":{"connectProfileSlug":"store-primary"}, "trigger":{"type":"manual","id":"start"},
            "nodes":[{"id":"done","type":"noop"}], "edges":[{"from":"start","port":"out","to":"done"}]
        });
        assert!(flows_kernel::validate_flow_value(&definition).valid);
        for field in ["scheduleId", "flowId"] {
            let mut body = json!({
                "orgId":"shop", "scheduleId":"daily", "flowId":"orders", "flowSlug":"daily",
                "flowVersionId":"v1", "cron":"0 3 * * *", "definition":definition
            });
            body[field] = json!("part:part");
            let status = signed_post(&bridge, "/schedules/sync", body).await?;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{field}");
        }
        Ok(())
    }

    async fn signed_post_json(
        bridge: &Bridge,
        path: &str,
        body: Value,
    ) -> Result<(StatusCode, Value), Error> {
        let bytes = serde_json::to_vec(&body)?;
        let signature = crate::control_plane::sign_internal_request(
            &bridge.secret,
            "POST",
            path,
            &bytes,
            unix_secs_now(),
        );
        let request = Request::post(path)
            .header("x-archway-internal-signature", signature)
            .body(Body::from(bytes))?;
        let response = router(bridge.clone()).oneshot(request).await?;
        let status = response.status();
        let body_bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024).await?;
        let json = if body_bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&body_bytes)?
        };
        Ok((status, json))
    }

    async fn signed_post(bridge: &Bridge, path: &str, body: Value) -> Result<StatusCode, Error> {
        let bytes = serde_json::to_vec(&body)?;
        let signature = crate::control_plane::sign_internal_request(
            &bridge.secret,
            "POST",
            path,
            &bytes,
            unix_secs_now(),
        );
        let request = Request::post(path)
            .header("x-archway-internal-signature", signature)
            .body(Body::from(bytes))?;
        Ok(router(bridge.clone()).oneshot(request).await?.status())
    }

    #[tokio::test]
    async fn connect_tools_bridge_propagates_demo_mode_and_runtime_mode() -> Result<(), Error> {
        let mock = crate::connect::tests::MockConnect::start("shop", "primary", "dev").await;
        let resolver = Arc::new(
            ConnectEndpointResolver::new()
                .with_loopback_endpoints(true)
                .with_binding("shop", "primary", mock.endpoint.clone()),
        );
        let mut bridge = stub_bridge().await?;
        bridge.connect_resolver = resolver.clone();
        bridge.connect = ConnectClient::with_shared_resolver(resolver);

        // 1. Demo MCP tools/list metadata propagates demoMode: true and runtimeMode: "demo".
        mock.set_list_meta(Some(json!({
            "mode": "demo",
            "demoMode": true,
            "simulated": true
        })));
        let (status, demo_body) = signed_post_json(
            &bridge,
            "/connect/tools",
            json!({"orgId": "shop", "connectProfileSlug": "primary"}),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(demo_body["ok"], json!(true));
        assert_eq!(demo_body["liveAvailable"], json!(true));
        assert_eq!(demo_body["profile"], json!("primary"));
        assert_eq!(demo_body["demoMode"], json!(true));
        assert_eq!(demo_body["runtimeMode"], json!("demo"));
        assert_eq!(demo_body["tools"].as_array().map(Vec::len), Some(1));

        // 2. Live MCP tools/list metadata propagates demoMode: false and runtimeMode: "live".
        mock.set_list_meta(Some(json!({
            "mode": "live",
            "demoMode": false
        })));
        let (status, live_body) = signed_post_json(
            &bridge,
            "/connect/tools",
            json!({"orgId": "shop", "connectProfileSlug": "primary"}),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(live_body["ok"], json!(true));
        assert_eq!(live_body["liveAvailable"], json!(true));
        assert_eq!(live_body["demoMode"], json!(false));
        assert_eq!(live_body["runtimeMode"], json!("live"));

        // 3. Unspecified MCP tools/list omits runtimeMode and sets demoMode: false.
        mock.set_list_meta(None);
        let (status, unspecified_body) = signed_post_json(
            &bridge,
            "/connect/tools",
            json!({"orgId": "shop", "connectProfileSlug": "primary"}),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(unspecified_body["ok"], json!(true));
        assert_eq!(unspecified_body["liveAvailable"], json!(true));
        assert_eq!(unspecified_body["demoMode"], json!(false));
        assert!(unspecified_body.get("runtimeMode").is_none());

        // 4. Unconfigured profile keeps liveAvailable: false, demoMode: false, and omits runtimeMode.
        let (status, unconfigured_body) = signed_post_json(
            &bridge,
            "/connect/tools",
            json!({"orgId": "shop", "connectProfileSlug": "unconfigured"}),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(unconfigured_body["ok"], json!(true));
        assert_eq!(unconfigured_body["liveAvailable"], json!(false));
        assert_eq!(
            unconfigured_body["reason"],
            json!("connect_profile_unconfigured")
        );
        assert_eq!(unconfigured_body["demoMode"], json!(false));
        assert!(unconfigured_body.get("runtimeMode").is_none());

        Ok(())
    }

    #[tokio::test]
    async fn cancel_route_is_signed_org_scoped_and_path_bound() -> Result<(), Error> {
        let bridge = stub_bridge().await?;
        let path = "/workflows/shared/cancel";
        let unsigned = Request::post(path).body(Body::from(r#"{"orgId":"shop"}"#))?;
        assert_eq!(
            router(bridge.clone()).oneshot(unsigned).await?.status(),
            StatusCode::UNAUTHORIZED
        );
        let forged = Request::post(path)
            .header("x-archway-internal-signature", "v1=0:deadbeef")
            .body(Body::from(r#"{"orgId":"shop"}"#))?;
        assert_eq!(
            router(bridge.clone()).oneshot(forged).await?.status(),
            StatusCode::UNAUTHORIZED
        );
        let bytes = serde_json::to_vec(&json!({"orgId":"shop"}))?;
        let mismatched = Request::post(path)
            .header(
                "x-archway-internal-signature",
                crate::control_plane::sign_internal_request(
                    &bridge.secret,
                    "POST",
                    path,
                    &bytes,
                    unix_secs_now(),
                ),
            )
            .header("x-archway-org-id", "other")
            .body(Body::from(bytes))?;
        assert_eq!(
            router(bridge.clone()).oneshot(mismatched).await?.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            signed_post(
                &bridge,
                path,
                json!({"orgId":"shop","workflowId":"elsewhere"})
            )
            .await?,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            signed_post(&bridge, path, json!({"orgId":"shop","extra":1})).await?,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            signed_post(&bridge, path, json!({"orgId":"other"})).await?,
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            signed_post(
                &bridge,
                path,
                json!({"orgId":"shop","workflowId":"shared","reason":"bulk cancel"})
            )
            .await?,
            StatusCode::OK
        );
        Ok(())
    }

    #[tokio::test]
    async fn invalidation_route_is_signed_org_scoped_and_evicts_the_cache() -> Result<(), Error> {
        let mut bridge = stub_bridge().await?;
        let store = Arc::new(crate::connect::ConnectBindingStore::new(
            "http://127.0.0.1:1",
            "secret",
        ));
        for org in ["shop", "other"] {
            store.store(org, BTreeMap::new());
        }
        bridge.connect_resolver =
            Arc::new(ConnectEndpointResolver::new().with_dynamic_bindings(store.clone()));
        let path = "/internal/connect-bindings/invalidate";
        let unsigned = Request::post(path).body(Body::from(r#"{"orgId":"shop"}"#))?;
        assert_eq!(
            router(bridge.clone()).oneshot(unsigned).await?.status(),
            StatusCode::UNAUTHORIZED
        );
        let bytes = serde_json::to_vec(&json!({"orgId":"shop"}))?;
        let mismatched = Request::post(path)
            .header(
                "x-archway-internal-signature",
                crate::control_plane::sign_internal_request(
                    &bridge.secret,
                    "POST",
                    path,
                    &bytes,
                    unix_secs_now(),
                ),
            )
            .header("x-archway-org-id", "other")
            .body(Body::from(bytes))?;
        assert_eq!(
            router(bridge.clone()).oneshot(mismatched).await?.status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            signed_post(&bridge, path, json!({"orgId":"shop","extra":1})).await?,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            signed_post(&bridge, path, json!({"orgId":"shop"})).await?,
            StatusCode::OK
        );
        assert!(!store.invalidate("shop"));
        assert!(store.invalidate("other"));
        store.store("shop", BTreeMap::new());
        assert_eq!(
            signed_post(
                &bridge,
                path,
                json!({"orgId":"shop","profileSlug":"stripe"})
            )
            .await?,
            StatusCode::OK
        );
        assert!(!store.invalidate("shop"));
        Ok(())
    }

    #[tokio::test]
    async fn delete_requires_its_own_signature_and_consistent_org() -> Result<(), Error> {
        let bridge = stub_bridge().await?;
        let path = "/schedules/daily";
        let body = Bytes::from_static(br#"{"orgId":"shop"}"#);
        for (method, expected) in [
            ("POST", StatusCode::UNAUTHORIZED),
            ("DELETE", StatusCode::FORBIDDEN),
        ] {
            let signature = crate::control_plane::sign_internal_request(
                &bridge.secret,
                method,
                path,
                &body,
                unix_secs_now(),
            );
            let mut headers = HeaderMap::new();
            headers.insert("x-archway-internal-signature", signature.parse()?);
            headers.insert("x-archway-org-id", "other".parse()?);
            let response = schedules::delete(
                State(bridge.clone()),
                Some(Path("daily".into())),
                OriginalUri(path.parse()?),
                headers,
                body.clone(),
            )
            .await;
            assert_eq!(response.unwrap_err(), expected);
        }
        Ok(())
    }

    #[tokio::test]
    async fn bridge_limits_request_bodies_to_one_mib() -> Result<(), Error> {
        use axum::http::Method;

        let app = router(stub_bridge().await?);
        for (method, path) in [
            (Method::POST, "/workflows/start"),
            (Method::POST, "/workflows/start-sync"),
            (Method::POST, "/workflows/test/signal/consent-withdrawal"),
            (Method::POST, "/schedules/sync"),
            (Method::DELETE, "/schedules/test"),
            (Method::POST, "/workflows/test/signal/decision"),
            (Method::POST, "/workflows/test/signal/event"),
        ] {
            for (size, expected) in [
                (1024 * 1024, StatusCode::UNAUTHORIZED),
                (1024 * 1024 + 1, StatusCode::PAYLOAD_TOO_LARGE),
            ] {
                let request = Request::builder()
                    .method(&method)
                    .uri(path)
                    .body(Body::from(vec![0u8; size]))?;
                let response = app.clone().oneshot(request).await?;
                assert_eq!(response.status(), expected, "{method} {path}");
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn ambiguous_grpc_start_failure_omits_not_started_header() -> Result<(), Error> {
        crate::init_crypto_provider();
        let options = ConnectionOptions::new(Url::parse("http://localhost:7233")?)
            .dns_load_balancing(None)
            .service_override(CallbackBasedGrpcService {
                callback: Arc::new(|request| {
                    Box::pin(async move {
                        if request.rpc == "GetSystemInfo" {
                            return Ok(GrpcSuccessResponse {
                                headers: HeaderMap::new(),
                                proto: Vec::new(),
                            });
                        }
                        Err(temporalio_client::tonic::Status::deadline_exceeded(
                            "ambiguous timeout",
                        ))
                    })
                }),
            })
            .build();
        let bridge = Bridge {
            connect_resolver: Arc::default(),
            agent_task_queue: None,
            org_runner_queues: BTreeMap::new(),
            client: Client::connect(options, ClientOptions::new("default").build()).await?,
            connect: ConnectClient::with_resolver(ConnectEndpointResolver::new()),
            task_queue: "test".into(),
            secret: "test".into(),
            poll_interval_sec: None,
            activity_timeout_sec: None,
        };
        let app = router(bridge.clone());
        let ok_body = serde_json::to_vec(&json!({
            "workflowId":"wf-ambiguous", "orgId":"shop", "flowSlug":"daily",
            "flowVersionId":"v1", "runRecordId":"record", "definition":{}, "event":{}
        }))?;
        let sig = crate::control_plane::sign_internal_request(
            &bridge.secret,
            "POST",
            "/workflows/start",
            &ok_body,
            unix_secs_now(),
        );
        let res = app
            .clone()
            .oneshot(
                Request::post("/workflows/start")
                    .header("x-archway-internal-signature", sig)
                    .body(Body::from(ok_body))?,
            )
            .await?;
        assert_eq!(res.status(), StatusCode::BAD_GATEWAY);
        assert!(
            res.headers()
                .get("x-archway-workflow-not-started")
                .is_none()
        );

        let secret_body = serde_json::to_vec(&json!({
            "workflowId":"wf-secret", "orgId":"shop", "flowSlug":"daily",
            "flowVersionId":"v1", "runRecordId":"record", "definition":{},
            "event":{"token":"ghp_123456789012345678901234567890123456"}
        }))?;
        let secret_sig = crate::control_plane::sign_internal_request(
            &bridge.secret,
            "POST",
            "/workflows/start",
            &secret_body,
            unix_secs_now(),
        );
        let secret_res = app
            .oneshot(
                Request::post("/workflows/start")
                    .header("x-archway-internal-signature", secret_sig)
                    .body(Body::from(secret_body))?,
            )
            .await?;
        assert_eq!(secret_res.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            secret_res
                .headers()
                .get("x-archway-workflow-not-started")
                .and_then(|v| v.to_str().ok()),
            Some("1")
        );
        Ok(())
    }

    #[tokio::test(start_paused = true)]
    async fn await_webhook_handles_wakeup_remote_budget_duplicates_and_persistent_errors()
    -> Result<(), Error> {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use temporalio_client::tonic::Status;
        use temporalio_common::protos::{
            coresdk::AsJsonPayloadExt,
            temporal::api::{common::v1::Payloads, workflowservice::v1::QueryWorkflowResponse},
        };

        crate::init_crypto_provider();
        let expected = WebhookResponse {
            status: 201,
            headers: BTreeMap::new(),
            body: json!({"instant": true}),
        };
        let fail_queries = Arc::new(AtomicBool::new(false));
        let none_before_hit = Arc::new(AtomicUsize::new(0));
        let query_count = Arc::new(AtomicUsize::new(0));
        let fail_flag = Arc::clone(&fail_queries);
        let none_remaining = Arc::clone(&none_before_hit);
        let query_count_clone = Arc::clone(&query_count);
        let expected_clone = expected.clone();
        let options = ConnectionOptions::new(Url::parse("http://localhost:7233")?)
            .dns_load_balancing(None)
            .service_override(CallbackBasedGrpcService {
                callback: Arc::new(move |request| {
                    let count = Arc::clone(&query_count_clone);
                    let should_fail = fail_flag.load(Ordering::Relaxed);
                    let skip_hits = Arc::clone(&none_remaining);
                    let response_value = expected_clone.clone();
                    Box::pin(async move {
                        match request.rpc.as_str() {
                            "GetSystemInfo" => Ok(GrpcSuccessResponse {
                                headers: HeaderMap::new(),
                                proto: Vec::new(),
                            }),
                            "QueryWorkflow" => {
                                count.fetch_add(1, Ordering::Relaxed);
                                if should_fail {
                                    return Err(Status::failed_precondition("query rejected"));
                                }
                                let mut skipped = false;
                                let mut current = skip_hits.load(Ordering::Relaxed);
                                while let Some(next) = current.checked_sub(1) {
                                    match skip_hits.compare_exchange_weak(
                                        current,
                                        next,
                                        Ordering::Relaxed,
                                        Ordering::Relaxed,
                                    ) {
                                        Ok(_) => {
                                            skipped = true;
                                            break;
                                        }
                                        Err(observed) => current = observed,
                                    }
                                }
                                let reply = if skipped {
                                    None::<WebhookResponse>
                                } else {
                                    Some(response_value)
                                };
                                let payload = reply.as_json_payload().unwrap();
                                Ok(GrpcSuccessResponse {
                                    headers: HeaderMap::new(),
                                    proto: QueryWorkflowResponse {
                                        query_result: Some(Payloads {
                                            payloads: vec![payload],
                                        }),
                                        query_rejected: None,
                                        ..Default::default()
                                    }
                                    .encode_to_vec(),
                                })
                            }
                            "GetWorkflowExecutionHistory" => {
                                tokio::time::sleep(Duration::from_secs(30)).await;
                                Err(temporalio_client::tonic::Status::deadline_exceeded("slow"))
                            }
                            rpc => panic!("unexpected RPC {rpc}"),
                        }
                    })
                }),
            })
            .build();
        let client = Client::connect(options, ClientOptions::new("default").build()).await?;
        let handle = client.get_workflow_handle::<RunMarker>("wf-local-notify");

        // 1) Local wakeup triggers one immediate verified QueryWorkflow before any virtual sleep
        let t0 = tokio::time::Instant::now();
        let waiter = register_webhook_waiter("shop", "wf-local-notify");
        crate::workflow::notify_webhook_waiters_for_test("shop", "wf-local-notify", "run-1");
        let outcome = await_webhook(
            &handle,
            "run-1",
            false,
            Duration::from_secs(30),
            true,
            waiter,
        )
        .await;
        assert_eq!(outcome.unwrap().response, expected);
        assert_eq!(query_count.load(Ordering::Relaxed), 1);
        assert_eq!(t0.elapsed(), Duration::ZERO);

        // 2) Remote worker (no local wakeup) returning None on first poll still delivers within 40ms timeout
        query_count.store(0, Ordering::Relaxed);
        none_before_hit.store(1, Ordering::Relaxed);
        let t_remote = tokio::time::Instant::now();
        let remote_waiter = register_webhook_waiter("shop", "wf-remote-only");
        let remote_outcome = tokio::time::timeout(
            Duration::from_millis(40),
            await_webhook(
                &handle,
                "run-remote",
                false,
                Duration::from_millis(40),
                true,
                remote_waiter,
            ),
        )
        .await
        .expect("must not time out after an initial None on remote worker");
        assert_eq!(remote_outcome.unwrap().response, expected);
        assert_eq!(query_count.load(Ordering::Relaxed), 2);
        assert!(t_remote.elapsed() < Duration::from_millis(25));

        // 3) Duplicate start queries immediately even when no local waiter is registered
        query_count.store(0, Ordering::Relaxed);
        let t_dup = tokio::time::Instant::now();
        let dup_outcome = await_webhook(
            &handle,
            "run-dup",
            true,
            Duration::from_secs(30),
            true,
            None,
        )
        .await;
        assert_eq!(dup_outcome.unwrap().response, expected);
        assert_eq!(query_count.load(Ordering::Relaxed), 1);
        assert_eq!(t_dup.elapsed(), Duration::ZERO);

        // 4) Persistent QueryWorkflow errors surface BAD_GATEWAY after error window instead of hanging
        fail_queries.store(true, Ordering::Relaxed);
        query_count.store(0, Ordering::Relaxed);
        let t_err = tokio::time::Instant::now();
        let err = await_webhook(&handle, "run-2", false, Duration::from_secs(30), true, None)
            .await
            .err();
        assert_eq!(err, Some(SyncWebhookError::Status(StatusCode::BAD_GATEWAY)));
        assert!(query_count.load(Ordering::Relaxed) >= MAX_CONSECUTIVE_QUERY_ERRORS);
        assert!(t_err.elapsed() >= MIN_QUERY_ERROR_WINDOW);
        assert!(t_err.elapsed() < Duration::from_secs(5));
        Ok(())
    }

    #[tokio::test]
    async fn startup_connect_retry_waits_for_delayed_tcp_listener() -> Result<(), Error> {
        use std::io::ErrorKind;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::net::TcpStream;

        let probe = TcpListener::bind("127.0.0.1:0").await?;
        let addr = probe.local_addr()?;
        drop(probe);

        let server = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let listener = TcpListener::bind(addr).await?;
            let (_stream, _) = listener.accept().await?;
            Ok::<(), std::io::Error>(())
        });

        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_ref = Arc::clone(&attempts);
        let (_stop, mut shutdown) = oneshot::channel();
        let stream = retry_startup_connect(
            Duration::from_secs(2),
            &mut shutdown,
            |err: &std::io::Error| err.kind() == ErrorKind::ConnectionRefused,
            move |_| {
                attempts_ref.fetch_add(1, Ordering::Relaxed);
                TcpStream::connect(addr)
            },
        )
        .await?;
        drop(stream);
        server.await??;
        assert!(
            attempts.load(Ordering::Relaxed) >= 2,
            "expected at least one ConnectionRefused retry before listener bound"
        );
        Ok(())
    }

    #[tokio::test]
    async fn temporal_connect_respects_zero_and_bounded_timeout() -> Result<(), Error> {
        use std::sync::atomic::{AtomicUsize, Ordering};

        crate::init_crypto_provider();
        let probe = TcpListener::bind("127.0.0.1:0").await?;
        let addr = probe.local_addr()?;
        drop(probe);
        let url = Url::parse(&format!("http://{addr}"))?;

        let (_stop_zero, mut shutdown_zero) = oneshot::channel();
        let zero_start = tokio::time::Instant::now();
        let zero_err = connect_temporal_with_retry(url.clone(), Duration::ZERO, &mut shutdown_zero)
            .await
            .expect_err("closed port must fail");
        assert!(
            zero_err
                .downcast_ref::<ClientConnectError>()
                .is_some_and(|e| matches!(e, ClientConnectError::TonicTransportError(_))),
            "unexpected error: {zero_err}"
        );
        assert!(
            zero_start.elapsed() < Duration::from_secs(1),
            "Duration::ZERO should fail fast without backoff"
        );

        let (_stop_bounded, mut shutdown_bounded) = oneshot::channel();
        let bounded_start = tokio::time::Instant::now();
        let bounded_err =
            connect_temporal_with_retry(url, Duration::from_millis(350), &mut shutdown_bounded)
                .await
                .expect_err("closed port must fail after deadline");
        let bounded_elapsed = bounded_start.elapsed();
        assert!(
            bounded_err
                .downcast_ref::<ClientConnectError>()
                .is_some_and(|e| matches!(e, ClientConnectError::TonicTransportError(_))),
            "unexpected error: {bounded_err}"
        );
        assert!(
            bounded_elapsed >= Duration::from_millis(180),
            "expected startup retry backoff before failing, elapsed={bounded_elapsed:?}"
        );
        assert!(
            bounded_elapsed < Duration::from_secs(2),
            "startup retry exceeded bounded deadline, elapsed={bounded_elapsed:?}"
        );

        let permanent_attempts = Arc::new(AtomicUsize::new(0));
        let permanent_attempts_ref = Arc::clone(&permanent_attempts);
        let (_stop_perm, mut shutdown_perm) = oneshot::channel();
        let perm_err = retry_startup_connect(
            Duration::from_secs(2),
            &mut shutdown_perm,
            is_retryable_temporal_connect_error,
            move |_| {
                permanent_attempts_ref.fetch_add(1, Ordering::Relaxed);
                async {
                    Err::<(), ClientConnectError>(ClientConnectError::SystemInfoCallError(
                        temporalio_client::tonic::Status::unauthenticated("bad token"),
                    ))
                }
            },
        )
        .await
        .expect_err("non-retryable error must fail");
        assert!(perm_err.to_string().contains("bad token"));
        assert_eq!(permanent_attempts.load(Ordering::Relaxed), 1);
        Ok(())
    }
}
