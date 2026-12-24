use super::{FlowRunInput, Graph, StepResult};
use flows_kernel::{
    ir::{InlineBody, NodeKind, NodeSpec, SideEffects},
    validate::{is_read_only_http, needs_idempotency_key},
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

fn requires_replay_override(node: &NodeSpec) -> bool {
    needs_idempotency_key(node)
        || match &node.kind {
            NodeKind::Approval { .. }
            | NodeKind::Agent { .. }
            | NodeKind::AgentLoop(_)
            | NodeKind::Code(_) => true,
            NodeKind::HttpRequest { .. } => !is_read_only_http(node),
            NodeKind::ConnectTool {
                warrant_ref, extra, ..
            } => {
                node.side_effects != Some(SideEffects::None)
                    || warrant_ref.is_some()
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
            && requires_replay_override(node)
    }

    fn inspect_replay_node(
        node: &NodeSpec,
        pins: &BTreeMap<String, Value>,
        depth: usize,
        strict_http: bool,
    ) -> StepResult<()> {
        if requires_replay_override(node) {
            return Err(REFUSED);
        }
        match &node.kind {
            NodeKind::ForEach {
                body: Some(InlineBody::Sequence(nodes) | InlineBody::Graph { nodes, .. }),
                ..
            } => {
                for inner in nodes {
                    Self::inspect_replay_node(inner, pins, depth, strict_http)?;
                }
            }
            NodeKind::Subflow(config) => {
                if depth >= flows_kernel::validate::MAX_SUBFLOW_DEPTH {
                    return Err(REFUSED);
                }
                let mut remaining = pins.clone();
                let (_, _, definition) =
                    super::children::pinned_definition(config, &mut remaining, strict_http)
                        .map_err(|_| REFUSED)?;
                let child =
                    flows_kernel::FlowDefinitionV1::deserialize(definition).map_err(|_| REFUSED)?;
                for inner in &child.nodes {
                    Self::inspect_replay_node(inner, &remaining, depth + 1, strict_http)?;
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
        strict_http: bool,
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
                    Self::inspect_replay_node(node, &self.subflows, 0, strict_http)?;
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
        let mut upstream = BTreeSet::new();
        for node in graph.ordered.iter().rev() {
            if graph.edges.iter().any(|edge| {
                edge.from == node.id && (edge.to == start || upstream.contains(edge.to.as_str()))
            }) {
                upstream.insert(node.id.as_str());
            }
        }
        if seed.seeded_steps.keys().any(|id| {
            matches!(
                id.as_str(),
                "trigger" | "_definition" | "_replay" | "_consent"
            ) || !upstream.contains(id.as_str())
        }) {
            return Err("INVALID_REPLAY");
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
            "definition":{}, "trigger_event":{}, "replay":{"startFromNodeId":start}
        }))
        .unwrap()
    }

    #[test]
    fn phase_two_nodes_require_override_even_as_the_first_replayed_step() {
        for spec in [
            json!({"id":"start","type":"code"}),
            json!({"id":"start","type":"agent","allowedTools":["read"],"maxSteps":1,"timeoutSec":1,"outputSchema":{"type":"object"}}),
            json!({"id":"start","type":"cli","runnerQueue":"flows-runner-test","risk":"high"}),
        ] {
            let nodes = [serde_json::from_value(spec).unwrap()];
            let graph = Graph::new("trigger", &nodes, &[], "primary").unwrap();
            let mut input = run("start");
            assert_eq!(
                input.start_nodes(&graph, "trigger", &mut json!({}), true),
                Err(REFUSED)
            );
            input.replay.as_mut().unwrap().override_non_idempotent = true;
            assert_eq!(
                input.start_nodes(&graph, "trigger", &mut json!({}), true),
                Ok(BTreeSet::from(["start"]))
            );
        }
    }

    #[test]
    fn replay_requires_an_explicit_read_or_a_safe_http_verb() {
        let run = run("start");
        for effects in ["none", "idempotent"] {
            for mut spec in [
                json!({"type":"http_request","method":"POST"}),
                json!({"type":"http_request","method":"PUT"}),
                json!({"type":"http_request","method":"patch"}),
                json!({"type":"http_request","method":"DELETE"}),
                json!({"type":"http_request","method":"CUSTOM"}),
                json!({"type":"http_request","method":{"$expr":"trigger.method"}}),
                json!({"type":"http_request","url":"https://example.test"}),
                json!({"type":"cli","runnerQueue":"flows-runner-test","risk":"high"}),
                json!({"type":"approval"}),
                json!({"type":"agent","allowedTools":["read"],"maxSteps":1,"timeoutSec":2,"outputSchema":{}}),
                json!({"type":"code"}),
            ] {
                spec["id"] = json!("start");
                spec["sideEffects"] = json!(effects);
                let node = serde_json::from_value(spec.clone()).unwrap();
                assert!(run.refuses(&node), "{spec}");
                assert_eq!(
                    FlowRunInput::inspect_replay_node(&node, &BTreeMap::new(), 0, true),
                    Err(REFUSED)
                );
            }
        }
        for method in ["gEt", "HEAD", "options"] {
            let node =
                serde_json::from_value(json!({"id":"start","type":"http_request","method":method}))
                    .unwrap();
            assert!(!run.refuses(&node));
        }
        let mut read = json!({"id":"start","type":"connect_tool","tool":"read","schemaHash":"pin"});
        assert!(run.refuses(&serde_json::from_value(read.clone()).unwrap()));
        read["sideEffects"] = json!("idempotent");
        assert!(run.refuses(&serde_json::from_value(read.clone()).unwrap()));
        read["sideEffects"] = json!("none");
        assert!(!run.refuses(&serde_json::from_value(read).unwrap()));
    }

    #[test]
    fn seeds_must_be_strict_ancestors_even_with_override() {
        let nodes: Vec<NodeSpec> = serde_json::from_value(json!([
            {"id":"a","type":"noop"},{"id":"b","type":"noop"},{"id":"start","type":"noop"},
            {"id":"after","type":"noop"},{"id":"trigger","type":"noop"},{"id":"_definition","type":"noop"}
        ])).unwrap();
        let edges = serde_json::from_value::<Vec<_>>(json!([
            {"from":"origin","port":"out","to":"a"},
            {"from":"origin","port":"out","to":"b"},
            {"from":"a","port":"out","to":"trigger"},
            {"from":"trigger","port":"out","to":"_definition"},
            {"from":"_definition","port":"out","to":"start"},
            {"from":"start","port":"out","to":"after"}
        ]))
        .unwrap();
        let graph = Graph::new("origin", &nodes, &edges, "primary").unwrap();
        for id in [
            "origin",
            "trigger",
            "_definition",
            "b",
            "start",
            "after",
            "unknown",
        ] {
            let mut input = run("start");
            let seed = input.replay.as_mut().unwrap();
            seed.override_non_idempotent = true;
            seed.seeded_steps.insert("a".into(), json!(1));
            seed.seeded_steps.insert(id.into(), json!(2));
            let mut data = json!({"steps":{}});
            assert_eq!(
                input.start_nodes(&graph, "origin", &mut data, true),
                Err("INVALID_REPLAY"),
                "{id}"
            );
            assert_eq!(data, json!({"steps":{}}));
        }
    }

    #[test]
    fn replay_preserves_envelopes_and_only_checks_downstream_steps() {
        let nodes: Vec<NodeSpec> = serde_json::from_value(json!([
            {"id":"before","type":"approval"},
            {"id":"a","type":"noop"},{"id":"b","type":"noop"},
            {"id":"c","type":"noop"},{"id":"d","type":"noop"},
            {"id":"start_here","type":"noop"},
            {"id":"end","type":"http_request","method":"GET","url":"https://example.test"}
        ]))
        .unwrap();
        let edges = serde_json::from_value::<Vec<_>>(json!([
            {"from":"before","port":"approved","to":"a"},
            {"from":"a","port":"out","to":"b"},
            {"from":"b","port":"out","to":"c"},
            {"from":"c","port":"out","to":"d"},
            {"from":"d","port":"out","to":"start_here"},
            {"from":"start_here","port":"out","to":"end"}
        ]))
        .unwrap();
        let graph = Graph::new("trigger", &nodes, &edges, "primary").unwrap();
        let mut data = json!({"steps":{}});
        let mut input = run("start_here");
        input.replay.as_mut().unwrap().seeded_steps = serde_json::from_value(json!({
            "a":{"output":1,"status":"succeeded"},"b":{"error":{"code":"test"}},
            "c":{"output":3,"other":4},"d":{"status":"business-field"}
        }))
        .unwrap();
        assert_eq!(
            input.start_nodes(&graph, "trigger", &mut data, true),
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
            run("before").start_nodes(&graph, "trigger", &mut data, true),
            Err(REFUSED)
        );
        assert_eq!(
            run("missing").start_nodes(&graph, "trigger", &mut data, true),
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
                input.start_nodes(&graph, "trigger", &mut json!({"steps":{}}), true),
                Err(REFUSED)
            );
            input.replay.as_mut().unwrap().override_non_idempotent = true;
            assert!(
                input
                    .start_nodes(&graph, "trigger", &mut json!({"steps":{}}), true)
                    .is_ok()
            );
        }
    }

    #[test]
    fn strict_replay_trims_subflow_pins_and_blocks_bare_slug_fallback() {
        let safe_child = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "child",
            "title": "Child",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {"id": "c_start", "type": "subflow"},
            "nodes": [{"id": "c_ok", "type": "noop"}],
            "edges": [{"from": "c_start", "port": "out", "to": "c_ok"}]
        });
        let node: NodeSpec = serde_json::from_value(json!({
            "id": "call",
            "type": "subflow",
            "slug": " child ",
            "flowVersionId": " v1 "
        }))
        .unwrap();
        let nodes = [node];
        let graph = Graph::new("trigger", &nodes, &[], "primary").unwrap();

        let mut bare_only = run("call");
        bare_only
            .subflows
            .insert("child".into(), safe_child.clone());
        assert_eq!(
            bare_only.start_nodes(&graph, "trigger", &mut json!({"steps":{}}), true),
            Err(REFUSED)
        );

        let unpadded: NodeSpec = serde_json::from_value(json!({
            "id": "call",
            "type": "subflow",
            "slug": "child",
            "flowVersionId": "v1"
        }))
        .unwrap();
        let legacy_nodes = [unpadded];
        let legacy_graph = Graph::new("trigger", &legacy_nodes, &[], "primary").unwrap();
        assert_eq!(
            bare_only.start_nodes(&legacy_graph, "trigger", &mut json!({"steps":{}}), false),
            Ok(BTreeSet::from(["call"]))
        );

        let mut pinned = run("call");
        pinned.subflows.insert("child:v1".into(), safe_child);
        assert_eq!(
            pinned.start_nodes(&graph, "trigger", &mut json!({"steps":{}}), true),
            Ok(BTreeSet::from(["call"]))
        );
    }
}
