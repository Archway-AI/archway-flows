use super::{
    FlowRunInput, Output, State, Step, StepResult,
    actions::ActionIds,
    children::{ChildProvenance, ChildScope, node_is_external_capable},
    parallel,
    step::{FailureEvidence, GOVERNED_TERMINAL, PARTIAL_FAILURE, StepBuffer},
};
use flows_kernel::ir::{EdgeSpec, NodeKind, NodeSpec, OnErrorStrategy};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};
use temporalio_sdk::{WorkflowCancellationToken, WorkflowContext};

pub(super) const CONSENT_STEP_ID: &str = "_consent";

fn order<'a>(
    entry: &str,
    specs: &'a [NodeSpec],
    edges: &[EdgeSpec],
) -> StepResult<Vec<&'a NodeSpec>> {
    let mut nodes = BTreeMap::new();
    let mut incoming = BTreeMap::new();
    let mut successors = BTreeMap::<_, Vec<_>>::new();
    for node in specs {
        if node.id == entry || nodes.insert(&node.id, node).is_some() {
            return Err("INVALID_DEFINITION");
        }
        incoming.insert(&node.id, 0usize);
    }
    for edge in edges {
        let count = incoming.get_mut(&edge.to).ok_or("INVALID_DEFINITION")?;
        if edge.from != entry {
            if !nodes.contains_key(&edge.from) {
                return Err("INVALID_DEFINITION");
            }
            *count = count.checked_add(1).ok_or("INVALID_DEFINITION")?;
            successors.entry(&edge.from).or_default().push(&edge.to);
        }
    }
    let mut ready: BTreeSet<_> = incoming
        .iter()
        .filter_map(|(&id, &n)| (n == 0).then_some(id))
        .collect();
    let mut result = Vec::new();
    while let Some(id) = ready.pop_first() {
        result.push(*nodes.get(id).ok_or("INVALID_DEFINITION")?);
        for &next in successors.get(id).into_iter().flatten() {
            let count = incoming.get_mut(next).ok_or("INVALID_DEFINITION")?;
            *count = count.checked_sub(1).ok_or("INVALID_DEFINITION")?;
            if *count == 0 {
                ready.insert(next);
            }
        }
    }
    if result.len() != specs.len() {
        return Err("INVALID_DEFINITION");
    }
    Ok(result)
}

pub(super) struct Graph<'a> {
    pub(super) ordered: Vec<&'a NodeSpec>,
    pub(super) edges: &'a [EdgeSpec],
    pub(super) profile: &'a str,
    provenance: RefCell<ChildProvenance>,
}

impl<'a> Graph<'a> {
    pub(super) fn new(
        entry: &str,
        nodes: &'a [NodeSpec],
        edges: &'a [EdgeSpec],
        profile: &'a str,
    ) -> StepResult<Self> {
        Ok(Self {
            ordered: order(entry, nodes, edges)?,
            edges,
            profile,
            provenance: RefCell::new(ChildProvenance::default()),
        })
    }

    pub(super) fn record_step_provenance(
        &self,
        node: &NodeSpec,
        step: &Step<'_>,
        error: Option<&str>,
    ) {
        if !node_is_external_capable(node, 0) {
            return;
        }
        // Draft-skipped steps (`runMode: "draft"`) never perform an external call.
        if step.skipped {
            return;
        }
        let mut prov = self.provenance.borrow_mut();
        if matches!(node.kind, NodeKind::ForEach { .. } | NodeKind::Subflow(_)) {
            if error.is_some() {
                prov.unattested_count = prov.unattested_count.saturating_add(1);
            } else if let Some(nested) = step.child_provenance {
                prov.merge(nested);
            } else {
                prov.unattested_count = prov.unattested_count.saturating_add(1);
            }
            return;
        }
        if error.is_some() {
            prov.unattested_count = prov.unattested_count.saturating_add(1);
        } else if step.simulated {
            prov.simulated_count = prov.simulated_count.saturating_add(1);
        } else {
            prov.live_count = prov.live_count.saturating_add(1);
        }
    }

    pub(super) fn take_provenance(&self) -> ChildProvenance {
        std::mem::take(&mut *self.provenance.borrow_mut())
    }

    pub(super) fn targets(&self, from: &str, port: &str) -> impl Iterator<Item = &'a str> {
        self.edges
            .iter()
            .filter(move |e| e.from == from && e.port == port)
            .map(|e| e.to.as_str())
    }

    pub(super) fn follows_approval(&self, target: &str, data: &Value) -> bool {
        let mut approved = BTreeSet::new();
        for &node in &self.ordered {
            if node.id == target {
                return approved.contains(target);
            }
            let Some(step) = data["steps"].get(&node.id) else {
                continue;
            };
            if matches!(node.kind, NodeKind::Approval { .. })
                && step["output"]["decision"] == "approved"
            {
                approved.extend(self.targets(&node.id, "approved"));
            } else if approved.contains(node.id.as_str()) {
                approved.extend(
                    self.edges
                        .iter()
                        .filter(|e| e.from == node.id)
                        .map(|e| e.to.as_str()),
                );
            }
        }
        false
    }
}

#[derive(Clone, Default)]
pub(super) struct CompletedActions(Rc<RefCell<ActionIds>>);

impl CompletedActions {
    pub(super) fn extend(&self, action_ids: &ActionIds) {
        self.0.borrow_mut().extend(action_ids);
    }

    pub(super) fn snapshot(&self) -> ActionIds {
        self.0.borrow().clone()
    }
}

pub(super) struct Execution<'a, W: State> {
    pub(super) ctx: &'a WorkflowContext<W>,
    pub(super) run: &'a FlowRunInput,
    pub(super) graph: &'a Graph<'a>,
    pub(super) cancel: WorkflowCancellationToken,
    pub(super) stop: Option<&'a str>,
    pub(super) scope: ChildScope,
    pub(super) completed: CompletedActions,
}

const INTEGRITY_TERMINAL: [&str; 11] = [
    "LEDGER_COMPLETION_UNCONFIRMED",
    "GOVERNED_OUTCOME_UNKNOWN",
    PARTIAL_FAILURE,
    "AGENT_TRANSCRIPT_MISMATCH",
    "AGENT_TRANSCRIPT_DIGEST_MISMATCH",
    "AGENT_LOOP_RECEIPT_INVALID",
    "AGENT_ACTION_MISMATCH",
    "AGENT_WARRANT_MISMATCH",
    "AGENT_WARRANT_REQUIRED",
    "AGENT_MUTATION_FORBIDDEN",
    "AGENT_SECRET_LEAK_BLOCKED",
];

pub(super) const AGENT_LOOP_TERMINAL: [&str; 3] = [
    "AGENT_TOOL_NOT_ALLOWED",
    "AGENT_SELF_APPROVAL_BLOCKED",
    "AGENT_LOOP_CANCELLED",
];

pub(crate) fn terminal_error_code(code: &str) -> Option<&'static str> {
    INTEGRITY_TERMINAL
        .iter()
        .chain(&GOVERNED_TERMINAL)
        .chain(&AGENT_LOOP_TERMINAL)
        .copied()
        .find(|known| *known == code)
}

fn outlives_branch_cancellation(code: &str) -> bool {
    code != "AGENT_LOOP_CANCELLED" && is_terminal_error_code(code)
}

pub(crate) fn is_terminal_error_code(code: &str) -> bool {
    terminal_error_code(code).is_some()
}

pub(super) fn recovery_port(
    node: &NodeSpec,
    code: &str,
    governed_terminal: impl Fn() -> bool,
) -> Option<&'static str> {
    if matches!(
        code,
        "CLI_COMPLETION_FAILED"
            | "SANDBOX_OUTPUT_SECRET_DETECTED"
            | "AGENT_SECRET_DETECTED"
            | "AGENT_SELF_APPROVAL_BLOCKED"
            | "AGENT_LOOP_CANCELLED"
            | "CANCELLED"
            | "CONSENT_WITHDRAWN"
            | "RAW_SECRET_IN_RESPONSE"
            | super::replay::REFUSED
            | "STEP_RECORD_FAILED"
    ) {
        return None;
    }
    if AGENT_LOOP_TERMINAL.contains(&code) {
        let fails_closed = match node.kind {
            NodeKind::AgentLoop(_) => true,
            NodeKind::ForEach { .. } | NodeKind::Subflow(_) | NodeKind::Merge { .. } => {
                governed_terminal()
            }
            _ => false,
        };
        if fails_closed {
            return None;
        }
    } else if is_terminal_error_code(code) {
        let encloses_governed_work = match node.kind {
            NodeKind::AgentLoop(_) | NodeKind::ForEach { .. } | NodeKind::Subflow(_) => true,
            NodeKind::Merge { .. } => GOVERNED_TERMINAL.contains(&code) && governed_terminal(),
            _ => false,
        };
        if encloses_governed_work || !GOVERNED_TERMINAL.contains(&code) {
            return None;
        }
    }
    match node.on_error.as_ref()?.strategy {
        OnErrorStrategy::Fail => None,
        OnErrorStrategy::Route => Some("error"),
        OnErrorStrategy::Continue if matches!(node.kind, NodeKind::ForEach { .. }) => {
            Some("after_loop")
        }
        OnErrorStrategy::Continue => Some("out"),
    }
}

#[derive(Clone, Copy, Default)]
pub(super) struct Interruption {
    pub(super) consent_withdrawn: bool,
    pub(super) branch_cancelled: bool,
    pub(super) workflow_cancelled: bool,
    pub(super) governed_terminal: bool,
}

pub(super) fn failure_code(
    step: &mut Step<'_>,
    result: &StepResult<Output>,
    interruption: Interruption,
) -> Option<&'static str> {
    let Interruption {
        consent_withdrawn,
        branch_cancelled,
        workflow_cancelled,
        governed_terminal,
    } = interruption;
    Some(match result {
        _ if consent_withdrawn => "CONSENT_WITHDRAWN",
        Err("LEDGER_COMPLETION_UNCONFIRMED") => "LEDGER_COMPLETION_UNCONFIRMED",
        Err(code @ ("GOVERNED_OUTCOME_UNKNOWN" | PARTIAL_FAILURE)) if !workflow_cancelled => code,
        Err(code)
            if governed_terminal
                && is_terminal_error_code(code)
                && (!workflow_cancelled
                    || *code != "GOVERNED_OUTCOME_UNKNOWN"
                    || !step.completed_action_ids.is_empty()) =>
        {
            code
        }
        Ok(_)
            if branch_cancelled && !workflow_cancelled && !step.completed_action_ids.is_empty() =>
        {
            step.terminal("CANCELLED")
        }
        _ if branch_cancelled => "CANCELLED",
        Ok(_) => return None,
        Err(code) => code,
    })
}

pub(super) fn cancelled_after_commit(
    branch_cancelled: bool,
    workflow_cancelled: bool,
    committed: &ActionIds,
) -> bool {
    branch_cancelled && !workflow_cancelled && !committed.is_empty()
}

pub(super) fn step_recovery_port(
    node: &NodeSpec,
    step: &Step<'_>,
    code: &str,
    governed_terminal: impl Fn() -> bool,
) -> Option<&'static str> {
    if !step.completed_action_ids.is_empty() {
        return None;
    }
    recovery_port(node, code, governed_terminal)
}

pub(super) fn unrecorded_failure(
    step: &Step<'_>,
    code: &'static str,
    recorded: StepResult<()>,
    governed_terminal: impl Fn() -> bool,
) -> (&'static str, Option<FailureEvidence>) {
    let outranks_recording = matches!(
        code,
        "LEDGER_COMPLETION_UNCONFIRMED"
            | "GOVERNED_OUTCOME_UNKNOWN"
            | PARTIAL_FAILURE
            | "CANCELLED"
    ) || ((is_terminal_error_code(code)
        || !step.completed_action_ids.is_empty())
        && governed_terminal());
    if let Err(unrecorded) = recorded
        && !outranks_recording
    {
        return (unrecorded, None);
    }
    let evidence = step
        .failure_evidence()
        .filter(|_| is_terminal_error_code(code));
    (code, evidence)
}

impl<'a, W: State> Execution<'a, W> {
    pub(super) fn new(
        ctx: &'a WorkflowContext<W>,
        run: &'a FlowRunInput,
        graph: &'a Graph<'a>,
    ) -> Self {
        Self {
            ctx,
            run,
            graph,
            cancel: ctx.cancellation_token().child_token(),
            stop: None,
            scope: ChildScope::default(),
            completed: CompletedActions::default(),
        }
    }

    pub(super) async fn walk(
        &self,
        mut active: BTreeSet<&'a str>,
        data: &mut Value,
    ) -> StepResult<Option<Value>> {
        let mut buffer = super::step::StepBuffer::default();
        let mut last = Value::Null;
        let mut merge_input = Value::Null;
        for &node in &self.graph.ordered {
            if !active.remove(node.id.as_str()) {
                continue;
            }
            let mut step = Step::new_at(
                self.run,
                &node.id,
                self.cancel.clone(),
                self.ctx.workflow_time(),
            );
            step.buffer = buffer;
            self.check_cancelled(&mut step).await?;
            if self.stop == Some(&node.id) {
                step.buffer.flush(self.ctx, self.run).await?;
                self.settle_branch()?;
                return Ok(Some(merge_input));
            }
            let (node, result) = if self.run.refuses(node) {
                (node, Err(super::replay::REFUSED))
            } else if matches!(node.kind, NodeKind::Parallel { .. }) {
                match parallel::merge_for(self.graph, node) {
                    Err(code) => (node, Err(code)),
                    Ok(merge) => {
                        let fork = json!({});
                        step.record(self.ctx, "succeeded", "running", &fork, None)
                            .await?;
                        step.buffer.flush(self.ctx, self.run).await?;
                        data["steps"][&node.id] = json!({"output":fork});
                        step = Step::new_at(
                            self.run,
                            &merge.id,
                            self.cancel.clone(),
                            self.ctx.workflow_time(),
                        );
                        let result = parallel::run(self, node, merge, data, &mut step)
                            .await
                            .map(Output::out);
                        (merge, result)
                    }
                }
            } else {
                if matches!(node.kind, NodeKind::ForEach { .. } | NodeKind::Subflow(_)) {
                    step.buffer.flush(self.ctx, self.run).await?;
                    self.check_cancelled(&mut step).await?;
                }
                (node, self.run_node(node, data, &mut step).await)
            };

            let resolved = self.resolve_result(node, &mut step, result).await;
            if !step.completed_action_ids.is_empty() {
                self.ctx
                    .state_mut(|s| s.flow_mut().complete_actions(&step.completed_action_ids));
                self.completed.extend(&step.completed_action_ids);
            }
            let (output, error) = resolved?;
            let Output { port, value } = output;
            let mut activate = |port: &str| {
                for target in self.graph.targets(&node.id, port) {
                    if self.stop == Some(target) {
                        merge_input = value.clone();
                    }
                    active.insert(target);
                }
            };
            activate(&port);
            if port == "after_loop" && matches!(node.kind, NodeKind::ForEach { .. }) {
                activate("done");
                activate("out");
            }
            if matches!(node.kind, NodeKind::RespondToWebhook(_))
                && error.is_none()
                && value.get("responded") == Some(&Value::Bool(true))
                && (self.stop.is_some() || !active.is_empty() || self.ctx.info().parent().is_some())
            {
                let history_length = self.ctx.history_length();
                self.ctx.state_mut(|s| {
                    s.flow_mut().webhook_response_pending_history_length = Some(history_length);
                });
                if !self.ctx.is_replaying() {
                    let info = self.ctx.info();
                    super::webhook::notify_waiters(
                        &self.run.org_id,
                        info.workflow_id(),
                        info.run_id(),
                    );
                }
            }
            let run_status = if active.is_empty() {
                self.status("succeeded")
            } else {
                "running"
            };
            let status = if error.is_some() {
                "failed"
            } else if step.skipped {
                "skipped"
            } else {
                "succeeded"
            };
            step.record(self.ctx, status, run_status, &value, error)
                .await?;
            self.graph.record_step_provenance(node, &step, error);
            buffer = step.buffer;
            if self.cancel.is_cancelled() {
                buffer = self.record_consent_withdrawal(buffer).await?;
            }
            data["steps"][&node.id] = match error {
                Some(code) => {
                    let message = step
                        .error_detail
                        .as_deref()
                        .filter(|_| self.ctx.patched(super::step::ERROR_DETAIL_V1_PATCH))
                        .map(str::to_owned)
                        .unwrap_or_else(|| code.replace('_', " ").to_ascii_lowercase());
                    json!({"error":{"code":code,"message":message}})
                }
                None => json!({"output":value}),
            };
            last = value;
        }
        buffer.flush(self.ctx, self.run).await?;
        if self.stop.is_some() {
            self.settle_branch()?;
        }
        Ok(self.stop.is_none().then_some(last))
    }

    fn settle_branch(&self) -> StepResult<()> {
        let cancelled_after_commit = cancelled_after_commit(
            self.cancel.is_cancelled(),
            self.ctx.cancellation_token().is_cancelled(),
            &self.completed.snapshot(),
        );
        if cancelled_after_commit && self.ctx.patched(super::step::GOVERNED_TERMINAL_V1_PATCH) {
            return Err("CANCELLED");
        }
        Ok(())
    }

    async fn record_consent_withdrawal(&self, buffer: StepBuffer) -> StepResult<StepBuffer> {
        let mut cancellation = Step::new(self.run, CONSENT_STEP_ID, self.cancel.clone());
        cancellation.buffer = buffer;
        self.check_cancelled(&mut cancellation).await?;
        Ok(cancellation.buffer)
    }

    async fn check_cancelled(&self, step: &mut Step<'_>) -> StepResult<()> {
        if self.ctx.state(|s| s.flow().consent_withdrawn) {
            step.record(
                self.ctx,
                "cancelled",
                self.status("cancelled"),
                &Value::Null,
                Some("CONSENT_WITHDRAWN"),
            )
            .await?;
            return Err("CONSENT_WITHDRAWN");
        }
        if self.cancel.is_cancelled() {
            if self.ctx.patched(super::step::BATCH_V1_REPLAY_PATCH) {
                let _ = step
                    .record(
                        self.ctx,
                        "cancelled",
                        self.status("cancelled"),
                        &Value::Null,
                        None,
                    )
                    .await;
            }
            return Err("CANCELLED");
        }
        Ok(())
    }

    async fn resolve_result(
        &self,
        node: &NodeSpec,
        step: &mut Step<'_>,
        result: StepResult<Output>,
    ) -> StepResult<(Output, Option<&'static str>)> {
        let consent_withdrawn = self.ctx.state(|s| s.flow().consent_withdrawn);
        let branch_cancelled = self.cancel.is_cancelled();
        let workflow_cancelled = self.ctx.cancellation_token().is_cancelled();
        let interruption = Interruption {
            consent_withdrawn,
            branch_cancelled,
            workflow_cancelled,
            governed_terminal: branch_cancelled
                && !consent_withdrawn
                && result.as_ref().is_err_and(|code| {
                    outlives_branch_cancellation(code)
                        && (!workflow_cancelled
                            || *code != "GOVERNED_OUTCOME_UNKNOWN"
                            || !step.completed_action_ids.is_empty())
                })
                && self.ctx.patched(super::step::GOVERNED_TERMINAL_V1_PATCH),
        };
        let Some(code) = failure_code(step, &result, interruption) else {
            return result.map(|output| (output, None));
        };
        let governed_terminal = || self.ctx.patched(super::step::GOVERNED_TERMINAL_V1_PATCH);
        let Some(port) = step_recovery_port(node, step, code, governed_terminal) else {
            let (status, value, error) = match code {
                "CANCELLED" => ("cancelled", json!({"decision":"cancelled"}), None),
                "CONSENT_WITHDRAWN" => ("cancelled", Value::Null, Some(code)),
                _ => ("failed", Value::Null, Some(code)),
            };
            let recorded = step
                .record(self.ctx, status, self.status(status), &value, error)
                .await;
            let (code, evidence) = unrecorded_failure(step, code, recorded, governed_terminal);
            if let Some(evidence) = evidence {
                self.ctx.state_mut(|s| {
                    s.flow_mut()
                        .failure_evidence
                        .get_or_insert_default()
                        .merge(evidence)
                });
            }
            if let Some(detail) = step.error_detail.clone()
                && self.ctx.patched(super::step::ERROR_DETAIL_V1_PATCH)
            {
                self.ctx
                    .state_mut(|s| s.flow_mut().error_detail = Some(detail));
            }
            return Err(code);
        };
        Ok((
            Output {
                port: port.into(),
                value: Value::Null,
            },
            Some(code),
        ))
    }

    fn status(&self, terminal: &'static str) -> &'static str {
        if self.stop.is_some() {
            "running"
        } else {
            terminal
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flows_kernel::ir::FlowDefinitionV1;

    #[test]
    fn unknown_governed_writes_cannot_continue_or_route() {
        for (strategy, port) in [("continue", "out"), ("route", "error")] {
            let node: NodeSpec = serde_json::from_value(json!({
                "id":"write", "type":"connect_tool","tool":"note",
                "schemaHash":format!("sha256:{}", "0".repeat(64)),
                "onError":{"strategy":strategy}
            }))
            .unwrap();
            assert_eq!(recovery_port(&node, "INVALID_ARGS", || true), Some(port));
            assert_eq!(
                recovery_port(&node, "GOVERNED_OUTCOME_UNKNOWN", || true),
                None
            );
            assert_eq!(recovery_port(&node, "CONSENT_WITHDRAWN", || true), None);
            assert_eq!(
                recovery_port(&node, "RAW_SECRET_IN_RESPONSE", || true),
                None
            );
            assert_eq!(
                recovery_port(&node, super::super::replay::REFUSED, || true),
                None
            );
        }
    }

    #[test]
    fn phase_two_recovery_respects_secrets_and_uncertain_writes() {
        for strategy in ["continue", "route"] {
            let parse = |mut value: Value| {
                value["id"] = json!("test");
                value["onError"] = json!({"strategy": strategy});
                serde_json::from_value::<NodeSpec>(value).unwrap()
            };
            let cli = parse(json!({"type":"cli","risk":"high","runnerQueue":"flows-runner-test"}));
            for code in [
                "CLI_COMPLETION_FAILED",
                "LEDGER_COMPLETION_UNCONFIRMED",
                "GOVERNED_OUTCOME_UNKNOWN",
            ] {
                assert_eq!(recovery_port(&cli, code, || true), None);
            }
            let agent = parse(
                json!({"type":"agent","allowedTools":["read"],"maxSteps":1,"timeoutSec":1,"outputSchema":{"type":"object"}}),
            );
            for code in ["AGENT_SECRET_DETECTED", "AGENT_SELF_APPROVAL_BLOCKED"] {
                assert_eq!(recovery_port(&agent, code, || true), None);
            }
            let code = parse(json!({"type":"code"}));
            assert_eq!(
                recovery_port(&code, "SANDBOX_OUTPUT_SECRET_DETECTED", || true),
                None
            );
            assert_eq!(
                recovery_port(&code, "SANDBOX_OUT_OF_FUEL", || true),
                Some(if strategy == "route" { "error" } else { "out" })
            );
        }
    }

    #[test]
    fn a_merge_never_swallows_propagated_governed_or_integrity_failures() {
        for (strategy, port) in [("continue", "out"), ("route", "error")] {
            let merge: NodeSpec = serde_json::from_value(json!({
                "id":"join", "type":"merge", "mode":"wait_all_reachable",
                "onError":{"strategy":strategy}
            }))
            .unwrap();
            assert_eq!(
                recovery_port(&merge, "INVALID_JOIN_RECORD", || true),
                Some(port)
            );
            for code in INTEGRITY_TERMINAL.iter().chain(&GOVERNED_TERMINAL) {
                assert_eq!(
                    recovery_port(&merge, code, || true),
                    None,
                    "{strategy} {code}"
                );
            }
            for code in ["WARRANT_BINDING_MISMATCH", PARTIAL_FAILURE] {
                assert_eq!(
                    recovery_port(&merge, code, || true),
                    None,
                    "{strategy} {code}"
                );
            }
            for code in GOVERNED_TERMINAL {
                assert_eq!(
                    recovery_port(&merge, code, || false),
                    Some(port),
                    "unpatched {strategy} {code}"
                );
            }
            for code in INTEGRITY_TERMINAL {
                assert_eq!(
                    recovery_port(&merge, code, || false),
                    None,
                    "unpatched {strategy} {code}"
                );
            }
        }
    }

    #[test]
    fn terminal_agent_loop_policy_failures_fail_merges_and_child_boundaries_closed() {
        for (strategy, port) in [("continue", "out"), ("route", "error")] {
            let merge: NodeSpec = serde_json::from_value(json!({
                "id":"join", "type":"merge", "mode":"n_of", "n":1,
                "onError":{"strategy":strategy}
            }))
            .unwrap();
            for code in AGENT_LOOP_TERMINAL {
                assert_eq!(terminal_error_code(code), Some(code));
                assert_eq!(
                    recovery_port(&merge, code, || true),
                    None,
                    "{strategy} {code}"
                );
            }
            assert_eq!(
                recovery_port(&merge, "AGENT_TOOL_NOT_ALLOWED", || false),
                Some(port),
                "unpatched {strategy}"
            );
            for code in ["AGENT_SELF_APPROVAL_BLOCKED", "AGENT_LOOP_CANCELLED"] {
                assert_eq!(recovery_port(&merge, code, || false), None, "{code}");
            }
        }
        for code in ["AGENT_TOOL_NOT_ALLOWED", "AGENT_SELF_APPROVAL_BLOCKED"] {
            assert!(outlives_branch_cancellation(code), "{code}");
        }
        assert!(outlives_branch_cancellation("WARRANT_EXPIRED"));
        assert!(!outlives_branch_cancellation("AGENT_LOOP_CANCELLED"));
        assert!(!outlives_branch_cancellation("HTTP_ERROR"));
    }

    #[test]
    fn a_step_record_failure_never_masks_a_terminal_failure_or_its_evidence() {
        use crate::activities::CompleteActionResult;
        let run: FlowRunInput = serde_json::from_value(json!({
            "org_id":"org", "flow_slug":"test", "flow_version_id":"v1",
            "run_record_id":"run", "definition":{}, "trigger_event":{}
        }))
        .unwrap();
        const UNRECORDED: StepResult<()> = Err("STEP_RECORD_FAILED");
        let compensated = |code: &'static str| {
            let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
            step.action_id = Some("act_2".into());
            let settled = step.settle(
                vec![(
                    "act_2".into(),
                    Some(CompleteActionResult {
                        action_id: "act_2".into(),
                        status: "failed".into(),
                        receipt_id: "rcpt_2".into(),
                    }),
                )],
                code,
            );
            assert_eq!(settled, code);
            step
        };
        for code in ["AGENT_TRANSCRIPT_MISMATCH", "WARRANT_BINDING_MISMATCH"] {
            let step = compensated(code);
            let expected = step.failure_evidence().unwrap();
            assert_eq!(expected.compensations.records().len(), 1);
            assert_eq!(expected.compensations.records()[0].action_id, "act_2");
            assert_eq!(
                expected.compensations.records()[0].receipt_id.as_deref(),
                Some("rcpt_2")
            );
            assert_eq!(
                unrecorded_failure(&step, code, UNRECORDED, || true),
                (code, Some(expected.clone())),
                "{code}"
            );
            assert_eq!(
                unrecorded_failure(&step, code, Ok(()), || true),
                (code, Some(expected)),
                "{code}"
            );
            assert_eq!(
                unrecorded_failure(&step, code, UNRECORDED, || false),
                ("STEP_RECORD_FAILED", None),
                "{code} keeps the pre-patch outcome"
            );

            let bare = Step::new(&run, "write", WorkflowCancellationToken::new());
            assert_eq!(
                unrecorded_failure(&bare, code, UNRECORDED, || true),
                (code, None)
            );
        }

        let mut mutated = Step::new(&run, "triage", WorkflowCancellationToken::new());
        mutated.completed_action_ids = ["act_1".to_owned()].into_iter().collect();
        let partial = mutated.terminal("AGENT_MODEL_ERROR");
        assert_eq!(partial, PARTIAL_FAILURE);
        for patched in [true, false] {
            let (code, evidence) = unrecorded_failure(&mutated, partial, UNRECORDED, || patched);
            assert_eq!(code, PARTIAL_FAILURE);
            let evidence = evidence.unwrap();
            assert_eq!(evidence.completed_action_ids, ["act_1"]);
            assert_eq!(evidence.cause.as_deref(), Some("AGENT_MODEL_ERROR"));
        }
        assert_eq!(
            unrecorded_failure(&mutated, "INVALID_ARGS", UNRECORDED, || true),
            ("INVALID_ARGS", None)
        );

        let ordinary = Step::new(&run, "fetch", WorkflowCancellationToken::new());
        assert_eq!(
            unrecorded_failure(&ordinary, "INVALID_ARGS", UNRECORDED, || true),
            ("STEP_RECORD_FAILED", None)
        );
        assert_eq!(
            unrecorded_failure(&ordinary, "INVALID_ARGS", Ok(()), || true),
            ("INVALID_ARGS", None)
        );
    }

    #[test]
    fn rejects_invalid_graphs() {
        let flow: FlowDefinitionV1 = serde_json::from_str(include_str!(
            "../../../../examples/commerce-order-review.flow.json"
        ))
        .unwrap();
        for (from, to) in [
            ("on_order_created", "missing"),
            ("missing", "approve_hold"),
            ("hold_order_and_note", "approve_hold"),
        ] {
            let mut bad = flow.clone();
            bad.edges
                .push(serde_json::from_value(json!({"from":from,"port":"out","to":to})).unwrap());
            assert_eq!(
                order(&bad.trigger.id, &bad.nodes, &bad.edges),
                Err("INVALID_DEFINITION"),
                "{from} -> {to}"
            );
        }
    }

    #[test]
    fn workflow_cancel_on_unconfirmed_single_write_keeps_cancelled_status() {
        let run: FlowRunInput = serde_json::from_value(json!({
            "org_id":"org", "flow_slug":"test", "flow_version_id":"v1",
            "run_record_id":"run", "definition":{}, "trigger_event":{}
        }))
        .unwrap();
        let cancelled = Interruption {
            branch_cancelled: true,
            workflow_cancelled: true,
            governed_terminal: true,
            ..Interruption::default()
        };
        let mut bare = Step::new(
            &run,
            "hold_order_and_note",
            WorkflowCancellationToken::new(),
        );
        assert_eq!(
            failure_code(&mut bare, &Err("GOVERNED_OUTCOME_UNKNOWN"), cancelled),
            Some("CANCELLED")
        );
        let mut committed = Step::new(
            &run,
            "hold_order_and_note",
            WorkflowCancellationToken::new(),
        );
        committed.completed_action_ids = ["act_1".to_owned()].into_iter().collect();
        assert_eq!(
            failure_code(&mut committed, &Err("GOVERNED_OUTCOME_UNKNOWN"), cancelled),
            Some("GOVERNED_OUTCOME_UNKNOWN")
        );
    }
}
