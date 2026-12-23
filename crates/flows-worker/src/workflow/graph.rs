use super::{
    FlowRunInput, Output, State, Step, StepResult, children::ChildScope, parallel, step::StepBuffer,
};
use flows_kernel::ir::{EdgeSpec, NodeKind, NodeSpec, OnErrorStrategy};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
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
        })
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

pub(super) struct Execution<'a, W: State> {
    pub(super) ctx: &'a WorkflowContext<W>,
    pub(super) run: &'a FlowRunInput,
    pub(super) graph: &'a Graph<'a>,
    pub(super) cancel: WorkflowCancellationToken,
    pub(super) stop: Option<&'a str>,
    pub(super) scope: ChildScope,
}

fn recovery_port(node: &NodeSpec, code: &str) -> Option<&'static str> {
    if matches!(
        code,
        "LEDGER_COMPLETION_UNCONFIRMED"
            | "GOVERNED_OUTCOME_UNKNOWN"
            | "CLI_COMPLETION_FAILED"
            | "SANDBOX_OUTPUT_SECRET_DETECTED"
            | "AGENT_SECRET_DETECTED"
            | "AGENT_SELF_APPROVAL_BLOCKED"
            | "CANCELLED"
            | "CONSENT_WITHDRAWN"
            | "RAW_SECRET_IN_RESPONSE"
            | super::replay::REFUSED
            | "STEP_RECORD_FAILED"
    ) {
        return None;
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
                        let result = parallel::run(self, node, merge, data)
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
                (node, self.execute(node, data, &mut step).await)
            };

            if matches!(
                node.kind,
                NodeKind::Wait { .. }
                    | NodeKind::HoldUntil { .. }
                    | NodeKind::Approval { .. }
                    | NodeKind::Agent { .. }
                    | NodeKind::Cli { .. }
                    | NodeKind::ForEach { .. }
                    | NodeKind::Subflow(_)
            ) {
                self.ctx
                    .state_mut(|s| s.flow_mut().mark_workflow_task_yield());
            }
            let (output, error) = self.resolve_result(node, &mut step, result).await?;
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
                self.ctx
                    .state_mut(|s| s.flow_mut().webhook_response_pending_commit = true);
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
            } else {
                "succeeded"
            };
            step.record(self.ctx, status, run_status, &value, error)
                .await?;
            buffer = step.buffer;
            if self.cancel.is_cancelled() {
                buffer = self.record_consent_withdrawal(buffer).await?;
            }
            data["steps"][&node.id] = match error {
                Some(code) => {
                    json!({"error":{"code":code,"message":code.replace('_'," ").to_ascii_lowercase()}})
                }
                None => json!({"output":value}),
            };
            last = value;
        }
        buffer.flush(self.ctx, self.run).await?;
        Ok(self.stop.is_none().then_some(last))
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
        let code = match result {
            _ if self.ctx.state(|s| s.flow().consent_withdrawn) => "CONSENT_WITHDRAWN",
            Err("LEDGER_COMPLETION_UNCONFIRMED") => "LEDGER_COMPLETION_UNCONFIRMED",
            Err("GOVERNED_OUTCOME_UNKNOWN") if !self.ctx.cancellation_token().is_cancelled() => {
                "GOVERNED_OUTCOME_UNKNOWN"
            }
            _ if self.cancel.is_cancelled() => "CANCELLED",
            Ok(output) => return Ok((output, None)),
            Err(code) => code,
        };
        let Some(port) = recovery_port(node, code) else {
            let (status, value, error) = match code {
                "CANCELLED" => ("cancelled", json!({"decision":"cancelled"}), None),
                "CONSENT_WITHDRAWN" => ("cancelled", Value::Null, Some(code)),
                _ => ("failed", Value::Null, Some(code)),
            };
            let recorded = step
                .record(self.ctx, status, self.status(status), &value, error)
                .await;
            if !matches!(
                code,
                "LEDGER_COMPLETION_UNCONFIRMED" | "GOVERNED_OUTCOME_UNKNOWN" | "CANCELLED"
            ) {
                recorded?;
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
            assert_eq!(recovery_port(&node, "INVALID_ARGS"), Some(port));
            assert_eq!(recovery_port(&node, "GOVERNED_OUTCOME_UNKNOWN"), None);
            assert_eq!(recovery_port(&node, "CONSENT_WITHDRAWN"), None);
            assert_eq!(recovery_port(&node, "RAW_SECRET_IN_RESPONSE"), None);
            assert_eq!(recovery_port(&node, super::super::replay::REFUSED), None);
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
                assert_eq!(recovery_port(&cli, code), None);
            }
            let agent = parse(
                json!({"type":"agent","allowedTools":["read"],"maxSteps":1,"timeoutSec":1,"outputSchema":{"type":"object"}}),
            );
            for code in ["AGENT_SECRET_DETECTED", "AGENT_SELF_APPROVAL_BLOCKED"] {
                assert_eq!(recovery_port(&agent, code), None);
            }
            let code = parse(json!({"type":"code"}));
            assert_eq!(recovery_port(&code, "SANDBOX_OUTPUT_SECRET_DETECTED"), None);
            assert_eq!(
                recovery_port(&code, "SANDBOX_OUT_OF_FUEL"),
                Some(if strategy == "route" { "error" } else { "out" })
            );
        }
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
}
