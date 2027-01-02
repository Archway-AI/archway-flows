use std::{
    collections::{BTreeSet, VecDeque},
    time::Duration,
};

use crate::activities::{
    AgentLoopWarrantPayload, AgentWarrantPayload, CliRunWarrant as CliApprovedWarrant,
};
use flows_kernel::{
    canonical::canonicalize_json,
    expr::{eval_expr, extract_step_refs, parse_expr},
    ir::{Config, ExprOrString, NodeKind, NodeSpec},
    trim_ecma_whitespace,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use temporalio_sdk::{
    CancellableFuture, SignalWorkflowOptions, TimerOptions, TimerResult, WaitConditionOptions,
    WorkflowCancellationToken, WorkflowContext,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use super::{
    FlowRun, FlowRunInput, Output, State, Step, StepResult, agent_loop::PendingWarrant,
    step::compensation_options, template,
};
use crate::{
    activities::{
        ActionState, CompleteAction, FlowActivities, Proposal, StandaloneWarrantRequest, ToolCall,
        Warrant,
    },
    ledger::{STANDALONE_ACTION_PREFIX, WarrantClaims, WarrantReference, warrant_reference},
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Approved,
    #[serde(alias = "declined")]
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

#[derive(Clone, Serialize, Deserialize)]
pub struct ChildApprovalPendingSignal {
    #[serde(default, alias = "orgId")]
    pub org_id: Option<String>,
    #[serde(alias = "actionId")]
    pub action_id: String,
    #[serde(alias = "childWorkflowId")]
    pub child_workflow_id: String,
}

const MAX_EARLY_SIGNALS: usize = 64;
const MANUAL_CONFIRM_ACTION: &str = "flows.manual_step.confirm";
const MANUAL_CONFIRM_TTL_SEC: u64 = 86_400;
const MANUAL_PROPOSAL_SUFFIX: &str = "#manual";
pub(super) const APPROVAL_LOOP_ITEM_KEY_V1_PATCH: &str = "approval-loop-item-key-v1";
pub(super) const STANDALONE_APPROVAL_V1_PATCH: &str = "flows-standalone-approval-v1";
pub(super) const STANDALONE_CHILD_APPROVAL_V1_PATCH: &str = "flows-standalone-child-approval-v1";
pub(crate) const APPROVAL_BINDING_CONTRACT_V2_PATCH: &str = "flows-approval-binding-contract-v2";

fn child_approval_attempt(workflow_id: &str, loop_index: Option<u64>) -> i32 {
    let nested_batches = workflow_id.matches(":batch:").count() > 1;
    if !nested_batches
        && let Some(index) = loop_index
        && index < 100_000
    {
        return (index as i32) + 1;
    }
    let mut hasher = Sha256::new();
    hasher.update(workflow_id.as_bytes());
    hasher.update(b":");
    if let Some(index) = loop_index {
        hasher.update(index.to_be_bytes());
    }
    let digest = hasher.finalize();
    let raw = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    100_001 + (raw % 2_000_000_000) as i32
}

fn build_standalone_child_pending_payload(
    node_id: &str,
    child_workflow_id: &str,
    loop_index: Option<u64>,
    spec: &Value,
    action: &ActionState,
) -> Value {
    let mut pending = json!({
        "actionId": action.action_id,
        "approvalUrl": action.approval_url,
        "receiptId": action.receipt_id,
        "nodeId": node_id,
        "childWorkflowId": child_workflow_id,
        "action": spec.get("action").cloned().unwrap_or(Value::Null),
        "target": spec.get("target").cloned().unwrap_or(Value::Null),
    });
    if let Some(index) = loop_index {
        pending["loopIndex"] = json!(index);
    }
    for key in ["subject", "amountCents", "currency"] {
        if let Some(value) = spec.get(key) {
            pending[key] = value.clone();
        }
    }
    if let Some(input_obj) = spec.get("input") {
        if let Some(tool) = input_obj.get("governedTool") {
            pending["governedTool"] = tool.clone();
        }
        if let Some(args) = input_obj.get("governedArgs") {
            pending["governedArgs"] = args.clone();
        }
        pending["input"] = input_obj.clone();
    }
    pending
}

fn enrich_standalone_child_output(
    recorded: &mut Value,
    node_id: &str,
    child_workflow_id: &str,
    loop_index: Option<u64>,
    spec: &Value,
) {
    let Some(obj) = recorded.as_object_mut() else {
        return;
    };
    obj.insert("nodeId".into(), json!(node_id));
    obj.insert("childWorkflowId".into(), json!(child_workflow_id));
    if let Some(index) = loop_index {
        obj.insert("loopIndex".into(), json!(index));
    }
    if let Some(target) = spec.get("target") {
        obj.insert("target".into(), target.clone());
    }
    if let Some(input_obj) = spec.get("input") {
        if let Some(tool) = input_obj.get("governedTool") {
            obj.insert("governedTool".into(), tool.clone());
        }
        if let Some(args) = input_obj.get("governedArgs") {
            obj.insert("governedArgs".into(), args.clone());
        }
    }
}

fn loop_item(data: &Value) -> Option<u64> {
    data.pointer("/loop/index").and_then(Value::as_u64)
}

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

    pub(super) fn expects(&self, action_id: &str) -> bool {
        matches!(&self.phase, Phase::Waiting { id, .. } if id == action_id)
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
        "rejected" | "denied" | "declined" => Decision::Rejected,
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
    #[cfg(test)]
    fn resolve(input: &mut Value, extra: &Config, data: &Value, org: &str) -> StepResult<Self> {
        Self::resolve_with_contract(input, extra, data, org, true)
    }

    fn resolve_with_contract(
        input: &mut Value,
        extra: &Config,
        data: &Value,
        org: &str,
        strict_contract: bool,
    ) -> StepResult<Self> {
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
                if strict_contract && value.is_null() {
                    return Err(MISMATCH);
                }
                let actual = if name == "governedArgs" {
                    if strict_contract && !value.is_object() {
                        return Err(MISMATCH);
                    }
                    canonicalize_json(value).map_err(|_| MISMATCH)?
                } else {
                    let text = value.as_str().ok_or(MISMATCH)?;
                    if strict_contract && trim_ecma_whitespace(text).is_empty() {
                        return Err(MISMATCH);
                    }
                    text.to_owned()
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

impl ApprovedWarrant {
    fn to_warrant(&self) -> Warrant {
        let claims = &self.claims;
        Warrant {
            token: self.token.clone(),
            action_id: claims.action_id.clone(),
            warrant_id: claims.warrant_id.clone(),
            org_id: claims.org_id.clone(),
            payload_sha256: claims.payload_sha256.clone(),
            claims: claims
                .action_id
                .starts_with(STANDALONE_ACTION_PREFIX)
                .then(|| claims.clone()),
        }
    }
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

type LoopWarrants = Vec<(AgentLoopWarrantPayload, Warrant)>;

impl FlowRun {
    fn resolve_approval<T>(
        &self,
        reference: &ExprOrString,
        data: &Value,
        org_id: &str,
        bind: impl FnOnce(&ApprovedWarrant) -> StepResult<T>,
    ) -> StepResult<(String, T)> {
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
        Ok((id, bind(approved)?))
    }

    pub(super) fn finish_loop_item(&mut self) {
        self.approvals.clear();
        self.consumed_approvals.clear();
    }

    fn already_decided(&self, action_id: &str) -> bool {
        self.inboxes
            .values()
            .any(|inbox| inbox.decided.contains(action_id))
    }

    fn consume_approval<T>(
        &mut self,
        reference: &ExprOrString,
        data: &Value,
        org_id: &str,
        bind: impl FnOnce(&ApprovedWarrant) -> StepResult<T>,
    ) -> StepResult<T> {
        let (id, warrant) = self.resolve_approval(reference, data, org_id, bind)?;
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
                claims: claims
                    .action_id
                    .starts_with(STANDALONE_ACTION_PREFIX)
                    .then(|| claims.clone()),
            };
            Ok((payload, approved.to_warrant()))
        })
    }

    #[cfg(test)]
    pub(super) fn consume_for_agent_loop(
        &mut self,
        pins: &[PendingWarrant],
        data: &Value,
        org_id: &str,
    ) -> StepResult<LoopWarrants> {
        let (resolved, approvals) = self.resolve_for_agent_loop(pins, data, org_id)?;
        self.consume_approvals(approvals);
        Ok(resolved)
    }

    pub(super) fn consume_approvals(&mut self, approvals: BTreeSet<String>) {
        self.consumed_approvals.extend(approvals);
    }

    pub(super) fn resolve_for_agent_loop(
        &self,
        pins: &[PendingWarrant],
        data: &Value,
        org_id: &str,
    ) -> StepResult<(LoopWarrants, BTreeSet<String>)> {
        let mut approvals = BTreeSet::new();
        let mut resolved = Vec::with_capacity(pins.len());
        for pin in pins {
            let (id, warrant) =
                self.resolve_approval(&pin.reference, data, org_id, |approved| {
                    let binding = &approved.binding;
                    let args = binding.args.as_deref().ok_or(MISMATCH)?;
                    if binding.tool.as_deref() != Some(pin.tool.as_str())
                        || binding.schema_hash.as_deref() != Some(pin.schema_hash.as_str())
                    {
                        return Err(MISMATCH);
                    }
                    let claims = &approved.claims;
                    let payload = AgentLoopWarrantPayload {
                        action_id: claims.action_id.clone(),
                        warrant_token: approved.token.clone(),
                        org_id: org_id.into(),
                        tool: pin.tool.clone(),
                        expires_at: claims.expires_at.clone(),
                        schema_hash: pin.schema_hash.clone(),
                        args_sha256: format!(
                            "sha256:{}",
                            hex::encode(Sha256::digest(args.as_bytes()))
                        ),
                        claims: claims
                            .action_id
                            .starts_with(STANDALONE_ACTION_PREFIX)
                            .then(|| claims.clone()),
                    };
                    Ok((payload, approved.to_warrant()))
                })?;
            if !approvals.insert(id) {
                return Err("WARRANT_ALREADY_CONSUMED");
            }
            resolved.push(warrant);
        }
        Ok((resolved, approvals))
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
            Ok(approved.to_warrant())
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
    if action_id.starts_with(STANDALONE_ACTION_PREFIX) && ctx.patched(STANDALONE_APPROVAL_V1_PATCH)
    {
        return std::future::pending().await;
    }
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

struct StandaloneChildApproval {
    attempt: i32,
    loop_index: Option<u64>,
}

struct Decided {
    signal: LedgerDecisionSignal,
    digest: String,
    proposal_receipt: Option<String>,
    options: temporalio_sdk::ActivityOptions,
    standalone_child: Option<StandaloneChildApproval>,
}

async fn propose_and_wait(
    ctx: &WorkflowContext<impl State>,
    node: &NodeSpec,
    proposal_node_id: String,
    data: &Value,
    step: &mut Step<'_>,
    spec: Value,
    ttl: u64,
) -> StepResult<Decided> {
    step.input = spec.clone();
    let loop_item = loop_item(data).filter(|_| ctx.patched(APPROVAL_LOOP_ITEM_KEY_V1_PATCH));
    let proposal = Proposal {
        org_id: step.run.org_id.clone(),
        node_id: proposal_node_id,
        spec,
        loop_item,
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
        .map_err(|e| step.activity_error(ctx, e))?;
    if ctx.state(|s| s.flow().already_decided(&action.action_id)) {
        return Err("WARRANT_ALREADY_CONSUMED");
    }
    step.action_id = Some(action.action_id.clone());
    let digest = action.payload_sha256.clone();
    let proposal_receipt = action.receipt_id.clone();
    let mut standalone_child = None;
    let signal = if action.status == "pending_approval" {
        ctx.state_mut(|s| {
            s.flow_mut()
                .inboxes
                .entry(node.id.clone())
                .or_default()
                .wait_for(&action.action_id)
        });
        let parent_info = ctx.info().parent();
        if step.run.record_steps == Some(false)
            && action.action_id.starts_with(STANDALONE_ACTION_PREFIX)
            && parent_info.is_some()
            && ctx.patched(STANDALONE_CHILD_APPROVAL_V1_PATCH)
        {
            if let Some(parent) = parent_info {
                let sig_opts = SignalWorkflowOptions::builder()
                    .cancellation_token(step.cancel.clone())
                    .build();
                let pending_route = ChildApprovalPendingSignal {
                    org_id: Some(step.run.org_id.clone()),
                    action_id: action.action_id.clone(),
                    child_workflow_id: ctx.workflow_id().to_owned(),
                };
                let signalled = ctx
                    .external_workflow(
                        parent.workflow_id().to_owned(),
                        Some(parent.run_id().to_owned()),
                    )
                    .signal(FlowRun::child_approval_pending, pending_route, sig_opts)
                    .await;
                if signalled.is_err() && step.cancel.is_cancelled() {
                    return Err("CANCELLED");
                }
            }
            let attempt = child_approval_attempt(ctx.workflow_id(), loop_item);
            let pending = build_standalone_child_pending_payload(
                &node.id,
                ctx.workflow_id(),
                loop_item,
                &step.input,
                &action,
            );
            step.record_standalone_child_approval(
                ctx,
                "waiting_approval",
                "waiting_approval",
                attempt,
                &pending,
                None,
            )
            .await
            .map_err(|_| "STEP_RECORD_FAILED")?;
            standalone_child = Some(StandaloneChildApproval {
                attempt,
                loop_index: loop_item,
            });
        } else {
            let pending = json!({"actionId": action.action_id, "approvalUrl": action.approval_url, "receiptId":action.receipt_id});
            step.record(ctx, "waiting_approval", "waiting_approval", &pending, None)
                .await
                .map_err(|_| "STEP_RECORD_FAILED")?;
        }
        match wait(ctx, &action.action_id, &digest, ttl, node, step).await {
            Ok(signal) => signal,
            Err(code) => {
                if let Some(child) = &standalone_child {
                    let status = if code == "CANCELLED" {
                        "cancelled"
                    } else {
                        "failed"
                    };
                    let _ = step
                        .record_standalone_child_approval(
                            ctx,
                            status,
                            "running",
                            child.attempt,
                            &Value::Null,
                            Some(code),
                        )
                        .await;
                }
                return Err(code);
            }
        }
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
    Ok(Decided {
        signal,
        digest,
        proposal_receipt,
        options,
        standalone_child,
    })
}

pub(super) struct ManualConfirmation {
    warrant: Warrant,
}

pub(super) async fn confirm_manual(
    ctx: &WorkflowContext<impl State>,
    node: &NodeSpec,
    data: &Value,
    step: &mut Step<'_>,
) -> StepResult<ManualConfirmation> {
    let spec = json!({
        "action": MANUAL_CONFIRM_ACTION,
        "target": node.id,
        "input": {"nodeId": node.id, "reason": format!("Manual step confirmation required for {}", node.id)},
        "requireApproval": true, "expiresInSeconds": MANUAL_CONFIRM_TTL_SEC,
        "risk": "standard", "runId": step.run.run_record_id,
        "subject": format!("Manual step confirmation required for {}", node.id),
    });
    let Decided {
        mut signal,
        digest,
        proposal_receipt,
        options,
        standalone_child,
    } = propose_and_wait(
        ctx,
        node,
        format!("{}{MANUAL_PROPOSAL_SUFFIX}", node.id),
        data,
        step,
        spec,
        MANUAL_CONFIRM_TTL_SEC,
    )
    .await?;
    if matches!(signal.decision, Decision::Approved) && signal.warrant.is_none() {
        if signal.action_id.starts_with(STANDALONE_ACTION_PREFIX)
            && ctx.patched(STANDALONE_APPROVAL_V1_PATCH)
        {
            let warrant_ref = match ctx
                .execute_activity(
                    FlowActivities::issue_standalone_warrant,
                    StandaloneWarrantRequest {
                        org_id: step.run.org_id.clone(),
                        action_id: signal.action_id.clone(),
                        action: MANUAL_CONFIRM_ACTION.to_owned(),
                        payload_sha256: digest.clone(),
                    },
                    options,
                )
                .await
                .map_err(|e| step.activity_error(ctx, e))
            {
                Ok(warrant_ref) => warrant_ref,
                Err(code) => {
                    if let Some(child) = &standalone_child {
                        let _ = step
                            .record_standalone_child_approval(
                                ctx,
                                "failed",
                                "running",
                                child.attempt,
                                &Value::Null,
                                Some(code),
                            )
                            .await;
                    }
                    return Err(code);
                }
            };
            signal.warrant = Some(warrant_ref);
        } else {
            let refreshed = ctx
                .execute_activity(
                    FlowActivities::poll_action,
                    signal.action_id.clone(),
                    options,
                )
                .await
                .map_err(|e| step.activity_error(ctx, e))?;
            if refreshed.payload_sha256 != digest {
                return Err("ACTION_MISMATCH");
            }
            signal = from_state(refreshed)?;
        }
    }
    step.receipt_id = signal.receipt_id.or(proposal_receipt);
    match signal.decision {
        Decision::Approved => {
            let raw = signal.warrant.ok_or("WARRANT_INVALID")?;
            let approved = match normalize(
                raw,
                &step.run.org_id,
                &signal.action_id,
                &digest,
                Binding::default(),
                "standard",
            ) {
                Ok(approved) => approved,
                Err(code) => {
                    if let Some(child) = &standalone_child {
                        let _ = step
                            .record_standalone_child_approval(
                                ctx,
                                "failed",
                                "running",
                                child.attempt,
                                &Value::Null,
                                Some(code),
                            )
                            .await;
                    }
                    return Err(code);
                }
            };
            if let Some(child) = &standalone_child {
                let mut recorded = json!({
                    "decision": "approved",
                    "actionId": signal.action_id,
                    "receiptId": step.receipt_id,
                    "warrant": approved.claims,
                });
                enrich_standalone_child_output(
                    &mut recorded,
                    &node.id,
                    ctx.workflow_id(),
                    child.loop_index,
                    &step.input,
                );
                step.record_standalone_child_approval(
                    ctx,
                    "succeeded",
                    "running",
                    child.attempt,
                    &recorded,
                    None,
                )
                .await
                .map_err(|_| "STEP_RECORD_FAILED")?;
            }
            Ok(ManualConfirmation {
                warrant: approved.to_warrant(),
            })
        }
        Decision::Rejected => {
            if let Some(child) = &standalone_child {
                let _ = step
                    .record_standalone_child_approval(
                        ctx,
                        "failed",
                        "running",
                        child.attempt,
                        &Value::Null,
                        Some("MANUAL_STEP_REJECTED"),
                    )
                    .await;
            }
            Err("MANUAL_STEP_REJECTED")
        }
        Decision::Expired => {
            if let Some(child) = &standalone_child {
                let _ = step
                    .record_standalone_child_approval(
                        ctx,
                        "failed",
                        "running",
                        child.attempt,
                        &Value::Null,
                        Some("MANUAL_STEP_EXPIRED"),
                    )
                    .await;
            }
            Err("MANUAL_STEP_EXPIRED")
        }
        Decision::Cancelled => {
            if let Some(child) = &standalone_child {
                let _ = step
                    .record_standalone_child_approval(
                        ctx,
                        "cancelled",
                        "running",
                        child.attempt,
                        &Value::Null,
                        Some("CANCELLED"),
                    )
                    .await;
            }
            Err("CANCELLED")
        }
    }
}

pub(super) async fn complete_manual(
    ctx: &WorkflowContext<impl State>,
    step: &Step<'_>,
    confirmation: ManualConfirmation,
    failure: Option<&'static str>,
) {
    let outcome = if failure.is_some() {
        "failed"
    } else {
        "succeeded"
    };
    let completion = CompleteAction::new(confirmation.warrant, outcome, failure);
    let _ = ctx
        .execute_activity(
            FlowActivities::complete_action,
            completion,
            compensation_options(step.run),
        )
        .await;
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
    let strict_binding = ctx.patched(APPROVAL_BINDING_CONTRACT_V2_PATCH);
    let binding =
        Binding::resolve_with_contract(&mut input, extra, data, &step.run.org_id, strict_binding)?;
    let risk = risk.as_deref().unwrap_or("standard");
    let action_name = ledger_action.as_ref().ok_or("INVALID_APPROVAL")?;
    let mut spec = json!({
        "action": action_name,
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
    let Decided {
        mut signal,
        digest,
        proposal_receipt,
        options,
        standalone_child,
    } = propose_and_wait(ctx, node, node.id.clone(), data, step, spec, ttl).await?;
    if matches!(signal.decision, Decision::Approved) && signal.warrant.is_none() {
        if signal.action_id.starts_with(STANDALONE_ACTION_PREFIX)
            && ctx.patched(STANDALONE_APPROVAL_V1_PATCH)
        {
            let warrant_ref = match ctx
                .execute_activity(
                    FlowActivities::issue_standalone_warrant,
                    StandaloneWarrantRequest {
                        org_id: step.run.org_id.clone(),
                        action_id: signal.action_id.clone(),
                        action: action_name.clone(),
                        payload_sha256: digest.clone(),
                    },
                    options,
                )
                .await
                .map_err(|e| step.activity_error(ctx, e))
            {
                Ok(warrant_ref) => warrant_ref,
                Err(code) => {
                    if let Some(child) = &standalone_child {
                        let _ = step
                            .record_standalone_child_approval(
                                ctx,
                                "failed",
                                "running",
                                child.attempt,
                                &Value::Null,
                                Some(code),
                            )
                            .await;
                    }
                    return Err(code);
                }
            };
            signal.warrant = Some(warrant_ref);
        } else {
            let refreshed = ctx
                .execute_activity(
                    FlowActivities::poll_action,
                    signal.action_id.clone(),
                    options,
                )
                .await
                .map_err(|e| step.activity_error(ctx, e))?;
            if refreshed.payload_sha256 != digest {
                return Err("ACTION_MISMATCH");
            }
            signal = from_state(refreshed)?;
        }
    }
    step.receipt_id = signal.receipt_id.or(proposal_receipt);
    let port = match signal.decision {
        Decision::Approved => "approved",
        Decision::Rejected => "rejected",
        Decision::Expired => "expired",
        Decision::Cancelled => {
            if let Some(child) = &standalone_child {
                let _ = step
                    .record_standalone_child_approval(
                        ctx,
                        "cancelled",
                        "running",
                        child.attempt,
                        &Value::Null,
                        Some("CANCELLED"),
                    )
                    .await;
            }
            return Err("CANCELLED");
        }
    };
    let mut value =
        json!({"decision":port, "actionId":signal.action_id, "receiptId":step.receipt_id});
    if matches!(signal.decision, Decision::Approved) {
        let raw = signal.warrant.ok_or("WARRANT_INVALID")?;
        let approved = match normalize(
            raw,
            &step.run.org_id,
            &signal.action_id,
            &digest,
            binding,
            risk,
        ) {
            Ok(approved) => approved,
            Err(code) => {
                if let Some(child) = &standalone_child {
                    let _ = step
                        .record_standalone_child_approval(
                            ctx,
                            "failed",
                            "running",
                            child.attempt,
                            &Value::Null,
                            Some(code),
                        )
                        .await;
                }
                return Err(code);
            }
        };
        value
            .as_object_mut()
            .ok_or("INVALID_APPROVAL")?
            .insert("warrant".into(), json!(approved.claims));
        ctx.state_mut(|s| {
            s.flow_mut().approvals.insert(node.id.clone(), approved);
        });
    }
    if let Some(child) = &standalone_child {
        let mut recorded = value.clone();
        enrich_standalone_child_output(
            &mut recorded,
            &node.id,
            ctx.workflow_id(),
            child.loop_index,
            &step.input,
        );
        step.record_standalone_child_approval(
            ctx,
            "succeeded",
            "running",
            child.attempt,
            &recorded,
            None,
        )
        .await
        .map_err(|_| "STEP_RECORD_FAILED")?;
    }
    Ok(Output {
        port: port.into(),
        value,
    })
}

#[cfg(test)]
mod tests;
