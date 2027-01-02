mod actions;
mod agent;
mod agent_loop;
mod approval;
mod children;
mod cli;
mod code;
mod consent;
mod data;
mod files;
mod graph;
mod http;
mod llm;
mod parallel;
mod poll;
mod replay;
mod run_mode;
mod step;
mod wait;
mod webhook;

use flows_kernel::{
    ValidateOptions,
    expr::{Expr, TriggerIdentityContext, eval_expr, parse_expr},
    filter::evaluate_filter,
    ir::{Condition, ExprOrString, FlowDefinitionV1, NodeKind, NodeSpec},
    validate_flow_with_schemas_and_subflows_opts, validate_flow_with_schemas_opts,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::sync::{Arc, OnceLock, RwLock};
use temporalio_common::error::IncomingError;
use temporalio_macros::{workflow, workflow_methods};
use temporalio_sdk::{
    ApplicationFailure, SyncWorkflowContext, WorkflowCancellationToken, WorkflowContext,
    WorkflowContextView, WorkflowResult, WorkflowTermination,
};

pub use approval::{ChildApprovalPendingSignal, Decision, LedgerDecisionSignal};
pub use children::{FlowBatchChild, FlowBatchChildV2};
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
pub(super) const HTTP_PAGINATION_V1_PATCH: &str = "flows-http-pagination-v1";
pub(super) const SCHEDULE_IDENTITY_V1_PATCH: &str = "flows-schedule-identity-v1";
pub(super) const HTTP_LOOP_KEY_DEDUPE_V2_PATCH: &str = "flows-http-loop-key-dedupe-v2";
pub(super) const WAVE4_CONTRACTS_V1_PATCH: &str = "wave4-contracts-v1";
pub(super) const WAVE4_RUNTIME_V1_PATCH: &str = "wave4-runtime-v1";
pub(super) const DEF_ECMA_WHITESPACE_V1_PATCH: &str = "flows-def-ecma-whitespace-v1";
pub(crate) const HTTP_DEDUPE_TTL_SEC: u64 = 31_536_000;
const HTTP_DEDUPE_WINDOW_MS: i64 = 360 * 86_400 * 1_000;

pub(super) fn http_key_digest_16(key: &str) -> [u8; 16] {
    let hash = Sha256::digest(key.as_bytes());
    let mut out = [0u8; 16];
    out.copy_from_slice(&hash[..16]);
    out
}

pub(super) fn http_dedupe_sha256_hex(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update((part.len() as u64).to_be_bytes());
        hasher.update(part.as_bytes());
    }
    let hash = hasher.finalize();
    let mut out = String::with_capacity(64);
    for byte in hash {
        use std::fmt::Write;
        let _ = write!(&mut out, "{byte:02x}");
    }
    out
}

pub(super) fn http_dedupe_run_scope(workflow_id: &str, run_id: &str) -> String {
    let full = http_dedupe_sha256_hex(&[workflow_id, run_id]);
    format!("_http_idemp:{}", &full[..32])
}

pub(super) fn qualified_http_node_key(scope: &str, node_id: &str) -> String {
    if scope.is_empty() {
        node_id.to_owned()
    } else {
        format!("{scope}/{node_id}")
    }
}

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strict_http_v1: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_identity: Option<TriggerIdentityContext>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_key_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_dedupe_run_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_dedupe_deadline_ms: Option<i64>,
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
        flags: [bool; 6],
        definition_bytes: &[u8],
        subflows_bytes: &[u8],
    ) -> Self {
        let mut hasher = Sha256::new();
        hasher.update((flow_slug.len() as u64).to_be_bytes());
        hasher.update(flow_slug.as_bytes());
        hasher.update((flow_version_id.len() as u64).to_be_bytes());
        hasher.update(flow_version_id.as_bytes());
        hasher.update(flags.map(u8::from));
        hasher.update((definition_bytes.len() as u64).to_be_bytes());
        hasher.update(definition_bytes);
        hasher.update((subflows_bytes.len() as u64).to_be_bytes());
        hasher.update(subflows_bytes);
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

fn value_has_ecma_whitespace_divergence(value: &Value) -> bool {
    match value {
        Value::String(s) => s.contains('\u{FEFF}') || s.contains('\u{0085}'),
        Value::Array(items) => items.iter().any(value_has_ecma_whitespace_divergence),
        Value::Object(map) => map.values().any(value_has_ecma_whitespace_divergence),
        _ => false,
    }
}

impl FlowRunInput {
    #[cfg(test)]
    fn take_definition(
        &mut self,
        inline_js: bool,
        strict_triggers: bool,
        strict_http: bool,
        allow_legacy_wave4: bool,
        runtime_v1: bool,
    ) -> StepResult<Arc<FlowDefinitionV1>> {
        self.take_definition_with_ecma_whitespace(
            inline_js,
            strict_triggers,
            strict_http,
            allow_legacy_wave4,
            runtime_v1,
            || true,
        )
    }

    fn take_definition_with_ecma_whitespace(
        &mut self,
        inline_js: bool,
        strict_triggers: bool,
        strict_http: bool,
        allow_legacy_wave4: bool,
        runtime_v1: bool,
        patched_def_ecma_whitespace: impl FnOnce() -> bool,
    ) -> StepResult<Arc<FlowDefinitionV1>> {
        let raw_definition = self.definition.take();
        if self.flow_version_id.is_empty() {
            return Err("INVALID_DEFINITION");
        }
        let has_ws_divergence = value_has_ecma_whitespace_divergence(&raw_definition)
            || (strict_http
                && self
                    .subflows
                    .values()
                    .any(value_has_ecma_whitespace_divergence));
        let allow_legacy_whitespace = if has_ws_divergence {
            !patched_def_ecma_whitespace()
        } else {
            false
        };
        let subflows_bytes = if strict_http && !self.subflows.is_empty() {
            serde_json::to_vec(&self.subflows).ok()
        } else {
            Some(Vec::new())
        };
        let cache_entry = serde_json::to_vec(&raw_definition)
            .ok()
            .zip(subflows_bytes)
            .and_then(|(bytes, sub_bytes)| {
                let approx_bytes = bytes
                    .len()
                    .saturating_add(sub_bytes.len())
                    .saturating_add(self.flow_slug.len())
                    .saturating_add(self.flow_version_id.len());
                if approx_bytes > MAX_VALIDATED_FLOW_CACHE_ENTRY_BYTES {
                    return None;
                }
                let key = ValidatedFlowKey::compute(
                    &self.flow_slug,
                    &self.flow_version_id,
                    [
                        inline_js,
                        strict_triggers,
                        strict_http,
                        allow_legacy_wave4,
                        runtime_v1,
                        allow_legacy_whitespace,
                    ],
                    &bytes,
                    &sub_bytes,
                );
                Some((key, approx_bytes))
            });
        if let Some((ref key, _)) = cache_entry
            && let Some(cached) = cached_validated_flow(key)
        {
            return Ok(cached);
        }
        let flow: FlowDefinitionV1 =
            serde_json::from_value(raw_definition.clone()).map_err(|_| "INVALID_DEFINITION")?;
        if flow.slug != self.flow_slug {
            return Err("INVALID_DEFINITION");
        }
        let normalized;
        let validation_target = if strict_http {
            &raw_definition
        } else {
            normalized = serde_json::to_value(&flow).expect("flow fields are JSON values");
            &normalized
        };
        let opts = ValidateOptions {
            strict_tools: false,
            allow_legacy_code: !inline_js,
            allow_legacy_triggers: !strict_triggers,
            allow_legacy_http: !strict_http,
            allow_legacy_wave4,
            allow_legacy_patterns: true,
            allow_legacy_approvals: true,
            allow_legacy_whitespace,
        };
        let report = if strict_http {
            validate_flow_with_schemas_and_subflows_opts(
                validation_target,
                &BTreeMap::new(),
                &self.subflows,
                opts,
            )
        } else {
            validate_flow_with_schemas_opts(validation_target, &BTreeMap::new(), opts)
        };
        if report.valid {
            if !allow_legacy_wave4 && !runtime_v1 && has_non_live_run_mode(&raw_definition) {
                return Err("UNSUPPORTED_RUN_MODE");
            }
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
            if issue.code == "INVALID_AGENT_LOOP" {
                return Err("INVALID_AGENT_LOOP");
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

const MAX_LOCAL_TASK_BYTES: usize = 1024 * 1024;
const LOCAL_ACTIVITY_MARKER_OVERHEAD_BYTES: usize = 256;
const MAX_LOCAL_RESULT_RESERVATION: usize =
    flows_data::DEFAULT_EXTERNALIZE_THRESHOLD_BYTES + LOCAL_ACTIVITY_MARKER_OVERHEAD_BYTES;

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
    webhook_response_pending_history_length: Option<u32>,
    local_task_history_length: u32,
    local_task_bytes: usize,
    events: wait::EventInbox,
    inboxes: BTreeMap<String, approval::Inbox>,
    approvals: BTreeMap<String, approval::ApprovedWarrant>,
    consumed_approvals: BTreeSet<String>,
    inline_js_code: bool,
    strict_http_v1: bool,
    trigger_identity: Option<TriggerIdentityContext>,
    http_key_scope: String,
    http_dedupe_run_scope: String,
    http_dedupe_deadline_ms: Option<i64>,
    failure_evidence: Option<step::FailureEvidence>,
    error_detail: Option<String>,
    completed_action_ids: actions::ActionIds,
    active_batch_children: BTreeSet<String>,
    child_approval_routes: BTreeMap<String, String>,
    forwarded_child_actions: BTreeSet<String>,
    child_decisions: VecDeque<(u64, approval::LedgerDecisionSignal)>,
    next_child_decision_seq: u64,
}

impl FlowRun {
    pub(super) fn complete_actions(&mut self, action_ids: &actions::ActionIds) {
        self.completed_action_ids.extend(action_ids);
    }

    fn sync_workflow_task(&mut self, history_length: u32) {
        if history_length > self.local_task_history_length {
            self.local_task_history_length = history_length;
            self.local_task_bytes = 0;
        }
        if self
            .webhook_response_pending_history_length
            .is_some_and(|recorded| history_length > recorded)
        {
            self.webhook_response_pending_history_length = None;
        }
    }

    pub(super) fn can_reserve_local_activity(&self, history_length: u32) -> bool {
        let webhook_pending = self
            .webhook_response_pending_history_length
            .is_some_and(|recorded| history_length <= recorded);
        let current_bytes = if history_length > self.local_task_history_length {
            0
        } else {
            self.local_task_bytes
        };
        !webhook_pending
            && current_bytes.saturating_add(MAX_LOCAL_RESULT_RESERVATION) <= MAX_LOCAL_TASK_BYTES
    }

    pub(super) fn try_reserve_local_activity(&mut self, history_length: u32) -> Option<u32> {
        self.sync_workflow_task(history_length);
        if !self.can_reserve_local_activity(history_length) {
            return None;
        }
        self.local_task_bytes = self
            .local_task_bytes
            .saturating_add(MAX_LOCAL_RESULT_RESERVATION);
        Some(history_length)
    }

    pub(super) fn reconcile_local_activity_bytes(
        &mut self,
        reserved_history_length: u32,
        payload_bytes: usize,
    ) {
        if self.local_task_history_length != reserved_history_length {
            return;
        }
        let actual = payload_bytes
            .min(flows_data::DEFAULT_EXTERNALIZE_THRESHOLD_BYTES)
            .saturating_add(LOCAL_ACTIVITY_MARKER_OVERHEAD_BYTES);
        let refund = MAX_LOCAL_RESULT_RESERVATION.saturating_sub(actual);
        self.local_task_bytes = self.local_task_bytes.saturating_sub(refund);
    }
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

fn has_non_live_run_mode(raw: &Value) -> bool {
    fn group(nodes: &Value) -> bool {
        nodes.as_array().is_some_and(|nodes| nodes.iter().any(node))
    }
    fn node(node: &Value) -> bool {
        node.get("runMode")
            .is_some_and(|mode| mode.as_str() != Some("live"))
            || node
                .get("body")
                .is_some_and(|body| group(body) || group(&body["nodes"]))
    }
    group(&raw["nodes"])
}

fn is_reentry_blocked(err: &temporalio_sdk::ActivityExecutionError) -> bool {
    matches!(
        err.reason(),
        Some(IncomingError::Application(failure)) if failure.type_name() == Some("REENTRY_BLOCKED")
    )
}

fn termination(code: &'static str) -> WorkflowTermination {
    match code {
        "CANCELLED" => WorkflowTermination::cancelled(),
        _ => ApplicationFailure::non_retryable(code).into(),
    }
}

fn evidenced_termination(
    code: &'static str,
    evidence: Option<step::FailureEvidence>,
    detail: Option<String>,
) -> WorkflowTermination {
    let message = match detail.filter(|_| code != "CANCELLED") {
        Some(detail) => format!("{code}: {detail}"),
        None => code.to_owned(),
    };
    match evidence.filter(|_| graph::is_terminal_error_code(code)) {
        Some(evidence) => ApplicationFailure::builder(message)
            .type_name(code.to_owned())
            .non_retryable(true)
            .details(evidence)
            .build()
            .into(),
        None if message != code => ApplicationFailure::builder(message)
            .type_name(code.to_owned())
            .non_retryable(true)
            .build()
            .into(),
        None => termination(code),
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

fn should_populate_schedule_identity(
    strict_http: bool,
    is_replay: bool,
    has_parent: bool,
    register_run: bool,
    trigger_is_schedule: bool,
) -> bool {
    strict_http && !is_replay && !has_parent && register_run && trigger_is_schedule
}

fn populate_schedule_identity(
    trigger_event: &mut Value,
    workflow_id: &str,
    workflow_time: Option<std::time::SystemTime>,
) {
    if let Some(obj) = trigger_event.as_object_mut()
        && obj.get("type").and_then(Value::as_str) == Some("schedule")
    {
        for key in ["executionId", "event_id"] {
            if obj
                .get(key)
                .and_then(Value::as_str)
                .is_none_or(|s| s.trim().is_empty())
            {
                obj.insert(key.into(), Value::String(workflow_id.to_owned()));
            }
        }
        if obj
            .get("scheduledAt")
            .and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
            && let Some(ts) = workflow_time.and_then(|t| {
                time::OffsetDateTime::from(t)
                    .format(&time::format_description::well_known::Rfc3339)
                    .ok()
            })
        {
            obj.insert("scheduledAt".into(), Value::String(ts));
        }
    }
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
            NodeKind::AgentLoop(config) => self.agent_loop(node, config, data, step).await,
            NodeKind::Llm(_) => self.native_llm(node, data, step).await,
            NodeKind::FileTransform(config) if self.ctx.patched(WAVE4_RUNTIME_V1_PATCH) => {
                self.file_transform(node, config, data, step).await
            }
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
            NodeKind::StopAndError(config) => {
                if self.ctx.patched(step::ERROR_DETAIL_V1_PATCH)
                    && let Some(raw_msg) = config.get("message")
                {
                    let rendered = template(raw_msg, data)?;
                    if let Some(text) = rendered.as_str() {
                        step.error_detail = flows_sandbox::sanitize_diagnostic(text);
                    }
                }
                Err("STOP_AND_ERROR")
            }
            _ => Err("UNSUPPORTED_NODE"),
        }
    }
}

impl FlowRun {
    fn from_input(input: FlowRunInput) -> Self {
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

    fn receive_event(&mut self, signal: ConnectionsEventSignal) {
        if self.org_id.is_some() && signal.org_id.as_deref() == self.org_id.as_deref() {
            self.events.receive(signal);
        }
    }

    pub(super) fn register_batch_child(&mut self, child_workflow_id: String) {
        self.active_batch_children.insert(child_workflow_id);
    }

    pub(super) fn unregister_batch_child(&mut self, child_workflow_id: &str) {
        self.active_batch_children.remove(child_workflow_id);
        self.child_approval_routes
            .retain(|_, wf_id| wf_id != child_workflow_id);
        if self.active_batch_children.is_empty() {
            self.child_decisions.clear();
            self.forwarded_child_actions.clear();
        }
    }

    pub(super) fn register_child_approval(&mut self, signal: ChildApprovalPendingSignal) {
        let Some(org) = self.org_id.as_deref() else {
            return;
        };
        if signal.org_id.as_deref().is_some_and(|id| id != org) {
            return;
        }
        if !signal.action_id.is_empty()
            && !signal.child_workflow_id.is_empty()
            && !self.forwarded_child_actions.contains(&signal.action_id)
        {
            self.child_approval_routes
                .insert(signal.action_id, signal.child_workflow_id);
        }
    }

    pub(super) fn child_approval_target(&self, action_id: &str) -> Option<String> {
        self.child_approval_routes.get(action_id).cloned()
    }

    pub(super) fn is_child_action_forwarded(&self, action_id: &str) -> bool {
        self.forwarded_child_actions.contains(action_id)
    }

    pub(super) fn mark_child_action_forwarded(&mut self, action_id: &str) {
        self.child_approval_routes.remove(action_id);
        self.forwarded_child_actions.insert(action_id.to_owned());
    }

    pub(super) fn child_decision_cursor(&self) -> u64 {
        self.next_child_decision_seq
    }

    pub(super) fn has_child_decision_since(&self, cursor: u64) -> bool {
        self.child_decisions
            .back()
            .is_some_and(|(seq, _)| *seq >= cursor)
    }

    pub(super) fn take_child_decisions_since(
        &self,
        cursor: u64,
    ) -> (u64, Vec<LedgerDecisionSignal>) {
        let mut next = cursor;
        let mut out = Vec::new();
        for (seq, signal) in &self.child_decisions {
            if *seq >= cursor {
                out.push(signal.clone());
                next = seq.saturating_add(1);
            }
        }
        (next, out)
    }

    fn receive_decision(&mut self, signal: LedgerDecisionSignal) {
        const MAX_PENDING_CHILD_DECISIONS: usize = 1024;
        let Some(org) = self.org_id.as_deref() else {
            return;
        };
        if signal.org_id.as_deref().is_some_and(|id| id != org) {
            return;
        }
        let mut handled_locally = false;
        for inbox in self.inboxes.values_mut() {
            if inbox.expects(&signal.action_id) {
                handled_locally = true;
            }
            inbox.receive(org, signal.clone());
        }
        if !handled_locally && !self.active_batch_children.is_empty() {
            let seq = self.next_child_decision_seq;
            self.next_child_decision_seq = self.next_child_decision_seq.saturating_add(1);
            if self.child_decisions.len() == MAX_PENDING_CHILD_DECISIONS {
                self.child_decisions.pop_front();
            }
            self.child_decisions.push_back((seq, signal));
        }
    }
}

pub fn definition_requires_v2_worker(
    definition: &Value,
    subflows: &BTreeMap<String, Value>,
) -> bool {
    definition_requires_v2_worker_with_context(definition, subflows, false)
}

pub fn definition_requires_v2_worker_with_context(
    definition: &Value,
    subflows: &BTreeMap<String, Value>,
    is_schedule_invocation: bool,
) -> bool {
    if let Some(trigger) = definition.get("trigger").and_then(Value::as_object)
        && trigger.get("type").and_then(Value::as_str) == Some("poll")
        && let Some(source) = trigger.get("source").and_then(Value::as_object)
        && source.get("kind").and_then(Value::as_str) == Some("http_request")
    {
        if source
            .get("cursorQueryParam")
            .and_then(Value::as_str)
            .is_some_and(|param| param.contains('[') || param.contains(']'))
        {
            return true;
        }
        if source
            .get("headers")
            .and_then(Value::as_object)
            .is_some_and(|headers| {
                headers.values().any(|v| {
                    v.get("$secretRef")
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.starts_with("connect:"))
                })
            })
        {
            return true;
        }
    }
    let mut stack: Vec<&Value> = Vec::new();
    if let Some(nodes) = definition.get("nodes").and_then(Value::as_array) {
        stack.extend(nodes);
    }
    for sub in subflows.values() {
        if let Some(nodes) = sub.get("nodes").and_then(Value::as_array) {
            stack.extend(nodes);
        }
    }
    let mut visited = 0usize;
    while let Some(node) = stack.pop() {
        visited += 1;
        if visited > 10_000 {
            return true;
        }
        let Some(obj) = node.as_object() else {
            continue;
        };
        match obj.get("type").and_then(Value::as_str) {
            Some("http_request") => {
                if let Some(pag) = obj.get("pagination")
                    && !pag.is_null()
                    && !pag.as_object().is_some_and(|m| {
                        m.len() == 1 && m.get("mode").and_then(Value::as_str) == Some("none")
                    })
                {
                    return true;
                }
                if let Some(headers) = obj.get("headers").and_then(Value::as_object)
                    && headers.values().any(|v| {
                        v.get("$secretRef")
                            .and_then(Value::as_str)
                            .is_some_and(|s| s.starts_with("connect:"))
                    })
                {
                    return true;
                }
                let trigger_is_schedule = is_schedule_invocation
                    || definition.pointer("/trigger/type").and_then(Value::as_str)
                        == Some("schedule");
                if let Some(key_src) = obj
                    .get("idempotencyKey")
                    .and_then(|k| k.get("$expr"))
                    .and_then(Value::as_str)
                    && serde_json::from_value::<flows_kernel::ir::NodeSpec>(node.clone())
                        .ok()
                        .is_some_and(|spec| flows_kernel::validate::needs_idempotency_key(&spec))
                    && flows_kernel::expr::parse_expr(key_src).is_ok_and(|parsed| {
                        parsed.references_schedule_identity(trigger_is_schedule)
                    })
                {
                    return true;
                }
            }
            Some("for_each") => {
                if let Some(body) = obj.get("body") {
                    if let Some(arr) = body.as_array() {
                        stack.extend(arr);
                    } else if let Some(nodes) = body.get("nodes").and_then(Value::as_array) {
                        stack.extend(nodes);
                    }
                }
            }
            Some("subflow") => {
                let raw_flow_slug = obj.get("flowSlug").and_then(Value::as_str);
                let raw_slug = obj.get("slug").and_then(Value::as_str);
                let raw_version = obj.get("flowVersionId").and_then(Value::as_str);
                let needs_pin_normalization = raw_flow_slug
                    .is_some_and(|s| s.trim().is_empty() || s.trim() != s)
                    || raw_slug.is_some_and(|s| s.trim() != s)
                    || raw_version.is_some_and(|s| s.trim() != s);
                if needs_pin_normalization {
                    return true;
                }
                if let Some(nodes) = obj
                    .get("definition")
                    .and_then(|d| d.get("nodes"))
                    .and_then(Value::as_array)
                {
                    stack.extend(nodes);
                }
            }
            _ => {}
        }
    }
    false
}

#[workflow]
#[derive(Default)]
pub struct FlowRunV2(FlowRun);

impl State for FlowRunV2 {
    fn flow(&self) -> &FlowRun {
        &self.0
    }
    fn flow_mut(&mut self) -> &mut FlowRun {
        &mut self.0
    }
}

#[workflow_methods]
impl FlowRunV2 {
    #[init]
    fn new(_ctx: &WorkflowContextView, input: FlowRunInput) -> Self {
        Self(FlowRun::from_input(input))
    }

    #[query(name = "org_id")]
    pub fn org_id(&self, _ctx: &WorkflowContextView) -> Option<String> {
        self.0.org_id.clone()
    }

    #[query(name = "webhook_response")]
    pub fn webhook_response(&self, _ctx: &WorkflowContextView) -> Option<WebhookResponse> {
        self.0.webhook_response.clone()
    }

    #[signal(name = "connections.consent_withdrawn")]
    pub fn consent_withdrawn(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: ConsentWithdrawalSignal,
    ) {
        self.0.withdraw(signal);
    }

    #[signal(name = "ledger.decision")]
    pub fn ledger_decision(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: LedgerDecisionSignal,
    ) {
        self.0.receive_decision(signal);
    }

    #[signal(name = "flows.child_approval_pending")]
    pub fn child_approval_pending(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: ChildApprovalPendingSignal,
    ) {
        self.0.register_child_approval(signal);
    }

    #[signal(name = "connections.event")]
    pub fn connections_event(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: ConnectionsEventSignal,
    ) {
        self.0.receive_event(signal);
    }

    #[run]
    pub async fn run(ctx: &mut WorkflowContext<Self>) -> WorkflowResult<Value> {
        run_flow(ctx).await
    }
}

#[workflow_methods]
impl FlowRun {
    #[init]
    fn new(_ctx: &WorkflowContextView, input: FlowRunInput) -> Self {
        Self::from_input(input)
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

    #[signal(name = "flows.child_approval_pending")]
    pub fn child_approval_pending(
        &mut self,
        _ctx: &mut SyncWorkflowContext<Self>,
        signal: ChildApprovalPendingSignal,
    ) {
        self.register_child_approval(signal);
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
        run_flow(ctx).await
    }
}

async fn run_flow<W: State>(ctx: &mut WorkflowContext<W>) -> WorkflowResult<Value> {
    let mut input = ctx
        .state_mut(|s| s.flow_mut().input.take())
        .ok_or_else(|| termination("INVALID_DEFINITION"))?;
    input.validate_org().map_err(termination)?;
    let trigger_is_schedule = input
        .definition
        .pointer("/trigger/type")
        .and_then(Value::as_str)
        == Some("schedule");
    let is_schedule_invocation = trigger_is_schedule
        || (input.trigger_event.get("type").and_then(Value::as_str) == Some("schedule")
            && input
                .trigger_event
                .get("scheduleId")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty()));
    let mut enrich_schedule_identity = false;
    if input.register_run == Some(true) && ctx.patched(REGISTER_RUN_V1_PATCH) {
        enrich_schedule_identity = should_populate_schedule_identity(
            input.strict_http_v1 == Some(true),
            input.replay.is_some(),
            ctx.info().parent().is_some(),
            true,
            is_schedule_invocation,
        ) && ctx.patched(SCHEDULE_IDENTITY_V1_PATCH);
        if enrich_schedule_identity {
            populate_schedule_identity(
                &mut input.trigger_event,
                ctx.workflow_id(),
                ctx.workflow_time(),
            );
        }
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
        let registered = ctx
            .execute_activity(
                crate::activities::FlowActivities::register_run,
                register,
                opts,
            )
            .await;
        match registered {
            Ok(registered_id) => input.run_record_id = registered_id,
            Err(err) => {
                let msg = err.to_string();
                if is_reentry_blocked(&err) && ctx.patched(WAVE4_CONTRACTS_V1_PATCH) {
                    return Ok(json!({
                        "status": "succeeded",
                        "output": {"skipped": true, "reason": "reentry_blocked"}
                    }));
                }
                return Err(if msg.contains("QUOTA_EXCEEDED") {
                    termination("QUOTA_EXCEEDED")
                } else {
                    termination("RUN_REGISTER_FAILED")
                });
            }
        }
    }
    // Root workflows latch the patch decision once; child subflows inherit their
    // parent's mode via `inline_js_code` so an unpatched legacy parent that starts
    // a new child after deployment preserves legacy code-node compatibility.
    let inline_js = if ctx.info().parent().is_some() {
        input.inline_js_code == Some(true)
    } else {
        ctx.patched(INLINE_JS_CODE_V1_PATCH)
    };
    ctx.state_mut(|state| state.flow_mut().inline_js_code = inline_js);
    // Legacy pre-Wave-5.3 Temporal Schedules omit strict_trigger_validation so both
    // replays AND fresh ticks of previously published schedule snapshots keep working.
    let strict_triggers = if input.strict_trigger_validation == Some(true) {
        ctx.patched(STRICT_TRIGGER_VALIDATION_V1_PATCH)
    } else {
        false
    };
    let strict_http = if input.strict_http_v1 == Some(true) {
        ctx.patched(HTTP_PAGINATION_V1_PATCH)
    } else {
        false
    };
    let trigger_identity = if strict_http {
        input.trigger_identity.clone()
    } else {
        None
    };
    let initial_http_key_scope = input.http_key_scope.clone().unwrap_or_default();
    let (initial_http_dedupe_run_scope, initial_http_dedupe_deadline_ms) =
        if strict_http && ctx.patched(HTTP_LOOP_KEY_DEDUPE_V2_PATCH) {
            let scope = input.http_dedupe_run_scope.clone().unwrap_or_else(|| {
                let info = ctx.info();
                http_dedupe_run_scope(info.workflow_id(), info.first_execution_run_id())
            });
            let deadline_ms = input.http_dedupe_deadline_ms.or_else(|| {
                ctx.workflow_time()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .and_then(|d| i64::try_from(d.as_millis()).ok())
                    .map(|now_ms| now_ms.saturating_add(HTTP_DEDUPE_WINDOW_MS))
            });
            (scope, deadline_ms)
        } else {
            (String::new(), None)
        };
    ctx.state_mut(|state| {
        let flow = state.flow_mut();
        flow.strict_http_v1 = strict_http;
        flow.trigger_identity = trigger_identity;
        flow.http_key_scope = initial_http_key_scope;
        flow.http_dedupe_run_scope = initial_http_dedupe_run_scope;
        flow.http_dedupe_deadline_ms = initial_http_dedupe_deadline_ms;
    });
    let allow_legacy_wave4 = !ctx.patched(WAVE4_CONTRACTS_V1_PATCH);
    let runtime_v1 = ctx.patched(WAVE4_RUNTIME_V1_PATCH);
    let flow = match input.take_definition_with_ecma_whitespace(
        inline_js,
        strict_triggers,
        strict_http,
        allow_legacy_wave4,
        runtime_v1,
        || ctx.patched(DEF_ECMA_WHITESPACE_V1_PATCH),
    ) {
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
    let mut trigger_event = input.trigger_event.take();
    if enrich_schedule_identity && strict_http && is_schedule_invocation {
        populate_schedule_identity(&mut trigger_event, ctx.workflow_id(), ctx.workflow_time());
    }
    let mut data = json!({"trigger":trigger_event,"steps":{},"vars":{}});
    let exec = Execution::new(ctx, &input, &graph);
    ctx.state_mut(|state| {
        let flow_state = state.flow_mut();
        flow_state.cancel_on_withdrawal = input.cancel_on_withdrawal.unwrap_or(false)
            || flow
                .tenant
                .consent_policy
                .as_ref()
                .and_then(|policy| policy.cancel_on_withdrawal)
                .unwrap_or(false);
        if flow_state.consent_withdrawn {
            exec.cancel.cancel();
        }
        flow_state.consent_cancel = Some(exec.cancel.clone());
    });
    let active = match input.start_nodes(&graph, &flow.trigger.id, &mut data, strict_http) {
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
            let mut cancelled = json!({
                "status":"cancelled", "error":{"code":"CONSENT_WITHDRAWN"}, "output":null
            });
            let completed = ctx.state(|s| s.flow().completed_action_ids.clone());
            if !completed.is_empty()
                && ctx.info().parent().is_some()
                && ctx.patched(step::GOVERNED_TERMINAL_V1_PATCH)
            {
                completed.seal_into(&mut cancelled);
            }
            return Ok(cancelled);
        }
        result => result
            .map_err(|code| {
                if ctx.info().parent().is_some() {
                    children::child_termination(ctx, code)
                } else {
                    children::root_termination(ctx, code)
                }
            })?
            .unwrap_or_default(),
    };
    crate::control_plane::sanitize_output(&mut output);
    if ctx.info().parent().is_some() {
        // A parent cannot shrink a result already committed to child history.
        output = exec
            .child_value(output)
            .await
            .map_err(|code| children::child_termination(ctx, code))?;
        let mut result = json!({"status":"succeeded","output":output});
        let completed = ctx.state(|s| s.flow().completed_action_ids.clone());
        if !completed.is_empty() && ctx.patched(step::GOVERNED_TERMINAL_V1_PATCH) {
            completed.seal_into(&mut result);
        }
        return Ok(result);
    }
    let mut result = json!({"status":"succeeded","output":output});
    if let Some(webhook_response) = ctx.state(|s| s.flow().webhook_response.clone())
        && data::json_size(&webhook_response, 256 * 1024)
            .ok()
            .flatten()
            .is_some()
    {
        result["webhookResponse"] = json!(webhook_response);
    }
    Ok(result)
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
        assert!(
            make()
                .take_definition(false, true, true, false, false)
                .is_ok()
        );
        assert_eq!(
            make().take_definition(true, true, true, false, false).err(),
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
        assert!(
            make()
                .take_definition(true, false, true, false, false)
                .is_ok()
        );
        assert_eq!(
            make().take_definition(true, true, true, false, false).err(),
            Some("INVALID_DEFINITION")
        );
    }

    #[test]
    fn unpatched_take_definition_preserves_legacy_http_replay_compatibility() {
        let legacy_http_def = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "test",
            "title": "Legacy HTTP Replay",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [{
                "id": "fetch",
                "type": "http_request",
                "method": "POST",
                "url": "https://api.example.test/items",
                "sideEffects": "non_idempotent",
                "idempotencyKey": {"$expr": "trigger.id"},
                "paginate": true
            }],
            "edges": [{"from": "start", "port": "out", "to": "fetch"}]
        });
        let make = || {
            serde_json::from_value::<FlowRunInput>(json!({
                "org_id": "ours", "flow_slug": "test", "flow_version_id": "v1",
                "run_record_id": "r1", "definition": legacy_http_def, "trigger_event": {}
            }))
            .unwrap()
        };
        assert!(
            make()
                .take_definition(true, true, false, false, false)
                .is_ok()
        );
        assert_eq!(
            make().take_definition(true, true, true, false, false).err(),
            Some("INVALID_DEFINITION")
        );

        let null_effects_def = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "test",
            "title": "Null Side Effects Check",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [{
                "id": "fetch",
                "type": "http_request",
                "method": "GET",
                "url": "https://api.example.test/items",
                "sideEffects": null
            }],
            "edges": [{"from": "start", "port": "out", "to": "fetch"}]
        });
        let make_null = || {
            serde_json::from_value::<FlowRunInput>(json!({
                "org_id": "ours", "flow_slug": "test", "flow_version_id": "v1",
                "run_record_id": "r1", "definition": null_effects_def, "trigger_event": {}
            }))
            .unwrap()
        };
        assert!(
            make_null()
                .take_definition(true, true, false, false, false)
                .is_ok()
        );
        assert_eq!(
            make_null()
                .take_definition(true, true, true, false, false)
                .err(),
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
        let first = make("Cache Hit Test")
            .take_definition(true, true, true, false, false)
            .unwrap();
        let second = make("Cache Hit Test")
            .take_definition(true, true, true, false, false)
            .unwrap();
        assert!(Arc::ptr_eq(&first, &second));

        let different_flags = make("Cache Hit Test")
            .take_definition(false, true, true, false, false)
            .unwrap();
        assert!(!Arc::ptr_eq(&first, &different_flags));

        let different_http_flag = make("Cache Hit Test")
            .take_definition(true, true, false, false, false)
            .unwrap();
        assert!(!Arc::ptr_eq(&first, &different_http_flag));

        let different_body = make("Cache Hit Test V2")
            .take_definition(true, true, true, false, false)
            .unwrap();
        assert!(!Arc::ptr_eq(&first, &different_body));
    }

    fn wave4_input(nodes: Value) -> FlowRunInput {
        let first = nodes[0]["id"].clone();
        serde_json::from_value(json!({
            "org_id": "ours", "flow_slug": "wave4-gate", "flow_version_id": "v1",
            "run_record_id": "r1", "trigger_event": {},
            "definition": {
                "schema": "archway.flows.definition.v1", "slug": "wave4-gate", "title": "Wave 4 gate",
                "tenant": {"connectProfileSlug": "primary"},
                "trigger": {"id": "start", "type": "manual"},
                "nodes": nodes,
                "edges": [{"from": "start", "port": "out", "to": first}]
            }
        }))
        .unwrap()
    }

    #[test]
    fn wave4_validation_is_skipped_only_for_legacy_replays() {
        let invalid = || wave4_input(json!([{"id": "a", "type": "noop", "runMode": "paused"}]));
        assert_eq!(
            invalid()
                .take_definition(true, true, true, false, false)
                .err(),
            Some("INVALID_DEFINITION")
        );
        assert!(
            invalid()
                .take_definition(true, true, true, true, false)
                .is_ok()
        );
        let ssrf = || {
            wave4_input(
                json!([{"id": "a", "type": "file_transform", "operation": "blob_fetch",
                "url": "https://127.0.0.1/a"}]),
            )
        };
        assert_eq!(
            ssrf().take_definition(true, true, true, false, false).err(),
            Some("INVALID_DEFINITION")
        );
        assert!(
            ssrf()
                .take_definition(true, true, true, true, false)
                .is_ok()
        );
    }

    #[test]
    fn wave4_validation_mode_is_part_of_the_validated_flow_cache_key() {
        let make = || wave4_input(json!([{"id": "a", "type": "noop", "runMode": "live"}]));
        let strict = make()
            .take_definition(true, true, true, false, false)
            .unwrap();
        let again = make()
            .take_definition(true, true, true, false, false)
            .unwrap();
        let legacy = make()
            .take_definition(true, true, true, true, false)
            .unwrap();
        assert!(Arc::ptr_eq(&strict, &again));
        assert!(!Arc::ptr_eq(&strict, &legacy));
    }

    #[test]
    fn non_live_run_modes_fail_closed_until_the_runtime_supports_them() {
        for mode in ["manual", "draft"] {
            let mut top = wave4_input(json!([{"id": "a", "type": "noop", "runMode": mode}]));
            assert_eq!(
                top.take_definition(true, true, true, false, false).err(),
                Some("UNSUPPORTED_RUN_MODE"),
                "{mode}"
            );
            let mut nested = wave4_input(json!([{"id": "a", "type": "for_each",
                "items": {"$expr": "trigger.items"},
                "body": [{"id": "b", "type": "noop", "runMode": mode}]}]));
            assert_eq!(
                nested.take_definition(true, true, true, false, false).err(),
                Some("UNSUPPORTED_RUN_MODE"),
                "{mode}"
            );
            let mut graph_body = wave4_input(json!([{"id": "a", "type": "for_each",
                "items": {"$expr": "trigger.items"},
                "body": {"nodes": [{"id": "b", "type": "noop", "runMode": mode}]}}]));
            assert_eq!(
                graph_body
                    .take_definition(true, true, true, false, false)
                    .err(),
                Some("UNSUPPORTED_RUN_MODE"),
                "{mode}"
            );
            let mut legacy = wave4_input(json!([{"id": "a", "type": "noop", "runMode": mode}]));
            assert!(
                legacy
                    .take_definition(true, true, true, true, false)
                    .is_ok()
            );
        }
        let mut live = wave4_input(json!([{"id": "a", "type": "noop", "runMode": "live"}]));
        assert!(live.take_definition(true, true, true, false, false).is_ok());
        let mut data =
            wave4_input(json!([{"id": "a", "type": "noop", "output": {"runMode": "manual"}}]));
        assert!(data.take_definition(true, true, true, false, false).is_ok());
    }

    #[test]
    fn runtime_v1_accepts_manual_and_draft_run_modes_including_nested_bodies() {
        for mode in ["manual", "draft"] {
            let mut top = wave4_input(json!([{"id": "a", "type": "noop", "runMode": mode}]));
            assert!(
                top.take_definition(true, true, true, false, true).is_ok(),
                "{mode}"
            );
            let mut nested = wave4_input(json!([{"id": "a", "type": "for_each",
                "items": {"$expr": "trigger.items"},
                "body": [{"id": "b", "type": "noop", "runMode": mode}]}]));
            assert!(
                nested
                    .take_definition(true, true, true, false, true)
                    .is_ok(),
                "{mode}"
            );
        }
        let mut unknown = wave4_input(json!([{"id": "a", "type": "noop", "runMode": "later"}]));
        assert!(
            unknown
                .take_definition(true, true, true, false, true)
                .is_err()
        );
    }

    #[test]
    fn strict_take_definition_validates_external_subflows_with_caller_loop_context() {
        let child_def = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "child-ext",
            "title": "Child External",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {"id": "c_start", "type": "subflow"},
            "nodes": [{
                "id": "c_post",
                "type": "http_request",
                "method": "POST",
                "url": "https://api.example.test/items",
                "sideEffects": "non_idempotent",
                "idempotencyKey": {"$expr": "concat('sub:', trigger.itemId)"}
            }],
            "edges": [{"from": "c_start", "port": "out", "to": "c_post"}]
        });
        let make_parent = |input_expr: &str, subflows: Value| {
            serde_json::from_value::<FlowRunInput>(json!({
                "org_id": "ours",
                "flow_slug": "parent-ext",
                "flow_version_id": "v1",
                "run_record_id": "r1",
                "definition": {
                    "schema": "archway.flows.definition.v1",
                    "slug": "parent-ext",
                    "title": "Parent External",
                    "tenant": {"connectProfileSlug": "primary"},
                    "trigger": {"id": "start", "type": "manual"},
                    "nodes": [{
                        "id": "each",
                        "type": "for_each",
                        "items": {"$expr": "trigger.items"},
                        "body": [{
                            "id": "call_child",
                            "type": "subflow",
                            "flowSlug": "child-ext",
                            "flowVersionId": "v1",
                            "input": {"itemId": {"$expr": input_expr}}
                        }]
                    }],
                    "edges": [{"from": "start", "port": "out", "to": "each"}]
                },
                "subflows": subflows,
                "trigger_event": {}
            }))
            .unwrap()
        };

        assert_eq!(
            make_parent("trigger.id", json!({"child-ext:v1": child_def}))
                .take_definition(true, true, true, false, false)
                .err(),
            Some("INVALID_DEFINITION")
        );
        assert!(
            make_parent("trigger.id", json!({"child-ext:v1": child_def}))
                .take_definition(true, true, false, false, false)
                .is_ok()
        );
        assert!(
            make_parent("loop.item.id", json!({"child-ext:v1": child_def}))
                .take_definition(true, true, true, false, false)
                .is_ok()
        );
        assert_eq!(
            make_parent("loop.item.id", json!({}))
                .take_definition(true, true, true, false, false)
                .err(),
            Some("INVALID_DEFINITION")
        );
    }

    #[test]
    fn populate_schedule_identity_sets_once_and_preserves_original_on_replay() {
        let mut payload = json!({"type": "schedule", "scheduleId": "nightly"});
        populate_schedule_identity(
            &mut payload,
            "sched:org:flow:nightly-2026-12-22T00:00:00Z",
            Some(std::time::UNIX_EPOCH),
        );
        assert_eq!(
            payload["executionId"],
            "sched:org:flow:nightly-2026-12-22T00:00:00Z"
        );
        assert_eq!(
            payload["event_id"],
            "sched:org:flow:nightly-2026-12-22T00:00:00Z"
        );
        assert_eq!(payload["scheduledAt"], "1970-01-01T00:00:00Z");
        populate_schedule_identity(
            &mut payload,
            "org:flow:replay:run1:post:uuid",
            Some(std::time::UNIX_EPOCH + std::time::Duration::from_secs(60)),
        );
        assert_eq!(
            payload["executionId"],
            "sched:org:flow:nightly-2026-12-22T00:00:00Z"
        );
        assert_eq!(
            payload["event_id"],
            "sched:org:flow:nightly-2026-12-22T00:00:00Z"
        );
        assert_eq!(payload["scheduledAt"], "1970-01-01T00:00:00Z");

        // Non-schedule triggers (webhooks, child subflows, manual starts) must never be enriched
        assert!(should_populate_schedule_identity(
            true, false, false, true, true
        ));
        assert!(!should_populate_schedule_identity(
            true, false, false, false, false
        ));
        assert!(!should_populate_schedule_identity(
            true, false, true, true, true
        ));
        assert!(!should_populate_schedule_identity(
            true, true, false, true, true
        ));
        assert!(!should_populate_schedule_identity(
            true, false, false, false, true
        ));
    }

    #[test]
    fn take_definition_accepts_legacy_unanchored_patterns_on_start_and_replay() {
        let make = |trigger: Value, node: Value| {
            let mut input: FlowRunInput = serde_json::from_value(json!({
                "org_id": "org_1",
                "flow_id": "flow_1",
                "flow_slug": "legacy-pattern-flow",
                "flow_version_id": "ver_1",
                "run_record_id": "run_1",
                "connect_profile_slug": "shop",
                "definition": {
                    "schema": "archway.flows.definition.v1",
                    "slug": "legacy-pattern-flow",
                    "title": "Legacy pattern flow",
                    "tenant": { "connectProfileSlug": "shop" },
                    "trigger": trigger,
                    "nodes": [node],
                    "edges": [{ "from": "start", "port": "out", "to": "step" }]
                },
                "trigger_event": {}
            }))
            .unwrap();
            input.take_definition(true, true, true, false, true)
        };
        let legacy_schema = json!({
            "type": "object",
            "properties": { "code": { "type": "string", "pattern": "\\d+" } },
            "required": ["code"],
            "additionalProperties": false
        });
        assert!(
            make(
                json!({ "id": "start", "type": "form", "inputSchema": legacy_schema }),
                json!({ "id": "step", "type": "noop" }),
            )
            .is_ok()
        );
        assert!(
            make(
                json!({ "id": "start", "type": "manual" }),
                json!({
                    "id": "step",
                    "type": "agent",
                    "allowedTools": ["read"],
                    "maxSteps": 2,
                    "timeoutMs": 1000,
                    "outputSchema": legacy_schema,
                    "llm": {
                        "provider": "openai",
                        "model": "gpt-5",
                        "credentialRef": "connect:shop/openai_key",
                        "responseSchema": legacy_schema
                    }
                }),
            )
            .is_ok()
        );
    }

    #[test]
    fn evidenced_termination_preserves_detail_and_error_type_name() {
        use temporalio_common::{
            data_converters::{DataConverter, SerializationContextData},
            error::OutgoingError,
            protos::temporal::api::failure::v1::failure::FailureInfo,
        };

        let WorkflowTermination::Failed(failed) = evidenced_termination(
            "STOP_AND_ERROR",
            None,
            Some("Order #1001 failed validation".into()),
        ) else {
            panic!("expected failed termination");
        };
        let encoded = DataConverter::default().to_failure(
            &SerializationContextData::None,
            OutgoingError::Workflow(failed),
        );
        assert_eq!(
            encoded.message,
            "STOP_AND_ERROR: Order #1001 failed validation"
        );
        let Some(FailureInfo::ApplicationFailureInfo(app)) = encoded.failure_info else {
            panic!("expected application failure info");
        };
        assert_eq!(app.r#type, "STOP_AND_ERROR");
        assert!(app.non_retryable);
    }

    #[test]
    fn child_approval_routing_enforces_org_isolation_and_separates_local_vs_child_decisions() {
        let mut run = FlowRun {
            org_id: Some("org_a".into()),
            ..FlowRun::default()
        };
        let cursor0 = run.child_decision_cursor();
        assert!(!run.has_child_decision_since(cursor0));

        // Decisions arriving with no active batch children are not queued for forwarding.
        run.receive_decision(
            serde_json::from_value(json!({
                "orgId": "org_a",
                "actionId": "local_act_orphan",
                "decision": "approved"
            }))
            .unwrap(),
        );
        assert!(!run.has_child_decision_since(cursor0));

        run.register_batch_child("wf:loop:batch:0".into());
        run.register_batch_child("wf:loop:batch:1".into());
        run.register_child_approval(ChildApprovalPendingSignal {
            org_id: Some("org_b".into()),
            action_id: "local_act_wrong_org".into(),
            child_workflow_id: "wf:loop:batch:0".into(),
        });
        assert_eq!(run.child_approval_target("local_act_wrong_org"), None);

        run.register_child_approval(ChildApprovalPendingSignal {
            org_id: Some("org_a".into()),
            action_id: "local_act_item_0".into(),
            child_workflow_id: "wf:loop:batch:0".into(),
        });
        run.register_child_approval(ChildApprovalPendingSignal {
            org_id: Some("org_a".into()),
            action_id: "local_act_item_1".into(),
            child_workflow_id: "wf:loop:batch:1".into(),
        });
        assert_eq!(
            run.child_approval_target("local_act_item_0").as_deref(),
            Some("wf:loop:batch:0")
        );
        assert_eq!(
            run.child_approval_target("local_act_item_1").as_deref(),
            Some("wf:loop:batch:1")
        );

        // Wrong org decision must be dropped.
        run.receive_decision(
            serde_json::from_value(json!({
                "orgId": "org_b",
                "actionId": "local_act_item_0",
                "decision": "approved"
            }))
            .unwrap(),
        );
        assert!(!run.has_child_decision_since(cursor0));

        // Matching org decision is queued for active batch children.
        run.receive_decision(
            serde_json::from_value(json!({
                "orgId": "org_a",
                "actionId": "local_act_item_0",
                "decision": "approved"
            }))
            .unwrap(),
        );
        assert!(run.has_child_decision_since(cursor0));
        let (cursor1, decisions) = run.take_child_decisions_since(cursor0);
        assert_eq!(decisions.len(), 1);
        assert_eq!(decisions[0].action_id, "local_act_item_0");
        assert!(!run.has_child_decision_since(cursor1));

        run.mark_child_action_forwarded("local_act_item_0");
        assert!(run.is_child_action_forwarded("local_act_item_0"));
        assert_eq!(run.child_approval_target("local_act_item_0"), None);

        // Unregistering batch:0 leaves batch:1 route intact.
        run.unregister_batch_child("wf:loop:batch:0");
        assert_eq!(
            run.child_approval_target("local_act_item_1").as_deref(),
            Some("wf:loop:batch:1")
        );

        // Unregistering the final child clears queues and forwarded markers.
        run.unregister_batch_child("wf:loop:batch:1");
        assert_eq!(run.child_approval_target("local_act_item_1"), None);
        assert!(!run.is_child_action_forwarded("local_act_item_0"));
    }

    #[test]
    fn take_definition_gates_ecma_whitespace_patch_lazily_and_isolates_cache() {
        let make_input = |slug: &str, version: &str, instructions: &str, stop: &str| {
            serde_json::from_value::<FlowRunInput>(json!({
                "org_id": "org_ws",
                "flow_slug": slug,
                "flow_version_id": version,
                "run_record_id": "run_ws",
                "definition": {
                    "schema": "archway.flows.definition.v1",
                    "slug": slug,
                    "title": "Whitespace patch gate check",
                    "tenant": { "connectProfileSlug": "store-primary" },
                    "trigger": { "id": "start", "type": "manual" },
                    "nodes": [
                        {
                            "id": "run_loop",
                            "type": "agent_loop",
                            "instructions": instructions,
                            "stopCondition": stop,
                            "allowedTools": ["shopify_get_order"],
                            "maxTurns": 2,
                            "maxTokens": 1024,
                            "timeoutMs": 5000
                        }
                    ],
                    "edges": [{ "from": "start", "port": "out", "to": "run_loop" }]
                },
                "trigger_event": {}
            }))
            .expect("valid FlowRunInput")
        };

        // 1. Normal ASCII definitions MUST NOT consult the whitespace patch callback at all.
        let mut ascii = make_input("ws-ascii-check", "ver_ascii", "Inspect the order", "DONE");
        let mut patch_called = false;
        assert!(
            ascii
                .take_definition_with_ecma_whitespace(true, true, true, false, true, || {
                    patch_called = true;
                    true
                })
                .is_ok()
        );
        assert!(
            !patch_called,
            "normal ASCII definitions must never emit flows-def-ecma-whitespace-v1"
        );

        // 2. U+0085 (NEL): accepted when patched (new runs), rejected when unpatched (legacy replay).
        let mut nel_unpatched = make_input("ws-nel-check", "ver_nel", "\u{0085}", "\u{0085}");
        let mut nel_called = false;
        assert_eq!(
            nel_unpatched
                .take_definition_with_ecma_whitespace(true, true, true, false, true, || {
                    nel_called = true;
                    false
                })
                .err(),
            Some("INVALID_AGENT_LOOP")
        );
        assert!(nel_called);

        let mut nel_patched = make_input("ws-nel-check", "ver_nel", "\u{0085}", "\u{0085}");
        assert!(
            nel_patched
                .take_definition_with_ecma_whitespace(true, true, true, false, true, || true)
                .is_ok()
        );

        // 3. U+FEFF (BOM): accepted when unpatched (historical replay), rejected when patched (new runs),
        //    and the validation cache MUST isolate the two modes for identical (slug, version, definition).
        let mut bom_unpatched = make_input("ws-bom-cache", "ver_bom", "\u{FEFF}", "\u{FEFF}");
        assert!(
            bom_unpatched
                .take_definition_with_ecma_whitespace(true, true, true, false, true, || false)
                .is_ok()
        );
        let mut bom_patched = make_input("ws-bom-cache", "ver_bom", "\u{FEFF}", "\u{FEFF}");
        assert_eq!(
            bom_patched
                .take_definition_with_ecma_whitespace(true, true, true, false, true, || true)
                .err(),
            Some("INVALID_AGENT_LOOP"),
            "cached legacy U+FEFF validation must never poison patched execution"
        );
    }
}
