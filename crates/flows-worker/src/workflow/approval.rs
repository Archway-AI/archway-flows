use std::{
    collections::{BTreeSet, VecDeque},
    time::Duration,
};

use crate::activities::{AgentWarrantPayload, CliRunWarrant as CliApprovedWarrant};
use flows_kernel::{
    canonical::canonicalize_json,
    expr::{eval_expr, extract_step_refs, parse_expr},
    ir::{Config, ExprOrString, NodeKind, NodeSpec},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use temporalio_sdk::{
    CancellableFuture, TimerOptions, TimerResult, WaitConditionOptions, WorkflowCancellationToken,
    WorkflowContext,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use super::{FlowRun, FlowRunInput, Output, State, Step, StepResult, template};
use crate::{
    activities::{
        APPROVAL_EXEC_LEASE_TTL_SEC, ActionState, ClaimApprovalExecutionInput, FlowActivities,
        Proposal, ProposalV2, ToolCall, Warrant,
    },
    ledger::{WarrantClaims, WarrantReference, warrant_reference},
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
        warrant: state.warrant,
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
    cli_payload_sha256: Option<String>,
}

impl Binding {
    fn resolve(input: &mut Value, extra: &Config, data: &Value, org: &str) -> StepResult<Self> {
        let input = input.as_object_mut().ok_or("INVALID_APPROVAL")?;
        let cli_payload_sha256 = cli_binding(input, extra, data, org)?;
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
            cli_payload_sha256,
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

fn cli_binding(
    input: &mut Config,
    extra: &Config,
    data: &Value,
    org: &str,
) -> StepResult<Option<String>> {
    let fields = ["runnerQueue", "binaryId", "args"];
    let has_command = fields
        .iter()
        .all(|key| input.contains_key(*key) || extra.contains_key(*key));
    let names = ["cliPayloadSha256", "governedCliPayloadSha256"];
    for key in names
        .into_iter()
        .chain(fields.into_iter().filter(|_| has_command))
    {
        if let Some(raw) = extra.get(key) {
            let value = template(raw, data).map_err(|_| MISMATCH)?;
            if input.get(key).is_some_and(|existing| existing != &value) {
                return Err(MISMATCH);
            }
            input.insert(key.to_owned(), value);
        }
    }
    let mut digest = None;
    if has_command {
        let queue = input["runnerQueue"].as_str().ok_or(MISMATCH)?;
        let binary = input["binaryId"].as_str().ok_or(MISMATCH)?;
        let args: Vec<String> =
            serde_json::from_value(input["args"].clone()).map_err(|_| MISMATCH)?;
        digest = Some(
            flows_runner_archd::cli_payload_sha256(org, queue, binary, &args)
                .map_err(|_| MISMATCH)?,
        );
    }
    for value in names.iter().filter_map(|name| input.get(*name)) {
        let explicit = value.as_str().ok_or(MISMATCH)?;
        if digest.as_deref().is_some_and(|bound| bound != explicit) {
            return Err(MISMATCH);
        }
        digest = Some(explicit.to_owned());
    }
    Ok(digest)
}

pub(super) struct ApprovedWarrant {
    risk: String,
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
    risk: &str,
) -> StepResult<ApprovedWarrant> {
    // Upgrade legacy activity results and signals before issuing any new commands.
    let reference = if raw.is_string() || raw.get("token").is_some() {
        warrant_reference(raw)
    } else {
        raw
    };
    let WarrantReference {
        claims,
        sha256: token,
    } = serde_json::from_value(reference).map_err(|_| "WARRANT_INVALID")?;
    if claims.org_id != org {
        return Err("WARRANT_ORG_MISMATCH");
    }
    if claims.action_id != action_id
        || claims.payload_sha256 != digest
        || !token.starts_with("sha256:")
    {
        return Err("WARRANT_INVALID");
    }
    Ok(ApprovedWarrant {
        risk: risk.to_owned(),
        token,
        claims,
        binding,
    })
}

impl FlowRun {
    fn consume_approval<T>(
        &mut self,
        reference: &ExprOrString,
        data: &Value,
        org_id: &str,
        bind: impl FnOnce(&ApprovedWarrant) -> StepResult<T>,
    ) -> StepResult<T> {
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
        if approved.claims.org_id != org_id {
            return Err("WARRANT_ORG_MISMATCH");
        }
        if self.consumed_approvals.contains(&id) {
            return Err("WARRANT_ALREADY_CONSUMED");
        }
        let warrant = bind(approved)?;
        self.consumed_approvals.insert(id);
        Ok(warrant)
    }

    pub(super) fn consume_for_agent(
        &mut self,
        reference: &ExprOrString,
        data: &Value,
        org_id: &str,
        allowed_tools: &[String],
    ) -> StepResult<(AgentWarrantPayload, Warrant)> {
        self.consume_approval(reference, data, org_id, |approved| {
            let tool = approved
                .binding
                .tool
                .as_ref()
                .filter(|tool| allowed_tools.contains(tool))
                .ok_or(MISMATCH)?;
            let claims = &approved.claims;
            let payload = AgentWarrantPayload {
                action_id: claims.action_id.clone(),
                org_id: org_id.into(),
                tool: tool.clone(),
                expires_at: claims.expires_at.clone(),
                warrant_token: approved.token.clone(),
            };
            let warrant = Warrant {
                token: approved.token.clone(),
                action_id: claims.action_id.clone(),
                warrant_id: claims.warrant_id.clone(),
                org_id: claims.org_id.clone(),
                payload_sha256: claims.payload_sha256.clone(),
            };
            Ok((payload, warrant))
        })
    }

    pub(super) fn consume_for_cli(
        &mut self,
        reference: &ExprOrString,
        data: &Value,
        org_id: &str,
        expected_cli_payload_sha256: &str,
    ) -> StepResult<CliApprovedWarrant> {
        self.consume_approval(reference, data, org_id, |approved| {
            if approved.risk != "high" {
                return Err("CLI_HIGH_RISK_REQUIRED");
            }
            if !approved
                .binding
                .cli_payload_sha256
                .as_deref()
                .is_some_and(|bound| {
                    bool::from(
                        bound
                            .as_bytes()
                            .ct_eq(expected_cli_payload_sha256.as_bytes()),
                    )
                })
            {
                return Err("CLI_WARRANT_PAYLOAD_MISMATCH");
            }
            let claims = &approved.claims;
            let expires_at_unix = OffsetDateTime::parse(&claims.expires_at, &Rfc3339)
                .map_err(|_| "WARRANT_INVALID")?
                .unix_timestamp()
                .try_into()
                .map_err(|_| "WARRANT_INVALID")?;
            Ok(CliApprovedWarrant {
                action_id: claims.action_id.clone(),
                warrant_id: claims.warrant_id.clone(),
                org_id: org_id.into(),
                risk: approved.risk.clone(),
                ledger_payload_sha256: claims.payload_sha256.clone(),
                cli_payload_sha256: expected_cli_payload_sha256.into(),
                warrant_token: approved.token.clone(),
                expires_at_unix,
            })
        })
    }

    pub(super) fn consume(
        &mut self,
        reference: &ExprOrString,
        data: &Value,
        call: &ToolCall,
    ) -> StepResult<Warrant> {
        self.consume_approval(reference, data, &call.org_id, |approved| {
            approved.binding.check(call)?;
            let claims = &approved.claims;
            Ok(Warrant {
                token: approved.token.clone(),
                action_id: claims.action_id.clone(),
                warrant_id: claims.warrant_id.clone(),
                org_id: claims.org_id.clone(),
                payload_sha256: claims.payload_sha256.clone(),
            })
        })
    }
}

const MAX_IDEMPOTENCY_KEY_BYTES: usize = 256;
const CUSTOM_KEY_DEFAULT_POLL_INTERVAL_SEC: u64 = 30;
const APPROVAL_EXEC_RETRY_WAIT_SEC: u64 = 5;
const MAX_APPROVAL_EXEC_LEASE_ROUNDS: usize = 15;

enum ActionOutcome {
    Signal(LedgerDecisionSignal),
    AlreadyExecuted {
        action_id: String,
        receipt_id: Option<String>,
    },
}

impl ActionOutcome {
    fn action_id(&self) -> &str {
        match self {
            Self::Signal(signal) => &signal.action_id,
            Self::AlreadyExecuted { action_id, .. } => action_id,
        }
    }
}

fn outcome_from_state(state: ActionState, custom_key_active: bool) -> StepResult<ActionOutcome> {
    if custom_key_active
        && matches!(
            state.status.as_str(),
            "succeeded" | "completed" | "executed"
        )
    {
        return Ok(ActionOutcome::AlreadyExecuted {
            action_id: state.action_id,
            receipt_id: state.receipt_id,
        });
    }
    from_state(state).map(ActionOutcome::Signal)
}

fn effective_poll_interval_sec(
    configured: Option<u64>,
    ttl: u64,
    custom_key_active: bool,
) -> Option<u64> {
    match configured.filter(|&n| n > 0 && n <= 604800) {
        Some(seconds) => Some(seconds),
        None if custom_key_active => Some(ttl.clamp(1, CUSTOM_KEY_DEFAULT_POLL_INTERVAL_SEC)),
        None => None,
    }
}

struct PollTarget<'a> {
    action_id: &'a str,
    digest: &'a str,
    ttl: u64,
    custom_key_active: bool,
}

async fn poll(
    ctx: &WorkflowContext<impl State>,
    target: PollTarget<'_>,
    run: &FlowRunInput,
    node: &NodeSpec,
    cancel: WorkflowCancellationToken,
) -> StepResult<ActionOutcome> {
    let Some(seconds) =
        effective_poll_interval_sec(run.poll_interval_sec, target.ttl, target.custom_key_active)
    else {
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
            .execute_activity(
                FlowActivities::poll_action,
                target.action_id.to_owned(),
                opts,
            )
            .await
            .map_err(|_| "LEDGER_POLL_FAILED")?;
        if state.payload_sha256 != target.digest {
            return Err("ACTION_MISMATCH");
        }
        if state.status != "pending_approval" {
            return outcome_from_state(state, target.custom_key_active);
        }
    }
}

fn resolve_idempotency_key(node: &NodeSpec, data: &Value) -> StepResult<Option<String>> {
    let Some(expr) = &node.idempotency_key else {
        return Ok(None);
    };
    let resolved = super::resolve(expr, data).map_err(|_| "INVALID_IDEMPOTENCY_KEY")?;
    let Some(key) = resolved.as_str() else {
        return Err("INVALID_IDEMPOTENCY_KEY");
    };
    if key.trim().is_empty()
        || key.len() > MAX_IDEMPOTENCY_KEY_BYTES
        || key.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("INVALID_IDEMPOTENCY_KEY");
    }
    Ok(Some(key.to_owned()))
}

enum ProposalRequest {
    Legacy(Proposal),
    CustomV2(ProposalV2),
}

fn build_proposal(
    run: &FlowRunInput,
    connect_profile_slug: &str,
    node: &NodeSpec,
    data: &Value,
    spec: Value,
    custom_key_active: bool,
) -> StepResult<ProposalRequest> {
    if !custom_key_active {
        return Ok(ProposalRequest::Legacy(Proposal {
            org_id: run.org_id.clone(),
            node_id: node.id.clone(),
            spec,
        }));
    }
    let idempotency_key = resolve_idempotency_key(node, data)?.ok_or("INVALID_IDEMPOTENCY_KEY")?;
    if run.flow_slug.trim().is_empty() || connect_profile_slug.trim().is_empty() {
        return Err("INVALID_IDEMPOTENCY_KEY");
    }
    Ok(ProposalRequest::CustomV2(ProposalV2 {
        org_id: run.org_id.clone(),
        flow_slug: run.flow_slug.clone(),
        connect_profile_slug: connect_profile_slug.to_owned(),
        node_id: node.id.clone(),
        idempotency_key,
        spec,
    }))
}

fn expired_signal(action_id: &str) -> LedgerDecisionSignal {
    LedgerDecisionSignal {
        org_id: None,
        action_id: action_id.to_owned(),
        decision: Decision::Expired,
        warrant: None,
        approver: None,
        receipt_id: None,
        reason: None,
    }
}

fn resolve_timed_out_poll(
    state: ActionState,
    digest: &str,
    custom_key_active: bool,
) -> StepResult<ActionOutcome> {
    if state.payload_sha256 != digest {
        return Err("ACTION_MISMATCH");
    }
    if state.status != "pending_approval" {
        return outcome_from_state(state, custom_key_active);
    }
    Ok(ActionOutcome::Signal(expired_signal(&state.action_id)))
}

fn already_executed_output(
    action_id: String,
    receipt_id: Option<String>,
    proposal_receipt: Option<String>,
    step_receipt_id: &mut Option<String>,
) -> Output {
    *step_receipt_id = receipt_id.or(proposal_receipt);
    Output {
        port: "approved".into(),
        value: json!({
            "decision": "approved",
            "actionId": action_id,
            "alreadyExecuted": true,
            "receiptId": *step_receipt_id
        }),
    }
}

enum LeaseStep {
    Owned(LedgerDecisionSignal),
    AlreadyExecuted {
        action_id: String,
        receipt_id: Option<String>,
    },
    Terminal(LedgerDecisionSignal),
}

enum LeaseError<E> {
    Claim(E),
    Code(&'static str),
}

async fn acquire_execution_lease<E, ClaimF, ClaimFut, SleepF, SleepFut, PollF, PollFut>(
    mut signal: LedgerDecisionSignal,
    digest: &str,
    max_rounds: usize,
    retry_wait: Duration,
    mut claim: ClaimF,
    mut sleep: SleepF,
    mut poll_ledger: PollF,
) -> Result<LeaseStep, LeaseError<E>>
where
    ClaimF: FnMut() -> ClaimFut,
    ClaimFut: std::future::Future<Output = Result<bool, E>>,
    SleepF: FnMut(Duration) -> SleepFut,
    SleepFut: std::future::Future<Output = StepResult<()>>,
    PollF: FnMut() -> PollFut,
    PollFut: std::future::Future<Output = StepResult<ActionState>>,
{
    for round in 0..max_rounds {
        if claim().await.map_err(LeaseError::Claim)? {
            return Ok(LeaseStep::Owned(signal));
        }
        if round + 1 == max_rounds {
            break;
        }
        sleep(retry_wait).await.map_err(LeaseError::Code)?;
        let state = poll_ledger().await.map_err(LeaseError::Code)?;
        if state.payload_sha256 != digest {
            return Err(LeaseError::Code("ACTION_MISMATCH"));
        }
        match outcome_from_state(state, true).map_err(LeaseError::Code)? {
            ActionOutcome::AlreadyExecuted {
                action_id,
                receipt_id,
            } => {
                return Ok(LeaseStep::AlreadyExecuted {
                    action_id,
                    receipt_id,
                });
            }
            ActionOutcome::Signal(refreshed) => {
                if !matches!(refreshed.decision, Decision::Approved) {
                    return Ok(LeaseStep::Terminal(refreshed));
                }
                let prior_warrant = signal.warrant;
                let prior_approver = signal.approver;
                let prior_receipt = signal.receipt_id;
                signal = refreshed;
                if signal.warrant.is_none() {
                    signal.warrant = prior_warrant;
                }
                if signal.approver.is_none() {
                    signal.approver = prior_approver;
                }
                if signal.receipt_id.is_none() {
                    signal.receipt_id = prior_receipt;
                }
            }
        }
    }
    Err(LeaseError::Code("ACTION_NOT_EXECUTABLE"))
}

enum WaitOutcome {
    Resolved(ActionOutcome),
    TimedOut,
}

async fn wait(
    ctx: &WorkflowContext<impl State>,
    action_id: &str,
    digest: &str,
    ttl: u64,
    node: &NodeSpec,
    step: &Step<'_>,
    custom_key_active: bool,
) -> StepResult<ActionOutcome> {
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
        ready = ctx.wait_condition_with_options(|s| s.flow().inboxes.get(step.id).is_some_and(Inbox::ready), options) => {
            expiry.cancel();
            ready.map_err(|_| "CANCELLED").and_then(|()|
                ctx.state_mut(|s| s.flow_mut().inboxes.get_mut(step.id).and_then(Inbox::take)).ok_or("ACTION_MISMATCH"))
                .map(|signal| WaitOutcome::Resolved(ActionOutcome::Signal(signal)))
        }
        elapsed = &mut expiry => match elapsed {
            TimerResult::Cancelled => Err("CANCELLED"),
            TimerResult::Fired => Ok(WaitOutcome::TimedOut),
        },
        polled = poll(
            ctx,
            PollTarget {
                action_id,
                digest,
                ttl,
                custom_key_active,
            },
            step.run,
            node,
            cancel.clone(),
        ) => {
            expiry.cancel();
            polled.map(WaitOutcome::Resolved)
        }
    };
    cancel.cancel();
    match result? {
        WaitOutcome::Resolved(outcome) => Ok(outcome),
        WaitOutcome::TimedOut => {
            if custom_key_active {
                let mut opts = step.run.options(Some(node));
                opts.cancellation_token = Some(step.cancel.clone());
                let state = ctx
                    .execute_activity(FlowActivities::poll_action, action_id.to_owned(), opts)
                    .await
                    .map_err(|_| "LEDGER_POLL_FAILED")?;
                return resolve_timed_out_poll(state, digest, custom_key_active);
            }
            Ok(ActionOutcome::Signal(expired_signal(action_id)))
        }
    }
}

pub(super) async fn decide(
    ctx: &WorkflowContext<impl State>,
    node: &NodeSpec,
    data: &Value,
    step: &mut Step<'_>,
    connect_profile_slug: &str,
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
    let approval_patched = ctx.state(|s| s.flow().approval_idempotency_v1);
    let custom_key_active = node.idempotency_key.is_some() && approval_patched;
    let mut input = match input {
        Some(value) => template(value, data)?,
        None => json!({}),
    };
    let binding = Binding::resolve(&mut input, extra, data, &step.run.org_id)?;
    let risk = risk.as_deref().unwrap_or("standard");
    let mut spec = json!({
        "action": ledger_action.as_ref().ok_or("INVALID_APPROVAL")?,
        "target": template(target.as_ref().ok_or("INVALID_APPROVAL")?, data)?,
        "input": input, "requireApproval": true, "expiresInSeconds": ttl,
        "risk": risk, "runId": step.run.run_record_id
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
    let proposal = build_proposal(
        step.run,
        connect_profile_slug,
        node,
        data,
        spec.clone(),
        custom_key_active,
    )?;
    step.input = spec;
    ctx.state_mut(|s| {
        s.flow_mut()
            .inboxes
            .entry(node.id.clone())
            .or_default()
            .phase = Phase::Proposing(VecDeque::new())
    });
    let mut options = step.run.options(Some(node));
    options.cancellation_token = Some(step.cancel.clone());
    let action = match proposal {
        ProposalRequest::Legacy(legacy) => ctx
            .execute_activity(FlowActivities::propose_action, legacy, options.clone())
            .await
            .map_err(|e| step.activity_error(e))?,
        ProposalRequest::CustomV2(custom) => ctx
            .execute_activity(FlowActivities::propose_action_v2, custom, options.clone())
            .await
            .map_err(|e| step.activity_error(e))?,
    };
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
    let outcome = if action.status == "pending_approval" {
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
        wait(
            ctx,
            &action.action_id,
            &digest,
            ttl,
            node,
            step,
            custom_key_active,
        )
        .await?
    } else {
        outcome_from_state(action, custom_key_active)?
    };
    ctx.state_mut(|s| {
        s.flow_mut()
            .inboxes
            .entry(node.id.clone())
            .or_default()
            .finish(outcome.action_id())
    });
    let mut signal = match outcome {
        ActionOutcome::AlreadyExecuted {
            action_id,
            receipt_id,
        } => {
            return Ok(already_executed_output(
                action_id,
                receipt_id,
                proposal_receipt,
                &mut step.receipt_id,
            ));
        }
        ActionOutcome::Signal(signal) => signal,
    };
    if custom_key_active && matches!(signal.decision, Decision::Approved) {
        let claim_input = ClaimApprovalExecutionInput {
            org_id: step.run.org_id.clone(),
            action_id: signal.action_id.clone(),
            ttl_sec: APPROVAL_EXEC_LEASE_TTL_SEC,
        };
        let poll_id = signal.action_id.clone();
        let cancel = step.cancel.clone();
        let act_opts = options.clone();
        let lease_step = acquire_execution_lease(
            signal,
            &digest,
            MAX_APPROVAL_EXEC_LEASE_ROUNDS,
            Duration::from_secs(APPROVAL_EXEC_RETRY_WAIT_SEC),
            || {
                let input = claim_input.clone();
                let opts = act_opts.clone();
                async move {
                    ctx.execute_activity(FlowActivities::claim_approval_execution, input, opts)
                        .await
                        .map(|out| out.claimed)
                }
            },
            |delay| {
                let token = cancel.clone();
                async move {
                    let timer = TimerOptions::builder(delay)
                        .cancellation_token(token)
                        .build();
                    if ctx.timer(timer).await == TimerResult::Cancelled {
                        return Err("CANCELLED");
                    }
                    Ok(())
                }
            },
            || {
                let id = poll_id.clone();
                let opts = act_opts.clone();
                async move {
                    ctx.execute_activity(FlowActivities::poll_action, id, opts)
                        .await
                        .map_err(|_| "LEDGER_POLL_FAILED")
                }
            },
        )
        .await
        .map_err(|err| match err {
            LeaseError::Claim(e) => step.activity_error(e),
            LeaseError::Code(code) => code,
        })?;
        match lease_step {
            LeaseStep::Owned(owned) => signal = owned,
            LeaseStep::Terminal(terminal) => signal = terminal,
            LeaseStep::AlreadyExecuted {
                action_id,
                receipt_id,
            } => {
                return Ok(already_executed_output(
                    action_id,
                    receipt_id,
                    proposal_receipt,
                    &mut step.receipt_id,
                ));
            }
        }
    }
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
        match outcome_from_state(refreshed, custom_key_active)? {
            ActionOutcome::AlreadyExecuted {
                action_id,
                receipt_id,
            } => {
                return Ok(already_executed_output(
                    action_id,
                    receipt_id,
                    proposal_receipt,
                    &mut step.receipt_id,
                ));
            }
            ActionOutcome::Signal(refreshed_signal) => {
                signal = refreshed_signal;
            }
        }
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
        let approved = normalize(
            raw,
            &step.run.org_id,
            &signal.action_id,
            &digest,
            binding,
            risk,
        )?;
        let fields = value.as_object_mut().ok_or("INVALID_APPROVAL")?;
        fields.insert("warrant".into(), json!(approved.claims));
        if custom_key_active {
            fields.insert("alreadyExecuted".into(), Value::Bool(false));
        }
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
