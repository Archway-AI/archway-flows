use std::time::Duration;

use flows_kernel::ir::{Config, ExprOrString, NodeKind, NodeSpec};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use temporalio_common::ActivityCloseTimeouts;

use super::{
    Execution, FlowRunInput, Output, State, Step, StepResult,
    step::{ECMA_WHITESPACE_STEP_LLM_V1_PATCH, idempotency_key_with_ecma},
    template,
};
use crate::activities::{AgentRunRequest, FlowActivities};

const INVALID: &str = "INVALID_AGENT";
const AGENT_COMPENSATE_V1_PATCH: &str = "flows-agent-compensate-v1";
pub(super) const AGENT_ECMA_WHITESPACE_V1_PATCH: &str = "flows-agent-ecma-whitespace-v1";

pub(super) fn trim_agent_str(raw: &str, use_ecma: impl FnOnce() -> bool) -> &str {
    let rust_trimmed = raw.trim();
    let ecma_trimmed = flows_kernel::trim_ecma_whitespace(raw);
    if rust_trimmed != ecma_trimmed && use_ecma() {
        ecma_trimmed
    } else {
        rust_trimmed
    }
}

pub(super) fn self_approval(tool: &str) -> bool {
    let normalized = tool
        .replace(
            |c: char| c.is_whitespace() || matches!(c, '_' | '-' | '.' | ':' | '/'),
            "",
        )
        .to_ascii_lowercase();
    [
        "killswitch",
        "humandecision",
        "submitapproval",
        "approveaction",
        "decideaction",
        "denyaction",
        "rejectaction",
        "reconcileaction",
        "warrantverify",
        "ledgerapprove",
        "ledgerdecide",
        "ledgerdeny",
        "ledgerreject",
        "ledgerreconcile",
        "ledgerfeedback",
        "ledgerwarrant",
    ]
    .iter()
    .any(|name| normalized.contains(name))
}

fn optional<T: DeserializeOwned>(extra: &Config, key: &str) -> StepResult<Option<T>> {
    extra
        .get(key)
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .map_err(|_| INVALID)
}

struct AgentDispatch {
    request: AgentRunRequest,
    warrant_ref: Option<ExprOrString>,
    queue: Option<String>,
}

#[cfg(test)]
fn prepare_agent(
    run: &FlowRunInput,
    profile: &str,
    workflow_id: &str,
    node: &NodeSpec,
    data: &Value,
) -> StepResult<AgentDispatch> {
    prepare_agent_with_ecma(run, profile, workflow_id, node, data, || true, || true)
}

fn prepare_agent_with_ecma(
    run: &FlowRunInput,
    profile: &str,
    workflow_id: &str,
    node: &NodeSpec,
    data: &Value,
    use_ecma: impl FnOnce() -> bool,
    use_step_ecma: impl FnMut() -> bool,
) -> StepResult<AgentDispatch> {
    let NodeKind::Agent {
        allowed_tools,
        max_steps,
        timeout_ms,
        timeout_sec,
        timeout,
        output_schema,
        extra,
    } = &node.kind
    else {
        return Err("UNSUPPORTED_NODE");
    };
    let instructions = template(extra.get("instructions").ok_or(INVALID)?, data)?;
    let instructions = instructions
        .as_str()
        .map(|s| trim_agent_str(s, use_ecma))
        .filter(|s| !s.is_empty())
        .ok_or(INVALID)?;
    let timeout_ms = timeout_ms
        .or_else(|| timeout_sec.or(*timeout)?.checked_mul(1000))
        .ok_or(INVALID)?;
    if !(1..=64).contains(&allowed_tools.len())
        || allowed_tools.iter().any(|name| name.trim().is_empty())
        || !(1..=25).contains(max_steps)
        || !(100..=300_000).contains(&timeout_ms)
        || output_schema.is_empty()
    {
        return Err(INVALID);
    }
    if allowed_tools.iter().any(|name| self_approval(name)) {
        return Err("AGENT_SELF_APPROVAL_BLOCKED");
    }
    let queue: Option<String> =
        optional(extra, "taskQueue")?.or_else(|| run.agent_task_queue.clone());
    if queue.as_deref().is_some_and(|q| q != "flows-agent") {
        return Err(INVALID);
    }
    if extra.contains_key("warrant") {
        return Err("WARRANT_INVALID");
    }
    let allow_governed_writes = optional(extra, "allowGovernedWrites")?;
    let warrant_ref = if allow_governed_writes == Some(true) {
        let Some(reference @ ExprOrString::Expr(_)) =
            optional(extra, "warrantRef").map_err(|_| "WARRANT_INVALID")?
        else {
            return Err("WARRANT_INVALID");
        };
        Some(reference)
    } else {
        None
    };
    idempotency_key_with_ecma(node, data, use_step_ecma)?;
    let request = AgentRunRequest {
        mode: None,
        max_turns: None,
        max_tokens: None,
        mutation_policy: None,
        resolved_warrants: None,
        stop_condition: None,
        invocation_id: None,
        idempotency_key: None,
        org_id: run.org_id.clone(),
        connect_profile_slug: profile.into(),
        instructions: instructions.into(),
        input: extra.get("input").map(|v| template(v, data)).transpose()?,
        allowed_tools: allowed_tools.clone(),
        max_steps: *max_steps,
        timeout_ms,
        max_total_tokens: optional(extra, "maxTotalTokens")?,
        output_schema: Value::Object(output_schema.clone()),
        allow_governed_writes,
        warrant: None,
        schema_hashes: optional(extra, "schemaHashes")?,
        max_tool_output_bytes: optional(extra, "maxToolOutputBytes")?,
        preload_tool_schemas: optional(extra, "preloadToolSchemas")?,
        tool_result_secret_policy: optional(extra, "toolResultSecretPolicy")?,
        model: optional(extra, "model")?,
        workflow_id: Some(workflow_id.into()),
        node_id: Some(node.id.clone()),
        max_output_tokens: optional(extra, "maxOutputTokens")?,
        max_tool_calls_per_turn: optional(extra, "maxToolCallsPerTurn")?,
        temperature: optional(extra, "temperature")?,
    };
    Ok(AgentDispatch {
        request,
        warrant_ref,
        queue,
    })
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn agent(
        &self,
        node: &NodeSpec,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        if let NodeKind::Agent { extra, .. } = &node.kind
            && extra.contains_key("llm")
            && self.ctx.patched(super::WAVE4_RUNTIME_V1_PATCH)
        {
            return self.native_llm(node, data, step).await;
        }
        let AgentDispatch {
            mut request,
            warrant_ref,
            queue,
        } = prepare_agent_with_ecma(
            self.run,
            self.graph.profile,
            self.ctx.workflow_id(),
            node,
            data,
            || self.ctx.patched(AGENT_ECMA_WHITESPACE_V1_PATCH),
            || self.ctx.patched(ECMA_WHITESPACE_STEP_LLM_V1_PATCH),
        )?;
        step.input = json!(request);
        let mut opts = self.run.options(Some(node));
        opts.cancellation_token = Some(step.cancel.clone());
        opts.do_not_eagerly_execute = queue.is_some();
        opts.task_queue = queue;
        let minimum = Duration::from_millis(request.timeout_ms) + Duration::from_secs(20);
        opts.close_timeouts = ActivityCloseTimeouts::StartToClose(self.run.timeout().max(minimum));
        let mut ledger_warrant = None;
        if let Some(reference) = warrant_ref {
            let (warrant, compensation) = self.ctx.state_mut(|state| {
                state.flow_mut().consume_for_agent(
                    &reference,
                    data,
                    &request.org_id,
                    &request.allowed_tools,
                )
            })?;
            step.action_id = Some(warrant.action_id.clone());
            request.warrant = Some(warrant);
            ledger_warrant = Some(compensation);
            opts.retry_policy
                .get_or_insert_default()
                .set_maximum_attempts(1);
        }
        let mut result = match self
            .ctx
            .execute_activity(FlowActivities::agent_run, request, opts)
            .await
        {
            Ok(result) => result,
            Err(err) => {
                let code = step.activity_error(self.ctx, err);
                if let Some(warrant) = ledger_warrant
                    && self.ctx.patched(AGENT_COMPENSATE_V1_PATCH)
                {
                    return super::step::compensate_unknown(self.ctx, step, warrant, code).await;
                }
                return Err(code);
            }
        };
        let output = match result.take_output() {
            Ok(output) => output,
            Err(code) => {
                if let Some(warrant) = ledger_warrant
                    && self.ctx.patched(AGENT_COMPENSATE_V1_PATCH)
                {
                    return super::step::compensate_unknown(self.ctx, step, warrant, code).await;
                }
                return Err(code);
            }
        };
        self.externalize_output(output, step).await.map(Output::out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run() -> FlowRunInput {
        serde_json::from_value(json!({
            "org_id":"org", "flow_slug":"test", "flow_version_id":"v1",
            "run_record_id":"run", "definition":{}, "trigger_event":{}
        }))
        .unwrap()
    }

    fn node(changes: Value) -> NodeSpec {
        let mut spec = json!({
            "id":"draft", "type":"agent", "allowedTools":["draft.fetch"], "maxSteps":2,
            "instructions":{"$expr":"trigger.instruction"}, "timeoutSec":3,
            "input":{"id":{"$expr":"trigger.id"}}, "outputSchema":{"type":"object"}
        });
        spec.as_object_mut()
            .unwrap()
            .extend(changes.as_object().unwrap().clone());
        serde_json::from_value(spec).unwrap()
    }

    fn prepare(run: &FlowRunInput, changes: Value) -> StepResult<AgentDispatch> {
        let data = json!({"trigger":{"instruction":"  summarize  ","id":42}});
        prepare_agent(run, "primary", "flow-id", &node(changes), &data)
    }

    #[test]
    fn agent_dispatch_uses_pinned_identity_and_omits_unset_options() {
        let mut run = run();
        run.agent_task_queue = Some("flows-agent".into());
        let dispatch = prepare(&run, json!({
            "orgId":"other", "workflowId":"other", "connectProfileSlug":"other", "nodeId":"other",
            "maxOutputTokens":50, "preloadToolSchemas":true, "temperature":0.5
        })).unwrap();
        assert_eq!(dispatch.queue.as_deref(), Some("flows-agent"));
        assert_eq!(
            json!(dispatch.request),
            json!({
                "orgId":"org", "connectProfileSlug":"primary", "workflowId":"flow-id", "nodeId":"draft",
                "allowedTools":["draft.fetch"], "instructions":"summarize", "input":{"id":42}, "maxSteps":2,
                "timeoutMs":3000, "outputSchema":{"type":"object"}, "maxOutputTokens":50,
                "preloadToolSchemas":true, "temperature":0.5
            })
        );
        run.agent_task_queue = Some("other".into());
        assert_eq!(prepare(&run, json!({})).err(), Some(INVALID));
        assert!(prepare(&run, json!({"taskQueue":"flows-agent"})).is_ok());
        assert!(
            prepare(
                &run,
                json!({"taskQueue":"flows-agent", "instructions":"\u{0085}"})
            )
            .is_ok()
        );
    }

    #[test]
    fn reject_unbounded_or_self_approving_requests() {
        let run = run();
        for changes in [
            json!({"allowedTools":[]}),
            json!({"allowedTools":vec!["read"; 65]}),
            json!({"allowedTools":[" "]}),
            json!({"maxSteps":26}),
            json!({"maxSteps":0}),
            json!({"timeoutMs":99}),
            json!({"timeoutSec":u64::MAX, "timeout":2}),
            json!({"timeoutMs":300001}),
            json!({"instructions":" "}),
            json!({"instructions":"\u{FEFF}"}),
            json!({"outputSchema":{}}),
            json!({"taskQueue":"flows-runner-org"}),
            json!({"taskQueue":null}),
        ] {
            assert_eq!(prepare(&run, changes).err(), Some(INVALID));
        }
        for name in [
            "KILL_switch",
            "human:decision",
            "a.submit/approval",
            "APPROVE - action",
            "warrant.verify",
        ] {
            assert_eq!(
                prepare(&run, json!({"allowedTools":[name]})).err(),
                Some("AGENT_SELF_APPROVAL_BLOCKED")
            );
        }
    }

    #[test]
    fn governed_agent_needs_an_expression_and_never_retries() {
        let run = run();
        for changes in [
            json!({"warrant":{"warrantToken":"untrusted"}}),
            json!({"allowGovernedWrites":true}),
            json!({"allowGovernedWrites":true, "warrantRef":"literal"}),
        ] {
            assert_eq!(prepare(&run, changes).err(), Some("WARRANT_INVALID"));
        }
        let changes = json!({
            "allowGovernedWrites":true, "warrantRef":{"$expr":"steps.approval.output.warrant"},
            "retry":{"maxAttempts":5}
        });
        let dispatch = prepare(&run, changes.clone()).unwrap();
        assert!(matches!(dispatch.warrant_ref, Some(ExprOrString::Expr(_))));
        assert!(json!(dispatch.request).get("warrant").is_none());
        assert_eq!(
            run.options(Some(&node(changes)))
                .retry_policy
                .unwrap()
                .maximum_attempts(),
            1
        );
    }
}
