use std::{collections::BTreeMap, time::Duration};

use flows_kernel::{
    canonical::MAX_SAFE_INTEGER,
    ir::{Config, ExprOrString, NodeSpec, SideEffects},
};
use serde::{Deserialize, Deserializer, de::Error as _};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use temporalio_common::ActivityCloseTimeouts;
use temporalio_sdk::{ActivityCancellationType, ActivityOptions};

use super::{
    Execution, FlowRunInput, Output, State, Step, StepResult,
    agent::{AGENT_ECMA_WHITESPACE_V1_PATCH, self_approval, trim_agent_str},
    data::json_size,
    step::{ECMA_WHITESPACE_STEP_LLM_V1_PATCH, idempotency_key_with_ecma},
    template,
};
use crate::activities::{
    AGENT_HEARTBEAT_TIMEOUT, AGENT_LOOP_MODE, AgentLoopFailureEvidence, AgentRunRequest,
    FlowActivities, MutationPolicy, Warrant,
};

const INVALID: &str = "INVALID_AGENT_LOOP";
const MAX_INSTRUCTION_CHARS: usize = 16_000;
const ACTIVITY_GRACE: Duration = Duration::from_secs(20);
const QUEUE_GRACE: Duration = Duration::from_secs(30);
const MAX_REQUEST_BYTES: usize = 1_048_576;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WarrantPin {
    warrant_ref: ExprOrString,
    schema_hash: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoopConfig {
    instructions: Value,
    allowed_tools: Vec<String>,
    #[serde(deserialize_with = "exact_u32")]
    max_turns: u32,
    #[serde(default, deserialize_with = "optional_exact_u32")]
    max_tokens: Option<u32>,
    #[serde(deserialize_with = "exact_u64")]
    timeout_ms: u64,
    mutation_policy: Option<MutationPolicy>,
    warrants: Option<BTreeMap<String, WarrantPin>>,
    output_schema: Option<Value>,
    input: Option<Value>,
    stop_condition: Option<Value>,
    model: Option<String>,
    temperature: Option<f64>,
    #[serde(default, deserialize_with = "optional_exact_u32")]
    max_tool_output_bytes: Option<u32>,
    task_queue: Option<String>,
}

fn exact_integer(value: &Value) -> Option<u64> {
    const MAX: u64 = MAX_SAFE_INTEGER as u64;
    if let Some(integer) = value.as_u64() {
        return (integer <= MAX).then_some(integer);
    }
    let float = value.as_f64()?;
    let exact = float.is_finite()
        && float.fract() == 0.0
        && (0.0..=MAX as f64).contains(&float)
        && !float.is_sign_negative();
    exact.then_some(float as u64)
}

fn exact_u64<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    exact_integer(&Value::deserialize(deserializer)?)
        .ok_or_else(|| D::Error::custom("expected an exact unsigned integer"))
}

fn exact_u32<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u32, D::Error> {
    exact_u64(deserializer)?
        .try_into()
        .map_err(|_| D::Error::custom("integer out of range"))
}

fn optional_exact_u32<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<u32>, D::Error> {
    match Value::deserialize(deserializer)? {
        Value::Null => Ok(None),
        value => exact_integer(&value)
            .and_then(|integer| u32::try_from(integer).ok())
            .map(Some)
            .ok_or_else(|| D::Error::custom("expected an exact unsigned integer")),
    }
}

pub(super) struct PendingWarrant {
    pub(super) tool: String,
    pub(super) reference: ExprOrString,
    pub(super) schema_hash: String,
}

struct LoopDispatch {
    request: AgentRunRequest,
    warrants: Vec<PendingWarrant>,
    queue: Option<String>,
}

struct Invocation<'a> {
    workflow_id: &'a str,
    run_id: &'a str,
}

impl Invocation<'_> {
    fn id(&self, node_id: &str, data: &Value) -> String {
        let Self {
            workflow_id,
            run_id,
        } = self;
        let item = data.pointer("/loop/index").and_then(Value::as_u64);
        let scope = json!([workflow_id, run_id, node_id, item]).to_string();
        format!("inv:{}", hex::encode(Sha256::digest(scope.as_bytes())))
    }
}

#[cfg(test)]
fn prepare_agent_loop(
    run: &FlowRunInput,
    profile: &str,
    invocation: &Invocation<'_>,
    node: &NodeSpec,
    config: &Config,
    data: &Value,
) -> StepResult<LoopDispatch> {
    prepare_agent_loop_with_ecma(
        run,
        profile,
        invocation,
        node,
        config,
        data,
        || true,
        || true,
    )
}

#[allow(clippy::too_many_arguments)]
fn prepare_agent_loop_with_ecma(
    run: &FlowRunInput,
    profile: &str,
    invocation: &Invocation<'_>,
    node: &NodeSpec,
    config: &Config,
    data: &Value,
    use_ecma: impl FnOnce() -> bool,
    use_step_ecma: impl FnMut() -> bool,
) -> StepResult<LoopDispatch> {
    let llm_max_tokens = config
        .get("llm")
        .and_then(Value::as_object)
        .and_then(|llm| llm.get("maxTokens"))
        .and_then(exact_integer)
        .and_then(|n| u32::try_from(n).ok());
    let config: LoopConfig =
        serde_json::from_value(Value::Object(config.clone())).map_err(|_| INVALID)?;
    let max_tokens = match (config.max_tokens, llm_max_tokens) {
        (Some(top), None) => top,
        (None, Some(llm_cap)) => llm_cap,
        _ => return Err(INVALID),
    };
    let unique: std::collections::BTreeSet<&String> = config.allowed_tools.iter().collect();
    if !(1..=32).contains(&config.allowed_tools.len())
        || unique.len() != config.allowed_tools.len()
        || config
            .allowed_tools
            .iter()
            .any(|name| name.trim().is_empty())
        || !(1..=25).contains(&config.max_turns)
        || !(512..=200_000).contains(&max_tokens)
        || !(1_000..=300_000).contains(&config.timeout_ms)
    {
        return Err(INVALID);
    }
    if config.allowed_tools.iter().any(|name| self_approval(name)) {
        return Err("AGENT_SELF_APPROVAL_BLOCKED");
    }
    let instructions = template(&config.instructions, data)?;
    let instructions = instructions
        .as_str()
        .map(|raw| trim_agent_str(raw, use_ecma))
        .filter(|text| !text.is_empty() && text.chars().count() <= MAX_INSTRUCTION_CHARS)
        .ok_or(INVALID)?;
    let queue = config.task_queue.or_else(|| run.agent_task_queue.clone());
    if queue.as_deref().is_some_and(|q| q != "flows-agent") {
        return Err(INVALID);
    }
    let policy = config.mutation_policy.unwrap_or(MutationPolicy::ReadOnly);
    let pins = config.warrants.unwrap_or_default();
    let key = idempotency_key_with_ecma(node, data, use_step_ecma)?;
    let warrants = match policy {
        MutationPolicy::ReadOnly => {
            if !pins.is_empty() || !matches!(node.side_effects, None | Some(SideEffects::None)) {
                return Err(INVALID);
            }
            Vec::new()
        }
        MutationPolicy::WarrantRequired => {
            if pins.is_empty()
                || pins.keys().any(|tool| !config.allowed_tools.contains(tool))
                || node.side_effects != Some(SideEffects::NonIdempotent)
                || key.is_none()
            {
                return Err("AGENT_WARRANT_REQUIRED");
            }
            pins.into_iter()
                .map(|(tool, pin)| match pin.warrant_ref {
                    ExprOrString::Expr(_) => Ok(PendingWarrant {
                        tool,
                        reference: pin.warrant_ref,
                        schema_hash: pin.schema_hash,
                    }),
                    ExprOrString::String(_) => Err(INVALID),
                })
                .collect::<StepResult<Vec<_>>>()?
        }
    };
    let request = AgentRunRequest {
        mode: Some(AGENT_LOOP_MODE.into()),
        org_id: run.org_id.clone(),
        connect_profile_slug: profile.into(),
        instructions: instructions.into(),
        input: config
            .input
            .as_ref()
            .map(|input| template(input, data))
            .transpose()?,
        allowed_tools: config.allowed_tools,
        max_steps: 0,
        max_turns: Some(config.max_turns),
        max_tokens: Some(max_tokens),
        timeout_ms: config.timeout_ms,
        max_total_tokens: None,
        output_schema: config.output_schema.unwrap_or(Value::Null),
        mutation_policy: Some(policy),
        resolved_warrants: None,
        stop_condition: config.stop_condition,
        allow_governed_writes: None,
        warrant: None,
        schema_hashes: None,
        max_tool_output_bytes: config.max_tool_output_bytes,
        preload_tool_schemas: None,
        tool_result_secret_policy: None,
        model: config.model,
        workflow_id: Some(invocation.workflow_id.into()),
        node_id: Some(node.id.clone()),
        invocation_id: Some(invocation.id(&node.id, data)),
        idempotency_key: key,
        max_output_tokens: None,
        max_tool_calls_per_turn: None,
        temperature: config.temperature,
    };
    Ok(LoopDispatch {
        request,
        warrants,
        queue,
    })
}

fn oversized_input(request: &mut AgentRunRequest) -> StepResult<Option<Value>> {
    let Some(input) = &request.input else {
        return Ok(None);
    };
    if json_size(input, flows_data::DEFAULT_EXTERNALIZE_THRESHOLD_BYTES)?.is_some() {
        return Ok(None);
    }
    Ok(request.input.take())
}

fn within_payload_budget(request: &AgentRunRequest) -> StepResult<()> {
    json_size(request, MAX_REQUEST_BYTES - 1)?
        .map(drop)
        .ok_or("PAYLOAD_TOO_LARGE")
}

pub(super) fn bind_warrants(
    flow: &mut super::FlowRun,
    request: &mut AgentRunRequest,
    warrants: Vec<PendingWarrant>,
    data: &Value,
) -> StepResult<Vec<Warrant>> {
    let (consumed, approvals) = flow.resolve_for_agent_loop(&warrants, data, &request.org_id)?;
    let mut resolved = BTreeMap::new();
    let mut ledger_warrants = Vec::new();
    for (pending, (payload, compensation)) in warrants.into_iter().zip(consumed) {
        resolved.insert(pending.tool, payload);
        ledger_warrants.push(compensation);
    }
    if !resolved.is_empty() {
        request.resolved_warrants = Some(resolved);
    }
    within_payload_budget(request)?;
    flow.consume_approvals(approvals);
    Ok(ledger_warrants)
}

fn close_timeout(timeout_ms: u64) -> Duration {
    Duration::from_millis(timeout_ms) + ACTIVITY_GRACE
}

fn loop_options(
    mut opts: ActivityOptions,
    queue: Option<String>,
    timeout_ms: u64,
) -> ActivityOptions {
    opts.do_not_eagerly_execute = queue.is_some();
    opts.task_queue = queue;
    let start_to_close = close_timeout(timeout_ms);
    opts.close_timeouts = ActivityCloseTimeouts::ScheduleAndStartToClose {
        schedule_to_close: start_to_close + QUEUE_GRACE,
        start_to_close,
    };
    opts.schedule_to_start_timeout = Some(QUEUE_GRACE);
    opts.retry_policy
        .get_or_insert_default()
        .set_maximum_attempts(1);
    opts.heartbeat_timeout = Some(AGENT_HEARTBEAT_TIMEOUT);
    opts.cancellation_type = ActivityCancellationType::WaitCancellationCompleted;
    opts
}

fn attribute_failure(
    step: &mut Step<'_>,
    evidence: Option<&AgentLoopFailureEvidence>,
    warrants: Vec<Warrant>,
) -> Vec<Warrant> {
    step.completed_action_ids = AgentLoopFailureEvidence::completed(evidence, &warrants).into();
    let uncertain = AgentLoopFailureEvidence::uncertain(evidence, warrants);
    step.action_id = uncertain
        .first()
        .map(|warrant| &warrant.action_id)
        .or(step.completed_action_ids.first())
        .cloned();
    uncertain
}

pub(super) fn attribute_success(
    step: &mut Step<'_>,
    evidence: Option<&AgentLoopFailureEvidence>,
    warrants: &[Warrant],
) {
    step.action_id = AgentLoopFailureEvidence::first_executed(evidence, warrants);
    step.completed_action_ids =
        AgentLoopFailureEvidence::executed_in_order(evidence, warrants).into();
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn agent_loop(
        &self,
        node: &NodeSpec,
        config: &Config,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        if config.contains_key("llm") && self.ctx.patched(super::WAVE4_RUNTIME_V1_PATCH) {
            return self.native_llm(node, data, step).await;
        }
        let info = self.ctx.info();
        let invocation = Invocation {
            workflow_id: info.workflow_id(),
            run_id: info.run_id(),
        };
        let LoopDispatch {
            mut request,
            warrants,
            queue,
        } = prepare_agent_loop_with_ecma(
            self.run,
            self.graph.profile,
            &invocation,
            node,
            config,
            data,
            || self.ctx.patched(AGENT_ECMA_WHITESPACE_V1_PATCH),
            || self.ctx.patched(ECMA_WHITESPACE_STEP_LLM_V1_PATCH),
        )?;
        let mut opts = loop_options(self.run.options(Some(node)), queue, request.timeout_ms);
        opts.cancellation_token = Some(step.cancel.clone());
        if let Some(input) = oversized_input(&mut request)? {
            request.input = Some(self.externalize_output(input, step).await?);
        }
        within_payload_budget(&request)?;
        let ledger_warrants = self
            .ctx
            .state_mut(|state| bind_warrants(state.flow_mut(), &mut request, warrants, data))?;
        step.input = json!(request);
        let outcome =
            match self
                .ctx
                .execute_activity(FlowActivities::agent_run, request, opts)
                .await
            {
                Ok(mut result) => {
                    let evidence = result.completed_action_ids.take().map(|completed| {
                        AgentLoopFailureEvidence {
                            uncertain_action_ids: Vec::new(),
                            completed_action_ids: completed,
                        }
                    });
                    match result.take_output() {
                        Ok(receipt) => Ok((receipt, evidence)),
                        Err(code) => Err((code, evidence)),
                    }
                }
                Err(err) => {
                    let evidence = AgentLoopFailureEvidence::from_error(&err);
                    Err((step.activity_error(self.ctx, err), evidence))
                }
            };
        let (code, evidence) = match outcome {
            Ok((receipt, evidence)) => match self.externalize_output(receipt, step).await {
                Ok(value) => {
                    attribute_success(step, evidence.as_ref(), &ledger_warrants);
                    return Ok(Output::out(value));
                }
                Err(code) => (code, evidence),
            },
            Err(failure) => failure,
        };
        let uncertain = attribute_failure(step, evidence.as_ref(), ledger_warrants);
        Err(super::step::compensate_all(self.ctx, step, uncertain, code).await)
    }
}

#[cfg(test)]
mod tests {
    use super::super::actions::action_ids;
    use super::*;
    use temporalio_sdk::WorkflowCancellationToken;

    fn run() -> FlowRunInput {
        serde_json::from_value(json!({
            "org_id":"org", "flow_slug":"test", "flow_version_id":"v1",
            "run_record_id":"run", "definition":{}, "trigger_event":{}
        }))
        .unwrap()
    }

    fn node(changes: Value) -> NodeSpec {
        let mut spec = json!({
            "id":"triage", "type":"agent_loop", "allowedTools":["tickets.lookup","orders.refund"],
            "instructions":{"$expr":"trigger.goal"}, "maxTurns":4, "maxTokens":4096,
            "timeoutMs":60000, "input":{"ticket":{"$expr":"trigger.ticket"}}
        });
        spec.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        serde_json::from_value(spec).unwrap()
    }

    fn warranted() -> Value {
        json!({
            "mutationPolicy":"warrant_required", "sideEffects":"non_idempotent",
            "idempotencyKey":{"$expr":"trigger.event_id"},
            "warrants":{"orders.refund":{"warrantRef":{"$expr":"steps.review.output.warrant"},
                "schemaHash":format!("sha256:{}", "a".repeat(64))}}
        })
    }

    const INVOCATION: Invocation<'static> = Invocation {
        workflow_id: "flow-id",
        run_id: "run-1",
    };

    fn prepare(run: &FlowRunInput, changes: Value) -> StepResult<LoopDispatch> {
        prepare_item(run, changes, None)
    }

    fn prepare_item(
        run: &FlowRunInput,
        changes: Value,
        index: Option<u64>,
    ) -> StepResult<LoopDispatch> {
        let mut data =
            json!({"trigger":{"goal":"  triage the ticket  ","ticket":42,"event_id":"evt_1"}});
        if let Some(index) = index {
            data["loop"] = json!({"item":"same","index":index});
        }
        let node = node(changes);
        let flows_kernel::ir::NodeKind::AgentLoop(config) = &node.kind else {
            panic!("expected an agent_loop node");
        };
        prepare_agent_loop(run, "primary", &INVOCATION, &node, config, &data)
    }

    #[test]
    fn loop_items_sign_distinct_requests_within_the_same_second() {
        use crate::control_plane::sign_internal_request;
        let run = run();
        let signed = |index: Option<u64>| {
            let request = prepare_item(&run, json!({}), index).unwrap().request;
            let body = serde_json::to_vec(&request).unwrap();
            let signature = sign_internal_request(
                "secret",
                "POST",
                "/activities/agent.run",
                &body,
                1_800_000_000,
            );
            (request.invocation_id.unwrap(), signature)
        };
        let (first_id, first) = signed(Some(0));
        let (second_id, second) = signed(Some(1));
        assert_eq!(
            first_id,
            INVOCATION.id("triage", &json!({"loop":{"index":0}}))
        );
        assert_ne!(first_id, second_id);
        assert_ne!(first, second);
        assert_eq!(signed(Some(0)), (first_id.clone(), first.clone()));
        let (top_level_id, top_level) = signed(None);
        assert_eq!(top_level_id, INVOCATION.id("triage", &json!({})));
        assert_ne!(top_level_id, first_id);
        assert_ne!(top_level, first);
        let rerun = Invocation {
            workflow_id: "flow-id",
            run_id: "run-2",
        };
        assert_ne!(rerun.id("triage", &json!({"loop":{"index":0}})), first_id);
    }

    #[test]
    fn invocation_ids_are_fixed_length_digests_whatever_the_workflow_identity_length() {
        let workflow_id = format!("flow:{}", "w".repeat(445));
        let run_id = "r".repeat(200);
        assert_eq!(workflow_id.len(), 450);
        let long = Invocation {
            workflow_id: &workflow_id,
            run_id: &run_id,
        };
        let nested = json!({"loop":{"item":{"loop":{"index":7}},"index":9_007_199_254_740_991u64}});
        let id = long.id("triage", &nested);
        assert_eq!(id, long.id("triage", &nested));
        assert_eq!(id.len(), 68);
        assert!(id.len() <= 512);
        assert!(id.starts_with("inv:"));
        assert!(id[4..].bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_eq!(INVOCATION.id("triage", &json!({})).len(), 68);

        let mut seen = std::collections::BTreeSet::from([id]);
        for (node, data) in [
            ("triage", json!({"loop":{"index":8}})),
            ("triage", json!({})),
            ("triage:item:9", json!({})),
            ("other", nested.clone()),
        ] {
            assert!(seen.insert(long.id(node, &data)), "{node} {data}");
        }
        let shifted = Invocation {
            workflow_id: "a:b",
            run_id: "c",
        };
        let boundary = Invocation {
            workflow_id: "a",
            run_id: "b:c",
        };
        assert_ne!(shifted.id("n", &json!({})), boundary.id("n", &json!({})));
    }

    #[test]
    fn read_only_dispatch_pins_identity_bounds_and_mode() {
        let mut run = run();
        run.agent_task_queue = Some("flows-agent".into());
        let dispatch = prepare(
            &run,
            json!({"orgId":"other","connectProfileSlug":"other","mode":"agent",
                "resolvedWarrants":{"orders.refund":{}},"stopCondition":"DONE",
                "outputSchema":{"type":"object","properties":{"summary":{"type":"string"}}}}),
        )
        .unwrap();
        assert!(dispatch.warrants.is_empty());
        assert_eq!(dispatch.queue.as_deref(), Some("flows-agent"));
        assert!(prepare(&run, json!({"instructions":"\u{0085}"})).is_ok());
        assert_eq!(
            json!(dispatch.request),
            json!({
                "mode":"agent_loop", "orgId":"org", "connectProfileSlug":"primary",
                "workflowId":"flow-id", "nodeId":"triage",
                "invocationId":INVOCATION.id("triage", &json!({})), "instructions":"triage the ticket",
                "input":{"ticket":42}, "allowedTools":["tickets.lookup","orders.refund"],
                "maxTurns":4, "maxTokens":4096, "timeoutMs":60000,
                "mutationPolicy":"read_only", "stopCondition":"DONE",
                "outputSchema":{"type":"object","properties":{"summary":{"type":"string"}}}
            })
        );
        run.agent_task_queue = Some("other".into());
        assert_eq!(prepare(&run, json!({})).err(), Some(INVALID));
    }

    #[test]
    fn activity_timeout_is_the_declared_wall_clock_bound_plus_grace() {
        assert_eq!(close_timeout(1_000), Duration::from_secs(21));
        assert_eq!(close_timeout(300_000), Duration::from_secs(320));
        let mut run = run();
        run.activity_timeout_sec = Some(3_600);
        let request = prepare(&run, json!({"timeoutMs":5000})).unwrap().request;
        assert_eq!(close_timeout(request.timeout_ms), Duration::from_secs(25));
    }

    #[test]
    fn activity_heartbeats_so_cancellation_reaches_the_worker_and_is_awaited() {
        let run = run();
        let opts = loop_options(
            run.options(Some(&node(json!({})))),
            Some("flows-agent".into()),
            5_000,
        );
        assert_eq!(opts.heartbeat_timeout, Some(AGENT_HEARTBEAT_TIMEOUT));
        assert!(AGENT_HEARTBEAT_TIMEOUT <= Duration::from_secs(10));
        assert_eq!(
            opts.cancellation_type,
            ActivityCancellationType::WaitCancellationCompleted
        );
        assert_eq!(opts.task_queue.as_deref(), Some("flows-agent"));
        assert!(opts.do_not_eagerly_execute);
        assert_eq!(
            opts.schedule_to_start_timeout,
            Some(Duration::from_secs(30))
        );
        assert_eq!(
            opts.close_timeouts,
            ActivityCloseTimeouts::ScheduleAndStartToClose {
                schedule_to_close: Duration::from_secs(55),
                start_to_close: Duration::from_secs(25),
            }
        );
    }

    #[test]
    fn an_unavailable_agent_queue_times_out_inside_the_wall_clock_bound_plus_grace() {
        let mut run = run();
        run.activity_timeout_sec = Some(3_600);
        for (changes, timeout_ms) in [(json!({}), 1_000), (warranted(), 300_000)] {
            let opts = loop_options(
                run.options(Some(&node(changes))),
                Some("flows-agent".into()),
                timeout_ms,
            );
            let start_to_close = opts.close_timeouts.start_to_close().unwrap();
            let schedule_to_close = opts.close_timeouts.schedule_to_close().unwrap();
            assert_eq!(start_to_close, close_timeout(timeout_ms));
            assert_eq!(schedule_to_close, start_to_close + QUEUE_GRACE);
            assert!(
                schedule_to_close <= Duration::from_millis(timeout_ms) + Duration::from_secs(50)
            );
        }
    }

    #[test]
    fn every_loop_activity_runs_once_so_retries_never_multiply_its_budgets() {
        let run = run();
        for changes in [
            json!({}),
            json!({"retry":{"maxAttempts":5}}),
            json!({"mutationPolicy":"read_only","sideEffects":"none","retry":{"maxAttempts":3}}),
            warranted(),
        ] {
            let node = node(changes.clone());
            let opts = loop_options(run.options(Some(&node)), None, 60_000);
            assert_eq!(
                opts.retry_policy.unwrap().maximum_attempts(),
                1,
                "{changes}"
            );
        }
        let read_only = node(json!({"retry":{"maxAttempts":5}}));
        assert_eq!(
            run.options(Some(&read_only))
                .retry_policy
                .unwrap()
                .maximum_attempts(),
            5
        );
    }

    #[test]
    fn a_large_expanded_input_is_externalized_and_an_oversized_request_never_dispatches() {
        const TEMPORAL_PAYLOAD_LIMIT_BYTES: usize = 2 * 1024 * 1024;
        let run = run();
        let data = json!({"trigger":{"goal":"triage","ticket":42,"event_id":"evt_1",
            "blob":"x".repeat(64 * 1024)}});
        let dispatch = |changes: Value| {
            let node = node(changes);
            let flows_kernel::ir::NodeKind::AgentLoop(config) = &node.kind else {
                panic!("expected an agent_loop node");
            };
            prepare_agent_loop(&run, "primary", &INVOCATION, &node, config, &data)
                .unwrap()
                .request
        };
        let copies = (0..40)
            .map(|_| json!({"$expr":"trigger.blob"}))
            .collect::<Vec<_>>();
        let mut expanded = dispatch(json!({"input":{"copies":copies}}));
        assert!(serde_json::to_vec(&expanded).unwrap().len() > TEMPORAL_PAYLOAD_LIMIT_BYTES);
        assert_eq!(within_payload_budget(&expanded), Err("PAYLOAD_TOO_LARGE"));

        let input = oversized_input(&mut expanded).unwrap().unwrap();
        assert!(serde_json::to_vec(&input).unwrap().len() > TEMPORAL_PAYLOAD_LIMIT_BYTES);
        assert_eq!(expanded.input, None);
        expanded.input = Some(json!({"$blobRef":{"orgId":"org",
            "sha256":"a".repeat(64),"bytes":2_700_000}}));
        assert_eq!(within_payload_budget(&expanded), Ok(()));
        assert!(serde_json::to_vec(&expanded).unwrap().len() < MAX_REQUEST_BYTES);
        assert_eq!(oversized_input(&mut expanded), Ok(None));

        let mut small = dispatch(json!({}));
        assert_eq!(oversized_input(&mut small), Ok(None));
        assert_eq!(small.input, Some(json!({"ticket":42})));
        assert_eq!(within_payload_budget(&small), Ok(()));

        let mut bloated = dispatch(json!({"outputSchema":{"type":"object",
            "description":"d".repeat(MAX_REQUEST_BYTES)}}));
        assert_eq!(oversized_input(&mut bloated), Ok(None));
        assert_eq!(within_payload_budget(&bloated), Err("PAYLOAD_TOO_LARGE"));

        let mut boundary = dispatch(json!({}));
        let overhead =
            serde_json::to_vec(&boundary).unwrap().len() + r#","stopCondition":"""#.len();
        boundary.stop_condition = Some(json!("s".repeat(MAX_REQUEST_BYTES - 1 - overhead)));
        assert_eq!(
            serde_json::to_vec(&boundary).unwrap().len(),
            MAX_REQUEST_BYTES - 1
        );
        assert_eq!(within_payload_budget(&boundary), Ok(()));
        boundary.stop_condition = Some(json!("s".repeat(MAX_REQUEST_BYTES - overhead)));
        assert_eq!(
            serde_json::to_vec(&boundary).unwrap().len(),
            MAX_REQUEST_BYTES
        );
        assert_eq!(within_payload_budget(&boundary), Err("PAYLOAD_TOO_LARGE"));
    }

    fn ledger_warrants() -> Vec<Warrant> {
        ["act_1", "act_2"]
            .map(|action| Warrant {
                token: "war_v1.legacy".into(),
                org_id: "org".into(),
                action_id: action.into(),
                warrant_id: format!("war_{action}"),
                payload_sha256: format!("sha256:{}", "c".repeat(64)),
                claims: None,
            })
            .to_vec()
    }

    fn evidence(completed: &[&str], uncertain: &[&str]) -> AgentLoopFailureEvidence {
        AgentLoopFailureEvidence {
            uncertain_action_ids: uncertain.iter().map(|id| (*id).to_owned()).collect(),
            completed_action_ids: completed.iter().map(|id| (*id).to_owned()).collect(),
        }
    }

    #[test]
    fn a_failure_after_a_completed_mutation_records_it_and_never_names_an_untouched_approval() {
        let run = run();
        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        step.action_id = Some("act_1".into());
        let partial = evidence(&["act_1"], &[]);
        let uncertain = attribute_failure(&mut step, Some(&partial), ledger_warrants());
        assert!(uncertain.is_empty());
        assert_eq!(
            step.settle(Vec::new(), "AGENT_MODEL_ERROR"),
            "GOVERNED_MUTATION_PARTIAL_FAILURE"
        );
        assert_eq!(step.action_id.as_deref(), Some("act_1"));
        assert_eq!(step.receipt_id, None);
        assert_eq!(
            step.recorded_output(&Value::Null),
            Some(
                json!({"output":null,"compensations":[],"completedActionIds":["act_1"],
                "cause":"AGENT_MODEL_ERROR"})
            )
        );

        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        step.action_id = Some("act_1".into());
        let mixed = evidence(&["act_1"], &["act_2"]);
        let uncertain = attribute_failure(&mut step, Some(&mixed), ledger_warrants());
        assert_eq!(
            uncertain
                .iter()
                .map(|warrant| warrant.action_id.as_str())
                .collect::<Vec<_>>(),
            ["act_2"]
        );
        assert_eq!(step.action_id.as_deref(), Some("act_2"));
        assert_eq!(step.completed_action_ids, ["act_1"]);
        let sealed = |status: &str| {
            vec![(
                "act_2".to_owned(),
                Some(crate::activities::CompleteActionResult {
                    action_id: "act_2".into(),
                    status: status.into(),
                    receipt_id: "rcpt_2".into(),
                }),
            )]
        };
        assert_eq!(
            step.settle(sealed("outcome_unknown"), "AGENT_TOOL_ERROR"),
            "GOVERNED_OUTCOME_UNKNOWN"
        );
        assert_eq!(step.completed_action_ids, ["act_1"]);
        assert_eq!(step.failure_cause, None);

        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        attribute_failure(&mut step, Some(&mixed), ledger_warrants());
        assert_eq!(
            step.settle(sealed("succeeded"), "AGENT_TOOL_ERROR"),
            "GOVERNED_MUTATION_PARTIAL_FAILURE"
        );
        assert_eq!(step.completed_action_ids, ["act_1", "act_2"]);
        assert_eq!(step.failure_cause.as_deref(), Some("AGENT_TOOL_ERROR"));

        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        let only_uncertain = evidence(&[], &["act_2"]);
        attribute_failure(&mut step, Some(&only_uncertain), ledger_warrants());
        assert_eq!(
            step.settle(sealed("failed"), "AGENT_TOOL_ERROR"),
            "AGENT_TOOL_ERROR"
        );
        assert!(step.completed_action_ids.is_empty());

        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        step.action_id = Some("act_1".into());
        let untouched = evidence(&[], &[]);
        let uncertain = attribute_failure(&mut step, Some(&untouched), ledger_warrants());
        assert!(uncertain.is_empty());
        assert_eq!(step.action_id, None);
        assert_eq!(step.recorded_output(&Value::Null), None);

        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        step.action_id = Some("act_1".into());
        let uncertain = attribute_failure(&mut step, None, ledger_warrants());
        assert_eq!(uncertain.len(), 2);
        assert_eq!(step.action_id.as_deref(), Some("act_1"));
        assert!(step.completed_action_ids.is_empty());
    }

    #[test]
    fn a_failure_after_a_completed_mutation_cannot_continue_or_route() {
        use super::super::graph::step_recovery_port;
        let run = run();
        for (strategy, port) in [("continue", "out"), ("route", "error")] {
            let mut changes = warranted();
            changes["onError"] = json!({"strategy":strategy});
            let node = node(changes);
            for code in [
                "AGENT_MODEL_ERROR",
                "AGENT_TOOL_ERROR",
                "AGENT_LOOP_TIMEOUT_EXCEEDED",
            ] {
                let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
                let untouched = evidence(&[], &[]);
                attribute_failure(&mut step, Some(&untouched), ledger_warrants());
                assert_eq!(step_recovery_port(&node, &step, code, || true), Some(port));

                let partial = evidence(&["act_1"], &[]);
                attribute_failure(&mut step, Some(&partial), ledger_warrants());
                assert_eq!(
                    step_recovery_port(&node, &step, code, || true),
                    None,
                    "{strategy} {code}"
                );
                let terminal = step.settle(Vec::new(), code);
                assert_eq!(terminal, "GOVERNED_MUTATION_PARTIAL_FAILURE");
                assert_eq!(
                    super::super::graph::recovery_port(&node, terminal, || true),
                    None,
                    "{strategy} {code}"
                );
            }
        }
    }

    #[test]
    fn multi_warrant_compensation_pairs_every_action_with_its_own_receipt() {
        use crate::activities::CompleteActionResult;
        let sealed = |action: &str, receipt: &str| {
            (
                action.to_owned(),
                Some(CompleteActionResult {
                    action_id: action.into(),
                    status: "outcome_unknown".into(),
                    receipt_id: receipt.into(),
                }),
            )
        };
        let run = run();
        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        assert_eq!(step.recorded_output(&Value::Null), None);
        step.action_id = Some("act_1".into());
        let code = step.settle(
            vec![sealed("act_1", "rcpt_1"), sealed("act_2", "rcpt_2")],
            "AGENT_TOOL_ERROR",
        );
        assert_eq!(code, "GOVERNED_OUTCOME_UNKNOWN");
        assert_eq!(step.action_id.as_deref(), Some("act_1"));
        assert_eq!(step.receipt_id.as_deref(), Some("rcpt_1"));
        assert_eq!(
            step.recorded_output(&Value::Null),
            Some(json!({"output":null,"compensations":[
                {"actionId":"act_1","receiptId":"rcpt_1","status":"outcome_unknown"},
                {"actionId":"act_2","receiptId":"rcpt_2","status":"outcome_unknown"}
            ]}))
        );

        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        step.action_id = Some("act_1".into());
        let code = step.settle(
            vec![("act_1".into(), None), sealed("act_2", "rcpt_2")],
            "AGENT_TOOL_ERROR",
        );
        assert_eq!(code, "LEDGER_COMPLETION_UNCONFIRMED");
        assert_eq!(step.receipt_id, None);
        assert_eq!(
            step.recorded_output(&Value::Null),
            Some(json!({"output":null,"compensations":[
                {"actionId":"act_1","receiptId":null,"status":"unconfirmed"},
                {"actionId":"act_2","receiptId":"rcpt_2","status":"outcome_unknown"}
            ]}))
        );
    }

    #[test]
    fn rejects_unbounded_or_self_approving_loops() {
        let run = run();
        for changes in [
            json!({"allowedTools":[]}),
            json!({"allowedTools":vec!["read"; 2]}),
            json!({"allowedTools":(0..33).map(|i| format!("read_{i}")).collect::<Vec<_>>()}),
            json!({"allowedTools":[" "]}),
            json!({"maxTurns":0}),
            json!({"maxTurns":26}),
            json!({"maxTokens":511}),
            json!({"maxTokens":200001}),
            json!({"timeoutMs":999}),
            json!({"timeoutMs":300001}),
            json!({"instructions":" "}),
            json!({"instructions":"\u{FEFF}"}),
            json!({"instructions":"x".repeat(16_001)}),
            json!({"instructions":{"$expr":"trigger.ticket"}}),
            json!({"mutationPolicy":"always"}),
            json!({"taskQueue":"flows-runner-org"}),
            json!({"sideEffects":"idempotent"}),
            json!({"warrants":warranted()["warrants"]}),
        ] {
            assert_eq!(
                prepare(&run, changes.clone()).err(),
                Some(INVALID),
                "{changes}"
            );
        }
        for name in ["KILL_switch", "human:decision", "warrant.verify"] {
            assert_eq!(
                prepare(&run, json!({"allowedTools":[name]})).err(),
                Some("AGENT_SELF_APPROVAL_BLOCKED")
            );
        }
    }

    #[test]
    fn warrant_required_needs_pins_side_effects_key_and_never_retries() {
        let run = run();
        let without = |field: &str| {
            let mut changes = warranted();
            changes.as_object_mut().unwrap().remove(field);
            changes
        };
        assert_eq!(
            prepare(&run, without("warrants")).err(),
            Some("AGENT_WARRANT_REQUIRED")
        );
        assert_eq!(
            prepare(&run, without("sideEffects")).err(),
            Some("AGENT_WARRANT_REQUIRED")
        );
        assert!(prepare(&run, without("idempotencyKey")).is_err());
        let mut foreign = warranted();
        foreign["warrants"] = json!({"orders.cancel":foreign["warrants"]["orders.refund"]});
        assert_eq!(prepare(&run, foreign).err(), Some("AGENT_WARRANT_REQUIRED"));

        let mut changes = warranted();
        changes["retry"] = json!({"maxAttempts":5});
        let dispatch = prepare(&run, changes.clone()).unwrap();
        assert_eq!(dispatch.warrants.len(), 1);
        assert_eq!(dispatch.warrants[0].tool, "orders.refund");
        assert!(matches!(
            dispatch.warrants[0].reference,
            ExprOrString::Expr(_)
        ));
        let wire = json!(dispatch.request);
        assert_eq!(wire["mutationPolicy"], "warrant_required");
        assert!(wire.get("resolvedWarrants").is_none());
        assert!(wire.get("warrant").is_none());
        assert_eq!(
            loop_options(run.options(Some(&node(changes))), None, 60_000)
                .retry_policy
                .unwrap()
                .maximum_attempts(),
            1
        );

        let mut literal = warranted();
        literal["warrants"]["orders.refund"]["warrantRef"] = json!("steps.review.output.warrant");
        assert_eq!(prepare(&run, literal).err(), Some(INVALID));
    }

    #[test]
    fn definition_loading_rejects_unbounded_loops_before_any_activity() {
        let load = |changes: Value| {
            let mut input = run();
            let mut spec = serde_json::to_value(node(changes)).unwrap();
            spec["instructions"] = json!("triage the ticket");
            spec["input"] = json!({"ticket":{"$expr":"trigger.ticket"}});
            input.definition = json!({
                "schema":"archway.flows.definition.v1","title":"Triage","slug":"test",
                "tenant":{"connectProfileSlug":"primary"},
                "trigger":{"type":"manual","id":"start"},"nodes":[spec],
                "edges":[{"from":"start","port":"out","to":"triage"}]
            });
            input
                .take_definition(true, true, true, false, false)
                .map(|_| ())
        };
        assert_eq!(load(json!({})), Ok(()));
        for changes in [
            json!({"maxTurns":26}),
            json!({"maxTokens":200001}),
            json!({"timeoutMs":999}),
            json!({"allowedTools":[]}),
            json!({"mutationPolicy":"warrant_required","sideEffects":"non_idempotent",
                "idempotencyKey":{"$expr":"trigger.event_id"}}),
        ] {
            assert_eq!(load(changes.clone()), Err(INVALID), "{changes}");
        }
    }

    fn activity_timeout(
        timeout_type: temporalio_common::protos::temporal::api::enums::v1::TimeoutType,
        started_event_id: i64,
    ) -> temporalio_sdk::ActivityExecutionError {
        use temporalio_common::{
            data_converters::{
                ActivityExecutionDecodeHint, DataConverter, SerializationContextData,
            },
            protos::temporal::api::failure::v1::{
                ActivityFailureInfo, Failure, TimeoutFailureInfo, failure::FailureInfo,
            },
        };
        let timeout = Failure {
            message: "activity timeout".into(),
            failure_info: Some(FailureInfo::TimeoutFailureInfo(TimeoutFailureInfo {
                timeout_type: timeout_type as i32,
                ..Default::default()
            })),
            ..Default::default()
        };
        let activity = Failure {
            message: "activity failed".into(),
            cause: Some(Box::new(timeout)),
            failure_info: Some(FailureInfo::ActivityFailureInfo(ActivityFailureInfo {
                started_event_id,
                ..Default::default()
            })),
            ..Default::default()
        };
        DataConverter::default()
            .to_error(
                &SerializationContextData::None,
                activity,
                ActivityExecutionDecodeHint::new(false),
            )
            .unwrap()
    }

    #[test]
    fn a_queue_timeout_compensates_nothing_while_a_started_timeout_compensates_every_warrant() {
        use temporalio_common::protos::temporal::api::enums::v1::TimeoutType;
        let run = run();
        let compensated = |timeout_type: TimeoutType, started_event_id: i64| {
            let error = activity_timeout(timeout_type, started_event_id);
            let evidence = AgentLoopFailureEvidence::from_error(&error);
            let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
            let code = step.decode_activity_error(&error, false, false, || true);
            let uncertain = attribute_failure(&mut step, evidence.as_ref(), ledger_warrants())
                .into_iter()
                .map(|warrant| warrant.action_id)
                .collect::<Vec<_>>();
            (code, uncertain, step.action_id, step.completed_action_ids)
        };
        let none: Vec<String> = Vec::new();
        for queued in [
            (TimeoutType::ScheduleToStart, 0),
            (TimeoutType::ScheduleToStart, 42),
            (TimeoutType::ScheduleToClose, 0),
        ] {
            assert_eq!(
                compensated(queued.0, queued.1),
                ("ACTIVITY_FAILED", none.clone(), None, action_ids([])),
                "{queued:?}"
            );
        }
        for started in [
            (TimeoutType::StartToClose, 42),
            (TimeoutType::Heartbeat, 42),
            (TimeoutType::ScheduleToClose, 42),
            (TimeoutType::Unspecified, 42),
            (TimeoutType::StartToClose, 0),
            (TimeoutType::Heartbeat, 0),
            (TimeoutType::Unspecified, 0),
        ] {
            assert_ne!(
                AgentLoopFailureEvidence::from_error(&activity_timeout(started.0, started.1)),
                Some(AgentLoopFailureEvidence::untouched()),
                "{started:?}"
            );
            assert_eq!(
                compensated(started.0, started.1),
                (
                    "ACTIVITY_FAILED",
                    vec!["act_1".to_owned(), "act_2".to_owned()],
                    Some("act_1".to_owned()),
                    action_ids([])
                ),
                "{started:?}"
            );
        }
    }

    fn activity_cancellation(
        started_event_id: i64,
        details: Option<AgentLoopFailureEvidence>,
        collapsed: bool,
    ) -> temporalio_sdk::ActivityExecutionError {
        use temporalio_common::{
            data_converters::{
                ActivityExecutionDecodeHint, DataConverter, SerializationContextData,
            },
            error::{OutgoingActivityError, OutgoingError},
            protos::temporal::api::failure::v1::{
                ActivityFailureInfo, CanceledFailureInfo, Failure, failure::FailureInfo,
            },
        };
        use temporalio_sdk::activities::ActivityError;
        let converter = DataConverter::default();
        let canceled = match details {
            None => Failure {
                message: "cancelled".into(),
                failure_info: Some(FailureInfo::CanceledFailureInfo(
                    CanceledFailureInfo::default(),
                )),
                ..Default::default()
            },
            Some(evidence) => {
                let ActivityError::Cancelled { details } =
                    ActivityError::cancelled_with_details(evidence)
                else {
                    panic!("expected a cancellation");
                };
                converter.to_failure(
                    &SerializationContextData::None,
                    OutgoingError::Activity(OutgoingActivityError::Cancelled { details }),
                )
            }
        };
        assert!(matches!(
            canceled.failure_info,
            Some(FailureInfo::CanceledFailureInfo(_))
        ));
        let activity = Failure {
            message: "Activity cancelled".into(),
            cause: Some(Box::new(canceled)),
            failure_info: Some(FailureInfo::ActivityFailureInfo(ActivityFailureInfo {
                started_event_id,
                ..Default::default()
            })),
            ..Default::default()
        };
        converter
            .to_error(
                &SerializationContextData::None,
                activity,
                ActivityExecutionDecodeHint::new(collapsed),
            )
            .unwrap()
    }

    fn compensated_after(error: temporalio_sdk::ActivityExecutionError) -> Vec<String> {
        let run = run();
        let evidence = AgentLoopFailureEvidence::from_error(&error);
        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        step.decode_activity_error(&error, false, false, || true);
        attribute_failure(&mut step, evidence.as_ref(), ledger_warrants())
            .into_iter()
            .map(|warrant| warrant.action_id)
            .collect()
    }

    #[test]
    fn a_cancellation_without_worker_evidence_compensates_every_warrant() {
        let none: Vec<String> = Vec::new();
        let all = vec!["act_1".to_owned(), "act_2".to_owned()];

        for started_event_id in [0, 42] {
            let wrapped = activity_cancellation(started_event_id, None, false);
            assert!(matches!(
                &wrapped,
                temporalio_sdk::ActivityExecutionError::Failed(activity)
                    if activity.started_event_id() == started_event_id
            ));
            assert_eq!(AgentLoopFailureEvidence::from_error(&wrapped), None);
            assert_eq!(compensated_after(wrapped), all, "{started_event_id}");

            let collapsed = activity_cancellation(started_event_id, None, true);
            assert!(matches!(
                &collapsed,
                temporalio_sdk::ActivityExecutionError::Cancelled(_)
            ));
            assert_eq!(AgentLoopFailureEvidence::from_error(&collapsed), None);
            assert_eq!(compensated_after(collapsed), all, "{started_event_id}");
        }

        for collapsed in [false, true] {
            assert_eq!(
                compensated_after(activity_cancellation(
                    0,
                    Some(AgentLoopFailureEvidence::untouched()),
                    collapsed
                )),
                none,
                "{collapsed}"
            );
        }

        let reported = evidence(&[], &["act_2"]);
        for collapsed in [false, true] {
            assert_eq!(
                compensated_after(activity_cancellation(42, Some(reported.clone()), collapsed)),
                ["act_2"],
                "{collapsed}"
            );
            assert_eq!(
                compensated_after(activity_cancellation(
                    42,
                    Some(evidence(&[], &["act_1", "act_2"])),
                    collapsed
                )),
                all,
                "{collapsed}"
            );
        }
    }

    #[test]
    fn a_shadow_mode_loop_that_never_held_write_authority_compensates_nothing() {
        let none: Vec<String> = Vec::new();
        let stripped = AgentLoopFailureEvidence::untouched();
        assert_eq!(
            json!(stripped),
            json!({"uncertainActionIds":[],"completedActionIds":[]})
        );
        for collapsed in [false, true] {
            let cancelled = activity_cancellation(42, Some(stripped.clone()), collapsed);
            assert_eq!(compensated_after(cancelled), none, "{collapsed}");
        }
        let run = run();
        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        step.action_id = Some("act_1".into());
        let uncertain = attribute_failure(&mut step, Some(&stripped), ledger_warrants());
        assert!(uncertain.is_empty());
        assert_eq!(step.action_id, None);
        assert!(step.completed_action_ids.is_empty());
        assert_eq!(step.recorded_output(&Value::Null), None);
    }

    #[test]
    fn a_successful_step_records_the_action_the_loop_actually_executed() {
        let executed = |completed: &[&str]| {
            let reported = evidence(completed, &[]);
            AgentLoopFailureEvidence::first_executed(Some(&reported), &ledger_warrants())
        };
        assert_eq!(executed(&["act_2"]).as_deref(), Some("act_2"));
        assert_eq!(executed(&["act_2", "act_1"]).as_deref(), Some("act_2"));
        assert_eq!(executed(&[]), None);
        assert_eq!(executed(&["act_9"]), None);
        assert_eq!(
            AgentLoopFailureEvidence::first_executed(None, &ledger_warrants()),
            None
        );
    }

    #[test]
    fn a_successful_step_retains_every_action_the_loop_executed() {
        let run = run();
        let retained = |completed: &[&str]| {
            let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
            let reported = evidence(completed, &[]);
            attribute_success(&mut step, Some(&reported), &ledger_warrants());
            (step.action_id, step.completed_action_ids)
        };
        assert_eq!(
            retained(&["act_2", "act_1"]),
            (Some("act_2".to_owned()), action_ids(["act_2", "act_1"]))
        );
        assert_eq!(
            retained(&["act_1", "act_9", "act_1"]),
            (Some("act_1".to_owned()), action_ids(["act_1"]))
        );
        assert_eq!(retained(&[]), (None, action_ids([])));
        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        attribute_success(&mut step, None, &ledger_warrants());
        assert!(step.completed_action_ids.is_empty());
    }

    #[test]
    fn a_stored_receipt_failure_after_a_mutation_is_terminal_and_compensates_nothing() {
        use super::super::graph::step_recovery_port;
        let run = run();
        let mut changes = warranted();
        changes["onError"] = json!({"strategy":"continue"});
        let node = node(changes);
        let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
        let executed = evidence(&["act_1"], &[]);
        let uncertain = attribute_failure(&mut step, Some(&executed), ledger_warrants());
        assert!(uncertain.is_empty());
        let code = step.settle(Vec::new(), "BLOB_EXTERNALIZATION_FAILED");
        assert_eq!(code, "GOVERNED_MUTATION_PARTIAL_FAILURE");
        assert_eq!(step_recovery_port(&node, &step, code, || true), None);
        assert_eq!(
            step.recorded_output(&Value::Null),
            Some(
                json!({"output":null,"compensations":[],"completedActionIds":["act_1"],
                "cause":"BLOB_EXTERNALIZATION_FAILED"})
            )
        );
    }

    fn activity_failure(code: &str) -> temporalio_sdk::ActivityExecutionError {
        use temporalio_common::{
            data_converters::{
                ActivityExecutionDecodeHint, DataConverter, SerializationContextData,
            },
            protos::temporal::api::failure::v1::{
                ActivityFailureInfo, ApplicationFailureInfo, Failure, failure::FailureInfo,
            },
        };
        let application = Failure {
            message: code.into(),
            failure_info: Some(FailureInfo::ApplicationFailureInfo(
                ApplicationFailureInfo {
                    r#type: code.into(),
                    non_retryable: true,
                    ..Default::default()
                },
            )),
            ..Default::default()
        };
        let activity = Failure {
            message: "activity failed".into(),
            cause: Some(Box::new(application)),
            failure_info: Some(FailureInfo::ActivityFailureInfo(
                ActivityFailureInfo::default(),
            )),
            ..Default::default()
        };
        DataConverter::default()
            .to_error(
                &SerializationContextData::None,
                activity,
                ActivityExecutionDecodeHint::new(false),
            )
            .unwrap()
    }

    #[test]
    fn decoded_loop_failures_keep_their_code_and_governance_codes_fail_closed() {
        let run = run();
        let decoded = |code: &str| {
            let mut step = Step::new(&run, "triage", WorkflowCancellationToken::new());
            step.decode_activity_error(&activity_failure(code), false, false, || true)
        };
        assert_eq!(decoded("SOMETHING_UNRECOGNIZED"), "ACTIVITY_FAILED");
        for (strategy, port) in [("continue", "out"), ("route", "error")] {
            let node = node(json!({"onError":{"strategy":strategy}}));
            for code in [
                "AGENT_SECRET_LEAK_BLOCKED",
                "AGENT_MUTATION_FORBIDDEN",
                "AGENT_WARRANT_REQUIRED",
                "AGENT_WARRANT_MISMATCH",
                "AGENT_TOOL_NOT_ALLOWED",
                "AGENT_TRANSCRIPT_MISMATCH",
                "AGENT_TRANSCRIPT_DIGEST_MISMATCH",
                "AGENT_LOOP_RECEIPT_INVALID",
                "AGENT_LOOP_CANCELLED",
                "GOVERNED_MUTATION_PARTIAL_FAILURE",
                "WARRANT_BINDING_MISMATCH",
                "WARRANT_INVALID",
                "WARRANT_ORG_MISMATCH",
                "WARRANT_ALREADY_CONSUMED",
                "WARRANT_EXPIRED",
                "APPROVAL_NOT_FOUND",
                "ACTION_MISMATCH",
            ] {
                let surfaced = decoded(code);
                assert_eq!(surfaced, code);
                assert_eq!(
                    super::super::graph::recovery_port(&node, surfaced, || true),
                    None,
                    "{strategy} {code}"
                );
            }
            for code in [
                "AGENT_LOOP_MAX_TURNS_EXCEEDED",
                "AGENT_LOOP_TOKEN_BUDGET_EXCEEDED",
                "AGENT_LOOP_TIMEOUT_EXCEEDED",
                "AGENT_LOOP_INVALID_REQUEST",
                "AGENT_TOOL_LIMIT_EXCEEDED",
                "AGENT_TOOL_ERROR",
                "AGENT_OUTPUT_INVALID",
                "AGENT_OUTPUT_SCHEMA_INVALID",
            ] {
                let surfaced = decoded(code);
                assert_eq!(surfaced, code);
                assert_eq!(
                    super::super::graph::recovery_port(&node, surfaced, || true),
                    Some(port),
                    "{strategy} {code}"
                );
            }
            let agent: NodeSpec = serde_json::from_value(json!({
                "id":"legacy","type":"agent","allowedTools":["read"],"maxSteps":1,
                "timeoutSec":1,"outputSchema":{"type":"object"},
                "onError":{"strategy":strategy}
            }))
            .unwrap();
            assert_eq!(
                super::super::graph::recovery_port(
                    &agent,
                    decoded("AGENT_TOOL_NOT_ALLOWED"),
                    || true
                ),
                Some(port)
            );
        }
    }

    #[test]
    fn replay_refuses_agent_loops_without_an_override() {
        let mut run = run();
        run.replay = Some(Default::default());
        assert!(run.refuses(&node(json!({}))));
        assert!(run.refuses(&node(warranted())));
    }

    #[test]
    fn integer_bounds_accept_exact_integral_floats_and_reject_everything_else() {
        let run = run();
        let request = prepare(
            &run,
            json!({"maxTurns":4.0,"maxTokens":1024.0,"timeoutMs":30000.0,
                "maxToolOutputBytes":2048.0}),
        )
        .unwrap()
        .request;
        assert_eq!(request.max_turns, Some(4));
        assert_eq!(request.max_tokens, Some(1024));
        assert_eq!(request.timeout_ms, 30_000);
        assert_eq!(request.max_tool_output_bytes, Some(2048));
        let wire = json!(request);
        assert_eq!(wire["maxTurns"].to_string(), "4");
        assert_eq!(wire["maxTokens"].to_string(), "1024");
        assert_eq!(wire["timeoutMs"].to_string(), "30000");
        let integers = prepare(
            &run,
            json!({"maxTurns":4,"maxTokens":1024,"timeoutMs":30000}),
        )
        .unwrap()
        .request;
        assert_eq!(json!(integers)["maxTurns"], wire["maxTurns"]);
        let unset = prepare(&run, json!({"maxToolOutputBytes":null}))
            .unwrap()
            .request;
        assert_eq!(unset.max_tool_output_bytes, None);

        for (field, value) in [
            ("maxTurns", json!(4.5)),
            ("maxTurns", json!(-4)),
            ("maxTurns", json!(-4.0)),
            ("maxTurns", json!(-0.0)),
            ("maxTurns", json!("4")),
            ("maxTurns", json!(null)),
            ("maxTurns", json!(26.0)),
            ("maxTurns", json!(4_294_967_297_u64)),
            ("maxTurns", json!(1e300)),
            ("maxTokens", json!(1024.5)),
            ("maxTokens", json!(511.0)),
            ("maxTokens", json!(9_007_199_254_740_993_u64)),
            ("timeoutMs", json!(30000.25)),
            ("timeoutMs", json!(999.0)),
            ("timeoutMs", json!(1e19)),
            ("maxToolOutputBytes", json!(2048.5)),
            ("maxToolOutputBytes", json!(-1)),
            ("maxToolOutputBytes", json!(4_294_967_296_u64)),
        ] {
            let mut changes = json!({});
            changes[field] = value.clone();
            assert_eq!(
                prepare(&run, changes).err(),
                Some(INVALID),
                "{field} {value}"
            );
        }
    }

    #[test]
    fn the_business_idempotency_key_is_signed_into_the_request_across_separate_runs() {
        let run = run();
        let dispatch = |run_id: &'static str, event: &str| {
            let invocation = Invocation {
                workflow_id: "flow-id",
                run_id,
            };
            let node = node(warranted());
            let flows_kernel::ir::NodeKind::AgentLoop(config) = &node.kind else {
                panic!("expected an agent_loop node");
            };
            let data = json!({"trigger":{"goal":"triage","ticket":42,"event_id":event}});
            prepare_agent_loop(&run, "primary", &invocation, &node, config, &data)
                .unwrap()
                .request
        };
        let first = dispatch("run-1", "evt_1");
        let second = dispatch("run-2", "evt_1");
        let other = dispatch("run-3", "evt_2");
        assert_ne!(first.invocation_id, second.invocation_id);
        assert_eq!(first.idempotency_key.as_deref(), Some("evt_1"));
        assert_eq!(second.idempotency_key, first.idempotency_key);
        assert_eq!(other.idempotency_key.as_deref(), Some("evt_2"));
        assert_eq!(json!(first)["idempotencyKey"], "evt_1");
        assert_eq!(
            json!(second)["idempotencyKey"],
            json!(first)["idempotencyKey"]
        );
        assert_ne!(
            json!(other)["idempotencyKey"],
            json!(first)["idempotencyKey"]
        );

        let undeclared = prepare(&run, json!({})).unwrap().request;
        assert_eq!(undeclared.idempotency_key, None);
        assert!(json!(undeclared).get("idempotencyKey").is_none());
    }
}
