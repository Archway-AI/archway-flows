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
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use temporalio_common::error::ApplicationFailure;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::{
    connect::{CallPolicy, ConnectClient, ConnectError, LiveCallOptions},
    control_plane::ControlPlaneClient,
    ledger::{
        ActionDetailResponse, ActionLedgerClient, ActionSnapshot, LedgerError, ReceiptRecord,
        STANDALONE_ACTION_PREFIX, STANDALONE_WARRANT_AGENT_ID, WarrantClaims,
        decode_unverified_claims, sign_warrant, verify_warrant_token, warrant_digest,
        warrant_reference,
    },
    limits::{
        ConnectorRateLimiter, DEFAULT_ACQUIRE_TIMEOUT, TenantConcurrencyLimiter,
        TenantConcurrencyPermit,
    },
    shadow::{ShadowContext, ShadowSink},
};

mod agent;
mod cli;
mod data;
mod files;
mod formats;
mod llm;
#[cfg(test)]
mod outbound_testkit;
mod poll;
mod request;
mod sandbox;
#[cfg(test)]
mod tests;

pub use crate::connect::ToolCallOutput;
pub use agent::{
    AGENT_HEARTBEAT_TIMEOUT, AGENT_LOOP_MODE, AGENT_LOOP_TRANSCRIPT_DOMAIN, AgentExecError,
    AgentExecutor, AgentLoopFailureEvidence, AgentLoopToolCall, AgentLoopWarrantPayload,
    AgentRunRequest, AgentRunResult, AgentWarrantPayload, HttpAgentExecutor, MutationPolicy,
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
pub use files::FileTransformInput;
pub use llm::{LlmCompleteInput, LlmCompleteResult, LlmProvider, LlmSpec, LlmUsage};
pub use poll::{PollTickInput, PollTickOutput};
pub use request::HttpInput;
pub use sandbox::SandboxRunInput;

#[derive(Clone)]
pub struct WorkerServices {
    pub worker_threads: Option<usize>,
    pub connect_schema_cache_ttl: Option<Duration>,
    pub temporal_connect_timeout: Duration,
    pub agent_task_queue: Option<String>,
    pub org_runner_queues: std::collections::BTreeMap<String, String>,
    pub blob_store: Arc<dyn BlobStore>,
    pub blob_threshold_bytes: usize,
    pub dedupe_store: Arc<dyn DedupeStore>,
    pub http_client: HttpClient,
    pub dev_secret_bindings:
        std::collections::BTreeMap<(String, String), crate::secrets::BoundSecret>,
    pub outbound: crate::outbound::OutboundHttp,
    pub sandbox: flows_sandbox::WasmSandbox,
    pub agent_executor: Option<Arc<dyn AgentExecutor>>,
    pub tenant_limiter: TenantConcurrencyLimiter,
    pub tenant_acquire_timeout: Duration,
    pub connector_rate_limiter: ConnectorRateLimiter,
    pub shadow_sink: Option<ShadowSink>,
    pub standalone_approval_secret: Option<String>,
}

impl Default for WorkerServices {
    fn default() -> Self {
        Self {
            worker_threads: None,
            connect_schema_cache_ttl: None,
            temporal_connect_timeout: Duration::ZERO,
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
            outbound: Default::default(),
            shadow_sink: None,
            standalone_approval_secret: None,
        }
    }
}

pub struct FlowActivities {
    pub connect: ConnectClient,
    pub ledger: Option<ActionLedgerClient>,
    pub standalone_approval_secret: Option<String>,
    pub control_plane: ControlPlaneClient,
    pub blob_store: Arc<dyn BlobStore>,
    pub blob_threshold_bytes: usize,
    pub dedupe_store: Arc<dyn DedupeStore>,
    pub http_client: HttpClient,
    pub outbound: crate::outbound::OutboundHttp,
    pub sandbox: flows_sandbox::WasmSandbox,
    pub agent_executor: Option<Arc<dyn AgentExecutor>>,
    pub tenant_limiter: TenantConcurrencyLimiter,
    pub tenant_acquire_timeout: Duration,
    pub connector_rate_limiter: ConnectorRateLimiter,
    pub shadow_sink: Option<ShadowSink>,
    pub has_dev_secret_bindings: bool,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow_slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step_id: Option<String>,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Warrant {
    pub token: String,
    pub org_id: String,
    pub action_id: String,
    pub warrant_id: String,
    pub payload_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claims: Option<WarrantClaims>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StandaloneWarrantRequest {
    pub org_id: String,
    pub action_id: String,
    pub action: String,
    pub payload_sha256: String,
}

#[derive(Serialize, Deserialize)]
pub struct GovernedCall {
    pub call: ToolCall,
    pub warrant: Warrant,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Serialize, Deserialize)]
pub struct GovernedResult {
    pub output: Value,
    pub action_id: String,
    pub receipt_id: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub simulated: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommittedWrite {
    pub completed_action_id: String,
    pub receipt_id: String,
}

impl GovernedResult {
    pub(crate) fn committed_failure(&self, code: &'static str) -> ActivityError {
        ApplicationFailure::builder(code)
            .type_name(code.to_owned())
            .non_retryable(true)
            .details(CommittedWrite {
                completed_action_id: self.action_id.clone(),
                receipt_id: self.receipt_id.clone(),
            })
            .build()
            .into()
    }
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

pub(crate) const SHADOW_COMPENSATION_STATUS: &str = "shadow_released";

#[derive(Serialize, Deserialize)]
pub struct CompleteActionResult {
    pub action_id: String,
    pub status: String,
    pub receipt_id: String,
}

impl CompleteActionResult {
    pub(crate) fn mutated(&self) -> bool {
        matches!(self.status.as_str(), "succeeded" | "completed" | "executed")
    }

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loop_item: Option<u64>,
}

impl Proposal {
    pub(crate) fn key(&self, workflow_id: &str) -> String {
        match self.loop_item {
            Some(index) => format!("{workflow_id}:{}:item:{index}", self.node_id),
            None => format!("{workflow_id}:{}", self.node_id),
        }
    }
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
    let code = error.code();
    let permanent = error.is_provably_pre_send();
    match error.into_detail() {
        Some(detail) => failure_with_message(code, detail, permanent),
        None => failure(code, permanent),
    }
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

#[cfg(test)]
async fn execute_governed_tool(
    ledger: &ActionLedgerClient,
    connect: &ConnectClient,
    input: GovernedCall,
) -> Result<GovernedResult, ActivityError> {
    execute_governed_tool_with_shadow(ledger, connect, None, None, ShadowContext::default(), input)
        .await
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn standalone_receipt_id(org_id: &str, action_id: &str, outcome: &str) -> String {
    format!(
        "local_rcpt_{}",
        &sha256_hex(&format!("{org_id}:{action_id}:{outcome}"))[..16]
    )
}

fn verify_standalone_warrant(
    secret: &str,
    warrant: &Warrant,
    expected_org_id: &str,
) -> Result<WarrantClaims, &'static str> {
    if !warrant.action_id.starts_with(STANDALONE_ACTION_PREFIX) {
        return Err("WARRANT_INVALID");
    }
    if warrant.org_id != expected_org_id {
        return Err("WARRANT_ORG_MISMATCH");
    }
    let claims = warrant.claims.as_ref().ok_or("WARRANT_INVALID")?;
    if claims.org_id != expected_org_id {
        return Err("WARRANT_ORG_MISMATCH");
    }
    if claims.action_id != warrant.action_id
        || claims.warrant_id != warrant.warrant_id
        || claims.payload_sha256 != warrant.payload_sha256
        || claims.agent_id != STANDALONE_WARRANT_AGENT_ID
    {
        return Err("WARRANT_INVALID");
    }
    let expected_token = sign_warrant(claims, secret).map_err(|_| "WARRANT_INVALID")?;
    let expected_digest = warrant_digest(&expected_token);
    if !bool::from(expected_digest.as_bytes().ct_eq(warrant.token.as_bytes())) {
        return Err("WARRANT_INVALID");
    }
    let now_rfc3339 = OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .map_err(|_| "WARRANT_INVALID")?;
    let verified = verify_warrant_token(
        &expected_token,
        secret,
        &now_rfc3339,
        Some(expected_org_id),
        Some(STANDALONE_WARRANT_AGENT_ID),
        Some(&warrant.payload_sha256),
    )
    .map_err(|_| "WARRANT_INVALID")?;
    if verified.action != claims.action
        || verified.action_id != warrant.action_id
        || verified.warrant_id != warrant.warrant_id
    {
        return Err("WARRANT_INVALID");
    }
    Ok(verified)
}

async fn execute_standalone_governed_tool(
    secret: &str,
    connect: &ConnectClient,
    blob_store: Option<&dyn BlobStore>,
    shadow_sink: Option<&ShadowSink>,
    shadow_ctx: ShadowContext,
    input: GovernedCall,
) -> Result<GovernedResult, ActivityError> {
    let GovernedCall { call, warrant } = input;
    verify_standalone_warrant(secret, &warrant, &call.org_id)
        .map_err(|code| failure(code, true))?;
    let (outcome, result) = if let Some(sink) = shadow_sink {
        let args = match blob_store {
            Some(store) => hydrate(store, &call.org_id, call.args)
                .await
                .map_err(data_error)?,
            None => call.args,
        };
        let flow_slug = call
            .flow_slug
            .as_deref()
            .or(shadow_ctx.flow_slug.as_deref())
            .unwrap_or("unknown");
        let run_id = call
            .run_id
            .as_deref()
            .or(shadow_ctx.run_id.as_deref())
            .unwrap_or("unknown");
        let step_id = call
            .step_id
            .as_deref()
            .or(shadow_ctx.step_id.as_deref())
            .unwrap_or(call.tool.as_str());
        match sink
            .sink_connect_mutation(
                &call.org_id,
                &call.connect_profile_slug,
                flow_slug,
                run_id,
                step_id,
                &call.tool,
                args,
                Some(&warrant.action_id),
            )
            .await
        {
            Ok(value) => (
                "succeeded",
                Ok(ToolCallOutput {
                    value,
                    simulated: true,
                }),
            ),
            Err(_) => ("failed", Err(("SHADOW_SINK_ERROR", None))),
        }
    } else {
        let policy = CallPolicy {
            require_read_only: call.enforce_classification
                == Some(flows_kernel::ir::SideEffects::None),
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
        match prepared {
            Err(error) => ("failed", Err((error.code(), error.into_detail()))),
            Ok(prepared) => match verify_standalone_warrant(secret, &warrant, &call.org_id) {
                Err(code) => {
                    drop(prepared);
                    ("failed", Err((code, None)))
                }
                Ok(_) => match prepared.invoke_with_meta().await {
                    Ok(output) => ("succeeded", Ok(output)),
                    Err(error) => ("unknown", Err((error.code(), error.into_detail()))),
                },
            },
        }
    };
    let receipt_id = standalone_receipt_id(&warrant.org_id, &warrant.action_id, outcome);
    match result {
        Ok(output) => {
            if output.simulated && shadow_sink.is_none() {
                tracing::warn!(
                    org_id = %warrant.org_id,
                    action_id = %warrant.action_id,
                    receipt_id = %receipt_id,
                    tool = %call.tool,
                    simulated = true,
                    "standalone governed connect tool executed in demo/simulated mode; no external provider mutation occurred"
                );
            }
            Ok(GovernedResult {
                output: output.value,
                action_id: warrant.action_id,
                receipt_id,
                simulated: output.simulated,
            })
        }
        Err((code, detail)) => Err(ApplicationFailure::builder(
            detail.unwrap_or_else(|| code.to_owned()),
        )
        .type_name(
            if outcome == "unknown" {
                "GOVERNED_OUTCOME_UNKNOWN"
            } else {
                code
            }
            .to_owned(),
        )
        .non_retryable(true)
        .details(receipt_id)
        .build()
        .into()),
    }
}

async fn execute_governed_tool_with_shadow(
    ledger: &ActionLedgerClient,
    connect: &ConnectClient,
    blob_store: Option<&dyn BlobStore>,
    shadow_sink: Option<&ShadowSink>,
    shadow_ctx: ShadowContext,
    input: GovernedCall,
) -> Result<GovernedResult, ActivityError> {
    let GovernedCall { call, mut warrant } = input;
    if warrant.action_id.starts_with(STANDALONE_ACTION_PREFIX) {
        return Err(failure("WARRANT_INVALID", true));
    }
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
    let (outcome, result) = if let Some(sink) = shadow_sink {
        let args = match blob_store {
            Some(store) => hydrate(store, &call.org_id, call.args)
                .await
                .map_err(data_error)?,
            None => call.args,
        };
        let flow_slug = call
            .flow_slug
            .as_deref()
            .or(shadow_ctx.flow_slug.as_deref())
            .unwrap_or("unknown");
        let run_id = call
            .run_id
            .as_deref()
            .or(shadow_ctx.run_id.as_deref())
            .unwrap_or("unknown");
        let step_id = call
            .step_id
            .as_deref()
            .or(shadow_ctx.step_id.as_deref())
            .unwrap_or(call.tool.as_str());
        match sink
            .sink_connect_mutation(
                &call.org_id,
                &call.connect_profile_slug,
                flow_slug,
                run_id,
                step_id,
                &call.tool,
                args,
                Some(&warrant.action_id),
            )
            .await
        {
            Ok(value) => (
                "succeeded",
                Ok(ToolCallOutput {
                    value,
                    simulated: true,
                }),
            ),
            Err(_) => ("failed", Err(("SHADOW_SINK_ERROR", None))),
        }
    } else {
        let policy = CallPolicy {
            require_read_only: call.enforce_classification
                == Some(flows_kernel::ir::SideEffects::None),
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
        match prepared {
            Err(error) => ("failed", Err((error.code(), error.into_detail()))),
            Ok(prepared) => match verify(ledger, &warrant).await {
                Err(code) => {
                    drop(prepared);
                    ("failed", Err((code, None)))
                }
                Ok(()) => match prepared.invoke_with_meta().await {
                    Ok(output) => ("succeeded", Ok(output)),
                    Err(error) => ("unknown", Err((error.code(), error.into_detail()))),
                },
            },
        }
    };
    let completion = CompleteAction::new(
        warrant,
        outcome,
        result.as_ref().err().map(|(code, _)| *code),
    );
    match (result, completion.seal(ledger, &[100, 200, 400, 800]).await) {
        (Ok(output), Ok(sealed)) => {
            if output.simulated && shadow_sink.is_none() {
                tracing::warn!(
                    org_id = %call.org_id,
                    action_id = %sealed.action_id,
                    receipt_id = %sealed.receipt_id,
                    tool = %call.tool,
                    simulated = true,
                    "governed connect tool executed in demo/simulated mode; no external provider mutation occurred"
                );
            }
            Ok(GovernedResult {
                output: output.value,
                action_id: sealed.action_id,
                receipt_id: sealed.receipt_id,
                simulated: output.simulated,
            })
        }
        (Err((code, detail)), Ok(sealed)) => Err(ApplicationFailure::builder(
            detail.unwrap_or_else(|| code.to_owned()),
        )
        .type_name(sealed.error_code(code).to_owned())
        .non_retryable(true)
        .details(sealed.receipt_id)
        .build()
        .into()),
        (Err((code @ ("WARRANT_INVALID" | "WARRANT_ORG_MISMATCH"), _)), Err(_)) => {
            Err(failure(code, true))
        }
        (_, Err(LedgerError::Response)) => Err(failure("ACTION_MISMATCH", true)),
        (_, Err(_)) => Err(failure("LEDGER_COMPLETION_UNCONFIRMED", true)),
    }
}

fn is_read_only_connect_call(call: &ToolCall) -> bool {
    call.read_only
        && call.idempotency_key.is_none()
        && !matches!(
            call.enforce_classification,
            Some(
                flows_kernel::ir::SideEffects::Idempotent
                    | flows_kernel::ir::SideEffects::NonIdempotent
            )
        )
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
        ledger: impl Into<Option<ActionLedgerClient>>,
        control_plane: ControlPlaneClient,
    ) -> Self {
        let ledger = ledger.into();
        // Strict fail-closed: a configured Action Ledger can never be bypassed by standalone mode.
        let standalone_approval_secret = if ledger.is_some() {
            None
        } else {
            services.standalone_approval_secret.clone()
        };
        Self {
            connect,
            ledger,
            standalone_approval_secret,
            control_plane,
            blob_store: services.blob_store.clone(),
            blob_threshold_bytes: services.blob_threshold_bytes,
            dedupe_store: services.dedupe_store.clone(),
            http_client: services.http_client.clone(),
            outbound: services.outbound.clone(),
            sandbox: services.sandbox.clone(),
            agent_executor: services.agent_executor.clone(),
            tenant_limiter: services.tenant_limiter.clone(),
            tenant_acquire_timeout: services.tenant_acquire_timeout,
            connector_rate_limiter: services.connector_rate_limiter.clone(),
            shadow_sink: services.shadow_sink.clone(),
            has_dev_secret_bindings: !services.dev_secret_bindings.is_empty(),
        }
    }

    pub(crate) fn run_issue_standalone_warrant(
        &self,
        req: StandaloneWarrantRequest,
    ) -> Result<Value, ActivityError> {
        if self.ledger.is_some() {
            return Err(failure("STANDALONE_APPROVAL_DISABLED", true));
        }
        let secret = self
            .standalone_approval_secret
            .as_deref()
            .ok_or_else(|| failure("LEDGER_UNCONFIGURED", true))?;
        if !req.action_id.starts_with(STANDALONE_ACTION_PREFIX) {
            return Err(failure("WARRANT_INVALID", true));
        }
        let warrant_id = format!(
            "local_war_{}",
            &sha256_hex(&format!(
                "{}:{}:{}",
                req.org_id, req.action_id, req.payload_sha256
            ))[..16]
        );
        let now = OffsetDateTime::now_utc();
        let issued_at = (now - time::Duration::seconds(5))
            .format(&Rfc3339)
            .map_err(|_| failure("WARRANT_INVALID", true))?;
        let expires_at = (now + time::Duration::seconds(900))
            .format(&Rfc3339)
            .map_err(|_| failure("WARRANT_INVALID", true))?;
        let claims = WarrantClaims {
            warrant_id,
            action_id: req.action_id,
            org_id: req.org_id,
            agent_id: STANDALONE_WARRANT_AGENT_ID.to_owned(),
            action: req.action,
            payload_sha256: req.payload_sha256,
            issued_at,
            expires_at,
        };
        let token = sign_warrant(&claims, secret).map_err(|_| failure("WARRANT_INVALID", true))?;
        let reference = warrant_reference(Value::String(token));
        if !reference.is_object() || reference.to_string().contains("war_v1.") {
            return Err(failure("RAW_SECRET_IN_RESPONSE", true));
        }
        Ok(reference)
    }

    pub(crate) fn require_ledger(&self) -> Result<&ActionLedgerClient, ActivityError> {
        self.ledger
            .as_ref()
            .ok_or_else(|| failure("LEDGER_UNCONFIGURED", true))
    }

    pub(crate) async fn resolve_agent_warrant_token(
        &self,
        org_id: &str,
        action_id: &str,
        token_digest: &str,
        claims: Option<&WarrantClaims>,
    ) -> Result<String, ActivityError> {
        if let Some(ledger) = &self.ledger {
            return ledger
                .resolve_warrant(org_id, action_id, token_digest)
                .await
                .map_err(|_| failure("WARRANT_INVALID", true));
        }
        let secret = self
            .standalone_approval_secret
            .as_deref()
            .ok_or_else(|| failure("LEDGER_UNCONFIGURED", true))?;
        if !action_id.starts_with(STANDALONE_ACTION_PREFIX) {
            return Err(failure("WARRANT_INVALID", true));
        }
        let claims = claims.ok_or_else(|| failure("WARRANT_INVALID", true))?;
        if claims.org_id != org_id {
            return Err(failure("WARRANT_ORG_MISMATCH", true));
        }
        if claims.action_id != action_id || claims.agent_id != STANDALONE_WARRANT_AGENT_ID {
            return Err(failure("WARRANT_INVALID", true));
        }
        let expected_token =
            sign_warrant(claims, secret).map_err(|_| failure("WARRANT_INVALID", true))?;
        let expected_digest = warrant_digest(&expected_token);
        if !bool::from(expected_digest.as_bytes().ct_eq(token_digest.as_bytes())) {
            return Err(failure("WARRANT_INVALID", true));
        }
        let now_rfc3339 = OffsetDateTime::now_utc()
            .format(&Rfc3339)
            .map_err(|_| failure("WARRANT_INVALID", true))?;
        let verified = verify_warrant_token(
            &expected_token,
            secret,
            &now_rfc3339,
            Some(org_id),
            Some(STANDALONE_WARRANT_AGENT_ID),
            Some(&claims.payload_sha256),
        )
        .map_err(|_| failure("WARRANT_INVALID", true))?;
        if verified.action != claims.action
            || verified.action_id != action_id
            || verified.warrant_id != claims.warrant_id
        {
            return Err(failure("WARRANT_INVALID", true));
        }
        Ok(expected_token)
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

/// Attaches worker-trusted shadow provenance markers onto a `$blobRef` envelope returned
/// ONLY when `ShadowSink::sink_http_mutation` output exceeds the 64 KiB externalization
/// threshold AND the caller opted in via `HttpInput::shadow_provenance_envelope == true`
/// (`HTTP_SHADOW_BLOB_ACTIVITY_CONTRACT_V2_PATCH`). Legacy workflows (`shadow_provenance_envelope == false`)
/// receive the pure 1-field `{ "$blobRef": ... }` envelope so downstream `hydrate_if_ref`
/// never fails with `InvalidBlobRef` during rolling upgrades. Live `HttpInput::execute`
/// responses NEVER call this helper, and `workflow::http::apply_http_shadow_provenance`
/// unwraps the sibling fields back to the exact `{ "$blobRef": ... }` value behind
/// `HTTP_SHADOW_BLOB_ACTIVITY_CONTRACT_V2_PATCH` / `HTTP_SHADOW_BLOB_PROVENANCE_V1_PATCH`.
pub(crate) fn tag_shadow_externalized_http_output(mut value: Value) -> Value {
    if let Some(obj) = value.as_object_mut()
        && obj.len() == 1
        && obj.get("$blobRef").is_some_and(Value::is_object)
    {
        obj.insert("shadow".into(), Value::Bool(true));
        obj.insert("simulated".into(), Value::Bool(true));
        obj.insert(
            "trace".into(),
            json!({
                "shadow": true,
                "simulated": true,
            }),
        );
    }
    value
}

#[activities]
impl FlowActivities {
    #[activity(name = "agent.run")]
    pub async fn agent_run(
        self: Arc<Self>,
        ctx: ActivityContext,
        req: AgentRunRequest,
    ) -> Result<AgentRunResult, ActivityError> {
        let heartbeat = async {
            let mut interval = tokio::time::interval(agent::AGENT_HEARTBEAT_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let _ = ctx.record_heartbeat(()).await;
            }
        };
        self.run_agent_until_cancelled(req, ctx.cancelled(), heartbeat)
            .await
    }

    #[activity(name = "llm.complete")]
    pub async fn llm_complete(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: llm::LlmCompleteInput,
    ) -> Result<llm::LlmCompleteResult, ActivityError> {
        tokio::select! {
            biased;
            _ = ctx.cancelled() => Err(ActivityError::cancelled()),
            result = self.complete_llm(input) => result,
        }
    }

    #[activity(name = "file.transform")]
    pub async fn file_transform(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: files::FileTransformInput,
    ) -> Result<Value, ActivityError> {
        tokio::select! {
            biased;
            _ = ctx.cancelled() => Err(ActivityError::cancelled()),
            result = self.transform_file_with_context(input, ShadowContext::from_activity(&ctx)) => result,
        }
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

    #[cfg(test)]
    async fn run_http_request(&self, input: HttpInput) -> Result<Value, ActivityError> {
        self.run_http_request_with_context(input, ShadowContext::default())
            .await
    }

    pub(crate) async fn run_http_request_with_context(
        &self,
        input: HttpInput,
        shadow_ctx: ShadowContext,
    ) -> Result<Value, ActivityError> {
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
        if let Some(sink) = &self.shadow_sink {
            let method = http::Method::from_bytes(input.method.as_bytes())
                .map_err(|_| failure("INVALID_CONFIG", true))?;
            let method_str = method.as_str().to_ascii_uppercase();
            let is_read_only = ShadowSink::is_read_only_http_method(&method_str)
                && input.side_effects != Some(flows_kernel::ir::SideEffects::NonIdempotent);
            if !is_read_only {
                let body = match input.body {
                    Some(raw_body) => hydrate(&*self.blob_store, &org_id, raw_body)
                        .await
                        .map_err(data_error)?,
                    None => Value::Null,
                };
                check_dedupe_deadline(dedupe_deadline)?;
                let flow_slug = input
                    .flow_slug
                    .as_deref()
                    .or(shadow_ctx.flow_slug.as_deref())
                    .unwrap_or("unknown");
                let run_id = input
                    .run_id
                    .as_deref()
                    .or(shadow_ctx.run_id.as_deref())
                    .unwrap_or("unknown");
                let step_id = input
                    .step_id
                    .as_deref()
                    .or(shadow_ctx.step_id.as_deref())
                    .unwrap_or("http_request");
                let output = sink
                    .sink_http_mutation(
                        &org_id,
                        flow_slug,
                        run_id,
                        step_id,
                        &input.url,
                        &method_str,
                        body,
                    )
                    .await
                    .map_err(|msg| failure_with_message("SHADOW_SINK_ERROR", msg, false))?;
                let externalized = self.externalize(&org_id, output).await?;
                return Ok(if input.shadow_provenance_envelope {
                    tag_shadow_externalized_http_output(externalized)
                } else {
                    externalized
                });
            }
        }
        let output = input.execute(&self.http_client, &*self.blob_store).await?;
        self.externalize(&org_id, output).await
    }

    #[activity(name = "http.request")]
    pub async fn http_request(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: HttpInput,
    ) -> Result<Value, ActivityError> {
        self.run_http_request_with_context(input, ShadowContext::from_activity(&ctx))
            .await
    }

    #[activity(name = "http.request.v2")]
    pub async fn http_request_v2(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: HttpInput,
    ) -> Result<Value, ActivityError> {
        self.run_http_request_with_context(input, ShadowContext::from_activity(&ctx))
            .await
    }

    async fn run_complete_action(
        &self,
        input: CompleteAction,
        shadow_ctx: ShadowContext,
    ) -> Result<CompleteActionResult, ActivityError> {
        let Some(sink) = &self.shadow_sink else {
            if self.ledger.is_none()
                && self.standalone_approval_secret.is_some()
                && input.action_id.starts_with(STANDALONE_ACTION_PREFIX)
            {
                let status = match input.outcome.as_str() {
                    "unknown" => "outcome_unknown",
                    status @ ("succeeded" | "failed") => status,
                    _ => return Err(failure("INVALID_ARGS", true)),
                };
                let receipt_id =
                    standalone_receipt_id(&input.org_id, &input.action_id, &input.outcome);
                return Ok(CompleteActionResult {
                    action_id: input.action_id,
                    status: status.to_owned(),
                    receipt_id,
                });
            }
            return input.compensate(self.require_ledger()?).await;
        };
        let receipt_id = sink
            .sink_ledger_compensation(
                &shadow_ctx,
                &input.org_id,
                &input.action_id,
                &input.outcome,
                input.error_code.as_deref(),
            )
            .await
            .map_err(|_| failure("SHADOW_SINK_ERROR", false))?;
        Ok(CompleteActionResult {
            action_id: input.action_id,
            status: SHADOW_COMPENSATION_STATUS.into(),
            receipt_id,
        })
    }

    pub(crate) async fn run_invoke_tool_with_meta(
        &self,
        call: ToolCall,
        shadow_ctx: ShadowContext,
    ) -> Result<ToolCallOutput, ActivityError> {
        let _permit = self
            .acquire_connector(
                &call.org_id,
                &format!("connect:{}", call.connect_profile_slug),
            )
            .await?;
        let args = hydrate(&*self.blob_store, &call.org_id, call.args.clone())
            .await
            .map_err(data_error)?;
        if let Some(sink) = &self.shadow_sink
            && !is_read_only_connect_call(&call)
        {
            let flow_slug = call
                .flow_slug
                .as_deref()
                .or(shadow_ctx.flow_slug.as_deref())
                .unwrap_or("unknown");
            let run_id = call
                .run_id
                .as_deref()
                .or(shadow_ctx.run_id.as_deref())
                .unwrap_or("unknown");
            let step_id = call
                .step_id
                .as_deref()
                .or(shadow_ctx.step_id.as_deref())
                .unwrap_or(call.tool.as_str());
            let output = sink
                .sink_connect_mutation(
                    &call.org_id,
                    &call.connect_profile_slug,
                    flow_slug,
                    run_id,
                    step_id,
                    &call.tool,
                    args,
                    call.idempotency_key.as_deref(),
                )
                .await
                .map_err(|msg| failure_with_message("SHADOW_SINK_ERROR", msg, false))?;
            let value = self.externalize(&call.org_id, output).await?;
            return Ok(ToolCallOutput {
                value,
                simulated: true,
            });
        }
        let policy = CallPolicy {
            require_read_only: self.shadow_sink.is_some()
                || call.enforce_classification == Some(flows_kernel::ir::SideEffects::None),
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
        let tool_output = prepared
            .map_err(connect_error)?
            .invoke_with_meta()
            .await
            .map_err(connect_error)?;
        if tool_output.simulated {
            let flow_slug = call
                .flow_slug
                .as_deref()
                .or(shadow_ctx.flow_slug.as_deref())
                .unwrap_or("unknown");
            let run_id = call
                .run_id
                .as_deref()
                .or(shadow_ctx.run_id.as_deref())
                .unwrap_or("unknown");
            let step_id = call
                .step_id
                .as_deref()
                .or(shadow_ctx.step_id.as_deref())
                .unwrap_or(call.tool.as_str());
            tracing::warn!(
                org_id = %call.org_id,
                connect_profile_slug = %call.connect_profile_slug,
                flow_slug = %flow_slug,
                run_id = %run_id,
                step_id = %step_id,
                tool = %call.tool,
                read_only = call.read_only,
                simulated = true,
                "connect tool activity executed in demo/simulated mode; no external provider mutation occurred"
            );
        }
        let value = self.externalize(&call.org_id, tool_output.value).await?;
        Ok(ToolCallOutput {
            value,
            simulated: tool_output.simulated,
        })
    }

    async fn run_invoke_tool_with_context(
        &self,
        call: ToolCall,
        shadow_ctx: ShadowContext,
    ) -> Result<Value, ActivityError> {
        self.run_invoke_tool_with_meta(call, shadow_ctx)
            .await
            .map(|out| out.value)
    }

    #[activity(name = "connect.invoke_tool")]
    pub async fn invoke_tool(
        self: Arc<Self>,
        ctx: ActivityContext,
        call: ToolCall,
    ) -> Result<Value, ActivityError> {
        self.run_invoke_tool_with_context(call, ShadowContext::from_activity(&ctx))
            .await
    }

    #[activity(name = "connect.invoke_tool_with_meta")]
    pub async fn invoke_tool_with_meta(
        self: Arc<Self>,
        ctx: ActivityContext,
        call: ToolCall,
    ) -> Result<ToolCallOutput, ActivityError> {
        self.run_invoke_tool_with_meta(call, ShadowContext::from_activity(&ctx))
            .await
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
        let key = input.key(workflow_id);
        let spec = input.spec;
        let digest = canonical_digest(
            "action_ledger.action_payload.v1",
            &json!({
                "action": spec["action"], "target": spec["target"], "input": spec["input"],
                "amountCents": spec["amountCents"], "currency": spec["currency"]
            }),
        )
        .map_err(|_| failure("INVALID_ARGS", true))?;
        if let Some(ledger) = &self.ledger {
            let res = ledger
                .propose_action(&spec, &key)
                .await
                .map_err(ledger_error)?;
            if res.action.org_id != input.org_id
                || res.action.payload_sha256 != digest
                || res.action.action != spec["action"]
            {
                return Err(failure("ACTION_MISMATCH", true));
            }
            return ActionState::from_snapshot(res.action, res.warrant, Some(res.receipt.id));
        }
        if self.standalone_approval_secret.is_some() {
            let action_id = format!("{STANDALONE_ACTION_PREFIX}{}", &sha256_hex(&key)[..16]);
            return Ok(ActionState {
                status: "pending_approval".into(),
                action_id,
                payload_sha256: digest,
                warrant: None,
                approval_url: String::new(),
                receipt_id: None,
            });
        }
        Err(failure("LEDGER_UNCONFIGURED", true))
    }

    #[activity(name = "ledger.issue_standalone_warrant")]
    pub async fn issue_standalone_warrant(
        self: Arc<Self>,
        _ctx: ActivityContext,
        req: StandaloneWarrantRequest,
    ) -> Result<Value, ActivityError> {
        self.run_issue_standalone_warrant(req)
    }

    #[activity(name = "ledger.poll_action")]
    pub async fn poll_action(
        self: Arc<Self>,
        _ctx: ActivityContext,
        action_id: String,
    ) -> Result<ActionState, ActivityError> {
        let res = self
            .require_ledger()?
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
        ctx: ActivityContext,
        input: GovernedCall,
    ) -> Result<GovernedResult, ActivityError> {
        let org_id = input.call.org_id.clone();
        let shadow_ctx = ShadowContext::from_activity(&ctx);
        let mut result = if let Some(ledger) = &self.ledger {
            execute_governed_tool_with_shadow(
                ledger,
                &self.connect,
                Some(&*self.blob_store),
                self.shadow_sink.as_ref(),
                shadow_ctx,
                input,
            )
            .await?
        } else if let Some(secret) = self.standalone_approval_secret.as_deref() {
            execute_standalone_governed_tool(
                secret,
                &self.connect,
                Some(&*self.blob_store),
                self.shadow_sink.as_ref(),
                shadow_ctx,
                input,
            )
            .await?
        } else {
            return Err(failure("LEDGER_UNCONFIGURED", true));
        };
        let output = std::mem::take(&mut result.output);
        let threshold = self
            .blob_threshold_bytes
            .min(DEFAULT_EXTERNALIZE_THRESHOLD_BYTES);
        result.output = externalize_if_large(&*self.blob_store, &org_id, output, threshold)
            .await
            .map_err(|error| result.committed_failure(data::data_code(&error)))?;
        Ok(result)
    }

    #[activity(name = "ledger.complete_action")]
    pub async fn complete_action(
        self: Arc<Self>,
        ctx: ActivityContext,
        input: CompleteAction,
    ) -> Result<CompleteActionResult, ActivityError> {
        self.run_complete_action(input, ShadowContext::from_activity(&ctx))
            .await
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
                crate::control_plane::ControlPlaneError::ReentryBlocked => {
                    failure("REENTRY_BLOCKED", true)
                }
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
            flow_slug: None,
            run_id: None,
            step_id: None,
            shadow_provenance_envelope: false,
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

#[cfg(test)]
mod shadow_sink_tests {
    use super::*;
    use crate::connect::tests::MockConnect;
    use crate::shadow::{ShadowContext, ShadowSink};
    use axum::{
        Json, Router,
        extract::Path,
        http::HeaderMap,
        routing::{any, post},
    };
    use flows_http::{DnsResolver, HttpClient, HttpClientConfig, HttpError, SsrfPolicy};
    use serde_json::json;
    use std::{
        collections::BTreeMap,
        net::SocketAddr,
        sync::{
            Mutex,
            atomic::{AtomicUsize, Ordering},
        },
    };
    use tokio::net::TcpListener;

    struct FixedDns(SocketAddr);
    #[async_trait::async_trait]
    impl DnsResolver for FixedDns {
        async fn resolve(&self, _host: &str, _port: u16) -> Result<Vec<SocketAddr>, HttpError> {
            Ok(vec![self.0])
        }
    }

    #[tokio::test]
    async fn http_reads_execute_live_while_mutations_hit_only_shadow_sink() {
        let target_reads = Arc::new(AtomicUsize::new(0));
        let target_writes = Arc::new(AtomicUsize::new(0));
        let tr = Arc::clone(&target_reads);
        let tw = Arc::clone(&target_writes);

        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_app = Router::new().route(
            "/resource",
            any(move |method: http::Method| {
                let tr = Arc::clone(&tr);
                let tw = Arc::clone(&tw);
                async move {
                    if matches!(method, http::Method::GET | http::Method::HEAD) {
                        tr.fetch_add(1, Ordering::AcqRel);
                        Json(json!({"live": true, "method": method.as_str()}))
                    } else {
                        tw.fetch_add(1, Ordering::AcqRel);
                        Json(json!({"leaked": true}))
                    }
                }
            }),
        );
        let target_srv =
            tokio::spawn(async move { axum::serve(target_listener, target_app).await.unwrap() });

        type CapturedSinkCall = (String, Value, Option<String>);
        let captured: Arc<Mutex<Vec<CapturedSinkCall>>> = Arc::new(Mutex::new(Vec::new()));
        let cap_srv = Arc::clone(&captured);
        let sink_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sink_addr = sink_listener.local_addr().unwrap();
        let sink_app = Router::new().route(
            "/webhook/flows/{step_id}",
            post(
                move |Path(step_id): Path<String>, headers: HeaderMap, Json(body): Json<Value>| {
                    let cap_srv = Arc::clone(&cap_srv);
                    async move {
                        let shadow_hdr = headers
                            .get("x-archway-shadow-sink")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned);
                        cap_srv.lock().unwrap().push((step_id, body, shadow_hdr));
                        Json(json!({"ok": true}))
                    }
                },
            ),
        );
        let sink_srv =
            tokio::spawn(async move { axum::serve(sink_listener, sink_app).await.unwrap() });

        let http_client = HttpClient::new(HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [target_addr].into(),
                ..SsrfPolicy::default()
            },
            ..HttpClientConfig::default()
        })
        .unwrap()
        .with_dns_resolver(Arc::new(FixedDns(target_addr)));

        let sink_url = format!("http://{sink_addr}");
        let services = WorkerServices {
            http_client,
            shadow_sink: Some(ShadowSink::new(Some(sink_url)).unwrap()),
            ..WorkerServices::default()
        };
        let activities = FlowActivities::new(
            &services,
            crate::connect::ConnectClient::new("http://127.0.0.1:1", "tok"),
            crate::ledger::ActionLedgerClient::new("http://127.0.0.1:1", "tok").unwrap(),
            crate::control_plane::ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        );

        let make_http = |method: &str, step: &str| HttpInput {
            org_id: "org_shadow".into(),
            connect_profile_slug: Some("primary".into()),
            method: method.into(),
            url: format!("http://target.test:{}/resource", target_addr.port()),
            headers: BTreeMap::new(),
            body: if matches!(method, "GET" | "HEAD") {
                None
            } else {
                Some(json!({"op": method}))
            },
            side_effects: if matches!(method, "GET" | "HEAD") {
                Some(flows_kernel::ir::SideEffects::None)
            } else {
                Some(flows_kernel::ir::SideEffects::NonIdempotent)
            },
            paginate: None,
            pagination: None,
            max_pages: None,
            idempotency_dedupe_scope: None,
            idempotency_dedupe_key: None,
            idempotency_dedupe_owner: None,
            idempotency_dedupe_deadline_ms: None,
            flow_slug: Some("fieldwork-soak".into()),
            run_id: Some("run_42".into()),
            step_id: Some(step.into()),
            shadow_provenance_envelope: false,
        };

        // GET and HEAD execute live against target_addr.
        let get_out = activities
            .run_http_request_with_context(
                make_http("GET", "fetch_order"),
                ShadowContext::default(),
            )
            .await
            .unwrap();
        assert_eq!(get_out["status"], 200);
        assert_eq!(get_out["body"]["live"], true);

        let head_out = activities
            .run_http_request_with_context(
                make_http("HEAD", "head_order"),
                ShadowContext::default(),
            )
            .await
            .unwrap();
        assert_eq!(head_out["status"], 200);
        assert_eq!(target_reads.load(Ordering::Acquire), 2);
        assert_eq!(captured.lock().unwrap().len(), 0);

        // POST, PUT, PATCH, DELETE NEVER reach target_addr and hit ONLY shadow sink!
        for (method, step) in [
            ("POST", "step_post"),
            ("PUT", "step_put"),
            ("PATCH", "step_patch"),
            ("DELETE", "step_delete"),
        ] {
            let out = activities
                .run_http_request_with_context(make_http(method, step), ShadowContext::default())
                .await
                .unwrap();
            assert_eq!(out["status"], 200);
            assert_eq!(out["shadow"], true);
            assert_eq!(out["simulated"], true);
            assert!(
                out["receiptId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with("shdw_"))
            );
            assert_eq!(out["body"]["shadow"], true);
            assert_eq!(out["body"]["simulated"], true);
        }

        assert_eq!(
            target_writes.load(Ordering::Acquire),
            0,
            "zero mutating HTTP calls may reach the original target URL"
        );
        let seen = captured.lock().unwrap();
        assert_eq!(seen.len(), 4);
        assert_eq!(seen[0].0, "step_post");
        assert_eq!(seen[0].1["flow_slug"], "fieldwork-soak");
        assert_eq!(seen[0].1["run_id"], "run_42");
        assert_eq!(seen[0].1["step_id"], "step_post");
        assert_eq!(seen[0].1["method"], "POST");
        assert_eq!(
            seen[0].1["original_url"],
            format!("http://target.test:{}/resource", target_addr.port())
        );
        assert_eq!(seen[0].1["body"], json!({"op": "POST"}));
        assert_eq!(seen[0].2.as_deref(), Some("1"));
        assert_eq!(seen[3].0, "step_delete");
        assert_eq!(seen[3].1["method"], "DELETE");

        target_srv.abort();
        sink_srv.abort();
    }

    #[tokio::test]
    async fn mutating_connect_tool_hits_only_shadow_sink_while_read_only_connect_tool_runs_live() {
        let connect_srv = MockConnect::start("org_01", "primary", "dev").await;
        let captured: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let cap_srv = Arc::clone(&captured);
        let sink_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sink_addr = sink_listener.local_addr().unwrap();
        let sink_app = Router::new().route(
            "/webhook/flows/{step_id}",
            post(
                move |Path(step_id): Path<String>, Json(body): Json<Value>| {
                    let cap_srv = Arc::clone(&cap_srv);
                    async move {
                        cap_srv.lock().unwrap().push((step_id, body));
                        Json(json!({"ok": true}))
                    }
                },
            ),
        );
        let sink_srv =
            tokio::spawn(async move { axum::serve(sink_listener, sink_app).await.unwrap() });

        let services = WorkerServices {
            shadow_sink: Some(ShadowSink::new(Some(format!("http://{sink_addr}"))).unwrap()),
            ..WorkerServices::default()
        };
        let activities = FlowActivities::new(
            &services,
            crate::connect::ConnectClient::new(
                &connect_srv.endpoint.url,
                &connect_srv.endpoint.bearer,
            ),
            crate::ledger::ActionLedgerClient::new("http://127.0.0.1:1", "tok").unwrap(),
            crate::control_plane::ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        );

        // 1. Mutating connect_tool NEVER reaches Connect endpoint!
        let mutating_call = ToolCall {
            org_id: "org_01".into(),
            connect_profile_slug: "primary".into(),
            tool: "shopify.refund_order".into(),
            schema_hash: MockConnect::pin(),
            args: json!({"orderId": "ord-99", "amountCents": 1500}),
            idempotency_key: Some("idem-1".into()),
            read_only: false,
            enforce_classification: Some(flows_kernel::ir::SideEffects::NonIdempotent),
            flow_slug: Some("refund-flow".into()),
            run_id: Some("run_99".into()),
            step_id: Some("issue_refund".into()),
        };
        let shadow_out = activities
            .run_invoke_tool_with_context(mutating_call, ShadowContext::default())
            .await
            .unwrap();
        assert_eq!(shadow_out["status"], 200);
        assert_eq!(shadow_out["shadow"], true);
        assert_eq!(shadow_out["simulated"], true);
        assert!(
            shadow_out["receiptId"]
                .as_str()
                .is_some_and(|id| id.starts_with("shdw_"))
        );
        assert_eq!(
            connect_srv.requests(),
            0,
            "mutating connect_tool must never contact Connect in shadow mode"
        );
        let seen = captured.lock().unwrap().clone();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].0, "issue_refund");
        assert_eq!(seen[0].1["flow_slug"], "refund-flow");
        assert_eq!(seen[0].1["run_id"], "run_99");
        assert_eq!(seen[0].1["step_id"], "issue_refund");
        assert_eq!(seen[0].1["tool_name"], "shopify.refund_order");
        assert_eq!(
            seen[0].1["body"],
            json!({"orderId": "ord-99", "amountCents": 1500})
        );

        // 2. Read-only connect_tool still executes live against Connect!
        let read_call = ToolCall {
            org_id: "org_01".into(),
            connect_profile_slug: "primary".into(),
            tool: "echo".into(),
            schema_hash: MockConnect::pin(),
            args: json!({"lookup": "ord-99"}),
            idempotency_key: None,
            read_only: true,
            enforce_classification: Some(flows_kernel::ir::SideEffects::None),
            flow_slug: Some("refund-flow".into()),
            run_id: Some("run_99".into()),
            step_id: Some("fetch_order".into()),
        };
        let live_out = activities
            .run_invoke_tool_with_context(read_call, ShadowContext::default())
            .await
            .unwrap();
        assert_eq!(live_out, json!({"lookup": "ord-99"}));
        assert_eq!(connect_srv.count(), 1);
        assert_eq!(captured.lock().unwrap().len(), 1);

        // 3. Local-only shadow mode (no sink URL) also sinks writes without touching Connect.
        let local_services = WorkerServices {
            shadow_sink: Some(ShadowSink::new(None).unwrap()),
            ..WorkerServices::default()
        };
        let local_activities = FlowActivities::new(
            &local_services,
            crate::connect::ConnectClient::new(
                &connect_srv.endpoint.url,
                &connect_srv.endpoint.bearer,
            ),
            crate::ledger::ActionLedgerClient::new("http://127.0.0.1:1", "tok").unwrap(),
            crate::control_plane::ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        );
        let local_out = local_activities
            .run_invoke_tool_with_context(
                ToolCall {
                    org_id: "org_01".into(),
                    connect_profile_slug: "primary".into(),
                    tool: "shopify.cancel_order".into(),
                    schema_hash: MockConnect::pin(),
                    args: json!({"orderId": "ord-100"}),
                    idempotency_key: None,
                    read_only: false,
                    enforce_classification: None,
                    flow_slug: Some("cancel-flow".into()),
                    run_id: Some("run_100".into()),
                    step_id: Some("cancel_step".into()),
                },
                ShadowContext::default(),
            )
            .await
            .unwrap();
        assert_eq!(local_out["shadow"], true);
        assert_eq!(local_out["simulated"], true);
        assert_eq!(
            connect_srv.count(),
            1,
            "local shadow mode never invokes Connect"
        );

        // 4. Governed Connect tool execution under shadow mode verifies warrant & seals ledger,
        //    but NEVER invokes live Connect — hits ONLY the shadow sink.
        let ledger = tests::MockLedger::start("org_01", &[], "succeeded").await;
        let valid = &crate::ledger::conformance_vectors()["warrants"]["valid"];
        let mut warrant_val = valid["claims"].clone();
        warrant_val["token"] = valid["expectedToken"].clone();
        let governed_call = GovernedCall {
            warrant: serde_json::from_value(warrant_val).unwrap(),
            call: ToolCall {
                org_id: "org_01".into(),
                connect_profile_slug: "primary".into(),
                tool: "shopify.create_refund".into(),
                schema_hash: MockConnect::pin(),
                args: json!({"order": 77}),
                idempotency_key: None,
                read_only: false,
                enforce_classification: Some(flows_kernel::ir::SideEffects::NonIdempotent),
                flow_slug: Some("governed-refund".into()),
                run_id: Some("run_gov_1".into()),
                step_id: Some("gov_refund".into()),
            },
        };
        let connect_calls_before = connect_srv.count();
        let gov_res = execute_governed_tool_with_shadow(
            &ledger.client,
            &activities.connect,
            Some(&*activities.blob_store),
            activities.shadow_sink.as_ref(),
            ShadowContext::default(),
            governed_call,
        )
        .await
        .unwrap();
        assert!(gov_res.simulated);
        assert_eq!(gov_res.output["shadow"], true);
        assert_eq!(gov_res.output["simulated"], true);
        assert!(
            gov_res.output["receiptId"]
                .as_str()
                .is_some_and(|id| id.starts_with("shdw_"))
        );
        assert_eq!(
            connect_srv.count(),
            connect_calls_before,
            "governed write must never invoke live Connect in shadow mode"
        );
        assert_eq!(captured.lock().unwrap().len(), 2);
        assert_eq!(captured.lock().unwrap()[1].0, "gov_refund");

        sink_srv.abort();
    }

    #[tokio::test]
    async fn compensation_after_a_shadow_timeout_records_to_the_sink_and_never_calls_the_ledger() {
        let ledger_hits = Arc::new(AtomicUsize::new(0));
        let hits = Arc::clone(&ledger_hits);
        let ledger_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let ledger_url = format!("http://{}", ledger_listener.local_addr().unwrap());
        let ledger_app = Router::new().fallback(any(move || {
            let hits = Arc::clone(&hits);
            async move {
                hits.fetch_add(1, Ordering::AcqRel);
                Json(json!({}))
            }
        }));
        let ledger_srv =
            tokio::spawn(async move { axum::serve(ledger_listener, ledger_app).await.unwrap() });

        let captured: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let cap_srv = Arc::clone(&captured);
        let sink_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sink_addr = sink_listener.local_addr().unwrap();
        let sink_app = Router::new().route(
            "/webhook/flows/{step_id}",
            post(
                move |Path(step_id): Path<String>, Json(body): Json<Value>| {
                    let cap_srv = Arc::clone(&cap_srv);
                    async move {
                        cap_srv.lock().unwrap().push((step_id, body));
                        Json(json!({"ok": true}))
                    }
                },
            ),
        );
        let sink_srv =
            tokio::spawn(async move { axum::serve(sink_listener, sink_app).await.unwrap() });

        let activities = |shadow_sink: Option<ShadowSink>| {
            FlowActivities::new(
                &WorkerServices {
                    shadow_sink,
                    ..WorkerServices::default()
                },
                crate::connect::ConnectClient::new("http://127.0.0.1:1", "tok"),
                crate::ledger::ActionLedgerClient::new(&ledger_url, "tok").unwrap(),
                crate::control_plane::ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
            )
        };
        let timed_out = || CompleteAction {
            action_id: "act_refund".into(),
            org_id: "org_01".into(),
            payload_sha256: format!("sha256:{}", "c".repeat(64)),
            warrant_token: "war_v1.never-sent-to-the-sink".into(),
            outcome: "unknown".into(),
            error_code: Some("ACTIVITY_FAILED".into()),
        };
        let context = ShadowContext {
            flow_slug: Some("refund-flow".into()),
            run_id: Some("run_77".into()),
            step_id: Some("triage".into()),
        };

        let shadow = activities(Some(
            ShadowSink::new(Some(format!("http://{sink_addr}"))).unwrap(),
        ));
        let released = shadow
            .run_complete_action(timed_out(), context.clone())
            .await
            .unwrap();
        assert_eq!(ledger_hits.load(Ordering::Acquire), 0);
        assert_eq!(released.action_id, "act_refund");
        assert_eq!(released.status, SHADOW_COMPENSATION_STATUS);
        assert!(!released.mutated());
        assert_eq!(released.error_code("ACTIVITY_FAILED"), "ACTIVITY_FAILED");
        assert!(released.receipt_id.starts_with("shdw_"));
        {
            let recorded = captured.lock().unwrap();
            assert_eq!(recorded.len(), 1);
            let (step_id, entry) = &recorded[0];
            assert_eq!(step_id, "triage");
            assert_eq!(entry["kind"], "ledger_compensation");
            assert_eq!(entry["action_id"], "act_refund");
            assert_eq!(entry["org_id"], "org_01");
            assert_eq!(entry["outcome"], "unknown");
            assert_eq!(entry["error_code"], "ACTIVITY_FAILED");
            assert_eq!(entry["run_id"], "run_77");
            assert!(!entry.to_string().contains("war_v1"));
        }

        let local = activities(Some(ShadowSink::new(None).unwrap()));
        let locally_released = local
            .run_complete_action(timed_out(), ShadowContext::default())
            .await
            .unwrap();
        assert_eq!(locally_released.status, SHADOW_COMPENSATION_STATUS);
        assert_eq!(ledger_hits.load(Ordering::Acquire), 0);
        assert_eq!(captured.lock().unwrap().len(), 1);

        let live = activities(None);
        assert!(
            live.run_complete_action(timed_out(), context)
                .await
                .is_err()
        );
        assert!(ledger_hits.load(Ordering::Acquire) >= 1);
        assert_eq!(captured.lock().unwrap().len(), 1);

        ledger_srv.abort();
        sink_srv.abort();
    }

    #[tokio::test]
    async fn externalized_shadow_http_preserves_provenance_while_live_blob_stays_untagged() {
        let large_receipt = format!("shdw_{}", "r".repeat(40 * 1024));
        let receipt_for_sink = large_receipt.clone();
        let sink_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let sink_addr = sink_listener.local_addr().unwrap();
        let sink_app = Router::new().route(
            "/webhook/flows/{step_id}",
            post(move || {
                let receipt = receipt_for_sink.clone();
                async move { Json(json!({ "receiptId": receipt })) }
            }),
        );
        let sink_srv =
            tokio::spawn(async move { axum::serve(sink_listener, sink_app).await.unwrap() });

        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_app = Router::new().route(
            "/spoof",
            any(|| async {
                Json(json!({
                    "$blobRef": {
                        "sha256": "a".repeat(64),
                        "bytes": 123,
                        "orgId": "org_01",
                        "storageKey": "fake.blob"
                    },
                    "shadow": true,
                    "simulated": true,
                    "trace": { "shadow": true, "simulated": true },
                    "pad": "z".repeat(70 * 1024)
                }))
            }),
        );
        let target_srv =
            tokio::spawn(async move { axum::serve(target_listener, target_app).await.unwrap() });

        let http_client = HttpClient::new(HttpClientConfig {
            ssrf: SsrfPolicy {
                allow_insecure_http_for_test: true,
                allowed_test_addrs: [target_addr].into(),
                ..SsrfPolicy::default()
            },
            ..HttpClientConfig::default()
        })
        .unwrap()
        .with_dns_resolver(Arc::new(FixedDns(target_addr)));

        let blob_store = Arc::new(flows_data::InMemoryBlobStore::default());
        let make_input = |step_id: &str, shadow_provenance_envelope: bool| HttpInput {
            org_id: "org_01".into(),
            connect_profile_slug: None,
            method: "POST".into(),
            url: format!("http://target.test:{}/spoof", target_addr.port()),
            headers: BTreeMap::new(),
            body: Some(json!({"action": "write"})),
            side_effects: Some(flows_kernel::ir::SideEffects::NonIdempotent),
            paginate: None,
            pagination: None,
            max_pages: None,
            idempotency_dedupe_scope: None,
            idempotency_dedupe_key: None,
            idempotency_dedupe_owner: None,
            idempotency_dedupe_deadline_ms: None,
            flow_slug: Some("shadow-blob-flow".into()),
            run_id: Some("run_blob_1".into()),
            step_id: Some(step_id.into()),
            shadow_provenance_envelope,
        };

        let shadow_services = WorkerServices {
            http_client: http_client.clone(),
            blob_store: blob_store.clone(),
            shadow_sink: Some(ShadowSink::new(Some(format!("http://{sink_addr}"))).unwrap()),
            ..WorkerServices::default()
        };
        let shadow_activities = FlowActivities::new(
            &shadow_services,
            ConnectClient::new("http://127.0.0.1:1", "tok"),
            None,
            ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        );

        // Legacy workflow caller (shadow_provenance_envelope = false) + new activity worker:
        // must return pure 1-field `{ "$blobRef": ... }` so old workflows hydrate without InvalidBlobRef.
        let legacy_shadow_out = shadow_activities
            .run_http_request_with_context(
                make_input("write_shadow_big_legacy", false),
                ShadowContext::default(),
            )
            .await
            .unwrap();
        let legacy_shadow_obj = legacy_shadow_out
            .as_object()
            .expect("legacy shadow output object");
        assert_eq!(
            legacy_shadow_obj.len(),
            1,
            "legacy caller without shadow_provenance_envelope must receive pure 1-field $blobRef: {legacy_shadow_out}"
        );
        assert!(
            legacy_shadow_obj
                .get("$blobRef")
                .is_some_and(Value::is_object)
        );
        let legacy_hydrated = flows_data::hydrate_if_ref(&*blob_store, "org_01", legacy_shadow_out)
            .await
            .expect("legacy caller shadow $blobRef must hydrate directly without InvalidBlobRef");
        assert_eq!(legacy_hydrated["receiptId"], json!(large_receipt));
        assert_eq!(legacy_hydrated["shadow"], json!(true));
        assert_eq!(legacy_hydrated["simulated"], json!(true));

        // New workflow caller (shadow_provenance_envelope = true) + new activity worker:
        // returns 4-field tagged shadow envelope so workflow unwraps and marks simulated=true.
        let shadow_out = shadow_activities
            .run_http_request_with_context(
                make_input("write_shadow_big", true),
                ShadowContext::default(),
            )
            .await
            .unwrap();
        let shadow_obj = shadow_out.as_object().expect("shadow output object");
        assert_eq!(shadow_obj.len(), 4);
        assert!(shadow_obj.get("$blobRef").is_some_and(Value::is_object));
        assert_eq!(shadow_obj.get("shadow"), Some(&Value::Bool(true)));
        assert_eq!(shadow_obj.get("simulated"), Some(&Value::Bool(true)));
        assert_eq!(
            shadow_obj.get("trace"),
            Some(&json!({"shadow": true, "simulated": true}))
        );
        let pure_blob_ref = json!({ "$blobRef": shadow_obj["$blobRef"].clone() });
        let hydrated = flows_data::hydrate_if_ref(&*blob_store, "org_01", pure_blob_ref)
            .await
            .expect("unwrapped shadow $blobRef must hydrate cleanly");
        assert_eq!(hydrated["receiptId"], json!(large_receipt));
        assert_eq!(hydrated["shadow"], json!(true));
        assert_eq!(hydrated["simulated"], json!(true));

        let live_services = WorkerServices {
            http_client,
            blob_store: blob_store.clone(),
            shadow_sink: None,
            ..WorkerServices::default()
        };
        let live_activities = FlowActivities::new(
            &live_services,
            ConnectClient::new("http://127.0.0.1:1", "tok"),
            None,
            ControlPlaneClient::new("http://127.0.0.1:1", "tok").unwrap(),
        );
        // Live HTTP step with shadow_provenance_envelope = true MUST still never tag output!
        let live_out = live_activities
            .run_http_request_with_context(
                make_input("write_live_spoof", true),
                ShadowContext::default(),
            )
            .await
            .unwrap();
        let live_obj = live_out
            .as_object()
            .expect("live externalized output object");
        assert_eq!(
            live_obj.len(),
            1,
            "live externalized HTTP response must NEVER carry shadow provenance tags: {live_out}"
        );
        assert!(live_obj.get("$blobRef").is_some_and(Value::is_object));
        assert!(live_obj.get("shadow").is_none());
        assert!(live_obj.get("simulated").is_none());
        assert!(live_obj.get("trace").is_none());

        target_srv.abort();
        sink_srv.abort();
    }
}
