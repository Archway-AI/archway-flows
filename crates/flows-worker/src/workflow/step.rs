use super::{
    FlowRunInput, Graph, Output, State, StepResult,
    actions::{ActionIds, Compensation, Compensations},
    resolve, template,
};
use crate::activities::{
    CommittedWrite, CompleteAction, CompleteActionResult, FlowActivities, GovernedCall,
    GovernedResult, StepBatch, StepRecord, ToolCall, ToolCallOutput, Warrant,
};
use flows_kernel::{
    canonical::canonical_digest,
    ir::{ExprOrString, NodeKind, NodeSpec, SideEffects},
    validate::{needs_idempotency_key, query_args, valid_schema_hash},
};
use futures::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};
use temporalio_common::{
    ActivityCloseTimeouts, RetryPolicy, error::IncomingError,
    protos::temporal::api::failure::v1::failure::FailureInfo,
};
use temporalio_sdk::{
    ActivityExecutionError, ActivityOptions, LocalActivityOptions, WorkflowCancellationToken,
    WorkflowContext,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

pub(super) const BATCH_V1_REPLAY_PATCH: &str = "flows-runtime-batch-v1";
const STEP_TIMING_V1_PATCH: &str = "flows-step-timing-v1";
const LOCAL_ACTIVITY_ERROR_V1_PATCH: &str = "flows-local-activity-error-v1";
const LOCAL_TIMEOUT_ERROR_V1_PATCH: &str = "flows-local-timeout-error-v1";
const DEFAULT_LOCAL_READS_V1_PATCH: &str = "flows-default-local-reads-v1";
const LOCAL_TASK_BUDGET_V1_PATCH: &str = "flows-local-task-budget-v1";
pub(super) const LOCAL_READ_TIMEOUT: Duration = Duration::from_secs(30);
pub(super) const GOVERNED_TERMINAL_V1_PATCH: &str = "flows-governed-terminal-failure-v1";
pub(super) const ERROR_DETAIL_V1_PATCH: &str = "flows-error-detail-v1";
pub(super) const CONNECT_SIMULATED_META_V1_PATCH: &str = "flows-connect-simulated-meta-v1";
pub(crate) const STEP_LIVE_ATTESTED_V1_PATCH: &str = "step_live_attested_v1";
static DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED: AtomicBool = AtomicBool::new(false);
pub(super) const MAX_STEP_BATCH_BYTES: usize = 192 * 1024;

impl super::FlowRun {
    /// Explicit opt-in drain mode strictly for a dedicated drain task queue (or
    /// confirmed single-purpose default-queue drain) draining open workflows recorded
    /// by unreleased commit `0b082ad0` (where
    /// `live_attested: true` was emitted without a `step_live_attested_v1` patch marker).
    /// Keep `false` (default) on normal workers so `v0.1.0`..`d47b33c0` histories replay
    /// without nondeterminism and new runs record `step_live_attested_v1`.
    pub fn set_drain_unpatched_0b082ad0_live_attested(enabled: bool) {
        DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED.store(enabled, Ordering::Release);
    }

    pub fn drain_unpatched_0b082ad0_live_attested() -> bool {
        DRAIN_UNPATCHED_0B082AD0_LIVE_ATTESTED.load(Ordering::Acquire)
    }
}

fn should_emit_live_attested(ctx: &WorkflowContext<impl State>) -> bool {
    if super::FlowRun::drain_unpatched_0b082ad0_live_attested() {
        // Deprecating the patch allows markerless `0b082ad0` histories to replay with
        // `live_attested: true` without emitting a conflicting marker, while still matching
        // patched `v0.2.0+` histories and tagging any accidental new run with a deprecated
        // marker so default workers can replay it cleanly.
        let _ = ctx.deprecate_patch(STEP_LIVE_ATTESTED_V1_PATCH);
        true
    } else {
        ctx.patched(STEP_LIVE_ATTESTED_V1_PATCH)
    }
}
pub(super) const PARTIAL_FAILURE: &str = "GOVERNED_MUTATION_PARTIAL_FAILURE";
pub(super) const GOVERNED_TERMINAL: [&str; 7] = [
    "WARRANT_BINDING_MISMATCH",
    "WARRANT_INVALID",
    "WARRANT_ORG_MISMATCH",
    "WARRANT_ALREADY_CONSUMED",
    "WARRANT_EXPIRED",
    "APPROVAL_NOT_FOUND",
    "ACTION_MISMATCH",
];

pub(super) const AGENT_LOOP_ERROR_CODES_V1_PATCH: &str = "flows-agent-loop-error-codes-v1";
pub(super) const AGENT_LOOP_ERROR_CODES: [&str; 20] = [
    "AGENT_LOOP_MAX_TURNS_EXCEEDED",
    "AGENT_LOOP_TOKEN_BUDGET_EXCEEDED",
    "AGENT_LOOP_TIMEOUT_EXCEEDED",
    "AGENT_LOOP_CANCELLED",
    "AGENT_LOOP_INVALID_REQUEST",
    "AGENT_LOOP_RECEIPT_INVALID",
    "AGENT_ACTION_MISMATCH",
    "AGENT_TOOL_LIMIT_EXCEEDED",
    "AGENT_TOOL_ERROR",
    "AGENT_OUTPUT_INVALID",
    "PAYLOAD_TOO_LARGE",
    "AGENT_MUTATION_FORBIDDEN",
    "AGENT_WARRANT_REQUIRED",
    "AGENT_WARRANT_MISMATCH",
    "AGENT_SECRET_LEAK_BLOCKED",
    "AGENT_TRANSCRIPT_MISMATCH",
    "AGENT_TRANSCRIPT_DIGEST_MISMATCH",
    "WARRANT_EXPIRED",
    "APPROVAL_NOT_FOUND",
    PARTIAL_FAILURE,
];

#[derive(Default)]
pub(super) struct StepBuffer {
    steps: Vec<Value>,
    bytes: usize,
}

impl StepBuffer {
    pub(super) async fn flush(
        &mut self,
        ctx: &WorkflowContext<impl State>,
        run: &FlowRunInput,
    ) -> StepResult<()> {
        if self.steps.is_empty() {
            return Ok(());
        }
        let opts = LocalActivityOptions::builder()
            .start_to_close_timeout(run.timeout())
            .retry_policy(run.options(None).retry_policy.unwrap_or_default())
            .include_arguments_in_marker(false)
            .cancellation_token(WorkflowCancellationToken::new())
            .build();
        let org_id = run.org_id.clone();
        let run_id = run.run_record_id.clone();
        self.bytes = 0;
        let mut steps = std::mem::take(&mut self.steps);
        let result = if steps.len() == 1 {
            let record = StepRecord {
                org_id,
                run_id,
                body: steps.remove(0),
                skip_run_id_backfill: false,
            };
            ctx.execute_local_activity(FlowActivities::record_step, record, opts)
                .await
        } else {
            let batch = StepBatch {
                org_id,
                run_id,
                steps,
            };
            ctx.execute_local_activity(FlowActivities::record_steps_batch, batch, opts)
                .await
        };
        result.map_err(|_| "STEP_RECORD_FAILED")
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FailureEvidence {
    #[serde(flatten)]
    pub(super) completed_action_ids: ActionIds,
    #[serde(flatten)]
    pub(super) compensations: Compensations,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) cause: Option<String>,
}

impl FailureEvidence {
    pub(super) fn merge(&mut self, other: Self) {
        self.completed_action_ids
            .extend(&other.completed_action_ids);
        self.compensations.extend(other.compensations);
        if self.cause.is_none() {
            self.cause = other.cause;
        }
    }
}

pub(super) struct Step<'a> {
    pub(super) buffer: StepBuffer,
    pub(super) run: &'a FlowRunInput,
    pub(super) id: &'a str,
    pub(super) cancel: WorkflowCancellationToken,
    pub(super) started_at: Option<SystemTime>,
    pub(super) input: Value,
    pub(super) action_id: Option<String>,
    pub(super) receipt_id: Option<String>,
    pub(super) simulated: bool,
    pub(super) child_provenance: Option<super::children::ChildProvenance>,
    pub(super) compensations: Compensations,
    pub(super) completed_action_ids: ActionIds,
    pub(super) failure_cause: Option<String>,
    pub(super) error_detail: Option<String>,
    pub(super) skipped: bool,
}

impl<'a> Step<'a> {
    pub(super) fn new(
        run: &'a FlowRunInput,
        id: &'a str,
        cancel: WorkflowCancellationToken,
    ) -> Self {
        Self::new_at(run, id, cancel, None)
    }

    pub(super) fn new_at(
        run: &'a FlowRunInput,
        id: &'a str,
        cancel: WorkflowCancellationToken,
        started_at: Option<SystemTime>,
    ) -> Self {
        Self {
            buffer: StepBuffer::default(),
            run,
            id,
            cancel,
            started_at,
            input: Value::Null,
            action_id: None,
            receipt_id: None,
            simulated: false,
            child_provenance: None,
            compensations: Compensations::default(),
            completed_action_ids: ActionIds::default(),
            failure_cause: None,
            error_detail: None,
            skipped: false,
        }
    }

    pub(super) fn terminal(&mut self, code: &'static str) -> &'static str {
        if self.completed_action_ids.is_empty()
            || matches!(
                code,
                "LEDGER_COMPLETION_UNCONFIRMED" | "GOVERNED_OUTCOME_UNKNOWN" | PARTIAL_FAILURE
            )
        {
            return code;
        }
        self.failure_cause = Some(code.to_owned());
        PARTIAL_FAILURE
    }

    fn complete(&mut self, action_id: &str) {
        self.completed_action_ids.insert(action_id);
    }

    pub(super) fn set_simulated(&mut self, simulated: bool) {
        self.simulated = simulated;
    }

    pub(super) fn confirmed(
        &mut self,
        action_id: &str,
        result: GovernedResult,
        tracked: bool,
    ) -> Value {
        if tracked {
            self.complete(action_id);
        }
        self.receipt_id = Some(result.receipt_id);
        self.set_simulated(result.simulated);
        result.output
    }

    pub(super) fn committed(
        &mut self,
        action_id: &str,
        write: CommittedWrite,
        cause: &'static str,
        tracked: bool,
    ) -> &'static str {
        if write.completed_action_id != action_id {
            return "ACTION_MISMATCH";
        }
        self.receipt_id = Some(write.receipt_id);
        if tracked {
            self.complete(action_id);
        }
        self.terminal(cause)
    }

    pub(super) fn reconciled(
        &mut self,
        sealed: CompleteActionResult,
        cause: &'static str,
        terminal: bool,
    ) -> &'static str {
        let code = sealed.error_code(cause);
        if terminal && sealed.mutated() {
            self.complete(&sealed.action_id);
        }
        self.receipt_id = Some(sealed.receipt_id);
        self.terminal(code)
    }

    pub(super) fn settle(
        &mut self,
        sealed: Vec<(String, Option<CompleteActionResult>)>,
        cause: &'static str,
    ) -> &'static str {
        let mut code = cause;
        for (action_id, result) in sealed {
            code = result
                .as_ref()
                .map_or("LEDGER_COMPLETION_UNCONFIRMED", |sealed| {
                    sealed.error_code(code)
                });
            if result.as_ref().is_some_and(CompleteActionResult::mutated) {
                self.complete(&action_id);
            }
            let (receipt_id, status) = match result {
                Some(sealed) => (Some(sealed.receipt_id), sealed.status),
                None => (None, "unconfirmed".into()),
            };
            if self.action_id.as_deref() == Some(action_id.as_str()) {
                self.receipt_id.clone_from(&receipt_id);
            }
            self.compensations.push(Compensation {
                action_id,
                receipt_id,
                status,
            });
        }
        self.terminal(code)
    }

    pub(super) fn failure_evidence(&self) -> Option<FailureEvidence> {
        if self.compensations.is_empty() && self.completed_action_ids.is_empty() {
            return None;
        }
        Some(FailureEvidence {
            completed_action_ids: self.completed_action_ids.clone(),
            compensations: self.compensations.clone(),
            cause: self.failure_cause.clone(),
        })
    }

    pub(super) fn absorb(&mut self, evidence: FailureEvidence) {
        let mut merged = self.failure_evidence().unwrap_or_default();
        merged.merge(evidence);
        self.completed_action_ids = merged.completed_action_ids;
        self.compensations = merged.compensations;
        self.failure_cause = merged.cause;
    }

    pub(super) fn fail_from_child(
        &mut self,
        failure: super::children::ChildFailure,
    ) -> &'static str {
        if let Some(evidence) = failure.evidence {
            self.absorb(*evidence);
        }
        failure.code
    }

    pub(super) fn recorded_output(&self, output: &Value) -> Option<Value> {
        if self.compensations.is_empty() && self.completed_action_ids.is_empty() {
            return None;
        }
        let mut recorded = json!({"output": output});
        self.compensations.seal_into(&mut recorded);
        if !self.completed_action_ids.is_empty() {
            self.completed_action_ids.seal_into(&mut recorded);
        }
        if let Some(cause) = &self.failure_cause {
            recorded["cause"] = json!(cause);
        }
        Some(recorded)
    }

    pub(super) fn build_record_body(
        &self,
        status: &str,
        run_status: &str,
        output: &Value,
        error: Option<&str>,
        include_error_detail: impl FnOnce() -> bool,
        emit_live_attested: impl FnOnce() -> bool,
    ) -> StepResult<Value> {
        let digest = |domain, value| -> StepResult<String> {
            canonical_digest(domain, value).map_err(|_| "INVALID_STEP_DATA")
        };
        let compensated = if status == "succeeded" {
            None
        } else {
            self.recorded_output(output)
        };
        let output = compensated.as_ref().unwrap_or(output);
        let error_summary = match (error, &self.error_detail) {
            (Some(code), Some(detail)) if include_error_detail() => {
                Some(format!("{code}: {detail}"))
            }
            (Some(code), _) => Some(code.to_owned()),
            (None, _) => None,
        };
        let mut body = json!({
            "node_id": self.id, "status": status, "run_status": run_status,
            "input_sha256": digest("archway.flows.input.v1", &self.input)?,
            "output_sha256": digest("archway.flows.output.v1", output)?,
            "output_json": output, "ledger_action_id": self.action_id,
            "ledger_receipt_id": self.receipt_id, "error_summary": error_summary
        });
        if let Some(replay) = &self.run.replay {
            body["replayed"] = Value::Bool(true);
            body["replay_start_node_id"] = json!(replay.start_from_node_id);
        }
        if self.simulated {
            body["simulated"] = Value::Bool(true);
        } else if self.child_provenance.is_none()
            && status == "succeeded"
            && error.is_none()
            && !self.skipped
            && emit_live_attested()
        {
            body["live_attested"] = Value::Bool(true);
        }
        if let Some(child_provenance) = self.child_provenance {
            body["child_provenance"] = json!({
                "simulated_count": child_provenance.simulated_count,
                "live_count": child_provenance.live_count,
                "unattested_count": child_provenance.unattested_count,
            });
        }
        let fields = body.as_object_mut().ok_or("INVALID_STEP_DATA")?;
        if let Some(value) = fields.get_mut("output_json") {
            crate::control_plane::sanitize_output(value);
        }
        Ok(body)
    }

    pub(super) async fn record(
        &mut self,
        ctx: &WorkflowContext<impl State>,
        status: &str,
        run_status: &str,
        output: &Value,
        error: Option<&str>,
    ) -> StepResult<()> {
        if self.run.record_steps == Some(false) {
            return Ok(());
        }
        let mut body = self.build_record_body(
            status,
            run_status,
            output,
            error,
            || ctx.patched(ERROR_DETAIL_V1_PATCH),
            || should_emit_live_attested(ctx),
        )?;
        let fields = body.as_object_mut().ok_or("INVALID_STEP_DATA")?;
        let run_terminal = matches!(run_status, "succeeded" | "failed" | "cancelled");
        if ctx.patched(STEP_TIMING_V1_PATCH) {
            if let Some(started) = self.started_at
                && let Ok(ts) = OffsetDateTime::from(started).format(&Rfc3339)
            {
                fields.insert("started_at".into(), Value::String(ts));
            }
            if (matches!(status, "succeeded" | "failed" | "cancelled" | "skipped") || run_terminal)
                && let Some(finished) = ctx.workflow_time()
            {
                if let Ok(ts) = OffsetDateTime::from(finished).format(&Rfc3339) {
                    fields.insert("finished_at".into(), Value::String(ts.clone()));
                    if run_terminal {
                        fields.insert("run_finished_at".into(), Value::String(ts));
                    }
                }
                if let Some(started) = self.started_at {
                    let duration_ms = finished
                        .duration_since(started)
                        .unwrap_or_default()
                        .as_millis()
                        .min(i64::MAX as u128) as i64;
                    fields.insert("duration_ms".into(), json!(duration_ms));
                }
            }
        } else if run_terminal {
            let timestamp = ctx
                .workflow_time()
                .and_then(|t| OffsetDateTime::from(t).format(&Rfc3339).ok());
            fields.insert("finished_at".into(), timestamp.into());
        }
        if !ctx.patched(BATCH_V1_REPLAY_PATCH) {
            let record = StepRecord {
                org_id: self.run.org_id.clone(),
                run_id: self.run.run_record_id.clone(),
                body,
                skip_run_id_backfill: false,
            };
            let mut opts = self.run.options(None);
            opts.cancellation_token = Some(WorkflowCancellationToken::new());
            return ctx
                .execute_activity(FlowActivities::record_step, record, opts)
                .await
                .map_err(|_| "STEP_RECORD_FAILED");
        }
        let bytes =
            super::data::json_size(&body, MAX_STEP_BATCH_BYTES)?.unwrap_or(MAX_STEP_BATCH_BYTES);
        if self.buffer.bytes + bytes > MAX_STEP_BATCH_BYTES {
            self.buffer.flush(ctx, self.run).await?;
        }
        self.buffer.bytes += bytes;
        self.buffer.steps.push(body);
        if run_status != "running" || status != "succeeded" || self.buffer.steps.len() >= 16 {
            self.buffer.flush(ctx, self.run).await?;
        }
        Ok(())
    }

    pub(super) async fn record_standalone_child_approval(
        &mut self,
        ctx: &WorkflowContext<impl State>,
        status: &str,
        run_status: &str,
        attempt: i32,
        output: &Value,
        error: Option<&str>,
    ) -> StepResult<()> {
        let mut body = self.build_record_body(
            status,
            run_status,
            output,
            error,
            || ctx.patched(ERROR_DETAIL_V1_PATCH),
            || should_emit_live_attested(ctx),
        )?;
        let fields = body.as_object_mut().ok_or("INVALID_STEP_DATA")?;
        fields.insert("attempt".into(), json!(attempt));
        let run_terminal = matches!(run_status, "succeeded" | "failed" | "cancelled");
        if ctx.patched(STEP_TIMING_V1_PATCH) {
            if let Some(started) = self.started_at
                && let Ok(ts) = OffsetDateTime::from(started).format(&Rfc3339)
            {
                fields.insert("started_at".into(), Value::String(ts));
            }
            if (matches!(status, "succeeded" | "failed" | "cancelled" | "skipped") || run_terminal)
                && let Some(finished) = ctx.workflow_time()
            {
                if let Ok(ts) = OffsetDateTime::from(finished).format(&Rfc3339) {
                    fields.insert("finished_at".into(), Value::String(ts.clone()));
                    if run_terminal {
                        fields.insert("run_finished_at".into(), Value::String(ts));
                    }
                }
                if let Some(started) = self.started_at {
                    let duration_ms = finished
                        .duration_since(started)
                        .unwrap_or_default()
                        .as_millis()
                        .min(i64::MAX as u128) as i64;
                    fields.insert("duration_ms".into(), json!(duration_ms));
                }
            }
        }
        let opts = LocalActivityOptions::builder()
            .start_to_close_timeout(self.run.timeout())
            .retry_policy(self.run.options(None).retry_policy.unwrap_or_default())
            .include_arguments_in_marker(false)
            .cancellation_token(WorkflowCancellationToken::new())
            .build();
        let record = StepRecord {
            org_id: self.run.org_id.clone(),
            run_id: self.run.run_record_id.clone(),
            body,
            skip_run_id_backfill: true,
        };
        ctx.execute_local_activity(FlowActivities::record_step, record, opts)
            .await
            .map_err(|_| "STEP_RECORD_FAILED")
    }

    pub(super) fn decode_activity_error(
        &mut self,
        err: &ActivityExecutionError,
        decode_local_unwrapped: bool,
        decode_local_timeout: bool,
        agent_loop_codes: impl FnOnce() -> bool,
    ) -> &'static str {
        let mut raw_detail: Option<String> = None;
        let code = if let Some(IncomingError::Application(failure)) = err.reason() {
            if let Ok(Some(receipt_id)) = failure.details::<String>() {
                self.receipt_id = Some(receipt_id);
            }
            raw_detail = Some(
                failure
                    .failure()
                    .map(|proto| proto.message.clone())
                    .unwrap_or_else(|| failure.source_error().to_string()),
            );
            failure.type_name()
        } else if decode_local_unwrapped && let Some(app) = extract_local_application_failure(err) {
            if let Some(payload) = app.details.as_ref().and_then(|p| p.payloads.first())
                && let Ok(receipt_id) = serde_json::from_slice::<String>(&payload.data)
            {
                self.receipt_id = Some(receipt_id);
            }
            raw_detail = extract_local_application_message(err).map(str::to_owned);
            Some(app.r#type.as_str())
        } else if decode_local_timeout && is_timeout_failure(err) {
            Some("TIMEOUT")
        } else {
            None
        };
        self.error_detail = None;
        if let (Some(c), Some(msg)) = (code, raw_detail.as_deref())
            && !msg.is_empty()
            && msg != c
            && (!is_bare_error_code(msg) || c == "CONNECT_TOOL_ERROR")
        {
            self.error_detail = flows_sandbox::sanitize_diagnostic(msg);
        }
        if let Some(code) = code
            && let Some(known) = AGENT_LOOP_ERROR_CODES
                .iter()
                .copied()
                .find(|known| *known == code)
        {
            return if agent_loop_codes() {
                known
            } else {
                "ACTIVITY_FAILED"
            };
        }
        if let Some(code) = code
            && let Some(known) = NON_RETRYABLE
                .iter()
                .copied()
                .chain([
                    "CLI_CREDENTIAL_PROVIDER",
                    "CLI_JOURNAL_ERROR",
                    "CLI_SETUP_FAILED",
                    "CLI_SPAWN_FAILED",
                    "CLI_WAIT_FAILED",
                    "CLI_TIMED_OUT",
                    "CLI_COMPLETION_FAILED",
                    "CONNECTOR_RATE_LIMITED",
                    "TENANT_CONCURRENCY_LIMITED",
                    "AGENT_MODEL_ERROR",
                    "AGENT_TIMEOUT",
                    "TIMEOUT",
                    "DNS_RESOLUTION_FAILED",
                    "REQUEST_FAILED",
                    "SECRET_RESOLUTION_UNAVAILABLE",
                    "CONNECT_SECRET_BROKER_UNSUPPORTED",
                    "CONNECT_TRANSPORT",
                    "CONNECT_TIMEOUT",
                    "CONNECT_TOOL_ERROR",
                    "POLL_MUTATING_TOOL_FORBIDDEN",
                    "MUTATING_TOOL_FORBIDDEN",
                    "DUPLICATE_IDEMPOTENCY_KEY",
                    "IDEMPOTENCY_WINDOW_EXCEEDED",
                    "FORBIDDEN_SECRET_PROFILE",
                    "LEDGER_ERROR",
                    "ACTION_MISMATCH",
                    "LEDGER_COMPLETION_UNCONFIRMED",
                    "GOVERNED_OUTCOME_UNKNOWN",
                    "DEDUPE_BACKEND_UNAVAILABLE",
                    "LLM_PROVIDER_UNAVAILABLE",
                    "FILE_REMOTE_UNAVAILABLE",
                ])
                .find(|known| *known == code)
        {
            return known;
        }
        "ACTIVITY_FAILED"
    }

    pub(super) fn activity_error(
        &mut self,
        ctx: &WorkflowContext<impl State>,
        err: ActivityExecutionError,
    ) -> &'static str {
        self.decode_activity_error(&err, false, false, || {
            ctx.patched(AGENT_LOOP_ERROR_CODES_V1_PATCH)
        })
    }

    pub(super) fn local_activity_error(
        &mut self,
        ctx: &WorkflowContext<impl State>,
        err: ActivityExecutionError,
    ) -> &'static str {
        let decode_local_unwrapped = err.reason().is_none()
            && extract_local_application_failure(&err).is_some()
            && ctx.patched(LOCAL_ACTIVITY_ERROR_V1_PATCH);
        let decode_local_timeout =
            is_timeout_failure(&err) && ctx.patched(LOCAL_TIMEOUT_ERROR_V1_PATCH);
        self.decode_activity_error(&err, decode_local_unwrapped, decode_local_timeout, || {
            ctx.patched(AGENT_LOOP_ERROR_CODES_V1_PATCH)
        })
    }
}

fn is_bare_error_code(msg: &str) -> bool {
    !msg.is_empty()
        && msg
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
}

fn is_timeout_failure(err: &ActivityExecutionError) -> bool {
    if err.as_timeout().is_some() {
        return true;
    }
    let Some(failure) = err.failure() else {
        return false;
    };
    matches!(
        failure.failure_info,
        Some(FailureInfo::TimeoutFailureInfo(_))
    ) || failure
        .cause
        .as_deref()
        .is_some_and(|cause| matches!(cause.failure_info, Some(FailureInfo::TimeoutFailureInfo(_))))
}

fn extract_local_application_failure(
    err: &ActivityExecutionError,
) -> Option<&temporalio_common::protos::temporal::api::failure::v1::ApplicationFailureInfo> {
    let failure = err.failure()?;
    match failure.failure_info.as_ref() {
        Some(FailureInfo::ApplicationFailureInfo(app)) => Some(app),
        _ => failure
            .cause
            .as_deref()
            .and_then(|cause| match cause.failure_info.as_ref() {
                Some(FailureInfo::ApplicationFailureInfo(app)) => Some(app),
                _ => None,
            }),
    }
}

fn extract_local_application_message(err: &ActivityExecutionError) -> Option<&str> {
    let failure = err.failure()?;
    match failure.failure_info.as_ref() {
        Some(FailureInfo::ApplicationFailureInfo(_)) => Some(failure.message.as_str()),
        _ => failure
            .cause
            .as_deref()
            .and_then(|cause| match cause.failure_info.as_ref() {
                Some(FailureInfo::ApplicationFailureInfo(_)) => Some(cause.message.as_str()),
                _ => None,
            }),
    }
}

const NON_RETRYABLE: &[&str] = &[
    "RAW_SECRET_IN_RESPONSE",
    "SANDBOX_INVALID_LIMITS",
    "SANDBOX_MODULE_TOO_LARGE",
    "SANDBOX_INPUT_TOO_LARGE",
    "SANDBOX_OUTPUT_TOO_LARGE",
    "SANDBOX_COMPILATION_FAILED",
    "SANDBOX_DISALLOWED_IMPORT",
    "SANDBOX_MISSING_EXPORT",
    "SANDBOX_OUT_OF_FUEL",
    "SANDBOX_MEMORY_LIMIT_EXCEEDED",
    "SANDBOX_TIMED_OUT",
    "SANDBOX_TRAP",
    "SANDBOX_INVALID_OUTPUT_JSON",
    "SANDBOX_OUTPUT_SECRET_DETECTED",
    "SANDBOX_UNSAFE_OUTPUT_KEY",
    "AGENT_TOOL_NOT_ALLOWED",
    "AGENT_TOOL_NOT_READ_ONLY",
    "AGENT_SELF_APPROVAL_BLOCKED",
    "AGENT_MAX_STEPS_EXCEEDED",
    "AGENT_TOKEN_BUDGET_EXCEEDED",
    "AGENT_OUTPUT_SCHEMA_INVALID",
    "AGENT_RESPONSE_TOO_LARGE",
    "AGENT_SECRET_DETECTED",
    "AGENT_TENANT_MISMATCH",
    "AGENT_EXECUTOR_UNCONFIGURED",
    "CLI_INVALID_CONFIG",
    "CLI_INVALID_QUEUE",
    "CLI_INVALID_ORG",
    "CLI_QUEUE_MISMATCH",
    "CLI_TENANT_MISMATCH",
    "CLI_WARRANT_MISSING",
    "CLI_HIGH_RISK_REQUIRED",
    "CLI_WARRANT_PAYLOAD_MISMATCH",
    "CLI_WARRANT_REJECTED",
    "CLI_BINARY_NOT_ALLOWED",
    "CLI_INVALID_BINARY_PATH",
    "CLI_SYMLINK_NOT_ALLOWED",
    "CLI_SHELL_NOT_ALLOWED",
    "CLI_BINARY_HASH_MISMATCH",
    "CLI_INVALID_ARGUMENT",
    "CLI_INVALID_ENVIRONMENT",
    "CLI_INVALID_LIMITS",
    "CLI_ISOLATION_UNAVAILABLE",
    "SSRF_BLOCKED",
    "INVALID_URL",
    "REDIRECT_BLOCKED",
    "TOO_MANY_REDIRECTS",
    "RESPONSE_TOO_LARGE",
    "SECRET_RESOLUTION_FAILED",
    "INVALID_CONFIG",
    "PAGINATION_ERROR",
    "BLOB_NOT_FOUND",
    "CROSS_ORG_ACCESS",
    "INTEGRITY_MISMATCH",
    "INVALID_BLOB_REF",
    "ITEM_LIMIT_EXCEEDED",
    "BYTE_LIMIT_EXCEEDED",
    "MISSING_PATH",
    "DUPLICATE_KEY",
    "DATA_ERROR",
    "SCHEMA_HASH_MISMATCH",
    "TOOL_NOT_FOUND",
    "INVALID_ARGS",
    "WARRANT_INVALID",
    "LEDGER_UNCONFIGURED",
    "CONNECT_PROFILE_UNCONFIGURED",
    "WARRANT_ORG_MISMATCH",
    "WARRANT_ALREADY_CONSUMED",
    "WARRANT_BINDING_MISMATCH",
    "LLM_INVALID_REQUEST",
    "LLM_BUDGET_EXCEEDED",
    "LLM_PRICING_UNKNOWN",
    "LLM_TOKEN_LIMIT_EXCEEDED",
    "LLM_OUTPUT_INVALID",
    "LLM_PROVIDER_REJECTED",
    "LLM_SECRET_DETECTED",
    "FILE_INVALID_REQUEST",
    "FILE_MALFORMED",
    "FILE_LIMIT_EXCEEDED",
    "FILE_FORBIDDEN_CONSTRUCT",
    "FILE_UNSUPPORTED_BLOB_ORG",
    "FILE_REMOTE_REJECTED",
    "FILE_PARSE_ABORTED",
    "FILE_PARSE_BUDGET_EXCEEDED",
];

impl FlowRunInput {
    pub(super) fn timeout(&self) -> Duration {
        Duration::from_secs(self.activity_timeout_sec.unwrap_or(90).max(1))
    }

    pub(super) fn options(&self, node: Option<&NodeSpec>) -> ActivityOptions {
        let retry = node.and_then(|n| n.retry.as_ref());
        let single_attempt = node.is_some_and(|node| {
            needs_idempotency_key(node)
                || matches!(
                    &node.kind,
                    NodeKind::Agent { extra, .. }
                        if extra.get("allowGovernedWrites") == Some(&Value::Bool(true))
                )
                || matches!(
                    node.kind,
                    NodeKind::ConnectTool {
                        warrant_ref: Some(_),
                        ..
                    }
                )
        });
        let attempts = if single_attempt {
            1
        } else {
            retry.map_or(3, |p| p.max_attempts.max(1))
        };
        let interval = retry
            .and_then(|p| p.initial_interval_ms)
            .unwrap_or(1000)
            .max(1);
        let backoff = retry
            .and_then(|p| p.backoff_coefficient.as_ref())
            .and_then(|n| n.as_f64())
            .unwrap_or(2.0)
            .max(1.0);
        let policy = RetryPolicy::builder()
            .maximum_attempts(attempts)
            .initial_interval(Duration::from_millis(interval))
            .maybe_maximum_interval(
                retry
                    .and_then(|p| p.extra.get("maximumIntervalMs"))
                    .and_then(Value::as_u64)
                    .map(|ms| Duration::from_millis(ms.max(interval))),
            )
            .backoff_coefficient(backoff)
            .non_retryable_error_types(NON_RETRYABLE.iter().copied())
            .build();
        ActivityOptions::with_start_to_close_timeout(self.timeout())
            .retry_policy(policy)
            .build()
    }
}

async fn execute_governed(
    ctx: &WorkflowContext<impl State>,
    step: &mut Step<'_>,
    call: ToolCall,
    warrant: Warrant,
    opts: ActivityOptions,
) -> StepResult<Value> {
    if warrant.org_id != step.run.org_id {
        return Err("WARRANT_ORG_MISMATCH");
    }
    step.action_id = Some(warrant.action_id.clone());
    let result = ctx
        .execute_activity(
            FlowActivities::execute_governed_tool,
            GovernedCall {
                call,
                warrant: warrant.clone(),
            },
            opts,
        )
        .await;
    let err = match result {
        Ok(result) => {
            let tracked = ctx.patched(GOVERNED_TERMINAL_V1_PATCH);
            return Ok(step.confirmed(&warrant.action_id, result, tracked));
        }
        Err(error) => {
            let committed = committed_write(&error);
            let code = step.activity_error(ctx, error);
            if let Some(write) = committed {
                let tracked = ctx.patched(GOVERNED_TERMINAL_V1_PATCH);
                return Err(step.committed(&warrant.action_id, write, code, tracked));
            }
            code
        }
    };
    if step.receipt_id.is_none() && !NON_RETRYABLE.contains(&err) {
        return compensate_unknown(ctx, step, warrant, err).await;
    }
    Err(err)
}

pub(super) fn committed_write(err: &ActivityExecutionError) -> Option<CommittedWrite> {
    let Some(IncomingError::Application(failure)) = err.reason() else {
        return None;
    };
    failure.details().ok().flatten()
}

pub(super) const COMPENSATION_SCHEDULE_TO_CLOSE: Duration = Duration::from_secs(120);
const COMPENSATION_ATTEMPTS: u32 = 5;

pub(super) fn compensation_options(run: &FlowRunInput) -> ActivityOptions {
    let start_to_close = run.timeout().min(COMPENSATION_SCHEDULE_TO_CLOSE);
    ActivityOptions::with_close_timeouts(ActivityCloseTimeouts::ScheduleAndStartToClose {
        schedule_to_close: COMPENSATION_SCHEDULE_TO_CLOSE,
        start_to_close,
    })
    .retry_policy(
        RetryPolicy::builder()
            .maximum_attempts(COMPENSATION_ATTEMPTS)
            .build(),
    )
    .cancellation_token(WorkflowCancellationToken::new())
    .build()
}

pub(super) fn compensation_order(mut warrants: Vec<Warrant>) -> Vec<Warrant> {
    warrants.sort_by(|left, right| left.action_id.cmp(&right.action_id));
    warrants
}

pub(super) async fn compensate_unknown<T>(
    ctx: &WorkflowContext<impl State>,
    step: &mut Step<'_>,
    warrant: Warrant,
    err: &'static str,
) -> StepResult<T> {
    let compensation = CompleteAction::new(warrant, "unknown", Some(err));
    let sealed = ctx
        .execute_activity(
            FlowActivities::complete_action,
            compensation,
            compensation_options(step.run),
        )
        .await
        .map_err(|_| "LEDGER_COMPLETION_UNCONFIRMED")?;
    let terminal = sealed.mutated() && ctx.patched(GOVERNED_TERMINAL_V1_PATCH);
    Err(step.reconciled(sealed, err, terminal))
}

pub(super) async fn compensate_all(
    ctx: &WorkflowContext<impl State>,
    step: &mut Step<'_>,
    warrants: Vec<Warrant>,
    cause: &'static str,
) -> &'static str {
    let mut action_ids = Vec::with_capacity(warrants.len());
    let mut scheduled = Vec::with_capacity(warrants.len());
    for warrant in compensation_order(warrants) {
        action_ids.push(warrant.action_id.clone());
        scheduled.push(ctx.execute_activity(
            FlowActivities::complete_action,
            CompleteAction::new(warrant, "unknown", Some(cause)),
            compensation_options(step.run),
        ));
    }
    let results = join_all(scheduled).await;
    let sealed = action_ids
        .into_iter()
        .zip(results.into_iter().map(Result::ok))
        .collect();
    step.settle(sealed, cause)
}

pub(super) const ECMA_WHITESPACE_STEP_LLM_V1_PATCH: &str = "flows-ecma-whitespace-step-llm-v1";

pub(super) fn trim_step_or_llm_str(raw: &str, use_ecma: impl FnOnce() -> bool) -> &str {
    let rust_trimmed = raw.trim();
    let ecma_trimmed = flows_kernel::trim_ecma_whitespace(raw);
    if rust_trimmed != ecma_trimmed && use_ecma() {
        ecma_trimmed
    } else {
        rust_trimmed
    }
}

#[cfg(test)]
pub(super) fn idempotency_key(node: &NodeSpec, data: &Value) -> StepResult<Option<String>> {
    idempotency_key_with_ecma(node, data, || true)
}

pub(super) fn idempotency_key_with_ecma(
    node: &NodeSpec,
    data: &Value,
    mut use_ecma: impl FnMut() -> bool,
) -> StepResult<Option<String>> {
    let mut ecma_cached: Option<bool> = None;
    let mut check_ecma = || -> bool { *ecma_cached.get_or_insert_with(&mut use_ecma) };
    let idempotency_key = match &node.idempotency_key {
        Some(expr) if !trim_step_or_llm_str(expr.as_str(), &mut check_ecma).is_empty() => {
            resolve(expr, data)?
                .as_str()
                .filter(|s| !trim_step_or_llm_str(s, &mut check_ecma).is_empty())
                .map(str::to_owned)
        }
        _ => None,
    };
    if idempotency_key.is_none() {
        if needs_idempotency_key(node) {
            return Err("MISSING_IDEMPOTENCY_KEY");
        }
        if node.idempotency_key.is_some() {
            return Err("INVALID_ARGS");
        }
    }
    Ok(idempotency_key)
}

#[cfg(test)]
fn prepare_call<'a>(
    node: &'a NodeSpec,
    data: &Value,
    org_id: &str,
    graph: &Graph<'_>,
    strict_http: bool,
) -> StepResult<(ToolCall, Option<&'a ExprOrString>)> {
    prepare_call_with_ecma(node, data, org_id, graph, strict_http, || true)
}

fn prepare_call_with_ecma<'a>(
    node: &'a NodeSpec,
    data: &Value,
    org_id: &str,
    graph: &Graph<'_>,
    strict_http: bool,
    use_ecma: impl FnMut() -> bool,
) -> StepResult<(ToolCall, Option<&'a ExprOrString>)> {
    let write = node.side_effects == Some(SideEffects::NonIdempotent);
    let (tool, schema_hash, args, warrant_ref) = match &node.kind {
        NodeKind::ConnectTool {
            tool,
            schema_hash,
            args,
            warrant_ref,
            ..
        } => (tool, schema_hash, args.as_ref(), warrant_ref.as_ref()),
        NodeKind::Query {
            tool,
            schema_hash,
            args,
            extra,
            ..
        }
        | NodeKind::RefreshEntity {
            tool,
            schema_hash,
            args,
            extra,
            ..
        } => {
            if !matches!(node.side_effects, None | Some(SideEffects::None)) {
                return Err("INVALID_SIDE_EFFECTS");
            }
            let tool = tool
                .as_ref()
                .filter(|s| !s.trim().is_empty())
                .ok_or("INVALID_DEFINITION")?;
            let schema_hash = schema_hash
                .as_ref()
                .filter(|s| valid_schema_hash(s))
                .ok_or("INVALID_DEFINITION")?;
            (tool, schema_hash, query_args(args.as_ref(), extra)?, None)
        }
        _ => return Err("UNSUPPORTED_NODE"),
    };
    let idempotency_key = idempotency_key_with_ecma(node, data, use_ecma)?;
    if let NodeKind::ConnectTool {
        extra,
        warrant_ref: None,
        ..
    } = &node.kind
        && (extra.contains_key("governance")
            || extra.get("requireApproval") == Some(&Value::Bool(true))
            || (write && graph.follows_approval(&node.id, data)))
    {
        return Err("WARRANT_INVALID");
    }
    let args = match args {
        Some(t) => template(t, data)?,
        None => json!({}),
    };
    let enforce_classification = if strict_http {
        match &node.kind {
            NodeKind::Query { .. } | NodeKind::RefreshEntity { .. } => Some(SideEffects::None),
            NodeKind::ConnectTool { .. } => node.side_effects,
            _ => None,
        }
    } else {
        None
    };
    let call = ToolCall {
        org_id: org_id.to_owned(),
        connect_profile_slug: graph.profile.to_owned(),
        tool: tool.clone(),
        schema_hash: schema_hash.clone(),
        args,
        read_only: node.side_effects == Some(SideEffects::None)
            && warrant_ref.is_none()
            && idempotency_key.is_none(),
        enforce_classification,
        idempotency_key,
        flow_slug: None,
        run_id: None,
        step_id: None,
    };
    Ok((call, warrant_ref))
}

pub(super) fn within_local_read_limits(timeout: Duration, options: &ActivityOptions) -> bool {
    timeout <= LOCAL_READ_TIMEOUT
        && options
            .retry_policy
            .as_ref()
            .is_some_and(|policy| (1..=3).contains(&policy.maximum_attempts()))
}

pub(super) fn local_activity_timeout(run: &FlowRunInput, default_cap: Duration) -> Duration {
    if run.activity_timeout_sec.is_none() {
        default_cap
    } else {
        run.timeout()
    }
}

pub(super) fn reconcile_local_payload(
    ctx: &WorkflowContext<impl State>,
    reserved_history_length: u32,
    value: &Value,
) -> StepResult<()> {
    let limit = flows_data::DEFAULT_EXTERNALIZE_THRESHOLD_BYTES;
    let bytes = super::data::json_size(value, limit)?.unwrap_or(limit);
    ctx.state_mut(|s| {
        s.flow_mut()
            .reconcile_local_activity_bytes(reserved_history_length, bytes)
    });
    Ok(())
}

pub(super) async fn invoke(
    ctx: &WorkflowContext<impl State>,
    node: &NodeSpec,
    data: &Value,
    step: &mut Step<'_>,
    graph: &Graph<'_>,
) -> StepResult<Output> {
    let strict_http = ctx.state(|state| state.flow().strict_http_v1);
    let (mut call, warrant_ref) =
        prepare_call_with_ecma(node, data, &step.run.org_id, graph, strict_http, || {
            ctx.patched(ECMA_WHITESPACE_STEP_LLM_V1_PATCH)
        })?;
    step.input = json!(call);
    call.flow_slug = Some(step.run.flow_slug.clone());
    call.run_id = Some(step.run.run_record_id.clone());
    call.step_id = Some(node.id.clone());
    if ctx.patched(BATCH_V1_REPLAY_PATCH) {
        flows_kernel::validate::secrets::inspect(&step.input).map_err(|_| "INVALID_ARGS")?;
    }
    let mut opts = step.run.options(Some(node));
    opts.cancellation_token = Some(step.cancel.clone());
    let value = if let Some(reference) = warrant_ref {
        let warrant = ctx.state_mut(|s| s.flow_mut().consume(reference, data, &call))?;
        execute_governed(ctx, step, call, warrant, opts).await?
    } else if call.read_only && node.retry.is_none() && ctx.patched(BATCH_V1_REPLAY_PATCH) {
        let default_bounded =
            step.run.activity_timeout_sec.is_none() && ctx.patched(DEFAULT_LOCAL_READS_V1_PATCH);
        let local_timeout = if default_bounded {
            LOCAL_READ_TIMEOUT
        } else {
            step.run.timeout()
        };
        let mut fallback_remote = false;
        let local_result = if within_local_read_limits(local_timeout, &opts)
            || !ctx.patched("flows-bounded-local-reads-v1")
        {
            let history_length = ctx.history_length();
            let reserved_task =
                ctx.state_mut(|s| s.flow_mut().try_reserve_local_activity(history_length));
            let allow_local = reserved_task.is_some()
                || !(default_bounded || ctx.patched(LOCAL_TASK_BUDGET_V1_PATCH));
            if allow_local {
                let local_retry = if default_bounded {
                    RetryPolicy::builder().maximum_attempts(1).build()
                } else {
                    opts.retry_policy.clone().unwrap_or_default()
                };
                let local = LocalActivityOptions::builder()
                    .start_to_close_timeout(local_timeout)
                    .retry_policy(local_retry)
                    .include_arguments_in_marker(false)
                    .cancellation_token(step.cancel.clone())
                    .build();
                let outcome = if ctx.patched(CONNECT_SIMULATED_META_V1_PATCH) {
                    ctx.execute_local_activity(
                        FlowActivities::invoke_tool_with_meta,
                        call.clone(),
                        local,
                    )
                    .await
                } else {
                    ctx.execute_local_activity(FlowActivities::invoke_tool, call.clone(), local)
                        .await
                        .map(|value| ToolCallOutput {
                            value,
                            simulated: false,
                        })
                };
                match outcome {
                    Ok(out) => {
                        if let Some(task_len) = reserved_task {
                            reconcile_local_payload(ctx, task_len, &out.value)?;
                        }
                        Some(out)
                    }
                    Err(e) => {
                        if let Some(task_len) = reserved_task {
                            ctx.state_mut(|s| {
                                s.flow_mut().reconcile_local_activity_bytes(task_len, 0)
                            });
                        }
                        if step.cancel.is_cancelled() {
                            return Err("CANCELLED");
                        }
                        let code = step.local_activity_error(ctx, e);
                        if default_bounded
                            && matches!(
                                code,
                                "TIMEOUT"
                                    | "CONNECT_TIMEOUT"
                                    | "CONNECT_TRANSPORT"
                                    | "CONNECT_TOOL_ERROR"
                                    | "TENANT_CONCURRENCY_LIMITED"
                                    | "CONNECTOR_RATE_LIMITED"
                            )
                        {
                            fallback_remote = true;
                            None
                        } else {
                            return Err(code);
                        }
                    }
                }
            } else {
                fallback_remote = true;
                None
            }
        } else {
            fallback_remote = true;
            None
        };
        let out = if let Some(out) = local_result {
            out
        } else {
            debug_assert!(fallback_remote);
            execute_ungoverned_remote(ctx, step, call, opts).await?
        };
        step.set_simulated(out.simulated);
        out.value
    } else {
        let out = execute_ungoverned_remote(ctx, step, call, opts).await?;
        step.set_simulated(out.simulated);
        out.value
    };
    Ok(Output::out(value))
}

async fn execute_ungoverned_remote(
    ctx: &WorkflowContext<impl State>,
    step: &mut Step<'_>,
    call: ToolCall,
    opts: ActivityOptions,
) -> StepResult<ToolCallOutput> {
    if ctx.patched(CONNECT_SIMULATED_META_V1_PATCH) {
        ctx.execute_activity(FlowActivities::invoke_tool_with_meta, call, opts)
            .await
            .map_err(|e| step.activity_error(ctx, e))
    } else {
        ctx.execute_activity(FlowActivities::invoke_tool, call, opts)
            .await
            .map(|value| ToolCallOutput {
                value,
                simulated: false,
            })
            .map_err(|e| step.activity_error(ctx, e))
    }
}

#[cfg(test)]
mod tests;
