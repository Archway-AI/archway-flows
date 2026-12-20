use std::{collections::BTreeMap, time::Duration};

use flows_kernel::ir::{NodeKind, NodeSpec};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_sdk::{CancellableFuture, TimerOptions, TimerResult, WorkflowCancellationToken};

use super::{Context, Output, Step, StepResult, options, template};
use crate::{
    activities::{ActionState, FlowActivities, Proposal, Warrant},
    ledger::decode_unverified_claims,
};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Approved,
    Rejected,
    Cancelled,
    Expired,
}

#[derive(Serialize, Deserialize)]
pub struct LedgerDecisionSignal {
    #[serde(alias = "actionId")]
    pub action_id: String,
    pub decision: Decision,
    pub warrant: Option<Value>,
    pub approver: Option<Value>,
    #[serde(alias = "receiptId")]
    pub receipt_id: Option<String>,
    pub reason: Option<String>,
}

// A decision may arrive before the proposal activity returns its action ID.
#[derive(Default)]
pub(super) enum Inbox {
    #[default]
    Idle,
    Proposing(BTreeMap<String, LedgerDecisionSignal>),
    Waiting {
        id: String,
        decision: Option<LedgerDecisionSignal>,
    },
}

impl Inbox {
    pub(super) fn receive(&mut self, signal: LedgerDecisionSignal) {
        match self {
            Self::Proposing(early) => {
                early.entry(signal.action_id.clone()).or_insert(signal);
            }
            Self::Waiting { id, decision } if *id == signal.action_id => {
                decision.get_or_insert(signal);
            }
            _ => {}
        }
    }

    fn wait_for(&mut self, action_id: &str) {
        let decision = match self {
            Self::Proposing(early) => early.remove(action_id),
            _ => None,
        };
        *self = Self::Waiting {
            id: action_id.to_owned(),
            decision,
        };
    }

    fn ready(&self) -> bool {
        matches!(
            self,
            Self::Waiting {
                decision: Some(_),
                ..
            }
        )
    }

    fn take(&mut self) -> Option<LedgerDecisionSignal> {
        match std::mem::take(self) {
            Self::Waiting { decision, .. } => decision,
            _ => None,
        }
    }
}

fn from_state(state: ActionState) -> StepResult<LedgerDecisionSignal> {
    let decision = match state.status.as_str() {
        "approved" => Decision::Approved,
        "rejected" | "denied" => Decision::Rejected,
        "expired" => Decision::Expired,
        "cancelled" => Decision::Cancelled,
        _ => return Err("ACTION_NOT_EXECUTABLE"),
    };
    Ok(LedgerDecisionSignal {
        action_id: state.action_id,
        decision,
        warrant: state.warrant.map(Value::String),
        approver: None,
        receipt_id: state.receipt_id,
        reason: None,
    })
}

fn normalize(raw: Value, org: &str, action_id: &str, digest: &str) -> StepResult<Warrant> {
    let token = raw
        .as_str()
        .or_else(|| raw["token"].as_str())
        .ok_or("WARRANT_INVALID")?;
    let claims = decode_unverified_claims(token).map_err(|_| "WARRANT_INVALID")?;
    if claims.action_id != action_id || claims.org_id != org || claims.payload_sha256 != digest {
        return Err("WARRANT_INVALID");
    }
    for (key, expected) in [
        ("actionId", action_id),
        ("warrantId", &claims.warrant_id),
        ("payloadSha256", digest),
    ] {
        if raw.get(key).is_some_and(|s| s != expected) {
            return Err("WARRANT_INVALID");
        }
    }
    Ok(Warrant {
        token: token.to_owned(),
        action_id: claims.action_id,
        warrant_id: claims.warrant_id,
        payload_sha256: claims.payload_sha256,
    })
}

async fn poll(
    ctx: &Context,
    action_id: &str,
    digest: &str,
    interval: Option<u64>,
    cancel: WorkflowCancellationToken,
) -> StepResult<LedgerDecisionSignal> {
    let Some(seconds) = interval.filter(|&n| n > 0 && n <= 604800) else {
        return std::future::pending().await;
    };
    loop {
        let timer = TimerOptions::builder(Duration::from_secs(seconds))
            .cancellation_token(cancel.clone())
            .build();
        if ctx.timer(timer).await == TimerResult::Cancelled {
            return Err("CANCELLED");
        }
        let mut opts = options(None, false);
        opts.cancellation_token = Some(cancel.clone());
        let state = ctx
            .execute_activity(FlowActivities::poll_action, action_id.to_owned(), opts)
            .await
            .map_err(|_| "LEDGER_POLL_FAILED")?;
        if state.payload_sha256 != digest {
            return Err("ACTION_MISMATCH");
        }
        if state.status != "pending_approval" {
            return from_state(state);
        }
    }
}

async fn wait(
    ctx: &Context,
    action_id: &str,
    digest: &str,
    ttl: u64,
    interval: Option<u64>,
) -> StepResult<LedgerDecisionSignal> {
    let expiry = ctx.timer(Duration::from_secs(ttl));
    tokio::pin!(expiry);
    let cancel = ctx.cancellation_token().child_token();
    let result = tokio::select! {
        biased;
        ready = ctx.wait_condition(|s| s.approval.ready()) => {
            expiry.cancel();
            ready.map_err(|_| "CANCELLED").and_then(|()|
                ctx.state_mut(|s| s.approval.take()).ok_or("ACTION_MISMATCH"))
        }
        elapsed = &mut expiry => match elapsed {
            TimerResult::Cancelled => Err("CANCELLED"),
            TimerResult::Fired => Ok(LedgerDecisionSignal {
                action_id: action_id.to_owned(), decision: Decision::Expired, warrant: None,
                approver: None, receipt_id: None, reason: None,
            }),
        },
        polled = poll(ctx, action_id, digest, interval, cancel.clone()) => {
            expiry.cancel();
            polled
        }
    };
    cancel.cancel();
    ctx.state_mut(|s| s.approval = Inbox::Idle);
    result
}

pub(super) async fn decide(
    ctx: &Context,
    node: &NodeSpec,
    data: &Value,
    step: &mut Step<'_>,
) -> StepResult<Output> {
    let NodeKind::Approval {
        ledger_action,
        risk,
        target,
        subject,
        amount_cents,
        currency,
        input,
        expires_in_sec,
        ..
    } = &node.kind
    else {
        return Err("INVALID_APPROVAL");
    };
    let ttl = expires_in_sec.unwrap_or(86400);
    if ttl == 0 || ttl > 604800 {
        return Err("INVALID_EXPIRY");
    }
    let mut spec = json!({
        "action": ledger_action.as_ref().ok_or("INVALID_APPROVAL")?,
        "target": template(target.as_ref().ok_or("INVALID_APPROVAL")?, data)?,
        "input": {}, "requireApproval": true, "expiresInSeconds": ttl.max(30),
        "risk": risk.as_deref().unwrap_or("standard"), "runId": step.run.run_record_id
    });
    for (name, value) in [
        ("subject", subject),
        ("amountCents", amount_cents),
        ("currency", currency),
        ("input", input),
    ] {
        if let Some(value) = value {
            spec[name] = template(value, data)?;
        }
    }
    step.input = spec.clone();
    let proposal = Proposal {
        org_id: step.run.org_id.clone(),
        node_id: node.id.clone(),
        spec,
    };
    ctx.state_mut(|s| s.approval = Inbox::Proposing(BTreeMap::new()));
    let action = ctx
        .execute_activity(
            FlowActivities::propose_action,
            proposal,
            options(None, false),
        )
        .await
        .map_err(|e| step.activity_error(e))?;
    step.action_id = Some(action.action_id.clone());
    let digest = action.payload_sha256.clone();
    let proposal_receipt = action.receipt_id.clone();
    let mut signal = if action.status == "pending_approval" {
        ctx.state_mut(|s| s.approval.wait_for(&action.action_id));
        let pending = json!({"actionId": action.action_id, "approvalUrl": action.approval_url, "receiptId":action.receipt_id});
        step.record(ctx, "waiting_approval", "waiting_approval", &pending, None)
            .await
            .map_err(|_| "STEP_RECORD_FAILED")?;
        wait(
            ctx,
            &action.action_id,
            &digest,
            ttl,
            step.run.poll_interval_sec,
        )
        .await?
    } else {
        ctx.state_mut(|s| s.approval = Inbox::Idle);
        from_state(action)?
    };
    if matches!(signal.decision, Decision::Approved) && signal.warrant.is_none() {
        let refreshed = ctx
            .execute_activity(
                FlowActivities::poll_action,
                signal.action_id.clone(),
                options(None, false),
            )
            .await
            .map_err(|e| step.activity_error(e))?;
        if refreshed.payload_sha256 != digest {
            return Err("ACTION_MISMATCH");
        }
        signal = from_state(refreshed)?;
    }
    step.receipt_id = signal.receipt_id.or(proposal_receipt);
    let port = match signal.decision {
        Decision::Approved => "approved",
        Decision::Rejected => "rejected",
        Decision::Expired => "expired",
        Decision::Cancelled => return Err("CANCELLED"),
    };
    let mut value =
        json!({"decision":port, "actionId":signal.action_id, "receiptId":step.receipt_id});
    if matches!(signal.decision, Decision::Approved) {
        let raw = signal.warrant.ok_or("WARRANT_INVALID")?;
        value["warrant"] = json!(normalize(
            raw,
            &step.run.org_id,
            &signal.action_id,
            &digest
        )?);
    }
    Ok(Output { port, value })
}
