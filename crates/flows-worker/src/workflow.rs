mod agent;
mod approval;
mod children;
mod cli;
mod code;
mod consent;
mod data;
mod graph;
mod http;
mod parallel;
mod poll;
mod replay;
mod step;
mod wait;
mod webhook;

use flows_kernel::{
    ValidateOptions,
    expr::{Expr, eval_expr, parse_expr},
    filter::evaluate_filter,
    ir::{Condition, ExprOrString, FlowDefinitionV1, NodeKind, NodeSpec},
    validate_flow_with_schemas_opts,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, OnceLock, RwLock};
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    ApplicationFailure, SyncWorkflowContext, WorkflowCancellationToken, WorkflowContext,
    WorkflowContextView, WorkflowResult, WorkflowTermination,
};

pub use approval::{Decision, LedgerDecisionSignal};
pub use children::FlowBatchChild;
pub use cli::expected_runner_queue;
pub use consent::ConsentWithdrawalSignal;
use graph::{Execution, Graph};
pub(crate) use parallel::join_by_key_values;
pub use poll::FlowPollTick;
pub use replay::ReplaySeed;
use step::Step;
pub use wait::ConnectionsEventSignal;
pub use webhook::WebhookResponse;
#[cfg(test)]
pub(crate) use webhook::notify_waiters as notify_webhook_waiters_for_test;
pub(crate) use webhook::{WebhookWaiterGuard, register_waiter as register_webhook_waiter};

pub(super) const REGISTER_RUN_V1_PATCH: &str = "flows-register-run-v1";
pub(super) const CHILD_PRE_REGISTER_V1_PATCH: &str = "flows-child-pre-register-v1";
pub(super) const BLOB_CONSUMER_V1_PATCH: &str = "flows-blob-consumer-v1";
pub(super) const INLINE_JS_CODE_V1_PATCH: &str = "flows-inline-js-code-v1";
pub(super) const STRICT_TRIGGER_VALIDATION_V1_PATCH: &str = "flows-strict-trigger-validation-v1";

#[derive(Clone, Serialize, Deserialize)]
pub struct FlowRunInput {
    pub org_id: String,
    pub flow_slug: String,
    pub flow_version_id: String,
    pub run_record_id: String,
    pub definition: Value,
    pub trigger_event: Value,
    #[serde(default)]
    pub person_key: Option<String>,
    #[serde(default)]
    pub replay: Option<ReplaySeed>,
    pub poll_interval_sec: Option<u64>,
    #[serde(default)]
    pub activity_timeout_sec: Option<u64>,
    #[serde(default)]
    pub subflows: BTreeMap<String, Value>,
    #[serde(default)]
    pub record_steps: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub register_run: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancel_on_withdrawal: Option<bool>,
    #[serde(default)]
    pub agent_task_queue: Option<String>,
    #[serde(default)]
    pub org_runner_queues: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inline_js_code: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strict_trigger_validation: Option<bool>,
}

const MAX_VALIDATED_FLOW_CACHE_GENERATION: usize = 512;
const MAX_VALIDATED_FLOW_CACHE_ENTRY_BYTES: usize = 512 * 1024;
const MAX_VALIDATED_FLOW_CACHE_GENERATION_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Copy, Eq, Hash, PartialEq)]
struct ValidatedFlowKey([u8; 32]);

impl ValidatedFlowKey {
    fn compute(
        flow_slug: &str,
        flow_version_id: &str,
        inline_js: bool,
        strict_triggers: bool,
        definition_bytes: &[u8],
    ) -> Self {
        let mut hasher = Sha256::new();
        hasher.update((flow_slug.len() as u64).to_be_bytes());
        hasher.update(flow_slug.as_bytes());
        hasher.update((flow_version_id.len() as u64).to_be_bytes());
        hasher.update(flow_version_id.as_bytes());
        hasher.update([u8::from(inline_js), u8::from(strict_triggers)]);
        hasher.update((definition_bytes.len() as u64).to_be_bytes());
        hasher.update(definition_bytes);
        Self(hasher.finalize().into())
    }
}

#[derive(Clone)]
struct CachedValidatedFlow {
    flow: Arc<FlowDefinitionV1>,
    approx_bytes: usize,
}

#[derive(Default)]
struct ValidatedFlowCache {
    hot: HashMap<ValidatedFlowKey, CachedValidatedFlow>,
    hot_bytes: usize,
    warm: HashMap<ValidatedFlowKey, CachedValidatedFlow>,
}

impl ValidatedFlowCache {
    fn insert(&mut self, key: ValidatedFlowKey, flow: Arc<FlowDefinitionV1>, approx_bytes: usize) {
        if approx_bytes > MAX_VALIDATED_FLOW_CACHE_ENTRY_BYTES {
            return;
        }
        if let Some(prev) = self.hot.remove(&key) {
            self.hot_bytes = self.hot_bytes.saturating_sub(prev.approx_bytes);
        }
        if self.hot.len() >= MAX_VALIDATED_FLOW_CACHE_GENERATION
            || self.hot_bytes.saturating_add(approx_bytes)
                > MAX_VALIDATED_FLOW_CACHE_GENERATION_BYTES
        {
            self.warm = std::mem::take(&mut self.hot);
            self.hot_bytes = 0;
        }
        self.hot_bytes = self.hot_bytes.saturating_add(approx_bytes);
        self.hot
            .insert(key, CachedValidatedFlow { flow, approx_bytes });
    }
}

fn validated_flow_cache() -> &'static RwLock<ValidatedFlowCache> {
    static CACHE: OnceLock<RwLock<ValidatedFlowCache>> = OnceLock::new();
    CACHE.get_or_init(|| RwLock::new(ValidatedFlowCache::default()))
}

fn cached_validated_flow(key: &ValidatedFlowKey) -> Option<Arc<FlowDefinitionV1>> {
    let cache = validated_flow_cache();
    let warm_hit = if let Ok(guard) = cache.read() {
        if let Some(entry) = guard.hot.get(key) {
            return Some(Arc::clone(&entry.flow));
        }
        guard.warm.get(key).cloned()
    } else {
        None
    };
    if let Some(entry) = warm_hit {
        if let Ok(mut guard) = cache.write() {
            guard.insert(*key, Arc::clone(&entry.flow), entry.approx_bytes);
        }
        return Some(entry.flow);
    }
    None
}

fn store_validated_flow(key: ValidatedFlowKey, flow: Arc<FlowDefinitionV1>, approx_bytes: usize) {
    if approx_bytes > MAX_VALIDATED_FLOW_CACHE_ENTRY_BYTES {
        return;
    }
    let cache = validated_flow_cache();
    if let Ok(mut guard) = cache.write() {
        guard.insert(key, flow, approx_bytes);
    }
}

impl FlowRunInput {
    fn take_definition(
        &mut self,
        inline_js: bool,
        strict_triggers: bool,
    ) -> StepResult<Arc<FlowDefinitionV1>> {
        let raw_definition = self.definition.take();
        if self.flow_version_id.is_empty() {
            return Err("INVALID_DEFINITION");
        }
        let cache_entry = serde_json::to_vec(&raw_definition).ok().and_then(|bytes| {
            let approx_bytes = bytes
                .len()
                .saturating_add(self.flow_slug.len())
                .saturating_add(self.flow_version_id.len());
            if approx_bytes > MAX_VALIDATED_FLOW_CACHE_ENTRY_BYTES {
                return None;
            }
            let key = ValidatedFlowKey::compute(
                &self.flow_slug,
                &self.flow_version_id,
                inline_js,
                strict_triggers,
                &bytes,
            );
            Some((key, approx_bytes))
        });
        if let Some((ref key, _)) = cache_entry
            && let Some(cached) = cached_validated_flow(key)
        {
            return Ok(cached);
        }
        let flow: FlowDefinitionV1 =
            serde_json::from_value(raw_definition).map_err(|_| "INVALID_DEFINITION")?;
        if flow.slug != self.flow_slug {
            return Err("INVALID_DEFINITION");
        }
        let report = validate_flow_with_schemas_opts(
            &serde_json::to_value(&flow).expect("flow fields are JSON values"),
            &BTreeMap::new(),
            ValidateOptions {
                strict_tools: false,
                allow_legacy_code: !inline_js,
                allow_legacy_triggers: !strict_triggers,
            },
        );
        if report.valid {
            let flow = Arc::new(flow);
            if let Some((key, approx_bytes)) = cache_entry {
                store_validated_flow(key, Arc::clone(&flow), approx_bytes);
            }
            return Ok(flow);
        }
        if let Some(issue) = report.errors.first() {
            if issue.code == "INVALID_AGENT" {
                return Err("INVALID_AGENT");
            }
            if issue.code == "INVALID_CLI"
                && let Some(node) = flow
                    .nodes
                    .iter()
                    .find(|node| Some(&node.id) == issue.node_id.as_ref())
                && let NodeKind::Cli {
                    runner_queue, risk, ..
                } = &node.kind
            {
                self.validate_runner_queue(risk, runner_queue)?;
            }
        }
        Err("INVALID_DEFINITION")
    }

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
    person_key: Option<String>,
    cancel_on_withdrawal: bool,
    consent_withdrawn: bool,
    consent_cancel: Option<WorkflowCancellationToken>,
    webhook_response: Option<WebhookResponse>,
    events: wait::EventInbox,
    inboxes: BTreeMap<String, approval::Inbox>,
    approvals: BTreeMap<String, approval::ApprovedWarrant>,
    consumed_approvals: BTreeSet<String>,
    inline_js_code: bool,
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

const MAX_EXPR_CACHE_GENERATION: usize = 2048;

#[derive(Default)]
struct ExprCache {
    hot: HashMap<String, Arc<Expr>>,
    warm: HashMap<String, Arc<Expr>>,
}

impl ExprCache {
    fn insert(&mut self, source: &str, expr: Arc<Expr>) {
        if self.hot.len() >= MAX_EXPR_CACHE_GENERATION && !self.hot.contains_key(source) {
            self.warm = std::mem::take(&mut self.hot);
        }
        self.hot.insert(source.to_owned(), expr);
    }
}

fn cached_parse_expr(source: &str) -> StepResult<Arc<Expr>> {
    static CACHE: OnceLock<RwLock<ExprCache>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| RwLock::new(ExprCache::default()));
    let warm_hit = if let Ok(guard) = cache.read() {
        if let Some(expr) = guard.hot.get(source) {
            return Ok(Arc::clone(expr));
        }
        guard.warm.get(source).map(Arc::clone)
    } else {
        None
    };
    if let Some(expr) = warm_hit {
        if let Ok(mut guard) = cache.write() {
            guard.insert(source, Arc::clone(&expr));
        }
        return Ok(expr);
    }
    let parsed = Arc::new(parse_expr(source).map_err(|_| "INVALID_EXPRESSION")?);
    if let Ok(mut guard) = cache.write() {
        guard.insert(source, Arc::clone(&parsed));
    }
    Ok(parsed)
}

fn evaluate(source: &str, data: &Value) -> StepResult<Value> {
    let expr = cached_parse_expr(source)?;
    eval_expr(&expr, data).map_err(|_| "INVALID_EXPRESSION")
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
            NodeKind::Transform { .. }
            | NodeKind::SplitOut(_)
            | NodeKind::Aggregate(_)
            | NodeKind::Sort(_)
            | NodeKind::Limit(_)
            | NodeKind::Dedupe(_)
            | NodeKind::CompareDatasets(_) => self.shape(node, data, step).await,
            NodeKind::Code(_) => self.code(node, data, step).await,
            NodeKind::Agent { .. } => self.agent(node, data, step).await,
            NodeKind::Cli { .. } => self.cli(node, data, step).await,
            NodeKind::HttpRequest { .. } => self.request(node, data, step).await,
            NodeKind::RespondToWebhook(config) => self.respond(config, data),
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
            person_key: input.person(),
            cancel_on_withdrawal: input.cancel_on_withdrawal.unwrap_or(false)
                || input
                    .definition
                    .pointer("/tenant/consentPolicy/cancelOnWithdrawal")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
            input: Some(input),
            ..Self::default()
        }
    }

    #[query(name = "org_id")]
    pub fn org_id(&self, _ctx: &WorkflowContextView) -> Option<String> {
        self.org_id.clone()
    }

    #[query(name = "webhook_response")]
    pub fn webhook_response(&self, _ctx: &WorkflowContextView) -> Option<WebhookResponse> {
        self.webhook_response.clone()
    }

    #[signal(name = "connections.consent_withdrawn")]
    pub fn consent_withdrawn(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: ConsentWithdrawalSignal,
    ) {
        self.withdraw(signal);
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
        if input.register_run == Some(true) && ctx.patched(REGISTER_RUN_V1_PATCH) {
            let register = crate::activities::RegisterRunInput {
                org_id: input.org_id.clone(),
                flow_slug: input.flow_slug.clone(),
                flow_version_id: input.flow_version_id.clone(),
                trigger_event_id: input.run_record_id.clone(),
                trigger_payload: input.trigger_event.clone(),
                person_key: input.person(),
                workflow_id: None,
                run_id: None,
                parent_run_record_id: None,
                cancel_on_withdrawal: input.cancel_on_withdrawal,
                is_embedded_child: None,
            };
            let mut opts = input.options(None);
            opts.cancellation_token = Some(WorkflowCancellationToken::new());
            let registered_id = ctx
                .execute_activity(
                    crate::activities::FlowActivities::register_run,
                    register,
                    opts,
                )
                .await
                .map_err(|err| {
                    let msg = err.to_string();
                    if msg.contains("QUOTA_EXCEEDED") {
                        termination("QUOTA_EXCEEDED")
                    } else {
                        termination("RUN_REGISTER_FAILED")
                    }
                })?;
            input.run_record_id = registered_id;
        }
        // Root workflows latch the patch decision once; child subflows inherit their
        // parent's mode via `inline_js_code` so an unpatched legacy parent that starts
        // a new child after deployment preserves legacy code-node compatibility.
        let inline_js = if ctx.info().parent().is_some() {
            input.inline_js_code == Some(true)
        } else {
            ctx.patched(INLINE_JS_CODE_V1_PATCH)
        };
        ctx.state_mut(|state| state.inline_js_code = inline_js);
        // Legacy pre-Wave-5.3 Temporal Schedules omit strict_trigger_validation so both
        // replays AND fresh ticks of previously published schedule snapshots keep working.
        let strict_triggers = if input.strict_trigger_validation == Some(true) {
            ctx.patched(STRICT_TRIGGER_VALIDATION_V1_PATCH)
        } else {
            false
        };
        let flow = match input.take_definition(inline_js, strict_triggers) {
            Ok(flow) => flow,
            Err(code) => {
                Step::new(&input, "_definition", ctx.cancellation_token())
                    .record(ctx, "failed", "failed", &Value::Null, Some(code))
                    .await
                    .map_err(termination)?;
                return Err(termination(code));
            }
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
        ctx.state_mut(|state| {
            state.cancel_on_withdrawal = input.cancel_on_withdrawal.unwrap_or(false)
                || flow
                    .tenant
                    .consent_policy
                    .as_ref()
                    .and_then(|policy| policy.cancel_on_withdrawal)
                    .unwrap_or(false);
            if state.consent_withdrawn {
                exec.cancel.cancel();
            }
            state.consent_cancel = Some(exec.cancel.clone());
        });
        let active = match input.start_nodes(&graph, &flow.trigger.id, &mut data) {
            Ok(active) => active,
            Err(code) => {
                let id = input
                    .replay
                    .as_ref()
                    .filter(|_| code == replay::REFUSED)
                    .map_or("_replay", |seed| seed.start_from_node_id.as_str());
                Step::new(&input, id, exec.cancel.clone())
                    .record(ctx, "failed", "failed", &Value::Null, Some(code))
                    .await
                    .map_err(termination)?;
                return Err(termination(code));
            }
        };
        if active.is_empty() {
            Step::new(&input, &flow.trigger.id, ctx.cancellation_token())
                .record(ctx, "succeeded", "succeeded", &Value::Null, None)
                .await
                .map_err(termination)?;
        }
        let mut output = match exec.walk(active, &mut data).await {
            Err("CONSENT_WITHDRAWN") => {
                return Ok(json!({
                    "status":"cancelled", "error":{"code":"CONSENT_WITHDRAWN"}, "output":null
                }));
            }
            result => result.map_err(termination)?.unwrap_or_default(),
        };
        crate::control_plane::sanitize_output(&mut output);
        if ctx.info().parent().is_some() {
            // A parent cannot shrink a result already committed to child history.
            output = exec.child_value(output).await.map_err(termination)?;
        }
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

    #[test]
    fn cached_expression_evaluation_matches_fresh_parse_across_inputs() {
        let expr = "concat(coalesce(trigger.tier, 'standard'), ':', str(trigger.total))";
        let first = evaluate(expr, &json!({"trigger": {"total": 150, "tier": "vip"}})).unwrap();
        let second = evaluate(expr, &json!({"trigger": {"total": 50}})).unwrap();
        assert_eq!(first, json!("vip:150"));
        assert_eq!(second, json!("standard:50"));
        assert_eq!(evaluate("invalid((", &json!({})), Err("INVALID_EXPRESSION"));
    }

    #[test]
    fn unpatched_take_definition_preserves_legacy_code_validation() {
        let legacy_def = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "test",
            "title": "Legacy Code Replay",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [{"id": "c", "type": "code", "wasmBase64": "AA==", "language": "rust"}],
            "edges": [{"from": "start", "port": "out", "to": "c"}]
        });
        let make = || {
            serde_json::from_value::<FlowRunInput>(json!({
                "org_id": "ours", "flow_slug": "test", "flow_version_id": "v1",
                "run_record_id": "r1", "definition": legacy_def, "trigger_event": {}
            }))
            .unwrap()
        };
        assert!(make().take_definition(false, true).is_ok());
        assert_eq!(
            make().take_definition(true, true).err(),
            Some("INVALID_DEFINITION")
        );
    }

    #[test]
    fn unpatched_take_definition_preserves_legacy_cron_replay_compatibility() {
        let legacy_cron_def = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "test",
            "title": "Legacy Cron Replay",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {"id": "start", "type": "schedule", "cron": "0 9 * * MON-FRI", "timezone": "UTC"},
            "nodes": [{"id": "done", "type": "noop"}],
            "edges": [{"from": "start", "port": "out", "to": "done"}]
        });
        let make = || {
            serde_json::from_value::<FlowRunInput>(json!({
                "org_id": "ours", "flow_slug": "test", "flow_version_id": "v1",
                "run_record_id": "r1", "definition": legacy_cron_def, "trigger_event": {}
            }))
            .unwrap()
        };
        assert!(make().take_definition(true, false).is_ok());
        assert_eq!(
            make().take_definition(true, true).err(),
            Some("INVALID_DEFINITION")
        );
    }

    #[test]
    fn validated_flow_cache_hits_on_repeat_and_misses_on_flag_or_content_change() {
        let def = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "cache-hit-test",
            "title": "Cache Hit Test",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [{"id": "done", "type": "noop"}],
            "edges": [{"from": "start", "port": "out", "to": "done"}]
        });
        let make = |title: &str| {
            let mut d = def.clone();
            d["title"] = json!(title);
            serde_json::from_value::<FlowRunInput>(json!({
                "org_id": "ours", "flow_slug": "cache-hit-test", "flow_version_id": "v1",
                "run_record_id": "r1", "definition": d, "trigger_event": {}
            }))
            .unwrap()
        };
        let first = make("Cache Hit Test").take_definition(true, true).unwrap();
        let second = make("Cache Hit Test").take_definition(true, true).unwrap();
        assert!(Arc::ptr_eq(&first, &second));

        let different_flags = make("Cache Hit Test").take_definition(false, true).unwrap();
        assert!(!Arc::ptr_eq(&first, &different_flags));

        let different_body = make("Cache Hit Test V2")
            .take_definition(true, true)
            .unwrap();
        assert!(!Arc::ptr_eq(&first, &different_body));
    }
}
