use std::sync::Arc;

use flows_kernel::canonical::canonical_digest;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_common::error::ApplicationFailure;
use temporalio_macros::activities;
use temporalio_sdk::activities::{ActivityContext, ActivityError};

use crate::{
    connect::{ConnectClient, ConnectError},
    control_plane::ControlPlaneClient,
    ledger::{ActionLedgerClient, ActionSnapshot, LedgerError},
};

pub struct FlowActivities {
    pub connect: ConnectClient,
    pub ledger: ActionLedgerClient,
    pub control_plane: ControlPlaneClient,
}

#[derive(Serialize, Deserialize)]
pub struct ToolCall {
    pub tool: String,
    pub schema_hash: String,
    pub args: Value,
    pub idempotency_key: Option<String>,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Warrant {
    pub token: String,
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
    pub warrant: Option<String>,
    pub approval_url: String,
    pub receipt_id: Option<String>,
}

impl ActionState {
    fn from_snapshot(
        action: ActionSnapshot,
        warrant: Option<String>,
        receipt_id: Option<String>,
    ) -> Self {
        Self {
            status: action.status,
            action_id: action.id,
            payload_sha256: action.payload_sha256,
            warrant,
            approval_url: action.approval_url,
            receipt_id,
        }
    }
}

#[derive(Serialize, Deserialize)]
pub struct StepRecord {
    pub org_id: String,
    pub run_id: String,
    pub body: Value,
}

fn failure(code: &'static str, permanent: bool) -> ActivityError {
    ApplicationFailure::builder(code)
        .type_name(code.to_owned())
        .non_retryable(permanent)
        .build()
        .into()
}

fn connect_error(error: ConnectError) -> ActivityError {
    failure(error.code(), error.is_provably_pre_send())
}

fn ledger_error(error: LedgerError) -> ActivityError {
    let retryable = match error {
        LedgerError::Http(_) => true,
        LedgerError::Refused(status) => status.is_server_error() || status == 429,
        _ => false,
    };
    failure("LEDGER_ERROR", !retryable)
}

async fn verify(ledger: &ActionLedgerClient, warrant: &Warrant) -> Result<(), ActivityError> {
    let verified = ledger
        .verify_warrant(&warrant.token)
        .await
        .map_err(|_| failure("WARRANT_INVALID", true))?;
    if verified.action_id != warrant.action_id
        || verified.warrant_id != warrant.warrant_id
        || verified.payload_sha256 != warrant.payload_sha256
    {
        return Err(failure("WARRANT_INVALID", true));
    }
    Ok(())
}

#[activities]
impl FlowActivities {
    #[activity(name = "connect.invoke_tool")]
    pub async fn invoke_tool(
        self: Arc<Self>,
        _ctx: ActivityContext,
        call: ToolCall,
    ) -> Result<Value, ActivityError> {
        self.connect
            .prepare(
                &call.tool,
                &call.schema_hash,
                call.args,
                call.idempotency_key.as_deref(),
            )
            .await
            .map_err(connect_error)?
            .invoke()
            .await
            .map_err(connect_error)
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
        Ok(ActionState::from_snapshot(
            res.action,
            res.warrant,
            Some(res.receipt.id),
        ))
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
        Ok(ActionState::from_snapshot(
            res.action,
            res.warrant,
            receipt_id,
        ))
    }

    #[activity(name = "ledger.execute_governed_tool")]
    pub async fn execute_governed_tool(
        self: Arc<Self>,
        _ctx: ActivityContext,
        input: GovernedCall,
    ) -> Result<GovernedResult, ActivityError> {
        let GovernedCall { call, warrant } = input;
        // Reject before discovery, then recheck after network I/O in case authority changed.
        verify(&self.ledger, &warrant).await?;
        let result = match self
            .connect
            .prepare(
                &call.tool,
                &call.schema_hash,
                call.args,
                Some(&warrant.action_id),
            )
            .await
        {
            Ok(prepared) => {
                verify(&self.ledger, &warrant).await?;
                prepared.invoke().await
            }
            Err(error) => Err(error),
        };
        let outcome = match &result {
            Ok(_) => "succeeded",
            Err(e) if e.is_provably_pre_send() => "failed",
            Err(_) => "unknown",
        };
        let mut body = json!({"warrant": warrant.token, "outcome": outcome});
        if let Err(e) = &result {
            body["errorCode"] = e.code().into();
        }
        let completion = self
            .ledger
            .complete(&warrant.action_id, &body)
            .await
            .map_err(|_| failure("LEDGER_COMPLETION_UNCONFIRMED", true))?;
        let expected_status = if outcome == "unknown" {
            "outcome_unknown"
        } else {
            outcome
        };
        if completion.action.id != warrant.action_id
            || completion.action.status != expected_status
            || completion.receipt.action_id.as_ref() != Some(&warrant.action_id)
            || completion.receipt.org_id != completion.action.org_id
            || completion.action.payload_sha256 != warrant.payload_sha256
        {
            return Err(failure("ACTION_MISMATCH", true));
        }
        let receipt_id = completion.receipt.id;
        match result {
            Ok(output) => Ok(GovernedResult {
                output,
                action_id: warrant.action_id,
                receipt_id,
            }),
            Err(error) => Err(ApplicationFailure::builder(error.code())
                .type_name(error.code().to_owned())
                .non_retryable(true)
                .details(receipt_id)
                .build()
                .into()),
        }
    }

    #[activity(name = "control_plane.record_step")]
    pub async fn record_step(
        self: Arc<Self>,
        _ctx: ActivityContext,
        step: StepRecord,
    ) -> Result<(), ActivityError> {
        self.control_plane
            .record_step(&step.org_id, &step.run_id, step.body)
            .await
            .map_err(|_| failure("STEP_RECORD_FAILED", false))
    }
}
