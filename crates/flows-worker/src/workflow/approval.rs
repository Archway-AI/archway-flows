use std::{
    collections::{BTreeSet, VecDeque},
    time::Duration,
};

use flows_kernel::{
    canonical::canonicalize_json,
    expr::{eval_expr, extract_step_refs, parse_expr},
    ir::{Config, ExprOrString, NodeKind, NodeSpec},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_sdk::{
    CancellableFuture, TimerOptions, TimerResult, WaitConditionOptions, WorkflowCancellationToken,
    WorkflowContext,
};

use super::{FlowRun, FlowRunInput, Output, State, Step, StepResult, template};
use crate::{
    activities::{ActionState, FlowActivities, Proposal, ToolCall, Warrant},
    ledger::{WarrantClaims, decode_unverified_claims},
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Approved,
    Rejected,
    Cancelled,
    Expired,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct LedgerDecisionSignal {
    #[serde(default, alias = "orgId")]
    pub org_id: Option<String>,
    #[serde(alias = "actionId")]
    pub action_id: String,
    pub decision: Decision,
    pub warrant: Option<Value>,
    pub approver: Option<Value>,
    #[serde(alias = "receiptId")]
    pub receipt_id: Option<String>,
    pub reason: Option<String>,
}

const MAX_EARLY_SIGNALS: usize = 64;

#[derive(Default)]
pub(super) struct Inbox {
    phase: Phase,
    decided: BTreeSet<String>,
}

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    Proposing(VecDeque<LedgerDecisionSignal>),
    Waiting {
        id: String,
        decision: Option<LedgerDecisionSignal>,
    },
}

impl Inbox {
    pub(super) fn receive(&mut self, org: &str, signal: LedgerDecisionSignal) {
        if signal.org_id.as_deref().is_some_and(|id| id != org)
            || self.decided.contains(&signal.action_id)
        {
            return;
        }
        match &mut self.phase {
            Phase::Proposing(early) => {
                if early.iter().any(|s| s.action_id == signal.action_id) {
                    return;
                }
                if early.len() == MAX_EARLY_SIGNALS {
                    early.pop_front();
                }
                early.push_back(signal);
            }
            Phase::Waiting { id, decision } if *id == signal.action_id => {
                decision.get_or_insert(signal);
            }
            _ => {}
        }
    }

    fn wait_for(&mut self, action_id: &str) {
        let decision = match std::mem::take(&mut self.phase) {
            Phase::Proposing(early) => early.into_iter().find(|s| s.action_id == action_id),
            _ => None,
        };
        self.phase = Phase::Waiting {
            id: action_id.to_owned(),
            decision,
        };
    }

    fn ready(&self) -> bool {
        matches!(
            self.phase,
            Phase::Waiting {
                decision: Some(_),
                ..
            }
        )
    }

    fn take(&mut self) -> Option<LedgerDecisionSignal> {
        match std::mem::take(&mut self.phase) {
            Phase::Waiting { decision, .. } => decision,
            _ => None,
        }
    }

    fn finish(&mut self, action_id: &str) {
        self.phase = Phase::Idle;
        self.decided.insert(action_id.to_owned());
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
        org_id: None,
        action_id: state.action_id,
        decision,
        warrant: state.warrant.map(Value::String),
        approver: None,
        receipt_id: state.receipt_id,
        reason: None,
    })
}

const MISMATCH: &str = "WARRANT_BINDING_MISMATCH";

#[derive(Default)]
struct Binding {
    tool: Option<String>,
    schema_hash: Option<String>,
    args: Option<String>,
}

impl Binding {
    fn resolve(input: &mut Value, extra: &Config, data: &Value) -> StepResult<Self> {
        let input = input.as_object_mut().ok_or("INVALID_APPROVAL")?;
        let mut field = |name: &str, aliases: &[&str]| -> StepResult<Option<String>> {
            let rendered = extra
                .get(name)
                .map(|v| template(v, data))
                .transpose()
                .map_err(|_| MISMATCH)?;
            let values = aliases
                .iter()
                .filter_map(|key| input.get(*key))
                .chain(input.get(name))
                .chain(rendered.as_ref());
            let mut expected = None;
            for value in values {
                let actual = if name == "governedArgs" {
                    canonicalize_json(value).map_err(|_| MISMATCH)?
                } else {
                    value.as_str().ok_or(MISMATCH)?.to_owned()
                };
                if expected.as_ref().is_some_and(|prior| prior != &actual) {
                    return Err(MISMATCH);
                }
                expected = Some(actual);
            }
            // Include top-level restrictions in the payload the ledger digests.
            if let Some(value) = rendered {
                input.insert(name.into(), value);
            }
            Ok(expected)
        };
        Ok(Self {
            tool: field("governedTool", &["tool", "_governed_tool"])?,
            schema_hash: field(
                "governedSchemaHash",
                &["schemaHash", "_governed_schema_hash"],
            )?,
            args: field("governedArgs", &["_governed_args"])?,
        })
    }

    fn check(&self, call: &ToolCall) -> StepResult<()> {
        if self.tool.as_ref() != Some(&call.tool)
            || self.schema_hash.as_ref() != Some(&call.schema_hash)
            || self.args.as_ref() != Some(&canonicalize_json(&call.args).map_err(|_| MISMATCH)?)
        {
            return Err(MISMATCH);
        }
        Ok(())
    }
}

pub(super) struct ApprovedWarrant {
    token: String,
    claims: WarrantClaims,
    binding: Binding,
}

fn normalize(
    raw: Value,
    org: &str,
    action_id: &str,
    digest: &str,
    binding: Binding,
) -> StepResult<ApprovedWarrant> {
    let token = raw
        .as_str()
        .or_else(|| raw.get("token").and_then(Value::as_str))
        .ok_or("WARRANT_INVALID")?;
    let claims = decode_unverified_claims(token).map_err(|_| "WARRANT_INVALID")?;
    if claims.org_id != org || raw.get("orgId").is_some_and(|id| id != org) {
        return Err("WARRANT_ORG_MISMATCH");
    }
    if claims.action_id != action_id || claims.payload_sha256 != digest {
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
    Ok(ApprovedWarrant {
        token: token.to_owned(),
        claims,
        binding,
    })
}

impl FlowRun {
    pub(super) fn consume(
        &mut self,
        reference: &ExprOrString,
        data: &Value,
        call: &ToolCall,
    ) -> StepResult<Warrant> {
        let ExprOrString::Expr(source) = reference else {
            return Err("WARRANT_INVALID");
        };
        let expr = parse_expr(&source.source).map_err(|_| "INVALID_EXPRESSION")?;
        let public = eval_expr(&expr, data).map_err(|_| "INVALID_EXPRESSION")?;
        let (id, approved) = extract_step_refs(&expr)
            .into_iter()
            .filter_map(|id| self.approvals.get(&id).map(|a| (id, a)))
            .find(|(_, a)| public == json!(a.claims))
            .ok_or("WARRANT_INVALID")?;
        let claims = &approved.claims;
        if claims.org_id != call.org_id {
            return Err("WARRANT_ORG_MISMATCH");
        }
        if self.consumed_approvals.contains(&id) {
            return Err("WARRANT_ALREADY_CONSUMED");
        }
        approved.binding.check(call)?;
        self.consumed_approvals.insert(id);
        Ok(Warrant {
            token: approved.token.clone(),
            action_id: claims.action_id.clone(),
            warrant_id: claims.warrant_id.clone(),
            org_id: claims.org_id.clone(),
            payload_sha256: claims.payload_sha256.clone(),
        })
    }
}

async fn poll(
    ctx: &WorkflowContext<impl State>,
    action_id: &str,
    digest: &str,
    run: &FlowRunInput,
    node: &NodeSpec,
    cancel: WorkflowCancellationToken,
) -> StepResult<LedgerDecisionSignal> {
    let Some(seconds) = run.poll_interval_sec.filter(|&n| n > 0 && n <= 604800) else {
        return std::future::pending().await;
    };
    loop {
        let timer = TimerOptions::builder(Duration::from_secs(seconds))
            .cancellation_token(cancel.clone())
            .build();
        if ctx.timer(timer).await == TimerResult::Cancelled {
            return Err("CANCELLED");
        }
        let mut opts = run.options(Some(node));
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
    ctx: &WorkflowContext<impl State>,
    action_id: &str,
    digest: &str,
    ttl: u64,
    node: &NodeSpec,
    step: &Step<'_>,
) -> StepResult<LedgerDecisionSignal> {
    let expiry = ctx.timer(
        TimerOptions::builder(Duration::from_secs(ttl))
            .cancellation_token(step.cancel.clone())
            .build(),
    );
    tokio::pin!(expiry);
    let cancel = step.cancel.child_token();
    let options = WaitConditionOptions::builder()
        .cancellation_token(cancel.clone())
        .build();
    let result = tokio::select! {
        biased;
        ready = ctx.wait_condition_with_options(|s| s.flow().inboxes.get(step.id).is_some_and(Inbox::ready),options) => {
            expiry.cancel();
            ready.map_err(|_| "CANCELLED").and_then(|()|
                ctx.state_mut(|s| s.flow_mut().inboxes.get_mut(step.id).and_then(Inbox::take)).ok_or("ACTION_MISMATCH"))
        }
        elapsed = &mut expiry => match elapsed {
            TimerResult::Cancelled => Err("CANCELLED"),
            TimerResult::Fired => Ok(LedgerDecisionSignal {
                org_id: None, action_id: action_id.to_owned(), decision: Decision::Expired, warrant: None,
                approver: None, receipt_id: None, reason: None,
            }),
        },
        polled = poll(ctx, action_id, digest, step.run, node, cancel.clone()) => {
            expiry.cancel();
            polled
        }
    };
    cancel.cancel();
    result
}

pub(super) async fn decide(
    ctx: &WorkflowContext<impl State>,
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
        extra,
    } = &node.kind
    else {
        return Err("INVALID_APPROVAL");
    };
    let ttl = expires_in_sec.unwrap_or(86400);
    if ttl == 0 || ttl > 604800 {
        return Err("INVALID_EXPIRY");
    }
    let mut input = match input {
        Some(value) => template(value, data)?,
        None => json!({}),
    };
    let binding = Binding::resolve(&mut input, extra, data)?;
    let mut spec = json!({
        "action": ledger_action.as_ref().ok_or("INVALID_APPROVAL")?,
        "target": template(target.as_ref().ok_or("INVALID_APPROVAL")?, data)?,
        "input": input, "requireApproval": true, "expiresInSeconds": ttl,
        "risk": risk.as_deref().unwrap_or("standard"), "runId": step.run.run_record_id
    });
    for (name, value) in [
        ("subject", subject),
        ("amountCents", amount_cents),
        ("currency", currency),
    ] {
        if let Some(value) = value {
            spec.as_object_mut()
                .ok_or("INVALID_APPROVAL")?
                .insert(name.into(), template(value, data)?);
        }
    }
    step.input = spec.clone();
    let proposal = Proposal {
        org_id: step.run.org_id.clone(),
        node_id: node.id.clone(),
        spec,
    };
    ctx.state_mut(|s| {
        s.flow_mut()
            .inboxes
            .entry(node.id.clone())
            .or_default()
            .phase = Phase::Proposing(VecDeque::new())
    });
    let mut options = step.run.options(Some(node));
    options.cancellation_token = Some(step.cancel.clone());
    let action = ctx
        .execute_activity(FlowActivities::propose_action, proposal, options.clone())
        .await
        .map_err(|e| step.activity_error(e))?;
    if ctx.state(|s| {
        s.flow()
            .inboxes
            .values()
            .any(|inbox| inbox.decided.contains(&action.action_id))
    }) {
        return Err("WARRANT_ALREADY_CONSUMED");
    }
    step.action_id = Some(action.action_id.clone());
    let digest = action.payload_sha256.clone();
    let proposal_receipt = action.receipt_id.clone();
    let mut signal = if action.status == "pending_approval" {
        ctx.state_mut(|s| {
            s.flow_mut()
                .inboxes
                .entry(node.id.clone())
                .or_default()
                .wait_for(&action.action_id)
        });
        let pending = json!({"actionId": action.action_id, "approvalUrl": action.approval_url, "receiptId":action.receipt_id});
        step.record(ctx, "waiting_approval", "waiting_approval", &pending, None)
            .await
            .map_err(|_| "STEP_RECORD_FAILED")?;
        wait(ctx, &action.action_id, &digest, ttl, node, step).await?
    } else {
        from_state(action)?
    };
    ctx.state_mut(|s| {
        s.flow_mut()
            .inboxes
            .entry(node.id.clone())
            .or_default()
            .finish(&signal.action_id)
    });
    if matches!(signal.decision, Decision::Approved) && signal.warrant.is_none() {
        let refreshed = ctx
            .execute_activity(
                FlowActivities::poll_action,
                signal.action_id.clone(),
                options,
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
        let approved = normalize(raw, &step.run.org_id, &signal.action_id, &digest, binding)?;
        value
            .as_object_mut()
            .ok_or("INVALID_APPROVAL")?
            .insert("warrant".into(), json!(approved.claims));
        ctx.state_mut(|s| {
            s.flow_mut().approvals.insert(node.id.clone(), approved);
        });
    }
    Ok(Output {
        port: port.into(),
        value,
    })
}

#[cfg(test)]
mod tests;
