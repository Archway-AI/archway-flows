use flows_kernel::ir::{Config, NodeKind, NodeSpec};
use serde_json::Value;
use serde_json::json;

use super::{Execution, Output, State, Step, StepResult, WAVE4_RUNTIME_V1_PATCH, approval};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum RunMode {
    Live,
    Manual,
    Draft,
}

fn node_config(kind: &NodeKind) -> &Config {
    match kind {
        NodeKind::Branch { extra, .. }
        | NodeKind::Switch { extra, .. }
        | NodeKind::ConnectTool { extra, .. }
        | NodeKind::Query { extra, .. }
        | NodeKind::RefreshEntity { extra, .. }
        | NodeKind::Approval { extra, .. }
        | NodeKind::HoldUntil { extra, .. }
        | NodeKind::Transform { extra, .. }
        | NodeKind::HttpRequest { extra, .. }
        | NodeKind::ForEach { extra, .. }
        | NodeKind::Parallel { extra, .. }
        | NodeKind::Merge { extra, .. }
        | NodeKind::Agent { extra, .. }
        | NodeKind::Cli { extra, .. } => extra,
        NodeKind::Wait(config)
        | NodeKind::SplitOut(config)
        | NodeKind::Aggregate(config)
        | NodeKind::Sort(config)
        | NodeKind::Limit(config)
        | NodeKind::Dedupe(config)
        | NodeKind::CompareDatasets(config)
        | NodeKind::Subflow(config)
        | NodeKind::Code(config)
        | NodeKind::AgentLoop(config)
        | NodeKind::Llm(config)
        | NodeKind::FileTransform(config)
        | NodeKind::RespondToWebhook(config)
        | NodeKind::StopAndError(config)
        | NodeKind::Noop(config) => config,
    }
}

pub(super) fn run_mode(node: &NodeSpec) -> RunMode {
    match node_config(&node.kind)
        .get("runMode")
        .and_then(Value::as_str)
    {
        Some("manual") => RunMode::Manual,
        Some("draft") => RunMode::Draft,
        _ => RunMode::Live,
    }
}

fn is_control_flow(node: &NodeSpec) -> bool {
    matches!(node.kind, NodeKind::Branch { .. } | NodeKind::Switch { .. })
}

impl<W: State> Execution<'_, W> {
    pub(super) async fn run_node(
        &self,
        node: &NodeSpec,
        data: &Value,
        step: &mut Step<'_>,
    ) -> StepResult<Output> {
        let mode = run_mode(node);
        let mut confirmation = None;
        if mode != RunMode::Live && self.ctx.patched(WAVE4_RUNTIME_V1_PATCH) {
            match mode {
                RunMode::Draft if !is_control_flow(node) => {
                    step.input = json!({"runMode": "draft"});
                    step.skipped = true;
                    return Ok(Output::out(
                        json!({"skipped": true, "runMode": "draft", "nodeId": node.id}),
                    ));
                }
                RunMode::Manual => {
                    confirmation =
                        Some(approval::confirm_manual(self.ctx, node, data, step).await?);
                }
                RunMode::Draft | RunMode::Live => {}
            }
        }
        let result = self.execute(node, data, step).await;
        if let Some(confirmation) = confirmation {
            approval::complete_manual(self.ctx, step, confirmation, result.as_ref().err().copied())
                .await;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(value: Value) -> NodeSpec {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn run_mode_reads_the_node_level_field_across_node_shapes() {
        let cases = [
            json!({"id": "a", "type": "noop", "runMode": "draft"}),
            json!({"id": "a", "type": "transform", "expr": "1", "runMode": "draft"}),
            json!({"id": "a", "type": "file_transform", "operation": "csv_parse", "runMode": "draft"}),
        ];
        for case in cases {
            assert!(run_mode(&spec(case)) == RunMode::Draft);
        }
        let manual = spec(json!({"id": "a", "type": "noop", "runMode": "manual"}));
        assert!(run_mode(&manual) == RunMode::Manual);
    }

    #[test]
    fn run_mode_defaults_to_live_for_missing_or_unrecognised_values() {
        assert!(run_mode(&spec(json!({"id": "a", "type": "noop"}))) == RunMode::Live);
        assert!(
            run_mode(&spec(json!({"id": "a", "type": "noop", "runMode": "live"}))) == RunMode::Live
        );
        assert!(run_mode(&spec(json!({"id": "a", "type": "noop", "runMode": 3}))) == RunMode::Live);
    }

    #[test]
    fn draft_never_skips_routing_nodes() {
        let branch = spec(json!({"id": "b", "type": "branch", "runMode": "draft",
            "condition": {"$expr": "true"}}));
        assert!(is_control_flow(&branch));
        assert!(!is_control_flow(&spec(json!({"id": "n", "type": "noop"}))));
    }
}
