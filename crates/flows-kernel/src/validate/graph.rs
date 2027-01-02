use super::*;
use std::collections::VecDeque;

#[derive(Debug, Clone, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct CallerLoopContext {
    pub depth: usize,
    pub ambiguous_scope: bool,
    pub varying_trigger_paths: BTreeSet<Vec<String>>,
    pub nested_varying_trigger_paths: BTreeSet<Vec<String>>,
    pub literal_only_trigger_paths: BTreeSet<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct SubflowMemoKey {
    pin_key: String,
    depth: usize,
    caller_loop: Option<CallerLoopContext>,
}

#[derive(Debug, Default)]
pub(super) struct SubflowValidationMemo {
    expansions: usize,
    cache: BTreeMap<SubflowMemoKey, ValidationReport>,
}

pub(super) struct CheckContext<'a> {
    pub connect_profile_slug: &'a str,
    pub schemas: &'a BTreeMap<String, Value>,
    pub external_subflows: Option<&'a BTreeMap<String, Value>>,
    pub options: ValidateOptions,
    pub depth: usize,
    pub caller_loop: Option<&'a CallerLoopContext>,
}

pub(super) struct Checker<'a> {
    ids: BTreeSet<String>,
    connect_profile_slug: &'a str,
    schemas: &'a BTreeMap<String, Value>,
    external_subflows: Option<&'a BTreeMap<String, Value>>,
    options: ValidateOptions,
    depth: usize,
    caller_loop: Option<&'a CallerLoopContext>,
    memo: &'a mut SubflowValidationMemo,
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
    loop_depth: usize,
    ambiguous_scope: bool,
    excluded_loop_item_paths: BTreeSet<Vec<String>>,
    literal_only_loop_item_paths: BTreeSet<Vec<String>>,
    outer_independent_nested: bool,
}

#[derive(Default)]
struct InlineItemsAnalysis {
    excluded: BTreeSet<Vec<String>>,
    literal_only: BTreeSet<Vec<String>>,
}

fn collect_static_leaf_canon(
    value: &Value,
    prefix: &mut Vec<String>,
    depth: usize,
    out: &mut BTreeMap<Vec<String>, (String, bool, bool)>,
) {
    if depth > 12 {
        return;
    }
    match value {
        Value::Object(map) => {
            if map.len() == 1 && map.get("$expr").and_then(Value::as_str).is_some() {
                if let Ok(canon) = crate::canonical::canonicalize_json(value) {
                    out.insert(prefix.clone(), (canon, true, false));
                }
                return;
            }
            if map.contains_key("$expr") || map.contains_key("$secretRef") {
                return;
            }
            for (k, v) in map {
                prefix.push(k.clone());
                collect_static_leaf_canon(v, prefix, depth + 1, out);
                prefix.pop();
            }
        }
        _ => {
            let non_empty_lit = match value {
                Value::String(s) => !s.trim().is_empty(),
                Value::Number(_) | Value::Bool(_) => true,
                _ => false,
            };
            if let Ok(canon) = crate::canonical::canonicalize_json(value) {
                out.insert(prefix.clone(), (canon, false, non_empty_lit));
            }
        }
    }
}

struct InlineLeafStats {
    count: usize,
    uniq: BTreeSet<String>,
    has_expr: bool,
    has_literal: bool,
    all_non_empty_lit: bool,
}

fn analyze_inline_array_item_paths(items_val: Option<&Value>) -> InlineItemsAnalysis {
    let Some(Value::Array(items)) = items_val else {
        return InlineItemsAnalysis::default();
    };
    if items.is_empty() {
        return InlineItemsAnalysis::default();
    }
    let mut by_path: BTreeMap<Vec<String>, InlineLeafStats> = BTreeMap::new();
    for item in items {
        let mut leaves = BTreeMap::new();
        let mut prefix = Vec::new();
        collect_static_leaf_canon(item, &mut prefix, 0, &mut leaves);
        for (p, (canon, is_expr, non_empty_lit)) in leaves {
            let entry = by_path.entry(p).or_insert_with(|| InlineLeafStats {
                count: 0,
                uniq: BTreeSet::new(),
                has_expr: false,
                has_literal: false,
                all_non_empty_lit: true,
            });
            entry.count += 1;
            entry.uniq.insert(canon);
            if is_expr {
                entry.has_expr = true;
            } else {
                entry.has_literal = true;
                if !non_empty_lit {
                    entry.all_non_empty_lit = false;
                }
            }
        }
    }
    let elem_count = items.len();
    let mut out = InlineItemsAnalysis::default();
    for (p, stats) in by_path {
        if !stats.has_expr {
            out.literal_only.insert(p.clone());
        }
        let mixed = stats.has_expr && stats.has_literal;
        let missing = stats.count < elem_count;
        let duplicate = elem_count >= 2 && stats.uniq.len() < elem_count;
        let empty_lit = !stats.has_expr && !stats.all_non_empty_lit;
        if mixed || missing || duplicate || empty_lit {
            out.excluded.insert(p);
        }
    }
    out
}

fn items_outer_independent(items_val: Option<&Value>) -> bool {
    fn value_has_outer_dep(val: &Value, depth: usize) -> bool {
        if depth > 12 {
            return true;
        }
        match val {
            Value::Object(map) => {
                if let Some(src) = map.get("$expr").and_then(Value::as_str) {
                    return match expr::parse_expr(src) {
                        Ok(parsed) => {
                            expr::expr_uses_loop(&parsed) || !parsed.step_refs().is_empty()
                        }
                        Err(_) => true,
                    };
                }
                map.values().any(|v| value_has_outer_dep(v, depth + 1))
            }
            Value::Array(arr) => arr.iter().any(|v| value_has_outer_dep(v, depth + 1)),
            _ => false,
        }
    }
    match items_val {
        Some(v) => !value_has_outer_dep(v, 0),
        None => false,
    }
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
        ctx: CheckContext<'a>,
        memo: &'a mut SubflowValidationMemo,
        report: &'a mut ValidationReport,
    ) -> Self {
        Self {
            ids: BTreeSet::from([trigger.to_owned()]),
            connect_profile_slug: ctx.connect_profile_slug,
            schemas: ctx.schemas,
            external_subflows: ctx.external_subflows,
            options: ctx.options,
            depth: ctx.depth,
            caller_loop: ctx.caller_loop,
            memo,
            report,
        }
    }

    fn merge_child_report(&mut self, child: &ValidationReport, path: &str) {
        const MAX_REPORT_ISSUES: usize = 200;
        self.report.valid &= child.valid;
        for issue in &child.errors {
            if self.report.errors.len() >= MAX_REPORT_ISSUES {
                break;
            }
            let mut cloned = issue.clone();
            cloned.path = format!("{path}.{}", cloned.path);
            self.report.errors.push(cloned);
        }
        for issue in &child.warnings {
            if self.report.warnings.len() >= MAX_REPORT_ISSUES {
                break;
            }
            let mut cloned = issue.clone();
            cloned.path = format!("{path}.{}", cloned.path);
            self.report.warnings.push(cloned);
        }
    }

    fn subflow(
        &mut self,
        raw: &Value,
        path: &str,
        id: &str,
        child_caller_loop: Option<&CallerLoopContext>,
        external_pin: Option<&str>,
    ) {
        let is_external = external_pin.is_some();
        if self.depth >= MAX_SUBFLOW_DEPTH {
            self.report.error(
                "SUBFLOW_DEPTH",
                path,
                Some(id),
                if is_external {
                    "External subflow nesting limit exceeded."
                } else {
                    "Embedded subflow nesting limit exceeded."
                },
            );
            return;
        }
        if !self.options.allow_legacy_http
            && let Some(child_profile) = raw
                .pointer("/tenant/connectProfileSlug")
                .and_then(Value::as_str)
            && child_profile != self.connect_profile_slug
        {
            self.report.error(
                "TENANT_MISMATCH",
                &format!("{path}.tenant.connectProfileSlug"),
                Some(id),
                if is_external {
                    "External subflow connectProfileSlug must match the parent flow."
                } else {
                    "Embedded subflow connectProfileSlug must match the parent flow."
                },
            );
        }
        let memo_key = external_pin.map(|pin| SubflowMemoKey {
            pin_key: pin.to_owned(),
            depth: self.depth + 1,
            caller_loop: child_caller_loop.cloned(),
        });
        if let Some(ref key) = memo_key
            && let Some(cached) = self.memo.cache.get(key).cloned()
        {
            self.merge_child_report(&cached, path);
            return;
        }
        if !self.options.allow_legacy_http && self.memo.expansions >= MAX_SUBFLOW_EXPANSIONS {
            self.report.error(
                "SUBFLOW_DEPTH",
                path,
                Some(id),
                "Subflow validation expansion limit exceeded.",
            );
            return;
        }
        self.memo.expansions += 1;
        let child_options = if is_external {
            ValidateOptions {
                allow_legacy_patterns: true,
                allow_legacy_approvals: true,
                ..self.options
            }
        } else {
            self.options
        };
        let child = validate_definition(
            raw,
            CheckContext {
                connect_profile_slug: self.connect_profile_slug,
                schemas: self.schemas,
                external_subflows: self.external_subflows,
                options: child_options,
                depth: self.depth + 1,
                caller_loop: child_caller_loop,
            },
            is_external,
            self.memo,
        );
        self.merge_child_report(&child, path);
        if let Some(key) = memo_key {
            self.memo.cache.insert(key, child);
        }
    }

    fn check_subflow_node(
        &mut self,
        extra: &Config,
        path: &str,
        id: &str,
        child_caller_loop: Option<&CallerLoopContext>,
    ) {
        if let Some(definition) = extra.get("definition") {
            self.subflow(
                definition,
                &format!("{path}.definition"),
                id,
                child_caller_loop,
                None,
            );
        } else if !self.options.allow_legacy_http
            && let Some(ext) = self.external_subflows
        {
            let version = extra
                .get("flowVersionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|v| !v.is_empty());
            let slug = extra
                .get("flowSlug")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    extra
                        .get("slug")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                });
            let (Some(slug), Some(version)) = (slug, version) else {
                self.report.error(
                    "INVALID_SUBFLOW",
                    path,
                    Some(id),
                    "External subflow requires flowSlug and flowVersionId.",
                );
                return;
            };
            let pin = format!("{slug}:{version}");
            let Some(snapshot) = ext.get(&pin).filter(|v| v.is_object()) else {
                self.report.error(
                    "SUBFLOW_NOT_FOUND",
                    path,
                    Some(id),
                    "Referenced subflow snapshot was not found.",
                );
                return;
            };
            self.subflow(
                snapshot,
                &format!("{path}.subflow"),
                id,
                child_caller_loop,
                Some(&pin),
            );
        }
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
            loop_depth: 0,
            ambiguous_scope: false,
            excluded_loop_item_paths: BTreeSet::new(),
            literal_only_loop_item_paths: BTreeSet::new(),
            outer_independent_nested: false,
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
            node_config(
                node,
                self.connect_profile_slug,
                &path,
                self.schemas,
                self.options,
                self.report,
            );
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
        let mut guaranteed_loops = vec![BTreeSet::new(); entry + 1];
        let mut possible_loops = vec![BTreeSet::new(); entry + 1];
        let mut loop_excluded = vec![scope.excluded_loop_item_paths.clone(); entry + 1];
        let mut loop_literal_only = vec![scope.literal_only_loop_item_paths.clone(); entry + 1];
        let mut loop_outer_independent = vec![scope.outer_independent_nested; entry + 1];
        let mut stale = vec![false; entry + 1];
        stale[entry] = scope.stale;
        let mut validated_subflows = BTreeSet::new();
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
            guaranteed_loops[i] = incoming
                .clone()
                .map(|edge| {
                    let src = edge.src;
                    let mut bindings = guaranteed_loops[src].clone();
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
            possible_loops[i] = incoming
                .clone()
                .map(|edge| {
                    let src = edge.src;
                    let mut bindings = possible_loops[src].clone();
                    if edge.port == "item"
                        && src != entry
                        && matches!(nodes[src].kind, NodeKind::ForEach { .. })
                    {
                        bindings.insert(src);
                    }
                    bindings
                })
                .fold(BTreeSet::new(), |mut acc, next| {
                    acc.extend(next);
                    acc
                });
            loop_excluded[i] = incoming
                .clone()
                .map(|edge| {
                    if edge.port == "item"
                        && edge.src != entry
                        && let NodeKind::ForEach { extra, .. } = &nodes[edge.src].kind
                    {
                        analyze_inline_array_item_paths(extra.get("items")).excluded
                    } else {
                        loop_excluded[edge.src].clone()
                    }
                })
                .fold(BTreeSet::new(), |mut acc, next| {
                    acc.extend(next);
                    acc
                });
            loop_literal_only[i] = incoming
                .clone()
                .map(|edge| {
                    if edge.port == "item"
                        && edge.src != entry
                        && let NodeKind::ForEach { extra, .. } = &nodes[edge.src].kind
                    {
                        analyze_inline_array_item_paths(extra.get("items")).literal_only
                    } else {
                        loop_literal_only[edge.src].clone()
                    }
                })
                .fold(BTreeSet::new(), |mut acc, next| {
                    acc.extend(next);
                    acc
                });
            loop_outer_independent[i] = incoming.clone().any(|edge| {
                if edge.port == "item"
                    && edge.src != entry
                    && let NodeKind::ForEach { extra, .. } = &nodes[edge.src].kind
                {
                    let src_depth = scope.loop_depth
                        + possible_loops[edge.src].len()
                        + usize::from(self.caller_loop.is_some());
                    (src_depth >= 1 && items_outer_independent(extra.get("items")))
                        || loop_outer_independent[edge.src]
                } else {
                    loop_outer_independent[edge.src]
                }
            });

            let node = &nodes[i];
            let raw = &scope.raw_nodes[i];
            let path = format!("{}[{i}]", scope.path);
            let guaranteed_loop_depth = scope.loop_depth + guaranteed_loops[i].len();
            let local_loop_depth = scope.loop_depth + possible_loops[i].len();
            let ambiguous_local = scope.ambiguous_scope || possible_loops[i] != guaranteed_loops[i];
            let total_ambiguous =
                ambiguous_local || self.caller_loop.is_some_and(|c| c.ambiguous_scope);
            expressions(
                raw,
                &path,
                &node.id,
                &upstream[i],
                guaranteed_loop_depth > 0,
                Some(&node.kind),
                self.report,
            );
            if let Some(subject) = loop_scoped_write_subject(node, self.options)
                && needs_idempotency_key(node)
                && let Some(ExprOrString::Expr(key)) = &node.idempotency_key
                && let Ok(parsed) = expr::parse_expr(&key.source)
            {
                let empty_lit = BTreeSet::new();
                let caller_lit = self
                    .caller_loop
                    .map_or(&empty_lit, |c| &c.literal_only_trigger_paths);
                if parsed.is_statically_non_string()
                    || !parsed
                        .guarantees_dynamic_identity_excluding(&loop_literal_only[i], caller_lit)
                {
                    self.report.error(
                        "INVALID_IDEMPOTENCY_KEY",
                        &format!("{path}.idempotencyKey"),
                        Some(&node.id),
                        "idempotencyKey must evaluate to a non-empty string with dynamic identity (such as concat(trigger.event_id, ':', loop.index)).",
                    );
                } else if total_ambiguous {
                    self.report.error(
                        "AMBIGUOUS_LOOP_SCOPE",
                        &format!("{path}.idempotencyKey"),
                        Some(&node.id),
                        &format!("{subject} cannot be shared across both loop-item and post-loop/non-loop paths; split into separate nodes."),
                    );
                } else if let Some(caller) = self.caller_loop {
                    let caller_paths = if caller.depth >= 2 {
                        &caller.nested_varying_trigger_paths
                    } else {
                        &caller.varying_trigger_paths
                    };
                    if local_loop_depth == 0 {
                        if !parsed.guarantees_trigger_paths(caller_paths) {
                            let (code, msg) = if caller.depth >= 2 {
                                (
                                    "NESTED_LOOP_IDEMPOTENCY_KEY",
                                    format!(
                                        "{subject} in a subflow invoked from nested loops must include a per-item trigger input bound by the caller (such as concat(trigger.itemId, ':', 'write'))."
                                    ),
                                )
                            } else {
                                (
                                    "LOOP_INVARIANT_IDEMPOTENCY_KEY",
                                    format!(
                                        "{subject} in a subflow invoked inside a loop must include a loop-varying trigger input bound by the caller (such as concat(trigger.itemId, ':', 'write'))."
                                    ),
                                )
                            };
                            self.report.error(
                                code,
                                &format!("{path}.idempotencyKey"),
                                Some(&node.id),
                                &msg,
                            );
                        }
                    } else {
                        let has_unique_inner = !loop_outer_independent[i]
                            && parsed.guarantees_loop_identity_excluding(true, &loop_excluded[i]);
                        let has_outer_and_inner = local_loop_depth == 1
                            && parsed.guarantees_trigger_paths(caller_paths)
                            && parsed.guarantees_loop_identity_excluding(false, &loop_excluded[i]);
                        if !has_unique_inner && !has_outer_and_inner {
                            self.report.error(
                                "NESTED_LOOP_IDEMPOTENCY_KEY",
                                &format!("{path}.idempotencyKey"),
                                Some(&node.id),
                                &format!("{subject} inside nested loop/subflow scopes must include a globally unique per-item field (such as concat(trigger.event_id, ':', loop.item.id)) or both a caller loop-varying input and loop.index."),
                            );
                        }
                    }
                } else if local_loop_depth == 1 {
                    if !parsed.guarantees_loop_identity_excluding(false, &loop_excluded[i]) {
                        self.report.error(
                            "LOOP_INVARIANT_IDEMPOTENCY_KEY",
                            &format!("{path}.idempotencyKey"),
                            Some(&node.id),
                            &format!("{subject} inside a for_each loop must include per-item identity (such as concat(trigger.event_id, ':', loop.item.id) or concat(trigger.event_id, ':', loop.index)) in idempotencyKey."),
                        );
                    }
                } else if local_loop_depth >= 2
                    && (loop_outer_independent[i]
                        || !parsed.guarantees_loop_identity_excluding(true, &loop_excluded[i]))
                {
                    self.report.error(
                        "NESTED_LOOP_IDEMPOTENCY_KEY",
                        &format!("{path}.idempotencyKey"),
                        Some(&node.id),
                        &format!("{subject} inside nested for_each loops must include a globally unique per-item field (such as concat(trigger.event_id, ':', loop.item.id)) because inner loop.index resets per outer iteration."),
                    );
                }
            }
            if stale[i] && reads_mutable_trigger(&node.kind, raw) {
                self.report.stale(&path, &node.id);
            }
            match &node.kind {
                NodeKind::Wait(_) | NodeKind::HoldUntil { .. } | NodeKind::Approval { .. } => {
                    stale[i] = true
                }
                NodeKind::Subflow(extra) => {
                    validated_subflows.insert(i);
                    let child_caller = extract_subflow_caller_loop(
                        raw.get("input"),
                        local_loop_depth,
                        total_ambiguous,
                        self.caller_loop,
                        &loop_excluded[i],
                        &loop_literal_only[i],
                        loop_outer_independent[i],
                    );
                    self.check_subflow_node(extra, &path, &node.id, child_caller.as_ref());
                }
                NodeKind::ForEach {
                    body: Some(body),
                    extra,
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
                    let analysis = analyze_inline_array_item_paths(extra.get("items"));
                    let outer_depth = local_loop_depth + usize::from(self.caller_loop.is_some());
                    let outer_independent_nested = loop_outer_independent[i]
                        || (outer_depth >= 1 && items_outer_independent(extra.get("items")));
                    self.scope(Scope {
                        entry: &node.id,
                        nodes: children,
                        edges,
                        raw_nodes,
                        path: format!("{path}.{suffix}"),
                        provenance,
                        stale: stale[i],
                        loop_depth: local_loop_depth + 1,
                        ambiguous_scope: ambiguous_local,
                        excluded_loop_item_paths: analysis.excluded,
                        literal_only_loop_item_paths: analysis.literal_only,
                        outer_independent_nested,
                    });
                }
                _ => {}
            }
        }
        for (i, node) in nodes.iter().enumerate() {
            if !validated_subflows.contains(&i)
                && let NodeKind::Subflow(extra) = &node.kind
            {
                self.check_subflow_node(extra, &format!("{}[{i}]", scope.path), &node.id, None);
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
                                && graph.incoming[j]
                                    .iter()
                                    .filter(|edge| reaches(i, edge.src))
                                    .count()
                                    >= 2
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
                    e.port == "out" || (scope.loop_depth > 0 && e.port == "item")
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
            if scope.loop_depth > 0 && entry > 0 && graph.out[entry].is_empty() {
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

fn extract_subflow_caller_loop(
    input: Option<&Value>,
    local_loop_depth: usize,
    total_ambiguous: bool,
    caller_loop: Option<&CallerLoopContext>,
    local_excluded: &BTreeSet<Vec<String>>,
    local_literal_only: &BTreeSet<Vec<String>>,
    local_outer_independent: bool,
) -> Option<CallerLoopContext> {
    let total_depth = local_loop_depth + caller_loop.map_or(0, |c| c.depth);
    if total_depth == 0 && !total_ambiguous {
        return None;
    }
    struct SubflowInputWalker<'a> {
        local_loop_depth: usize,
        caller_loop: Option<&'a CallerLoopContext>,
        local_excluded: &'a BTreeSet<Vec<String>>,
        local_literal_only: &'a BTreeSet<Vec<String>>,
        local_outer_independent: bool,
        varying: BTreeSet<Vec<String>>,
        nested_varying: BTreeSet<Vec<String>>,
        literal_only_triggers: BTreeSet<Vec<String>>,
    }

    impl SubflowInputWalker<'_> {
        fn walk(&mut self, value: &Value, prefix: &mut Vec<String>, depth: usize) {
            if depth > 8 {
                return;
            }
            let Some(map) = value.as_object() else {
                if !prefix.is_empty() {
                    self.literal_only_triggers.insert(prefix.clone());
                }
                return;
            };
            if map.len() == 1
                && let Some(src) = map.get("$expr").and_then(Value::as_str)
                && let Ok(parsed) = expr::parse_expr(src)
            {
                let empty_lit = BTreeSet::new();
                let caller_lit = self
                    .caller_loop
                    .map_or(&empty_lit, |c| &c.literal_only_trigger_paths);
                let caller_paths_1 = self.caller_loop.map(|c| {
                    if c.depth >= 2 {
                        &c.nested_varying_trigger_paths
                    } else {
                        &c.varying_trigger_paths
                    }
                });
                let unique_local = !self.local_outer_independent
                    && parsed.guarantees_loop_identity_excluding(true, self.local_excluded);
                let local_any =
                    parsed.guarantees_loop_identity_excluding(false, self.local_excluded);
                let varies_depth1 = match (self.local_loop_depth, caller_paths_1) {
                    (0, Some(paths)) => parsed.guarantees_trigger_paths(paths),
                    (0, None) => false,
                    (1, None) => local_any,
                    (_, None) => unique_local,
                    (1, Some(paths)) => {
                        unique_local || (parsed.guarantees_trigger_paths(paths) && local_any)
                    }
                    (_, Some(_)) => unique_local,
                };
                let varies_nested = match (self.local_loop_depth, caller_paths_1) {
                    (0, Some(paths)) => parsed.guarantees_trigger_paths(paths),
                    (0, None) => false,
                    (_, None) => unique_local,
                    (1, Some(paths)) => {
                        unique_local || (parsed.guarantees_trigger_paths(paths) && local_any)
                    }
                    (_, Some(_)) => unique_local,
                };
                if varies_depth1 {
                    self.varying.insert(prefix.clone());
                }
                if varies_nested {
                    self.nested_varying.insert(prefix.clone());
                }
                if !prefix.is_empty()
                    && !parsed
                        .guarantees_dynamic_identity_excluding(self.local_literal_only, caller_lit)
                {
                    self.literal_only_triggers.insert(prefix.clone());
                }
                if self.local_loop_depth == 0
                    && let Some(paths) = caller_paths_1
                {
                    for tail in parsed.forwarded_trigger_descendants(paths) {
                        let mut dest = prefix.clone();
                        dest.extend(tail);
                        self.varying.insert(dest.clone());
                        self.nested_varying.insert(dest);
                    }
                }
                return;
            }
            if map.contains_key("$expr") || map.contains_key("$secretRef") {
                return;
            }
            for (key, child) in map {
                prefix.push(key.clone());
                self.walk(child, prefix, depth + 1);
                prefix.pop();
            }
        }
    }

    let mut walker = SubflowInputWalker {
        local_loop_depth,
        caller_loop,
        local_excluded,
        local_literal_only,
        local_outer_independent,
        varying: BTreeSet::new(),
        nested_varying: BTreeSet::new(),
        literal_only_triggers: BTreeSet::new(),
    };
    if let Some(raw_input) = input {
        let mut prefix = Vec::new();
        walker.walk(raw_input, &mut prefix, 0);
    }

    Some(CallerLoopContext {
        depth: total_depth,
        ambiguous_scope: total_ambiguous,
        varying_trigger_paths: walker.varying,
        nested_varying_trigger_paths: walker.nested_varying,
        literal_only_trigger_paths: walker.literal_only_triggers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn cycle_in_disconnected_component() {
        let mut graph = Graph::new(3);
        graph.add(3, 2, "out");
        graph.add(0, 1, "out");
        graph.add(1, 0, "out");
        assert_eq!(graph.order(), vec![3, 2]);
    }

    #[test]
    fn loop_idempotency_rejects_coalesce_invariant_mixed_scope_numeric_and_invariant_subflow() {
        let base_envelope = |nodes: Value, edges: Value| {
            json!({
                "schema": "archway.flows.definition.v1",
                "slug": "loop-guards",
                "title": "Loop Guards",
                "tenant": { "connectProfileSlug": "primary" },
                "trigger": { "id": "start", "type": "manual" },
                "nodes": nodes,
                "edges": edges
            })
        };

        // 1. coalesce(trigger.id, loop.item.id) rejected in loop
        let coalesce_bad = base_envelope(
            json!([
                {
                    "id": "each",
                    "type": "for_each",
                    "items": { "$expr": "trigger.items" },
                    "body": [{
                        "id": "post_item",
                        "type": "http_request",
                        "method": "POST",
                        "url": "https://api.example.test/items",
                        "sideEffects": "non_idempotent",
                        "idempotencyKey": { "$expr": "coalesce(trigger.id, loop.item.id)" }
                    }]
                }
            ]),
            json!([{ "from": "start", "port": "out", "to": "each" }]),
        );
        let r1 = validate_flow_value(&coalesce_bad);
        assert!(
            r1.errors
                .iter()
                .any(|e| e.code == "LOOP_INVARIANT_IDEMPOTENCY_KEY"),
            "{:?}",
            r1.errors
        );

        // 2. Statically numeric loop.index rejected
        let numeric_bad = base_envelope(
            json!([
                {
                    "id": "each",
                    "type": "for_each",
                    "items": { "$expr": "trigger.items" },
                    "body": [{
                        "id": "post_item",
                        "type": "http_request",
                        "method": "POST",
                        "url": "https://api.example.test/items",
                        "sideEffects": "non_idempotent",
                        "idempotencyKey": { "$expr": "loop.index" }
                    }]
                }
            ]),
            json!([{ "from": "start", "port": "out", "to": "each" }]),
        );
        let r2 = validate_flow_value(&numeric_bad);
        assert!(
            r2.errors
                .iter()
                .any(|e| e.code == "INVALID_IDEMPOTENCY_KEY"),
            "{:?}",
            r2.errors
        );

        // 3. Mixed item + after_loop edges rejected with AMBIGUOUS_LOOP_SCOPE
        let mixed_bad = base_envelope(
            json!([
                { "id": "each", "type": "for_each", "items": { "$expr": "trigger.items" } },
                {
                    "id": "post_shared",
                    "type": "http_request",
                    "method": "POST",
                    "url": "https://api.example.test/items",
                    "sideEffects": "non_idempotent",
                    "idempotencyKey": { "$expr": "trigger.id" }
                }
            ]),
            json!([
                { "from": "start", "port": "out", "to": "each" },
                { "from": "each", "port": "item", "to": "post_shared" },
                { "from": "each", "port": "after_loop", "to": "post_shared" }
            ]),
        );
        let r3 = validate_flow_value(&mixed_bad);
        assert!(
            r3.errors.iter().any(|e| e.code == "AMBIGUOUS_LOOP_SCOPE"),
            "{:?}",
            r3.errors
        );

        // 4. Embedded subflow inside loop with invariant input rejected, varying input accepted
        let child_def = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "child-write",
            "title": "Child Write",
            "tenant": { "connectProfileSlug": "primary" },
            "trigger": { "id": "c_start", "type": "subflow" },
            "nodes": [{
                "id": "c_post",
                "type": "http_request",
                "method": "POST",
                "url": "https://api.example.test/items",
                "sideEffects": "non_idempotent",
                "idempotencyKey": { "$expr": "concat('sub:', trigger.itemId)" }
            }],
            "edges": [{ "from": "c_start", "port": "out", "to": "c_post" }]
        });
        let sub_bad = base_envelope(
            json!([{
                "id": "each",
                "type": "for_each",
                "items": { "$expr": "trigger.items" },
                "body": [{
                    "id": "call_child",
                    "type": "subflow",
                    "flowSlug": "child-write",
                    "flowVersionId": "v1",
                    "input": { "itemId": { "$expr": "trigger.id" } },
                    "definition": child_def
                }]
            }]),
            json!([{ "from": "start", "port": "out", "to": "each" }]),
        );
        let r4 = validate_flow_value(&sub_bad);
        assert!(
            r4.errors
                .iter()
                .any(|e| e.code == "LOOP_INVARIANT_IDEMPOTENCY_KEY"),
            "{:?}",
            r4.errors
        );

        let sub_ok = base_envelope(
            json!([{
                "id": "each",
                "type": "for_each",
                "items": { "$expr": "trigger.items" },
                "body": [{
                    "id": "call_child",
                    "type": "subflow",
                    "flowSlug": "child-write",
                    "flowVersionId": "v1",
                    "input": { "itemId": { "$expr": "loop.item.id" } },
                    "definition": child_def
                }]
            }]),
            json!([{ "from": "start", "port": "out", "to": "each" }]),
        );
        let r5 = validate_flow_value(&sub_ok);
        assert!(r5.valid, "{:?}", r5.errors);

        // 5. Arbitrary in-loop transform step (constant or copied inner loop.index) cannot satisfy loop identity
        let const_step_loop = base_envelope(
            json!([{
                "id": "each",
                "type": "for_each",
                "items": { "$expr": "trigger.items" },
                "body": [
                    { "id": "pack", "type": "transform", "output": { "k": "const" } },
                    {
                        "id": "post_item",
                        "type": "http_request",
                        "method": "POST",
                        "url": "https://api.example.test/items",
                        "sideEffects": "non_idempotent",
                        "idempotencyKey": { "$expr": "concat(trigger.id, ':', steps.pack.output.k)" }
                    }
                ]
            }]),
            json!([{ "from": "start", "port": "out", "to": "each" }]),
        );
        let r6 = validate_flow_value(&const_step_loop);
        assert!(
            r6.errors
                .iter()
                .any(|e| e.code == "LOOP_INVARIANT_IDEMPOTENCY_KEY"),
            "{:?}",
            r6.errors
        );

        let nested_step_idx = base_envelope(
            json!([{
                "id": "outer",
                "type": "for_each",
                "items": { "$expr": "trigger.orders" },
                "body": [{
                    "id": "inner",
                    "type": "for_each",
                    "items": { "$expr": "loop.item.lines" },
                    "body": [
                        { "id": "pack", "type": "transform", "output": { "idx": { "$expr": "loop.index" } } },
                        {
                            "id": "post_line",
                            "type": "http_request",
                            "method": "POST",
                            "url": "https://api.example.test/lines",
                            "sideEffects": "non_idempotent",
                            "idempotencyKey": { "$expr": "concat(trigger.id, ':', steps.pack.output.idx)" }
                        }
                    ]
                }]
            }]),
            json!([{ "from": "start", "port": "out", "to": "outer" }]),
        );
        let r7 = validate_flow_value(&nested_step_idx);
        assert!(
            r7.errors
                .iter()
                .any(|e| e.code == "NESTED_LOOP_IDEMPOTENCY_KEY"),
            "{:?}",
            r7.errors
        );

        // 6. coalesce(loop.index, loop.item.id) rejected as statically non-string
        let coal_num = base_envelope(
            json!([{
                "id": "each",
                "type": "for_each",
                "items": { "$expr": "trigger.items" },
                "body": [{
                    "id": "post_item",
                    "type": "http_request",
                    "method": "POST",
                    "url": "https://api.example.test/items",
                    "sideEffects": "non_idempotent",
                    "idempotencyKey": { "$expr": "coalesce(loop.index, loop.item.id)" }
                }]
            }]),
            json!([{ "from": "start", "port": "out", "to": "each" }]),
        );
        let r8 = validate_flow_value(&coal_num);
        assert!(
            r8.errors
                .iter()
                .any(|e| e.code == "INVALID_IDEMPOTENCY_KEY"),
            "{:?}",
            r8.errors
        );

        // 7. External subflow validated with caller loop context
        let ext_parent = |input_expr: &str| {
            base_envelope(
                json!([{
                    "id": "each",
                    "type": "for_each",
                    "items": { "$expr": "trigger.items" },
                    "body": [{
                        "id": "call_child",
                        "type": "subflow",
                        "flowSlug": "child-write",
                        "flowVersionId": "v1",
                        "input": { "itemId": { "$expr": input_expr } }
                    }]
                }]),
                json!([{ "from": "start", "port": "out", "to": "each" }]),
            )
        };
        let mut ext_map = BTreeMap::new();
        ext_map.insert("child-write:v1".into(), child_def.clone());
        let r9 = validate_flow_with_schemas_and_subflows_opts(
            &ext_parent("trigger.id"),
            &BTreeMap::new(),
            &ext_map,
            ValidateOptions::default(),
        );
        assert!(
            r9.errors
                .iter()
                .any(|e| e.code == "LOOP_INVARIANT_IDEMPOTENCY_KEY"),
            "{:?}",
            r9.errors
        );
        let r10 = validate_flow_with_schemas_and_subflows_opts(
            &ext_parent("loop.item.id"),
            &BTreeMap::new(),
            &ext_map,
            ValidateOptions::default(),
        );
        assert!(r10.valid, "{:?}", r10.errors);
        let r11 = validate_flow_with_schemas_and_subflows_opts(
            &ext_parent("loop.item.id"),
            &BTreeMap::new(),
            &BTreeMap::new(),
            ValidateOptions::default(),
        );
        assert!(
            r11.errors.iter().any(|e| e.code == "SUBFLOW_NOT_FOUND"),
            "{:?}",
            r11.errors
        );

        // 8. Non-identity expressions outside loops and explicit null idempotencyKey rejected
        for bad_expr in [
            "coalesce('fixed', trigger.id)",
            "str(len(trigger.items))",
            "concat('key:', int(trigger.count))",
        ] {
            let bad = base_envelope(
                json!([{
                    "id": "post_bad",
                    "type": "http_request",
                    "method": "POST",
                    "url": "https://api.example.test/items",
                    "sideEffects": "non_idempotent",
                    "idempotencyKey": { "$expr": bad_expr }
                }]),
                json!([{ "from": "start", "port": "out", "to": "post_bad" }]),
            );
            let rep = validate_flow_value(&bad);
            assert!(
                rep.errors
                    .iter()
                    .any(|e| e.code == "INVALID_IDEMPOTENCY_KEY"),
                "{bad_expr}: {:?}",
                rep.errors
            );
        }
        let good_mixed = base_envelope(
            json!([{
                "id": "post_ok",
                "type": "http_request",
                "method": "POST",
                "url": "https://api.example.test/items",
                "sideEffects": "non_idempotent",
                "idempotencyKey": { "$expr": "concat(trigger.id, ':', len(trigger.items))" }
            }]),
            json!([{ "from": "start", "port": "out", "to": "post_ok" }]),
        );
        assert!(validate_flow_value(&good_mixed).valid);

        let null_get_key = base_envelope(
            json!([{
                "id": "get_null_key",
                "type": "http_request",
                "method": "GET",
                "url": "https://api.example.test/items",
                "sideEffects": "none",
                "idempotencyKey": null
            }]),
            json!([{ "from": "start", "port": "out", "to": "get_null_key" }]),
        );
        let null_rep = validate_flow_value(&null_get_key);
        assert!(
            null_rep
                .errors
                .iter()
                .any(|e| e.code == "INVALID_IDEMPOTENCY_KEY"),
            "{:?}",
            null_rep.errors
        );

        // 9. 4-level x 10-fanout external subflow diamond is memoized and bounded
        let make_level = |slug: &str, child_slug: Option<&str>| {
            let mut nodes = Vec::new();
            let mut edges = Vec::new();
            if let Some(target) = child_slug {
                for idx in 0..10 {
                    let id = format!("c_{idx}");
                    nodes.push(json!({
                        "id": id,
                        "type": "subflow",
                        "flowSlug": target,
                        "flowVersionId": "v1"
                    }));
                    edges.push(json!({ "from": "start", "port": "out", "to": format!("c_{idx}") }));
                }
            } else {
                nodes.push(json!({ "id": "leaf", "type": "noop" }));
                edges.push(json!({ "from": "start", "port": "out", "to": "leaf" }));
            }
            json!({
                "schema": "archway.flows.definition.v1",
                "slug": slug,
                "title": slug,
                "tenant": { "connectProfileSlug": "primary" },
                "trigger": { "id": "start", "type": "subflow" },
                "nodes": nodes,
                "edges": edges
            })
        };
        let mut diamond_ext = BTreeMap::new();
        diamond_ext.insert("lvl-4:v1".into(), make_level("lvl-4", None));
        diamond_ext.insert("lvl-3:v1".into(), make_level("lvl-3", Some("lvl-4")));
        diamond_ext.insert("lvl-2:v1".into(), make_level("lvl-2", Some("lvl-3")));
        diamond_ext.insert("lvl-1:v1".into(), make_level("lvl-1", Some("lvl-2")));
        let root_diamond = make_level("lvl-0", Some("lvl-1"));
        let mut memo = SubflowValidationMemo::default();
        let diamond_rep = validate_definition(
            &root_diamond,
            CheckContext {
                connect_profile_slug: "primary",
                schemas: &BTreeMap::new(),
                external_subflows: Some(&diamond_ext),
                options: ValidateOptions::default(),
                depth: 0,
                caller_loop: None,
            },
            false,
            &mut memo,
        );
        assert!(diamond_rep.valid, "{:?}", diamond_rep.errors);
        assert!(
            memo.expansions <= 5,
            "expected memoized expansions <= 5, got {}",
            memo.expansions
        );

        // 10. 65 sequential embedded subflows pass under allow_legacy_http replay, fail under strict
        let leaf_embedded = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "tiny-leaf",
            "title": "Tiny Leaf",
            "tenant": { "connectProfileSlug": "primary" },
            "trigger": { "id": "c_start", "type": "subflow" },
            "nodes": [{ "id": "done", "type": "noop" }],
            "edges": [{ "from": "c_start", "port": "out", "to": "done" }]
        });
        let seq_nodes: Vec<Value> = (0..65)
            .map(|idx| {
                json!({
                    "id": format!("sub_{idx}"),
                    "type": "subflow",
                    "flowVersionId": "v1",
                    "definition": leaf_embedded
                })
            })
            .collect();
        let mut seq_edges = vec![json!({ "from": "start", "port": "out", "to": "sub_0" })];
        for idx in 1..65 {
            seq_edges.push(json!({
                "from": format!("sub_{}", idx - 1),
                "port": "out",
                "to": format!("sub_{idx}")
            }));
        }
        let seq_65 = base_envelope(Value::Array(seq_nodes), Value::Array(seq_edges));
        let legacy_65 = validate_flow_with_schemas_opts(
            &seq_65,
            &BTreeMap::new(),
            ValidateOptions {
                allow_legacy_http: true,
                ..ValidateOptions::default()
            },
        );
        assert!(legacy_65.valid, "{:?}", legacy_65.errors);
        let strict_65 = validate_flow_value(&seq_65);
        assert!(
            strict_65.errors.iter().any(|e| e.code == "SUBFLOW_DEPTH"),
            "{:?}",
            strict_65.errors
        );

        // 11. Static descendant forwarding (trigger.order and coalesce(trigger.order, trigger.backup)) + conflicting Idempotency-Key header rejection
        let leaf_order = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "leaf-order",
            "title": "Leaf Order",
            "tenant": { "connectProfileSlug": "primary" },
            "trigger": { "id": "l_start", "type": "subflow" },
            "nodes": [{
                "id": "l_post",
                "type": "http_request",
                "method": "POST",
                "url": "https://api.example.com/orders",
                "sideEffects": "non_idempotent",
                "idempotencyKey": { "$expr": "concat('ord:', trigger.order.id)" }
            }],
            "edges": [{ "from": "l_start", "port": "out", "to": "l_post" }]
        });
        let mid_fwd = |expr_src: &str| {
            json!({
                "schema": "archway.flows.definition.v1",
                "slug": "mid-fwd",
                "title": "Mid Forward",
                "tenant": { "connectProfileSlug": "primary" },
                "trigger": { "id": "m_start", "type": "subflow" },
                "nodes": [{
                    "id": "call_leaf",
                    "type": "subflow",
                    "flowSlug": "leaf-order",
                    "flowVersionId": "v1",
                    "input": { "order": { "$expr": expr_src } }
                }],
                "edges": [{ "from": "m_start", "port": "out", "to": "call_leaf" }]
            })
        };
        let outer_fwd = base_envelope(
            json!([{
                "id": "each",
                "type": "for_each",
                "items": { "$expr": "trigger.items" },
                "body": [{
                    "id": "call_mid",
                    "type": "subflow",
                    "flowSlug": "mid-fwd",
                    "flowVersionId": "v1",
                    "input": {
                        "order": { "id": { "$expr": "loop.item.id" } },
                        "backup": { "id": { "$expr": "loop.item.backupId" } }
                    }
                }]
            }]),
            json!([{ "from": "start", "port": "out", "to": "each" }]),
        );
        for fwd_expr in ["trigger.order", "coalesce(trigger.order, trigger.backup)"] {
            let mut ext_fwd = BTreeMap::new();
            ext_fwd.insert("mid-fwd:v1".into(), mid_fwd(fwd_expr));
            ext_fwd.insert("leaf-order:v1".into(), leaf_order.clone());
            let rep = validate_flow_with_schemas_and_subflows_opts(
                &outer_fwd,
                &BTreeMap::new(),
                &ext_fwd,
                ValidateOptions::default(),
            );
            assert!(rep.valid, "{fwd_expr}: {:?}", rep.errors);
        }
        let conflicting_hdr = base_envelope(
            json!([{
                "id": "post_hdr",
                "type": "http_request",
                "method": "POST",
                "url": "https://api.example.com/orders",
                "sideEffects": "non_idempotent",
                "headers": { "Idempotency-Key": { "$expr": "concat('other:', trigger.id)" } },
                "idempotencyKey": { "$expr": "trigger.id" }
            }]),
            json!([{ "from": "start", "port": "out", "to": "post_hdr" }]),
        );
        let hdr_rep = validate_flow_value(&conflicting_hdr);
        assert!(
            hdr_rep
                .errors
                .iter()
                .any(|e| e.code == "INVALID_IDEMPOTENCY_KEY"),
            "{:?}",
            hdr_rep.errors
        );

        // 12. Prefix-aware coalesce intersection (whole object + nested field) and top-level maxPages rejection
        let mixed_fwd = base_envelope(
            json!([{
                "id": "each",
                "type": "for_each",
                "items": { "$expr": "trigger.items" },
                "body": [{
                    "id": "call_mid",
                    "type": "subflow",
                    "flowSlug": "mid-fwd",
                    "flowVersionId": "v1",
                    "input": {
                        "order": { "$expr": "loop.item.order" },
                        "backup": { "id": { "$expr": "loop.item.backupId" } }
                    }
                }]
            }]),
            json!([{ "from": "start", "port": "out", "to": "each" }]),
        );
        let mut ext_mixed = BTreeMap::new();
        ext_mixed.insert(
            "mid-fwd:v1".into(),
            mid_fwd("coalesce(trigger.order, trigger.backup)"),
        );
        ext_mixed.insert("leaf-order:v1".into(), leaf_order);
        let mixed_rep = validate_flow_with_schemas_and_subflows_opts(
            &mixed_fwd,
            &BTreeMap::new(),
            &ext_mixed,
            ValidateOptions::default(),
        );
        assert!(mixed_rep.valid, "{:?}", mixed_rep.errors);

        let misplaced_max = base_envelope(
            json!([{
                "id": "get_bad",
                "type": "http_request",
                "method": "GET",
                "url": "https://api.example.com/items",
                "sideEffects": "none",
                "pagination": { "mode": "link_header" },
                "maxPages": 3
            }]),
            json!([{ "from": "start", "port": "out", "to": "get_bad" }]),
        );
        let misplaced_rep = validate_flow_value(&misplaced_max);
        assert!(
            misplaced_rep
                .errors
                .iter()
                .any(|e| e.code == "INVALID_HTTP_PAGINATION"),
            "{:?}",
            misplaced_rep.errors
        );

        // 13. Provably repeated dynamic expression in inline for_each.items is rejected statically
        let repeated_inline = base_envelope(
            json!([{
                "id": "each",
                "type": "for_each",
                "items": [
                    { "id": { "$expr": "trigger.account" }, "customer": { "$expr": "trigger.a" } },
                    { "id": { "$expr": "trigger.account" }, "customer": { "$expr": "trigger.b" } }
                ],
                "body": [{
                    "id": "post_item",
                    "type": "http_request",
                    "method": "POST",
                    "url": "https://api.example.com/items",
                    "sideEffects": "non_idempotent",
                    "idempotencyKey": { "$expr": "concat(trigger.id, ':', loop.item.id)" }
                }]
            }]),
            json!([{ "from": "start", "port": "out", "to": "each" }]),
        );
        let repeated_rep = validate_flow_value(&repeated_inline);
        assert!(
            repeated_rep
                .errors
                .iter()
                .any(|e| e.code == "LOOP_INVARIANT_IDEMPOTENCY_KEY"),
            "{:?}",
            repeated_rep.errors
        );
    }
}
