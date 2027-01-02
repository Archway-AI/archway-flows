use std::{
    collections::{BTreeMap, HashSet},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use reqwest::{Client, StatusCode, Url, header::CONTENT_TYPE};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use temporalio_common::error::{ApplicationFailure, CancelledError, IncomingError, TimeoutType};
use temporalio_sdk::{ActivityExecutionError, activities::ActivityError};
use uuid::Uuid;

use super::{FlowActivities, Warrant, data_error, failure, hydrate};
use crate::control_plane::{sign_internal_request, unix_secs_now};

const AGENT_PATH: &str = "/activities/agent.run";
const MAX_AGENT_REQUEST_BYTES: usize = 1024 * 1024;
const MAX_AGENT_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_AGENT_TIMEOUT_MS: u64 = 300_000;
pub const AGENT_LOOP_MODE: &str = "agent_loop";
pub const AGENT_LOOP_TRANSCRIPT_DOMAIN: &str = "archway.flows.agent-loop.transcript.v1";
const MAX_AGENT_LOOP_TOOL_CALLS: usize = 200;
const MAX_AGENT_LOOP_RECEIPT_BYTES: usize = 64 * 1024;
pub const AGENT_HEARTBEAT_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const AGENT_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentWarrantPayload {
    pub action_id: String,
    pub warrant_token: String,
    pub org_id: String,
    pub tool: String,
    pub expires_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claims: Option<crate::ledger::WarrantClaims>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLoopWarrantPayload {
    pub action_id: String,
    pub warrant_token: String,
    pub org_id: String,
    pub tool: String,
    pub expires_at: String,
    pub schema_hash: String,
    pub args_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claims: Option<crate::ledger::WarrantClaims>,
}

impl std::fmt::Debug for AgentLoopWarrantPayload {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AgentLoopWarrantPayload")
            .field("action_id", &self.action_id)
            .field("warrant_token", &"[redacted]")
            .field("org_id", &self.org_id)
            .field("tool", &self.tool)
            .field("expires_at", &self.expires_at)
            .field("schema_hash", &self.schema_hash)
            .field("args_sha256", &self.args_sha256)
            .finish()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MutationPolicy {
    ReadOnly,
    WarrantRequired,
}

fn present_json<'de, D: Deserializer<'de>>(de: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(de).map(Some)
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    pub org_id: String,
    pub connect_profile_slug: String,
    pub instructions: String,
    #[serde(
        default,
        deserialize_with = "present_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub input: Option<Value>,
    pub allowed_tools: Vec<String>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub max_steps: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_turns: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    pub timeout_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_total_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub output_schema: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mutation_policy: Option<MutationPolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_warrants: Option<BTreeMap<String, AgentLoopWarrantPayload>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_condition: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_governed_writes: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warrant: Option<AgentWarrantPayload>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema_hashes: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tool_output_bytes: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preload_tool_schemas: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_result_secret_policy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workflow_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invocation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tool_calls_per_turn: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
}

impl AgentRunRequest {
    pub fn is_agent_loop(&self) -> bool {
        self.mode.as_deref() == Some(AGENT_LOOP_MODE)
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRunResult {
    pub ok: bool,
    #[serde(
        default,
        deserialize_with = "present_json",
        skip_serializing_if = "Option::is_none"
    )]
    pub output: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_audit: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turns_used: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<AgentLoopToolCall>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uncertain_action_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_action_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentLoopFailureEvidence {
    pub uncertain_action_ids: Vec<String>,
    #[serde(default)]
    pub completed_action_ids: Vec<String>,
}

impl AgentLoopFailureEvidence {
    pub(crate) fn untouched() -> Self {
        Self::default()
    }

    pub(crate) fn from_error(error: &ActivityExecutionError) -> Option<Self> {
        let activity = match error {
            ActivityExecutionError::Failed(activity) => activity,
            ActivityExecutionError::Cancelled(cancelled) => {
                return Self::from_cancellation(cancelled);
            }
            _ => return None,
        };
        match activity.cause()? {
            IncomingError::Application(failure) => failure.details().ok().flatten(),
            IncomingError::Cancelled(cancelled) => Self::from_cancellation(cancelled),
            IncomingError::Timeout(timeout) => {
                Self::never_dispatched(timeout.timeout_type(), activity.started_event_id())
                    .then(Self::untouched)
            }
            _ => None,
        }
    }

    fn never_dispatched(timeout_type: TimeoutType, started_event_id: i64) -> bool {
        match timeout_type {
            TimeoutType::ScheduleToStart => true,
            TimeoutType::ScheduleToClose => started_event_id == 0,
            _ => false,
        }
    }

    fn from_cancellation(cancelled: &CancelledError) -> Option<Self> {
        if cancelled.raw_details().is_none_or(<[_]>::is_empty) {
            return None;
        }
        cancelled.details().ok().flatten()
    }

    fn executed(calls: &[AgentLoopToolCall]) -> Self {
        Self {
            uncertain_action_ids: Vec::new(),
            completed_action_ids: calls
                .iter()
                .filter(|call| call.mutating && call.ok)
                .filter_map(|call| call.warrant_action_id.clone())
                .collect(),
        }
    }

    pub(crate) fn first_executed(evidence: Option<&Self>, warrants: &[Warrant]) -> Option<String> {
        evidence?
            .completed_action_ids
            .iter()
            .find(|action| warrants.iter().any(|warrant| &warrant.action_id == *action))
            .cloned()
    }

    pub(crate) fn executed_in_order(evidence: Option<&Self>, warrants: &[Warrant]) -> Vec<String> {
        let mut executed = Vec::new();
        for action in evidence
            .into_iter()
            .flat_map(|evidence| &evidence.completed_action_ids)
        {
            if warrants.iter().any(|warrant| &warrant.action_id == action)
                && !executed.contains(action)
            {
                executed.push(action.clone());
            }
        }
        executed
    }

    pub(crate) fn completed(evidence: Option<&Self>, warrants: &[Warrant]) -> Vec<String> {
        warrants
            .iter()
            .map(|warrant| &warrant.action_id)
            .filter(|action| {
                evidence.is_some_and(|evidence| evidence.completed_action_ids.contains(action))
            })
            .cloned()
            .collect()
    }

    pub(crate) fn uncertain(evidence: Option<&Self>, warrants: Vec<Warrant>) -> Vec<Warrant> {
        let Some(evidence) = evidence else {
            return warrants;
        };
        warrants
            .into_iter()
            .filter(|warrant| evidence.uncertain_action_ids.contains(&warrant.action_id))
            .collect()
    }
}

fn loop_failure(
    code: &'static str,
    permanent: bool,
    evidence: Option<AgentLoopFailureEvidence>,
) -> ActivityError {
    match evidence {
        Some(evidence) => ApplicationFailure::builder(code)
            .type_name(code.to_owned())
            .non_retryable(permanent)
            .details(evidence)
            .build()
            .into(),
        None => failure(code, permanent),
    }
}

fn untouched(error: ActivityError) -> ActivityError {
    with_evidence(error, AgentLoopFailureEvidence::untouched())
}

fn with_evidence(error: ActivityError, evidence: AgentLoopFailureEvidence) -> ActivityError {
    let ActivityError::Application(rejected) = error else {
        return error;
    };
    ApplicationFailure::builder(rejected.source_error().to_string())
        .maybe_type_name(rejected.type_name().map(str::to_owned))
        .non_retryable(rejected.is_non_retryable())
        .maybe_next_retry_delay(rejected.next_retry_delay())
        .category(rejected.category())
        .details(evidence)
        .build()
        .into()
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLoopToolCall {
    pub turn: u32,
    pub tool: String,
    pub mutating: bool,
    pub ok: bool,
    pub args_sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warrant_action_id: Option<String>,
}

#[derive(Deserialize)]
struct TranscriptToolCall {
    id: String,
    name: String,
    arguments: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptEntry {
    turn: u32,
    role: String,
    #[serde(default)]
    tool_calls: Vec<TranscriptToolCall>,
    #[serde(default)]
    tool_call_id: Option<String>,
    #[serde(default)]
    tool: Option<String>,
    #[serde(default)]
    is_error: bool,
    #[serde(default)]
    mutating: bool,
}

const STOP_CONDITION: &str = "stop_condition";

fn reconcile_tool_calls(
    transcript: &Value,
    calls: &[AgentLoopToolCall],
    turns_used: u32,
    stop_reason: Option<&str>,
) -> Result<(), &'static str> {
    const MISMATCH: &str = "AGENT_TRANSCRIPT_MISMATCH";
    let entries = Vec::<TranscriptEntry>::deserialize(transcript).map_err(|_| MISMATCH)?;
    if calls
        .iter()
        .any(|call| !(1..=turns_used).contains(&call.turn))
    {
        return Err(MISMATCH);
    }
    let mut planned = BTreeMap::new();
    let mut planned_turn = 0;
    let mut planned_calls = 0;
    let mut reported = calls.iter();
    for entry in entries {
        if entry.turn < planned_turn {
            return Err(MISMATCH);
        }
        match entry.role.as_str() {
            "system" | "user" => {
                if entry.turn != 0 {
                    return Err(MISMATCH);
                }
            }
            "assistant" => {
                if !planned.is_empty() || entry.turn != planned_turn + 1 || entry.turn > turns_used
                {
                    return Err(MISMATCH);
                }
                planned_turn = entry.turn;
                planned_calls = entry.tool_calls.len();
                for call in entry.tool_calls {
                    let canonical = flows_kernel::canonical::canonicalize_json(&call.arguments)
                        .map_err(|_| MISMATCH)?;
                    let digest = format!(
                        "sha256:{}",
                        hex::encode(Sha256::digest(canonical.as_bytes()))
                    );
                    if planned.insert(call.id, (call.name, digest)).is_some() {
                        return Err(MISMATCH);
                    }
                }
            }
            "tool" => {
                let executed = entry.tool_call_id.and_then(|id| planned.remove(&id));
                let (Some((name, digest)), Some(call)) = (executed, reported.next()) else {
                    return Err(MISMATCH);
                };
                if entry.turn != planned_turn
                    || call.turn != entry.turn
                    || call.tool != name
                    || entry.tool.as_deref() != Some(name.as_str())
                    || call.args_sha256 != digest
                    || call.mutating != entry.mutating
                    || call.ok == entry.is_error
                {
                    return Err(MISMATCH);
                }
            }
            _ => return Err(MISMATCH),
        }
    }
    let stopped_before_executing =
        stop_reason == Some(STOP_CONDITION) && planned.len() == planned_calls;
    if reported.next().is_some()
        || planned_turn != turns_used
        || !(planned.is_empty() || stopped_before_executing)
    {
        return Err(MISMATCH);
    }
    Ok(())
}

fn contains_secret_ref(value: &Value) -> bool {
    match value {
        Value::Object(map) => {
            map.contains_key("$secretRef") || map.values().any(contains_secret_ref)
        }
        Value::Array(items) => items.iter().any(contains_secret_ref),
        _ => false,
    }
}

impl AgentRunResult {
    pub(crate) fn take_output(&mut self) -> Result<Value, &'static str> {
        if !self.ok {
            let code = [
                "AGENT_TOOL_NOT_ALLOWED",
                "AGENT_TOOL_NOT_READ_ONLY",
                "AGENT_SELF_APPROVAL_BLOCKED",
                "AGENT_MAX_STEPS_EXCEEDED",
                "AGENT_TOKEN_BUDGET_EXCEEDED",
                "AGENT_OUTPUT_SCHEMA_INVALID",
                "AGENT_RESPONSE_TOO_LARGE",
                "AGENT_SECRET_DETECTED",
                "AGENT_TENANT_MISMATCH",
                "AGENT_TIMEOUT",
                "AGENT_EXECUTOR_UNCONFIGURED",
                "AGENT_LOOP_MAX_TURNS_EXCEEDED",
                "AGENT_LOOP_TOKEN_BUDGET_EXCEEDED",
                "AGENT_LOOP_TIMEOUT_EXCEEDED",
                "AGENT_LOOP_INVALID_REQUEST",
                "AGENT_LOOP_CANCELLED",
                "AGENT_TOOL_LIMIT_EXCEEDED",
                "AGENT_TOOL_ERROR",
                "AGENT_MUTATION_FORBIDDEN",
                "AGENT_WARRANT_REQUIRED",
                "AGENT_WARRANT_MISMATCH",
                "AGENT_SECRET_LEAK_BLOCKED",
            ]
            .into_iter()
            .find(|&code| self.code.as_deref() == Some(code))
            .unwrap_or("AGENT_MODEL_ERROR");
            return Err(code);
        }
        let output = self.output.take().ok_or("AGENT_OUTPUT_SCHEMA_INVALID")?;
        flows_kernel::validate::secrets::inspect(&output).map_err(|_| "AGENT_SECRET_DETECTED")?;
        if contains_secret_ref(&output) {
            return Err("AGENT_SECRET_DETECTED");
        }
        Ok(output)
    }

    fn take_failure_evidence(
        &mut self,
        request: &AgentRunRequest,
    ) -> Option<AgentLoopFailureEvidence> {
        let uncertain = self.uncertain_action_ids.take()?;
        let completed = self.completed_action_ids.take()?;
        if self.ok {
            return None;
        }
        let known: HashSet<&str> = request
            .resolved_warrants
            .iter()
            .flatten()
            .map(|(_, warrant)| warrant.action_id.as_str())
            .collect();
        let mut seen = HashSet::new();
        if uncertain
            .iter()
            .chain(&completed)
            .any(|id| !known.contains(id.as_str()) || !seen.insert(id.as_str()))
        {
            return None;
        }
        Some(AgentLoopFailureEvidence {
            uncertain_action_ids: uncertain,
            completed_action_ids: completed,
        })
    }

    pub(crate) fn take_loop_receipt(
        &mut self,
        request: &AgentRunRequest,
    ) -> Result<(Value, AgentLoopFailureEvidence), &'static str> {
        const INVALID: &str = "AGENT_LOOP_RECEIPT_INVALID";
        const LEAK: &str = "AGENT_SECRET_LEAK_BLOCKED";
        let output = self.take_output().map_err(|code| match code {
            "AGENT_SECRET_DETECTED" => LEAK,
            other => other,
        })?;
        let turns_used = self.turns_used.ok_or(INVALID)?;
        let total_tokens = self.total_tokens.ok_or(INVALID)?;
        let tool_calls = self.tool_calls.take().ok_or(INVALID)?;
        let transcript = self.transcript.take().ok_or(INVALID)?;
        let digest = self.transcript_sha256.clone().ok_or(INVALID)?;
        if self.status.as_deref() != Some("completed") || !transcript.is_array() {
            return Err(INVALID);
        }
        if !(1..=request.max_turns.ok_or(INVALID)?).contains(&turns_used) {
            return Err("AGENT_LOOP_MAX_TURNS_EXCEEDED");
        }
        if total_tokens > request.max_tokens.ok_or(INVALID)? {
            return Err("AGENT_LOOP_TOKEN_BUDGET_EXCEEDED");
        }
        if tool_calls.len() > MAX_AGENT_LOOP_TOOL_CALLS {
            return Err("AGENT_RESPONSE_TOO_LARGE");
        }
        let expected =
            flows_kernel::canonical::canonical_digest(AGENT_LOOP_TRANSCRIPT_DOMAIN, &transcript)
                .map_err(|_| INVALID)?;
        if digest.strip_prefix("sha256:") != Some(expected.as_str()) {
            return Err("AGENT_TRANSCRIPT_DIGEST_MISMATCH");
        }
        let calls = serde_json::to_value(&tool_calls).map_err(|_| INVALID)?;
        for evidence in [&transcript, &calls] {
            if flows_kernel::validate::secrets::inspect(evidence).is_err()
                || contains_secret_ref(evidence)
            {
                return Err(LEAK);
            }
        }
        reconcile_tool_calls(
            &transcript,
            &tool_calls,
            turns_used,
            self.stop_reason.as_deref(),
        )?;
        let warranted = request
            .resolved_warrants
            .as_ref()
            .filter(|_| request.mutation_policy == Some(MutationPolicy::WarrantRequired));
        for call in tool_calls.iter().filter(|call| call.mutating && call.ok) {
            let Some(warrant) = warranted.and_then(|warrants| warrants.get(&call.tool)) else {
                return Err("AGENT_MUTATION_FORBIDDEN");
            };
            if call.warrant_action_id.as_deref() != Some(warrant.action_id.as_str())
                || call.args_sha256 != warrant.args_sha256
            {
                return Err("AGENT_WARRANT_MISMATCH");
            }
        }
        let mut used_actions = HashSet::new();
        if tool_calls
            .iter()
            .filter_map(|call| call.warrant_action_id.as_deref())
            .any(|action_id| !used_actions.insert(action_id))
        {
            return Err("AGENT_WARRANT_MISMATCH");
        }
        if tool_calls
            .iter()
            .any(|call| !request.allowed_tools.contains(&call.tool) && call.ok)
        {
            return Err("AGENT_TOOL_NOT_ALLOWED");
        }
        let mut receipt = serde_json::json!({
            "output": output,
            "status": "completed",
            "turnsUsed": turns_used,
            "totalTokens": total_tokens,
            "toolCalls": calls,
            "transcriptSha256": digest,
        });
        if let Some(reason) = &self.stop_reason {
            receipt["stopReason"] = Value::String(reason.clone());
        }
        let evidence_bytes = serde_json::to_vec(&receipt["toolCalls"]).map_err(|_| INVALID)?;
        if evidence_bytes.len() > MAX_AGENT_LOOP_RECEIPT_BYTES {
            return Err("AGENT_RESPONSE_TOO_LARGE");
        }
        Ok((receipt, AgentLoopFailureEvidence::executed(&tool_calls)))
    }
}

#[derive(Clone, Debug, thiserror::Error, PartialEq, Eq)]
pub enum AgentExecError {
    #[error("agent worker rejected the request")]
    Rejected,
    #[error("agent tenant mismatch")]
    TenantMismatch,
    #[error("agent model error")]
    ModelError,
    #[error("agent response too large")]
    ResponseTooLarge,
    #[error("agent request timed out")]
    Timeout,
    #[error("agent worker did not execute the request: {0}")]
    Unexecuted(Box<AgentExecError>),
}

impl AgentExecError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::TenantMismatch => "AGENT_TENANT_MISMATCH",
            Self::Rejected | Self::ModelError => "AGENT_MODEL_ERROR",
            Self::ResponseTooLarge => "AGENT_RESPONSE_TOO_LARGE",
            Self::Timeout => "AGENT_TIMEOUT",
            Self::Unexecuted(cause) => cause.code(),
        }
    }

    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Unexecuted(cause) => cause.is_retryable(),
            other => matches!(other, Self::ModelError | Self::Timeout),
        }
    }

    pub fn is_unexecuted(&self) -> bool {
        matches!(self, Self::Unexecuted(_))
    }

    fn unexecuted(self) -> Self {
        Self::Unexecuted(Box::new(self))
    }

    fn from_status(status: StatusCode) -> Self {
        match status {
            StatusCode::FORBIDDEN => Self::TenantMismatch,
            StatusCode::REQUEST_TIMEOUT | StatusCode::GATEWAY_TIMEOUT => Self::Timeout,
            StatusCode::CONFLICT | StatusCode::TOO_MANY_REQUESTS => Self::ModelError,
            status if status.is_server_error() => Self::ModelError,
            _ => Self::Rejected,
        }
    }
}

impl From<reqwest::Error> for AgentExecError {
    fn from(error: reqwest::Error) -> Self {
        if error.is_builder() {
            Self::Rejected.unexecuted()
        } else if error.is_connect() {
            if error.is_timeout() {
                Self::Timeout.unexecuted()
            } else {
                Self::ModelError.unexecuted()
            }
        } else if error.is_timeout() {
            Self::Timeout
        } else {
            Self::ModelError
        }
    }
}

#[async_trait]
pub trait AgentExecutor: Send + Sync {
    async fn run(&self, request: AgentRunRequest) -> Result<AgentRunResult, AgentExecError>;
}

#[async_trait]
pub(crate) trait AgentDnsResolver: Send + Sync {
    async fn resolve(
        &self,
        host: &str,
        port: u16,
    ) -> Result<Vec<std::net::SocketAddr>, std::io::Error>;
}

struct SystemAgentDnsResolver;

#[async_trait]
impl AgentDnsResolver for SystemAgentDnsResolver {
    async fn resolve(
        &self,
        host: &str,
        port: u16,
    ) -> Result<Vec<std::net::SocketAddr>, std::io::Error> {
        let addrs = tokio::net::lookup_host((host, port)).await?;
        Ok(addrs.collect())
    }
}

pub struct HttpAgentExecutor {
    endpoint: Url,
    secret: String,
    allow_private_http: bool,
    dns_resolver: Arc<dyn AgentDnsResolver>,
}

const AWS_IPV6_METADATA: std::net::Ipv6Addr =
    std::net::Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254);

fn is_forbidden_agent_ipv4(v4: std::net::Ipv4Addr) -> bool {
    v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4 == std::net::Ipv4Addr::new(100, 100, 100, 200)
}

fn is_forbidden_agent_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => is_forbidden_agent_ipv4(v4),
        std::net::IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_forbidden_agent_ipv4(v4);
            }
            let segs = v6.segments();
            v6.is_unspecified()
                || v6.is_multicast()
                || v6 == AWS_IPV6_METADATA
                || (segs[0] & 0xffc0) == 0xfe80
                || (segs[..6] == [0, 0, 0, 0, 0, 0] && !v6.is_loopback() && !v6.is_unspecified())
        }
    }
}

fn is_private_agent_ipv4(v4: std::net::Ipv4Addr) -> bool {
    if is_forbidden_agent_ipv4(v4) {
        return false;
    }
    v4.is_loopback() || v4.is_private()
}

fn is_allowed_resolved_agent_ip(
    ip: std::net::IpAddr,
    scheme: &str,
    allow_private_http: bool,
) -> bool {
    if is_forbidden_agent_ip(ip) {
        return false;
    }
    if scheme == "https" {
        return true;
    }
    match ip {
        std::net::IpAddr::V4(v4) => {
            if allow_private_http {
                is_private_agent_ipv4(v4)
            } else {
                v4.is_loopback()
            }
        }
        std::net::IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return if allow_private_http {
                    is_private_agent_ipv4(v4)
                } else {
                    v4.is_loopback()
                };
            }
            if allow_private_http {
                v6.is_loopback() || ((v6.segments()[0] & 0xfe00) == 0xfc00)
            } else {
                v6.is_loopback()
            }
        }
    }
}

fn is_private_agent_http_host(host: &str) -> bool {
    if matches!(host, "127.0.0.1" | "[::1]" | "localhost") {
        return true;
    }
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => is_private_agent_ipv4(v4),
            std::net::IpAddr::V6(v6) => {
                if let Some(v4) = v6.to_ipv4_mapped() {
                    return is_private_agent_ipv4(v4);
                }
                if v6 == AWS_IPV6_METADATA || (v6.segments()[0] & 0xffc0) == 0xfe80 {
                    return false;
                }
                v6.is_loopback() || ((v6.segments()[0] & 0xfe00) == 0xfc00)
            }
        };
    }
    let lower = host.to_ascii_lowercase();
    let normalized = lower.trim_end_matches('.');
    if matches!(
        normalized,
        "metadata"
            | "metadata.google.internal"
            | "metadata.goog"
            | "instance-data"
            | "instance-data.ec2.internal"
    ) || normalized.starts_with("metadata.")
    {
        return false;
    }
    // Docker Compose / cluster service names (single-label hostnames) and private local suffixes.
    let is_single_label = !lower.is_empty()
        && !lower.contains('.')
        && lower
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    is_single_label
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower.ends_with(".lan")
        || lower.ends_with(".docker")
}

impl HttpAgentExecutor {
    pub fn new(
        base_url: impl AsRef<str>,
        internal_secret: impl Into<String>,
    ) -> Result<Self, &'static str> {
        Self::new_with_private_http(base_url, internal_secret, false)
    }

    pub fn new_with_private_http(
        base_url: impl AsRef<str>,
        internal_secret: impl Into<String>,
        allow_private_http: bool,
    ) -> Result<Self, &'static str> {
        const INVALID: &str = "invalid ARCHWAY_FLOWS_AGENT_WORKER_URL";
        let base_url = base_url.as_ref();
        let mut endpoint = Url::parse(base_url).map_err(|_| INVALID)?;
        let http_allowed = endpoint.host_str().is_some_and(|host| {
            matches!(host, "127.0.0.1" | "[::1]" | "localhost")
                || (allow_private_http && is_private_agent_http_host(host))
        });
        if !(endpoint.scheme() == "https" || (endpoint.scheme() == "http" && http_allowed))
            || !endpoint.username().is_empty()
            || endpoint.password().is_some()
            || endpoint.path() != "/"
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
        {
            return Err(INVALID);
        }
        endpoint.set_path(AGENT_PATH);
        crate::init_crypto_provider();
        Ok(Self {
            endpoint,
            secret: internal_secret.into(),
            allow_private_http,
            dns_resolver: Arc::new(SystemAgentDnsResolver),
        })
    }

    #[cfg(test)]
    pub(crate) fn with_dns_resolver(mut self, resolver: Arc<dyn AgentDnsResolver>) -> Self {
        self.dns_resolver = resolver;
        self
    }

    async fn pinned_client(&self) -> Result<Client, AgentExecError> {
        let host = self
            .endpoint
            .host_str()
            .ok_or_else(|| AgentExecError::Rejected.unexecuted())?;
        let bare_host = host.trim_start_matches('[').trim_end_matches(']');
        let port = self
            .endpoint
            .port_or_known_default()
            .filter(|p| *p != 0)
            .ok_or_else(|| AgentExecError::Rejected.unexecuted())?;
        let literal_ip = bare_host.parse::<std::net::IpAddr>().ok();
        let pinned_addrs: Vec<std::net::SocketAddr> = match literal_ip {
            Some(ip) => vec![std::net::SocketAddr::new(ip, port)],
            None => {
                let resolved = self
                    .dns_resolver
                    .resolve(bare_host, port)
                    .await
                    .map_err(|_| AgentExecError::ModelError.unexecuted())?;
                let mut unique = Vec::with_capacity(resolved.len());
                for addr in resolved {
                    let normalized = std::net::SocketAddr::new(addr.ip(), port);
                    if !unique.contains(&normalized) {
                        unique.push(normalized);
                    }
                }
                unique
            }
        };
        if pinned_addrs.is_empty()
            || pinned_addrs.iter().any(|addr| {
                !is_allowed_resolved_agent_ip(
                    addr.ip(),
                    self.endpoint.scheme(),
                    self.allow_private_http,
                )
            })
        {
            return Err(AgentExecError::Rejected.unexecuted());
        }
        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .tcp_nodelay(true);
        if literal_ip.is_none() {
            builder = builder.resolve_to_addrs(bare_host, &pinned_addrs);
        }
        builder
            .build()
            .map_err(|_| AgentExecError::Rejected.unexecuted())
    }
}

#[async_trait]
impl AgentExecutor for HttpAgentExecutor {
    async fn run(&self, mut request: AgentRunRequest) -> Result<AgentRunResult, AgentExecError> {
        request.timeout_ms = request.timeout_ms.min(MAX_AGENT_TIMEOUT_MS);
        let bytes =
            serde_json::to_vec(&request).map_err(|_| AgentExecError::Rejected.unexecuted())?;
        let signature =
            sign_internal_request(&self.secret, "POST", AGENT_PATH, &bytes, unix_secs_now());
        if signature.is_empty() {
            return Err(AgentExecError::Rejected.unexecuted());
        }
        let client = self.pinned_client().await?;
        let mut response = client
            .post(self.endpoint.clone())
            .header("x-archway-internal-signature", signature)
            .header("x-archway-org-id", &request.org_id)
            .header("x-archway-request-id", Uuid::new_v4().to_string())
            .header("content-type", "application/json")
            .timeout(Duration::from_millis(
                request.timeout_ms.saturating_add(15_000),
            ))
            .body(bytes)
            .send()
            .await?;
        let status = response.status();
        if status != StatusCode::OK {
            let error = AgentExecError::from_status(status);
            let unexecuted = status == StatusCode::PAYLOAD_TOO_LARGE
                || bounded_body(&mut response, MAX_AGENT_REJECTION_BYTES)
                    .await
                    .ok()
                    .and_then(|body| AgentRejection::decode(&body))
                    .is_some_and(|rejection| rejection.is_unexecuted());
            return Err(if unexecuted {
                error.unexecuted()
            } else {
                error
            });
        }
        let media_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split(';').next());
        if !media_type.is_some_and(|v| v.trim().eq_ignore_ascii_case("application/json")) {
            return Err(AgentExecError::Rejected);
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_AGENT_RESPONSE_BYTES as u64)
        {
            return Err(AgentExecError::ResponseTooLarge);
        }
        let body = bounded_body(&mut response, MAX_AGENT_RESPONSE_BYTES).await?;
        serde_json::from_slice(&body).map_err(|_| AgentExecError::ModelError)
    }
}

const MAX_AGENT_REJECTION_BYTES: usize = 16 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentRejection {
    uncertain_action_ids: Vec<String>,
    completed_action_ids: Vec<String>,
}

impl AgentRejection {
    fn is_unexecuted(&self) -> bool {
        self.uncertain_action_ids.is_empty() && self.completed_action_ids.is_empty()
    }

    fn decode(body: &[u8]) -> Option<Self> {
        serde_json::from_slice(body).ok()
    }
}

async fn bounded_body(
    response: &mut reqwest::Response,
    limit: usize,
) -> Result<Vec<u8>, AgentExecError> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > limit - body.len() {
            return Err(AgentExecError::ResponseTooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

#[derive(Default)]
pub(super) struct LoopProgress {
    dispatched: AtomicBool,
    validated: std::sync::Mutex<Option<AgentLoopFailureEvidence>>,
}

impl LoopProgress {
    fn dispatch(&self) {
        self.dispatched.store(true, Ordering::SeqCst);
    }

    fn is_dispatched(&self) -> bool {
        self.dispatched.load(Ordering::SeqCst)
    }

    fn validate(&self, evidence: &AgentLoopFailureEvidence) {
        *self
            .validated
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(evidence.clone());
    }

    fn cancellation_evidence(&self, live_action_ids: &[String]) -> AgentLoopFailureEvidence {
        let validated = self
            .validated
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        validated.unwrap_or_else(|| {
            if self.is_dispatched() {
                AgentLoopFailureEvidence {
                    uncertain_action_ids: live_action_ids.to_vec(),
                    completed_action_ids: Vec::new(),
                }
            } else {
                AgentLoopFailureEvidence::untouched()
            }
        })
    }
}

impl FlowActivities {
    pub(super) async fn run_agent_until_cancelled(
        &self,
        req: AgentRunRequest,
        cancelled: impl Future<Output = ()>,
        heartbeat: impl Future<Output = ()>,
    ) -> Result<AgentRunResult, ActivityError> {
        let warranted = req.is_agent_loop() && req.resolved_warrants.is_some();
        let live_action_ids = self.live_action_ids(&req);
        let progress = LoopProgress::default();
        let cancellation = || {
            if warranted {
                ActivityError::cancelled_with_details(
                    progress.cancellation_evidence(&live_action_ids),
                )
            } else {
                ActivityError::cancelled()
            }
        };
        tokio::select! {
            biased;
            _ = cancelled => Err(cancellation()),
            result = self.run_agent_tracking(req, &progress) => result,
            _ = heartbeat => Err(cancellation()),
        }
    }

    async fn run_agent_tracking(
        &self,
        req: AgentRunRequest,
        progress: &LoopProgress,
    ) -> Result<AgentRunResult, ActivityError> {
        let warranted = req.is_agent_loop() && req.resolved_warrants.is_some();
        let holds_write_authority = !self.live_action_ids(&req).is_empty();
        let result = self.dispatch_agent(req, progress).await;
        if warranted && !(holds_write_authority && progress.is_dispatched()) {
            return result.map_err(untouched);
        }
        result
    }

    fn live_action_ids(&self, req: &AgentRunRequest) -> Vec<String> {
        if self.shadow_sink.is_some()
            || req.mutation_policy != Some(MutationPolicy::WarrantRequired)
        {
            return Vec::new();
        }
        req.resolved_warrants
            .iter()
            .flatten()
            .map(|(_, warrant)| warrant.action_id.clone())
            .collect()
    }

    async fn dispatch_agent(
        &self,
        mut req: AgentRunRequest,
        progress: &LoopProgress,
    ) -> Result<AgentRunResult, ActivityError> {
        let _permit = self
            .acquire_connector(&req.org_id, &format!("agent:{}", req.connect_profile_slug))
            .await?;
        let executor = self
            .agent_executor
            .as_ref()
            .ok_or_else(|| failure("AGENT_EXECUTOR_UNCONFIGURED", true))?;
        let org_id = req.org_id.clone();
        if self.shadow_sink.is_some() {
            req.allow_governed_writes = Some(false);
            req.warrant = None;
            req.resolved_warrants = None;
            if req.is_agent_loop() {
                req.mutation_policy = Some(MutationPolicy::ReadOnly);
            }
        }
        if let Some(input) = req.input.take() {
            req.input = Some(
                hydrate(&*self.blob_store, &org_id, input)
                    .await
                    .map_err(data_error)?,
            );
        }
        if let Some(warrant) = &mut req.warrant {
            if warrant.org_id != org_id {
                return Err(failure("WARRANT_ORG_MISMATCH", true));
            }
            let claims = warrant.claims.take();
            warrant.warrant_token = self
                .resolve_agent_warrant_token(
                    &org_id,
                    &warrant.action_id,
                    &warrant.warrant_token,
                    claims.as_ref(),
                )
                .await?;
        }
        if req.mutation_policy != Some(MutationPolicy::WarrantRequired) {
            req.resolved_warrants = None;
        }
        let audit = req.is_agent_loop().then(|| {
            let mut audit = req.clone();
            audit.input = None;
            audit
        });
        for (tool, warrant) in req.resolved_warrants.iter_mut().flatten() {
            if warrant.org_id != org_id {
                return Err(failure("WARRANT_ORG_MISMATCH", true));
            }
            if &warrant.tool != tool {
                return Err(failure("WARRANT_BINDING_MISMATCH", true));
            }
            let claims = warrant.claims.take();
            warrant.warrant_token = self
                .resolve_agent_warrant_token(
                    &org_id,
                    &warrant.action_id,
                    &warrant.warrant_token,
                    claims.as_ref(),
                )
                .await?;
        }
        let oversized =
            serde_json::to_vec(&req).map_or(true, |body| body.len() > MAX_AGENT_REQUEST_BYTES);
        if oversized {
            let rejected = failure("PAYLOAD_TOO_LARGE", true);
            return Err(if audit.is_some() {
                untouched(rejected)
            } else {
                rejected
            });
        }
        progress.dispatch();
        let mut result = executor.run(req).await.map_err(|err| {
            let rejected = failure(err.code(), !err.is_retryable());
            if audit.is_some() && err.is_unexecuted() {
                untouched(rejected)
            } else {
                rejected
            }
        })?;
        let evidence = audit
            .as_ref()
            .and_then(|request| result.take_failure_evidence(request));
        let (output, executed) = match &audit {
            Some(request) => result
                .take_loop_receipt(request)
                .map(|(receipt, executed)| (receipt, Some(executed))),
            None => result.take_output().map(|output| (output, None)),
        }
        .map_err(|code| {
            loop_failure(
                code,
                !matches!(code, "AGENT_MODEL_ERROR" | "AGENT_TIMEOUT"),
                evidence,
            )
        })?;
        if let Some(executed) = &executed {
            progress.validate(executed);
        }
        let stored = self.externalize(&org_id, output).await;
        let Some(executed) = executed else {
            result.output = Some(stored?);
            return Ok(result);
        };
        match stored {
            Ok(output) => Ok(AgentRunResult {
                ok: true,
                output: Some(output),
                status: result.status,
                turns_used: result.turns_used,
                total_tokens: result.total_tokens,
                transcript_sha256: result.transcript_sha256,
                stop_reason: result.stop_reason,
                completed_action_ids: Some(executed.completed_action_ids),
                ..AgentRunResult::default()
            }),
            Err(error) => Err(with_evidence(error, executed)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        activities::WorkerServices,
        connect::ConnectClient,
        control_plane::ControlPlaneClient,
        ledger::ActionLedgerClient,
        limits::{ConnectorRateLimiter, TenantConcurrencyLimiter},
    };
    use serde_json::json;
    use std::sync::Arc;

    impl FlowActivities {
        async fn run_agent(&self, req: AgentRunRequest) -> Result<AgentRunResult, ActivityError> {
            self.run_agent_tracking(req, &LoopProgress::default()).await
        }
    }

    struct EchoAgent(TenantConcurrencyLimiter);

    #[async_trait]
    impl AgentExecutor for EchoAgent {
        async fn run(&self, request: AgentRunRequest) -> Result<AgentRunResult, AgentExecError> {
            assert!(
                self.0
                    .try_acquire_or_wait(&request.org_id, Duration::ZERO)
                    .await
                    .is_err()
            );
            let input = request.input.unwrap();
            assert_eq!(input["order"]["id"], 42);
            Ok(AgentRunResult {
                ok: true,
                output: Some(input),
                ..Default::default()
            })
        }
    }

    #[tokio::test]
    async fn local_agent_hydrates_under_permit_then_externalizes_and_throttles() {
        let tenant_limiter = TenantConcurrencyLimiter::new(1, 1);
        let services = WorkerServices {
            agent_executor: Some(Arc::new(EchoAgent(tenant_limiter.clone()))),
            tenant_limiter: tenant_limiter.clone(),
            tenant_acquire_timeout: Duration::from_millis(50),
            connector_rate_limiter: ConnectorRateLimiter::new(1.0, 0.001),
            ..WorkerServices::default()
        };
        let activities = FlowActivities::new(
            &services,
            ConnectClient::new("", ""),
            ActionLedgerClient::new("", "").unwrap(),
            ControlPlaneClient::new("", "").unwrap(),
        );
        let order = json!({"id":42,"details":"x".repeat(70_000)});
        let blob = activities.externalize("org", order.clone()).await.unwrap();
        assert!(blob.get("$blobRef").is_some());
        let request: AgentRunRequest = serde_json::from_value(json!({
            "orgId":"org","connectProfileSlug":"primary","instructions":"return order",
            "input":{"order":blob},"allowedTools":["order.fetch"],"maxSteps":2,
            "timeoutMs":1000,"outputSchema":{"type":"object"}
        }))
        .unwrap();
        let output = activities
            .run_agent(request.clone())
            .await
            .unwrap()
            .output
            .unwrap();
        assert!(output.get("$blobRef").is_some());
        let hydrated = hydrate(&*activities.blob_store, "org", output)
            .await
            .unwrap();
        assert_eq!(hydrated["order"], order);
        let _held = tenant_limiter
            .try_acquire_or_wait("org", Duration::ZERO)
            .await
            .unwrap();
        let Err(ActivityError::Application(error)) = activities.run_agent(request).await else {
            panic!("expected rate limiting before tenant acquisition")
        };
        assert_eq!(error.type_name(), Some("CONNECTOR_RATE_LIMITED"));
        assert!(!error.is_non_retryable());
        assert!(error.next_retry_delay().unwrap() > Duration::ZERO);
        let Err(ActivityError::Application(tenant)) = activities
            .acquire_connector("org", "http:example.test")
            .await
        else {
            panic!("expected tenant concurrency limit");
        };
        assert_eq!(tenant.type_name(), Some("TENANT_CONCURRENCY_LIMITED"));
        assert!(!tenant.is_non_retryable());
        assert!(tenant.next_retry_delay().is_none());
    }

    #[test]
    fn agent_endpoint_requires_an_origin_and_limits_cleartext_to_loopback() {
        for base in [
            "https://agent.example",
            "https://agent.example:8443/",
            "http://localhost",
            "http://127.0.0.1:8080/",
            "http://[::1]:8080",
        ] {
            let agent = HttpAgentExecutor::new(base, "test").unwrap();
            assert_eq!(agent.endpoint.path(), AGENT_PATH);
        }
        for base in [
            "invalid",
            "http://agent.example",
            "http://agent-worker:4103",
            "http://localhost.example",
            "http://[::2]",
            "ftp://localhost",
            "https://user@agent.example",
            "https://:pass@agent.example",
            "https://agent.example/prefix/",
            "https://agent.example/?query",
            "https://agent.example/#fragment",
        ] {
            assert!(HttpAgentExecutor::new(base, "test").is_err(), "{base}");
        }

        for base in [
            "http://agent-worker:4103",
            "http://agent.internal:4103",
            "http://10.0.0.5:4103",
            "http://172.18.0.4:4103",
            "http://192.168.1.20:4103",
            "http://[fd00::1]:4103",
        ] {
            assert!(
                HttpAgentExecutor::new_with_private_http(base, "test", true).is_ok(),
                "{base}"
            );
            assert!(
                HttpAgentExecutor::new_with_private_http(base, "test", false).is_err(),
                "{base}"
            );
        }
        for blocked in [
            "http://169.254.169.254:80",
            "http://[fe80::1]:4103",
            "http://[fd00:ec2::254]/",
            "http://metadata/",
            "http://metadata./",
            "http://metadata.google.internal/",
            "http://metadata.google.internal./",
            "http://metadata.goog/",
            "http://metadata.internal/",
            "http://instance-data/",
            "http://instance-data.ec2.internal/",
            "http://agent.example:4103",
        ] {
            assert!(
                HttpAgentExecutor::new_with_private_http(blocked, "test", true).is_err(),
                "{blocked}"
            );
        }
    }

    #[test]
    fn http_agent_executor_handles_ipv4_mapped_ipv6_addresses() {
        for blocked in [
            "http://[::ffff:169.254.169.254]:8080",
            "http://[::ffff:169.254.0.1]:8080",
            "http://[::ffff:8.8.8.8]:8080",
            "http://[::ffff:192.0.2.1]:8080",
        ] {
            assert!(
                HttpAgentExecutor::new_with_private_http(blocked, "test", true).is_err(),
                "expected blocked with allow_private_http=true: {blocked}"
            );
            assert!(
                HttpAgentExecutor::new_with_private_http(blocked, "test", false).is_err(),
                "expected blocked with allow_private_http=false: {blocked}"
            );
        }
        for allowed in [
            "http://[::ffff:127.0.0.1]:8080",
            "http://[::ffff:10.0.0.5]:8080",
            "http://[::ffff:172.18.0.4]:8080",
            "http://[::ffff:192.168.1.20]:8080",
        ] {
            assert!(
                HttpAgentExecutor::new_with_private_http(allowed, "test", true).is_ok(),
                "expected allowed with allow_private_http=true: {allowed}"
            );
            assert!(
                HttpAgentExecutor::new_with_private_http(allowed, "test", false).is_err(),
                "expected rejected with allow_private_http=false: {allowed}"
            );
        }
        assert!(!is_private_agent_http_host("[::ffff:169.254.169.254]"));
        assert!(!is_private_agent_http_host("[::ffff:a9fe:a9fe]"));
        assert!(is_private_agent_http_host("[::ffff:127.0.0.1]"));
        assert!(is_private_agent_http_host("[::ffff:7f00:1]"));
        assert!(is_private_agent_http_host("[::ffff:10.0.0.5]"));
        assert!(is_private_agent_http_host("[::ffff:a00:5]"));
    }

    #[tokio::test]
    async fn http_agent_executor_refuses_redirect_to_metadata_endpoint() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };

        async fn read_http_request(stream: &mut tokio::net::TcpStream) {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 1024];
            let header_end = loop {
                let Ok(n) = stream.read(&mut chunk).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let headers = String::from_utf8_lossy(&buf[..header_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.trim()
                        .eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            while buf.len() < header_end + content_length {
                let Ok(n) = stream.read(&mut chunk).await else {
                    break;
                };
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
        }

        async fn spawn_redirect_server(
            status_line: &'static str,
            location: String,
        ) -> (String, Arc<AtomicBool>, tokio::task::JoinHandle<()>) {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let contacted = Arc::new(AtomicBool::new(false));
            let contacted_flag = contacted.clone();
            let handle = tokio::spawn(async move {
                while let Ok((mut stream, _)) = listener.accept().await {
                    contacted_flag.store(true, Ordering::SeqCst);
                    read_http_request(&mut stream).await;
                    let response = format!(
                        "HTTP/1.1 {status_line}\r\nLocation: {location}\r\nContent-Length: 0\r\n\r\n"
                    );
                    let _ = stream.write_all(response.as_bytes()).await;
                    let _ = stream.flush().await;
                    let _ = stream.shutdown().await;
                }
            });
            (base, contacted, handle)
        }

        let make_request = || -> AgentRunRequest {
            serde_json::from_value(json!({
                "orgId": "org",
                "connectProfileSlug": "primary",
                "instructions": "test redirect",
                "allowedTools": ["read"],
                "maxSteps": 1,
                "timeoutMs": 5_000,
                "outputSchema": {"type": "object"}
            }))
            .unwrap()
        };

        // 1. 302 redirect targeting cloud metadata IP is never followed.
        let (meta_base, meta_redirect_hit, meta_server) = spawn_redirect_server(
            "302 Found",
            "http://169.254.169.254/latest/meta-data/".to_owned(),
        )
        .await;
        let meta_agent =
            HttpAgentExecutor::new_with_private_http(&meta_base, "test", true).unwrap();
        let err = meta_agent.run(make_request()).await.err().unwrap();
        assert_eq!(err, AgentExecError::Rejected);
        assert!(!err.is_retryable());
        assert!(meta_redirect_hit.load(Ordering::SeqCst));
        meta_server.abort();

        // 2. 302 and 307 redirects targeting a live local listener never contact the target.
        let target_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target_addr = target_listener.local_addr().unwrap();
        let target_contacted = Arc::new(AtomicBool::new(false));
        let target_flag = target_contacted.clone();
        let target_server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = target_listener.accept().await {
                target_flag.store(true, Ordering::SeqCst);
                let _ = stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 23\r\n\r\n{\"ok\":true,\"output\":{}}",
                    )
                    .await;
                let _ = stream.shutdown().await;
            }
        });

        let target_url = format!("http://{target_addr}/latest/meta-data/");
        for status_line in ["302 Found", "307 Temporary Redirect"] {
            let (redirect_base, redirect_hit, redirect_server) =
                spawn_redirect_server(status_line, target_url.clone()).await;
            let agent =
                HttpAgentExecutor::new_with_private_http(&redirect_base, "test", true).unwrap();
            let err = agent.run(make_request()).await.err().unwrap();
            assert_eq!(err, AgentExecError::Rejected, "{status_line}");
            assert!(!err.is_retryable(), "{status_line}");
            assert!(redirect_hit.load(Ordering::SeqCst), "{status_line}");
            redirect_server.abort();
        }

        tokio::task::yield_now().await;
        assert!(
            !target_contacted.load(Ordering::SeqCst),
            "redirect target listener must never be contacted"
        );
        target_server.abort();
    }

    #[tokio::test]
    async fn http_agent_executor_resolves_pins_ip_and_rejects_metadata_dns_rebinding() {
        use std::net::{IpAddr, SocketAddr};
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };

        struct FixedAgentDns(Vec<SocketAddr>);
        #[async_trait]
        impl AgentDnsResolver for FixedAgentDns {
            async fn resolve(
                &self,
                _host: &str,
                _port: u16,
            ) -> Result<Vec<SocketAddr>, std::io::Error> {
                Ok(self.0.clone())
            }
        }

        let make_request = || -> AgentRunRequest {
            serde_json::from_value(json!({
                "orgId": "org",
                "connectProfileSlug": "primary",
                "instructions": "test dns pinning",
                "allowedTools": ["read"],
                "maxSteps": 1,
                "timeoutMs": 5_000,
                "outputSchema": {"type": "object"}
            }))
            .unwrap()
        };

        // 1. Hostname resolves via AgentDnsResolver to local listener and pins the validated IP.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let hit = Arc::new(AtomicBool::new(false));
        let hit_srv = hit.clone();
        let server = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                hit_srv.store(true, Ordering::SeqCst);
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let body = r#"{"ok":true,"output":{"pinned":true}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });

        let pinned_agent = HttpAgentExecutor::new_with_private_http(
            format!("http://agent-worker.internal:{}", addr.port()),
            "test-secret",
            true,
        )
        .unwrap()
        .with_dns_resolver(Arc::new(FixedAgentDns(vec![addr])));
        let result = pinned_agent.run(make_request()).await.unwrap();
        assert_eq!(result.output, Some(json!({"pinned": true})));
        assert!(hit.load(Ordering::SeqCst));

        // 2. DNS rebinding to any metadata / link-local / unspecified IP (even mixed with loopback) fails closed.
        let bad_ips: &[&str] = &[
            "169.254.169.254",
            "169.254.0.1",
            "0.0.0.0",
            "100.100.100.200",
            "fe80::1",
            "fd00:ec2::254",
            "::ffff:169.254.169.254",
            "::",
        ];
        for raw_ip in bad_ips {
            let ip: IpAddr = raw_ip.parse().unwrap();
            let bad_addr = SocketAddr::new(ip, addr.port());
            // Pure bad answer AND mixed [good, bad] answer must both fail closed without contacting server.
            for answers in [vec![bad_addr], vec![addr, bad_addr]] {
                hit.store(false, Ordering::SeqCst);
                let agent = HttpAgentExecutor::new_with_private_http(
                    format!("http://agent-worker.internal:{}", addr.port()),
                    "test-secret",
                    true,
                )
                .unwrap()
                .with_dns_resolver(Arc::new(FixedAgentDns(answers)));
                let err = agent.run(make_request()).await.err().unwrap();
                assert_eq!(
                    err,
                    AgentExecError::Rejected.unexecuted(),
                    "expected rejection for {raw_ip}"
                );
                assert!(!err.is_retryable(), "expected non-retryable for {raw_ip}");
                assert!(err.is_unexecuted(), "expected unexecuted for {raw_ip}");
                assert!(
                    !hit.load(Ordering::SeqCst),
                    "listener must not be contacted when DNS includes {raw_ip}"
                );
            }
            // HTTPS endpoints must ALSO reject forbidden metadata/link-local/unspecified IPs.
            assert!(
                !is_allowed_resolved_agent_ip(ip, "https", false),
                "https must reject {raw_ip}"
            );
        }

        // 3. Public IP on cleartext private HTTP and private IP on loopback-only HTTP fail closed.
        let public_addr = SocketAddr::new("93.184.216.34".parse().unwrap(), addr.port());
        let pub_agent = HttpAgentExecutor::new_with_private_http(
            format!("http://agent-worker.internal:{}", addr.port()),
            "test-secret",
            true,
        )
        .unwrap()
        .with_dns_resolver(Arc::new(FixedAgentDns(vec![public_addr])));
        assert_eq!(
            pub_agent.run(make_request()).await.err().unwrap(),
            AgentExecError::Rejected.unexecuted()
        );

        let private_addr = SocketAddr::new("10.0.0.5".parse().unwrap(), addr.port());
        let localhost_agent = HttpAgentExecutor::new_with_private_http(
            format!("http://localhost:{}", addr.port()),
            "test-secret",
            false,
        )
        .unwrap()
        .with_dns_resolver(Arc::new(FixedAgentDns(vec![private_addr])));
        assert_eq!(
            localhost_agent.run(make_request()).await.err().unwrap(),
            AgentExecError::Rejected.unexecuted()
        );

        // Localhost IPv4 and IPv6 remain allowed for sidecars.
        assert!(is_allowed_resolved_agent_ip(
            "127.0.0.1".parse().unwrap(),
            "http",
            false
        ));
        assert!(is_allowed_resolved_agent_ip(
            "::1".parse().unwrap(),
            "http",
            false
        ));
        server.abort();
    }

    #[tokio::test]
    async fn http_agent_bounds_chunked_json_and_clamps_the_signed_request() {
        use axum::{Json, Router, body::Body, routing::post};
        use std::convert::Infallible;
        use tokio::net::TcpListener;

        let app = Router::new().route(
            AGENT_PATH,
            post(async |Json(req): Json<AgentRunRequest>| {
                assert_eq!(req.timeout_ms, 300_000);
                let json = r#"{"ok":true,"output":42}"#;
                let (content_type, body) = match req.instructions.as_str() {
                    "text" => ("text/plain", Body::from(json)),
                    "oversized" => (
                        "application/json",
                        Body::from(" ".repeat(MAX_AGENT_RESPONSE_BYTES + 1)),
                    ),
                    mode => {
                        let padding = MAX_AGENT_RESPONSE_BYTES - json.len();
                        let chunks = [
                            json.to_owned(),
                            " ".repeat(padding),
                            if mode == "extra" { " " } else { "" }.to_owned(),
                        ];
                        let stream = futures::stream::iter(chunks.map(Ok::<_, Infallible>));
                        ("Application/JSON; charset=utf-8", Body::from_stream(stream))
                    }
                };
                ([(CONTENT_TYPE, content_type)], body)
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let agent = HttpAgentExecutor::new(base, "test").unwrap();
        let request = |mode: &str| {
            serde_json::from_value(json!({
                "orgId":"org","connectProfileSlug":"primary","instructions":mode,
                "allowedTools":["read"],"maxSteps":1,"timeoutMs":u64::MAX,
                "outputSchema":{"type":"number"}
            }))
            .unwrap()
        };
        let result = agent.run(request("exact")).await.unwrap();
        assert_eq!(result.output, Some(json!(42)));
        for mode in ["extra", "oversized"] {
            let error = agent.run(request(mode)).await.err().unwrap();
            assert_eq!(error.code(), "AGENT_RESPONSE_TOO_LARGE");
            assert!(!error.is_retryable());
        }
        assert_eq!(
            agent.run(request("text")).await.err().unwrap().code(),
            "AGENT_MODEL_ERROR"
        );
        server.abort();
    }

    #[test]
    fn retry_only_transient_http_errors() {
        for status in [400, 401, 403, 413, 307] {
            assert!(
                !AgentExecError::from_status(StatusCode::from_u16(status).unwrap()).is_retryable()
            );
        }
        for status in [409, 429, 500, 503, 504] {
            let error = AgentExecError::from_status(StatusCode::from_u16(status).unwrap());
            assert!(error.is_retryable());
            assert!(!error.is_unexecuted());
            let unexecuted = error.clone().unexecuted();
            assert!(unexecuted.is_retryable() && unexecuted.is_unexecuted());
            assert_eq!(unexecuted.code(), error.code());
        }
        assert_eq!(
            AgentExecError::from_status(StatusCode::FORBIDDEN).code(),
            "AGENT_TENANT_MISMATCH"
        );
    }

    #[test]
    fn agent_results_preserve_json_null_and_reject_missing_outputs_and_raw_secrets() {
        let result = |v| {
            serde_json::from_value::<AgentRunResult>(v)
                .unwrap()
                .take_output()
        };
        assert_eq!(result(json!({"ok":true,"output":null})), Ok(Value::Null));
        assert_eq!(
            result(json!({"ok":true})),
            Err("AGENT_OUTPUT_SCHEMA_INVALID")
        );
        assert_eq!(
            result(json!({"ok":true,"output":{"nested":[{"password":"literal"}]}})),
            Err("AGENT_SECRET_DETECTED")
        );
        for output in [
            json!({"$secretRef":"vault:orders/key"}),
            json!({"nested":[{"more":[{"$secretRef":"env:SHOP_API"}]}]}),
            json!([{"$secretRef":null}]),
        ] {
            assert_eq!(
                result(json!({"ok":true,"output":output})),
                Err("AGENT_SECRET_DETECTED")
            );
        }
        assert_eq!(
            result(json!({"ok":true,"output":"$secretRef"})),
            Ok(json!("$secretRef"))
        );
        assert_eq!(
            result(json!({"ok":false,"code":"AGENT_SELF_APPROVAL_BLOCKED"})),
            Err("AGENT_SELF_APPROVAL_BLOCKED")
        );
        assert_eq!(
            result(json!({"ok":false,"code":"untrusted"})),
            Err("AGENT_MODEL_ERROR")
        );
        assert_eq!(
            result(json!({"ok":false,"code":"AGENT_TOOL_ERROR"})),
            Err("AGENT_TOOL_ERROR")
        );
    }

    #[tokio::test]
    async fn a_failed_mutating_tool_call_keeps_its_code_and_is_never_retried() {
        let reply = json!({"ok":false,"status":"failed","code":"AGENT_TOOL_ERROR",
            "message":"Mutating tool call failed","turnsUsed":1,"totalTokens":15,
            "toolCalls":[],"transcript":[],"transcriptSha256":pin("e")});
        let (activities, executor) = loop_activities(reply, false);
        let Err(ActivityError::Application(error)) =
            activities.run_agent(loop_request(json!({}))).await
        else {
            panic!("expected AGENT_TOOL_ERROR");
        };
        assert_eq!(error.type_name(), Some("AGENT_TOOL_ERROR"));
        assert!(error.is_non_retryable());
        assert_eq!(executor.seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn cancelling_the_activity_aborts_the_in_flight_agent_worker_request() {
        use axum::{Json, Router, routing::post};
        use std::sync::atomic::AtomicUsize;
        use tokio::{net::TcpListener, sync::Notify, time::timeout};

        struct Closed(Arc<Notify>);

        impl Drop for Closed {
            fn drop(&mut self) {
                self.0.notify_one();
            }
        }

        let started = Arc::new(Notify::new());
        let closed = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let committed = Arc::new(AtomicBool::new(false));
        let handler = {
            let (started, closed, release, committed) = (
                started.clone(),
                closed.clone(),
                release.clone(),
                committed.clone(),
            );
            move || {
                let guard = Closed(closed.clone());
                let (started, release, committed) =
                    (started.clone(), release.clone(), committed.clone());
                async move {
                    let _guard = guard;
                    started.notify_one();
                    release.notified().await;
                    committed.store(true, Ordering::SeqCst);
                    Json(json!({"ok":true,"output":1}))
                }
            }
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(AGENT_PATH, post(handler));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let services = WorkerServices {
            agent_executor: Some(Arc::new(HttpAgentExecutor::new(base, "test").unwrap())),
            ..WorkerServices::default()
        };
        let activities = FlowActivities::new(
            &services,
            ConnectClient::new("", ""),
            ActionLedgerClient::new("", "").unwrap(),
            ControlPlaneClient::new("", "").unwrap(),
        );
        let cancel = Notify::new();
        let beats = AtomicUsize::new(0);
        let heartbeat = async {
            loop {
                tokio::time::sleep(Duration::from_millis(5)).await;
                beats.fetch_add(1, Ordering::SeqCst);
            }
        };
        let run = activities.run_agent_until_cancelled(
            two_warrants(json!({})),
            cancel.notified(),
            heartbeat,
        );
        tokio::pin!(run);
        tokio::select! {
            _ = &mut run => panic!("the activity finished before the agent worker replied"),
            _ = started.notified() => {}
        }
        tokio::select! {
            _ = &mut run => panic!("the activity finished before it was cancelled"),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
        assert!(beats.load(Ordering::SeqCst) > 0);

        cancel.notify_one();
        let outcome = timeout(Duration::from_secs(5), &mut run).await.unwrap();
        let cancelled = outcome.err().unwrap();
        assert!(matches!(cancelled, ActivityError::Cancelled { .. }));
        assert_eq!(
            compensated(cancelled),
            (None, vec!["act_1".to_owned(), "act_2".to_owned()])
        );
        timeout(Duration::from_secs(5), closed.notified())
            .await
            .expect("the agent worker never saw the request abort");
        release.notify_one();
        tokio::task::yield_now().await;
        assert!(!committed.load(Ordering::SeqCst));
        server.abort();
    }

    struct ScriptedLoop {
        seen: std::sync::Mutex<Vec<AgentRunRequest>>,
        reply: Value,
    }

    #[async_trait]
    impl AgentExecutor for ScriptedLoop {
        async fn run(&self, request: AgentRunRequest) -> Result<AgentRunResult, AgentExecError> {
            self.seen.lock().unwrap().push(request);
            Ok(serde_json::from_value(self.reply.clone()).unwrap())
        }
    }

    fn pin(fill: &str) -> String {
        format!("sha256:{}", fill.repeat(64))
    }

    fn loop_request(changes: Value) -> AgentRunRequest {
        let mut request = json!({
            "mode":"agent_loop","orgId":"org","connectProfileSlug":"primary",
            "instructions":"triage","allowedTools":["tickets.lookup","orders.refund"],
            "maxTurns":4,"maxTokens":4096,"timeoutMs":60000,"mutationPolicy":"read_only"
        });
        request
            .as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        serde_json::from_value(request).unwrap()
    }

    fn warranted_request() -> AgentRunRequest {
        loop_request(json!({
            "mutationPolicy":"warrant_required",
            "resolvedWarrants":{"orders.refund":{
                "actionId":"act_1","warrantToken":pin("b"),"orgId":"org","tool":"orders.refund",
                "expiresAt":"2099-01-01T00:00:00Z","schemaHash":pin("a"),
                "argsSha256":args_digest(&refund_args())
            }}
        }))
    }

    fn args_digest(args: &Value) -> String {
        let canonical = flows_kernel::canonical::canonicalize_json(args).unwrap();
        format!(
            "sha256:{}",
            hex::encode(Sha256::digest(canonical.as_bytes()))
        )
    }

    fn refund_args() -> Value {
        json!({"orderId":"ord_1","amountCents":500})
    }

    fn lookup() -> Value {
        json!({"tool":"tickets.lookup","args":{"id":7},"mutating":false,"ok":true})
    }

    fn refund(changes: Value) -> Value {
        let mut call = json!({"tool":"orders.refund","args":refund_args(),"mutating":true,
            "ok":true,"warrantActionId":"act_1"});
        call.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        call
    }

    fn digest(transcript: &Value) -> String {
        format!(
            "sha256:{}",
            flows_kernel::canonical::canonical_digest(AGENT_LOOP_TRANSCRIPT_DOMAIN, transcript)
                .unwrap()
        )
    }

    fn evidence(calls: &[Value]) -> Value {
        let mut transcript = vec![
            json!({"turn":0,"role":"system","content":"triage"}),
            json!({"turn":0,"role":"user","content":"null"}),
        ];
        let mut records = Vec::new();
        for (index, call) in calls.iter().enumerate() {
            let turn = index + 1;
            let id = format!("c{turn}");
            transcript.push(json!({"turn":turn,"role":"assistant",
                "toolCalls":[{"id":id,"name":call["tool"],"arguments":call["args"]}]}));
            let mut result = json!({"turn":turn,"role":"tool","toolCallId":id,
                "tool":call["tool"],"content":"done"});
            if call["mutating"] == true {
                result["mutating"] = json!(true);
            }
            if call["ok"] == false {
                result["isError"] = json!(true);
            }
            transcript.push(result);
            let mut record = json!({"turn":turn,"tool":call["tool"],"mutating":call["mutating"],
                "ok":call["ok"],"argsSha256":args_digest(&call["args"])});
            for field in ["warrantActionId", "errorCode"] {
                if let Some(value) = call.get(field) {
                    record[field] = value.clone();
                }
            }
            records.push(record);
        }
        transcript.push(json!({"turn":calls.len() + 1,"role":"assistant",
            "content":"{\"summary\":\"open\"}"}));
        let transcript = Value::Array(transcript);
        json!({"turnsUsed":calls.len() + 1,"transcriptSha256":digest(&transcript),
            "transcript":transcript,"toolCalls":records})
    }

    fn transcript() -> Value {
        evidence(&[lookup()])["transcript"].clone()
    }

    fn completed(changes: Value) -> Value {
        let mut reply = json!({
            "ok":true,"status":"completed","output":{"summary":"open"},
            "totalTokens":120,"stopReason":"final_output"
        });
        for fields in [evidence(&[lookup()]), changes] {
            reply
                .as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
        }
        reply
    }

    fn receipt(request: &AgentRunRequest, reply: Value) -> Result<Value, &'static str> {
        executed_receipt(request, reply).map(|(receipt, _)| receipt)
    }

    fn executed_receipt(
        request: &AgentRunRequest,
        reply: Value,
    ) -> Result<(Value, AgentLoopFailureEvidence), &'static str> {
        serde_json::from_value::<AgentRunResult>(reply)
            .unwrap()
            .take_loop_receipt(request)
    }

    fn loop_activities(reply: Value, shadow: bool) -> (FlowActivities, Arc<ScriptedLoop>) {
        let executor = Arc::new(ScriptedLoop {
            seen: Default::default(),
            reply,
        });
        let services = WorkerServices {
            agent_executor: Some(executor.clone()),
            shadow_sink: shadow.then(|| crate::shadow::ShadowSink::new(None).unwrap()),
            ..WorkerServices::default()
        };
        let activities = FlowActivities::new(
            &services,
            ConnectClient::new("", ""),
            ActionLedgerClient::new("", "").unwrap(),
            ControlPlaneClient::new("", "").unwrap(),
        );
        (activities, executor)
    }

    #[test]
    fn agent_wire_format_is_unchanged_and_loop_fields_are_additive() {
        let agent: AgentRunRequest = serde_json::from_value(json!({
            "orgId":"org","connectProfileSlug":"primary","instructions":"x",
            "allowedTools":["read"],"maxSteps":2,"timeoutMs":1000,"outputSchema":{"type":"object"}
        }))
        .unwrap();
        assert!(!agent.is_agent_loop());
        assert_eq!(
            json!(agent),
            json!({"orgId":"org","connectProfileSlug":"primary","instructions":"x",
                "allowedTools":["read"],"maxSteps":2,"timeoutMs":1000,
                "outputSchema":{"type":"object"}})
        );
        let wire = json!(warranted_request());
        assert!(warranted_request().is_agent_loop());
        assert!(wire.get("maxSteps").is_none() && wire.get("outputSchema").is_none());
        assert_eq!(wire["maxTurns"], 4);
        assert_eq!(wire["maxTokens"], 4096);
        assert_eq!(wire["mutationPolicy"], "warrant_required");
        assert_eq!(
            wire["resolvedWarrants"]["orders.refund"]["argsSha256"],
            args_digest(&refund_args())
        );
    }

    #[tokio::test]
    async fn loop_activity_returns_a_receipt_with_the_transcript_digest_and_no_transcript() {
        let (activities, executor) = loop_activities(completed(json!({})), false);
        let result = activities.run_agent(loop_request(json!({}))).await.unwrap();
        assert!(result.transcript.is_none() && result.tool_calls.is_none());
        let history = serde_json::to_string(&result).unwrap();
        assert!(!history.contains("\"transcript\":"));
        assert_eq!(
            result.output.unwrap(),
            json!({
                "output":{"summary":"open"},"status":"completed","turnsUsed":2,"totalTokens":120,
                "stopReason":"final_output","transcriptSha256":digest(&transcript()),
                "toolCalls":[{"turn":1,"tool":"tickets.lookup","mutating":false,"ok":true,
                    "argsSha256":args_digest(&json!({"id":7}))}]
            })
        );
        let seen = executor.seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].mutation_policy, Some(MutationPolicy::ReadOnly));
        assert_eq!(seen[0].max_turns, Some(4));
    }

    #[tokio::test]
    async fn shadow_mode_forces_read_only_and_strips_every_warrant() {
        let (activities, executor) = loop_activities(completed(json!({})), true);
        activities.run_agent(warranted_request()).await.unwrap();
        let seen = executor.seen.lock().unwrap().remove(0);
        assert_eq!(seen.mutation_policy, Some(MutationPolicy::ReadOnly));
        assert!(seen.resolved_warrants.is_none() && seen.warrant.is_none());

        let mutated = completed(evidence(&[refund(json!({}))]));
        let (activities, _) = loop_activities(mutated, true);
        let Err(ActivityError::Application(error)) =
            activities.run_agent(warranted_request()).await
        else {
            panic!("a mutation reported in shadow mode must fail the step");
        };
        assert_eq!(error.type_name(), Some("AGENT_MUTATION_FORBIDDEN"));
        assert!(error.is_non_retryable());
    }

    #[tokio::test]
    async fn loop_activity_surfaces_hard_bound_codes_without_retrying() {
        for code in [
            "AGENT_LOOP_MAX_TURNS_EXCEEDED",
            "AGENT_LOOP_TOKEN_BUDGET_EXCEEDED",
            "AGENT_LOOP_TIMEOUT_EXCEEDED",
            "AGENT_MUTATION_FORBIDDEN",
            "AGENT_WARRANT_REQUIRED",
            "AGENT_WARRANT_MISMATCH",
            "AGENT_SECRET_LEAK_BLOCKED",
            "AGENT_TOOL_NOT_ALLOWED",
            "AGENT_TOOL_LIMIT_EXCEEDED",
            "AGENT_TOOL_ERROR",
            "AGENT_LOOP_CANCELLED",
        ] {
            let reply = json!({"ok":false,"status":"failed","code":code,"turnsUsed":4,
                "totalTokens":9,"toolCalls":[],"transcript":[],"transcriptSha256":pin("e")});
            let (activities, _) = loop_activities(reply, false);
            let Err(ActivityError::Application(error)) =
                activities.run_agent(loop_request(json!({}))).await
            else {
                panic!("expected {code}");
            };
            assert_eq!(error.type_name(), Some(code));
            assert!(error.is_non_retryable());
        }
    }

    #[test]
    fn loop_receipts_reject_tampered_oversized_or_leaking_evidence() {
        let request = loop_request(json!({}));
        assert!(receipt(&request, completed(json!({}))).is_ok());
        assert_eq!(
            receipt(&request, completed(json!({"transcriptSha256":pin("f")}))),
            Err("AGENT_TRANSCRIPT_DIGEST_MISMATCH")
        );
        let mut edited = transcript();
        edited[3]["content"] = json!("closed");
        assert_eq!(
            receipt(&request, completed(json!({"transcript":edited}))),
            Err("AGENT_TRANSCRIPT_DIGEST_MISMATCH")
        );
        let token = ["sk", "live", "123456789012345678901234"].join("_");
        let mut leaking = transcript();
        leaking[3]["content"] = json!(format!("key {token}"));
        assert_eq!(
            receipt(
                &request,
                completed(json!({"transcriptSha256":digest(&leaking),"transcript":leaking}))
            ),
            Err("AGENT_SECRET_LEAK_BLOCKED")
        );
        assert_eq!(
            receipt(&request, completed(json!({"output":{"note":token}}))),
            Err("AGENT_SECRET_LEAK_BLOCKED")
        );
        assert_eq!(
            receipt(&request, completed(json!({"turnsUsed":5}))),
            Err("AGENT_LOOP_MAX_TURNS_EXCEEDED")
        );
        assert_eq!(
            receipt(&request, completed(json!({"totalTokens":4097}))),
            Err("AGENT_LOOP_TOKEN_BUDGET_EXCEEDED")
        );
        let flood: Vec<Value> = (0..201)
            .map(|_| json!({"turn":1,"tool":"tickets.lookup","mutating":false,"ok":true,"argsSha256":pin("d")}))
            .collect();
        assert_eq!(
            receipt(&request, completed(json!({"toolCalls":flood}))),
            Err("AGENT_RESPONSE_TOO_LARGE")
        );
        for missing in [
            "transcript",
            "transcriptSha256",
            "toolCalls",
            "turnsUsed",
            "totalTokens",
        ] {
            let mut reply = completed(json!({}));
            reply.as_object_mut().unwrap().remove(missing);
            assert_eq!(receipt(&request, reply), Err("AGENT_LOOP_RECEIPT_INVALID"));
        }
        assert_eq!(
            receipt(&request, completed(json!({"status":"failed"}))),
            Err("AGENT_LOOP_RECEIPT_INVALID")
        );
    }

    #[test]
    fn loop_receipts_bind_every_successful_mutation_to_its_resolved_warrant() {
        let mutated = |changes: Value| completed(evidence(&[refund(changes)]));
        assert_eq!(
            receipt(&loop_request(json!({})), mutated(json!({}))),
            Err("AGENT_MUTATION_FORBIDDEN")
        );
        let request = warranted_request();
        let accepted = receipt(&request, mutated(json!({}))).unwrap();
        assert_eq!(accepted["toolCalls"][0]["warrantActionId"], "act_1");
        assert_eq!(accepted["toolCalls"][0]["mutating"], true);
        assert_eq!(
            accepted["toolCalls"][0]["argsSha256"],
            args_digest(&refund_args())
        );
        assert_eq!(
            receipt(&request, mutated(json!({"warrantActionId":"act_2"}))),
            Err("AGENT_WARRANT_MISMATCH")
        );
        assert_eq!(
            receipt(
                &request,
                mutated(json!({"args":{"orderId":"ord_1","amountCents":501}}))
            ),
            Err("AGENT_WARRANT_MISMATCH")
        );
        assert_eq!(
            receipt(&request, mutated(json!({"tool":"orders.cancel"}))),
            Err("AGENT_MUTATION_FORBIDDEN")
        );
        let blocked = mutated(json!({"ok":false,"errorCode":"AGENT_WARRANT_MISMATCH",
            "warrantActionId":null}));
        assert!(receipt(&request, blocked).is_ok());
    }

    #[test]
    fn loop_receipts_reject_tool_calls_the_transcript_does_not_prove() {
        let request = warranted_request();
        let honest = evidence(&[lookup(), refund(json!({}))]);
        assert!(receipt(&request, completed(honest.clone())).is_ok());
        type Edit = dyn Fn(&mut Vec<Value>);
        let tampered = |edit: &Edit| {
            let mut calls = honest["toolCalls"].as_array().unwrap().clone();
            edit(&mut calls);
            completed(
                json!({"turnsUsed":honest["turnsUsed"],"transcript":honest["transcript"],
                "transcriptSha256":honest["transcriptSha256"],"toolCalls":calls}),
            )
        };
        let edits: [&Edit; 9] = [
            &|calls| calls[1]["mutating"] = json!(false),
            &|calls| calls[1]["argsSha256"] = json!(pin("d")),
            &|calls| calls[1]["tool"] = json!("tickets.lookup"),
            &|calls| calls[1]["turn"] = json!(1),
            &|calls| calls[1]["ok"] = json!(false),
            &|calls| calls[0]["ok"] = json!(false),
            &|calls| {
                calls.pop();
            },
            &|calls| calls.clear(),
            &|calls| calls.push(calls[0].clone()),
        ];
        for (index, edit) in edits.into_iter().enumerate() {
            assert_eq!(
                receipt(&request, tampered(edit)),
                Err("AGENT_TRANSCRIPT_MISMATCH"),
                "edit {index}"
            );
        }

        let mut orphan = honest["transcript"].as_array().unwrap().clone();
        orphan.insert(
            4,
            json!({"turn":1,"role":"tool","toolCallId":"c9",
            "tool":"orders.refund","content":"done","mutating":true}),
        );
        let orphan = Value::Array(orphan);
        assert_eq!(
            receipt(
                &request,
                completed(json!({"turnsUsed":3,"transcriptSha256":digest(&orphan),
                    "transcript":orphan,"toolCalls":honest["toolCalls"]}))
            ),
            Err("AGENT_TRANSCRIPT_MISMATCH")
        );
        let malformed = json!([{"role":"assistant"}]);
        assert_eq!(
            receipt(
                &request,
                completed(json!({"transcriptSha256":digest(&malformed),
                    "transcript":malformed,"toolCalls":[]}))
            ),
            Err("AGENT_TRANSCRIPT_MISMATCH")
        );
    }

    #[test]
    fn loop_receipts_reject_a_warrant_action_claimed_twice_in_one_run() {
        let request = warranted_request();
        let twice = completed(evidence(&[refund(json!({})), refund(json!({}))]));
        assert_eq!(receipt(&request, twice), Err("AGENT_WARRANT_MISMATCH"));
        let retried = completed(evidence(&[
            refund(json!({"ok":false,"errorCode":"AGENT_TOOL_ERROR"})),
            refund(json!({})),
        ]));
        assert_eq!(receipt(&request, retried), Err("AGENT_WARRANT_MISMATCH"));
    }

    fn retold(transcript: Value, changes: Value) -> Value {
        let mut reply = completed(json!({"transcriptSha256":digest(&transcript),
            "transcript":transcript}));
        reply
            .as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        reply
    }

    fn opening() -> Vec<Value> {
        vec![
            json!({"turn":0,"role":"system","content":"triage"}),
            json!({"turn":0,"role":"user","content":"null"}),
        ]
    }

    fn planned_refund(turn: u32) -> Value {
        json!({"turn":turn,"role":"assistant","content":"refunding DONE",
            "toolCalls":[{"id":format!("c{turn}"),"name":"orders.refund","arguments":refund_args()}]})
    }

    #[test]
    fn loop_receipts_reject_a_planned_tool_call_that_never_received_its_result() {
        const MISMATCH: Result<Value, &str> = Err("AGENT_TRANSCRIPT_MISMATCH");
        let request = warranted_request();

        let mut skipped = opening();
        skipped.push(planned_refund(1));
        skipped.push(json!({"turn":2,"role":"assistant","content":"{\"summary\":\"open\"}"}));
        let skipped = Value::Array(skipped);
        for stop_reason in ["final_output", "stop_condition"] {
            assert_eq!(
                receipt(
                    &request,
                    retold(
                        skipped.clone(),
                        json!({"turnsUsed":2,"toolCalls":[],"stopReason":stop_reason})
                    )
                ),
                MISMATCH,
                "{stop_reason}"
            );
        }

        let mut dangling = opening();
        dangling.push(planned_refund(1));
        let dangling = Value::Array(dangling);
        assert_eq!(
            receipt(
                &request,
                retold(
                    dangling.clone(),
                    json!({"turnsUsed":1,"toolCalls":[],"stopReason":"final_output"})
                )
            ),
            MISMATCH
        );
        let mut unlabelled = retold(dangling.clone(), json!({"turnsUsed":1,"toolCalls":[]}));
        unlabelled.as_object_mut().unwrap().remove("stopReason");
        assert_eq!(receipt(&request, unlabelled), MISMATCH);

        let (stopped, executed) = executed_receipt(
            &request,
            retold(
                dangling,
                json!({"turnsUsed":1,"toolCalls":[],"stopReason":"stop_condition"}),
            ),
        )
        .unwrap();
        assert_eq!(stopped["stopReason"], "stop_condition");
        assert_eq!(stopped["toolCalls"], json!([]));
        assert_eq!(executed, AgentLoopFailureEvidence::untouched());
    }

    #[test]
    fn an_early_stop_never_excuses_a_partially_executed_final_turn() {
        let request = loop_request(json!({}));
        let lookup_call = |id: &str| json!({"id":id,"name":"tickets.lookup","arguments":{"id":7}});
        let lookup_result = |id: &str| json!({"turn":1,"role":"tool","toolCallId":id,"tool":"tickets.lookup","content":"done"});
        let record = json!({"turn":1,"tool":"tickets.lookup","mutating":false,"ok":true,
            "argsSha256":args_digest(&json!({"id":7}))});
        let told = |results: &[&str], calls: Value| {
            let mut transcript = opening();
            transcript.push(json!({"turn":1,"role":"assistant","content":"DONE",
                "toolCalls":[lookup_call("c1"), lookup_call("c2")]}));
            transcript.extend(results.iter().map(|id| lookup_result(id)));
            retold(
                Value::Array(transcript),
                json!({"turnsUsed":1,"toolCalls":calls,"stopReason":"stop_condition"}),
            )
        };
        assert_eq!(
            receipt(&request, told(&["c1"], json!([record]))),
            Err("AGENT_TRANSCRIPT_MISMATCH")
        );
        assert!(receipt(&request, told(&[], json!([]))).is_ok());
        assert!(receipt(&request, told(&["c1", "c2"], json!([record, record]))).is_ok());
    }

    #[test]
    fn loop_receipts_reject_turn_numbers_that_contradict_turns_used() {
        const MISMATCH: Result<Value, &str> = Err("AGENT_TRANSCRIPT_MISMATCH");
        let request = loop_request(json!({}));
        let honest = evidence(&[lookup()]);
        assert_eq!(honest["turnsUsed"], 2);
        assert_eq!(request.max_turns, Some(4));
        assert!(receipt(&request, completed(honest.clone())).is_ok());

        let mut beyond = honest["transcript"].clone();
        beyond[4]["turn"] = json!(10);
        assert_eq!(receipt(&request, retold(beyond, json!({}))), MISMATCH);

        let longer = evidence(&[lookup(), lookup()]);
        let mut backwards = longer["transcript"].clone();
        backwards[6]["turn"] = json!(1);
        assert_eq!(
            receipt(
                &request,
                retold(
                    backwards,
                    json!({"turnsUsed":3,"toolCalls":longer["toolCalls"]})
                )
            ),
            MISMATCH
        );
        let mut regressed = longer["transcript"].clone();
        regressed[4]["turn"] = json!(1);
        regressed[5]["turn"] = json!(1);
        let mut calls = longer["toolCalls"].clone();
        calls[1]["turn"] = json!(1);
        assert_eq!(
            receipt(
                &request,
                retold(regressed, json!({"turnsUsed":3,"toolCalls":calls}))
            ),
            MISMATCH
        );
        let mut skipped = honest["transcript"].clone();
        skipped[4]["turn"] = json!(3);
        assert_eq!(
            receipt(&request, retold(skipped, json!({"turnsUsed":3}))),
            MISMATCH
        );

        for turns_used in [1, 3, 4] {
            assert_eq!(
                receipt(&request, completed(json!({"turnsUsed":turns_used}))),
                MISMATCH,
                "turnsUsed {turns_used}"
            );
        }
        assert!(
            receipt(
                &request,
                completed(evidence(&[lookup(), lookup(), lookup()]))
            )
            .is_ok()
        );

        let mut late_preamble = honest["transcript"].clone();
        late_preamble[1]["turn"] = json!(1);
        assert_eq!(
            receipt(&request, retold(late_preamble, json!({}))),
            MISMATCH
        );
        let mut unknown_role = honest["transcript"].clone();
        unknown_role[4]["role"] = json!("narrator");
        assert_eq!(receipt(&request, retold(unknown_role, json!({}))), MISMATCH);
        let mut call_beyond = honest["toolCalls"].clone();
        call_beyond[0]["turn"] = json!(3);
        assert_eq!(
            receipt(&request, completed(json!({"toolCalls":call_beyond}))),
            MISMATCH
        );
        let mut call_zero = honest["toolCalls"].clone();
        call_zero[0]["turn"] = json!(0);
        assert_eq!(
            receipt(&request, completed(json!({"toolCalls":call_zero}))),
            MISMATCH
        );
    }

    struct FailingLoop(AgentExecError);

    #[async_trait]
    impl AgentExecutor for FailingLoop {
        async fn run(&self, _request: AgentRunRequest) -> Result<AgentRunResult, AgentExecError> {
            Err(self.0.clone())
        }
    }

    fn surfaced(error: ActivityError) -> ActivityExecutionError {
        use temporalio_common::{
            data_converters::{
                ActivityExecutionDecodeHint, DataConverter, SerializationContextData,
            },
            error::{OutgoingActivityError, OutgoingError},
            protos::temporal::api::failure::v1::{
                ActivityFailureInfo, Failure, failure::FailureInfo,
            },
        };
        let outgoing = match error {
            ActivityError::Application(failure) => OutgoingActivityError::Application(failure),
            ActivityError::Cancelled { details } => OutgoingActivityError::Cancelled { details },
            _ => panic!("unexpected activity error"),
        };
        let converter = DataConverter::default();
        let cause = converter.to_failure(
            &SerializationContextData::None,
            OutgoingError::Activity(outgoing),
        );
        let activity = Failure {
            message: "activity failed".into(),
            cause: Some(Box::new(cause)),
            failure_info: Some(FailureInfo::ActivityFailureInfo(ActivityFailureInfo {
                started_event_id: 7,
                ..Default::default()
            })),
            ..Default::default()
        };
        converter
            .to_error(
                &SerializationContextData::None,
                activity,
                ActivityExecutionDecodeHint::new(false),
            )
            .unwrap()
    }

    fn two_warrants(changes: Value) -> AgentRunRequest {
        let warrant = |action: &str, tool: &str| {
            json!({"actionId":action,"warrantToken":"war_v1.legacy","orgId":"org","tool":tool,
                "expiresAt":"2099-01-01T00:00:00Z","schemaHash":pin("a"),
                "argsSha256":args_digest(&refund_args())})
        };
        let mut warrants = json!({
            "orders.refund":warrant("act_1", "orders.refund"),
            "orders.cancel":warrant("act_2", "orders.cancel")
        });
        for (tool, fields) in changes.as_object().unwrap() {
            warrants[tool]
                .as_object_mut()
                .unwrap()
                .extend(fields.as_object().unwrap().clone());
        }
        loop_request(json!({
            "allowedTools":["tickets.lookup","orders.refund","orders.cancel"],
            "mutationPolicy":"warrant_required","resolvedWarrants":warrants
        }))
    }

    fn ledger_warrants() -> Vec<Warrant> {
        ["act_1", "act_2"]
            .map(|action| Warrant {
                token: "war_v1.legacy".into(),
                org_id: "org".into(),
                action_id: action.into(),
                warrant_id: format!("war_{action}"),
                payload_sha256: pin("c"),
                claims: None,
            })
            .to_vec()
    }

    fn compensated(error: ActivityError) -> (Option<String>, Vec<String>) {
        let error = surfaced(error);
        let code = match error.reason() {
            Some(IncomingError::Application(failure)) => failure.type_name().map(str::to_owned),
            _ => None,
        };
        let evidence = AgentLoopFailureEvidence::from_error(&error);
        let actions = AgentLoopFailureEvidence::uncertain(evidence.as_ref(), ledger_warrants())
            .into_iter()
            .map(|warrant| warrant.action_id)
            .collect();
        (code, actions)
    }

    fn failed(code: &str, evidence: Value) -> Value {
        let mut reply = json!({"ok":false,"status":"failed","code":code,"turnsUsed":1,
            "totalTokens":15,"toolCalls":[],"transcript":[],"transcriptSha256":pin("e")});
        reply
            .as_object_mut()
            .unwrap()
            .extend(evidence.as_object().unwrap().clone());
        reply
    }

    async fn loop_failure_of(
        request: AgentRunRequest,
        reply: Value,
    ) -> (Option<String>, Vec<String>, usize) {
        let (activities, executor) = loop_activities(reply, false);
        let error = activities.run_agent(request).await.err().unwrap();
        let (code, actions) = compensated(error);
        let dispatched = executor.seen.lock().unwrap().len();
        (code, actions, dispatched)
    }

    #[tokio::test]
    async fn a_request_over_the_agent_worker_body_limit_is_rejected_untouched_before_dispatch() {
        let mut request = two_warrants(json!({}));
        request.instructions = "x".repeat(MAX_AGENT_REQUEST_BYTES);
        let (code, actions, dispatched) = loop_failure_of(request, json!({})).await;
        assert_eq!(code.as_deref(), Some("PAYLOAD_TOO_LARGE"));
        assert!(actions.is_empty());
        assert_eq!(dispatched, 0);
    }

    #[test]
    fn debug_output_never_contains_the_loop_warrant_token() {
        let request = warranted_request();
        let payload = request.resolved_warrants.as_ref().unwrap()["orders.refund"].clone();
        let rendered = format!("{payload:?}");
        assert!(!rendered.contains(&payload.warrant_token));
        assert!(rendered.contains("[redacted]"));
        assert!(rendered.contains("act_1"));
    }

    #[test]
    fn a_failed_result_preserves_the_output_schema_invalid_code() {
        for code in ["AGENT_OUTPUT_SCHEMA_INVALID", "AGENT_TOOL_ERROR"] {
            let mut result: AgentRunResult =
                serde_json::from_value(json!({"ok":false,"code":code})).unwrap();
            assert_eq!(result.take_output(), Err(code));
        }
        let mut ok: AgentRunResult = serde_json::from_value(json!({"ok":true})).unwrap();
        assert_eq!(ok.take_output(), Err("AGENT_OUTPUT_SCHEMA_INVALID"));
    }

    #[tokio::test]
    async fn failures_before_any_mutation_leave_every_warrant_uncompensated() {
        let none: Vec<String> = Vec::new();
        let unused = failed("AGENT_MODEL_ERROR", json!({}));
        for (changes, code) in [
            (
                json!({"orders.cancel":{"tool":"orders.refund"}}),
                "WARRANT_BINDING_MISMATCH",
            ),
            (
                json!({"orders.refund":{"orgId":"other"}}),
                "WARRANT_ORG_MISMATCH",
            ),
            (
                json!({"orders.refund":{"warrantToken":pin("b")}}),
                "WARRANT_INVALID",
            ),
        ] {
            let outcome = loop_failure_of(two_warrants(changes), unused.clone()).await;
            assert_eq!(outcome, (Some(code.to_owned()), none.clone(), 0), "{code}");
        }

        for code in [
            "AGENT_SECRET_LEAK_BLOCKED",
            "AGENT_LOOP_INVALID_REQUEST",
            "AGENT_WARRANT_MISMATCH",
            "AGENT_LOOP_TOKEN_BUDGET_EXCEEDED",
        ] {
            let reply = failed(
                code,
                json!({"completedActionIds":[],"uncertainActionIds":[]}),
            );
            let outcome = loop_failure_of(two_warrants(json!({})), reply).await;
            assert_eq!(outcome, (Some(code.to_owned()), none.clone(), 1), "{code}");
        }

        let (activities, _) = loop_activities(unused, false);
        let mut unconfigured = activities;
        unconfigured.agent_executor = None;
        let error = unconfigured
            .run_agent(two_warrants(json!({})))
            .await
            .err()
            .unwrap();
        assert_eq!(
            compensated(error),
            (Some("AGENT_EXECUTOR_UNCONFIGURED".to_owned()), none)
        );
    }

    #[tokio::test]
    async fn an_in_flight_mutation_failure_compensates_only_the_uncertain_warrant() {
        let reply = failed(
            "AGENT_TOOL_ERROR",
            json!({"completedActionIds":[],"uncertainActionIds":["act_1"]}),
        );
        let outcome = loop_failure_of(two_warrants(json!({})), reply).await;
        assert_eq!(
            outcome,
            (
                Some("AGENT_TOOL_ERROR".to_owned()),
                vec!["act_1".to_owned()],
                1
            )
        );

        let reply = failed(
            "AGENT_LOOP_TIMEOUT_EXCEEDED",
            json!({"completedActionIds":["act_1"],"uncertainActionIds":["act_2"]}),
        );
        let outcome = loop_failure_of(two_warrants(json!({})), reply).await;
        assert_eq!(
            outcome,
            (
                Some("AGENT_LOOP_TIMEOUT_EXCEEDED".to_owned()),
                vec!["act_2".to_owned()],
                1
            )
        );
    }

    #[tokio::test]
    async fn unstructured_failures_after_dispatch_compensate_every_warrant() {
        let all = vec!["act_1".to_owned(), "act_2".to_owned()];
        for (evidence, label) in [
            (json!({}), "missing evidence"),
            (
                json!({"completedActionIds":[],"uncertainActionIds":["act_9"]}),
                "unknown action",
            ),
            (
                json!({"completedActionIds":[],"uncertainActionIds":["act_1","act_1"]}),
                "duplicate action",
            ),
        ] {
            let reply = failed("AGENT_TOOL_ERROR", evidence);
            let outcome = loop_failure_of(two_warrants(json!({})), reply).await;
            assert_eq!(
                outcome,
                (Some("AGENT_TOOL_ERROR".to_owned()), all.clone(), 1),
                "{label}"
            );
        }

        let mut forged = completed(json!({"completedActionIds":[],"uncertainActionIds":[]}));
        forged["transcriptSha256"] = json!(pin("f"));
        let outcome = loop_failure_of(two_warrants(json!({})), forged).await;
        assert_eq!(
            outcome,
            (
                Some("AGENT_TRANSCRIPT_DIGEST_MISMATCH".to_owned()),
                all.clone(),
                1
            )
        );

        for (transport, code) in [
            (AgentExecError::ModelError, "AGENT_MODEL_ERROR"),
            (AgentExecError::Timeout, "AGENT_TIMEOUT"),
            (AgentExecError::ResponseTooLarge, "AGENT_RESPONSE_TOO_LARGE"),
        ] {
            let services = WorkerServices {
                agent_executor: Some(Arc::new(FailingLoop(transport))),
                ..WorkerServices::default()
            };
            let activities = FlowActivities::new(
                &services,
                ConnectClient::new("", ""),
                ActionLedgerClient::new("", "").unwrap(),
                ControlPlaneClient::new("", "").unwrap(),
            );
            let error = activities
                .run_agent(two_warrants(json!({})))
                .await
                .err()
                .unwrap();
            assert_eq!(
                compensated(error),
                (Some(code.to_owned()), all.clone()),
                "{code}"
            );
        }
    }

    #[tokio::test]
    async fn cancelling_before_dispatch_leaves_every_warrant_uncompensated() {
        let none: Vec<String> = Vec::new();
        let executor = Arc::new(ScriptedLoop {
            seen: Default::default(),
            reply: completed(json!({})),
        });
        let tenant_limiter = TenantConcurrencyLimiter::new(1, 1);
        let services = WorkerServices {
            agent_executor: Some(executor.clone()),
            tenant_limiter: tenant_limiter.clone(),
            tenant_acquire_timeout: Duration::from_secs(30),
            ..WorkerServices::default()
        };
        let activities = FlowActivities::new(
            &services,
            ConnectClient::new("", ""),
            ActionLedgerClient::new("", "").unwrap(),
            ControlPlaneClient::new("", "").unwrap(),
        );
        let held = tenant_limiter
            .try_acquire_or_wait("org", Duration::ZERO)
            .await
            .unwrap();
        let cancel = tokio::sync::Notify::new();
        let run = activities.run_agent_until_cancelled(
            two_warrants(json!({})),
            cancel.notified(),
            std::future::pending(),
        );
        tokio::pin!(run);
        tokio::select! {
            _ = &mut run => panic!("the activity finished while the tenant permit was held"),
            _ = tokio::time::sleep(Duration::from_millis(50)) => {}
        }
        cancel.notify_one();
        let cancelled = run.await.err().unwrap();
        assert!(matches!(cancelled, ActivityError::Cancelled { .. }));
        assert_eq!(compensated(cancelled), (None, none.clone()));
        assert!(executor.seen.lock().unwrap().is_empty());
        drop(held);

        let before_first_poll = activities
            .run_agent_until_cancelled(
                two_warrants(json!({})),
                std::future::ready(()),
                std::future::pending(),
            )
            .await
            .err()
            .unwrap();
        assert_eq!(compensated(before_first_poll), (None, none));
        assert!(executor.seen.lock().unwrap().is_empty());

        let read_only = activities
            .run_agent_until_cancelled(
                loop_request(json!({})),
                std::future::ready(()),
                std::future::pending(),
            )
            .await
            .err()
            .unwrap();
        assert!(matches!(
            read_only,
            ActivityError::Cancelled { details: None }
        ));
    }

    struct StalledLoop {
        entered: tokio::sync::Notify,
        seen: std::sync::Mutex<Vec<AgentRunRequest>>,
    }

    #[async_trait]
    impl AgentExecutor for StalledLoop {
        async fn run(&self, request: AgentRunRequest) -> Result<AgentRunResult, AgentExecError> {
            self.seen.lock().unwrap().push(request);
            self.entered.notify_one();
            std::future::pending().await
        }
    }

    fn executing(executor: Arc<dyn AgentExecutor>, shadow: bool) -> FlowActivities {
        let services = WorkerServices {
            agent_executor: Some(executor),
            shadow_sink: shadow.then(|| crate::shadow::ShadowSink::new(None).unwrap()),
            ..WorkerServices::default()
        };
        FlowActivities::new(
            &services,
            ConnectClient::new("", ""),
            ActionLedgerClient::new("", "").unwrap(),
            ControlPlaneClient::new("", "").unwrap(),
        )
    }

    #[tokio::test]
    async fn shadow_mode_never_compensates_a_warrant_it_stripped_before_dispatch() {
        let none: Vec<String> = Vec::new();
        let all = vec!["act_1".to_owned(), "act_2".to_owned()];
        for (shadow, expected) in [(true, &none), (false, &all)] {
            for (transport, code) in [
                (AgentExecError::ModelError, "AGENT_MODEL_ERROR"),
                (AgentExecError::Timeout, "AGENT_TIMEOUT"),
                (AgentExecError::ResponseTooLarge, "AGENT_RESPONSE_TOO_LARGE"),
            ] {
                let activities = executing(Arc::new(FailingLoop(transport)), shadow);
                let error = activities
                    .run_agent(two_warrants(json!({})))
                    .await
                    .err()
                    .unwrap();
                let surfaced_error = surfaced(error);
                if shadow {
                    assert_eq!(
                        AgentLoopFailureEvidence::from_error(&surfaced_error),
                        Some(AgentLoopFailureEvidence::untouched()),
                        "{code}"
                    );
                }
                let compensated = AgentLoopFailureEvidence::uncertain(
                    AgentLoopFailureEvidence::from_error(&surfaced_error).as_ref(),
                    ledger_warrants(),
                )
                .into_iter()
                .map(|warrant| warrant.action_id)
                .collect::<Vec<_>>();
                assert_eq!(&compensated, expected, "{shadow} {code}");
            }

            let executor = Arc::new(StalledLoop {
                entered: tokio::sync::Notify::new(),
                seen: Default::default(),
            });
            let activities = executing(executor.clone(), shadow);
            let cancelled = activities
                .run_agent_until_cancelled(
                    two_warrants(json!({})),
                    executor.entered.notified(),
                    std::future::pending(),
                )
                .await
                .err()
                .unwrap();
            let ActivityError::Cancelled { details } = &cancelled else {
                panic!("expected a cancellation");
            };
            assert!(details.is_some(), "{shadow}");
            let seen = executor.seen.lock().unwrap().remove(0);
            assert_eq!(seen.resolved_warrants.is_none(), shadow);
            assert_eq!(compensated(cancelled), (None, expected.clone()), "{shadow}");
        }
    }

    async fn http_loop_failure(
        base: String,
        request: AgentRunRequest,
    ) -> (Option<String>, Vec<String>) {
        let services = WorkerServices {
            agent_executor: Some(Arc::new(HttpAgentExecutor::new(base, "test").unwrap())),
            ..WorkerServices::default()
        };
        let activities = FlowActivities::new(
            &services,
            ConnectClient::new("", ""),
            ActionLedgerClient::new("", "").unwrap(),
            ControlPlaneClient::new("", "").unwrap(),
        );
        compensated(activities.run_agent(request).await.err().unwrap())
    }

    #[test]
    fn an_http_failure_body_is_untouched_only_with_both_action_lists_present_and_empty() {
        let untouched = |body: Value| {
            AgentRejection::decode(body.to_string().as_bytes())
                .is_some_and(|rejection| rejection.is_unexecuted())
        };
        assert!(untouched(
            json!({"error":"fail","completedActionIds":[],"uncertainActionIds":[]})
        ));
        assert!(untouched(json!({"error":"fail","preExecution":true,
            "completedActionIds":[],"uncertainActionIds":[]})));
        for partial in [
            json!({"error":"fail","uncertainActionIds":[]}),
            json!({"error":"fail","completedActionIds":[]}),
            json!({"error":"fail","preExecution":true}),
            json!({"error":"fail","preExecution":true,"uncertainActionIds":[]}),
            json!({"error":"fail","completedActionIds":null,"uncertainActionIds":[]}),
            json!({"error":"fail","completedActionIds":"none","uncertainActionIds":[]}),
            json!({"error":"fail","completedActionIds":[1],"uncertainActionIds":[]}),
            json!({"error":"fail","completedActionIds":["act_1"],"uncertainActionIds":[]}),
            json!({"error":"fail","completedActionIds":[],"uncertainActionIds":["act_1"]}),
            json!("fail"),
        ] {
            assert!(!untouched(partial.clone()), "{partial}");
        }
    }

    #[tokio::test]
    async fn an_http_failure_missing_completed_action_ids_compensates_every_warrant() {
        use axum::{Json, Router, http::StatusCode as Status, routing::post};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new().route(
            AGENT_PATH,
            post(|| async {
                (
                    Status::INTERNAL_SERVER_ERROR,
                    Json(json!({"error":"fail","uncertainActionIds":[]})),
                )
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let outcome = http_loop_failure(base, two_warrants(json!({}))).await;
        assert_eq!(
            outcome,
            (
                Some("AGENT_MODEL_ERROR".to_owned()),
                vec!["act_1".to_owned(), "act_2".to_owned()]
            )
        );
        server.abort();
    }

    #[tokio::test]
    async fn confirmed_pre_execution_http_rejections_leave_every_warrant_uncompensated() {
        use axum::{Json, Router, http::StatusCode as Status, routing::post};
        use tokio::{io::AsyncReadExt, net::TcpListener};

        let none: Vec<String> = Vec::new();
        let all = vec!["act_1".to_owned(), "act_2".to_owned()];
        let untouched = json!({"ok":false,"error":"rejected","preExecution":true,
            "completedActionIds":[],"uncertainActionIds":[]});
        let cases = [
            (413, json!("payload too large"), &none, "AGENT_MODEL_ERROR"),
            (413, untouched.clone(), &none, "AGENT_MODEL_ERROR"),
            (503, untouched.clone(), &none, "AGENT_MODEL_ERROR"),
            (429, untouched.clone(), &none, "AGENT_MODEL_ERROR"),
            (400, untouched.clone(), &none, "AGENT_MODEL_ERROR"),
            (401, untouched.clone(), &none, "AGENT_MODEL_ERROR"),
            (403, untouched.clone(), &none, "AGENT_TENANT_MISMATCH"),
            (
                503,
                json!({"ok":false,"completedActionIds":[],"uncertainActionIds":[]}),
                &none,
                "AGENT_MODEL_ERROR",
            ),
            (
                503,
                json!({"ok":false,"uncertainActionIds":[]}),
                &all,
                "AGENT_MODEL_ERROR",
            ),
            (
                503,
                json!({"ok":false,"preExecution":true}),
                &all,
                "AGENT_MODEL_ERROR",
            ),
            (
                503,
                json!({"ok":false,"preExecution":true,"uncertainActionIds":[]}),
                &all,
                "AGENT_MODEL_ERROR",
            ),
            (
                503,
                json!({"ok":false,"preExecution":true,"completedActionIds":[]}),
                &all,
                "AGENT_MODEL_ERROR",
            ),
            (
                503,
                json!({"ok":false,"error":"capacity_exceeded"}),
                &all,
                "AGENT_MODEL_ERROR",
            ),
            (
                500,
                json!({"ok":false,"error":"internal_error"}),
                &all,
                "AGENT_MODEL_ERROR",
            ),
            (
                500,
                json!({"ok":false,"preExecution":true,"uncertainActionIds":["act_1"]}),
                &all,
                "AGENT_MODEL_ERROR",
            ),
            (
                500,
                json!({"ok":false,"preExecution":true,"completedActionIds":["act_1"]}),
                &all,
                "AGENT_MODEL_ERROR",
            ),
            (502, json!("bad gateway"), &all, "AGENT_MODEL_ERROR"),
            (504, json!("gateway timeout"), &all, "AGENT_TIMEOUT"),
        ];
        for (status, body, expected, code) in cases {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let reply = body.clone();
            let app = Router::new().route(
                AGENT_PATH,
                post(move || {
                    let reply = reply.clone();
                    async move { (Status::from_u16(status).unwrap(), Json(reply)) }
                }),
            );
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let outcome = http_loop_failure(base, two_warrants(json!({}))).await;
            assert_eq!(
                outcome,
                (Some(code.to_owned()), expected.clone()),
                "{status} {body}"
            );
            server.abort();
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let dropper = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = [0u8; 64];
            socket.read_exact(&mut head).await.unwrap();
        });
        let outcome = http_loop_failure(base, two_warrants(json!({}))).await;
        assert_eq!(outcome, (Some("AGENT_MODEL_ERROR".to_owned()), all));
        dropper.await.unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        let outcome = http_loop_failure(base, two_warrants(json!({}))).await;
        assert_eq!(outcome, (Some("AGENT_MODEL_ERROR".to_owned()), none));
    }

    struct UnavailableBlobStore;

    #[async_trait]
    impl flows_data::BlobStore for UnavailableBlobStore {
        async fn put(
            &self,
            _org_id: &str,
            _bytes: bytes::Bytes,
        ) -> Result<flows_data::BlobRef, flows_data::DataError> {
            Err(flows_data::DataError::BackendUnavailable)
        }

        async fn get(
            &self,
            _org_id: &str,
            _blob_ref: &flows_data::BlobRef,
        ) -> Result<bytes::Bytes, flows_data::DataError> {
            Err(flows_data::DataError::BackendUnavailable)
        }
    }

    fn stored_loop(reply: Value, blob_store: Arc<dyn flows_data::BlobStore>) -> FlowActivities {
        let services = WorkerServices {
            agent_executor: Some(Arc::new(ScriptedLoop {
                seen: Default::default(),
                reply,
            })),
            blob_store,
            blob_threshold_bytes: 1,
            ..WorkerServices::default()
        };
        FlowActivities::new(
            &services,
            ConnectClient::new("", ""),
            ActionLedgerClient::new("", "").unwrap(),
            ControlPlaneClient::new("", "").unwrap(),
        )
    }

    #[tokio::test]
    async fn loop_results_are_rebuilt_from_validated_fields_and_drop_executor_extras() {
        let leaked = format!("Authorization: Bearer {}", "s".repeat(300_000));
        let reply = completed(json!({
            "message":leaked,
            "usage":{"inputTokens":1,"note":leaked},
            "toolAudit":[{"tool":"orders.refund","headers":{"authorization":leaked}}],
            "traceId":leaked,
            "code":"AGENT_MODEL_ERROR",
            "transcript":evidence(&[lookup(), refund(json!({}))])["transcript"],
            "transcriptSha256":evidence(&[lookup(), refund(json!({}))])["transcriptSha256"],
            "toolCalls":evidence(&[lookup(), refund(json!({}))])["toolCalls"],
            "turnsUsed":3
        }));
        let (activities, _) = loop_activities(reply.clone(), false);
        let result = activities.run_agent(two_warrants(json!({}))).await.unwrap();
        assert!(result.message.is_none());
        assert!(result.usage.is_none());
        assert!(result.tool_audit.is_none());
        assert!(result.trace_id.is_none());
        assert!(result.code.is_none());
        assert!(result.transcript.is_none());
        assert!(result.tool_calls.is_none());
        assert!(result.uncertain_action_ids.is_none());
        let wire = serde_json::to_value(&result).unwrap();
        assert!(!wire.to_string().contains("Bearer"));
        assert!(serde_json::to_vec(&wire).unwrap().len() < 4_096);
        let mut fields = wire
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        fields.sort();
        assert_eq!(
            fields,
            [
                "completedActionIds",
                "ok",
                "output",
                "status",
                "stopReason",
                "totalTokens",
                "transcriptSha256",
                "turnsUsed"
            ]
        );
        assert_eq!(wire["ok"], true);
        assert_eq!(wire["status"], "completed");
        assert_eq!(wire["turnsUsed"], 3);
        assert_eq!(wire["totalTokens"], 120);
        assert_eq!(wire["stopReason"], "final_output");
        assert_eq!(wire["transcriptSha256"], reply["transcriptSha256"]);
        assert_eq!(wire["completedActionIds"], json!(["act_1"]));
        assert_eq!(wire["output"]["output"], json!({"summary":"open"}));
        assert_eq!(
            wire["output"]["transcriptSha256"],
            reply["transcriptSha256"]
        );
        assert_eq!(wire["output"]["stopReason"], "final_output");
    }

    #[tokio::test]
    async fn a_loop_input_blob_reference_is_hydrated_before_the_executor_runs() {
        let (activities, executor) = loop_activities(completed(json!({})), false);
        let ticket = json!({"id":7,"body":"x".repeat(70_000)});
        let blob = activities.externalize("org", ticket.clone()).await.unwrap();
        assert!(blob.get("$blobRef").is_some());
        let request = loop_request(json!({"input":blob}));
        assert!(serde_json::to_vec(&request).unwrap().len() < 1_024);
        activities.run_agent(request).await.unwrap();
        let seen = executor.seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(seen[0].input, Some(ticket));
    }

    #[tokio::test]
    async fn a_blob_store_failure_after_a_validated_receipt_keeps_the_known_mutation_outcome() {
        let refunded = completed(evidence(&[lookup(), refund(json!({}))]));
        let activities = stored_loop(refunded, Arc::new(UnavailableBlobStore));
        let error = activities
            .run_agent(two_warrants(json!({})))
            .await
            .err()
            .unwrap();
        let error = surfaced(error);
        let Some(IncomingError::Application(failure)) = error.reason() else {
            panic!("expected a structured application failure");
        };
        assert_eq!(failure.type_name(), Some("DEDUPE_BACKEND_UNAVAILABLE"));
        let evidence = AgentLoopFailureEvidence::from_error(&error);
        assert_eq!(
            json!(evidence),
            json!({"uncertainActionIds":[],"completedActionIds":["act_1"]})
        );
        let compensated = AgentLoopFailureEvidence::uncertain(evidence.as_ref(), ledger_warrants());
        assert!(compensated.is_empty());
        assert_eq!(
            AgentLoopFailureEvidence::completed(evidence.as_ref(), &ledger_warrants()),
            vec!["act_1".to_owned()]
        );

        let read_only = completed(json!({}));
        let activities = stored_loop(read_only, Arc::new(UnavailableBlobStore));
        let error = surfaced(
            activities
                .run_agent(two_warrants(json!({})))
                .await
                .err()
                .unwrap(),
        );
        assert_eq!(
            AgentLoopFailureEvidence::from_error(&error),
            Some(AgentLoopFailureEvidence::default())
        );
    }

    struct StalledBlobStore {
        entered: tokio::sync::Notify,
    }

    #[async_trait]
    impl flows_data::BlobStore for StalledBlobStore {
        async fn put(
            &self,
            _org_id: &str,
            _bytes: bytes::Bytes,
        ) -> Result<flows_data::BlobRef, flows_data::DataError> {
            self.entered.notify_one();
            std::future::pending().await
        }

        async fn get(
            &self,
            _org_id: &str,
            _blob_ref: &flows_data::BlobRef,
        ) -> Result<bytes::Bytes, flows_data::DataError> {
            Err(flows_data::DataError::BackendUnavailable)
        }
    }

    #[tokio::test]
    async fn cancellation_during_externalization_keeps_the_validated_mutation_evidence() {
        let store = Arc::new(StalledBlobStore {
            entered: tokio::sync::Notify::new(),
        });
        let refunded = completed(evidence(&[lookup(), refund(json!({}))]));
        let activities = stored_loop(refunded, store.clone());
        let cancel = tokio::sync::Notify::new();
        let run = activities.run_agent_until_cancelled(
            two_warrants(json!({})),
            cancel.notified(),
            std::future::pending(),
        );
        tokio::pin!(run);
        tokio::select! {
            _ = &mut run => panic!("the activity finished before the blob store was reached"),
            _ = store.entered.notified() => {}
        }
        cancel.notify_one();
        let cancelled = tokio::time::timeout(Duration::from_secs(5), &mut run)
            .await
            .unwrap()
            .err()
            .unwrap();
        assert!(matches!(cancelled, ActivityError::Cancelled { .. }));
        let error = surfaced(cancelled);
        let evidence = AgentLoopFailureEvidence::from_error(&error);
        assert_eq!(
            json!(evidence),
            json!({"uncertainActionIds":[],"completedActionIds":["act_1"]})
        );
        let compensated = AgentLoopFailureEvidence::uncertain(evidence.as_ref(), ledger_warrants());
        assert!(compensated.is_empty());
        assert_eq!(
            AgentLoopFailureEvidence::completed(evidence.as_ref(), &ledger_warrants()),
            vec!["act_1".to_owned()]
        );

        let store = Arc::new(StalledBlobStore {
            entered: tokio::sync::Notify::new(),
        });
        let activities = stored_loop(completed(json!({})), store.clone());
        let cancel = tokio::sync::Notify::new();
        let run = activities.run_agent_until_cancelled(
            two_warrants(json!({})),
            cancel.notified(),
            std::future::pending(),
        );
        tokio::pin!(run);
        tokio::select! {
            _ = &mut run => panic!("the activity finished before the blob store was reached"),
            _ = store.entered.notified() => {}
        }
        cancel.notify_one();
        let untouched = surfaced(run.await.err().unwrap());
        assert_eq!(
            AgentLoopFailureEvidence::from_error(&untouched),
            Some(AgentLoopFailureEvidence::default())
        );
    }

    #[tokio::test]
    async fn a_successful_loop_reports_only_the_warranted_actions_it_executed() {
        let sorted_by_tool = || {
            let mut warrants = ledger_warrants();
            warrants.reverse();
            warrants
        };
        assert_eq!(sorted_by_tool()[0].action_id, "act_2");
        let executed = async |reply: Value| {
            let store = Arc::new(flows_data::InMemoryBlobStore::new());
            let mut result = stored_loop(reply, store)
                .run_agent(two_warrants(json!({})))
                .await
                .unwrap();
            assert!(result.output.take().unwrap().get("$blobRef").is_some());
            let evidence =
                result
                    .completed_action_ids
                    .take()
                    .map(|completed| AgentLoopFailureEvidence {
                        uncertain_action_ids: Vec::new(),
                        completed_action_ids: completed,
                    });
            AgentLoopFailureEvidence::first_executed(evidence.as_ref(), &sorted_by_tool())
        };
        let second_tool_only = completed(evidence(&[lookup(), refund(json!({}))]));
        assert_eq!(executed(second_tool_only).await.as_deref(), Some("act_1"));
        assert_eq!(executed(completed(json!({}))).await, None);

        let (_, executed) = executed_receipt(
            &two_warrants(json!({})),
            completed(evidence(&[refund(json!({}))])),
        )
        .unwrap();
        assert_eq!(executed.completed_action_ids, ["act_1"]);
        assert!(executed.uncertain_action_ids.is_empty());
    }

    #[tokio::test]
    async fn failure_evidence_keeps_completed_actions_apart_from_uncertain_ones() {
        let request = two_warrants(json!({}));
        let evidence = |fields: Value| {
            serde_json::from_value::<AgentRunResult>(failed("AGENT_TOOL_ERROR", fields))
                .unwrap()
                .take_failure_evidence(&request)
        };
        let kept = evidence(json!({"completedActionIds":["act_1"],"uncertainActionIds":[]}));
        assert_eq!(
            kept,
            Some(AgentLoopFailureEvidence {
                uncertain_action_ids: Vec::new(),
                completed_action_ids: vec!["act_1".into()],
            })
        );
        assert_eq!(
            AgentLoopFailureEvidence::completed(kept.as_ref(), &ledger_warrants()),
            vec!["act_1".to_owned()]
        );
        assert!(AgentLoopFailureEvidence::completed(None, &ledger_warrants()).is_empty());
        for (fields, label) in [
            (json!({"uncertainActionIds":[]}), "missing completed list"),
            (json!({"completedActionIds":[]}), "missing uncertain list"),
            (
                json!({"completedActionIds":["act_9"],"uncertainActionIds":[]}),
                "unknown completed action",
            ),
            (
                json!({"completedActionIds":["act_1","act_1"],"uncertainActionIds":[]}),
                "duplicate completed action",
            ),
            (
                json!({"completedActionIds":["act_1"],"uncertainActionIds":["act_1"]}),
                "action both completed and uncertain",
            ),
        ] {
            assert_eq!(evidence(fields), None, "{label}");
        }

        let reply = failed(
            "AGENT_LOOP_TIMEOUT_EXCEEDED",
            json!({"completedActionIds":["act_1"],"uncertainActionIds":[]}),
        );
        let (activities, _) = loop_activities(reply, false);
        let error = surfaced(activities.run_agent(request.clone()).await.err().unwrap());
        assert_eq!(AgentLoopFailureEvidence::from_error(&error), kept);
    }
}
