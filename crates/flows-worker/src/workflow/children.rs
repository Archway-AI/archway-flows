use std::collections::{BTreeMap, BTreeSet};

use crate::activities::{
    ExternalizeInput, ExternalizeRequest, FlowActivities, HydrateInput, PartitionBlobInput,
    combine_batches,
};
use flows_data::{BlobRefEnvelope, DEFAULT_EXTERNALIZE_THRESHOLD_BYTES};
use flows_kernel::{
    expr::{extract_step_refs, parse_expr},
    ir::{Config, EdgeSpec, InlineBody, NodeSpec},
};
use futures::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    ChildWorkflowCancellationType, ChildWorkflowExecutionError, ChildWorkflowOptions,
    LocalActivityOptions, ParentClosePolicy, SyncWorkflowContext, WorkflowCancellationToken,
    WorkflowContext, WorkflowContextView, WorkflowIdReusePolicy, WorkflowResult,
};

use super::{
    ConnectionsEventSignal, Execution, FlowRun, FlowRunInput, Graph, LedgerDecisionSignal, Output,
    State, Step, StepResult, data::json_size, template, termination,
};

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

    fn id(&self, parent: &str, step: &str, suffix: &str) -> String {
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
}

impl BatchInput {
    fn new(
        run: &FlowRunInput,
        profile: &str,
        body: &Body,
        context: &Value,
        start_index: usize,
        items: Value,
        (inherit_cancel, inherit_person, inherit_inline_js): (bool, Option<String>, bool),
    ) -> StepResult<Self> {
        let batch = Self {
            run: FlowRunInput {
                record_steps: Some(false),
                register_run: None,
                cancel_on_withdrawal: if inherit_cancel { Some(true) } else { None },
                person_key: inherit_person.or_else(|| run.person_key.clone()),
                inline_js_code: if inherit_inline_js { Some(true) } else { None },
                ..run.clone()
            },
            profile: profile.to_owned(),
            body: body.clone(),
            data: context.clone(),
            start_index,
            items,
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

#[workflow_methods]
impl FlowBatchChild {
    #[init]
    fn new(_ctx: &WorkflowContextView, input: BatchInput) -> Self {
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
    pub async fn run(ctx: &mut WorkflowContext<Self>) -> WorkflowResult<Value> {
        let mut input = ctx
            .state_mut(|s| s.input.take())
            .ok_or_else(|| termination(INVALID))?;
        input.run.validate_org().map_err(termination)?;
        input.run.record_steps = Some(false);
        let inline_js = input.run.inline_js_code == Some(true);
        ctx.state_mut(|s| s.state.inline_js_code = inline_js);
        let body = &input.body;
        let graph = Graph::new(&body.entry, &body.nodes, &body.edges, &input.profile)
            .map_err(termination)?;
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
                .map_err(termination)?;
            results.push(value.unwrap_or_default());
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
        exec.child_value(Value::Array(results))
            .await
            .map_err(termination)
    }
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

fn child_error(error: ChildWorkflowExecutionError) -> &'static str {
    if error.as_cancelled().is_some() {
        return "CANCELLED";
    }
    let mut cause = error.failure();
    while let Some(failure) = cause {
        match failure.message.as_str() {
            "LEDGER_COMPLETION_UNCONFIRMED" => return "LEDGER_COMPLETION_UNCONFIRMED",
            "GOVERNED_OUTCOME_UNKNOWN" => return "GOVERNED_OUTCOME_UNKNOWN",
            _ => {}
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

    pub(super) async fn for_each(
        &self,
        body: Option<&InlineBody>,
        extra: &Config,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let batch_size = size(extra, "batchSize", 25, 100)?;
        let concurrency = size(extra, "maxConcurrency", 5, 20)?;
        let raw_items = template(extra.get("items").ok_or(INVALID)?, data).map_err(|_| INVALID)?;
        let (total_count, batch_payloads): (usize, Vec<Value>) =
            if raw_items.get("$blobRef").is_some()
                && self.ctx.patched(super::BLOB_CONSUMER_V1_PATCH)
            {
                let mut opts = self.run.options(None);
                opts.cancellation_token = Some(step.cancel.clone());
                let partitioned = self
                    .ctx
                    .execute_activity(
                        FlowActivities::partition_blob,
                        PartitionBlobInput {
                            org_id: self.run.org_id.clone(),
                            value: raw_items,
                            batch_size,
                            max_items: MAX_FOREACH_ITEMS,
                        },
                        opts,
                    )
                    .await
                    .map_err(|err| step.activity_error(err))?;
                (partitioned.count, partitioned.batches)
            } else {
                let items = parse_loop_items(raw_items)?;
                let count = items.len();
                let chunks = items
                    .chunks(batch_size)
                    .map(|slice| Value::Array(slice.to_vec()))
                    .collect();
                (count, chunks)
            };
        let batches = batch_payloads.len();
        let mut results = Vec::with_capacity(batches);
        step.input =
            json!({"count":total_count,"batchSize":batch_size,"maxConcurrency":concurrency});
        if !batch_payloads.is_empty() {
            let body = Body::new(self.graph, step.id, body)?;
            let context = body.context(data)?;
            let (parent_cancel, parent_person, parent_inline_js) = self.ctx.state(|s| {
                (
                    s.flow().cancel_on_withdrawal,
                    s.flow().person_key.clone(),
                    s.flow().inline_js_code,
                )
            });
            let pre_reg_patched = self.ctx.patched(super::CHILD_PRE_REGISTER_V1_PATCH);
            let inherit_cancel = parent_cancel && pre_reg_patched;
            let inherit_person = if pre_reg_patched { parent_person } else { None };
            for start in (0..batches).step_by(concurrency) {
                if self.cancel.is_cancelled() {
                    return Err("CANCELLED");
                }
                let wave = (start..(start + concurrency).min(batches))
                    .map(|idx| {
                        let start_index = idx * batch_size;
                        let batch = BatchInput::new(
                            self.run,
                            self.graph.profile,
                            &body,
                            &context,
                            start_index,
                            batch_payloads[idx].clone(),
                            (inherit_cancel, inherit_person.clone(), parent_inline_js),
                        )?;
                        let id =
                            self.scope
                                .id(self.ctx.workflow_id(), step.id, &format!("batch:{idx}"));
                        let opts = child_options(id, &self.cancel, true, false);
                        Ok(async move {
                            let child = self
                                .ctx
                                .start_child_workflow(FlowBatchChild::run, batch, opts)
                                .await
                                .map_err(|_| "CHILD_START_FAILED")?;
                            child.result().await.map_err(child_error)
                        })
                    })
                    .collect::<StepResult<Vec<_>>>()?;
                let outputs = join_all(wave).await;
                for code in [
                    "LEDGER_COMPLETION_UNCONFIRMED",
                    "GOVERNED_OUTCOME_UNKNOWN",
                    "CANCELLED",
                ] {
                    if outputs.iter().any(|r| r.as_ref().err() == Some(&code)) {
                        return Err(code);
                    }
                }
                for output in outputs {
                    results.push(output?);
                }
            }
        }
        Ok(Output {
            port: "after_loop".into(),
            value: self
                .persist_child(ChildOutput::for_each(&self.run.org_id, results)?)
                .await?,
        })
    }

    pub(super) async fn subflow(
        &self,
        config: &Config,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let (mut input, wait) = subflow_input(self.graph.profile, config, data, step)?;
        let is_embedded_child = config.get("definition").is_some();
        let (parent_cancel, parent_person, parent_inline_js) = self.ctx.state(|s| {
            (
                s.flow().cancel_on_withdrawal,
                s.flow().person_key.clone(),
                s.flow().inline_js_code,
            )
        });
        if parent_inline_js {
            input.inline_js_code = Some(true);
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
        let child = match self
            .ctx
            .start_child_workflow(FlowRun::run, input.clone(), opts)
            .await
        {
            Ok(child) => child,
            Err(_) => {
                if needs_pre_registration {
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
                return Err("CHILD_START_FAILED");
            }
        };
        let value = if wait {
            let result = child.result().await.map_err(child_error)?;
            self.persist_child(ChildOutput::subflow(&self.run.org_id, result)?)
                .await?
        } else {
            json!({"workflowId":id,"started":true,"waitForResult":false})
        };
        Ok(Output::out(value))
    }
}

pub(super) fn pinned_definition<'a>(
    config: &'a Config,
    subflows: &mut BTreeMap<String, Value>,
) -> StepResult<(&'a str, &'a str, Value)> {
    let version = config
        .get("flowVersionId")
        .and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty())
        .ok_or("INVALID_DEFINITION")?;
    let slug = config
        .get("flowSlug")
        .or_else(|| config.get("slug"))
        .and_then(Value::as_str)
        .or_else(|| config.get("definition")?.get("slug")?.as_str())
        .ok_or("INVALID_SUBFLOW")?;
    let pin = format!("{slug}:{version}");
    let definition = config
        .get("definition")
        .cloned()
        .or_else(|| subflows.remove(&pin))
        .or_else(|| subflows.remove(slug))
        .ok_or("SUBFLOW_NOT_FOUND")?;
    Ok((slug, version, definition))
}

fn subflow_input(
    profile: &str,
    config: &Config,
    data: &Value,
    step: &mut Step<'_>,
) -> StepResult<(FlowRunInput, bool)> {
    let run = step.run;
    let mut subflows = run.subflows.clone();
    let (slug, version, definition) = pinned_definition(config, &mut subflows)?;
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
