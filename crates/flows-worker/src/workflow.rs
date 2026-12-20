mod approval;

use std::{
    collections::{BTreeMap, BTreeSet},
    time::Duration,
};

use flows_kernel::{
    canonical::canonical_digest,
    expr::{eval_expr, parse_expr},
    filter::evaluate_filter,
    ir::{Condition, ExprOrString, FlowDefinitionV1, NodeKind, NodeSpec, SideEffects},
    validate_flow,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_common::{RetryPolicy, error::IncomingError};
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    ActivityExecutionError, ActivityOptions, ApplicationFailure, SyncWorkflowContext,
    WorkflowCancellationToken, WorkflowContext, WorkflowResult, WorkflowTermination,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::activities::{FlowActivities, GovernedCall, StepRecord, ToolCall, Warrant};
pub use approval::{Decision, LedgerDecisionSignal};

#[derive(Serialize, Deserialize)]
pub struct FlowRunInput {
    pub org_id: String,
    pub flow_slug: String,
    pub flow_version_id: String,
    pub run_record_id: String,
    pub definition: Value,
    pub trigger_event: Value,
    pub poll_interval_sec: Option<u64>,
}

#[workflow]
#[derive(Default)]
pub struct FlowRun {
    approval: approval::Inbox,
}

type Context = WorkflowContext<FlowRun>;
type StepResult<T> = Result<T, &'static str>;

struct Step<'a> {
    run: &'a FlowRunInput,
    id: &'a str,
    input: Value,
    action_id: Option<String>,
    receipt_id: Option<String>,
}

impl<'a> Step<'a> {
    fn new(run: &'a FlowRunInput, id: &'a str) -> Self {
        Self {
            run,
            id,
            input: Value::Null,
            action_id: None,
            receipt_id: None,
        }
    }

    async fn record(
        &self,
        ctx: &Context,
        status: &str,
        run_status: &str,
        output: &Value,
        error: Option<&str>,
    ) -> WorkflowResult<()> {
        let digest = |domain, value| -> WorkflowResult<String> {
            canonical_digest(domain, value)
                .map_err(|_| ApplicationFailure::non_retryable("INVALID_STEP_DATA").into())
        };
        let mut body = json!({
            "node_id": self.id, "status": status, "run_status": run_status,
            "input_sha256": digest("archway.flows.input.v1", &self.input)?,
            "output_sha256": digest("archway.flows.output.v1", output)?,
            "output_json": output, "ledger_action_id": self.action_id,
            "ledger_receipt_id": self.receipt_id, "error_summary": error
        });
        crate::control_plane::sanitize_output(&mut body["output_json"]);
        if matches!(run_status, "succeeded" | "failed" | "cancelled") {
            body["finished_at"] = ctx
                .workflow_time()
                .and_then(|t| OffsetDateTime::from(t).format(&Rfc3339).ok())
                .into();
        }
        let record = StepRecord {
            org_id: self.run.org_id.clone(),
            run_id: self.run.run_record_id.clone(),
            body,
        };
        let mut opts = options(None, false);
        opts.cancellation_token = Some(WorkflowCancellationToken::new());
        ctx.execute_activity(FlowActivities::record_step, record, opts)
            .await?;
        Ok(())
    }

    fn activity_error(&mut self, err: ActivityExecutionError) -> &'static str {
        if let Some(IncomingError::Application(failure)) = err.reason() {
            if let Ok(Some(receipt_id)) = failure.details::<String>() {
                self.receipt_id = Some(receipt_id);
            }
            if let Some(code) = failure.type_name()
                && let Some(known) = [
                    "SCHEMA_HASH_MISMATCH",
                    "TOOL_NOT_FOUND",
                    "INVALID_ARGS",
                    "WARRANT_INVALID",
                    "CONNECT_TRANSPORT",
                    "CONNECT_TIMEOUT",
                    "CONNECT_TOOL_ERROR",
                    "LEDGER_ERROR",
                    "ACTION_MISMATCH",
                    "LEDGER_COMPLETION_UNCONFIRMED",
                ]
                .into_iter()
                .find(|known| *known == code)
            {
                return known;
            }
        }
        "ACTIVITY_FAILED"
    }
}

fn options(node: Option<&NodeSpec>, single_attempt: bool) -> ActivityOptions {
    let retry = node.and_then(|n| n.retry.as_ref());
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
        .backoff_coefficient(backoff)
        .non_retryable_error_types([
            "SCHEMA_HASH_MISMATCH",
            "TOOL_NOT_FOUND",
            "INVALID_ARGS",
            "WARRANT_INVALID",
        ])
        .build();
    ActivityOptions::with_start_to_close_timeout(Duration::from_secs(90))
        .retry_policy(policy)
        .build()
}

fn evaluate(source: &str, data: &Value) -> StepResult<Value> {
    parse_expr(source)
        .and_then(|expr| eval_expr(&expr, data))
        .map_err(|_| "INVALID_EXPRESSION")
}

fn template(value: &Value, data: &Value) -> StepResult<Value> {
    match value {
        Value::Object(map) if map.len() == 1 && map.contains_key("$expr") => {
            evaluate(map["$expr"].as_str().ok_or("INVALID_EXPRESSION")?, data)
        }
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
    port: &'static str,
    value: Value,
}

async fn execute(
    ctx: &Context,
    node: &NodeSpec,
    data: &Value,
    step: &mut Step<'_>,
    approvals: &mut BTreeSet<String>,
) -> StepResult<Output> {
    match &node.kind {
        NodeKind::Branch { condition, .. } => {
            let result = match condition {
                Condition::Filter(filter) => {
                    evaluate_filter(filter, data).map_err(|_| "INVALID_FILTER")?
                }
                Condition::Expr(expr) => evaluate(&expr.source, data)?
                    .as_bool()
                    .ok_or("EXPECTED_BOOLEAN")?,
            };
            step.input = json!(condition);
            Ok(Output {
                port: if result { "true" } else { "false" },
                value: json!({"result": result}),
            })
        }
        NodeKind::ConnectTool {
            tool,
            schema_hash,
            args,
            warrant_ref,
            ..
        } => {
            let args = match args {
                Some(t) => template(t, data)?,
                None => json!({}),
            };
            let idempotency_key = node
                .idempotency_key
                .as_ref()
                .map(|expr| {
                    resolve(expr, data)?
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .map(str::to_owned)
                        .ok_or("INVALID_ARGS")
                })
                .transpose()?;
            let call = ToolCall {
                tool: tool.clone(),
                schema_hash: schema_hash.clone(),
                args,
                idempotency_key,
            };
            step.input = json!(call);
            let opts = options(
                Some(node),
                warrant_ref.is_some() || node.side_effects == Some(SideEffects::NonIdempotent),
            );
            let value = if let Some(reference) = warrant_ref {
                let raw = resolve(reference, data)?;
                if !approvals
                    .iter()
                    .any(|id| data["steps"][id]["output"]["warrant"] == raw)
                {
                    return Err("WARRANT_INVALID");
                }
                let warrant: Warrant =
                    serde_json::from_value(raw).map_err(|_| "WARRANT_INVALID")?;
                step.action_id = Some(warrant.action_id.clone());
                let res = ctx
                    .execute_activity(
                        FlowActivities::execute_governed_tool,
                        GovernedCall { call, warrant },
                        opts,
                    )
                    .await
                    .map_err(|e| step.activity_error(e))?;
                step.receipt_id = Some(res.receipt_id);
                res.output
            } else {
                ctx.execute_activity(FlowActivities::invoke_tool, call, opts)
                    .await
                    .map_err(|e| step.activity_error(e))?
            };
            Ok(Output { port: "out", value })
        }
        NodeKind::Approval { .. } => {
            let output = approval::decide(ctx, node, data, step).await?;
            if output.port == "approved" {
                approvals.insert(node.id.clone());
            }
            Ok(output)
        }
        NodeKind::Noop(_) => Ok(Output {
            port: "out",
            value: json!({}),
        }),
        NodeKind::StopAndError(_) => Err("STOP_AND_ERROR"),
        _ => Err("UNSUPPORTED_NODE"),
    }
}

// Visit even inactive predecessors before a join, executing only nodes reached on selected ports.
fn order(flow: &FlowDefinitionV1) -> Vec<&NodeSpec> {
    let mut nodes = BTreeMap::new();
    let mut incoming = BTreeMap::new();
    let mut successors = BTreeMap::<_, Vec<_>>::new();
    for node in &flow.nodes {
        nodes.insert(&node.id, node);
        incoming.insert(&node.id, 0usize);
    }
    for edge in &flow.edges {
        if edge.from != flow.trigger.id {
            *incoming.entry(&edge.to).or_default() += 1;
            successors.entry(&edge.from).or_default().push(&edge.to);
        }
    }
    let mut ready: BTreeSet<_> = incoming
        .iter()
        .filter_map(|(&id, &n)| (n == 0).then_some(id))
        .collect();
    let mut result = Vec::new();
    while let Some(id) = ready.pop_first() {
        result.push(nodes[id]);
        for &next in successors.get(id).into_iter().flatten() {
            let count = incoming.entry(next).or_default();
            *count -= 1;
            if *count == 0 {
                ready.insert(next);
            }
        }
    }
    result
}

#[workflow_methods]
impl FlowRun {
    #[signal(name = "ledger.decision")]
    pub fn ledger_decision(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: LedgerDecisionSignal,
    ) {
        self.approval.receive(signal);
    }

    #[run]
    pub async fn run(
        ctx: &mut WorkflowContext<Self>,
        mut input: FlowRunInput,
    ) -> WorkflowResult<Value> {
        let definition = input.definition.take();
        let flow = match serde_json::from_value::<FlowDefinitionV1>(definition) {
            Ok(flow)
                if !input.flow_version_id.is_empty()
                    && flow.slug == input.flow_slug
                    && validate_flow(&flow).valid =>
            {
                flow
            }
            _ => {
                Step::new(&input, "_definition")
                    .record(
                        ctx,
                        "failed",
                        "failed",
                        &Value::Null,
                        Some("INVALID_DEFINITION"),
                    )
                    .await?;
                return Err(ApplicationFailure::non_retryable("INVALID_DEFINITION").into());
            }
        };
        let mut data = json!({"trigger": input.trigger_event.take(), "steps": {}, "vars": {}});
        let mut approvals = BTreeSet::new();
        let mut routes = BTreeMap::<_, BTreeSet<_>>::new();
        for edge in &flow.edges {
            routes
                .entry((edge.from.as_str(), edge.port.as_str()))
                .or_default()
                .insert(edge.to.as_str());
        }
        let mut active = routes
            .remove(&(flow.trigger.id.as_str(), "out"))
            .unwrap_or_default();
        if active.is_empty() {
            Step::new(&input, &flow.trigger.id)
                .record(ctx, "succeeded", "succeeded", &Value::Null, None)
                .await?;
        }
        for node in order(&flow) {
            if !active.remove(node.id.as_str()) {
                continue;
            }
            let mut step = Step::new(&input, &node.id);
            let result = execute(ctx, node, &data, &mut step, &mut approvals).await;
            if ctx.cancellation_token().is_cancelled() || matches!(result, Err("CANCELLED")) {
                step.record(
                    ctx,
                    "cancelled",
                    "cancelled",
                    &json!({"decision":"cancelled"}),
                    None,
                )
                .await?;
                return Err(WorkflowTermination::cancelled());
            }
            let output = match result {
                Ok(output) => output,
                Err(code) => {
                    step.record(ctx, "failed", "failed", &Value::Null, Some(code))
                        .await?;
                    return Err(ApplicationFailure::non_retryable(code).into());
                }
            };
            if let Some(next) = routes.remove(&(node.id.as_str(), output.port)) {
                active.extend(next);
            }
            let status = if active.is_empty() {
                "succeeded"
            } else {
                "running"
            };
            step.record(ctx, "succeeded", status, &output.value, None)
                .await?;
            data["steps"][&node.id] = json!({"output":output.value});
        }
        Ok(json!({"status":"succeeded"}))
    }
}
