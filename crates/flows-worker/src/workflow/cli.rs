use super::{Execution, FlowRunInput, Output, State, Step, StepResult, step, template};
use crate::activities::{CliRunInput, CliRunLimits, CliRunnerActivities};
use flows_kernel::ir::{ExprOrString, NodeKind, NodeSpec};
use flows_runner_archd::{MAX_OUTPUT_BYTES, MAX_TIMEOUT_MS, RunnerQueueConfig, cli_payload_sha256};
use serde_json::{Value, json};
use std::time::Duration;
use temporalio_common::ActivityCloseTimeouts;

/// Derive the default CLI runner task queue `flows-runner-<org_id>`.
/// Queue names only admit lowercase ASCII `[a-z0-9-]`, so org IDs containing
/// underscores or uppercase characters (e.g. `org_demo`) must supply an explicit
/// `org_runner_queues` mapping rather than normalizing `_` to `-`, which would
/// let distinct orgs (`acme_inc` vs `acme-inc`) collide on the same queue.
pub fn expected_runner_queue(org_id: &str) -> Result<String, &'static str> {
    if org_id.is_empty()
        || !org_id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err("CLI_INVALID_ORG");
    }
    Ok(format!("flows-runner-{org_id}"))
}

const PRE_CONSUME: &[&str] = &[
    "CLI_INVALID_CONFIG",
    "CLI_INVALID_QUEUE",
    "CLI_INVALID_ORG",
    "CLI_QUEUE_MISMATCH",
    "CLI_TENANT_MISMATCH",
    "CLI_WARRANT_MISSING",
    "CLI_HIGH_RISK_REQUIRED",
    "CLI_WARRANT_PAYLOAD_MISMATCH",
    "CLI_WARRANT_REJECTED",
    "CLI_BINARY_NOT_ALLOWED",
    "CLI_INVALID_BINARY_PATH",
    "CLI_SYMLINK_NOT_ALLOWED",
    "CLI_SHELL_NOT_ALLOWED",
    "CLI_BINARY_HASH_MISMATCH",
    "CLI_INVALID_ARGUMENT",
    "CLI_INVALID_ENVIRONMENT",
    "CLI_INVALID_LIMITS",
    "CLI_ISOLATION_UNAVAILABLE",
    "WARRANT_INVALID",
    "WARRANT_ORG_MISMATCH",
    "WARRANT_ALREADY_CONSUMED",
    "WARRANT_BINDING_MISMATCH",
];

impl FlowRunInput {
    pub(super) fn validate_runner_queue(&self, risk: &str, runner_queue: &str) -> StepResult<()> {
        if risk != "high" {
            return Err("CLI_HIGH_RISK_REQUIRED");
        }
        RunnerQueueConfig::new(runner_queue, &self.org_id).map_err(|err| err.code())?;
        let bound = match self.org_runner_queues.get(&self.org_id) {
            Some(queue) => queue.clone(),
            None => expected_runner_queue(&self.org_id)?,
        };
        if runner_queue != bound {
            return Err("CLI_QUEUE_MISMATCH");
        }
        Ok(())
    }
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn cli(
        &self,
        node: &NodeSpec,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let NodeKind::Cli {
            runner_queue,
            risk,
            extra,
        } = &node.kind
        else {
            return Err("UNSUPPORTED_NODE");
        };
        self.run.validate_runner_queue(risk, runner_queue)?;
        let org = &self.run.org_id;
        let key = step::idempotency_key_with_ecma(node, data, || {
            self.ctx.patched(step::ECMA_WHITESPACE_STEP_LLM_V1_PATCH)
        })?;
        let binary = template(extra.get("binaryId").ok_or("CLI_INVALID_ARGUMENT")?, data)?;
        let binary_id = binary
            .as_str()
            .filter(|b| !b.trim().is_empty())
            .ok_or("CLI_INVALID_ARGUMENT")?;
        let args: Vec<String> = match extra.get("args") {
            None => Vec::new(),
            Some(args) => {
                serde_json::from_value(template(args, data)?).map_err(|_| "CLI_INVALID_ARGUMENT")?
            }
        };
        let mut limits: CliRunLimits = match extra.get("limits") {
            None => CliRunLimits::default(),
            Some(value @ Value::Object(_)) => {
                serde_json::from_value(value.clone()).map_err(|_| "CLI_INVALID_LIMITS")?
            }
            Some(_) => return Err("CLI_INVALID_LIMITS"),
        };
        limits.timeout_ms = limits.timeout_ms.min(MAX_TIMEOUT_MS);
        limits.max_stdout_bytes = limits.max_stdout_bytes.min(MAX_OUTPUT_BYTES);
        limits.max_stderr_bytes = limits.max_stderr_bytes.min(MAX_OUTPUT_BYTES);
        let digest = cli_payload_sha256(org, runner_queue, binary_id, &args)
            .map_err(|_| "CLI_INVALID_ARGUMENT")?;
        let reference: ExprOrString = serde_json::from_value(
            extra
                .get("warrantRef")
                .ok_or("CLI_WARRANT_MISSING")?
                .clone(),
        )
        .map_err(|_| "CLI_WARRANT_MISSING")?;
        let warrant = self
            .ctx
            .state_mut(|s| s.flow_mut().consume_for_cli(&reference, data, org, &digest))?;
        step.action_id = Some(warrant.action_id.clone());
        step.input = json!({
            "runnerQueue": runner_queue, "binaryId": binary_id, "cliPayloadSha256": digest,
            "limits": limits, "idempotencyKey": key
        });
        let ledger_warrant = warrant.ledger_warrant();
        let input = CliRunInput {
            queue_name: runner_queue.clone(),
            org_id: org.clone(),
            binary_id: binary_id.to_owned(),
            args,
            warrant,
            limits,
        };
        let mut opts = self.run.options(Some(node));
        opts.task_queue = Some(runner_queue.clone());
        opts.schedule_to_start_timeout = Some(Duration::from_secs(30));
        opts.do_not_eagerly_execute = true;
        opts.cancellation_token = Some(step.cancel.clone());
        opts.retry_policy
            .get_or_insert_default()
            .set_maximum_attempts(1);
        opts.close_timeouts = ActivityCloseTimeouts::StartToClose(
            self.run
                .timeout()
                .max(Duration::from_millis(limits.timeout_ms) + Duration::from_secs(10)),
        );
        let output = match self
            .ctx
            .execute_activity(CliRunnerActivities::cli_run, input, opts)
            .await
        {
            Ok(output) => output,
            Err(err) => {
                let code = step.activity_error(self.ctx, err);
                if step.receipt_id.is_none() && !PRE_CONSUME.contains(&code) {
                    return step::compensate_unknown(self.ctx, step, ledger_warrant, code).await;
                }
                return Err(code);
            }
        };
        if output.action_id != ledger_warrant.action_id || output.receipt_id.trim().is_empty() {
            return step::compensate_unknown(
                self.ctx,
                step,
                ledger_warrant,
                "CLI_COMPLETION_FAILED",
            )
            .await;
        }
        step.receipt_id = Some(output.receipt_id.clone());
        let value = json!({
            "runId": output.run_id, "exitCode": output.exit_code,
            "stdout": output.stdout, "stderr": output.stderr,
            "stdoutTruncated": output.stdout_truncated, "stderrTruncated": output.stderr_truncated,
            "actionId": output.action_id, "receiptId": output.receipt_id
        });
        self.externalize_output(value, step).await.map(Output::out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input(node: Value) -> FlowRunInput {
        serde_json::from_value(json!({
            "org_id":"Org_DEMO","flow_slug":"test","flow_version_id":"v1","run_record_id":"run",
            "trigger_event":{},"definition":{
                "schema":"archway.flows.definition.v1","slug":"test","title":"Test",
                "tenant":{"connectProfileSlug":"primary"},"trigger":{"type":"manual","id":"start"},
                "nodes":[node],"edges":[{"from":"start","to":"command","port":"out"}]
            }
        }))
        .unwrap()
    }

    #[test]
    fn distinct_orgs_cannot_share_a_default_queue() {
        let mut run = input(json!({}));
        let queue = "flows-runner-acme-inc";
        for org in ["Acme_Inc", "acme_inc", "Acme-Inc"] {
            run.org_id = org.into();
            assert_eq!(
                run.validate_runner_queue("high", queue),
                Err("CLI_INVALID_ORG")
            );
        }
        run.org_id = "acme-inc".into();
        assert_eq!(run.validate_runner_queue("high", queue), Ok(()));
        assert_eq!(
            run.validate_runner_queue("high", "flows-runner-other"),
            Err("CLI_QUEUE_MISMATCH")
        );
    }

    #[test]
    fn custom_binding_replaces_the_derived_queue_and_cannot_bypass_validation() {
        let mut run = input(json!({}));
        assert_eq!(
            run.validate_runner_queue("high", "flows-runner-org-demo"),
            Err("CLI_INVALID_ORG")
        );
        run.org_runner_queues
            .insert(run.org_id.clone(), "flows-runner-custom".into());
        assert_eq!(
            run.validate_runner_queue("high", "flows-runner-custom"),
            Ok(())
        );
        assert_eq!(
            run.validate_runner_queue("high", "flows-runner-org-demo"),
            Err("CLI_QUEUE_MISMATCH")
        );
        run.org_runner_queues
            .insert(run.org_id.clone(), "flows-main".into());
        assert_eq!(
            run.validate_runner_queue("high", "flows-main"),
            Err("CLI_INVALID_QUEUE")
        );
        run.org_id = "bad/org".into();
        assert_eq!(
            run.validate_runner_queue("high", "flows-runner-org"),
            Err("CLI_INVALID_ORG")
        );
    }

    #[test]
    fn definition_validation_preserves_phase_two_errors() {
        for (queue, risk, code) in [
            ("flows-main", "high", "CLI_INVALID_QUEUE"),
            (
                "flows-runner-org-demo",
                "standard",
                "CLI_HIGH_RISK_REQUIRED",
            ),
        ] {
            let node = json!({"id":"command","type":"cli","risk":risk,"runnerQueue":queue,
                "idempotencyKey":{"$expr":"trigger.id"}});
            assert_eq!(
                input(node)
                    .take_definition(true, true, true, false, false)
                    .err(),
                Some(code)
            );
        }
        let agent = json!({"id":"command","type":"agent","maxSteps":0,"allowedTools":["read"],
            "timeoutMs":1000,"outputSchema":{"type":"object"}});
        assert_eq!(
            input(agent)
                .take_definition(true, true, true, false, false)
                .err(),
            Some("INVALID_AGENT")
        );
    }
}
