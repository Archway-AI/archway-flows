use std::{sync::Arc, time::Duration};

use flows_data::{
    BlobStore, DEFAULT_EXTERNALIZE_THRESHOLD_BYTES, DedupeStore, InMemoryBlobStore,
    InMemoryDedupeStore, externalize_if_large, hydrate_if_ref,
};
use flows_http::{HttpClient, HttpClientConfig};
use flows_kernel::canonical::canonical_digest;
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_common::error::ApplicationFailure;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};

use crate::{
    connect::{CallPolicy, ConnectClient, ConnectError, LiveCallOptions},
    control_plane::ControlPlaneClient,
    ledger::{
        ActionDetailResponse, ActionLedgerClient, ActionSnapshot, LedgerError, ReceiptRecord,
        decode_unverified_claims,
    },
    limits::{
        ConnectorRateLimiter, DEFAULT_ACQUIRE_TIMEOUT, TenantConcurrencyLimiter,
        TenantConcurrencyPermit,
    },
};

mod agent;
mod cli;
mod data;
mod poll;
mod request;
mod sandbox;
#[cfg(test)]
mod tests;

pub use agent::{
    AgentExecError, AgentExecutor, AgentRunRequest, AgentRunResult, AgentWarrantPayload,
    HttpAgentExecutor,
};
pub use cli::{
    CliRunInput, CliRunLimits, CliRunOutput, CliRunWarrant, CliRunnerActivities,
    LedgerCliWarrantVerifier,
};
pub use data::{
    ExternalizeInput, ExternalizeRequest, HydrateInput, LoopHttpKeyCheck, PartitionBlobInput,
    PartitionBlobOutput, ShapeInput, ShapeOperation,
};
pub(crate) use data::{combine_batches, data_code};
use data::{data_error, hydrate};
pub use poll::{PollTickInput, PollTickOutput};
pub use request::HttpInput;
pub use sandbox::SandboxRunInput;

#[derive(Clone)]
pub struct WorkerServices {
    pub worker_threads: Option<usize>,
    pub connect_schema_cache_ttl: Option<Duration>,
    pub agent_task_queue: Option<String>,
    pub org_runner_queues: std::collections::BTreeMap<String, String>,
    pub blob_store: Arc<dyn BlobStore>,
    pub blob_threshold_bytes: usize,
    pub dedupe_store: Arc<dyn DedupeStore>,
    pub http_client: HttpClient,
    pub dev_secret_bindings:
        std::collections::BTreeMap<(String, String), crate::secrets::BoundSecret>,
    pub sandbox: flows_sandbox::WasmSandbox,
    pub agent_executor: Option<Arc<dyn AgentExecutor>>,
    pub tenant_limiter: TenantConcurrencyLimiter,
    pub tenant_acquire_timeout: Duration,
    pub connector_rate_limiter: ConnectorRateLimiter,
}

impl Default for WorkerServices {
    fn default() -> Self {
        Self {
            worker_threads: None,
            connect_schema_cache_ttl: None,
            agent_task_queue: None,
            org_runner_queues: Default::default(),
            sandbox: flows_sandbox::WasmSandbox::new(),
            agent_executor: None,
            tenant_limiter: TenantConcurrencyLimiter::default(),
            tenant_acquire_timeout: DEFAULT_ACQUIRE_TIMEOUT,
            connector_rate_limiter: ConnectorRateLimiter::default(),
            blob_store: Arc::new(InMemoryBlobStore::new()),
            blob_threshold_bytes: DEFAULT_EXTERNALIZE_THRESHOLD_BYTES,
            dedupe_store: Arc::new(InMemoryDedupeStore::new()),
            http_client: HttpClient::new(HttpClientConfig::default())
                .expect("valid default HttpClientConfig"),
            dev_secret_bindings: Default::default(),
        }
    }
}

pub struct FlowActivities {
    pub connect: ConnectClient,
    pub ledger: ActionLedgerClient,
    pub control_plane: ControlPlaneClient,
    pub blob_store: Arc<dyn BlobStore>,
    pub blob_threshold_bytes: usize,
    pub dedupe_store: Arc<dyn DedupeStore>,
    pub http_client: HttpClient,
    pub sandbox: flows_sandbox::WasmSandbox,
    pub agent_executor: Option<Arc<dyn AgentExecutor>>,
    pub tenant_limiter: TenantConcurrencyLimiter,
    pub tenant_acquire_timeout: Duration,
    pub connector_rate_limiter: ConnectorRateLimiter,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub org_id: String,
    pub connect_profile_slug: String,
    pub tool: String,
    pub schema_hash: String,
    pub args: Value,
    pub idempotency_key: Option<String>,
    // Older activity payloads must continue to use live schema discovery.
    #[serde(default)]
    pub read_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enforce_classification: Option<flows_kernel::ir::SideEffects>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Warrant {
    pub token: String,
    pub org_id: String,
    pub action_id: String,
    pub warrant_id: String,
    pub payload_sha256: String,
}

#[derive(Serialize, Deserialize)]
pub struct GovernedCall {
    pub call: ToolCall,
    pub warrant: Warrant,
}

#[derive(Serialize, Deserialize)]
pub struct GovernedResult {
    pub output: Value,
    pub action_id: String,
    pub receipt_id: String,
}

#[derive(Serialize, Deserialize)]
pub struct RegisterRunInput {
    pub org_id: String,
    pub flow_slug: String,
    pub flow_version_id: String,
    pub trigger_event_id: String,
    pub trigger_payload: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub person_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_run_record_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_on_withdrawal: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_embedded_child: Option<bool>,
}

#[derive(Serialize, Deserialize)]
pub struct CompleteAction {
    pub action_id: String,
    pub org_id: String,
    pub payload_sha256: String,
    pub warrant_token: String,
    pub outcome: String,
    pub error_code: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct CompleteActionResult {
    pub action_id: String,
    pub status: String,
    pub receipt_id: String,
}

impl CompleteActionResult {
    pub(crate) fn error_code(&self, cause: &'static str) -> &'static str {
        if self.status == "outcome_unknown" && cause != "LEDGER_COMPLETION_UNCONFIRMED" {
            "GOVERNED_OUTCOME_UNKNOWN"
        } else {
            cause
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct Proposal {
    pub org_id: String,
    pub node_id: String,
    pub spec: Value,
}

#[derive(Serialize, Deserialize)]
pub struct ActionState {
    pub status: String,
    pub action_id: String,
    pub payload_sha256: String,
    pub warrant: Option<Value>,
    pub approval_url: String,
    pub receipt_id: Option<String>,
}

impl ActionState {
    fn from_snapshot(
        action: ActionSnapshot,
        warrant: Option<String>,
        receipt_id: Option<String>,
    ) -> Result<Self, ActivityError> {
        let state = Self {
            status: action.status,
            action_id: action.id,
            payload_sha256: action.payload_sha256,
            warrant: warrant.map(|token| crate::ledger::warrant_reference(Value::String(token))),
            approval_url: action.approval_url,
            receipt_id,
        };
        if state
            .warrant
            .as_ref()
            .and_then(Value::as_str)
            .is_some_and(|s| s.starts_with("war_v1."))
        {
            return Err(failure("RAW_SECRET_IN_RESPONSE", true));
        }
        Ok(state)
    }
}

#[derive(Serialize, Deserialize)]
pub struct StepRecord {
    pub org_id: String,
    pub run_id: String,
    pub body: Value,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub skip_run_id_backfill: bool,
}

#[derive(Serialize, Deserialize)]
pub struct StepBatch {
    pub org_id: String,
    pub run_id: String,
    pub steps: Vec<Value>,
}

fn failure(code: &'static str, permanent: bool) -> ActivityError {
    failure_with_message(code, code, permanent)
}

fn failure_with_message(
    code: &'static str,
    message: impl Into<String>,
    permanent: bool,
) -> ActivityError {
    ApplicationFailure::builder(message.into())
        .type_name(code.to_owned())
        .non_retryable(permanent)
        .build()
        .into()
}

fn connect_error(error: ConnectError) -> ActivityError {
    failure(error.code(), error.is_provably_pre_send())
}

fn transient(error: &LedgerError) -> bool {
    match error {
        LedgerError::Http(_) => true,
        LedgerError::Refused(status) => {
            status.is_server_error() || *status == StatusCode::TOO_MANY_REQUESTS
        }
        _ => false,
    }
}

fn ledger_error(error: LedgerError) -> ActivityError {
    failure("LEDGER_ERROR", !transient(&error))
}

async fn verify(ledger: &ActionLedgerClient, warrant: &Warrant) -> Result<(), &'static str> {
    let verified = ledger
        .verify_warrant(&warrant.token)
        .await
        .map_err(|_| "WARRANT_INVALID")?;
    if verified.org_id.is_some_and(|org| org != warrant.org_id) {
        return Err("WARRANT_ORG_MISMATCH");
    }
    if verified.action_id != warrant.action_id
        || verified.warrant_id != warrant.warrant_id
        || verified.payload_sha256 != warrant.payload_sha256
    {
        return Err("WARRANT_INVALID");
    }
    Ok(())
}

enum CompletionAttempt {
    First,
    Retry,
    Compensation,
}

fn receipt_matches(action: &ActionSnapshot, receipt: &ReceiptRecord) -> bool {
    receipt.action_id.as_ref() == Some(&action.id)
        && receipt.org_id == action.org_id
        && receipt
            .payload_sha256
            .as_ref()
            .is_none_or(|digest| digest == &action.payload_sha256)
        && !receipt.id.trim().is_empty()
}

impl CompleteAction {
    pub fn new(warrant: Warrant, outcome: &str, error_code: Option<&str>) -> Self {
        Self {
            action_id: warrant.action_id,
            org_id: warrant.org_id,
            payload_sha256: warrant.payload_sha256,
            warrant_token: warrant.token,
            outcome: outcome.into(),
            error_code: error_code.map(str::to_owned),
        }
    }

    async fn compensate(
        &self,
        ledger: &ActionLedgerClient,
    ) -> Result<CompleteActionResult, ActivityError> {
        self.attempt(ledger, CompletionAttempt::Compensation)
            .await
            .map_err(ledger_error)
    }

    async fn attempt(
        &self,
        ledger: &ActionLedgerClient,
        attempt: CompletionAttempt,
    ) -> Result<CompleteActionResult, LedgerError> {
        let expected = match self.outcome.as_str() {
            "unknown" => "outcome_unknown",
            status @ ("succeeded" | "failed") => status,
            _ => return Err(LedgerError::Response),
        };
        let token = if self.warrant_token.starts_with("sha256:") {
            let detail = ledger.get_action(&self.action_id).await?;
            if detail.warrant.is_none() {
                return match attempt {
                    CompletionAttempt::First => Err(LedgerError::Response),
                    CompletionAttempt::Retry => self.reconcile(detail, Some(expected)),
                    CompletionAttempt::Compensation => self.reconcile(detail, None),
                };
            }
            detail.resolve_warrant(&self.org_id, &self.action_id, &self.warrant_token)?
        } else {
            self.warrant_token.clone()
        };
        let mut body = json!({"warrant": token, "outcome": self.outcome});
        if let Some(code) = &self.error_code {
            body["errorCode"] = json!(code);
        }
        match ledger.complete(&self.action_id, &body).await {
            Ok(response) if response.action.status == expected => {
                self.confirm(response.action, response.receipt)
            }
            Ok(_) => Err(LedgerError::Response),
            Err(LedgerError::Refused(StatusCode::CONFLICT))
                if !matches!(attempt, CompletionAttempt::First) =>
            {
                let detail = ledger.get_action(&self.action_id).await?;
                self.reconcile(
                    detail,
                    matches!(attempt, CompletionAttempt::Retry).then_some(expected),
                )
            }
            Err(error) => Err(error),
        }
    }

    fn reconcile(
        &self,
        detail: ActionDetailResponse,
        expected: Option<&str>,
    ) -> Result<CompleteActionResult, LedgerError> {
        let status = detail.action.status.as_str();
        if !matches!(status, "succeeded" | "failed" | "outcome_unknown")
            || expected.is_some_and(|s| s != status)
        {
            return Err(LedgerError::Response);
        }
        let verb = format!("action.{status}");
        let receipt = detail
            .receipts
            .into_iter()
            .rev()
            .find(|r| r.verb == verb)
            .ok_or(LedgerError::Response)?;
        self.confirm(detail.action, receipt)
    }

    fn confirm(
        &self,
        action: ActionSnapshot,
        receipt: ReceiptRecord,
    ) -> Result<CompleteActionResult, LedgerError> {
        if action.id != self.action_id
            || action.org_id != self.org_id
            || action.payload_sha256 != self.payload_sha256
            || !receipt_matches(&action, &receipt)
        {
            return Err(LedgerError::Response);
        }
        Ok(CompleteActionResult {
            action_id: action.id,
            status: action.status,
            receipt_id: receipt.id,
        })
    }

    async fn seal(
        &self,
        ledger: &ActionLedgerClient,
        backoff_ms: &[u64],
    ) -> Result<CompleteActionResult, LedgerError> {
        let mut result = self.attempt(ledger, CompletionAttempt::First).await;
        for &delay in backoff_ms {
            if !result.as_ref().is_err_and(transient) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(delay)).await;
            result = self.attempt(ledger, CompletionAttempt::Retry).await;
        }
        result
    }
}

async fn execute_governed_tool(
    ledger: &ActionLedgerClient,
    connect: &ConnectClient,
    input: GovernedCall,
) -> Result<GovernedResult, ActivityError> {
    let GovernedCall { call, mut warrant } = input;
    if warrant.org_id != call.org_id {
        return Err(failure("WARRANT_ORG_MISMATCH", true));
    }
    warrant.token = ledger
        .resolve_warrant(&warrant.org_id, &warrant.action_id, &warrant.token)
        .await
        .map_err(|_| failure("WARRANT_INVALID", true))?;
    let claims =
        decode_unverified_claims(&warrant.token).map_err(|_| failure("WARRANT_INVALID", true))?;
    if claims.org_id != call.org_id {
        return Err(failure("WARRANT_ORG_MISMATCH", true));
    }
    if claims.action_id != warrant.action_id
        || claims.warrant_id != warrant.warrant_id
        || claims.payload_sha256 != warrant.payload_sha256
    {
        return Err(failure("WARRANT_INVALID", true));
    }
    verify(ledger, &warrant)
        .await
        .map_err(|code| failure(code, true))?;
    let policy = CallPolicy {
        require_read_only: call.enforce_classification == Some(flows_kernel::ir::SideEffects::None),
        require_idempotent: call.enforce_classification
            == Some(flows_kernel::ir::SideEffects::Idempotent),
    };
    let prepared = connect
        .prepare_classified(
            &call.org_id,
            &call.connect_profile_slug,
            &call.tool,
            &call.schema_hash,
            call.args,
            LiveCallOptions {
                idempotency_key: Some(&warrant.action_id),
                policy,
            },
        )
        .await;
    let (outcome, result) = match prepared {
        Err(error) => ("failed", Err(error.code())),
        Ok(prepared) => match verify(ledger, &warrant).await {
            Err(code) => {
                drop(prepared);
                ("failed", Err(code))
            }
            Ok(()) => match prepared.invoke().await {
                Ok(output) => ("succeeded", Ok(output)),
                Err(error) => ("unknown", Err(error.code())),
            },
        },
    };
    let completion = CompleteAction::new(warrant, outcome, result.as_ref().err().copied());
    match (result, completion.seal(ledger, &[100, 200, 400, 800]).await) {
        (Ok(output), Ok(sealed)) => Ok(GovernedResult {
            output,
            action_id: sealed.action_id,
            receipt_id: sealed.receipt_id,
        }),
        (Err(code), Ok(sealed)) => Err(ApplicationFailure::builder(code)
            .type_name(sealed.error_code(code).to_owned())
            .non_retryable(true)
            .details(sealed.receipt_id)
            .build()
            .into()),
        (Err(code @ ("WARRANT_INVALID" | "WARRANT_ORG_MISMATCH")), Err(_)) => {
            Err(failure(code, true))
        }
        (_, Err(LedgerError::Response)) => Err(failure("ACTION_MISMATCH", true)),
        (_, Err(_)) => Err(failure("LEDGER_COMPLETION_UNCONFIRMED", true)),
    }
}

fn http_connector_key(url: &str) -> String {
    let parsed = reqwest::Url::parse(url).ok();
    let host = parsed
        .as_ref()
        .and_then(reqwest::Url::host_str)
        .unwrap_or("unknown");
    format!("http:{host}")
}

impl FlowActivities {
    pub(crate) fn new(
        services: &WorkerServices,
        connect: ConnectClient,
        ledger: ActionLedgerClient,
        control_plane: ControlPlaneClient,
    ) -> Self {
        Self {
            connect,
            ledger,
            control_plane,
            blob_store: services.blob_store.clone(),
            blob_threshold_bytes: services.blob_threshold_bytes,
            dedupe_store: services.dedupe_store.clone(),
            http_client: services.http_client.clone(),
            sandbox: services.sandbox.clone(),
            agent_executor: services.agent_executor.clone(),
            tenant_limiter: services.tenant_limiter.clone(),
            tenant_acquire_timeout: services.tenant_acquire_timeout,
            connector_rate_limiter: services.connector_rate_limiter.clone(),
        }
    }

    async fn acquire_connector(
        &self,
        org: &str,
        key: &str,
    ) -> Result<TenantConcurrencyPermit, ActivityError> {
        if let Err(delay) = self.connector_rate_limiter.check(org, key) {
            let code = "CONNECTOR_RATE_LIMITED";
            return Err(ApplicationFailure::builder(code)
                .type_name(code.to_owned())
                .non_retryable(false)
                .next_retry_delay(delay)
                .build()
                .into());
        }
        self.tenant_limiter
            .try_acquire_or_wait(org, self.tenant_acquire_timeout)
            .await
            .map_err(|err| failure(err.code(), false))
    }

    async fn externalize(&self, org_id: &str, value: Value) -> Result<Value, ActivityError> {
        externalize_if_large(
            &*self.blob_store,
            org_id,
            value,
            self.blob_threshold_bytes
                .min(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES),
        )
        .await
        .map_err(data_error)
    }
}

#[activities]
impl FlowActivities {
    #[activity(name = "agent.run")]
    pub async fn agent_run(
        self: Arc<Self>,
        _ctx: ActivityContext,
        req: AgentRunRequest,
    ) -> Result<AgentRunResult, ActivityError> {
        self.run_agent(req).await
    }

    #[activity(name = "sandbox.run")]
    pub async fn sandbox_run(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: SandboxRunInput,
    ) -> Result<Value, ActivityError> {
        if ctx.info().is_local {
            return self
                .run_sandbox_with_cancel(input, ctx.cancelled(), true)
                .await;
        }
        let heartbeat = async {
            let mut interval = tokio::time::interval_at(
                tokio::time::Instant::now() + Duration::from_millis(100),
                Duration::from_millis(100),
            );
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let _ = ctx.record_heartbeat(()).await;
            }
        };
        tokio::select! {
            biased;
            res = self.run_sandbox_with_cancel(input, ctx.cancelled(), false) => res,
            _ = heartbeat => Err(ActivityError::cancelled()),
        }
    }

    #[activity(name = "blob.externalize")]
    pub async fn externalize_blob(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: ExternalizeRequest,
    ) -> Result<Value, ActivityError> {
        input
            .execute(
                &*self.blob_store,
                self.blob_threshold_bytes
                    .min(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES),
            )
            .await
            .map_err(data_error)
    }

    #[activity(name = "blob.hydrate")]
    pub async fn hydrate_blob(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: HydrateInput,
    ) -> Result<Value, ActivityError> {
        hydrate_if_ref(&*self.blob_store, &input.org_id, input.value)
            .await
            .map_err(data_error)
    }

    #[activity(name = "blob.partition")]
    pub async fn partition_blob(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: PartitionBlobInput,
    ) -> Result<PartitionBlobOutput, ActivityError> {
        input
            .execute(
                &*self.blob_store,
                self.blob_threshold_bytes
                    .min(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES),
            )
            .await
    }

    #[activity(name = "data.shape")]
    pub async fn shape_data(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: ShapeInput,
    ) -> Result<Value, ActivityError> {
        let info = ctx.info();
        let owner_raw = json!({
            "workflowId": info.workflow_id.as_deref().unwrap_or_default(),
            "runId": info.workflow_run_id.as_deref().unwrap_or_default(),
            "activityId": &info.activity_id,
        });
        let owner_id = canonical_digest("archway.flows.dedupe_owner.v1", &owner_raw)
            .map_err(|_| failure("DATA_ERROR", true))?;
        let output = input
            .operation
            .execute(
                &input.org_id,
                &*self.blob_store,
                &*self.dedupe_store,
                &owner_id,
            )
            .await
            .map_err(data_error)?;
        self.externalize(&input.org_id, output).await
    }

    async fn run_http_request(&self, input: HttpInput) -> Result<Value, ActivityError> {
        let _permit = self
            .acquire_connector(&input.org_id, &http_connector_key(&input.url))
            .await?;
        let check_dedupe_deadline = |deadline_ms: Option<i64>| -> Result<(), ActivityError> {
            let Some(deadline_ms) = deadline_ms else {
                return Ok(());
            };
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()
                .and_then(|d| i64::try_from(d.as_millis()).ok())
                .ok_or_else(|| failure("IDEMPOTENCY_WINDOW_EXCEEDED", true))?;
            if now_ms >= deadline_ms {
                return Err(failure("IDEMPOTENCY_WINDOW_EXCEEDED", true));
            }
            Ok(())
        };
        let dedupe_deadline = input.idempotency_dedupe_deadline_ms;
        let dedupe_fields = (
            input.idempotency_dedupe_scope.as_deref(),
            input.idempotency_dedupe_key.as_deref(),
            input.idempotency_dedupe_owner.as_deref(),
        );
        match dedupe_fields {
            (Some(scope), Some(key_hash), Some(owner)) => {
                check_dedupe_deadline(dedupe_deadline)?;
                let mut attempt = 0u32;
                let decision = loop {
                    check_dedupe_deadline(dedupe_deadline)?;
                    match self
                        .dedupe_store
                        .check_and_mark_owned(
                            &input.org_id,
                            scope,
                            key_hash,
                            crate::workflow::HTTP_DEDUPE_TTL_SEC,
                            owner,
                        )
                        .await
                    {
                        Ok(decision) => break decision,
                        Err(flows_data::DataError::BackendUnavailable) if attempt < 2 => {
                            let delay_ms = if attempt == 0 { 150 } else { 400 };
                            attempt += 1;
                            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                        }
                        Err(err) => return Err(data_error(err)),
                    }
                };
                if decision == flows_data::DedupeDecision::Duplicate {
                    return Err(failure("DUPLICATE_IDEMPOTENCY_KEY", true));
                }
                check_dedupe_deadline(dedupe_deadline)?;
            }
            (None, None, None) => {}
            _ => return Err(failure("INVALID_CONFIG", true)),
        }
        let org_id = input.org_id.clone();
        let output = input.execute(&self.http_client, &*self.blob_store).await?;
        self.externalize(&org_id, output).await
    }

    #[activity(name = "http.request")]
    pub async fn http_request(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: HttpInput,
    ) -> Result<Value, ActivityError> {
        self.run_http_request(input).await
    }

    #[activity(name = "http.request.v2")]
    pub async fn http_request_v2(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: HttpInput,
    ) -> Result<Value, ActivityError> {
        self.run_http_request(input).await
    }

    #[activity(name = "connect.invoke_tool")]
    pub async fn invoke_tool(
        self: Arc<Self>,
        _ctx: ActivityContext,
        call: ToolCall,
    ) -> Result<Value, ActivityError> {
        let _permit = self
            .acquire_connector(
                &call.org_id,
                &format!("connect:{}", call.connect_profile_slug),
            )
            .await?;
        let args = hydrate(&*self.blob_store, &call.org_id, call.args)
            .await
            .map_err(data_error)?;
        let policy = CallPolicy {
            require_read_only: call.enforce_classification
                == Some(flows_kernel::ir::SideEffects::None),
            require_idempotent: call.enforce_classification
                == Some(flows_kernel::ir::SideEffects::Idempotent),
        };
        let prepared = if call.read_only && call.idempotency_key.is_none() {
            self.connect
                .prepare_read_with_policy(
                    &call.org_id,
                    &call.connect_profile_slug,
                    &call.tool,
                    &call.schema_hash,
                    args,
                    policy,
                )
                .await
        } else {
            self.connect
                .prepare_classified(
                    &call.org_id,
                    &call.connect_profile_slug,
                    &call.tool,
                    &call.schema_hash,
                    args,
                    LiveCallOptions {
                        idempotency_key: call.idempotency_key.as_deref(),
                        policy,
                    },
                )
                .await
        };
        let output = prepared
            .map_err(connect_error)?
            .invoke()
            .await
            .map_err(connect_error)?;
        self.externalize(&call.org_id, output).await
    }

    #[activity(name = "ledger.propose_action")]
    pub async fn propose_action(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: Proposal,
    ) -> Result<ActionState, ActivityError> {
        let workflow_id = ctx
            .info()
            .workflow_id
            .as_deref()
            .ok_or_else(|| failure("INVALID_ARGS", true))?;
        let key = format!("{workflow_id}:{}", input.node_id);
        let spec = input.spec;
        let digest = canonical_digest(
            "action_ledger.action_payload.v1",
            &json!({
                "action": spec["action"], "target": spec["target"], "input": spec["input"],
                "amountCents": spec["amountCents"], "currency": spec["currency"]
            }),
        )
        .map_err(|_| failure("INVALID_ARGS", true))?;
        let res = self
            .ledger
            .propose_action(&spec, &key)
            .await
            .map_err(ledger_error)?;
        if res.action.org_id != input.org_id
            || res.action.payload_sha256 != digest
            || res.action.action != spec["action"]
        {
            return Err(failure("ACTION_MISMATCH", true));
        }
        ActionState::from_snapshot(res.action, res.warrant, Some(res.receipt.id))
    }

    #[activity(name = "ledger.poll_action")]
    pub async fn poll_action(
        self: Arc<Self>,
        _ctx: ActivityContext,
        action_id: String,
    ) -> Result<ActionState, ActivityError> {
        let res = self
            .ledger
            .get_action(&action_id)
            .await
            .map_err(ledger_error)?;
        if res.action.id != action_id {
            return Err(failure("ACTION_MISMATCH", true));
        }
        let receipt_id = res.receipts.last().map(|r| r.id.clone());
        ActionState::from_snapshot(res.action, res.warrant, receipt_id)
    }

    #[activity(name = "ledger.execute_governed_tool")]
    pub async fn execute_governed_tool(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: GovernedCall,
    ) -> Result<GovernedResult, ActivityError> {
        let org_id = input.call.org_id.clone();
        let mut result = execute_governed_tool(&self.ledger, &self.connect, input).await?;
        result.output = externalize_if_large(
            &*self.blob_store,
            &org_id,
            result.output,
            self.blob_threshold_bytes
                .min(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES),
        )
        .await
        .map_err(|error| {
            let code = data::data_code(&error);
            ApplicationFailure::builder(code)
                .type_name(code.to_owned())
                .non_retryable(true)
                .details(result.receipt_id.clone())
                .build()
        })?;
        Ok(result)
    }

    #[activity(name = "ledger.complete_action")]
    pub async fn complete_action(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: CompleteAction,
    ) -> Result<CompleteActionResult, ActivityError> {
        input.compensate(&self.ledger).await
    }

    #[activity(name = "control_plane.register_run")]
    pub async fn register_run(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: RegisterRunInput,
    ) -> Result<String, ActivityError> {
        let info = ctx.info();
        let workflow_id = input
            .workflow_id
            .as_deref()
            .filter(|id| !id.trim().is_empty())
            .or_else(|| {
                info.workflow_id
                    .as_deref()
                    .filter(|id| !id.trim().is_empty())
            })
            .ok_or_else(|| failure("INVALID_ARGS", true))?;
        let run_id = input
            .run_id
            .as_deref()
            .filter(|id| !id.trim().is_empty())
            .or_else(|| {
                info.workflow_run_id
                    .as_deref()
                    .filter(|id| !id.trim().is_empty())
            })
            .ok_or_else(|| failure("INVALID_ARGS", true))?;
        self.control_plane
            .register_run(
                &input.org_id,
                &input.flow_slug,
                &input.flow_version_id,
                workflow_id,
                run_id,
                &input.trigger_event_id,
                input.trigger_payload,
                input.person_key.as_deref(),
                input.parent_run_record_id.as_deref(),
                input.cancel_on_withdrawal,
                input.is_embedded_child,
            )
            .await
            .map_err(|err| match err {
                crate::control_plane::ControlPlaneError::Rejected(
                    reqwest::StatusCode::TOO_MANY_REQUESTS,
                ) => failure("QUOTA_EXCEEDED", true),
                crate::control_plane::ControlPlaneError::Rejected(
                    reqwest::StatusCode::BAD_REQUEST
                    | reqwest::StatusCode::FORBIDDEN
                    | reqwest::StatusCode::NOT_FOUND,
                ) => failure("RUN_REGISTER_REJECTED", true),
                _ => failure("RUN_REGISTER_FAILED", false),
            })
    }

    #[activity(name = "control_plane.record_steps_batch")]
    pub async fn record_steps_batch(
        self: Arc<Self>,
        ctx: ActivityContext,
        mut batch: StepBatch,
    ) -> Result<(), ActivityError> {
        if let Some(wf_run_id) = ctx
            .info()
            .workflow_run_id
            .as_deref()
            .filter(|id| !id.trim().is_empty())
        {
            for step in &mut batch.steps {
                if let Some(obj) = step.as_object_mut() {
                    obj.insert(
                        "temporal_run_id".into(),
                        Value::String(wf_run_id.to_owned()),
                    );
                }
            }
        }
        self.control_plane
            .record_steps_batch(&batch.org_id, &batch.run_id, batch.steps)
            .await
            .map_err(|_| failure("STEP_RECORD_FAILED", false))
    }

    #[activity(name = "poll.execute_tick")]
    pub async fn execute_poll_tick(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: PollTickInput,
    ) -> Result<PollTickOutput, ActivityError> {
        self.run_poll_tick(input).await
    }

    #[activity(name = "control_plane.record_step")]
    pub async fn record_step(
        self: Arc<Self>,
        ctx: ActivityContext,
        mut step: StepRecord,
    ) -> Result<(), ActivityError> {
        if !step.skip_run_id_backfill
            && let Some(wf_run_id) = ctx
                .info()
                .workflow_run_id
                .as_deref()
                .filter(|id| !id.trim().is_empty())
            && let Some(obj) = step.body.as_object_mut()
        {
            obj.insert(
                "temporal_run_id".into(),
                Value::String(wf_run_id.to_owned()),
            );
        }
        self.control_plane
            .record_step(&step.org_id, &step.run_id, step.body)
            .await
            .map_err(|_| failure("STEP_RECORD_FAILED", false))
    }
}

#[cfg(test)]
mod http_dedupe_tests {
    use super::*;
    use axum::{Json, Router, routing::post};
    use flows_data::{DataError, DedupeDecision, DedupeStore, InMemoryDedupeStore};
    use flows_http::{DnsResolver, HttpClient, HttpClientConfig, HttpError, SsrfPolicy};
    use serde_json::json;
    use std::{
        collections::BTreeMap,
        net::SocketAddr,
        sync::atomic::{AtomicUsize, Ordering},
    };
    use tokio::net::TcpListener;

    struct FixedDns(SocketAddr);
    #[async_trait::async_trait]
    impl DnsResolver for FixedDns {
        async fn resolve(&self, _host: &str, _port: u16) -> Result<Vec<SocketAddr>, HttpError> {
            Ok(vec![self.0])
        }
    }

    struct FlakyDedupeStore {
        calls: AtomicUsize,
        inner: InMemoryDedupeStore,
    }
    #[async_trait::async_trait]
    impl DedupeStore for FlakyDedupeStore {
        async fn check_and_mark(
            &self,
            org_id: &str,
            scope_key: &str,
            key_hash: &str,
            ttl_sec: u64,
        ) -> Result<DedupeDecision, DataError> {
            self.inner
                .check_and_mark(org_id, scope_key, key_hash, ttl_sec)
                .await
        }

        async fn check_and_mark_owned(
            &self,
            org_id: &str,
            scope_key: &str,
            key_hash: &str,
            ttl_sec: u64,
            owner_id: &str,
        ) -> Result<DedupeDecision, DataError> {
            if self.calls.fetch_add(1, Ordering::AcqRel) < 2 {
                return Err(DataError::BackendUnavailable);
            }
            self.inner
                .check_and_mark_owned(org_id, scope_key, key_hash, ttl_sec, owner_id)
                .await
        }
    }

    fn make_worker_activities(
        addr: SocketAddr,
        dedupe_store: Arc<dyn DedupeStore>,
    ) -> FlowActivities {
        let http_client = HttpClient::new(HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [addr].into(),
                ..SsrfPolicy::default()
            },
            ..HttpClientConfig::default()
        })
        .unwrap()
        .with_dns_resolver(Arc::new(FixedDns(addr)));
        let services = WorkerServices {
            http_client,
            dedupe_store,
            ..WorkerServices::default()
        };
        FlowActivities::new(
            &services,
            crate::connect::ConnectClient::new("http://127.0.0.1:1", "tok"),
            crate::ledger::ActionLedgerClient::new("http://127.0.0.1:1", "tok").unwrap(),
            crate::control_plane::ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        )
    }

    #[tokio::test]
    async fn http_dedupe_retries_transient_outage_and_enforces_cross_worker_atomicity() {
        let hits = Arc::new(AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route(
            "/write",
            post(move || {
                let hits_srv = Arc::clone(&hits_srv);
                async move {
                    hits_srv.fetch_add(1, Ordering::AcqRel);
                    Json(json!({"ok": true}))
                }
            }),
        );
        let srv = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let shared_store = Arc::new(FlakyDedupeStore {
            calls: AtomicUsize::new(0),
            inner: InMemoryDedupeStore::new(),
        });
        let worker_a =
            make_worker_activities(addr, Arc::clone(&shared_store) as Arc<dyn DedupeStore>);
        let worker_b = make_worker_activities(addr, shared_store as Arc<dyn DedupeStore>);

        let make_req = |owner: &str| HttpInput {
            org_id: "org_multi".into(),
            connect_profile_slug: Some("primary".into()),
            method: "POST".into(),
            url: format!("http://sink.test:{}/write", addr.port()),
            headers: BTreeMap::new(),
            body: Some(json!({"x": 1})),
            side_effects: Some(flows_kernel::ir::SideEffects::NonIdempotent),
            paginate: None,
            pagination: None,
            max_pages: None,
            idempotency_dedupe_scope: Some("_http_idemp:0123456789abcdef0123456789abcdef".into()),
            idempotency_dedupe_key: Some("a".repeat(64)),
            idempotency_dedupe_owner: Some(owner.into()),
            idempotency_dedupe_deadline_ms: None,
        };

        // Expired activity-level deadline rejects before claiming or dispatching HTTP
        let mut expired_req = make_req("owner_expired");
        expired_req.idempotency_dedupe_deadline_ms = Some(1);
        let expired_res = worker_a.run_http_request(expired_req).await;
        let Err(ActivityError::Application(expired_failure)) = expired_res else {
            panic!("expected IDEMPOTENCY_WINDOW_EXCEEDED failure, got {expired_res:?}");
        };
        assert_eq!(
            expired_failure.type_name(),
            Some("IDEMPOTENCY_WINDOW_EXCEEDED")
        );
        assert!(expired_failure.is_non_retryable());
        assert_eq!(hits.load(Ordering::Acquire), 0);

        // Worker A retries past 2 transient BackendUnavailable errors and succeeds once
        let ok = worker_a.run_http_request(make_req("owner_a")).await;
        assert!(
            ok.is_ok(),
            "transient dedupe outage should retry cleanly: {ok:?}"
        );
        assert_eq!(hits.load(Ordering::Acquire), 1);

        // Worker B with a different owner hits the same shared DedupeStore and fails closed
        let dup = worker_b.run_http_request(make_req("owner_b")).await;
        let Err(ActivityError::Application(failure)) = dup else {
            panic!("expected DUPLICATE_IDEMPOTENCY_KEY application failure, got {dup:?}");
        };
        assert_eq!(failure.type_name(), Some("DUPLICATE_IDEMPOTENCY_KEY"));
        assert!(failure.is_non_retryable());
        assert_eq!(hits.load(Ordering::Acquire), 1);

        // Delayed blob hydration and delayed secret resolution must NOT dispatch after deadline_ms
        struct SlowBlobStore;
        #[async_trait::async_trait]
        impl flows_data::BlobStore for SlowBlobStore {
            async fn put(
                &self,
                _org_id: &str,
                _bytes: bytes::Bytes,
            ) -> Result<flows_data::BlobRef, flows_data::DataError> {
                unreachable!()
            }
            async fn get(
                &self,
                _org_id: &str,
                _blob_ref: &flows_data::BlobRef,
            ) -> Result<bytes::Bytes, flows_data::DataError> {
                tokio::time::sleep(Duration::from_millis(80)).await;
                Ok(bytes::Bytes::from_static(br#"{"hydrated":true}"#))
            }
        }
        struct SlowSecretResolver;
        #[async_trait::async_trait]
        impl flows_http::SecretResolver for SlowSecretResolver {
            async fn resolve_for_host(
                &self,
                _org_id: &str,
                _secret_ref: &str,
                _target_host: &str,
            ) -> Result<flows_http::SecretValue, flows_http::HttpError> {
                tokio::time::sleep(Duration::from_millis(80)).await;
                Ok(flows_http::SecretValue::new("resolved-token"))
            }
        }

        let slow_http_client = HttpClient::new(HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [addr].into(),
                ..SsrfPolicy::default()
            },
            ..HttpClientConfig::default()
        })
        .unwrap()
        .with_dns_resolver(Arc::new(FixedDns(addr)))
        .with_secret_resolver(Arc::new(SlowSecretResolver));
        let slow_services = WorkerServices {
            http_client: slow_http_client,
            blob_store: Arc::new(SlowBlobStore),
            dedupe_store: Arc::new(InMemoryDedupeStore::new()),
            ..WorkerServices::default()
        };
        let slow_worker = FlowActivities::new(
            &slow_services,
            crate::connect::ConnectClient::new("http://127.0.0.1:1", "tok"),
            crate::ledger::ActionLedgerClient::new("http://127.0.0.1:1", "tok").unwrap(),
            crate::control_plane::ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        );
        let seed_store = flows_data::InMemoryBlobStore::new();
        let valid_blob_ref = seed_store
            .put(
                "org_multi",
                bytes::Bytes::from_static(br#"{"hydrated":true}"#),
            )
            .await
            .unwrap();
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let mut slow_blob_req = make_req("owner_slow_blob");
        slow_blob_req.body = Some(json!({ "$blobRef": valid_blob_ref }));
        slow_blob_req.idempotency_dedupe_deadline_ms = Some(now_ms + 30);
        let slow_blob_res = slow_worker.run_http_request(slow_blob_req).await;
        let Err(ActivityError::Application(blob_fail)) = slow_blob_res else {
            panic!(
                "expected IDEMPOTENCY_WINDOW_EXCEEDED after slow hydration, got {slow_blob_res:?}"
            );
        };
        assert_eq!(blob_fail.type_name(), Some("IDEMPOTENCY_WINDOW_EXCEEDED"));
        assert!(blob_fail.is_non_retryable());
        assert_eq!(hits.load(Ordering::Acquire), 1);

        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let mut slow_secret_req = make_req("owner_slow_secret");
        slow_secret_req.idempotency_dedupe_key = Some("b".repeat(64));
        slow_secret_req.headers.insert(
            "authorization".into(),
            flows_http::HeaderValueSpec::SecretRef {
                secret_ref: "env:DEMO_KEY".into(),
                prefix: Some("Bearer ".into()),
            },
        );
        slow_secret_req.idempotency_dedupe_deadline_ms = Some(now_ms + 30);
        let slow_secret_res = slow_worker.run_http_request(slow_secret_req).await;
        let Err(ActivityError::Application(secret_fail)) = slow_secret_res else {
            panic!(
                "expected IDEMPOTENCY_WINDOW_EXCEEDED after slow secret resolution, got {slow_secret_res:?}"
            );
        };
        assert_eq!(secret_fail.type_name(), Some("IDEMPOTENCY_WINDOW_EXCEEDED"));
        assert!(secret_fail.is_non_retryable());
        assert_eq!(hits.load(Ordering::Acquire), 1);

        srv.abort();
    }
}
