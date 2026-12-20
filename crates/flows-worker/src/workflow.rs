mod approval;
mod children;
mod graph;
mod parallel;
mod step;
mod wait;

use flows_kernel::{
    expr::{eval_expr, parse_expr},
    filter::evaluate_filter,
    ir::{Condition, ExprOrString, FlowDefinitionV1, NodeKind, NodeSpec},
    validate_flow,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    ApplicationFailure, SyncWorkflowContext, WorkflowContext, WorkflowContextView, WorkflowResult,
    WorkflowTermination,
};

pub use approval::{Decision, LedgerDecisionSignal};
pub use children::FlowBatchChild;
use graph::{Execution, Graph};
use step::Step;
pub use wait::ConnectionsEventSignal;

#[derive(Clone, Serialize, Deserialize)]
pub struct FlowRunInput {
    pub org_id: String,
    pub flow_slug: String,
    pub flow_version_id: String,
    pub run_record_id: String,
    pub definition: Value,
    pub trigger_event: Value,
    pub poll_interval_sec: Option<u64>,
    #[serde(default)]
    pub activity_timeout_sec: Option<u64>,
    #[serde(default)]
    pub subflows: BTreeMap<String, Value>,
    #[serde(default)]
    pub record_steps: Option<bool>,
}

impl FlowRunInput {
    fn validate_org(&self) -> StepResult<()> {
        if self.org_id.trim().is_empty() {
            return Err("INVALID_DEFINITION");
        }
        Ok(())
    }
}

#[workflow]
#[derive(Default)]
pub struct FlowRun {
    org_id: Option<String>,
    input: Option<FlowRunInput>,
    events: wait::EventInbox,
    inboxes: BTreeMap<String, approval::Inbox>,
    approvals: BTreeMap<String, approval::ApprovedWarrant>,
    consumed_approvals: BTreeSet<String>,
}

trait State {
    fn flow(&self) -> &FlowRun;
    fn flow_mut(&mut self) -> &mut FlowRun;
}

impl State for FlowRun {
    fn flow(&self) -> &FlowRun {
        self
    }
    fn flow_mut(&mut self) -> &mut FlowRun {
        self
    }
}

type StepResult<T> = Result<T, &'static str>;

fn termination(code: &'static str) -> WorkflowTermination {
    match code {
        "CANCELLED" => WorkflowTermination::cancelled(),
        _ => ApplicationFailure::non_retryable(code).into(),
    }
}

fn evaluate(source: &str, data: &Value) -> StepResult<Value> {
    parse_expr(source)
        .and_then(|expr| eval_expr(&expr, data))
        .map_err(|_| "INVALID_EXPRESSION")
}

fn template(value: &Value, data: &Value) -> StepResult<Value> {
    match value {
        Value::Object(map) if map.len() == 1 && map.contains_key("$expr") => evaluate(
            map.get("$expr")
                .and_then(Value::as_str)
                .ok_or("INVALID_EXPRESSION")?,
            data,
        ),
        Value::Object(map) => map
            .iter()
            .map(|(k, v)| Ok((k.clone(), template(v, data)?)))
            .collect::<StepResult<_>>()
            .map(Value::Object),
        Value::Array(items) => items
            .iter()
            .map(|v| template(v, data))
            .collect::<StepResult<_>>()
            .map(Value::Array),
        _ => Ok(value.clone()),
    }
}

fn resolve(expr: &ExprOrString, data: &Value) -> StepResult<Value> {
    match expr {
        ExprOrString::String(s) => Ok(Value::String(s.clone())),
        ExprOrString::Expr(expr) => evaluate(&expr.source, data),
    }
}

struct Output {
    port: String,
    value: Value,
}

impl Output {
    fn out(value: Value) -> Self {
        Self {
            port: "out".into(),
            value,
        }
    }
}

fn condition_matches(condition: &Condition, data: &Value) -> StepResult<bool> {
    match condition {
        Condition::Filter(filter) => evaluate_filter(filter, data).map_err(|_| "INVALID_FILTER"),
        Condition::Expr(expr) => evaluate(&expr.source, data)?
            .as_bool()
            .ok_or("EXPECTED_BOOLEAN"),
    }
}

impl<W: State> Execution<'_, W> {
    async fn execute(
        &self,
        node: &NodeSpec,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        match &node.kind {
            NodeKind::Branch { condition, .. } => {
                let result = condition_matches(condition, data)?;
                step.input = json!(condition);
                Ok(Output {
                    port: result.to_string(),
                    value: json!({"result": result}),
                })
            }
            NodeKind::Switch { cases, .. } => {
                step.input = json!(cases);
                for case in cases {
                    let condition = case.condition.as_ref().ok_or("INVALID_CASE")?;
                    if condition_matches(condition, data)? {
                        return Ok(Output {
                            port: case.port.clone(),
                            value: json!({"port":case.port, "matched":true}),
                        });
                    }
                }
                Ok(Output {
                    port: "default".into(),
                    value: json!({"port":"default","matched":false}),
                })
            }
            NodeKind::Transform { output, .. } => {
                let value = match output {
                    Some(output) => template(output, data)?,
                    None => json!({}),
                };
                Ok(Output::out(value))
            }
            NodeKind::ConnectTool { .. }
            | NodeKind::Query { .. }
            | NodeKind::RefreshEntity { .. } => {
                step::invoke(self.ctx, node, data, step, self.graph).await
            }
            NodeKind::Approval { .. } => approval::decide(self.ctx, node, data, step).await,
            NodeKind::Wait(config) => wait::delay(self.ctx, config, data, step).await,
            NodeKind::HoldUntil { filter, extra } => {
                wait::hold(self.ctx, extra, filter.as_ref(), data, step).await
            }
            NodeKind::ForEach { body, extra } => {
                self.for_each(body.as_ref(), extra, data, step).await
            }
            NodeKind::Subflow(config) => self.subflow(config, data, step).await,
            NodeKind::Noop(_) => Ok(Output::out(json!({}))),
            NodeKind::StopAndError(_) => Err("STOP_AND_ERROR"),
            _ => Err("UNSUPPORTED_NODE"),
        }
    }
}

impl FlowRun {
    fn receive_event(&mut self, signal: ConnectionsEventSignal) {
        if self.org_id.is_some() && signal.org_id.as_deref() == self.org_id.as_deref() {
            self.events.receive(signal);
        }
    }

    fn receive_decision(&mut self, signal: LedgerDecisionSignal) {
        if let Some(org) = &self.org_id {
            for inbox in self.inboxes.values_mut() {
                inbox.receive(org, signal.clone());
            }
        }
    }
}

#[workflow_methods]
impl FlowRun {
    #[init]
    fn new(_ctx: &WorkflowContextView, input: FlowRunInput) -> Self {
        Self {
            org_id: Some(input.org_id.clone()),
            input: Some(input),
            ..Self::default()
        }
    }

    #[query(name = "org_id")]
    pub fn org_id(&self, _ctx: &WorkflowContextView) -> Option<String> {
        self.org_id.clone()
    }

    #[signal(name = "ledger.decision")]
    pub fn ledger_decision(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: LedgerDecisionSignal,
    ) {
        self.receive_decision(signal);
    }

    #[signal(name = "connections.event")]
    pub fn connections_event(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: ConnectionsEventSignal,
    ) {
        self.receive_event(signal);
    }

    #[run]
    pub async fn run(ctx: &mut WorkflowContext<Self>) -> WorkflowResult<Value> {
        let mut input = ctx
            .state_mut(|s| s.input.take())
            .ok_or_else(|| termination("INVALID_DEFINITION"))?;
        input.validate_org().map_err(termination)?;
        let flow = serde_json::from_value::<FlowDefinitionV1>(input.definition.take()).ok();
        let Some(flow) = flow.filter(|f| {
            !input.flow_version_id.is_empty() && f.slug == input.flow_slug && validate_flow(f).valid
        }) else {
            Step::new(&input, "_definition", ctx.cancellation_token())
                .record(
                    ctx,
                    "failed",
                    "failed",
                    &Value::Null,
                    Some("INVALID_DEFINITION"),
                )
                .await
                .map_err(termination)?;
            return Err(termination("INVALID_DEFINITION"));
        };
        let graph = Graph::new(
            &flow.trigger.id,
            &flow.nodes,
            &flow.edges,
            &flow.tenant.connect_profile_slug,
        )
        .map_err(termination)?;
        let mut data = json!({"trigger":input.trigger_event.take(),"steps":{},"vars":{}});
        let exec = Execution::new(ctx, &input, &graph);
        let active = graph
            .targets(&flow.trigger.id, "out")
            .collect::<BTreeSet<_>>();
        if active.is_empty() {
            Step::new(&input, &flow.trigger.id, ctx.cancellation_token())
                .record(ctx, "succeeded", "succeeded", &Value::Null, None)
                .await
                .map_err(termination)?;
        }
        let mut output = exec
            .walk(active, &mut data)
            .await
            .map_err(termination)?
            .unwrap_or_default();
        crate::control_plane::sanitize_output(&mut output);
        Ok(json!({"status":"succeeded","output":output}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workflow_requires_an_organization_before_any_activities() {
        let mut input: FlowRunInput = serde_json::from_value(json!({
            "org_id": "ours", "flow_slug": "test", "flow_version_id": "v1",
            "run_record_id": "r1", "definition": {}, "trigger_event": {}
        }))
        .unwrap();
        assert_eq!(input.validate_org(), Ok(()));
        for blank in ["", " \t\n"] {
            input.org_id = blank.into();
            assert_eq!(input.validate_org(), Err("INVALID_DEFINITION"));
        }
    }
}
