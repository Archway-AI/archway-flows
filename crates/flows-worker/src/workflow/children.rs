use std::collections::BTreeSet;

use flows_kernel::ir::{Config, EdgeSpec, InlineBody, NodeSpec};
use futures::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    ChildWorkflowExecutionError, ChildWorkflowOptions, ParentClosePolicy, SyncWorkflowContext,
    WorkflowContext, WorkflowContextView, WorkflowResult,
};

use super::{
    ConnectionsEventSignal, Execution, FlowRun, FlowRunInput, Graph, LedgerDecisionSignal, Output,
    State, Step, StepResult, template, termination,
};

const INVALID: &str = "INVALID_FOREACH";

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
}

#[derive(Serialize, Deserialize)]
pub struct BatchInput {
    run: FlowRunInput,
    profile: String,
    body: Body,
    data: Value,
    start_index: usize,
    items: Vec<Value>,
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

#[workflow_methods]
impl FlowBatchChild {
    #[init]
    fn new(_ctx: &WorkflowContextView, input: BatchInput) -> Self {
        Self {
            state: FlowRun {
                org_id: Some(input.run.org_id.clone()),
                ..FlowRun::default()
            },
            input: Some(input),
        }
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

    #[run]
    pub async fn run(ctx: &mut WorkflowContext<Self>) -> WorkflowResult<Vec<Value>> {
        let mut input = ctx
            .state_mut(|s| s.input.take())
            .ok_or_else(|| termination(INVALID))?;
        input.run.record_steps = Some(false);
        let body = &input.body;
        let graph = Graph::new(&body.entry, &body.nodes, &body.edges, &input.profile)
            .map_err(termination)?;
        let exec = Execution::new(ctx, &input.run, &graph);
        let roots = graph
            .targets(&body.entry, "item")
            .chain(graph.targets(&body.entry, "out"))
            .collect::<BTreeSet<_>>();
        let mut results = Vec::with_capacity(input.items.len());
        let mut data = input.data;
        for (local_idx, item) in input.items.into_iter().enumerate() {
            let index = input
                .start_index
                .checked_add(local_idx)
                .ok_or_else(|| termination(INVALID))?;
            data["loop"] = json!({"item":item,"index":index});
            let value = exec
                .walk(roots.clone(), &mut data)
                .await
                .map_err(termination)?;
            results.push(value.unwrap_or_default());
            // The kernel enforces unique IDs across the parent and all loop bodies.
            let steps = data["steps"]
                .as_object_mut()
                .ok_or_else(|| termination(INVALID))?;
            for node in &body.nodes {
                steps.remove(&node.id);
            }
            ctx.state_mut(|s| {
                s.state.approvals.clear();
                s.state.consumed_approvals.clear();
            });
        }
        Ok(results)
    }
}

fn child_error(error: ChildWorkflowExecutionError) -> &'static str {
    if error.as_cancelled().is_some() {
        return "CANCELLED";
    }
    let mut cause = error.failure();
    while let Some(failure) = cause {
        if failure.message == "LEDGER_COMPLETION_UNCONFIRMED" {
            return "LEDGER_COMPLETION_UNCONFIRMED";
        }
        cause = failure.cause.as_deref();
    }
    "CHILD_WORKFLOW_FAILED"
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
    pub(super) async fn for_each(
        &self,
        body: Option<&InlineBody>,
        extra: &Config,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let Value::Array(items) =
            template(extra.get("items").ok_or(INVALID)?, data).map_err(|_| INVALID)?
        else {
            return Err(INVALID);
        };
        let batch_size = size(extra, "batchSize", 25, 100)?;
        let concurrency = size(extra, "maxConcurrency", 5, 20)?;
        let batches = items.len().div_ceil(batch_size);
        let mut results = Vec::with_capacity(items.len());
        step.input =
            json!({"count":items.len(),"batchSize":batch_size,"maxConcurrency":concurrency});
        if !items.is_empty() {
            let body = Body::new(self.graph, step.id, body)?;
            for start in (0..batches).step_by(concurrency) {
                if self.cancel.is_cancelled() {
                    return Err("CANCELLED");
                }
                let wave = (start..(start + concurrency).min(batches)).map(|idx| {
                    let start_index = idx * batch_size;
                    let batch = BatchInput {
                        run: FlowRunInput {
                            record_steps: Some(false),
                            ..self.run.clone()
                        },
                        profile: self.graph.profile.into(),
                        body: body.clone(),
                        data: data.clone(),
                        start_index,
                        items: items[start_index..(start_index + batch_size).min(items.len())]
                            .to_vec(),
                    };
                    let id = format!("{}:{}:batch:{idx}", self.ctx.workflow_id(), step.id);
                    let mut opts = ChildWorkflowOptions::workflow_id(id);
                    opts.cancellation_token = Some(self.cancel.clone());
                    async move {
                        let child = self
                            .ctx
                            .start_child_workflow(FlowBatchChild::run, batch, opts)
                            .await
                            .map_err(|_| "CHILD_START_FAILED")?;
                        child.result().await.map_err(child_error)
                    }
                });
                let outputs = join_all(wave).await;
                if outputs
                    .iter()
                    .any(|r| matches!(r, Err("LEDGER_COMPLETION_UNCONFIRMED")))
                {
                    return Err("LEDGER_COMPLETION_UNCONFIRMED");
                }
                for output in outputs {
                    results.extend(output?);
                }
            }
        }
        Ok(Output {
            port: "after_loop".into(),
            value: json!({"count":items.len(),"batchCount":batches,"results":results}),
        })
    }

    pub(super) async fn subflow(
        &self,
        config: &Config,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let field = |name, alias| {
            config
                .get(name)
                .or_else(|| config.get(alias))
                .and_then(Value::as_str)
        };
        let version = field("flowVersionId", "versionId").unwrap_or("pinned");
        let slug = field("flowSlug", "slug")
            .or_else(|| config.get("definition")?.get("slug")?.as_str())
            .ok_or("INVALID_SUBFLOW")?;
        let pin = format!("{slug}:{version}");
        let mut subflows = self.run.subflows.clone();
        // Consume only the chosen pin on this path, leaving other versions available.
        let definition = config
            .get("definition")
            .cloned()
            .or_else(|| subflows.remove(&pin))
            .or_else(|| subflows.remove(slug))
            .ok_or("SUBFLOW_NOT_FOUND")?;
        let wait = match config.get("waitForResult") {
            None => true,
            Some(value) => value.as_bool().ok_or("INVALID_SUBFLOW")?,
        };
        step.input = match config.get("input") {
            None => json!({}),
            Some(input) => template(input, data)?,
        };
        let input = FlowRunInput {
            org_id: self.run.org_id.clone(),
            run_record_id: self.run.run_record_id.clone(),
            flow_slug: slug.into(),
            flow_version_id: version.into(),
            definition,
            trigger_event: step.input.clone(),
            poll_interval_sec: self.run.poll_interval_sec,
            activity_timeout_sec: self.run.activity_timeout_sec,
            subflows,
            record_steps: Some(false),
        };
        let id = format!("{}:{}:subflow", self.ctx.workflow_id(), step.id);
        let mut opts = ChildWorkflowOptions::workflow_id(id.clone());
        opts.cancellation_token = Some(self.cancel.clone());
        if !wait {
            opts.parent_close_policy = ParentClosePolicy::Abandon;
        }
        let child = self
            .ctx
            .start_child_workflow(FlowRun::run, input, opts)
            .await
            .map_err(|_| "CHILD_START_FAILED")?;
        let value = if wait {
            let result = child.result().await.map_err(child_error)?;
            result.get("output").cloned().unwrap_or(result)
        } else {
            json!({"workflowId":id,"started":true,"waitForResult":false})
        };
        Ok(Output::out(value))
    }
}
