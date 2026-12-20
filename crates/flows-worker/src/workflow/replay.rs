use super::{FlowRunInput, Graph, StepResult};
use flows_kernel::{
    ir::{InlineBody, NodeKind, NodeSpec},
    validate::needs_idempotency_key,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ReplaySeed {
    #[serde(alias = "startFromNodeId")]
    pub start_from_node_id: String,
    #[serde(default, alias = "seededSteps")]
    pub seeded_steps: BTreeMap<String, Value>,
    #[serde(default, alias = "overrideNonIdempotent")]
    pub override_non_idempotent: bool,
}

pub(super) const REFUSED: &str = "REPLAY_NON_IDEMPOTENT_REFUSED";

fn is_non_idempotent_or_governed(node: &NodeSpec) -> bool {
    needs_idempotency_key(node)
        || match &node.kind {
            NodeKind::Approval { .. } | NodeKind::Cli { .. } => true,
            NodeKind::ConnectTool {
                warrant_ref, extra, ..
            } => {
                warrant_ref.is_some()
                    || extra.contains_key("governance")
                    || extra.get("requireApproval") == Some(&Value::Bool(true))
            }
            _ => false,
        }
}

impl FlowRunInput {
    pub(super) fn refuses(&self, node: &NodeSpec) -> bool {
        self.replay
            .as_ref()
            .is_some_and(|seed| !seed.override_non_idempotent)
            && is_non_idempotent_or_governed(node)
    }

    // Inspect every possible continuation, even ports a branch might not select.
    fn inspect_replay_node(
        node: &NodeSpec,
        pins: &BTreeMap<String, Value>,
        depth: usize,
    ) -> StepResult<()> {
        if is_non_idempotent_or_governed(node) {
            return Err(REFUSED);
        }
        match &node.kind {
            NodeKind::ForEach {
                body: Some(InlineBody::Sequence(nodes) | InlineBody::Graph { nodes, .. }),
                ..
            } => {
                for inner in nodes {
                    Self::inspect_replay_node(inner, pins, depth)?;
                }
            }
            NodeKind::Subflow(config) => {
                // Child workflows start at their trigger, so guard the entire pinned definition.
                if depth >= flows_kernel::validate::MAX_SUBFLOW_DEPTH {
                    return Err(REFUSED);
                }
                let mut remaining = pins.clone();
                let (_, _, definition) = super::children::pinned_definition(config, &mut remaining)
                    .map_err(|_| REFUSED)?;
                let child =
                    flows_kernel::FlowDefinitionV1::deserialize(definition).map_err(|_| REFUSED)?;
                for inner in &child.nodes {
                    Self::inspect_replay_node(inner, &remaining, depth + 1)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    pub(super) fn start_nodes<'a>(
        &self,
        graph: &Graph<'a>,
        trigger: &str,
        data: &mut Value,
    ) -> StepResult<BTreeSet<&'a str>> {
        let Some(seed) = &self.replay else {
            return Ok(graph.targets(trigger, "out").collect());
        };
        let start = graph
            .ordered
            .iter()
            .find(|n| n.id == seed.start_from_node_id)
            .ok_or("INVALID_REPLAY")?
            .id
            .as_str();
        if !seed.override_non_idempotent {
            let mut reachable = BTreeSet::from([start]);
            for &node in &graph.ordered {
                if reachable.contains(node.id.as_str()) {
                    Self::inspect_replay_node(node, &self.subflows, 0)?;
                    reachable.extend(
                        graph
                            .edges
                            .iter()
                            .filter(|e| e.from == node.id)
                            .map(|e| e.to.as_str()),
                    );
                }
            }
        }
        for (id, value) in &seed.seeded_steps {
            let envelope = value.as_object().is_some_and(|fields| {
                (fields.contains_key("output") || fields.contains_key("error"))
                    && fields
                        .keys()
                        .all(|k| matches!(k.as_str(), "output" | "error" | "status"))
            });
            data["steps"][id] = if envelope {
                value.clone()
            } else {
                json!({"output":value})
            };
        }
        Ok(BTreeSet::from([start]))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(start: &str) -> FlowRunInput {
        serde_json::from_value(json!({
            "org_id":"org", "flow_slug":"replay", "flow_version_id":"v1", "run_record_id":"run",
            "definition":{}, "trigger_event":{}, "replay":{"startFromNodeId":start,
                "seededSteps":{"a":{"output":1,"status":"succeeded"},"b":{"error":{"code":"test"}},
                               "c":{"output":3,"other":4},"d":{"status":"business-field"}}}
        }))
        .unwrap()
    }

    #[test]
    fn replay_preserves_envelopes_and_only_checks_downstream_steps() {
        let nodes: Vec<NodeSpec> = serde_json::from_value(json!([
            {"id":"before","type":"approval"},
            {"id":"start_here","type":"noop"},
            {"id":"end","type":"http_request","url":"https://example.test"}
        ]))
        .unwrap();
        let edges = serde_json::from_value::<Vec<_>>(json!([
            {"from":"before","port":"approved","to":"start_here"},
            {"from":"start_here","port":"out","to":"end"}
        ]))
        .unwrap();
        let graph = Graph::new("trigger", &nodes, &edges, "primary").unwrap();
        let mut data = json!({"steps":{}});
        assert_eq!(
            run("start_here").start_nodes(&graph, "trigger", &mut data),
            Ok(BTreeSet::from(["start_here"]))
        );
        assert_eq!(
            data["steps"],
            json!({
                "a":{"output":1,"status":"succeeded"}, "b":{"error":{"code":"test"}},
                "c":{"output":{"output":3,"other":4}}, "d":{"output":{"status":"business-field"}}
            })
        );
        assert_eq!(
            run("before").start_nodes(&graph, "trigger", &mut data),
            Err(REFUSED)
        );
        assert_eq!(
            run("missing").start_nodes(&graph, "trigger", &mut data),
            Err("INVALID_REPLAY")
        );
    }

    #[test]
    fn reachable_writes_are_refused_even_on_error_ports_and_in_loop_bodies() {
        for risk in [
            json!({"type":"http_request","method":"POST"}),
            json!({"type":"cli","runnerQueue":"runner","risk":"low"}),
            json!({"type":"approval"}),
            json!({"type":"connect_tool","tool":"read","schemaHash":"hash","governance":{}}),
            json!({"type":"connect_tool","tool":"read","schemaHash":"hash","requireApproval":true}),
            json!({"type":"connect_tool","tool":"read","schemaHash":"hash","warrantRef":"approval"}),
            json!({"type":"noop","sideEffects":"non_idempotent"}),
        ] {
            let mut inner = risk;
            inner["id"] = json!("inner");
            let nodes: Vec<NodeSpec> = serde_json::from_value(json!([
                {"id":"read","type":"noop"},
                {"id":"each","type":"for_each","body":{"nodes":[inner]}}
            ]))
            .unwrap();
            let edges = [
                serde_json::from_value(json!({"from":"read","port":"error","to":"each"})).unwrap(),
            ];
            let graph = Graph::new("trigger", &nodes, &edges, "primary").unwrap();
            let mut input = run("read");
            assert_eq!(
                input.start_nodes(&graph, "trigger", &mut json!({"steps":{}})),
                Err(REFUSED)
            );
            input.replay.as_mut().unwrap().override_non_idempotent = true;
            assert!(
                input
                    .start_nodes(&graph, "trigger", &mut json!({"steps":{}}))
                    .is_ok()
            );
        }
    }
}
