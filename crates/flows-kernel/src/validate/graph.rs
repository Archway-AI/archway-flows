//! Topological propagation keeps ancestor, loop and freshness checks independent
//! of declaration order. The final vertex in each graph represents its entry.
use super::*;
use std::collections::VecDeque;

pub(super) struct Checker<'a> {
    ids: BTreeSet<String>,
    schemas: &'a BTreeMap<String, Value>,
    options: ValidateOptions,
    depth: usize,
    report: &'a mut ValidationReport,
}

struct Scope<'a> {
    entry: &'a str,
    nodes: &'a [NodeSpec],
    edges: Option<&'a [EdgeSpec]>,
    raw_nodes: &'a [Value],
    path: String,
    provenance: Provenance<'a>,
    stale: bool,
    in_loop: bool,
}

impl<'a> Provenance<'a> {
    fn add_source(&mut self, id: &'a str, is_error: bool) {
        self.ancestors.insert(id);
        if !is_error {
            self.output_ancestors.insert(id);
            self.output_dominators.insert(id);
        }
    }

    fn join(mut self, other: Self) -> Self {
        self.ancestors.extend(other.ancestors);
        self.output_ancestors.extend(other.output_ancestors);
        self.output_dominators
            .retain(|id| other.output_dominators.contains(id));
        self
    }
}

impl<'a> Checker<'a> {
    pub(super) fn new(
        trigger: &str,
        schemas: &'a BTreeMap<String, Value>,
        options: ValidateOptions,
        depth: usize,
        report: &'a mut ValidationReport,
    ) -> Self {
        Self {
            ids: BTreeSet::from([trigger.to_owned()]),
            schemas,
            options,
            depth,
            report,
        }
    }

    fn subflow(&mut self, raw: &Value, path: &str, id: &str) {
        if self.depth >= MAX_SUBFLOW_DEPTH {
            self.report.error(
                "SUBFLOW_DEPTH",
                path,
                Some(id),
                "Embedded subflow nesting limit exceeded.",
            );
            return;
        }
        let mut child = validate_definition(raw, self.schemas, self.options, self.depth + 1);
        for issue in child.errors.iter_mut().chain(&mut child.warnings) {
            issue.path = format!("{path}.{}", issue.path);
        }
        self.report.valid &= child.valid;
        self.report.errors.extend(child.errors);
        self.report.warnings.extend(child.warnings);
    }

    pub(super) fn check(&mut self, def: &FlowDefinitionV1, raw: &Value) {
        self.scope(Scope {
            entry: &def.trigger.id,
            nodes: &def.nodes,
            edges: Some(&def.edges),
            raw_nodes: array(&raw["nodes"]),
            path: "nodes".into(),
            provenance: Provenance::default(),
            stale: false,
            in_loop: false,
        });
    }

    fn scope(&mut self, scope: Scope<'_>) {
        let nodes = scope.nodes;
        let entry = nodes.len();
        let mut index = BTreeMap::new();
        for (i, node) in nodes.iter().enumerate() {
            let path = format!("{}[{i}]", scope.path);
            if !valid_id(&node.id) {
                self.report
                    .error("INVALID_ID", &path, Some(&node.id), "Invalid node ID.");
            }
            if !self.ids.insert(node.id.clone()) {
                self.report.error(
                    "DUPLICATE_ID",
                    &path,
                    Some(&node.id),
                    "Trigger and node IDs must be unique.",
                );
            }
            index.insert(node.id.as_str(), i);
            node_config(node, &path, self.schemas, self.options, self.report);
            if let NodeKind::Subflow(extra) = &node.kind
                && let Some(definition) = extra.get("definition")
            {
                self.subflow(definition, &format!("{path}.definition"), &node.id);
            }
        }

        let graph = Graph::build(&scope, &index, self.report);
        let reachable = graph.reachable(entry);
        for (i, node) in nodes.iter().enumerate() {
            graph.check_error_policy(&scope, i, self.report);
            if !reachable[i] {
                self.report.error(
                    "UNREACHABLE",
                    &format!("{}[{i}]", scope.path),
                    Some(&node.id),
                    "No path from the trigger.",
                );
            }
        }
        let order = graph.order();
        if order.len() != entry + 1 {
            self.report
                .error("CYCLE", &scope.path, None, "Graph contains a cycle.");
        }
        let mut upstream = vec![Provenance::default(); entry + 1];
        upstream[entry] = scope.provenance.clone();
        let mut loops = vec![BTreeSet::new(); entry + 1];
        let mut stale = vec![false; entry + 1];
        stale[entry] = scope.stale;
        for i in order {
            if i == entry {
                continue;
            }
            let incoming = graph.incoming[i].iter().filter(|edge| reachable[edge.src]);
            stale[i] = incoming.clone().any(|edge| {
                stale[edge.src]
                    && (edge.src == entry || !clears_staleness(&nodes[edge.src], edge.port))
            });
            upstream[i] = incoming
                .clone()
                .map(|edge| {
                    let mut path = upstream[edge.src].clone();
                    if edge.src != entry {
                        path.add_source(&nodes[edge.src].id, edge.port == "error");
                    }
                    path
                })
                .reduce(Provenance::join)
                .unwrap_or_default();
            // An item binding survives a join only if every path supplies it.
            loops[i] = incoming
                .map(|edge| {
                    let src = edge.src;
                    let mut bindings = loops[src].clone();
                    if edge.port == "item"
                        && src != entry
                        && matches!(nodes[src].kind, NodeKind::ForEach { .. })
                    {
                        bindings.insert(src);
                    }
                    bindings
                })
                .reduce(|mut a, b| {
                    a.retain(|item| b.contains(item));
                    a
                })
                .unwrap_or_default();

            let node = &nodes[i];
            let raw = &scope.raw_nodes[i];
            let path = format!("{}[{i}]", scope.path);
            expressions(
                raw,
                &path,
                &node.id,
                &upstream[i],
                scope.in_loop || !loops[i].is_empty(),
                Some(&node.kind),
                self.report,
            );
            if stale[i] && reads_mutable_trigger(&node.kind, raw) {
                self.report.stale(&path, &node.id);
            }
            match &node.kind {
                NodeKind::Wait(_) | NodeKind::HoldUntil { .. } | NodeKind::Approval { .. } => {
                    stale[i] = true
                }
                NodeKind::ForEach {
                    body: Some(body), ..
                } => {
                    let (children, edges, raw_nodes, suffix) = match body {
                        InlineBody::Sequence(items) => (items, None, array(&raw["body"]), "body"),
                        InlineBody::Graph { nodes, edges, .. } => (
                            nodes,
                            edges.as_deref(),
                            array(&raw["body"]["nodes"]),
                            "body.nodes",
                        ),
                    };
                    let mut provenance = upstream[i].clone();
                    provenance.add_source(&node.id, false);
                    self.scope(Scope {
                        entry: &node.id,
                        nodes: children,
                        edges,
                        raw_nodes,
                        path: format!("{path}.{suffix}"),
                        provenance,
                        stale: stale[i],
                        in_loop: true,
                    });
                }
                _ => {}
            }
        }
        self.check_joins(&scope, &graph, &upstream);
    }

    fn check_joins(&mut self, scope: &Scope<'_>, graph: &Graph, upstream: &[Provenance<'_>]) {
        let nodes = scope.nodes;
        let reaches = |from: usize, to: usize| {
            from == to || upstream[to].ancestors.contains(nodes[from].id.as_str())
        };
        for (i, node) in nodes.iter().enumerate() {
            let path = format!("{}[{i}]", scope.path);
            let id = Some(node.id.as_str());
            match &node.kind {
                NodeKind::Parallel { branches, .. } => {
                    if let Some(branches) = branches
                        && !distinct(branches.iter().map(ParallelBranch::name))
                    {
                        self.report.error(
                            "INVALID_BRANCH",
                            &path,
                            id,
                            "Parallel branches need distinct non-empty names.",
                        );
                    }
                    let targets: Vec<_> = graph.out[i]
                        .iter()
                        .filter_map(|&(target, port)| {
                            (port != "error" || !routes_errors(node)).then_some(target)
                        })
                        .collect();
                    if targets.iter().collect::<BTreeSet<_>>().len() != targets.len() {
                        self.report.error(
                            "INVALID_BRANCH",
                            &path,
                            id,
                            "Parallel branches need distinct targets.",
                        );
                    }
                    if targets.len() < 2
                        || !nodes.iter().enumerate().any(|(j, join)| {
                            matches!(join.kind, NodeKind::Merge { .. })
                                && targets.iter().all(|&target| reaches(target, j))
                                // An unrelated second input cannot turn a
                                // single continuation into a fork's merge.
                                && graph.incoming[j].iter()
                                    .filter(|edge| reaches(i, edge.src))
                                    .count() >= 2
                        })
                    {
                        self.report.error(
                            "MISSING_MERGE",
                            &path,
                            id,
                            "At least two branches must reach a common merge.",
                        );
                    }
                }
                NodeKind::Merge {
                    mode, n, join_key, ..
                } if graph.incoming[i].len() < 2
                    || (*mode == MergeMode::NOf
                        && !(1..=graph.incoming[i].len()).contains(&(n.unwrap_or(0) as usize)))
                    || (*mode == MergeMode::JoinByKey
                        && join_key
                            .as_ref()
                            .is_none_or(|key| key.as_str().trim().is_empty())) =>
                {
                    self.report.error(
                        "INVALID_MERGE",
                        &path,
                        id,
                        "Merge needs two inputs and valid mode parameters.",
                    );
                }
                NodeKind::Switch { cases, .. }
                    if !distinct(
                        cases
                            .iter()
                            .map(|c| c.port.as_str())
                            .chain(["default", "error"]),
                    ) =>
                {
                    self.report.error(
                        "INVALID_CASE",
                        &path,
                        id,
                        "Switch ports must be distinct and cannot be default or error.",
                    );
                }
                _ => {}
            }
        }
    }
}

fn distinct<'a>(mut names: impl Iterator<Item = &'a str>) -> bool {
    let mut seen = BTreeSet::new();
    names.all(|name| !name.trim().is_empty() && name.chars().count() <= 64 && seen.insert(name))
}

fn routes_errors(node: &NodeSpec) -> bool {
    node.on_error
        .as_ref()
        .is_some_and(|policy| policy.strategy == OnErrorStrategy::Route)
}

fn continues_errors(node: &NodeSpec) -> bool {
    node.on_error
        .as_ref()
        .is_some_and(|policy| policy.strategy == OnErrorStrategy::Continue)
}

fn port(node: &NodeSpec, p: &str, has_branch_ports: bool) -> bool {
    if p == "error" && routes_errors(node) {
        return true;
    }
    match &node.kind {
        NodeKind::Branch { .. } => matches!(p, "true" | "false"),
        NodeKind::Switch { cases, .. } => p == "default" || cases.iter().any(|case| case.port == p),
        NodeKind::Approval { .. } => matches!(p, "approved" | "rejected" | "expired" | "error"),
        NodeKind::HoldUntil { .. } => matches!(p, "matched" | "timeout" | "error"),
        NodeKind::ForEach { .. } => matches!(p, "item" | "done" | "after_loop" | "out" | "error"),
        NodeKind::Parallel {
            branches: Some(names),
            ..
        } => names.iter().any(|b| b.name() == p),
        NodeKind::Parallel { branches: None, .. } => {
            (p == "out" && !has_branch_ports)
                || p.strip_prefix("branch_").is_some_and(|s| !s.is_empty())
        }
        NodeKind::StopAndError(_) => p == "out" && continues_errors(node),
        _ => matches!(p, "out" | "error"),
    }
}

fn clears_staleness(node: &NodeSpec, port: &str) -> bool {
    if port != "out" || continues_errors(node) {
        return false;
    }
    match &node.kind {
        NodeKind::Query { .. } | NodeKind::RefreshEntity { .. } => true,
        NodeKind::ConnectTool { .. } => node.side_effects == Some(SideEffects::None),
        NodeKind::HttpRequest { .. } => {
            matches!(node.side_effects, None | Some(SideEffects::None))
                && http_method(node).is_some_and(|method| {
                    method.eq_ignore_ascii_case("GET") || method.eq_ignore_ascii_case("HEAD")
                })
        }
        _ => false,
    }
}

fn reads_mutable_trigger(kind: &NodeKind, raw: &Value) -> bool {
    match kind {
        NodeKind::Branch { .. } => reads_condition(&raw["condition"]),
        NodeKind::Switch { .. } => {
            let selector = |v: &Value| {
                [
                    "condition",
                    "when",
                    "expression",
                    "expr",
                    "value",
                    "input",
                    "selector",
                    "on",
                ]
                .iter()
                .any(|&key| v.get(key).is_some_and(reads_condition))
            };
            selector(raw) || array(&raw["cases"]).iter().any(selector)
        }
        NodeKind::ConnectTool { .. } => reads_template(&raw["args"]),
        NodeKind::Approval { .. } => ["target", "subject", "amountCents", "currency", "input"]
            .iter()
            .any(|&key| reads_template(&raw[key])),
        _ => false,
    }
}

fn reads_condition(value: &Value) -> bool {
    if value.get("op").is_none() {
        return reads_template(value);
    }
    // Quantifier predicates resolve paths relative to their current element.
    value
        .get("path")
        .and_then(Value::as_str)
        .is_some_and(expr::mutable_trigger_path)
        || value.get("child").is_some_and(reads_condition)
        || array(&value["children"]).iter().any(reads_condition)
}

fn reads_template(value: &Value) -> bool {
    match value {
        Value::Object(map) => match map.get("$expr").and_then(Value::as_str) {
            Some(source) => expr::parse_expr(source).is_ok_and(|expr| expr.reads_mutable_trigger()),
            None => map.values().any(reads_template),
        },
        Value::Array(items) => items.iter().any(reads_template),
        _ => false,
    }
}

#[derive(Clone)]
struct Incoming<'a> {
    src: usize,
    port: &'a str,
}

struct Graph<'a> {
    out: Vec<Vec<(usize, &'a str)>>,
    incoming: Vec<Vec<Incoming<'a>>>,
}

impl<'a> Graph<'a> {
    fn build(
        scope: &Scope<'a>,
        index: &BTreeMap<&str, usize>,
        report: &mut ValidationReport,
    ) -> Self {
        let nodes = scope.nodes;
        let entry = nodes.len();
        let mut graph = Graph::new(entry);
        if let Some(edges) = scope.edges {
            if edges.len() > 400 {
                report.error(
                    "GRAPH_SIZE",
                    &scope.path,
                    None,
                    "Expected at most 400 edges.",
                );
                return graph;
            }
            let branched: BTreeSet<_> = edges
                .iter()
                .filter(|e| e.port.starts_with("branch_"))
                .map(|e| &e.from)
                .collect();
            let mut seen = BTreeSet::new();
            for (i, e) in edges.iter().enumerate() {
                let path = format!("{}edges[{i}]", scope.path.trim_end_matches("nodes"));
                let from = if e.from == scope.entry {
                    Some(entry)
                } else {
                    index.get(e.from.as_str()).copied()
                };
                let (Some(from), Some(&to)) = (from, index.get(e.to.as_str())) else {
                    report.error(
                        "INVALID_ENDPOINT",
                        &path,
                        None,
                        "Edge must connect its trigger or a node to a node.",
                    );
                    continue;
                };
                if !seen.insert((&e.from, &e.port, &e.to)) {
                    report.error("DUPLICATE_EDGE", &path, Some(&e.from), "Duplicate edge.");
                    continue;
                }
                let valid = if from == entry {
                    e.port == "out" || (scope.in_loop && e.port == "item")
                } else {
                    port(&nodes[from], &e.port, branched.contains(&e.from))
                };
                if !valid || !(1..=64).contains(&e.port.chars().count()) {
                    report.error(
                        "INVALID_PORT",
                        &path,
                        Some(&e.from),
                        "Unknown outgoing port.",
                    );
                }
                graph.add(from, to, &e.port);
            }
            // The first inline node is the implicit entry when a body declares
            // internal edges only.
            if scope.in_loop && entry > 0 && graph.out[entry].is_empty() {
                graph.add(entry, 0, "item");
            }
        } else {
            for i in 0..entry {
                graph.add(if i == 0 { entry } else { i - 1 }, i, "out");
            }
        }

        graph
    }

    fn check_error_policy(&self, scope: &Scope<'_>, i: usize, report: &mut ValidationReport) {
        let node = &scope.nodes[i];
        let Some(policy) = &node.on_error else { return };
        let path = format!("{}[{i}].onError", scope.path);
        let id = Some(node.id.as_str());
        match policy.strategy {
            OnErrorStrategy::Continue
                if matches!(
                    node.kind,
                    NodeKind::Branch { .. }
                        | NodeKind::Switch { .. }
                        | NodeKind::Approval { .. }
                        | NodeKind::Parallel { .. }
                        | NodeKind::HoldUntil { .. }
                ) =>
            {
                report.error(
                    "INVALID_ON_ERROR",
                    &path,
                    id,
                    "Cannot continue a routing node on error.",
                );
            }
            OnErrorStrategy::Route => {
                let mut targets = self.out[i]
                    .iter()
                    .filter_map(|&(to, port)| {
                        (port == "error").then_some(scope.nodes[to].id.as_str())
                    })
                    .peekable();
                if targets.peek().is_none() {
                    report.error(
                        "MISSING_ERROR_ROUTE",
                        &path,
                        id,
                        "Routing requires an outgoing error edge.",
                    );
                } else if let Some(route) = policy.extra.get("routeTo")
                    && targets.any(|to| route.as_str() != Some(to))
                {
                    report.error(
                        "INVALID_ERROR_ROUTE",
                        &path,
                        id,
                        "routeTo must match the error edge target.",
                    );
                }
            }
            _ => {}
        }
    }

    // Topological order omits cycles and their descendants. Check
    // reachability independently to avoid mislabeling reachable cycles.
    fn reachable(&self, entry: usize) -> Vec<bool> {
        let mut visited = vec![false; self.out.len()];
        let mut pending = vec![entry];
        while let Some(i) = pending.pop() {
            if !visited[i] {
                visited[i] = true;
                pending.extend(self.out[i].iter().map(|&(target, _)| target));
            }
        }
        visited
    }

    fn new(size: usize) -> Self {
        Self {
            out: vec![vec![]; size + 1],
            incoming: vec![vec![]; size + 1],
        }
    }
    fn add(&mut self, from: usize, to: usize, port: &'a str) {
        self.out[from].push((to, port));
        self.incoming[to].push(Incoming { src: from, port });
    }
    fn order(&self) -> Vec<usize> {
        let mut counts: Vec<_> = self.incoming.iter().map(Vec::len).collect();
        let mut ready: VecDeque<_> = (0..counts.len()).filter(|&i| counts[i] == 0).collect();
        let mut order = Vec::new();
        while let Some(i) = ready.pop_front() {
            order.push(i);
            for &(to, _) in &self.out[i] {
                counts[to] -= 1;
                if counts[to] == 0 {
                    ready.push_back(to);
                }
            }
        }
        order
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cycle_in_disconnected_component() {
        let mut graph = Graph::new(3);
        graph.add(3, 2, "out");
        graph.add(0, 1, "out");
        graph.add(1, 0, "out");
        assert_eq!(graph.order(), vec![3, 2]);
    }
}
