use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    future::Future,
    pin::Pin,
    task::Poll,
};

use crate::activities::{
    ExternalizeInput, ExternalizeRequest, FlowActivities, HydrateInput, LoopHttpKeyCheck,
    PartitionBlobInput, combine_batches,
};
use flows_data::{BlobRefEnvelope, DEFAULT_EXTERNALIZE_THRESHOLD_BYTES};
use flows_kernel::{
    expr::{
        TriggerIdentityContext, collect_for_each_trigger_identity,
        collect_subflow_trigger_identity, eval_expr, extract_step_refs, parse_expr,
    },
    ir::{Config, EdgeSpec, ExprOrString, InlineBody, NodeKind, NodeSpec, OnErrorStrategy},
    validate::needs_idempotency_key,
};
use futures::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    ChildWorkflowCancellationType, ChildWorkflowExecutionError, ChildWorkflowOptions,
    LocalActivityOptions, ParentClosePolicy, SignalWorkflowOptions, SyncWorkflowContext,
    WaitConditionOptions, WorkflowCancellationToken, WorkflowContext, WorkflowContextView,
    WorkflowIdReusePolicy, WorkflowResult, WorkflowTermination,
};

use super::{
    ChildApprovalPendingSignal, ConnectionsEventSignal, Execution, FlowRun, FlowRunInput,
    FlowRunV2, Graph, LedgerDecisionSignal, Output, State, Step, StepResult,
    actions::ActionIds,
    approval::STANDALONE_CHILD_APPROVAL_V1_PATCH,
    data::json_size,
    definition_requires_v2_worker, evidenced_termination,
    graph::{is_terminal_error_code, terminal_error_code},
    http_key_digest_16, qualified_http_node_key,
    step::{FailureEvidence, GOVERNED_TERMINAL_V1_PATCH, PARTIAL_FAILURE},
    template, termination,
};
use temporalio_common::protos::temporal::api::failure::v1::{Failure, failure::FailureInfo};

fn resolve_strict_subflow_pin(config: &serde_json::Map<String, Value>) -> Option<(&str, &str)> {
    let version = config
        .get("flowVersionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty())?;
    let slug = config
        .get("flowSlug")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            config
                .get("slug")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            config
                .get("definition")?
                .get("slug")?
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })?;
    Some((slug, version))
}

fn value_has_non_idempotent_http_nodes(
    nodes: &[Value],
    subflows: &BTreeMap<String, Value>,
    depth: usize,
) -> bool {
    if depth > 8 {
        return true;
    }
    for raw in nodes {
        let Some(obj) = raw.as_object() else {
            continue;
        };
        match obj.get("type").and_then(Value::as_str) {
            Some("http_request")
                if serde_json::from_value::<NodeSpec>(raw.clone())
                    .ok()
                    .is_some_and(|spec| needs_idempotency_key(&spec)) =>
            {
                return true;
            }
            Some("for_each") => {
                if let Some(body) = obj.get("body") {
                    if let Some(arr) = body.as_array()
                        && value_has_non_idempotent_http_nodes(arr, subflows, depth + 1)
                    {
                        return true;
                    }
                    if let Some(arr) = body.get("nodes").and_then(Value::as_array)
                        && value_has_non_idempotent_http_nodes(arr, subflows, depth + 1)
                    {
                        return true;
                    }
                }
            }
            Some("subflow") => {
                if let Some(def_nodes) = obj
                    .get("definition")
                    .and_then(|d| d.get("nodes"))
                    .and_then(Value::as_array)
                    && value_has_non_idempotent_http_nodes(def_nodes, subflows, depth + 1)
                {
                    return true;
                }
                if let Some((slug, version)) = resolve_strict_subflow_pin(obj)
                    && let Some(ext_nodes) = subflows
                        .get(&format!("{slug}:{version}"))
                        .and_then(|d| d.get("nodes"))
                        .and_then(Value::as_array)
                    && value_has_non_idempotent_http_nodes(ext_nodes, subflows, depth + 1)
                {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn definition_has_non_idempotent_http(
    definition: &Value,
    subflows: &BTreeMap<String, Value>,
) -> bool {
    definition
        .get("nodes")
        .and_then(Value::as_array)
        .is_some_and(|nodes| value_has_non_idempotent_http_nodes(nodes, subflows, 0))
}

fn value_may_wait_for_approval(
    nodes: &[Value],
    subflows: &BTreeMap<String, Value>,
    depth: usize,
) -> bool {
    if depth > 8 {
        return true;
    }
    for raw in nodes {
        let Some(obj) = raw.as_object() else {
            continue;
        };
        if obj.get("runMode").and_then(Value::as_str) == Some("manual") {
            return true;
        }
        match obj.get("type").and_then(Value::as_str) {
            Some("approval") => return true,
            Some("for_each") => {
                if let Some(body) = obj.get("body") {
                    if let Some(arr) = body.as_array()
                        && value_may_wait_for_approval(arr, subflows, depth + 1)
                    {
                        return true;
                    }
                    if let Some(arr) = body.get("nodes").and_then(Value::as_array)
                        && value_may_wait_for_approval(arr, subflows, depth + 1)
                    {
                        return true;
                    }
                }
            }
            Some("subflow") => {
                if let Some(def_nodes) = obj
                    .get("definition")
                    .and_then(|d| d.get("nodes"))
                    .and_then(Value::as_array)
                    && value_may_wait_for_approval(def_nodes, subflows, depth + 1)
                {
                    return true;
                }
                if let Some((slug, version)) = resolve_strict_subflow_pin(obj)
                    && let Some(ext_nodes) = subflows
                        .get(&format!("{slug}:{version}"))
                        .and_then(|d| d.get("nodes"))
                        .and_then(Value::as_array)
                    && value_may_wait_for_approval(ext_nodes, subflows, depth + 1)
                {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn body_may_wait_for_approval(body: &Body, subflows: &BTreeMap<String, Value>) -> bool {
    serde_json::to_value(&body.nodes)
        .ok()
        .and_then(|v| v.as_array().cloned())
        .is_some_and(|nodes| value_may_wait_for_approval(&nodes, subflows, 0))
}

type BoxedChildResult<'a> = Pin<Box<dyn Future<Output = Result<Value, ChildFailure>> + 'a>>;

async fn next_child_result(
    pending: &mut Vec<(usize, BoxedChildResult<'_>)>,
) -> (usize, Result<Value, ChildFailure>) {
    std::future::poll_fn(|cx| {
        for pos in 0..pending.len() {
            if let Poll::Ready(res) = pending[pos].1.as_mut().poll(cx) {
                let (idx, _) = pending.remove(pos);
                return Poll::Ready((idx, res));
            }
        }
        Poll::Pending
    })
    .await
}

#[derive(Default)]
struct BodyHttpWriteAnalysis {
    unconditional_checks: Vec<LoopHttpKeyCheck>,
    has_any_http_writes: bool,
}

fn analyze_body_http_writes(
    body: &Body,
    subflows: &BTreeMap<String, Value>,
    parent_scope: &str,
) -> BodyHttpWriteAnalysis {
    let body_node_ids: BTreeSet<&str> = body.nodes.iter().map(|n| n.id.as_str()).collect();
    let has_conditional_flow = body.nodes.iter().any(|n| {
        matches!(
            n.kind,
            NodeKind::Branch { .. }
                | NodeKind::Switch { .. }
                | NodeKind::Approval { .. }
                | NodeKind::HoldUntil { .. }
        ) || n.on_error.as_ref().is_some_and(|p| {
            matches!(
                p.strategy,
                OnErrorStrategy::Route | OnErrorStrategy::Continue
            )
        })
    });
    let mut out = BodyHttpWriteAnalysis::default();
    for node in &body.nodes {
        match &node.kind {
            NodeKind::HttpRequest { .. } if needs_idempotency_key(node) => {
                out.has_any_http_writes = true;
                let qualified = qualified_http_node_key(parent_scope, &node.id);
                let direct_static = !has_conditional_flow
                    && matches!(
                        &node.idempotency_key,
                        Some(ExprOrString::Expr(key_expr))
                            if parse_expr(&key_expr.source).ok().is_some_and(|parsed| {
                                extract_step_refs(&parsed)
                                    .iter()
                                    .all(|step_id| !body_node_ids.contains(step_id.as_str()))
                            })
                    );
                if direct_static && let Some(ExprOrString::Expr(key_expr)) = &node.idempotency_key {
                    out.unconditional_checks.push(LoopHttpKeyCheck {
                        qualified_node_id: qualified,
                        key_expr: key_expr.source.clone(),
                    });
                }
            }
            NodeKind::ForEach {
                body: nested_body, ..
            } => {
                let nested_has_http = match nested_body {
                    Some(InlineBody::Sequence(nodes)) | Some(InlineBody::Graph { nodes, .. }) => {
                        serde_json::to_value(nodes)
                            .ok()
                            .and_then(|v| v.as_array().cloned())
                            .is_some_and(|arr| {
                                value_has_non_idempotent_http_nodes(&arr, subflows, 1)
                            })
                    }
                    None => true,
                };
                if nested_has_http {
                    out.has_any_http_writes = true;
                }
            }
            NodeKind::Subflow(cfg) => {
                let mut sub_has_http = cfg
                    .get("definition")
                    .is_some_and(|def| definition_has_non_idempotent_http(def, subflows));
                if !sub_has_http
                    && let Some((slug, version)) = resolve_strict_subflow_pin(cfg)
                    && let Some(ext) = subflows.get(&format!("{slug}:{version}"))
                {
                    sub_has_http = definition_has_non_idempotent_http(ext, subflows);
                }
                if sub_has_http {
                    out.has_any_http_writes = true;
                }
            }
            _ => {}
        }
    }
    out
}

const INVALID: &str = "INVALID_FOREACH";
const MAX_FOREACH_ITEMS: usize = 10_000;
const MAX_BATCH_BYTES: usize = 1_048_576;

#[derive(Default)]
pub(super) struct ChildScope(String);

impl ChildScope {
    fn item(index: usize) -> Self {
        Self(format!(":{index}"))
    }

    pub(super) fn branch(&self, fork: &str, name: &str) -> Self {
        let name = name.replace('%', "%25").replace(':', "%3A");
        Self(format!("{}:branch:{fork}:{name}", self.0))
    }

    pub(super) fn id(&self, parent: &str, step: &str, suffix: &str) -> String {
        format!("{parent}:{step}{}:{suffix}", self.0)
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Body {
    entry: String,
    nodes: Vec<NodeSpec>,
    edges: Vec<EdgeSpec>,
}

impl Body {
    fn new(graph: &Graph<'_>, entry: &str, body: Option<&InlineBody>) -> StepResult<Self> {
        let (nodes, mut edges) = match body {
            Some(
                InlineBody::Sequence(nodes)
                | InlineBody::Graph {
                    nodes, edges: None, ..
                },
            ) => {
                let edges = nodes
                    .windows(2)
                    .map(|pair| EdgeSpec {
                        from: pair[0].id.clone(),
                        port: "out".into(),
                        to: pair[1].id.clone(),
                    })
                    .collect();
                (nodes.clone(), edges)
            }
            Some(InlineBody::Graph {
                nodes,
                edges: Some(edges),
                ..
            }) => (nodes.clone(), edges.clone()),
            None => {
                let mut reachable = graph.targets(entry, "item").collect::<BTreeSet<_>>();
                let mut nodes = Vec::new();
                for &node in &graph.ordered {
                    if reachable.contains(node.id.as_str()) {
                        nodes.push(node.clone());
                        reachable.extend(
                            graph
                                .edges
                                .iter()
                                .filter(|e| e.from == node.id)
                                .map(|e| e.to.as_str()),
                        );
                    }
                }
                let edges = graph
                    .edges
                    .iter()
                    .filter(|e| {
                        (e.from == entry && e.port == "item") || reachable.contains(e.from.as_str())
                    })
                    .cloned()
                    .collect();
                (nodes, edges)
            }
        };
        if !edges.iter().any(|e| e.from == entry) {
            let first = nodes.first().ok_or(INVALID)?;
            edges.push(EdgeSpec {
                from: entry.into(),
                port: "item".into(),
                to: first.id.clone(),
            });
        }
        Ok(Self {
            entry: entry.into(),
            nodes,
            edges,
        })
    }

    fn context(&self, data: &Value) -> StepResult<Value> {
        let inherited = data["steps"].as_object().ok_or(INVALID)?;
        let nodes = serde_json::to_value(&self.nodes).map_err(|_| INVALID)?;
        let mut pending = vec![(&nodes, true)];
        let mut needed = BTreeSet::new();
        while let Some((value, is_node)) = pending.pop() {
            match value {
                Value::Array(items) => pending.extend(items.iter().map(|item| (item, is_node))),
                Value::Object(map) => {
                    if let Some(source) = map.get("$expr").and_then(Value::as_str) {
                        let expr = parse_expr(source).map_err(|_| "INVALID_EXPRESSION")?;
                        needed.extend(extract_step_refs(&expr));
                    }
                    if let Some(path) = map.get("path").and_then(Value::as_str) {
                        if path == "steps" {
                            needed.extend(inherited.keys().cloned());
                        } else if let Some(id) = path
                            .strip_prefix("steps.")
                            .and_then(|s| s.split('.').next())
                        {
                            needed.insert(id.to_owned());
                        }
                    }
                    let kind = map.get("type").and_then(Value::as_str).filter(|_| is_node);
                    for (key, field) in map {
                        match (kind, key.as_str(), field) {
                            (Some("dedupe"), "keyExpr" | "key", Value::String(source)) => {
                                let expr = parse_expr(source).map_err(|_| "INVALID_EXPRESSION")?;
                                needed.extend(extract_step_refs(&expr));
                            }
                            (Some("subflow"), "definition", _) => continue,
                            (Some("for_each"), "body", Value::Object(body)) => {
                                pending.extend(body.iter().map(|(k, v)| (v, k == "nodes")));
                            }
                            (Some("for_each"), "body", _) => pending.push((field, true)),
                            _ => pending.push((field, false)),
                        }
                    }
                }
                _ => {}
            }
        }
        let steps: Config = needed
            .into_iter()
            .filter_map(|id| inherited.get(&id).map(|step| (id, step.clone())))
            .collect();
        Ok(json!({"trigger":data["trigger"], "vars":data["vars"], "steps":steps}))
    }
}

#[derive(Serialize, Deserialize)]
pub struct BatchInput {
    run: FlowRunInput,
    profile: String,
    body: Body,
    data: Value,
    start_index: usize,
    items: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    http_key_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    http_dedupe_run_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    http_dedupe_deadline_ms: Option<i64>,
}

#[derive(Default)]
struct BatchInherit {
    cancel: bool,
    person: Option<String>,
    inline_js: bool,
    strict_http: bool,
    trigger_identity: Option<TriggerIdentityContext>,
    http_key_scope: Option<String>,
    http_dedupe_run_scope: Option<String>,
    http_dedupe_deadline_ms: Option<i64>,
}

impl BatchInput {
    fn new(
        run: &FlowRunInput,
        profile: &str,
        body: &Body,
        context: &Value,
        start_index: usize,
        items: Value,
        inherit: BatchInherit,
    ) -> StepResult<Self> {
        let batch = Self {
            run: FlowRunInput {
                record_steps: Some(false),
                register_run: None,
                cancel_on_withdrawal: if inherit.cancel { Some(true) } else { None },
                person_key: inherit.person.or_else(|| run.person_key.clone()),
                inline_js_code: if inherit.inline_js { Some(true) } else { None },
                strict_http_v1: if inherit.strict_http {
                    Some(true)
                } else {
                    None
                },
                trigger_identity: if inherit.strict_http {
                    inherit.trigger_identity
                } else {
                    None
                },
                http_key_scope: None,
                http_dedupe_run_scope: None,
                http_dedupe_deadline_ms: None,
                ..run.clone()
            },
            profile: profile.to_owned(),
            body: body.clone(),
            data: context.clone(),
            start_index,
            items,
            http_key_scope: inherit.http_key_scope,
            http_dedupe_run_scope: inherit.http_dedupe_run_scope,
            http_dedupe_deadline_ms: inherit.http_dedupe_deadline_ms,
        };
        if json_size(&batch, MAX_BATCH_BYTES)
            .map_err(|_| INVALID)?
            .is_none()
        {
            return Err("PAYLOAD_TOO_LARGE");
        }
        Ok(batch)
    }
}

#[workflow]
#[derive(Default)]
pub struct FlowBatchChild {
    state: FlowRun,
    input: Option<BatchInput>,
}

impl State for FlowBatchChild {
    fn flow(&self) -> &FlowRun {
        &self.state
    }
    fn flow_mut(&mut self) -> &mut FlowRun {
        &mut self.state
    }
}

trait BatchState: State {
    fn take_batch_input(&mut self) -> Option<BatchInput>;
}

impl BatchState for FlowBatchChild {
    fn take_batch_input(&mut self) -> Option<BatchInput> {
        self.input.take()
    }
}

#[workflow]
#[derive(Default)]
pub struct FlowBatchChildV2(FlowBatchChild);

impl State for FlowBatchChildV2 {
    fn flow(&self) -> &FlowRun {
        self.0.flow()
    }
    fn flow_mut(&mut self) -> &mut FlowRun {
        self.0.flow_mut()
    }
}

impl BatchState for FlowBatchChildV2 {
    fn take_batch_input(&mut self) -> Option<BatchInput> {
        self.0.input.take()
    }
}

impl FlowBatchChild {
    fn from_input(input: BatchInput) -> Self {
        let cancel_on_withdrawal = input.run.cancel_on_withdrawal.unwrap_or(false)
            || input
                .run
                .definition
                .pointer("/tenant/consentPolicy/cancelOnWithdrawal")
                .and_then(Value::as_bool)
                .unwrap_or(false);
        let person_key = input.run.person();
        Self {
            state: FlowRun {
                org_id: Some(input.run.org_id.clone()),
                person_key,
                cancel_on_withdrawal,
                ..FlowRun::default()
            },
            input: Some(input),
        }
    }
}

#[workflow_methods]
impl FlowBatchChildV2 {
    #[init]
    fn new(_ctx: &WorkflowContextView, input: BatchInput) -> Self {
        Self(FlowBatchChild::from_input(input))
    }

    #[query(name = "org_id")]
    pub fn org_id(&self, _ctx: &WorkflowContextView) -> Option<String> {
        self.0.state.org_id.clone()
    }

    #[signal(name = "connections.event")]
    pub fn connections_event(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: ConnectionsEventSignal,
    ) {
        self.0.state.receive_event(signal);
    }

    #[signal(name = "ledger.decision")]
    pub fn ledger_decision(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: LedgerDecisionSignal,
    ) {
        self.0.state.receive_decision(signal);
    }

    #[signal(name = "flows.child_approval_pending")]
    pub fn child_approval_pending(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: ChildApprovalPendingSignal,
    ) {
        self.0.state.register_child_approval(signal);
    }

    #[run]
    pub async fn run(ctx: &mut WorkflowContext<Self>) -> WorkflowResult<Value> {
        run_batch_child(ctx).await
    }
}

#[workflow_methods]
impl FlowBatchChild {
    #[init]
    fn new(_ctx: &WorkflowContextView, input: BatchInput) -> Self {
        Self::from_input(input)
    }

    #[query(name = "org_id")]
    pub fn org_id(&self, _ctx: &WorkflowContextView) -> Option<String> {
        self.state.org_id.clone()
    }

    #[signal(name = "connections.event")]
    pub fn connections_event(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: ConnectionsEventSignal,
    ) {
        self.state.receive_event(signal);
    }

    #[signal(name = "ledger.decision")]
    pub fn ledger_decision(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: LedgerDecisionSignal,
    ) {
        self.state.receive_decision(signal);
    }

    #[signal(name = "flows.child_approval_pending")]
    pub fn child_approval_pending(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: ChildApprovalPendingSignal,
    ) {
        self.state.register_child_approval(signal);
    }

    #[run]
    pub async fn run(ctx: &mut WorkflowContext<Self>) -> WorkflowResult<Value> {
        run_batch_child(ctx).await
    }
}

async fn run_batch_child<W: BatchState>(ctx: &mut WorkflowContext<W>) -> WorkflowResult<Value> {
    let mut input = ctx
        .state_mut(|s| s.take_batch_input())
        .ok_or_else(|| termination(INVALID))?;
    input.run.validate_org().map_err(termination)?;
    input.run.record_steps = Some(false);
    let inline_js = input.run.inline_js_code == Some(true);
    let strict_http =
        input.run.strict_http_v1 == Some(true) && ctx.patched(super::HTTP_PAGINATION_V1_PATCH);
    let trigger_identity = if strict_http {
        input.run.trigger_identity.clone()
    } else {
        None
    };
    let initial_scope = input.http_key_scope.clone().unwrap_or_default();
    let initial_dedupe_scope = if strict_http {
        input.http_dedupe_run_scope.clone().unwrap_or_default()
    } else {
        String::new()
    };
    let initial_dedupe_deadline = if strict_http {
        input.http_dedupe_deadline_ms
    } else {
        None
    };
    ctx.state_mut(|s| {
        let flow = s.flow_mut();
        flow.inline_js_code = inline_js;
        flow.strict_http_v1 = strict_http;
        flow.trigger_identity = trigger_identity;
        flow.http_key_scope = initial_scope;
        flow.http_dedupe_run_scope = initial_dedupe_scope;
        flow.http_dedupe_deadline_ms = initial_dedupe_deadline;
    });
    let body = &input.body;
    let graph =
        Graph::new(&body.entry, &body.nodes, &body.edges, &input.profile).map_err(termination)?;
    let mut exec = Execution::new(ctx, &input.run, &graph);
    let roots = graph
        .targets(&body.entry, "item")
        .chain(graph.targets(&body.entry, "out"))
        .collect::<BTreeSet<_>>();
    let raw_items = if input.items.get("$blobRef").is_some() {
        let options = LocalActivityOptions::builder()
            .schedule_to_close_timeout(input.run.timeout())
            .include_arguments_in_marker(false)
            .cancellation_token(exec.cancel.clone())
            .build();
        ctx.execute_local_activity(
            FlowActivities::hydrate_blob,
            HydrateInput {
                org_id: input.run.org_id.clone(),
                value: input.items,
            },
            options,
        )
        .await
        .map_err(|_| termination("BLOB_NOT_FOUND"))?
    } else {
        input.items
    };
    let Value::Array(items) = raw_items else {
        return Err(termination(INVALID));
    };
    let mut results = Vec::with_capacity(items.len());
    let mut data = input.data;
    let body_has_external = body_has_external_capable_nodes(&body.nodes);
    for (local_idx, item) in items.into_iter().enumerate() {
        let index = input
            .start_index
            .checked_add(local_idx)
            .ok_or_else(|| termination(INVALID))?;
        exec.scope = ChildScope::item(index);
        data["loop"] = json!({"item":item,"index":index});
        let value = exec
            .walk(roots.clone(), &mut data)
            .await
            .map_err(|code| child_termination(ctx, code))?;
        results.push(value.unwrap_or_default());
        let steps = data["steps"]
            .as_object_mut()
            .ok_or_else(|| termination(INVALID))?;
        for node in &body.nodes {
            steps.remove(&node.id);
        }
        ctx.state_mut(|s| s.flow_mut().finish_loop_item());
    }
    let child_provenance = graph.take_provenance();
    let items = exec
        .child_value(Value::Array(results))
        .await
        .map_err(|code| child_termination(ctx, code))?;
    let completed = ctx.state(|s| s.flow().completed_action_ids.clone());
    let has_completed = !completed.is_empty() && ctx.patched(GOVERNED_TERMINAL_V1_PATCH);
    let include_provenance = body_has_external && ctx.patched(FOR_EACH_CHILD_PROVENANCE_V1_PATCH);
    if !has_completed && !include_provenance {
        return Ok(items);
    }
    if include_provenance {
        let empty = ActionIds::default();
        return Ok(seal_batch_with_provenance(
            items,
            if has_completed { &completed } else { &empty },
            Some(child_provenance),
        ));
    }
    Ok(seal_batch(items, &completed))
}

pub(super) const FOR_EACH_CHILD_PROVENANCE_V1_PATCH: &str = "for_each_child_provenance_v1";
const GOVERNED_BATCH: &str = "$governedBatch";
const CHILD_PROVENANCE_FIELD: &str = "childProvenance";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ChildProvenance {
    #[serde(default)]
    pub(super) simulated_count: u64,
    #[serde(default)]
    pub(super) live_count: u64,
    #[serde(default)]
    pub(super) unattested_count: u64,
}

impl ChildProvenance {
    pub(super) fn merge(&mut self, other: Self) {
        self.simulated_count = self.simulated_count.saturating_add(other.simulated_count);
        self.live_count = self.live_count.saturating_add(other.live_count);
        self.unattested_count = self.unattested_count.saturating_add(other.unattested_count);
    }
}

fn json_nodes_have_external_capable(nodes: &[Value], depth: usize) -> bool {
    if depth > 8 {
        return true;
    }
    for raw in nodes {
        let Some(obj) = raw.as_object() else {
            continue;
        };
        if obj
            .get("tool")
            .and_then(Value::as_str)
            .is_some_and(|t| !t.trim().is_empty())
        {
            return true;
        }
        match obj.get("type").and_then(Value::as_str) {
            Some(
                "connect_tool" | "refresh_entity" | "http_request" | "query" | "approval" | "llm"
                | "agent" | "agent_loop" | "cli",
            ) => return true,
            Some("for_each") => match obj.get("body") {
                Some(Value::Array(arr)) => {
                    if json_nodes_have_external_capable(arr, depth + 1) {
                        return true;
                    }
                }
                Some(Value::Object(body)) => {
                    if body
                        .get("nodes")
                        .and_then(Value::as_array)
                        .is_some_and(|arr| json_nodes_have_external_capable(arr, depth + 1))
                    {
                        return true;
                    }
                }
                _ => return true,
            },
            Some("subflow") => {
                let inline_nodes = obj
                    .get("definition")
                    .and_then(|d| d.get("nodes"))
                    .and_then(Value::as_array)
                    .or_else(|| {
                        obj.get("subflow")
                            .and_then(|s| s.get("nodes"))
                            .and_then(Value::as_array)
                    });
                match inline_nodes {
                    Some(arr) => {
                        if json_nodes_have_external_capable(arr, depth + 1) {
                            return true;
                        }
                    }
                    None => return true,
                }
            }
            _ => {}
        }
    }
    false
}

pub(super) fn node_is_external_capable(node: &NodeSpec, depth: usize) -> bool {
    if depth > 8 {
        return true;
    }
    match &node.kind {
        NodeKind::ConnectTool { .. }
        | NodeKind::Query { .. }
        | NodeKind::RefreshEntity { .. }
        | NodeKind::Approval { .. }
        | NodeKind::HttpRequest { .. }
        | NodeKind::Agent { .. }
        | NodeKind::AgentLoop(_)
        | NodeKind::Llm(_)
        | NodeKind::Cli { .. } => true,
        NodeKind::ForEach { body, .. } => match body {
            Some(InlineBody::Sequence(nodes)) | Some(InlineBody::Graph { nodes, .. }) => {
                nodes.iter().any(|n| node_is_external_capable(n, depth + 1))
            }
            None => true,
        },
        NodeKind::Subflow(config) => {
            let inline_nodes = config
                .get("definition")
                .and_then(|d| d.get("nodes"))
                .and_then(Value::as_array)
                .or_else(|| {
                    config
                        .get("subflow")
                        .and_then(|s| s.get("nodes"))
                        .and_then(Value::as_array)
                });
            match inline_nodes {
                Some(arr) => json_nodes_have_external_capable(arr, depth + 1),
                None => true,
            }
        }
        _ => false,
    }
}

fn body_has_external_capable_nodes(nodes: &[NodeSpec]) -> bool {
    nodes.iter().any(|node| node_is_external_capable(node, 0))
}

fn seal_batch(items: Value, completed: &ActionIds) -> Value {
    seal_batch_with_provenance(items, completed, None)
}

fn seal_batch_with_provenance(
    items: Value,
    completed: &ActionIds,
    child_provenance: Option<ChildProvenance>,
) -> Value {
    let mut batch = json!({"items": items});
    completed.seal_into(&mut batch);
    if let Some(provenance) = child_provenance
        && let Some(fields) = batch.as_object_mut()
    {
        fields.insert(CHILD_PROVENANCE_FIELD.into(), json!(provenance));
    }
    json!({GOVERNED_BATCH: batch})
}

#[cfg(test)]
fn open_batch(value: Value) -> StepResult<(Value, ActionIds)> {
    let (items, completed, _) = open_batch_with_provenance(value)?;
    Ok((items, completed))
}

fn open_batch_with_provenance(
    value: Value,
) -> StepResult<(Value, ActionIds, Option<ChildProvenance>)> {
    let Value::Object(mut sealed) = value else {
        return Ok((value, ActionIds::default(), None));
    };
    let Some(mut batch) = sealed.remove(GOVERNED_BATCH) else {
        return Ok((Value::Object(sealed), ActionIds::default(), None));
    };
    let completed = ActionIds::open(&batch).ok_or(INVALID)?;
    let provenance = match batch.get_mut(CHILD_PROVENANCE_FIELD).map(Value::take) {
        Some(raw) => Some(serde_json::from_value::<ChildProvenance>(raw).map_err(|_| INVALID)?),
        None => None,
    };
    let items = batch.get_mut("items").map(Value::take).ok_or(INVALID)?;
    Ok((items, completed, provenance))
}

pub(super) fn after_completed_mutations(
    failure: ChildFailure,
    completed: &ActionIds,
    governed_terminal: impl Fn() -> bool,
) -> ChildFailure {
    if completed.is_empty() || failure.code == "CONSENT_WITHDRAWN" || !governed_terminal() {
        return failure;
    }
    let mut evidence = FailureEvidence {
        completed_action_ids: completed.clone(),
        ..FailureEvidence::default()
    };
    if let Some(reported) = failure.evidence {
        evidence.merge(*reported);
    }
    if is_terminal_error_code(failure.code) {
        return ChildFailure::evidenced(failure.code, Some(evidence));
    }
    evidence
        .cause
        .get_or_insert_with(|| failure.code.to_owned());
    ChildFailure::evidenced(PARTIAL_FAILURE, Some(evidence))
}

fn termination_after_mutations(
    code: &'static str,
    completed: &ActionIds,
    evidence: Option<FailureEvidence>,
    detail: Option<String>,
    governed_terminal: impl Fn() -> bool,
) -> WorkflowTermination {
    let failure = after_completed_mutations(
        ChildFailure::evidenced(code, evidence),
        completed,
        governed_terminal,
    );
    evidenced_termination(
        failure.code,
        failure.evidence.map(|evidence| *evidence),
        detail,
    )
}

pub(super) fn child_termination<W: State>(
    ctx: &WorkflowContext<W>,
    code: &'static str,
) -> WorkflowTermination {
    let (completed, evidence, detail) = ctx.state(|s| {
        let flow = s.flow();
        (
            flow.completed_action_ids.clone(),
            flow.failure_evidence.clone(),
            flow.error_detail.clone(),
        )
    });
    let detail = detail.filter(|_| ctx.patched(super::step::ERROR_DETAIL_V1_PATCH));
    termination_after_mutations(code, &completed, evidence, detail, || {
        ctx.patched(GOVERNED_TERMINAL_V1_PATCH)
    })
}

fn root_keeps_cancellation(code: &str, workflow_cancelled: bool) -> bool {
    code == "CANCELLED" && workflow_cancelled
}

pub(super) fn root_termination<W: State>(
    ctx: &WorkflowContext<W>,
    code: &'static str,
) -> WorkflowTermination {
    if root_keeps_cancellation(code, ctx.cancellation_token().is_cancelled()) {
        return termination(code);
    }
    child_termination(ctx, code)
}

fn fail_wave(
    step: &mut Step<'_>,
    failure: ChildFailure,
    completed: &ActionIds,
    governed_terminal: impl Fn() -> bool,
) -> &'static str {
    step.fail_from_child(after_completed_mutations(
        failure,
        completed,
        governed_terminal,
    ))
}

fn cancelled_subflow(
    result: &Value,
    completed: &ActionIds,
    governed_terminal: impl Fn() -> bool,
) -> Option<ChildFailure> {
    if result.get("status").and_then(Value::as_str) != Some("cancelled") || !governed_terminal() {
        return None;
    }
    Some(after_completed_mutations(
        ChildFailure::bare("CANCELLED"),
        completed,
        || true,
    ))
}

enum ChildOutput {
    Inline(Value),
    Store(ExternalizeRequest),
}

impl ChildOutput {
    fn new(org: &str, value: Value) -> StepResult<Self> {
        if json_size(&value, DEFAULT_EXTERNALIZE_THRESHOLD_BYTES)?.is_some() {
            return Ok(Self::Inline(value));
        }
        Ok(Self::Store(
            ExternalizeInput {
                org_id: org.into(),
                value,
                threshold_bytes: None,
            }
            .into(),
        ))
    }

    fn for_each(org: &str, batches: Vec<Value>) -> StepResult<Self> {
        if batches.iter().any(|batch| batch.get("$blobRef").is_some()) {
            return Ok(Self::Store(ExternalizeRequest::ForEach {
                org_id: org.into(),
                batches,
            }));
        }
        Self::new(org, combine_batches(batches).map_err(|_| INVALID)?)
    }

    fn subflow(org: &str, mut result: Value) -> StepResult<Self> {
        let value = result.get_mut("output").map(Value::take).unwrap_or(result);
        Self::new(org, value)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct ChildFailure {
    pub(super) code: &'static str,
    pub(super) evidence: Option<Box<FailureEvidence>>,
}

impl ChildFailure {
    pub(super) fn evidenced(code: &'static str, evidence: Option<FailureEvidence>) -> Self {
        Self {
            code,
            evidence: evidence.map(Box::new),
        }
    }

    pub(super) fn bare(code: &'static str) -> Self {
        Self {
            code,
            evidence: None,
        }
    }
}

const CHILD_VERBATIM: [&str; 6] = [
    "LEDGER_COMPLETION_UNCONFIRMED",
    "GOVERNED_OUTCOME_UNKNOWN",
    PARTIAL_FAILURE,
    "DUPLICATE_IDEMPOTENCY_KEY",
    "IDEMPOTENCY_WINDOW_EXCEEDED",
    "FORBIDDEN_SECRET_PROFILE",
];

fn child_error(
    error: ChildWorkflowExecutionError,
    governed_terminal: impl Fn() -> bool,
) -> ChildFailure {
    if error.as_cancelled().is_some() {
        return ChildFailure::bare("CANCELLED");
    }
    child_failure(error.failure(), governed_terminal)
}

fn child_evidence(failure: &Failure) -> Option<FailureEvidence> {
    let Some(FailureInfo::ApplicationFailureInfo(application)) = &failure.failure_info else {
        return None;
    };
    let payload = application.details.as_ref()?.payloads.first()?;
    serde_json::from_slice(&payload.data).ok()
}

fn child_failure(
    mut cause: Option<&Failure>,
    governed_terminal: impl Fn() -> bool,
) -> ChildFailure {
    while let Some(failure) = cause {
        let message = failure.message.as_str();
        let app_type = match &failure.failure_info {
            Some(FailureInfo::ApplicationFailureInfo(app)) if !app.r#type.is_empty() => {
                Some(app.r#type.as_str())
            }
            _ => None,
        };
        let code = CHILD_VERBATIM
            .into_iter()
            .find(|code| *code == message || app_type == Some(*code))
            .or_else(|| {
                app_type
                    .and_then(terminal_error_code)
                    .or_else(|| terminal_error_code(message))
                    .filter(|_| governed_terminal())
            });
        if let Some(code) = code {
            return ChildFailure::evidenced(
                code,
                child_evidence(failure).filter(|_| is_terminal_error_code(code)),
            );
        }
        cause = failure.cause.as_deref();
    }
    ChildFailure::bare("CHILD_WORKFLOW_FAILED")
}

const WAVE_SEVERITY: [&str; 3] = [
    "LEDGER_COMPLETION_UNCONFIRMED",
    "GOVERNED_OUTCOME_UNKNOWN",
    PARTIAL_FAILURE,
];
const WAVE_PRECEDENCE: [&str; 2] = ["DUPLICATE_IDEMPOTENCY_KEY", "CANCELLED"];

fn wave_failure(outputs: &[Result<Value, ChildFailure>]) -> Option<ChildFailure> {
    let failures = || outputs.iter().filter_map(|output| output.as_ref().err());
    let failed = |code: &&str| failures().any(|failure| failure.code == *code);
    let code = WAVE_SEVERITY
        .into_iter()
        .find(failed)
        .or_else(|| {
            failures()
                .map(|failure| failure.code)
                .find(|code| is_terminal_error_code(code))
        })
        .or_else(|| WAVE_PRECEDENCE.into_iter().find(failed))
        .or_else(|| failures().map(|failure| failure.code).next())?;
    let mut evidence = None::<FailureEvidence>;
    for reported in failures().filter_map(|failure| failure.evidence.clone()) {
        evidence.get_or_insert_default().merge(*reported);
    }
    Some(ChildFailure::evidenced(code, evidence))
}

#[cfg(test)]
fn collect_wave(
    outputs: Vec<Result<Value, ChildFailure>>,
    completed: &mut ActionIds,
) -> Vec<Result<Value, ChildFailure>> {
    let mut ignored_provenance = None;
    collect_wave_with_provenance(outputs, completed, &mut ignored_provenance)
}

fn collect_wave_with_provenance(
    outputs: Vec<Result<Value, ChildFailure>>,
    completed: &mut ActionIds,
    child_provenance: &mut Option<ChildProvenance>,
) -> Vec<Result<Value, ChildFailure>> {
    outputs
        .into_iter()
        .map(|output| {
            let (items, action_ids, batch_provenance) =
                open_batch_with_provenance(output?).map_err(ChildFailure::bare)?;
            completed.extend(&action_ids);
            if let Some(aggregate) = child_provenance.as_mut() {
                match batch_provenance {
                    Some(prov) => aggregate.merge(prov),
                    None => *child_provenance = None,
                }
            }
            Ok(items)
        })
        .collect()
}

fn size(extra: &Config, key: &str, default: usize, max: u64) -> StepResult<usize> {
    match extra.get(key) {
        None => Ok(default),
        Some(value) => value
            .as_u64()
            .filter(|n| (1..=max).contains(n))
            .map(|n| n as usize)
            .ok_or(INVALID),
    }
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn child_value(&self, value: Value) -> StepResult<Value> {
        self.persist_child(ChildOutput::new(&self.run.org_id, value)?)
            .await
    }

    async fn persist_child(&self, output: ChildOutput) -> StepResult<Value> {
        let request = match output {
            ChildOutput::Inline(value) => return Ok(value),
            ChildOutput::Store(request) => request,
        };
        // A remote activity would put its entire input into ActivityTaskScheduled.
        // Only the compact result belongs in the local activity marker.
        let options = LocalActivityOptions::builder()
            .schedule_to_close_timeout(self.run.timeout())
            .include_arguments_in_marker(false)
            .cancellation_token(self.cancel.clone())
            .build();
        let value = self
            .ctx
            .execute_local_activity(FlowActivities::externalize_blob, request, options)
            .await
            .map_err(|_| "BLOB_EXTERNALIZATION_FAILED")?;
        let envelope = BlobRefEnvelope::deserialize(&value).map_err(|_| "INVALID_BLOB_REF")?;
        if envelope.blob_ref.org_id != self.run.org_id
            || json_size(&value, 255)
                .map_err(|_| "INVALID_BLOB_REF")?
                .is_none()
        {
            return Err("INVALID_BLOB_REF");
        }
        Ok(value)
    }

    async fn run_approval_forwarding_wave(
        &self,
        wave_specs: Vec<(String, BatchInput, ChildWorkflowOptions)>,
        batch_uses_v2: bool,
    ) -> Vec<Result<Value, ChildFailure>> {
        enum StartedChildSlot<'a> {
            Started {
                pos: usize,
                workflow_id: String,
                run_id: String,
                result_fut: BoxedChildResult<'a>,
            },
            StartFailed {
                pos: usize,
                workflow_id: String,
            },
        }
        enum BatchWaveEvent {
            ChildDone(usize, Result<Value, ChildFailure>),
            DecisionReady,
            Cancelled,
        }

        let wave_len = wave_specs.len();
        let mut decision_cursor = self.ctx.state(|s| s.flow().child_decision_cursor());
        for (workflow_id, _, _) in &wave_specs {
            self.ctx
                .state_mut(|s| s.flow_mut().register_batch_child(workflow_id.clone()));
        }

        let start_futs = wave_specs.into_iter().enumerate().map(
            |(pos, (workflow_id, batch, opts))| async move {
                if batch_uses_v2 {
                    match self
                        .ctx
                        .start_child_workflow(FlowBatchChildV2::run, batch, opts)
                        .await
                    {
                        Ok(child) => {
                            let run_id = child.run_id.clone();
                            let ctx = self.ctx;
                            let result_fut: BoxedChildResult<'_> = Box::pin(async move {
                                child.result().await.map_err(|error| {
                                    child_error(error, || ctx.patched(GOVERNED_TERMINAL_V1_PATCH))
                                })
                            });
                            StartedChildSlot::Started {
                                pos,
                                workflow_id,
                                run_id,
                                result_fut,
                            }
                        }
                        Err(_) => StartedChildSlot::StartFailed { pos, workflow_id },
                    }
                } else {
                    match self
                        .ctx
                        .start_child_workflow(FlowBatchChild::run, batch, opts)
                        .await
                    {
                        Ok(child) => {
                            let run_id = child.run_id.clone();
                            let ctx = self.ctx;
                            let result_fut: BoxedChildResult<'_> = Box::pin(async move {
                                child.result().await.map_err(|error| {
                                    child_error(error, || ctx.patched(GOVERNED_TERMINAL_V1_PATCH))
                                })
                            });
                            StartedChildSlot::Started {
                                pos,
                                workflow_id,
                                run_id,
                                result_fut,
                            }
                        }
                        Err(_) => StartedChildSlot::StartFailed { pos, workflow_id },
                    }
                }
            },
        );

        let started = join_all(start_futs).await;
        let mut slot_outputs: Vec<Option<Result<Value, ChildFailure>>> =
            (0..wave_len).map(|_| None).collect();
        let mut active_children: BTreeMap<usize, (String, String)> = BTreeMap::new();
        let mut pending_results: Vec<(usize, BoxedChildResult<'_>)> = Vec::with_capacity(wave_len);

        for slot in started {
            match slot {
                StartedChildSlot::Started {
                    pos,
                    workflow_id,
                    run_id,
                    result_fut,
                } => {
                    active_children.insert(pos, (workflow_id, run_id));
                    pending_results.push((pos, result_fut));
                }
                StartedChildSlot::StartFailed { pos, workflow_id } => {
                    self.ctx
                        .state_mut(|s| s.flow_mut().unregister_batch_child(&workflow_id));
                    slot_outputs[pos] = Some(Err(ChildFailure::bare("CHILD_START_FAILED")));
                }
            }
        }

        while !pending_results.is_empty() {
            let event = if self.cancel.is_cancelled() {
                let (pos, res) = next_child_result(&mut pending_results).await;
                BatchWaveEvent::ChildDone(pos, res)
            } else {
                let wait_cancel = self.cancel.child_token();
                let wait_opts = WaitConditionOptions::builder()
                    .cancellation_token(wait_cancel.clone())
                    .build();
                let ev = tokio::select! {
                    biased;
                    (pos, res) = next_child_result(&mut pending_results) => {
                        BatchWaveEvent::ChildDone(pos, res)
                    }
                    wait = self.ctx.wait_condition_with_options(
                        |s| s.flow().has_child_decision_since(decision_cursor),
                        wait_opts,
                    ) => match wait {
                        Ok(()) => BatchWaveEvent::DecisionReady,
                        Err(_) => BatchWaveEvent::Cancelled,
                    }
                };
                wait_cancel.cancel();
                ev
            };

            match event {
                BatchWaveEvent::ChildDone(pos, res) => {
                    slot_outputs[pos] = Some(res);
                    if let Some((workflow_id, _)) = active_children.remove(&pos) {
                        self.ctx
                            .state_mut(|s| s.flow_mut().unregister_batch_child(&workflow_id));
                    }
                }
                BatchWaveEvent::DecisionReady => {
                    let (next_cursor, decisions) = self
                        .ctx
                        .state(|s| s.flow().take_child_decisions_since(decision_cursor));
                    decision_cursor = next_cursor;
                    let mut signal_futs = Vec::new();
                    for signal in decisions {
                        if self
                            .ctx
                            .state(|s| s.flow().is_child_action_forwarded(&signal.action_id))
                        {
                            continue;
                        }
                        let routed = self
                            .ctx
                            .state(|s| s.flow().child_approval_target(&signal.action_id));
                        let targets: Vec<(String, String)> = match routed {
                            Some(target_wf_id) => {
                                if let Some((wf_id, run_id)) = active_children
                                    .values()
                                    .find(|(wf_id, _)| wf_id == &target_wf_id)
                                {
                                    self.ctx.state_mut(|s| {
                                        s.flow_mut().mark_child_action_forwarded(&signal.action_id);
                                    });
                                    vec![(wf_id.clone(), run_id.clone())]
                                } else {
                                    // Owned by a sibling concurrent for_each wave or already completed.
                                    Vec::new()
                                }
                            }
                            None => active_children.values().cloned().collect(),
                        };
                        for (target_wf_id, target_run_id) in targets {
                            let opts = SignalWorkflowOptions::builder()
                                .cancellation_token(self.cancel.clone())
                                .build();
                            signal_futs.push(
                                self.ctx
                                    .external_workflow(target_wf_id, Some(target_run_id))
                                    .signal(FlowBatchChild::ledger_decision, signal.clone(), opts),
                            );
                        }
                    }
                    if !signal_futs.is_empty() {
                        let _ = join_all(signal_futs).await;
                    }
                }
                BatchWaveEvent::Cancelled => {}
            }
        }

        slot_outputs
            .into_iter()
            .map(|slot| slot.unwrap_or_else(|| Err(ChildFailure::bare("CHILD_WORKFLOW_FAILED"))))
            .collect()
    }

    pub(super) async fn for_each(
        &self,
        body: Option<&InlineBody>,
        extra: &Config,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let explicit_batch_size = extra.contains_key("batchSize");
        let mut batch_size = size(extra, "batchSize", 25, 100)?;
        let concurrency = size(extra, "maxConcurrency", 5, 20)?;
        let raw_items = template(extra.get("items").ok_or(INVALID)?, data).map_err(|_| INVALID)?;
        let (
            parent_cancel,
            parent_person,
            parent_inline_js,
            parent_strict_http,
            parent_trigger_identity,
            parent_key_scope,
            parent_dedupe_scope,
            parent_dedupe_deadline,
        ) = self.ctx.state(|s| {
            let flow = s.flow();
            (
                flow.cancel_on_withdrawal,
                flow.person_key.clone(),
                flow.inline_js_code,
                flow.strict_http_v1,
                flow.trigger_identity.clone(),
                flow.http_key_scope.clone(),
                flow.http_dedupe_run_scope.clone(),
                flow.http_dedupe_deadline_ms,
            )
        });
        let inspected_body = Body::new(self.graph, step.id, body).ok();
        let body_has_approval = inspected_body
            .as_ref()
            .is_some_and(|b| body_may_wait_for_approval(b, &self.run.subflows));
        let forward_child_approvals =
            body_has_approval && self.ctx.patched(STANDALONE_CHILD_APPROVAL_V1_PATCH);
        if !explicit_batch_size && forward_child_approvals {
            batch_size = 1;
        }
        let dedupe_patched = parent_strict_http && !parent_dedupe_scope.is_empty();
        let prebuilt_body = if dedupe_patched {
            inspected_body.clone()
        } else {
            None
        };
        let prebuilt_context = match &prebuilt_body {
            Some(b) => b.context(data).ok(),
            None => None,
        };
        let body_http_analysis = prebuilt_body
            .as_ref()
            .map(|b| analyze_body_http_writes(b, &self.run.subflows, &parent_key_scope))
            .unwrap_or_default();
        let (total_count, batch_payloads): (usize, Vec<Value>) =
            if raw_items.get("$blobRef").is_some()
                && self.ctx.patched(super::BLOB_CONSUMER_V1_PATCH)
            {
                let mut opts = self.run.options(None);
                opts.cancellation_token = Some(step.cancel.clone());
                let (http_key_checks, context) =
                    if dedupe_patched && !body_http_analysis.unconditional_checks.is_empty() {
                        (
                            body_http_analysis.unconditional_checks.clone(),
                            prebuilt_context.clone(),
                        )
                    } else {
                        (Vec::new(), None)
                    };
                let partitioned = self
                    .ctx
                    .execute_activity(
                        FlowActivities::partition_blob,
                        PartitionBlobInput {
                            org_id: self.run.org_id.clone(),
                            value: raw_items,
                            batch_size,
                            max_items: MAX_FOREACH_ITEMS,
                            http_key_checks,
                            context,
                        },
                        opts,
                    )
                    .await
                    .map_err(|err| step.activity_error(self.ctx, err))?;
                (partitioned.count, partitioned.batches)
            } else {
                let items = parse_loop_items(raw_items)?;
                if dedupe_patched
                    && !items.is_empty()
                    && !body_http_analysis.unconditional_checks.is_empty()
                    && let Some(ctx_val) = prebuilt_context.as_ref()
                {
                    let compiled = body_http_analysis
                        .unconditional_checks
                        .iter()
                        .map(|check| {
                            parse_expr(&check.key_expr)
                                .map(|expr| (check.qualified_node_id.as_str(), expr))
                                .map_err(|_| "INVALID_IDEMPOTENCY_KEY")
                        })
                        .collect::<StepResult<Vec<_>>>()?;
                    let mut local_seen: BTreeMap<&str, HashSet<[u8; 16]>> = BTreeMap::new();
                    let mut iter_data = ctx_val.clone();
                    for (index, item) in items.iter().enumerate() {
                        iter_data["loop"] = json!({"index": index, "item": item});
                        for (node_key, expr) in &compiled {
                            if let Ok(Value::String(raw_key)) = eval_expr(expr, &iter_data) {
                                if raw_key.trim().is_empty() {
                                    continue;
                                }
                                let digest = http_key_digest_16(&raw_key);
                                if !local_seen.entry(*node_key).or_default().insert(digest) {
                                    return Err("DUPLICATE_IDEMPOTENCY_KEY");
                                }
                            }
                        }
                    }
                }
                let count = items.len();
                let chunks = items
                    .chunks(batch_size)
                    .map(|slice| Value::Array(slice.to_vec()))
                    .collect();
                (count, chunks)
            };
        let batches = batch_payloads.len();
        let mut results = Vec::with_capacity(batches);
        let mut completed = ActionIds::default();
        let governed_terminal = || self.ctx.patched(GOVERNED_TERMINAL_V1_PATCH);
        step.input =
            json!({"count":total_count,"batchSize":batch_size,"maxConcurrency":concurrency});
        if !batch_payloads.is_empty() {
            let body = match prebuilt_body.or(inspected_body) {
                Some(b) => b,
                None => Body::new(self.graph, step.id, body)?,
            };
            let track_child_provenance = body_has_external_capable_nodes(&body.nodes);
            let mut child_provenance = track_child_provenance.then(ChildProvenance::default);
            let context = match prebuilt_context {
                Some(c) => c,
                None => body.context(data)?,
            };
            let batch_trigger_identity = if parent_strict_http {
                collect_for_each_trigger_identity(
                    extra.get("items"),
                    data,
                    parent_trigger_identity.as_ref(),
                )
            } else {
                None
            };
            let track_http_dedupe = dedupe_patched && body_http_analysis.has_any_http_writes;
            let batch_uses_v2 = parent_strict_http
                && (track_http_dedupe
                    || serde_json::to_value(&body.nodes).is_ok_and(|nodes| {
                        definition_requires_v2_worker(&json!({"nodes": nodes}), &self.run.subflows)
                    }));
            let pre_reg_patched = self.ctx.patched(super::CHILD_PRE_REGISTER_V1_PATCH);
            let inherit_cancel = parent_cancel && pre_reg_patched;
            let inherit_person = if pre_reg_patched { parent_person } else { None };
            for start in (0..batches).step_by(concurrency) {
                if self.cancel.is_cancelled() {
                    return Err(fail_wave(
                        step,
                        ChildFailure::bare("CANCELLED"),
                        &completed,
                        governed_terminal,
                    ));
                }
                let wave_specs = (start..(start + concurrency).min(batches))
                    .map(|idx| {
                        let start_index = idx * batch_size;
                        let batch = BatchInput::new(
                            self.run,
                            self.graph.profile,
                            &body,
                            &context,
                            start_index,
                            batch_payloads[idx].clone(),
                            BatchInherit {
                                cancel: inherit_cancel,
                                person: inherit_person.clone(),
                                inline_js: parent_inline_js,
                                strict_http: parent_strict_http,
                                trigger_identity: batch_trigger_identity.clone(),
                                http_key_scope: if track_http_dedupe && !parent_key_scope.is_empty()
                                {
                                    Some(parent_key_scope.clone())
                                } else {
                                    None
                                },
                                http_dedupe_run_scope: if track_http_dedupe {
                                    Some(parent_dedupe_scope.clone())
                                } else {
                                    None
                                },
                                http_dedupe_deadline_ms: if track_http_dedupe {
                                    parent_dedupe_deadline
                                } else {
                                    None
                                },
                            },
                        )?;
                        let id =
                            self.scope
                                .id(self.ctx.workflow_id(), step.id, &format!("batch:{idx}"));
                        let opts = child_options(id.clone(), &self.cancel, true, false);
                        Ok((id, batch, opts))
                    })
                    .collect::<StepResult<Vec<_>>>();
                let wave_specs = match wave_specs {
                    Ok(wave_specs) => wave_specs,
                    Err(code) => {
                        return Err(fail_wave(
                            step,
                            ChildFailure::bare(code),
                            &completed,
                            governed_terminal,
                        ));
                    }
                };
                let raw_outputs = if forward_child_approvals {
                    self.run_approval_forwarding_wave(wave_specs, batch_uses_v2)
                        .await
                } else {
                    let wave = wave_specs.into_iter().map(|(_, batch, opts)| async move {
                        if batch_uses_v2 {
                            let child = self
                                .ctx
                                .start_child_workflow(FlowBatchChildV2::run, batch, opts)
                                .await
                                .map_err(|_| ChildFailure::bare("CHILD_START_FAILED"))?;
                            child.result().await.map_err(|error| {
                                child_error(error, || self.ctx.patched(GOVERNED_TERMINAL_V1_PATCH))
                            })
                        } else {
                            let child = self
                                .ctx
                                .start_child_workflow(FlowBatchChild::run, batch, opts)
                                .await
                                .map_err(|_| ChildFailure::bare("CHILD_START_FAILED"))?;
                            child.result().await.map_err(|error| {
                                child_error(error, || self.ctx.patched(GOVERNED_TERMINAL_V1_PATCH))
                            })
                        }
                    });
                    join_all(wave).await
                };
                let outputs = collect_wave_with_provenance(
                    raw_outputs,
                    &mut completed,
                    &mut child_provenance,
                );
                if let Some(failure) = wave_failure(&outputs) {
                    return Err(fail_wave(step, failure, &completed, governed_terminal));
                }
                results.extend(outputs.into_iter().flatten());
            }
            step.child_provenance = finalize_for_each_child_provenance(
                track_child_provenance,
                child_provenance,
                || self.ctx.patched(FOR_EACH_CHILD_PROVENANCE_V1_PATCH),
            );
        } else {
            step.child_provenance = resolve_empty_for_each_child_provenance(
                prebuilt_body
                    .as_ref()
                    .or(inspected_body.as_ref())
                    .map(|body| body.nodes.as_slice()),
                || self.ctx.patched(FOR_EACH_CHILD_PROVENANCE_V1_PATCH),
            );
        }
        step.completed_action_ids = completed;
        let value = match ChildOutput::for_each(&self.run.org_id, results) {
            Ok(output) => self.persist_child(output).await,
            Err(code) => Err(code),
        }
        .map_err(|code| step.terminal(code))?;
        Ok(Output {
            port: "after_loop".into(),
            value,
        })
    }

    pub(super) async fn subflow(
        &self,
        config: &Config,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let is_embedded_child = config.get("definition").is_some();
        let (
            parent_cancel,
            parent_person,
            parent_inline_js,
            parent_strict_http,
            parent_trigger_identity,
            parent_key_scope,
            parent_dedupe_scope,
            parent_dedupe_deadline,
        ) = self.ctx.state(|s| {
            let flow = s.flow();
            (
                flow.cancel_on_withdrawal,
                flow.person_key.clone(),
                flow.inline_js_code,
                flow.strict_http_v1,
                flow.trigger_identity.clone(),
                flow.http_key_scope.clone(),
                flow.http_dedupe_run_scope.clone(),
                flow.http_dedupe_deadline_ms,
            )
        });
        let (mut input, wait) = subflow_input(
            self.graph.profile,
            config,
            data,
            step,
            parent_strict_http,
            parent_trigger_identity.as_ref(),
        )?;
        if parent_inline_js {
            input.inline_js_code = Some(true);
        }
        if parent_strict_http {
            input.strict_http_v1 = Some(true);
        }
        let track_subflow_http_keys = parent_strict_http
            && !parent_dedupe_scope.is_empty()
            && definition_has_non_idempotent_http(&input.definition, &input.subflows);
        if track_subflow_http_keys {
            let child_scope = qualified_http_node_key(&parent_key_scope, step.id);
            input.http_key_scope = Some(child_scope);
            input.http_dedupe_run_scope = Some(parent_dedupe_scope);
            input.http_dedupe_deadline_ms = parent_dedupe_deadline;
        }
        let child_self_cancel = input
            .definition
            .pointer("/tenant/consentPolicy/cancelOnWithdrawal")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let child_cancel = child_self_cancel || parent_cancel;
        let id = self.scope.id(self.ctx.workflow_id(), step.id, "subflow");
        let pre_register_patched = self.ctx.patched(super::CHILD_PRE_REGISTER_V1_PATCH);
        let detached_consent = !wait && child_cancel && pre_register_patched;
        let child_event_person = super::consent::event_person(&input.trigger_event);
        let child_person = child_event_person.or_else(|| parent_person.clone());
        let parent_tracks_child =
            wait && parent_cancel && parent_person.is_some() && parent_person == child_person;
        let needs_pre_registration = child_cancel && pre_register_patched && !parent_tracks_child;
        if pre_register_patched {
            input.person_key = child_person.clone();
            if child_cancel {
                input.cancel_on_withdrawal = Some(true);
            }
        }
        if needs_pre_registration {
            let register = crate::activities::RegisterRunInput {
                org_id: input.org_id.clone(),
                flow_slug: input.flow_slug.clone(),
                flow_version_id: input.flow_version_id.clone(),
                trigger_event_id: input.run_record_id.clone(),
                trigger_payload: input.trigger_event.clone(),
                person_key: child_person,
                workflow_id: Some(id.clone()),
                run_id: Some(format!("pending:{id}")),
                parent_run_record_id: Some(self.run.run_record_id.clone()),
                cancel_on_withdrawal: Some(true),
                is_embedded_child: Some(is_embedded_child),
            };
            let mut reg_opts = self.run.options(None);
            reg_opts.cancellation_token = Some(WorkflowCancellationToken::new());
            let registered_id = self
                .ctx
                .execute_activity(
                    crate::activities::FlowActivities::register_run,
                    register,
                    reg_opts,
                )
                .await
                .map_err(|_| "RUN_REGISTER_FAILED")?;
            input.run_record_id = registered_id;
            input.record_steps = Some(true);
        }
        let opts = child_options(id.clone(), &self.cancel, wait, detached_consent);
        let child_uses_v2 = parent_strict_http
            && (track_subflow_http_keys
                || definition_requires_v2_worker(&input.definition, &input.subflows));
        let value = if child_uses_v2 {
            let child = match self
                .ctx
                .start_child_workflow(FlowRunV2::run, input.clone(), opts)
                .await
            {
                Ok(child) => child,
                Err(_) => {
                    self.record_child_start_failure(needs_pre_registration, &input)
                        .await;
                    return Err("CHILD_START_FAILED");
                }
            };
            if wait {
                let result = child.result().await.map_err(|error| {
                    step.fail_from_child(child_error(error, || {
                        self.ctx.patched(GOVERNED_TERMINAL_V1_PATCH)
                    }))
                })?;
                self.subflow_value(result, step).await?
            } else {
                json!({"workflowId":id,"started":true,"waitForResult":false})
            }
        } else {
            let child = match self
                .ctx
                .start_child_workflow(FlowRun::run, input.clone(), opts)
                .await
            {
                Ok(child) => child,
                Err(_) => {
                    self.record_child_start_failure(needs_pre_registration, &input)
                        .await;
                    return Err("CHILD_START_FAILED");
                }
            };
            if wait {
                let result = child.result().await.map_err(|error| {
                    step.fail_from_child(child_error(error, || {
                        self.ctx.patched(GOVERNED_TERMINAL_V1_PATCH)
                    }))
                })?;
                self.subflow_value(result, step).await?
            } else {
                json!({"workflowId":id,"started":true,"waitForResult":false})
            }
        };
        Ok(Output::out(value))
    }

    async fn subflow_value(&self, result: Value, step: &mut Step<'_>) -> StepResult<Value> {
        step.completed_action_ids = ActionIds::open(&result).ok_or(INVALID)?;
        if let Some(failure) = cancelled_subflow(&result, &step.completed_action_ids, || {
            self.ctx.patched(GOVERNED_TERMINAL_V1_PATCH)
        }) {
            return Err(step.fail_from_child(failure));
        }
        match ChildOutput::subflow(&self.run.org_id, result) {
            Ok(output) => self.persist_child(output).await,
            Err(code) => Err(code),
        }
        .map_err(|code| step.terminal(code))
    }

    async fn record_child_start_failure(&self, needs_pre_registration: bool, input: &FlowRunInput) {
        if !needs_pre_registration {
            return;
        }
        let finished_at = self.ctx.workflow_time().and_then(|t| {
            time::OffsetDateTime::from(t)
                .format(&time::format_description::well_known::Rfc3339)
                .ok()
        });
        let mut body = json!({
            "node_id": "_child_start",
            "status": "failed",
            "run_status": "failed",
            "error_summary": "CHILD_START_FAILED",
        });
        if let Some(ts) = finished_at {
            body["finished_at"] = Value::String(ts.clone());
            body["run_finished_at"] = Value::String(ts);
        }
        let record = crate::activities::StepRecord {
            org_id: input.org_id.clone(),
            run_id: input.run_record_id.clone(),
            body,
            skip_run_id_backfill: true,
        };
        let mut opts = self.run.options(None);
        opts.cancellation_token = Some(WorkflowCancellationToken::new());
        let _ = self
            .ctx
            .execute_activity(FlowActivities::record_step, record, opts)
            .await;
    }
}

pub(super) fn pinned_definition<'a>(
    config: &'a Config,
    subflows: &mut BTreeMap<String, Value>,
    strict_http: bool,
) -> StepResult<(&'a str, &'a str, Value)> {
    let (slug, version) = if strict_http {
        resolve_strict_subflow_pin(config).ok_or_else(|| {
            if config
                .get("flowVersionId")
                .and_then(Value::as_str)
                .is_none_or(|v| v.trim().is_empty())
            {
                "INVALID_DEFINITION"
            } else {
                "INVALID_SUBFLOW"
            }
        })?
    } else {
        let raw_version = config
            .get("flowVersionId")
            .and_then(Value::as_str)
            .filter(|v| !v.trim().is_empty())
            .ok_or("INVALID_DEFINITION")?;
        let raw_slug = config
            .get("flowSlug")
            .or_else(|| config.get("slug"))
            .and_then(Value::as_str)
            .or_else(|| config.get("definition")?.get("slug")?.as_str())
            .ok_or("INVALID_SUBFLOW")?;
        (raw_slug, raw_version)
    };
    let pin = format!("{slug}:{version}");
    let definition = config
        .get("definition")
        .cloned()
        .or_else(|| subflows.remove(&pin))
        .or_else(|| (!strict_http).then(|| subflows.remove(slug)).flatten())
        .ok_or("SUBFLOW_NOT_FOUND")?;
    Ok((slug, version, definition))
}

fn subflow_input(
    profile: &str,
    config: &Config,
    data: &Value,
    step: &mut Step<'_>,
    strict_http: bool,
    parent_trigger_identity: Option<&TriggerIdentityContext>,
) -> StepResult<(FlowRunInput, bool)> {
    let run = step.run;
    let mut subflows = run.subflows.clone();
    let (slug, version, definition) = pinned_definition(config, &mut subflows, strict_http)?;
    if definition
        .pointer("/tenant/connectProfileSlug")
        .and_then(Value::as_str)
        != Some(profile)
    {
        return Err("TENANT_MISMATCH");
    }
    let wait = match config.get("waitForResult") {
        None => true,
        Some(value) => value.as_bool().ok_or("INVALID_SUBFLOW")?,
    };
    step.input = match config.get("input") {
        None => json!({}),
        Some(input) => template(input, data)?,
    };
    let trigger_identity = if strict_http {
        Some(collect_subflow_trigger_identity(
            config.get("input"),
            data,
            parent_trigger_identity,
        ))
    } else {
        None
    };
    let input = FlowRunInput {
        org_id: run.org_id.clone(),
        run_record_id: run.run_record_id.clone(),
        flow_slug: slug.into(),
        flow_version_id: version.into(),
        definition,
        trigger_event: step.input.clone(),
        poll_interval_sec: run.poll_interval_sec,
        activity_timeout_sec: run.activity_timeout_sec,
        agent_task_queue: run.agent_task_queue.clone(),
        org_runner_queues: run.org_runner_queues.clone(),
        subflows,
        record_steps: Some(false),
        register_run: None,
        cancel_on_withdrawal: None,
        person_key: run.person_key.clone(),
        replay: None,
        inline_js_code: None,
        strict_trigger_validation: None,
        strict_http_v1: None,
        trigger_identity,
        http_key_scope: None,
        http_dedupe_run_scope: None,
        http_dedupe_deadline_ms: None,
    };
    Ok((input, wait))
}

fn child_options(
    id: String,
    cancel: &WorkflowCancellationToken,
    wait: bool,
    cancel_on_withdrawal: bool,
) -> ChildWorkflowOptions {
    let mut opts = ChildWorkflowOptions::workflow_id(id);
    opts.id_reuse_policy = WorkflowIdReusePolicy::RejectDuplicate;
    if wait {
        opts.cancellation_token = Some(cancel.clone());
    } else if cancel_on_withdrawal {
        opts.cancellation_token = Some(cancel.clone());
        opts.cancel_type = ChildWorkflowCancellationType::TryCancel;
        opts.parent_close_policy = ParentClosePolicy::Abandon;
    } else {
        // None inherits the parent workflow's cancellation token in the Rust SDK.
        opts.cancellation_token = Some(WorkflowCancellationToken::new());
        opts.cancel_type = ChildWorkflowCancellationType::Abandon;
        opts.parent_close_policy = ParentClosePolicy::Abandon;
    }
    opts
}

fn finalize_for_each_child_provenance(
    track_child_provenance: bool,
    child_provenance: Option<ChildProvenance>,
    patched: impl FnOnce() -> bool,
) -> Option<ChildProvenance> {
    if track_child_provenance
        && let Some(provenance) = child_provenance
        && patched()
    {
        Some(provenance)
    } else {
        None
    }
}

fn resolve_empty_for_each_child_provenance(
    body_nodes: Option<&[NodeSpec]>,
    patched: impl FnOnce() -> bool,
) -> Option<ChildProvenance> {
    let track = body_nodes.is_some_and(body_has_external_capable_nodes);
    let initial = track.then(ChildProvenance::default);
    finalize_for_each_child_provenance(track, initial, patched)
}

fn parse_loop_items(value: Value) -> StepResult<Vec<Value>> {
    let Value::Array(items) = value else {
        return Err(INVALID);
    };
    if items.len() > MAX_FOREACH_ITEMS {
        return Err(INVALID);
    }
    Ok(items)
}

#[cfg(test)]
fn loop_items(extra: &Config, data: &Value) -> StepResult<Vec<Value>> {
    parse_loop_items(template(extra.get("items").ok_or(INVALID)?, data).map_err(|_| INVALID)?)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod child_provenance_tests {
    use super::*;

    fn parse_nodes(raw: Value) -> Vec<NodeSpec> {
        serde_json::from_value(raw).expect("valid NodeSpec list")
    }

    #[test]
    fn batch_envelope_roundtrips_child_provenance_and_keeps_items_unwrapped() {
        let items = json!([{"id": "a"}, {"id": "b"}]);
        let provenance = ChildProvenance {
            simulated_count: 1,
            live_count: 1,
            unattested_count: 0,
        };
        let completed = ActionIds::from(vec!["act_1".to_owned()]);
        let sealed = seal_batch_with_provenance(items.clone(), &completed, Some(provenance));
        let (opened_items, opened_actions, opened_prov) =
            open_batch_with_provenance(sealed.clone()).expect("open patched batch");
        assert_eq!(opened_items, items);
        assert_eq!(opened_actions, completed);
        assert_eq!(opened_prov, Some(provenance));

        // Legacy unpatched reader (`open_batch`) still unwraps cleanly.
        let (legacy_items, legacy_actions) = open_batch(sealed).expect("legacy open_batch");
        assert_eq!(legacy_items, items);
        assert_eq!(legacy_actions, completed);

        // Unpatched legacy batch (without childProvenance) yields None -> fail-closed.
        let unpatched = seal_batch(items.clone(), &completed);
        let (unpatched_items, _, unpatched_prov) =
            open_batch_with_provenance(unpatched).expect("open unpatched batch");
        assert_eq!(unpatched_items, items);
        assert_eq!(unpatched_prov, None);
    }

    #[test]
    fn collect_wave_merges_patched_batches_and_fails_closed_if_any_batch_is_unpatched() {
        let mut completed = ActionIds::default();
        let mut aggregate = Some(ChildProvenance::default());
        let wave = vec![
            Ok(seal_batch_with_provenance(
                json!([{"ok": 1}]),
                &ActionIds::default(),
                Some(ChildProvenance {
                    simulated_count: 2,
                    live_count: 0,
                    unattested_count: 0,
                }),
            )),
            Ok(seal_batch_with_provenance(
                json!([{"ok": 2}]),
                &ActionIds::default(),
                Some(ChildProvenance {
                    simulated_count: 0,
                    live_count: 1,
                    unattested_count: 0,
                }),
            )),
        ];
        let outputs = collect_wave_with_provenance(wave, &mut completed, &mut aggregate);
        assert_eq!(outputs.len(), 2);
        assert_eq!(outputs[0].as_ref().unwrap(), &json!([{"ok": 1}]));
        assert_eq!(outputs[1].as_ref().unwrap(), &json!([{"ok": 2}]));
        assert_eq!(
            aggregate,
            Some(ChildProvenance {
                simulated_count: 2,
                live_count: 1,
                unattested_count: 0,
            })
        );

        // Mixing a legacy unpatched batch into a wave drops aggregate provenance to None.
        let mut mixed_agg = Some(ChildProvenance::default());
        let mixed_wave = vec![
            Ok(seal_batch_with_provenance(
                json!([{"ok": 1}]),
                &ActionIds::default(),
                Some(ChildProvenance {
                    simulated_count: 1,
                    live_count: 0,
                    unattested_count: 0,
                }),
            )),
            Ok(json!([{"ok": 2}])),
        ];
        let mixed_out = collect_wave_with_provenance(mixed_wave, &mut completed, &mut mixed_agg);
        assert_eq!(mixed_out.len(), 2);
        assert_eq!(mixed_agg, None);
    }

    fn test_run_input() -> FlowRunInput {
        serde_json::from_value(json!({
            "org_id": "org_1",
            "flow_slug": "loop-demo",
            "flow_version_id": "ver_1",
            "run_record_id": "run_1",
            "definition": {},
            "trigger_event": {}
        }))
        .unwrap()
    }

    #[test]
    fn loop_step_provenance_records_mcp_simulated_without_meta_in_structured_content() {
        let nodes = parse_nodes(json!([
            {"id": "shape", "type": "transform", "output": {"x": 1}},
            {"id": "sim_call", "type": "connect_tool", "tool": "shop_tag", "schemaHash": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}
        ]));
        assert!(body_has_external_capable_nodes(&nodes));
        let graph = Graph::new("loop_entry", &nodes, &[], "primary").expect("graph");
        let run = test_run_input();

        // Simulate MCP CallToolResult where `_meta.simulated` lives beside `structuredContent`
        // and the extracted business JSON output has NO `_meta` field.
        let mcp_result: rmcp::model::CallToolResult = serde_json::from_value(json!({
            "content": [{"type": "text", "text": "{\"ok\":true}"}],
            "structuredContent": {"order_id": "ord_123", "tagged": true},
            "_meta": {"simulated": true, "mode": "demo"}
        }))
        .expect("mcp result");
        let extracted = crate::connect::extract_tool_output_with_meta("shop_tag", mcp_result)
            .expect("extracted tool output");
        assert!(extracted.simulated);
        assert!(
            extracted.value.get("_meta").is_none(),
            "structuredContent business output has no _meta key"
        );

        let shape_step = Step::new(&run, "shape", WorkflowCancellationToken::new());
        graph.record_step_provenance(&nodes[0], &shape_step, None);

        let mut sim_step = Step::new(&run, "sim_call", WorkflowCancellationToken::new());
        sim_step.set_simulated(extracted.simulated);
        graph.record_step_provenance(&nodes[1], &sim_step, None);

        assert_eq!(
            graph.take_provenance(),
            ChildProvenance {
                simulated_count: 1,
                live_count: 0,
                unattested_count: 0,
            }
        );
    }

    #[test]
    fn loop_step_provenance_ignores_draft_skipped_external_steps_and_counts_live_and_errors() {
        let nodes = parse_nodes(json!([
            {"id": "draft_write", "type": "http_request", "method": "POST", "url": "https://api.example.test/write", "runMode": "draft"},
            {"id": "live_http", "type": "http_request", "method": "POST", "url": "https://api.example.test/live"},
            {"id": "routed_err", "type": "http_request", "method": "POST", "url": "https://api.example.test/fail"},
            {"id": "nested_sub", "type": "subflow", "flowSlug": "child-writer", "flowVersionId": "v1"},
            {"id": "nested_loop", "type": "for_each", "items": {"$expr": "loop.item.children"}, "body": [{"id": "inner_tool", "type": "connect_tool", "tool": "shop_tag", "schemaHash": "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}]}
        ]));
        assert!(body_has_external_capable_nodes(&nodes));
        let run = test_run_input();

        // (a) Draft-skipped external step (`runMode: "draft"`) records live_count: 0.
        let draft_graph = Graph::new("loop_entry", &nodes[..1], &[], "primary").expect("graph");
        let mut draft_step = Step::new(&run, "draft_write", WorkflowCancellationToken::new());
        draft_step.skipped = true;
        draft_graph.record_step_provenance(&nodes[0], &draft_step, None);
        assert_eq!(
            draft_graph.take_provenance(),
            ChildProvenance {
                simulated_count: 0,
                live_count: 0,
                unattested_count: 0,
            }
        );

        // (b) Real live external step records live_count: 1 (even if business output contains spoofed fields,
        // because provenance comes strictly from Step execution state, never business output JSON).
        let live_graph = Graph::new("loop_entry", &nodes[1..2], &[], "primary").expect("graph");
        let live_step = Step::new(&run, "live_http", WorkflowCancellationToken::new());
        live_graph.record_step_provenance(&nodes[1], &live_step, None);
        assert_eq!(
            live_graph.take_provenance(),
            ChildProvenance {
                simulated_count: 0,
                live_count: 1,
                unattested_count: 0,
            }
        );

        // (c) Routed errors, unattested nested subflows, and attested nested for_each roll up accurately.
        let full_graph = Graph::new("loop_entry", &nodes, &[], "primary").expect("graph");
        full_graph.record_step_provenance(&nodes[0], &draft_step, None);
        full_graph.record_step_provenance(&nodes[1], &live_step, None);
        let err_step = Step::new(&run, "routed_err", WorkflowCancellationToken::new());
        full_graph.record_step_provenance(&nodes[2], &err_step, Some("HTTP_ERROR"));
        let sub_step = Step::new(&run, "nested_sub", WorkflowCancellationToken::new());
        full_graph.record_step_provenance(&nodes[3], &sub_step, None);
        let mut nested_loop_step = Step::new(&run, "nested_loop", WorkflowCancellationToken::new());
        nested_loop_step.child_provenance = Some(ChildProvenance {
            simulated_count: 2,
            live_count: 0,
            unattested_count: 0,
        });
        full_graph.record_step_provenance(&nodes[4], &nested_loop_step, None);
        assert_eq!(
            full_graph.take_provenance(),
            ChildProvenance {
                simulated_count: 2,
                live_count: 1,
                unattested_count: 2,
            }
        );

        let internal_only = parse_nodes(json!([
            {"id": "shape", "type": "transform", "output": {"x": 1}},
            {"id": "done", "type": "noop"}
        ]));
        assert!(!body_has_external_capable_nodes(&internal_only));
    }

    #[test]
    fn step_build_record_body_emits_child_provenance_without_mutating_output_array() {
        let run: FlowRunInput = serde_json::from_value(json!({
            "org_id": "org_1",
            "flow_slug": "loop-demo",
            "flow_version_id": "ver_1",
            "run_record_id": "run_1",
            "definition": {},
            "trigger_event": {}
        }))
        .unwrap();
        let mut step = Step::new(&run, "each_item", WorkflowCancellationToken::new());
        step.child_provenance = Some(ChildProvenance {
            simulated_count: 2,
            live_count: 0,
            unattested_count: 0,
        });
        let loop_output = json!([{"ok": true}, {"ok": true}]);
        let body = step
            .build_record_body("succeeded", "running", &loop_output, None, || true, || true)
            .expect("record body");
        assert_eq!(body["output_json"], loop_output);
        assert_eq!(
            body["child_provenance"],
            json!({
                "simulated_count": 2,
                "live_count": 0,
                "unattested_count": 0
            })
        );

        // Unpatched step (child_provenance: None) omits the field entirely.
        let unpatched = Step::new(&run, "each_item", WorkflowCancellationToken::new());
        let unpatched_body = unpatched
            .build_record_body("succeeded", "running", &loop_output, None, || true, || true)
            .expect("unpatched record body");
        assert!(unpatched_body.get("child_provenance").is_none());
        assert_eq!(unpatched_body["output_json"], loop_output);
    }

    #[test]
    fn empty_for_each_emits_zero_child_provenance_under_patch_without_false_unattested() {
        let external_body = parse_nodes(json!([
            {"id": "write_erp", "type": "http_request", "method": "POST", "url": "https://erp.example.test/sync"}
        ]));
        let internal_body = parse_nodes(json!([
            {"id": "shape", "type": "transform", "output": {"ok": true}},
            {"id": "done", "type": "noop"}
        ]));

        // Patched external-capable empty for_each emits attested {0, 0, 0} child_provenance.
        let mut patch_checked = false;
        let attested = resolve_empty_for_each_child_provenance(Some(&external_body), || {
            patch_checked = true;
            true
        });
        assert!(patch_checked);
        assert_eq!(
            attested,
            Some(ChildProvenance {
                simulated_count: 0,
                live_count: 0,
                unattested_count: 0,
            })
        );

        // Step::build_record_body serializes zero counts alongside empty array output without setting live_attested.
        let run = test_run_input();
        let mut empty_loop_step = Step::new(&run, "each_item", WorkflowCancellationToken::new());
        empty_loop_step.child_provenance = attested;
        let body = empty_loop_step
            .build_record_body("succeeded", "succeeded", &json!([]), None, || true, || true)
            .expect("empty loop record body");
        assert_eq!(body["output_json"], json!([]));
        assert_eq!(
            body["child_provenance"],
            json!({
                "simulated_count": 0,
                "live_count": 0,
                "unattested_count": 0
            })
        );
        assert!(body.get("simulated").is_none());
        assert!(body.get("live_attested").is_none());

        // Pre-patch replay of empty for_each leaves child_provenance as None (zero replay drift).
        let unpatched = resolve_empty_for_each_child_provenance(Some(&external_body), || false);
        assert_eq!(unpatched, None);

        // Purely internal empty for_each does not even touch the patch gate.
        let mut internal_patch_checked = false;
        let internal_prov = resolve_empty_for_each_child_provenance(Some(&internal_body), || {
            internal_patch_checked = true;
            true
        });
        assert!(!internal_patch_checked);
        assert_eq!(internal_prov, None);

        // Nested empty for_each merges {0, 0, 0} into its parent Graph without bumping unattested_count.
        let outer_nodes = parse_nodes(json!([
            {
                "id": "inner_loop",
                "type": "for_each",
                "items": {"$expr": "loop.item.lines"},
                "body": [
                    {"id": "write_erp", "type": "http_request", "method": "POST", "url": "https://erp.example.test/sync"}
                ]
            }
        ]));
        let parent_graph = Graph::new("outer_entry", &outer_nodes, &[], "primary").expect("graph");
        parent_graph.record_step_provenance(&outer_nodes[0], &empty_loop_step, None);
        assert_eq!(
            parent_graph.take_provenance(),
            ChildProvenance {
                simulated_count: 0,
                live_count: 0,
                unattested_count: 0,
            }
        );

        // V21-P1-04: Direct live external step emits live_attested: true while omitting simulated.
        let live_step = Step::new(&run, "http_write", WorkflowCancellationToken::new());
        let spoofed_output = json!({
            "simulated": true,
            "shadow": true,
            "dryRun": true,
            "runtimeMode": "demo"
        });
        let live_body = live_step
            .build_record_body(
                "succeeded",
                "succeeded",
                &spoofed_output,
                None,
                || true,
                || true,
            )
            .expect("live record body");
        assert!(live_body.get("simulated").is_none());
        assert_eq!(live_body["live_attested"], json!(true));
        assert_eq!(live_body["output_json"], spoofed_output);

        // Direct simulated step emits simulated: true and NEVER live_attested.
        let mut sim_step = Step::new(&run, "demo_write", WorkflowCancellationToken::new());
        sim_step.set_simulated(true);
        let sim_body = sim_step
            .build_record_body(
                "succeeded",
                "succeeded",
                &json!({"ok": true}),
                None,
                || true,
                || true,
            )
            .expect("sim record body");
        assert_eq!(sim_body["simulated"], json!(true));
        assert!(sim_body.get("live_attested").is_none());
    }
}
