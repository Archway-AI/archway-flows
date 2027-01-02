//! The expression language has only literals, scoped reads and pure calls.
//! Parsing records all references, even in arguments coalesce may skip.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};
use thiserror::Error;

use crate::{
    canonical::{self, CANONICAL_MAX_BYTES, CanonicalError},
    filter::valid_segment,
    ir::valid_id,
};

pub const MAX_EXPR_LEN: usize = 2048;
pub const MAX_EXPR_DEPTH: usize = 32;
pub const MAX_EXPR_NODES: usize = 128;

/// Only the parser can construct an expression, so evaluation and inspection
/// can rely on the depth, size, path and arity checks.
#[derive(Debug, Clone, PartialEq)]
pub struct Expr {
    root: Term,
    references: References,
}

#[derive(Debug, Clone, PartialEq, Default)]
struct References {
    steps: BTreeSet<StepRef>,
    trigger: bool,
    mutable_trigger: bool,
    in_loop: bool,
    loop_item: bool,
    literal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct StepRef {
    pub step_id: String,
    pub field: StepField,
    pub in_coalesce: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum StepField {
    Output,
    Error,
    Other,
}

impl Expr {
    pub(crate) fn step_refs(&self) -> &BTreeSet<StepRef> {
        &self.references.steps
    }

    pub(crate) fn reads_mutable_trigger(&self) -> bool {
        self.references.mutable_trigger
    }

    pub(crate) fn has_literal(&self) -> bool {
        self.references.literal
    }

    pub(crate) fn is_dynamic(&self) -> bool {
        self.references.trigger || self.references.in_loop || !self.references.steps.is_empty()
    }

    pub(crate) fn is_purely_static(&self) -> bool {
        !self.root.has_any_path()
    }

    pub(crate) fn is_statically_non_string(&self) -> bool {
        self.root.is_statically_non_string()
    }

    pub(crate) fn guarantees_dynamic_identity_excluding(
        &self,
        literal_only_item_paths: &BTreeSet<Vec<String>>,
        literal_only_trigger_paths: &BTreeSet<Vec<String>>,
    ) -> bool {
        self.root.guarantees(&|parts| match parts {
            [first, rest @ ..] if first == "trigger" => !literal_only_trigger_paths
                .iter()
                .any(|lit| lit.len() <= rest.len() && lit.as_slice() == &rest[..lit.len()]),
            [first, ..] if first == "steps" => true,
            [first, second, rest @ ..] if first == "loop" => {
                if second == "item" {
                    !literal_only_item_paths
                        .iter()
                        .any(|lit| lit.len() <= rest.len() && lit.as_slice() == &rest[..lit.len()])
                } else {
                    true
                }
            }
            _ => false,
        })
    }

    pub fn references_schedule_identity(&self, trigger_is_schedule: bool) -> bool {
        fn has_sched_ref(term: &Term, trigger_is_schedule: bool) -> bool {
            match term {
                Term::Literal(_) => false,
                Term::Path(parts) => {
                    parts.len() >= 2
                        && parts[0] == "trigger"
                        && (matches!(parts[1].as_str(), "executionId" | "scheduledAt")
                            || (trigger_is_schedule && parts[1] == "event_id"))
                }
                Term::Concat(args) | Term::Coalesce(args) | Term::Call(_, args) => {
                    args.iter().any(|a| has_sched_ref(a, trigger_is_schedule))
                }
                Term::Unary(_, inner) => has_sched_ref(inner, trigger_is_schedule),
            }
        }
        has_sched_ref(&self.root, trigger_is_schedule)
    }

    pub(crate) fn guarantees_loop_identity_excluding(
        &self,
        require_loop_item: bool,
        excluded_item_paths: &BTreeSet<Vec<String>>,
    ) -> bool {
        self.root.guarantees(&|parts| match parts {
            [first, second, rest @ ..] if first == "loop" => {
                if second == "item" {
                    !excluded_item_paths.iter().any(|excl| {
                        excl.len() <= rest.len() && excl.as_slice() == &rest[..excl.len()]
                    })
                } else {
                    !require_loop_item
                }
            }
            _ => false,
        })
    }

    pub(crate) fn guarantees_trigger_paths(&self, varying_paths: &BTreeSet<Vec<String>>) -> bool {
        if varying_paths.is_empty() {
            return false;
        }
        self.root.guarantees(&|parts| {
            let Some(first) = parts.first() else {
                return false;
            };
            if first != "trigger" {
                return false;
            }
            let suffix = &parts[1..];
            varying_paths.iter().any(|prefix| {
                suffix.len() >= prefix.len() && &suffix[..prefix.len()] == prefix.as_slice()
            })
        })
    }

    pub(crate) fn forwarded_trigger_descendants(
        &self,
        varying_paths: &BTreeSet<Vec<String>>,
    ) -> BTreeSet<Vec<String>> {
        if varying_paths.is_empty() {
            return BTreeSet::new();
        }
        self.root.forwarded_trigger_descendants(varying_paths)
    }

    pub fn has_resolved_dynamic_identity(&self, ctx: &Value) -> bool {
        self.has_resolved_dynamic_identity_in_context(ctx, None)
    }

    pub fn has_resolved_dynamic_identity_in_context(
        &self,
        ctx: &Value,
        trigger_id: Option<&TriggerIdentityContext>,
    ) -> bool {
        let Some(identity) = self.root.eval_runtime_identity(ctx, trigger_id) else {
            return false;
        };
        if !identity.has_dynamic || !identity.all_dynamic_resolved {
            return false;
        }
        let caller_loop_depth = trigger_id.map_or(0, |t| t.caller_loop_depth);
        let in_local_loop = ctx.get("loop").is_some_and(Value::is_object);
        match (caller_loop_depth, in_local_loop) {
            (0, false) => true,
            (0, true) => identity.has_local_loop,
            (_, false) => identity.has_outer_loop,
            (_, true) => {
                identity.has_local_loop_item || (identity.has_outer_loop && identity.has_local_loop)
            }
        }
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerPathEntry {
    pub path: Vec<String>,
    pub resolved: bool,
    pub has_loop: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub duplicate_values: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub distinct_literal: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerIdentityContext {
    pub caller_loop_depth: u32,
    #[serde(default)]
    pub from_subflow: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entries: Vec<TriggerPathEntry>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub loop_item_from_template: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub loop_item_unresolved: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub loop_item_entries: Vec<TriggerPathEntry>,
}

pub fn collect_subflow_trigger_identity(
    raw_input: Option<&Value>,
    data: &Value,
    parent_ti: Option<&TriggerIdentityContext>,
) -> TriggerIdentityContext {
    let parent_caller_depth = parent_ti.map_or(0, |t| t.caller_loop_depth);
    let parent_in_local_loop = data.get("loop").is_some_and(Value::is_object);
    let caller_loop_depth = parent_caller_depth.saturating_add(u32::from(parent_in_local_loop));
    let mut walker = SubflowIdentityWalker {
        data,
        parent_ti,
        parent_caller_depth,
        parent_in_local_loop,
        entries: Vec::new(),
    };
    if let Some(input) = raw_input {
        let mut prefix = Vec::new();
        walker.walk(input, &mut prefix, 0);
    }
    TriggerIdentityContext {
        caller_loop_depth,
        from_subflow: true,
        entries: walker.entries,
        loop_item_from_template: false,
        loop_item_unresolved: false,
        loop_item_entries: Vec::new(),
    }
}

fn resolve_selected_term<'a>(term: &'a Term, data: &Value) -> Option<&'a Term> {
    match term {
        Term::Coalesce(args) => {
            for arg in args {
                let value = arg.eval(data).ok()?;
                if !value.is_null() {
                    return resolve_selected_term(arg, data);
                }
            }
            None
        }
        other => Some(other),
    }
}

pub fn collect_for_each_trigger_identity(
    raw_items: Option<&Value>,
    data: &Value,
    parent_ti: Option<&TriggerIdentityContext>,
) -> Option<TriggerIdentityContext> {
    let parent_caller_depth = parent_ti.map_or(0, |t| t.caller_loop_depth);
    let in_local_loop = data.get("loop").is_some_and(Value::is_object);
    let caller_loop_depth = parent_caller_depth.saturating_add(u32::from(in_local_loop));
    let from_subflow = parent_ti.is_some_and(|t| t.from_subflow);
    let entries = parent_ti.map(|t| t.entries.clone()).unwrap_or_default();

    let mut loop_item_from_template = false;
    let mut loop_item_unresolved = false;
    let mut loop_item_entries = Vec::new();

    if let Some(items_spec) = raw_items {
        if let Some(map) = items_spec.as_object()
            && map.len() == 1
            && let Some(src) = map.get("$expr").and_then(Value::as_str)
        {
            match parse_expr(src) {
                Err(_) => {
                    loop_item_unresolved = true;
                }
                Ok(parsed) => match resolve_selected_term(&parsed.root, data) {
                    None => {
                        loop_item_unresolved = true;
                    }
                    Some(Term::Path(parts))
                        if parts.first().map(String::as_str) == Some("trigger") =>
                    {
                        if let Some(ti) = parent_ti
                            && ti.from_subflow
                        {
                            let rest = &parts[1..];
                            transfer_array_provenance(
                                &ti.entries,
                                rest,
                                &mut loop_item_from_template,
                                &mut loop_item_unresolved,
                                &mut loop_item_entries,
                            );
                        }
                    }
                    Some(Term::Path(parts))
                        if parts.first().map(String::as_str) == Some("loop")
                            && parts.get(1).map(String::as_str) == Some("item") =>
                    {
                        if let Some(ti) = parent_ti {
                            if ti.loop_item_unresolved {
                                loop_item_unresolved = true;
                            } else if ti.loop_item_from_template {
                                let rest = &parts[2..];
                                transfer_array_provenance(
                                    &ti.loop_item_entries,
                                    rest,
                                    &mut loop_item_from_template,
                                    &mut loop_item_unresolved,
                                    &mut loop_item_entries,
                                );
                            }
                        }
                    }
                    Some(Term::Path(parts))
                        if parts.first().map(String::as_str) == Some("steps") =>
                    {
                        match parsed.root.eval_runtime_identity(data, parent_ti) {
                            None => loop_item_unresolved = true,
                            Some(id) if id.has_dynamic && !id.all_dynamic_resolved => {
                                loop_item_unresolved = true;
                            }
                            _ => {}
                        }
                    }
                    Some(_) => match parsed.root.eval_runtime_identity(data, parent_ti) {
                        None => loop_item_unresolved = true,
                        Some(id) => {
                            if id.has_dynamic && !id.all_dynamic_resolved {
                                loop_item_unresolved = true;
                            } else if caller_loop_depth >= 1
                                && from_subflow
                                && !id.has_outer_loop
                                && !id.has_local_loop_item
                            {
                                loop_item_from_template = true;
                            }
                        }
                    },
                },
            }
        } else if items_spec.is_array() {
            let mut walker = SubflowIdentityWalker {
                data,
                parent_ti,
                parent_caller_depth,
                parent_in_local_loop: in_local_loop,
                entries: Vec::new(),
            };
            let mut prefix = Vec::new();
            walker.walk(items_spec, &mut prefix, 0);
            loop_item_from_template = true;
            for entry in walker.entries {
                if entry.path.first().map(String::as_str) == Some("*") {
                    loop_item_entries.push(TriggerPathEntry {
                        path: entry.path[1..].to_vec(),
                        resolved: entry.resolved,
                        has_loop: entry.has_loop,
                        duplicate_values: entry.duplicate_values,
                        distinct_literal: entry.distinct_literal,
                    });
                }
            }
        }
    }

    if caller_loop_depth == 0
        && !from_subflow
        && !loop_item_from_template
        && !loop_item_unresolved
        && loop_item_entries.is_empty()
    {
        return None;
    }

    Some(TriggerIdentityContext {
        caller_loop_depth,
        from_subflow,
        entries,
        loop_item_from_template,
        loop_item_unresolved,
        loop_item_entries,
    })
}

fn transfer_array_provenance(
    source_entries: &[TriggerPathEntry],
    rest: &[String],
    loop_item_from_template: &mut bool,
    loop_item_unresolved: &mut bool,
    loop_item_entries: &mut Vec<TriggerPathEntry>,
) {
    let mut found_wildcard = false;
    for entry in source_entries {
        if entry.path.len() > rest.len()
            && &entry.path[..rest.len()] == rest
            && entry.path[rest.len()] == "*"
        {
            found_wildcard = true;
            loop_item_entries.push(TriggerPathEntry {
                path: entry.path[rest.len() + 1..].to_vec(),
                resolved: entry.resolved,
                has_loop: entry.has_loop,
                duplicate_values: entry.duplicate_values,
                distinct_literal: entry.distinct_literal,
            });
        }
    }
    if found_wildcard {
        *loop_item_from_template = true;
        return;
    }
    let best_prefix = source_entries
        .iter()
        .filter(|entry| {
            !entry.path.iter().any(|seg| seg == "*")
                && entry.path.len() <= rest.len()
                && entry.path.as_slice() == &rest[..entry.path.len()]
        })
        .max_by_key(|entry| entry.path.len());
    if let Some(entry) = best_prefix {
        *loop_item_from_template = true;
        if !entry.resolved {
            *loop_item_unresolved = true;
        } else {
            loop_item_entries.push(TriggerPathEntry {
                path: Vec::new(),
                resolved: true,
                has_loop: entry.has_loop,
                duplicate_values: entry.duplicate_values,
                distinct_literal: entry.distinct_literal,
            });
        }
    } else {
        *loop_item_from_template = true;
    }
}

struct SubflowIdentityWalker<'a> {
    data: &'a Value,
    parent_ti: Option<&'a TriggerIdentityContext>,
    parent_caller_depth: u32,
    parent_in_local_loop: bool,
    entries: Vec<TriggerPathEntry>,
}

impl SubflowIdentityWalker<'_> {
    fn eval_binding(&self, source: &str) -> (bool, bool, bool) {
        let Ok(parsed) = parse_expr(source) else {
            return (false, false, false);
        };
        let Some(id) = parsed.root.eval_runtime_identity(self.data, self.parent_ti) else {
            return (false, false, false);
        };
        if !id.has_dynamic && id.distinct_literal && id.all_dynamic_resolved {
            let has_loop = match (self.parent_caller_depth, self.parent_in_local_loop) {
                (0, false) => false,
                (0, true) => id.has_local_loop,
                (_, false) => id.has_outer_loop,
                (_, true) => id.has_outer_loop && id.has_local_loop,
            };
            return (true, has_loop, true);
        }
        let resolved = id.has_dynamic && id.all_dynamic_resolved;
        let has_loop = resolved
            && match (self.parent_caller_depth, self.parent_in_local_loop) {
                (0, false) => false,
                (0, true) => id.has_local_loop,
                (_, false) => id.has_outer_loop,
                (_, true) => id.has_local_loop_item || (id.has_outer_loop && id.has_local_loop),
            };
        (resolved, has_loop, false)
    }

    fn collect_array_exprs(&self, value: &Value, depth: usize, out: &mut Vec<(bool, bool)>) {
        if depth > 16 {
            return;
        }
        match value {
            Value::Object(map) => {
                if map.len() == 1
                    && let Some(src) = map.get("$expr").and_then(Value::as_str)
                {
                    let (resolved, has_loop, distinct_literal) = self.eval_binding(src);
                    out.push((resolved && !distinct_literal, has_loop && !distinct_literal));
                    return;
                }
                if map.contains_key("$expr") || map.contains_key("$secretRef") {
                    return;
                }
                for child in map.values() {
                    self.collect_array_exprs(child, depth + 1, out);
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.collect_array_exprs(item, depth + 1, out);
                }
            }
            _ => {}
        }
    }

    fn try_propagate_forwarded(&mut self, src: &str, prefix: &[String]) -> bool {
        let Ok(parsed) = parse_expr(src) else {
            return false;
        };
        let Some(ti) = self.parent_ti else {
            return false;
        };
        let Some(Term::Path(parts)) = resolve_selected_term(&parsed.root, self.data) else {
            return false;
        };
        let (source_entries, src_prefix, from_loop_item): (&[TriggerPathEntry], &[String], bool) =
            if parts.first().map(String::as_str) == Some("trigger") && ti.from_subflow {
                (&ti.entries, &parts[1..], false)
            } else if parts.first().map(String::as_str) == Some("loop")
                && parts.get(1).map(String::as_str) == Some("item")
                && ti.loop_item_from_template
            {
                (&ti.loop_item_entries, &parts[2..], true)
            } else {
                return false;
            };
        let has_match = source_entries.iter().any(|e| {
            e.path.len() >= src_prefix.len()
                && &e.path[..src_prefix.len()] == src_prefix
                && (e.path.len() > src_prefix.len() || e.distinct_literal || e.duplicate_values)
        });
        if !has_match {
            return false;
        }
        let val = parts
            .iter()
            .try_fold(self.data, |node, key| node.get(key))
            .unwrap_or(&Value::Null);
        let val_present = !val.is_null();
        for entry in source_entries {
            if entry.path.len() >= src_prefix.len() && &entry.path[..src_prefix.len()] == src_prefix
            {
                let mut dest = prefix.to_vec();
                dest.extend_from_slice(&entry.path[src_prefix.len()..]);
                let resolved = val_present
                    && (entry.resolved || entry.distinct_literal)
                    && !(from_loop_item && ti.loop_item_unresolved);
                let has_loop = resolved
                    && !entry.duplicate_values
                    && if from_loop_item {
                        self.parent_caller_depth == 0 || (!entry.distinct_literal && entry.has_loop)
                    } else {
                        !self.parent_in_local_loop && entry.has_loop
                    };
                self.entries.push(TriggerPathEntry {
                    path: dest,
                    resolved: if entry.distinct_literal {
                        false
                    } else {
                        resolved
                    },
                    has_loop,
                    duplicate_values: entry.duplicate_values,
                    distinct_literal: entry.distinct_literal && resolved,
                });
            }
        }
        true
    }

    fn collect_eval_leaves(
        value: &Value,
        data: &Value,
        prefix: &mut Vec<String>,
        depth: usize,
        out: &mut std::collections::BTreeMap<Vec<String>, Value>,
    ) {
        if depth > 16 {
            return;
        }
        match value {
            Value::Object(map) => {
                if map.len() == 1
                    && let Some(src) = map.get("$expr").and_then(Value::as_str)
                {
                    let evaluated = parse_expr(src)
                        .and_then(|parsed| eval_expr(&parsed, data))
                        .unwrap_or(Value::Null);
                    out.insert(prefix.clone(), evaluated);
                    return;
                }
                if map.contains_key("$expr") || map.contains_key("$secretRef") {
                    return;
                }
                for (key, child) in map {
                    prefix.push(key.clone());
                    Self::collect_eval_leaves(child, data, prefix, depth + 1, out);
                    prefix.pop();
                }
            }
            _ => {
                out.insert(prefix.clone(), value.clone());
            }
        }
    }

    fn walk(&mut self, value: &Value, prefix: &mut Vec<String>, depth: usize) {
        if depth > 16 {
            return;
        }
        match value {
            Value::Object(map) => {
                if map.len() == 1
                    && let Some(src) = map.get("$expr").and_then(Value::as_str)
                {
                    if !self.try_propagate_forwarded(src, prefix) {
                        let (resolved, has_loop, distinct_literal) = self.eval_binding(src);
                        self.entries.push(TriggerPathEntry {
                            path: prefix.clone(),
                            resolved,
                            has_loop,
                            duplicate_values: false,
                            distinct_literal,
                        });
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
            Value::Array(items) if !items.is_empty() => {
                let mut all_items_resolved = true;
                let mut all_items_loop = true;
                let mut saw_any_expr = false;
                for item in items {
                    let mut found = Vec::new();
                    self.collect_array_exprs(item, depth + 1, &mut found);
                    if found.is_empty() {
                        all_items_resolved = false;
                        all_items_loop = false;
                    } else {
                        saw_any_expr = true;
                        let item_res = found.iter().all(|(r, _)| *r);
                        let item_loop = item_res && found.iter().any(|(_, l)| *l);
                        all_items_resolved &= item_res;
                        all_items_loop &= item_loop;
                    }
                }
                if saw_any_expr {
                    self.entries.push(TriggerPathEntry {
                        path: prefix.clone(),
                        resolved: all_items_resolved,
                        has_loop: all_items_resolved && all_items_loop,
                        duplicate_values: false,
                        distinct_literal: false,
                    });
                }
                let mut elem_agg: std::collections::BTreeMap<Vec<String>, (usize, bool, bool)> =
                    std::collections::BTreeMap::new();
                let mut leaf_vals: std::collections::BTreeMap<
                    Vec<String>,
                    (usize, bool, BTreeSet<String>),
                > = std::collections::BTreeMap::new();
                for item in items {
                    let mut sub_walker = SubflowIdentityWalker {
                        data: self.data,
                        parent_ti: self.parent_ti,
                        parent_caller_depth: self.parent_caller_depth,
                        parent_in_local_loop: self.parent_in_local_loop,
                        entries: Vec::new(),
                    };
                    let mut sub_prefix = Vec::new();
                    sub_walker.walk(item, &mut sub_prefix, depth + 1);
                    for entry in sub_walker.entries {
                        let slot = elem_agg.entry(entry.path).or_insert((0, true, true));
                        slot.0 += 1;
                        slot.1 &= entry.resolved;
                        slot.2 &= entry.has_loop;
                    }
                    let mut leaves = std::collections::BTreeMap::new();
                    let mut leaf_prefix = Vec::new();
                    Self::collect_eval_leaves(
                        item,
                        self.data,
                        &mut leaf_prefix,
                        depth + 1,
                        &mut leaves,
                    );
                    for (leaf_path, leaf_val) in leaves {
                        let slot = leaf_vals
                            .entry(leaf_path)
                            .or_insert_with(|| (0, true, BTreeSet::new()));
                        slot.0 += 1;
                        slot.1 &= value_has_identity(&leaf_val);
                        if let Ok(canon) = crate::canonical::canonicalize_json(&leaf_val) {
                            slot.2.insert(canon);
                        }
                    }
                }
                let elem_count = items.len();
                for (sub_path, (count, all_res, all_loop)) in &elem_agg {
                    let mut full = prefix.clone();
                    full.push("*".into());
                    full.extend(sub_path.clone());
                    let duplicate_values = elem_count >= 2
                        && leaf_vals.get(sub_path).is_none_or(|(c, ok, uniq)| {
                            *c != elem_count || !*ok || uniq.len() < elem_count
                        });
                    let resolved = *all_res && *count == elem_count && !duplicate_values;
                    self.entries.push(TriggerPathEntry {
                        path: full,
                        resolved,
                        has_loop: resolved && *all_loop,
                        duplicate_values,
                        distinct_literal: false,
                    });
                }
                for (sub_path, (count, all_ok, uniq)) in &leaf_vals {
                    if !elem_agg.contains_key(sub_path)
                        && elem_count >= 1
                        && *count == elem_count
                        && *all_ok
                        && uniq.len() == elem_count
                    {
                        let mut full = prefix.clone();
                        full.push("*".into());
                        full.extend(sub_path.clone());
                        self.entries.push(TriggerPathEntry {
                            path: full,
                            resolved: false,
                            has_loop: false,
                            duplicate_values: false,
                            distinct_literal: true,
                        });
                    }
                }
            }
            _ => {}
        }
    }
}

struct RuntimeIdentity {
    value: Value,
    has_dynamic: bool,
    all_dynamic_resolved: bool,
    has_local_loop: bool,
    has_local_loop_item: bool,
    has_outer_loop: bool,
    distinct_literal: bool,
}

fn intersect_prefix_aware(
    left: &BTreeSet<Vec<String>>,
    right: &BTreeSet<Vec<String>>,
) -> BTreeSet<Vec<String>> {
    let mut out = BTreeSet::new();
    for p in left {
        if right
            .iter()
            .any(|q| q.len() <= p.len() && q.as_slice() == &p[..q.len()])
        {
            out.insert(p.clone());
        }
    }
    for q in right {
        if left
            .iter()
            .any(|p| p.len() <= q.len() && p.as_slice() == &q[..p.len()])
        {
            out.insert(q.clone());
        }
    }
    out
}

fn value_has_identity(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::String(s) => !s.trim().is_empty(),
        Value::Number(_) | Value::Bool(_) => true,
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
    }
}

pub(crate) fn mutable_trigger_path(path: &str) -> bool {
    let Some(field) = path.strip_prefix("trigger.") else {
        return path == "trigger";
    };
    if matches!(
        field,
        "event_name"
            | "eventName"
            | "type"
            | "timestamp"
            | "occurred_at"
            | "occurredAt"
            | "idempotency_key"
            | "idempotencyKey"
    ) {
        return false;
    }
    let last = field.rsplit('.').next().unwrap();
    last != "id" && !last.ends_with("_id") && !last.ends_with("Id")
}

#[derive(Debug, Clone, PartialEq)]
enum Term {
    Literal(Value),
    Path(Vec<String>),
    Concat(Vec<Term>),
    Coalesce(Vec<Term>),
    Unary(Unary, Box<Term>),
    Call(Builtin, Vec<Term>),
}

impl Term {
    fn has_any_path(&self) -> bool {
        match self {
            Term::Literal(_) => false,
            Term::Path(_) => true,
            Term::Concat(args) | Term::Coalesce(args) | Term::Call(_, args) => {
                args.iter().any(Term::has_any_path)
            }
            Term::Unary(_, inner) => inner.has_any_path(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Unary {
    Len,
    Lower,
    Upper,
    Str,
    Int,
    Trim,
    ParseFloat,
    JsonStringify,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Builtin {
    Split,
    Join,
    Replace,
    Slice,
    Contains,
    StartsWith,
    EndsWith,
    At,
    Add,
    Sub,
    Mul,
    Div,
    Round,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ExprError {
    #[error("expression exceeds the {0} limit")]
    Limit(&'static str),
    #[error("invalid expression: {0}")]
    Syntax(&'static str),
    #[error("invalid argument: {0}")]
    Argument(&'static str),
}

pub fn extract_step_refs(expr: &Expr) -> BTreeSet<String> {
    expr.step_refs().iter().map(|r| r.step_id.clone()).collect()
}

pub fn expr_uses_trigger(expr: &Expr) -> bool {
    expr.references.trigger
}

pub fn expr_uses_loop(expr: &Expr) -> bool {
    expr.references.in_loop
}

pub fn parse_expr(input: &str) -> Result<Expr, ExprError> {
    if input.chars().nth(MAX_EXPR_LEN).is_some() {
        return Err(ExprError::Limit("length"));
    }
    let mut parser = Parser {
        rest: input,
        nodes: 0,
        references: References::default(),
    };
    let root = parser.term(1, false)?;
    if !parser.rest.trim().is_empty() {
        return Err(ExprError::Syntax("unexpected trailing input"));
    }
    Ok(Expr {
        root,
        references: parser.references,
    })
}

struct Parser<'a> {
    rest: &'a str,
    nodes: usize,
    references: References,
}

impl Parser<'_> {
    fn consume(&mut self, c: char) -> bool {
        if let Some(rest) = self.rest.trim_start().strip_prefix(c) {
            self.rest = rest;
            true
        } else {
            false
        }
    }

    fn term(&mut self, depth: usize, in_coalesce: bool) -> Result<Term, ExprError> {
        if depth > MAX_EXPR_DEPTH {
            return Err(ExprError::Limit("depth"));
        }
        self.nodes += 1;
        if self.nodes > MAX_EXPR_NODES {
            return Err(ExprError::Limit("node count"));
        }
        self.rest = self.rest.trim_start();
        if let Some(quote @ ('\'' | '"')) = self.rest.chars().next() {
            self.references.literal = true;
            return self.string(quote);
        }
        let end = self
            .rest
            .find(|c: char| c.is_whitespace() || matches!(c, '(' | ')' | ','))
            .unwrap_or(self.rest.len());
        let (token, rest) = self.rest.split_at(end);
        self.rest = rest;
        if token.is_empty() {
            return Err(ExprError::Syntax("expected a value"));
        }
        if self.consume('(') {
            return self.call(token, depth);
        }
        let literal = match token {
            "true" => Value::Bool(true),
            "false" => Value::Bool(false),
            "null" => Value::Null,
            _ if matches!(token.as_bytes()[0], b'-' | b'0'..=b'9') => {
                let number = token
                    .parse::<Number>()
                    .map_err(|_| ExprError::Syntax("invalid number"))?;
                if number.is_f64() && !token.contains(['.', 'e', 'E']) && token != "-0" {
                    return Err(ExprError::Syntax("integer out of range"));
                }
                Value::Number(number)
            }
            _ => return self.path(token, in_coalesce),
        };
        self.references.literal = true;
        Ok(Term::Literal(literal))
    }

    fn string(&mut self, quote: char) -> Result<Term, ExprError> {
        let mut value = String::new();
        let mut chars = self.rest[1..].chars();
        while let Some(c) = chars.next() {
            if c == quote {
                self.rest = chars.as_str();
                return Ok(Term::Literal(Value::String(value)));
            }
            if c == '\\' {
                value.push(match chars.next() {
                    Some('n') => '\n',
                    Some('r') => '\r',
                    Some('t') => '\t',
                    Some(escaped @ ('\\' | '\'' | '"')) => escaped,
                    _ => return Err(ExprError::Syntax("invalid escape")),
                });
            } else {
                value.push(c);
            }
        }
        Err(ExprError::Syntax("unterminated string"))
    }

    fn call(&mut self, name: &str, depth: usize) -> Result<Term, ExprError> {
        let first = self.term(depth + 1, name == "coalesce")?;
        let mut args = vec![first];
        while self.consume(',') {
            args.push(self.term(depth + 1, name == "coalesce")?);
        }
        if !self.consume(')') {
            return Err(ExprError::Syntax("expected closing parenthesis"));
        }
        let term = match name {
            "concat" => Term::Concat(args),
            "coalesce" => Term::Coalesce(args),
            "len" | "lower" | "upper" | "str" | "int" | "trim" | "parse_float"
            | "json_stringify" => {
                if args.len() != 1 {
                    return Err(ExprError::Syntax("expected closing parenthesis"));
                }
                let function = match name {
                    "len" => Unary::Len,
                    "lower" => Unary::Lower,
                    "upper" => Unary::Upper,
                    "str" => Unary::Str,
                    "int" => Unary::Int,
                    "trim" => Unary::Trim,
                    "parse_float" => Unary::ParseFloat,
                    "json_stringify" => Unary::JsonStringify,
                    _ => unreachable!(),
                };
                Term::Unary(function, Box::new(args.pop().unwrap()))
            }
            "split" | "join" | "contains" | "starts_with" | "ends_with" | "at" | "add" | "sub"
            | "mul" | "div" => {
                if args.len() != 2 {
                    return Err(ExprError::Syntax("expected 2 arguments"));
                }
                let builtin = match name {
                    "split" => Builtin::Split,
                    "join" => Builtin::Join,
                    "contains" => Builtin::Contains,
                    "starts_with" => Builtin::StartsWith,
                    "ends_with" => Builtin::EndsWith,
                    "at" => Builtin::At,
                    "add" => Builtin::Add,
                    "sub" => Builtin::Sub,
                    "mul" => Builtin::Mul,
                    "div" => Builtin::Div,
                    _ => unreachable!(),
                };
                Term::Call(builtin, args)
            }
            "replace" => {
                if args.len() != 3 {
                    return Err(ExprError::Syntax("expected 3 arguments"));
                }
                Term::Call(Builtin::Replace, args)
            }
            "slice" => {
                if !(2..=3).contains(&args.len()) {
                    return Err(ExprError::Syntax("expected 2 or 3 arguments"));
                }
                Term::Call(Builtin::Slice, args)
            }
            "round" => {
                if !(1..=2).contains(&args.len()) {
                    return Err(ExprError::Syntax("expected 1 or 2 arguments"));
                }
                Term::Call(Builtin::Round, args)
            }
            _ => return Err(ExprError::Syntax("unknown function")),
        };
        Ok(term)
    }

    fn path(&mut self, token: &str, in_coalesce: bool) -> Result<Term, ExprError> {
        let parts: Vec<_> = token.split('.').collect();
        if !parts.iter().all(|part| valid_segment(part)) {
            return Err(ExprError::Syntax("invalid or blocked path segment"));
        }
        match parts.as_slice() {
            ["trigger", ..] => {
                self.references.trigger = true;
                self.references.mutable_trigger |= mutable_trigger_path(token);
            }
            ["steps", id, ..] if valid_id(id) => {
                self.references.steps.insert(StepRef {
                    step_id: (*id).to_owned(),
                    field: match parts.get(2) {
                        Some(&"output") => StepField::Output,
                        Some(&"error") => StepField::Error,
                        _ => StepField::Other,
                    },
                    in_coalesce,
                });
            }
            ["vars", _, ..] => {}
            ["loop", "item", ..] => {
                self.references.in_loop = true;
                self.references.loop_item = true;
            }
            ["loop", "index"] => self.references.in_loop = true,
            _ => return Err(ExprError::Syntax("unknown or incomplete scope")),
        }
        Ok(Term::Path(parts.into_iter().map(String::from).collect()))
    }
}

/// Missing properties and traversal through non-objects yield JSON null.
pub fn eval_expr(expr: &Expr, ctx: &Value) -> Result<Value, ExprError> {
    expr.root.eval(ctx)
}

impl Term {
    fn is_always_non_null(&self) -> bool {
        match self {
            Self::Literal(value) => !value.is_null(),
            Self::Path(parts) => parts.len() == 2 && parts[0] == "loop" && parts[1] == "index",
            Self::Concat(_) | Self::Unary(_, _) => true,
            Self::Call(Builtin::At, _) => false,
            Self::Call(_, _) => true,
            Self::Coalesce(args) => args.iter().any(Self::is_always_non_null),
        }
    }

    fn is_statically_non_string(&self) -> bool {
        match self {
            Self::Literal(value) => !value.is_string(),
            Self::Path(parts) => parts.len() == 2 && parts[0] == "loop" && parts[1] == "index",
            Self::Concat(_) => false,
            Self::Coalesce(args) => {
                if args.is_empty() {
                    return false;
                }
                for arg in args {
                    if matches!(arg, Self::Literal(Value::Null)) {
                        continue;
                    }
                    if !arg.is_statically_non_string() {
                        return false;
                    }
                    if arg.is_always_non_null() {
                        return true;
                    }
                }
                true
            }
            Self::Unary(Unary::Len | Unary::Int | Unary::ParseFloat, _) => true,
            Self::Unary(
                Unary::Lower | Unary::Upper | Unary::Str | Unary::Trim | Unary::JsonStringify,
                _,
            ) => false,
            Self::Call(
                Builtin::Split
                | Builtin::Contains
                | Builtin::StartsWith
                | Builtin::EndsWith
                | Builtin::Add
                | Builtin::Sub
                | Builtin::Mul
                | Builtin::Div
                | Builtin::Round,
                _,
            ) => true,
            Self::Call(Builtin::Join | Builtin::Replace | Builtin::Slice | Builtin::At, _) => false,
        }
    }

    fn guarantees(&self, matcher: &impl Fn(&[String]) -> bool) -> bool {
        match self {
            Self::Literal(_) => false,
            Self::Path(parts) => matcher(parts),
            Self::Concat(args) => args.iter().any(|arg| arg.guarantees(matcher)),
            Self::Coalesce(args) => {
                let mut saw_non_null = false;
                for arg in args {
                    if matches!(arg, Self::Literal(Value::Null)) {
                        continue;
                    }
                    saw_non_null = true;
                    if !arg.guarantees(matcher) {
                        return false;
                    }
                    if arg.is_always_non_null() {
                        return true;
                    }
                }
                saw_non_null
            }
            Self::Unary(
                Unary::Lower | Unary::Upper | Unary::Str | Unary::Trim | Unary::JsonStringify,
                inner,
            ) => inner.guarantees(matcher),
            Self::Unary(Unary::Len | Unary::Int | Unary::ParseFloat, _) => false,
            Self::Call(_, _) => false,
        }
    }

    fn forwarded_trigger_descendants(
        &self,
        varying_paths: &BTreeSet<Vec<String>>,
    ) -> BTreeSet<Vec<String>> {
        match self {
            Self::Path(parts) if parts.first().map(String::as_str) == Some("trigger") => {
                let src = &parts[1..];
                let mut out = BTreeSet::new();
                for path in varying_paths {
                    if path.len() <= src.len() && path.as_slice() == &src[..path.len()] {
                        out.insert(Vec::new());
                    } else if path.len() > src.len() && &path[..src.len()] == src {
                        out.insert(path[src.len()..].to_vec());
                    }
                }
                out
            }
            Self::Coalesce(args) => {
                let mut acc: Option<BTreeSet<Vec<String>>> = None;
                for arg in args {
                    if matches!(arg, Self::Literal(Value::Null)) {
                        continue;
                    }
                    let next = arg.forwarded_trigger_descendants(varying_paths);
                    acc = Some(match acc {
                        None => next,
                        Some(prev) => intersect_prefix_aware(&prev, &next),
                    });
                    if arg.is_always_non_null() {
                        break;
                    }
                }
                acc.unwrap_or_default()
            }
            _ => BTreeSet::new(),
        }
    }

    fn eval_runtime_identity(
        &self,
        ctx: &Value,
        trigger_id: Option<&TriggerIdentityContext>,
    ) -> Option<RuntimeIdentity> {
        match self {
            Self::Literal(value) => Some(RuntimeIdentity {
                value: value.clone(),
                has_dynamic: false,
                all_dynamic_resolved: true,
                has_local_loop: false,
                has_local_loop_item: false,
                has_outer_loop: false,
                distinct_literal: false,
            }),
            Self::Path(path) => {
                let value = path
                    .iter()
                    .try_fold(ctx, |node, key| node.get(key))
                    .cloned()
                    .unwrap_or(Value::Null);
                let val_ok = value_has_identity(&value);
                let root = path.first().map(String::as_str);
                if root == Some("trigger")
                    && let Some(ti) = trigger_id
                    && ti.from_subflow
                {
                    let rest = &path[1..];
                    let best_prefix = ti
                        .entries
                        .iter()
                        .filter(|entry| {
                            entry.path.len() <= rest.len()
                                && entry.path.as_slice() == &rest[..entry.path.len()]
                        })
                        .max_by_key(|entry| entry.path.len());
                    if let Some(entry) = best_prefix {
                        if entry.duplicate_values {
                            return Some(RuntimeIdentity {
                                value,
                                has_dynamic: true,
                                all_dynamic_resolved: false,
                                has_local_loop: false,
                                has_local_loop_item: false,
                                has_outer_loop: false,
                                distinct_literal: false,
                            });
                        }
                        if entry.distinct_literal {
                            return Some(RuntimeIdentity {
                                value,
                                has_dynamic: false,
                                all_dynamic_resolved: true,
                                has_local_loop: false,
                                has_local_loop_item: false,
                                has_outer_loop: val_ok && entry.has_loop,
                                distinct_literal: val_ok,
                            });
                        }
                        let resolved = val_ok && entry.resolved;
                        return Some(RuntimeIdentity {
                            value,
                            has_dynamic: true,
                            all_dynamic_resolved: resolved,
                            has_local_loop: false,
                            has_local_loop_item: false,
                            has_outer_loop: resolved && entry.has_loop,
                            distinct_literal: false,
                        });
                    }
                    let mut saw_descendant = false;
                    let mut all_desc_resolved = true;
                    let mut any_desc_loop = false;
                    let mut any_desc_dynamic = false;
                    let mut any_desc_distinct_lit = false;
                    for entry in &ti.entries {
                        if entry.path.len() > rest.len() && &entry.path[..rest.len()] == rest {
                            saw_descendant = true;
                            all_desc_resolved &= (entry.resolved || entry.distinct_literal)
                                && !entry.duplicate_values;
                            any_desc_loop |= entry.has_loop;
                            if entry.distinct_literal {
                                any_desc_distinct_lit = true;
                            } else {
                                any_desc_dynamic = true;
                            }
                        }
                    }
                    if saw_descendant {
                        let resolved = val_ok && all_desc_resolved;
                        return Some(RuntimeIdentity {
                            value,
                            has_dynamic: any_desc_dynamic,
                            all_dynamic_resolved: resolved,
                            has_local_loop: false,
                            has_local_loop_item: false,
                            has_outer_loop: resolved && any_desc_loop,
                            distinct_literal: !any_desc_dynamic
                                && any_desc_distinct_lit
                                && resolved,
                        });
                    }
                    return Some(RuntimeIdentity {
                        value,
                        has_dynamic: false,
                        all_dynamic_resolved: true,
                        has_local_loop: false,
                        has_local_loop_item: false,
                        has_outer_loop: false,
                        distinct_literal: false,
                    });
                }
                let is_dynamic = matches!(root, Some("trigger" | "loop" | "steps"));
                let is_loop = root == Some("loop");
                let is_loop_item = is_loop && path.get(1).is_some_and(|seg| seg == "item");
                if is_loop_item && let Some(ti) = trigger_id {
                    if ti.loop_item_unresolved {
                        return Some(RuntimeIdentity {
                            value,
                            has_dynamic: true,
                            all_dynamic_resolved: false,
                            has_local_loop: false,
                            has_local_loop_item: false,
                            has_outer_loop: false,
                            distinct_literal: false,
                        });
                    }
                    if ti.loop_item_from_template {
                        let rest = &path[2..];
                        let best_prefix = ti
                            .loop_item_entries
                            .iter()
                            .filter(|entry| {
                                !entry.path.iter().any(|seg| seg == "*")
                                    && entry.path.len() <= rest.len()
                                    && entry.path.as_slice() == &rest[..entry.path.len()]
                            })
                            .max_by_key(|entry| entry.path.len());
                        if let Some(entry) = best_prefix {
                            if entry.duplicate_values {
                                return Some(RuntimeIdentity {
                                    value,
                                    has_dynamic: true,
                                    all_dynamic_resolved: false,
                                    has_local_loop: false,
                                    has_local_loop_item: false,
                                    has_outer_loop: false,
                                    distinct_literal: false,
                                });
                            }
                            if entry.distinct_literal {
                                return Some(RuntimeIdentity {
                                    value,
                                    has_dynamic: false,
                                    all_dynamic_resolved: true,
                                    has_local_loop: ti.caller_loop_depth == 0 && val_ok,
                                    has_local_loop_item: false,
                                    has_outer_loop: false,
                                    distinct_literal: val_ok,
                                });
                            }
                            let resolved = val_ok && entry.resolved;
                            let varies_outer = ti.caller_loop_depth == 0 || entry.has_loop;
                            return Some(RuntimeIdentity {
                                value,
                                has_dynamic: true,
                                all_dynamic_resolved: resolved,
                                has_local_loop: resolved,
                                has_local_loop_item: resolved && varies_outer,
                                has_outer_loop: false,
                                distinct_literal: false,
                            });
                        }
                        let mut saw_descendant = false;
                        let mut all_desc_resolved = true;
                        let mut any_desc_loop = false;
                        let mut any_desc_dynamic = false;
                        let mut any_desc_distinct_lit = false;
                        for entry in &ti.loop_item_entries {
                            if !entry.path.iter().any(|seg| seg == "*")
                                && entry.path.len() > rest.len()
                                && &entry.path[..rest.len()] == rest
                            {
                                saw_descendant = true;
                                all_desc_resolved &= (entry.resolved || entry.distinct_literal)
                                    && !entry.duplicate_values;
                                any_desc_loop |= entry.has_loop;
                                if entry.distinct_literal {
                                    any_desc_distinct_lit = true;
                                } else {
                                    any_desc_dynamic = true;
                                }
                            }
                        }
                        if saw_descendant {
                            let resolved = val_ok && all_desc_resolved;
                            let varies_outer = ti.caller_loop_depth == 0 || any_desc_loop;
                            return Some(RuntimeIdentity {
                                value,
                                has_dynamic: any_desc_dynamic,
                                all_dynamic_resolved: resolved,
                                has_local_loop: resolved
                                    && (any_desc_dynamic || ti.caller_loop_depth == 0),
                                has_local_loop_item: resolved && any_desc_dynamic && varies_outer,
                                has_outer_loop: false,
                                distinct_literal: !any_desc_dynamic
                                    && any_desc_distinct_lit
                                    && resolved,
                            });
                        }
                        return Some(RuntimeIdentity {
                            value,
                            has_dynamic: false,
                            all_dynamic_resolved: true,
                            has_local_loop: false,
                            has_local_loop_item: false,
                            has_outer_loop: false,
                            distinct_literal: false,
                        });
                    }
                }
                Some(RuntimeIdentity {
                    value,
                    has_dynamic: is_dynamic,
                    all_dynamic_resolved: !is_dynamic || val_ok,
                    has_local_loop: is_loop && val_ok,
                    has_local_loop_item: is_loop_item && val_ok,
                    has_outer_loop: false,
                    distinct_literal: false,
                })
            }
            Self::Coalesce(args) => {
                for arg in args {
                    let branch = arg.eval_runtime_identity(ctx, trigger_id)?;
                    if !branch.value.is_null() {
                        return Some(branch);
                    }
                }
                Some(RuntimeIdentity {
                    value: Value::Null,
                    has_dynamic: true,
                    all_dynamic_resolved: false,
                    has_local_loop: false,
                    has_local_loop_item: false,
                    has_outer_loop: false,
                    distinct_literal: false,
                })
            }
            Self::Concat(args) => {
                let mut output = String::new();
                let mut has_dynamic = false;
                let mut all_dynamic_resolved = true;
                let mut has_local_loop = false;
                let mut has_local_loop_item = false;
                let mut has_outer_loop = false;
                let mut distinct_literal = false;
                for arg in args {
                    let part = arg.eval_runtime_identity(ctx, trigger_id)?;
                    let piece = stringify(part.value).ok()?;
                    if piece.len() > CANONICAL_MAX_BYTES - output.len() {
                        return None;
                    }
                    output.push_str(&piece);
                    has_dynamic |= part.has_dynamic;
                    all_dynamic_resolved &= part.all_dynamic_resolved;
                    has_local_loop |= part.has_local_loop;
                    has_local_loop_item |= part.has_local_loop_item;
                    has_outer_loop |= part.has_outer_loop;
                    distinct_literal |= part.distinct_literal;
                }
                Some(RuntimeIdentity {
                    value: Value::String(output),
                    has_dynamic,
                    all_dynamic_resolved,
                    has_local_loop,
                    has_local_loop_item,
                    has_outer_loop,
                    distinct_literal: !has_dynamic && distinct_literal,
                })
            }
            Self::Unary(function, inner) => {
                let child = inner.eval_runtime_identity(ctx, trigger_id)?;
                let value = function.apply(child.value).ok()?;
                if matches!(function, Unary::Len | Unary::Int | Unary::ParseFloat) {
                    return Some(RuntimeIdentity {
                        value,
                        has_dynamic: false,
                        all_dynamic_resolved: true,
                        has_local_loop: false,
                        has_local_loop_item: false,
                        has_outer_loop: false,
                        distinct_literal: false,
                    });
                }
                let keeps_identity = value_has_identity(&value);
                Some(RuntimeIdentity {
                    value,
                    has_dynamic: child.has_dynamic,
                    all_dynamic_resolved: child.all_dynamic_resolved
                        && (!child.has_dynamic || keeps_identity),
                    has_local_loop: child.has_local_loop && keeps_identity,
                    has_local_loop_item: child.has_local_loop_item && keeps_identity,
                    has_outer_loop: child.has_outer_loop && keeps_identity,
                    distinct_literal: child.distinct_literal && keeps_identity,
                })
            }
            Self::Call(builtin, args) => {
                let mut evaluated = Vec::with_capacity(args.len());
                let mut any_unresolved = false;
                for arg in args {
                    let child = arg.eval_runtime_identity(ctx, trigger_id)?;
                    if child.has_dynamic && !child.all_dynamic_resolved {
                        any_unresolved = true;
                    }
                    evaluated.push(child.value);
                }
                let value = builtin.apply(evaluated).ok()?;
                Some(RuntimeIdentity {
                    value,
                    has_dynamic: any_unresolved,
                    all_dynamic_resolved: !any_unresolved,
                    has_local_loop: false,
                    has_local_loop_item: false,
                    has_outer_loop: false,
                    distinct_literal: false,
                })
            }
        }
    }

    fn eval(&self, ctx: &Value) -> Result<Value, ExprError> {
        match self {
            Self::Literal(value) => Ok(value.clone()),
            Self::Path(path) => Ok(path
                .iter()
                .try_fold(ctx, |node, key| node.get(key))
                .cloned()
                .unwrap_or(Value::Null)),
            Self::Coalesce(args) => {
                for arg in args {
                    let value = arg.eval(ctx)?;
                    if !value.is_null() {
                        return Ok(value);
                    }
                }
                Ok(Value::Null)
            }
            Self::Concat(args) => {
                let mut output = String::new();
                for arg in args {
                    let piece = stringify(arg.eval(ctx)?)?;
                    if piece.len() > CANONICAL_MAX_BYTES - output.len() {
                        return Err(ExprError::Limit("string output"));
                    }
                    output.push_str(&piece);
                }
                Ok(Value::String(output))
            }
            Self::Unary(function, arg) => function.apply(arg.eval(ctx)?),
            Self::Call(builtin, args) => {
                let mut evaluated = Vec::with_capacity(args.len());
                for arg in args {
                    evaluated.push(arg.eval(ctx)?);
                }
                builtin.apply(evaluated)
            }
        }
    }
}

const MAX_SPLIT_PARTS: usize = 10_000;
const MAX_DECIMAL_SCALE: u8 = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ExactDec {
    mantissa: i128,
    scale: u8,
}

impl ExactDec {
    fn from_value(value: &Value) -> Option<Self> {
        match value {
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    return Some(Self {
                        mantissa: i128::from(i),
                        scale: 0,
                    });
                }
                if let Some(u) = n.as_u64() {
                    return Some(Self {
                        mantissa: i128::from(u),
                        scale: 0,
                    });
                }
                Self::parse_str(&n.to_string())
            }
            _ => None,
        }
    }

    fn parse_str(raw: &str) -> Option<Self> {
        let s = raw.trim();
        if s.is_empty() {
            return None;
        }
        let (neg, rest) = match s.as_bytes()[0] {
            b'-' => (true, &s[1..]),
            b'+' => (false, &s[1..]),
            _ => (false, s),
        };
        if rest.is_empty() {
            return None;
        }
        let (mant_part, exp) = match rest.find(['e', 'E']) {
            Some(pos) => {
                let exp: i32 = rest[pos + 1..].parse().ok()?;
                (&rest[..pos], exp)
            }
            None => (rest, 0),
        };
        let (whole, frac) = match mant_part.split_once('.') {
            Some((w, f)) => {
                if w.is_empty() && f.is_empty() {
                    return None;
                }
                (w, f)
            }
            None => {
                if mant_part.is_empty() {
                    return None;
                }
                (mant_part, "")
            }
        };
        if !whole.bytes().all(|b| b.is_ascii_digit()) || !frac.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let mut digits = String::with_capacity(whole.len() + frac.len());
        digits.push_str(whole);
        digits.push_str(frac);
        let trimmed = digits.trim_start_matches('0');
        if trimmed.is_empty() {
            return Some(Self {
                mantissa: 0,
                scale: 0,
            });
        }
        let mut mantissa = trimmed.parse::<i128>().ok()?;
        let mut scale = i32::try_from(frac.len()).ok()? - exp;
        while scale > 0 && mantissa % 10 == 0 {
            mantissa /= 10;
            scale -= 1;
        }
        if scale < 0 {
            let pow = u32::try_from(-scale).ok()?;
            let factor = 10_i128.checked_pow(pow)?;
            mantissa = mantissa.checked_mul(factor)?;
            scale = 0;
        }
        let scale = u8::try_from(scale).ok()?;
        if scale > MAX_DECIMAL_SCALE {
            return None;
        }
        if neg {
            mantissa = mantissa.checked_neg()?;
        }
        Some(Self { mantissa, scale }.normalize())
    }

    fn normalize(mut self) -> Self {
        if self.mantissa == 0 {
            return Self {
                mantissa: 0,
                scale: 0,
            };
        }
        while self.scale > 0 && self.mantissa % 10 == 0 {
            self.mantissa /= 10;
            self.scale -= 1;
        }
        self
    }

    fn align(self, other: Self) -> Option<(i128, i128, u8)> {
        let scale = self.scale.max(other.scale);
        let a = self
            .mantissa
            .checked_mul(10_i128.checked_pow(u32::from(scale - self.scale))?)?;
        let b = other
            .mantissa
            .checked_mul(10_i128.checked_pow(u32::from(scale - other.scale))?)?;
        Some((a, b, scale))
    }

    fn add(self, other: Self) -> Option<Self> {
        let (a, b, scale) = self.align(other)?;
        Some(
            Self {
                mantissa: a.checked_add(b)?,
                scale,
            }
            .normalize(),
        )
    }

    fn sub(self, other: Self) -> Option<Self> {
        let (a, b, scale) = self.align(other)?;
        Some(
            Self {
                mantissa: a.checked_sub(b)?,
                scale,
            }
            .normalize(),
        )
    }

    fn mul(self, other: Self) -> Option<Self> {
        let scale = self.scale.checked_add(other.scale)?;
        let mut mantissa = self.mantissa.checked_mul(other.mantissa)?;
        let mut s = scale;
        while s > 0 && mantissa % 10 == 0 {
            mantissa /= 10;
            s -= 1;
        }
        if s > MAX_DECIMAL_SCALE {
            return None;
        }
        Some(Self { mantissa, scale: s }.normalize())
    }

    fn round(self, decimals: u8) -> Option<Self> {
        if self.scale <= decimals {
            return Some(self.normalize());
        }
        let drop = u32::from(self.scale - decimals);
        let factor = 10_i128.checked_pow(drop)?;
        let half = factor / 2;
        let quot = self.mantissa / factor;
        let rem = (self.mantissa % factor).abs();
        let rounded = if rem >= half {
            if self.mantissa >= 0 {
                quot.checked_add(1)?
            } else {
                quot.checked_sub(1)?
            }
        } else {
            quot
        };
        Some(
            Self {
                mantissa: rounded,
                scale: decimals,
            }
            .normalize(),
        )
    }

    fn to_value(self) -> Result<Value, ExprError> {
        let d = self.normalize();
        if d.scale == 0 {
            if d.mantissa.unsigned_abs() > canonical::MAX_SAFE_INTEGER as u128 {
                return Err(ExprError::Argument("numeric result out of safe range"));
            }
            return Ok(Value::Number(Number::from(d.mantissa as i64)));
        }
        let neg = d.mantissa < 0;
        let digits = d.mantissa.unsigned_abs().to_string();
        let scale = usize::from(d.scale);
        let mut formatted = String::with_capacity(digits.len() + scale + 3);
        if neg {
            formatted.push('-');
        }
        if digits.len() <= scale {
            formatted.push_str("0.");
            for _ in 0..(scale - digits.len()) {
                formatted.push('0');
            }
            formatted.push_str(&digits);
        } else {
            let split = digits.len() - scale;
            formatted.push_str(&digits[..split]);
            formatted.push('.');
            formatted.push_str(&digits[split..]);
        }
        let f: f64 = formatted
            .parse()
            .map_err(|_| ExprError::Argument("numeric result not representable"))?;
        finite_number_value(f)
    }
}

fn finite_number_value(f: f64) -> Result<Value, ExprError> {
    if !f.is_finite() || f.abs() > canonical::MAX_SAFE_INTEGER as f64 {
        return Err(ExprError::Argument(
            "numeric result must be finite and in safe range",
        ));
    }
    let normalized = if f == 0.0 { 0.0 } else { f };
    if normalized.fract() == 0.0 {
        return Ok(Value::Number(Number::from(normalized as i64)));
    }
    Number::from_f64(normalized)
        .map(Value::Number)
        .ok_or(ExprError::Argument("numeric result must be finite"))
}

fn as_finite_f64(value: &Value) -> Result<f64, ExprError> {
    let f = value
        .as_f64()
        .ok_or(ExprError::Argument("expected a finite number"))?;
    if !f.is_finite() {
        return Err(ExprError::Argument("expected a finite number"));
    }
    Ok(f)
}

fn resolve_slice_index(index: i64, len: usize) -> usize {
    if index < 0 {
        let offset = index.unsigned_abs();
        let len_u64 = len as u64;
        len_u64.saturating_sub(offset) as usize
    } else {
        usize::try_from(index).unwrap_or(len).min(len)
    }
}

fn values_equal(a: &Value, b: &Value) -> bool {
    if a == b {
        return true;
    }
    if let (Some(fa), Some(fb)) = (a.as_f64(), b.as_f64()) {
        return fa.is_finite() && fb.is_finite() && fa == fb;
    }
    match (
        canonical::canonicalize_json(a),
        canonical::canonicalize_json(b),
    ) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

impl Unary {
    fn apply(self, value: Value) -> Result<Value, ExprError> {
        match self {
            Self::Len => Ok(Value::from(match value {
                Value::String(s) => s.chars().count(),
                Value::Array(items) => items.len(),
                Value::Object(fields) => fields.len(),
                _ => {
                    return Err(ExprError::Argument(
                        "len requires a string, array or object",
                    ));
                }
            })),
            Self::Lower | Self::Upper => {
                let text = value
                    .as_str()
                    .ok_or(ExprError::Argument("lower and upper require a string"))?;
                Ok(Value::String(if self == Self::Lower {
                    text.to_lowercase()
                } else {
                    text.to_uppercase()
                }))
            }
            Self::Trim => {
                let text = value
                    .as_str()
                    .ok_or(ExprError::Argument("trim requires a string"))?;
                Ok(Value::String(text.trim().to_owned()))
            }
            Self::Str => stringify(value).map(Value::String),
            Self::Int => integer(&value).map(Value::from).ok_or(ExprError::Argument(
                "int requires a whole number in i64 range or a boolean",
            )),
            Self::ParseFloat => match &value {
                Value::Number(_) => {
                    if let Some(d) = ExactDec::from_value(&value) {
                        d.to_value()
                    } else {
                        finite_number_value(as_finite_f64(&value)?)
                    }
                }
                Value::String(s) => {
                    let trimmed = s.trim();
                    if trimmed.is_empty() {
                        return Err(ExprError::Argument(
                            "parse_float requires a numeric string or number",
                        ));
                    }
                    if let Some(d) = ExactDec::parse_str(trimmed) {
                        return d.to_value();
                    }
                    let f: f64 = trimmed.parse().map_err(|_| {
                        ExprError::Argument("parse_float requires a numeric string or number")
                    })?;
                    finite_number_value(f)
                }
                _ => Err(ExprError::Argument(
                    "parse_float requires a numeric string or number",
                )),
            },
            Self::JsonStringify => canonical::canonicalize_json(&value)
                .map(Value::String)
                .map_err(|err| match err {
                    CanonicalError::Depth => ExprError::Limit("JSON depth"),
                    CanonicalError::Values => ExprError::Limit("JSON value count"),
                    CanonicalError::Bytes => ExprError::Limit("string output"),
                    _ => ExprError::Argument("value cannot be represented as canonical JSON"),
                }),
        }
    }
}

impl Builtin {
    fn apply(self, args: Vec<Value>) -> Result<Value, ExprError> {
        match self {
            Self::Split => {
                let text = args[0]
                    .as_str()
                    .ok_or(ExprError::Argument("split requires two strings"))?;
                let sep = args[1]
                    .as_str()
                    .ok_or(ExprError::Argument("split requires two strings"))?;
                let mut parts = Vec::new();
                let mut total_bytes = 0usize;
                if sep.is_empty() {
                    for ch in text.chars() {
                        if parts.len() == MAX_SPLIT_PARTS {
                            return Err(ExprError::Limit("array output"));
                        }
                        let s = ch.to_string();
                        total_bytes = total_bytes.saturating_add(s.len());
                        if total_bytes > CANONICAL_MAX_BYTES {
                            return Err(ExprError::Limit("string output"));
                        }
                        parts.push(Value::String(s));
                    }
                } else {
                    for piece in text.split(sep) {
                        if parts.len() == MAX_SPLIT_PARTS {
                            return Err(ExprError::Limit("array output"));
                        }
                        total_bytes = total_bytes.saturating_add(piece.len());
                        if total_bytes > CANONICAL_MAX_BYTES {
                            return Err(ExprError::Limit("string output"));
                        }
                        parts.push(Value::String(piece.to_owned()));
                    }
                }
                Ok(Value::Array(parts))
            }
            Self::Join => {
                let items = args[0].as_array().ok_or(ExprError::Argument(
                    "join requires an array and separator string",
                ))?;
                let sep = args[1].as_str().ok_or(ExprError::Argument(
                    "join requires an array and separator string",
                ))?;
                let mut out = String::new();
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        if sep.len() > CANONICAL_MAX_BYTES - out.len() {
                            return Err(ExprError::Limit("string output"));
                        }
                        out.push_str(sep);
                    }
                    let piece = stringify(item.clone())?;
                    if piece.len() > CANONICAL_MAX_BYTES - out.len() {
                        return Err(ExprError::Limit("string output"));
                    }
                    out.push_str(&piece);
                }
                Ok(Value::String(out))
            }
            Self::Replace => {
                let text = args[0]
                    .as_str()
                    .ok_or(ExprError::Argument("replace requires three strings"))?;
                let from = args[1]
                    .as_str()
                    .ok_or(ExprError::Argument("replace requires three strings"))?;
                let to = args[2]
                    .as_str()
                    .ok_or(ExprError::Argument("replace requires three strings"))?;
                let mut out = String::new();
                if from.is_empty() {
                    let boundaries = text.chars().count().saturating_add(1);
                    let needed = boundaries
                        .saturating_mul(to.len())
                        .saturating_add(text.len());
                    if needed > CANONICAL_MAX_BYTES {
                        return Err(ExprError::Limit("string output"));
                    }
                    out.push_str(to);
                    for ch in text.chars() {
                        out.push(ch);
                        out.push_str(to);
                    }
                    return Ok(Value::String(out));
                }
                let mut rest = text;
                while let Some(pos) = rest.find(from) {
                    let head = &rest[..pos];
                    if head.len() > CANONICAL_MAX_BYTES - out.len() {
                        return Err(ExprError::Limit("string output"));
                    }
                    out.push_str(head);
                    if to.len() > CANONICAL_MAX_BYTES - out.len() {
                        return Err(ExprError::Limit("string output"));
                    }
                    out.push_str(to);
                    rest = &rest[pos + from.len()..];
                }
                if rest.len() > CANONICAL_MAX_BYTES - out.len() {
                    return Err(ExprError::Limit("string output"));
                }
                out.push_str(rest);
                Ok(Value::String(out))
            }
            Self::Slice => {
                let start = integer(&args[1])
                    .ok_or(ExprError::Argument("slice start index must be an integer"))?;
                let end = match args.get(2) {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(
                        integer(v)
                            .ok_or(ExprError::Argument("slice end index must be an integer"))?,
                    ),
                };
                match &args[0] {
                    Value::String(s) => {
                        let chars: Vec<char> = s.chars().collect();
                        let len = chars.len();
                        let lo = resolve_slice_index(start, len);
                        let hi = end.map_or(len, |e| resolve_slice_index(e, len));
                        if lo >= hi {
                            Ok(Value::String(String::new()))
                        } else {
                            Ok(Value::String(chars[lo..hi].iter().collect()))
                        }
                    }
                    Value::Array(items) => {
                        let len = items.len();
                        let lo = resolve_slice_index(start, len);
                        let hi = end.map_or(len, |e| resolve_slice_index(e, len));
                        if lo >= hi {
                            Ok(Value::Array(Vec::new()))
                        } else {
                            Ok(Value::Array(items[lo..hi].to_vec()))
                        }
                    }
                    _ => Err(ExprError::Argument("slice requires a string or array")),
                }
            }
            Self::Contains => match &args[0] {
                Value::String(s) => {
                    let needle = args[1].as_str().ok_or(ExprError::Argument(
                        "contains on string requires a string needle",
                    ))?;
                    Ok(Value::Bool(s.contains(needle)))
                }
                Value::Array(items) => Ok(Value::Bool(
                    items.iter().any(|item| values_equal(item, &args[1])),
                )),
                _ => Err(ExprError::Argument(
                    "contains requires a string or array haystack",
                )),
            },
            Self::StartsWith => {
                let text = args[0]
                    .as_str()
                    .ok_or(ExprError::Argument("starts_with requires two strings"))?;
                let prefix = args[1]
                    .as_str()
                    .ok_or(ExprError::Argument("starts_with requires two strings"))?;
                Ok(Value::Bool(text.starts_with(prefix)))
            }
            Self::EndsWith => {
                let text = args[0]
                    .as_str()
                    .ok_or(ExprError::Argument("ends_with requires two strings"))?;
                let suffix = args[1]
                    .as_str()
                    .ok_or(ExprError::Argument("ends_with requires two strings"))?;
                Ok(Value::Bool(text.ends_with(suffix)))
            }
            Self::At => {
                let idx =
                    integer(&args[1]).ok_or(ExprError::Argument("at index must be an integer"))?;
                match &args[0] {
                    Value::Null => Ok(Value::Null),
                    Value::Array(items) => {
                        let resolved = if idx < 0 {
                            let len = i128::try_from(items.len()).unwrap_or(i128::MAX);
                            let pos = len + i128::from(idx);
                            if pos < 0 {
                                return Ok(Value::Null);
                            }
                            usize::try_from(pos).ok()
                        } else {
                            usize::try_from(idx).ok()
                        };
                        Ok(resolved
                            .and_then(|i| items.get(i))
                            .cloned()
                            .unwrap_or(Value::Null))
                    }
                    _ => Err(ExprError::Argument("at requires an array or null")),
                }
            }
            Self::Add => {
                if let (Some(a), Some(b)) = (
                    ExactDec::from_value(&args[0]),
                    ExactDec::from_value(&args[1]),
                ) && let Some(sum) = a.add(b)
                {
                    return sum.to_value();
                }
                finite_number_value(as_finite_f64(&args[0])? + as_finite_f64(&args[1])?)
            }
            Self::Sub => {
                if let (Some(a), Some(b)) = (
                    ExactDec::from_value(&args[0]),
                    ExactDec::from_value(&args[1]),
                ) && let Some(diff) = a.sub(b)
                {
                    return diff.to_value();
                }
                finite_number_value(as_finite_f64(&args[0])? - as_finite_f64(&args[1])?)
            }
            Self::Mul => {
                if let (Some(a), Some(b)) = (
                    ExactDec::from_value(&args[0]),
                    ExactDec::from_value(&args[1]),
                ) && let Some(prod) = a.mul(b)
                {
                    return prod.to_value();
                }
                finite_number_value(as_finite_f64(&args[0])? * as_finite_f64(&args[1])?)
            }
            Self::Div => {
                let a_f = as_finite_f64(&args[0])?;
                let b_f = as_finite_f64(&args[1])?;
                if b_f == 0.0 {
                    return Err(ExprError::Argument("division by zero"));
                }
                if let (Some(a), Some(b)) = (
                    ExactDec::from_value(&args[0]),
                    ExactDec::from_value(&args[1]),
                ) && let Some((an, bn, _)) = a.align(b)
                    && bn != 0
                {
                    if an % bn == 0 {
                        return ExactDec {
                            mantissa: an / bn,
                            scale: 0,
                        }
                        .to_value();
                    }
                    for extra in 1..=MAX_DECIMAL_SCALE {
                        if let Some(factor) = 10_i128.checked_pow(u32::from(extra))
                            && let Some(scaled) = an.checked_mul(factor)
                            && scaled % bn == 0
                        {
                            return ExactDec {
                                mantissa: scaled / bn,
                                scale: extra,
                            }
                            .to_value();
                        }
                    }
                }
                finite_number_value(a_f / b_f)
            }
            Self::Round => {
                let decimals = match args.get(1) {
                    None => 0u8,
                    Some(v) => {
                        let d = integer(v).ok_or(ExprError::Argument(
                            "round decimals must be an integer from 0 to 12",
                        ))?;
                        if !(0..=i64::from(MAX_DECIMAL_SCALE)).contains(&d) {
                            return Err(ExprError::Argument(
                                "round decimals must be an integer from 0 to 12",
                            ));
                        }
                        d as u8
                    }
                };
                if let Some(d) = ExactDec::from_value(&args[0])
                    && let Some(rounded) = d.round(decimals)
                {
                    return rounded.to_value();
                }
                let f = as_finite_f64(&args[0])?;
                let factor = 10_f64.powi(i32::from(decimals));
                let scaled = (f * factor).round();
                finite_number_value(scaled / factor)
            }
        }
    }
}

fn stringify(value: Value) -> Result<String, ExprError> {
    match value {
        Value::Null => Ok(String::new()),
        Value::String(s) if s.len() > CANONICAL_MAX_BYTES => Err(ExprError::Limit("string output")),
        Value::String(s) => Ok(s),
        Value::Number(n) if !n.is_f64() => Ok(n.to_string()),
        Value::Number(n) if n.as_f64() == Some(0.0) => Ok("0".into()),
        Value::Number(n)
            if n.as_f64()
                .is_some_and(|x| x.abs() > canonical::MAX_SAFE_INTEGER as f64) =>
        {
            let x = n.as_f64().unwrap();
            Ok(if x.abs() < 1e21 {
                x.to_string()
            } else {
                n.to_string()
            })
        }
        other => canonical::canonicalize_json(&other).map_err(|err| match err {
            CanonicalError::Depth => ExprError::Limit("JSON depth"),
            CanonicalError::Values => ExprError::Limit("JSON value count"),
            CanonicalError::Bytes => ExprError::Limit("string output"),
            _ => ExprError::Argument("value cannot be represented as canonical JSON"),
        }),
    }
}

fn integer(value: &Value) -> Option<i64> {
    match value {
        Value::Bool(b) => Some(i64::from(*b)),
        Value::Number(n) if n.is_f64() => {
            let f = n.as_f64()?;
            // i64::MAX rounds up to 2^63 in f64. Use an exclusive upper bound.
            (f.fract() == 0.0 && (i64::MIN as f64..-(i64::MIN as f64)).contains(&f))
                .then_some(f as i64)
        }
        Value::Number(n) => n.as_i64(),
        Value::String(s) => {
            let s = s.trim();
            if let Some((whole, fraction)) = s.split_once('.')
                && !fraction.is_empty()
                && fraction.bytes().all(|b| b == b'0')
            {
                return whole.parse().ok();
            }
            s.parse().ok()
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn eval(source: &str) -> Result<Value, ExprError> {
        let context = json!({
            "trigger": {"text":"A😀é", "items":[1, "two"], "absent": null},
            "steps": {"fetch": {"output":{"total":12}}},
            "loop": {"item":{"name":"Blue"}, "index":0},
            "vars": {"region":"west"}
        });
        eval_expr(&parse_expr(source)?, &context)
    }

    #[test]
    fn scopes_and_lazy_dependencies() {
        let source = "coalesce(steps.fetch.output.total, steps.zz, trigger.text, loop.index, steps.fetch, len(null))";
        let parsed = parse_expr(source).unwrap();
        assert_eq!(
            extract_step_refs(&parsed),
            BTreeSet::from(["fetch".into(), "zz".into()])
        );
        assert!(expr_uses_trigger(&parsed) && expr_uses_loop(&parsed));
        assert_eq!(eval(source), Ok(json!(12)));
        let literal = parse_expr("'trigger.id steps.fetch loop.index'").unwrap();
        assert!(extract_step_refs(&literal).is_empty());
        assert!(!expr_uses_trigger(&literal) && !expr_uses_loop(&literal));
        assert_eq!(
            eval("coalesce(trigger.absent.foo, vars.missing, trigger.text.length)"),
            Ok(Value::Null)
        );
        assert_eq!(
            eval("concat(loop.index, ': ', lower(loop.item.name), '/', upper(vars.region))"),
            Ok(json!("0: blue/WEST"))
        );
    }

    #[test]
    fn string_escapes_and_conversions() {
        assert_eq!(
            eval(r#"concat('a\'b\"', "\n\t\r\\😀")"#),
            Ok(json!("a'b\"\n\t\r\\😀"))
        );
        assert_eq!(
            eval("concat(true, false, null, -42, 1.5, 3.0)"),
            Ok(json!("truefalse-421.53"))
        );
        assert_eq!(eval("str(trigger.items)"), Ok(json!(r#"[1,"two"]"#)));
        assert_eq!(
            eval("str(steps.fetch.output)"),
            Ok(json!(r#"{"total":12}"#))
        );
        assert_eq!(eval("len(trigger.text)"), Ok(json!(3)));
        assert_eq!(eval("len(trigger.items)"), Ok(json!(2)));
        assert_eq!(eval("len(trigger)"), Ok(json!(3)));
        assert_eq!(eval(" len ( '😀' ) "), Ok(json!(1)));
        for source in [
            "len(null)",
            "len(false)",
            "len(5)",
            "upper(1)",
            "lower(trigger)",
        ] {
            assert!(
                matches!(eval(source), Err(ExprError::Argument(_))),
                "{source}"
            );
        }
    }

    #[test]
    fn stringify_uses_canonical_json_and_preserves_scalar_integers() {
        for (arg, expected) in [
            ("1e-6", "0.000001"),
            ("-0.0", "0"),
            ("3.0", "3"),
            ("1e20", "100000000000000000000"),
            ("1e21", "1e+21"),
            ("18446744073709551615", "18446744073709551615"),
            ("-9223372036854775808", "-9223372036854775808"),
        ] {
            assert_eq!(eval(&format!("str({arg})")), Ok(json!(expected)));
        }
        let mut value = json!([{"\u{e000}":3.0,"😀":1e-6}]);
        for source in ["str(trigger)", "concat(trigger)"] {
            let expr = parse_expr(source).unwrap();
            assert_eq!(
                eval_expr(&expr, &json!({"trigger":value})),
                Ok(json!("[{\"😀\":0.000001,\"\u{e000}\":3}]"))
            );
        }
        for _ in 0..64 {
            value = Value::Array(vec![value]);
        }
        for source in ["str(trigger)", "concat(trigger)"] {
            let expr = parse_expr(source).unwrap();
            assert!(matches!(
                eval_expr(&expr, &json!({"trigger":value})),
                Err(ExprError::Limit(_))
            ));
        }
    }

    #[test]
    fn structured_string_output_limits_are_expression_errors() {
        let expr = parse_expr("str(trigger)").unwrap();
        for value in [
            Value::Array(vec![Value::Null; canonical::CANONICAL_MAX_VALUES]),
            json!(["x".repeat(CANONICAL_MAX_BYTES)]),
        ] {
            let mut ctx = json!({});
            ctx["trigger"] = value;
            assert!(matches!(eval_expr(&expr, &ctx), Err(ExprError::Limit(_))));
        }
    }

    #[test]
    fn int_is_exact_and_range_checked() {
        for (arg, expected) in [
            ("true", 1),
            ("false", 0),
            ("-42", -42),
            ("-3.0", -3),
            ("1e2", 100),
            ("' 12 '", 12),
            ("'5.00'", 5),
            ("'9223372036854775807'", i64::MAX),
            ("-9223372036854775808", i64::MIN),
        ] {
            assert_eq!(eval(&format!("int({arg})")), Ok(json!(expected)));
        }
        for arg in [
            "null",
            "trigger",
            "trigger.items",
            "'abc'",
            "''",
            "1.25",
            "'1.23'",
            "9223372036854775808",
            "9223372036854775808.0",
            "'-9223372036854775809'",
        ] {
            assert!(eval(&format!("int({arg})")).is_err(), "{arg}");
        }
    }

    #[test]
    fn invalid_paths_and_syntax_do_not_parse() {
        for source in [
            "",
            " ",
            "unknown.x",
            "steps",
            "steps.Bad",
            "steps.step-x",
            "vars",
            "loop",
            "loop.index.key",
            "loop.other",
            "trigger.",
            "trigger..key",
            "trigger.__proto__",
            "steps.constructor.output",
            "vars.some.prototype",
            "loop.item.__proto__.key",
            "trigger[0]",
            "steps.fetch()",
            "unknown(1)",
            "coalesce()",
            "concat()",
            "int(1,2)",
            "str()",
            "len(1",
            "concat(1,)",
            "concat(,1)",
            "concat(1 2)",
            "1 2",
            "1 + 2",
            "'no end",
            "'\\x'",
            "'\\",
            "true()",
            "1e999",
            "NaN",
            "Infinity",
            "1.2.3",
            "é",
            "trigger.😀",
        ] {
            assert!(parse_expr(source).is_err(), "{source}");
        }
    }

    #[test]
    fn budgets_include_call_nodes_and_leaf_values() {
        let nested = |n: usize| format!("{}null{}", "str(".repeat(n), ")".repeat(n));
        let wide = |n: usize| format!("concat({})", vec!["1"; n].join(","));
        let literal = |n: usize| format!("'{}'", "é".repeat(n));
        assert!(parse_expr(&nested(31)).is_ok());
        assert!(parse_expr(&wide(127)).is_ok());
        assert!(parse_expr(&literal(2046)).is_ok());
        for over in [nested(32), wide(128), literal(2047)] {
            assert!(matches!(parse_expr(&over), Err(ExprError::Limit(_))));
        }
    }

    #[test]
    fn runtime_identity_handles_numeric_transforms_in_loop_steps_and_subflow_provenance() {
        let len_with_id = parse_expr("concat(trigger.event_id, ':', len(trigger.items))").unwrap();
        assert!(len_with_id.has_resolved_dynamic_identity(
            &serde_json::json!({"trigger": {"event_id": "evt-1", "items": ["a", "b"]}})
        ));
        assert!(len_with_id.has_resolved_dynamic_identity(
            &serde_json::json!({"trigger": {"event_id": "evt-1", "items": []}})
        ));
        assert!(!len_with_id.has_resolved_dynamic_identity(
            &serde_json::json!({"trigger": {"event_id": "evt-1", "items": null}})
        ));
        let len_only = parse_expr("concat('prefix:', len(trigger.items))").unwrap();
        assert!(
            !len_only.has_resolved_dynamic_identity(
                &serde_json::json!({"trigger": {"items": ["a", "b"]}})
            )
        );
        let int_with_id = parse_expr("concat(trigger.event_id, ':', int(trigger.count))").unwrap();
        assert!(int_with_id.has_resolved_dynamic_identity(
            &serde_json::json!({"trigger": {"event_id": "evt-1", "count": 5}})
        ));

        let step_in_loop = parse_expr("concat(trigger.id, ':', steps.pack.output.idx)").unwrap();
        assert!(
            !step_in_loop.has_resolved_dynamic_identity(&serde_json::json!({
                "trigger": {"id": "evt-1"},
                "loop": {"item": {"id": "item-1"}, "index": 0},
                "steps": {"pack": {"output": {"idx": 0}}}
            }))
        );

        let coal_num = parse_expr("coalesce(loop.index, loop.item.id)").unwrap();
        assert!(coal_num.is_statically_non_string());

        let child_key = parse_expr("concat('sub:', trigger.itemId)").unwrap();
        let raw_input = serde_json::json!({
            "itemId": { "$expr": "concat('item:', loop.item.id)" }
        });
        for bad_item in [
            serde_json::json!({}),
            serde_json::json!({"id": null}),
            serde_json::json!({"id": ""}),
            serde_json::json!({"id": "   "}),
        ] {
            let parent_data = serde_json::json!({"loop": {"item": bad_item, "index": 0}});
            let ti = collect_subflow_trigger_identity(Some(&raw_input), &parent_data, None);
            assert!(!child_key.has_resolved_dynamic_identity_in_context(
                &serde_json::json!({"trigger": {"itemId": "item:"}}),
                Some(&ti),
            ));
        }
        let ok_parent = serde_json::json!({"loop": {"item": {"id": "42"}, "index": 0}});
        let ok_ti = collect_subflow_trigger_identity(Some(&raw_input), &ok_parent, None);
        assert!(child_key.has_resolved_dynamic_identity_in_context(
            &serde_json::json!({"trigger": {"itemId": "item:42"}}),
            Some(&ok_ti),
        ));

        // coalesce(trigger.rows, trigger.backup) preserves field-specific provenance
        let mixed_row_input = serde_json::json!({
            "rows": [
                {
                    "id": "const-id",
                    "customer": { "$expr": "loop.item.customerId" }
                }
            ]
        });
        let outer_ctx = serde_json::json!({"loop": {"item": {"customerId": "cust-1"}, "index": 0}});
        let sub_ti = collect_subflow_trigger_identity(Some(&mixed_row_input), &outer_ctx, None);
        let child_ctx = serde_json::json!({
            "trigger": {
                "rows": [{"id": "const-id", "customer": "cust-1"}],
                "backup": []
            }
        });
        let coalesce_items = serde_json::json!({"$expr": "coalesce(trigger.rows, trigger.backup)"});
        let batch_ti =
            collect_for_each_trigger_identity(Some(&coalesce_items), &child_ctx, Some(&sub_ti));
        let iter_ctx = serde_json::json!({
            "trigger": child_ctx["trigger"],
            "loop": {"item": {"id": "const-id", "customer": "cust-1"}, "index": 0}
        });
        assert!(
            !parse_expr("loop.item.id")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&iter_ctx, batch_ti.as_ref())
        );
        assert!(
            parse_expr("loop.item.customer")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&iter_ctx, batch_ti.as_ref())
        );

        // Step-derived array inside a loop-invoked subflow allows outer+inner key
        let order_input = serde_json::json!({"orderId": {"$expr": "loop.item.orderId"}});
        let outer_order = serde_json::json!({"loop": {"item": {"orderId": "ord-9"}, "index": 0}});
        let order_sub_ti = collect_subflow_trigger_identity(Some(&order_input), &outer_order, None);
        let step_items_ctx = serde_json::json!({
            "trigger": {"orderId": "ord-9"},
            "steps": {"fetch": {"output": {"items": [{"id": "line-1"}]}}}
        });
        let step_items_spec = serde_json::json!({"$expr": "steps.fetch.output.items"});
        let step_batch_ti = collect_for_each_trigger_identity(
            Some(&step_items_spec),
            &step_items_ctx,
            Some(&order_sub_ti),
        );
        let step_iter_ctx = serde_json::json!({
            "trigger": {"orderId": "ord-9"},
            "steps": step_items_ctx["steps"],
            "loop": {"item": {"id": "line-1"}, "index": 0}
        });
        assert!(
            parse_expr("concat(trigger.orderId, ':', loop.item.id)")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&step_iter_ctx, step_batch_ti.as_ref())
        );

        // Two-subflow forwarding preserves field-specific element provenance for constant vs varying siblings
        let forward_input = serde_json::json!({
            "forwardedRows": {"$expr": "coalesce(trigger.rows, trigger.backup)"}
        });
        let sub_b_ti =
            collect_subflow_trigger_identity(Some(&forward_input), &child_ctx, Some(&sub_ti));
        let sub_b_ctx = serde_json::json!({
            "trigger": {
                "forwardedRows": [{"id": "const-id", "customer": "cust-1"}]
            }
        });
        let sub_b_items = serde_json::json!({"$expr": "trigger.forwardedRows"});
        let sub_b_batch_ti =
            collect_for_each_trigger_identity(Some(&sub_b_items), &sub_b_ctx, Some(&sub_b_ti));
        let sub_b_iter_ctx = serde_json::json!({
            "trigger": sub_b_ctx["trigger"],
            "loop": {"item": {"id": "const-id", "customer": "cust-1"}, "index": 0}
        });
        assert!(
            !parse_expr("loop.item.id")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&sub_b_iter_ctx, sub_b_batch_ti.as_ref())
        );
        assert!(
            parse_expr("loop.item.customer")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&sub_b_iter_ctx, sub_b_batch_ti.as_ref())
        );

        // Forwarding loop.item from for_each into a child subflow preserves field-specific provenance
        let row_forward_input = serde_json::json!({"row": {"$expr": "loop.item"}});
        let row_sub_ti = collect_subflow_trigger_identity(
            Some(&row_forward_input),
            &sub_b_iter_ctx,
            sub_b_batch_ti.as_ref(),
        );
        let row_sub_ctx = serde_json::json!({
            "trigger": {"row": {"id": "const-id", "customer": "cust-1"}}
        });
        assert!(
            !parse_expr("trigger.row.id")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&row_sub_ctx, Some(&row_sub_ti))
        );
        assert!(
            parse_expr("trigger.row.customer")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&row_sub_ctx, Some(&row_sub_ti))
        );

        // Heterogeneous array template (1 dynamic + 2 fixed literal elements) must NOT establish dynamic identity
        let mixed_array_spec = serde_json::json!([
            {"id": {"$expr": "trigger.id"}},
            {"id": "fixed"},
            {"id": "fixed"}
        ]);
        let mixed_root_ctx = serde_json::json!({"trigger": {"id": "evt-1"}});
        let mixed_batch_ti =
            collect_for_each_trigger_identity(Some(&mixed_array_spec), &mixed_root_ctx, None);
        let mixed_iter_ctx = serde_json::json!({
            "trigger": {"id": "evt-1"},
            "loop": {"item": {"id": "fixed"}, "index": 1}
        });
        assert!(
            !parse_expr("loop.item.id")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&mixed_iter_ctx, mixed_batch_ti.as_ref())
        );
        let mixed_sub_in = serde_json::json!({"row": {"$expr": "loop.item"}});
        let mixed_sub_ti = collect_subflow_trigger_identity(
            Some(&mixed_sub_in),
            &mixed_iter_ctx,
            mixed_batch_ti.as_ref(),
        );
        assert!(
            !parse_expr("trigger.row.id")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(
                    &serde_json::json!({"trigger": {"row": {"id": "fixed"}}}),
                    Some(&mixed_sub_ti),
                )
        );

        // Constant literal field in an array template with dynamic sibling must NOT satisfy loop identity even with dynamic trigger prefix
        let literal_id_spec = serde_json::json!([
            {"id": "fixed", "customer": {"$expr": "trigger.a"}},
            {"id": "fixed", "customer": {"$expr": "trigger.b"}}
        ]);
        let literal_root_ctx = serde_json::json!({"trigger": {"id": "evt-1", "a": "A", "b": "B"}});
        let literal_batch_ti =
            collect_for_each_trigger_identity(Some(&literal_id_spec), &literal_root_ctx, None);
        let literal_iter_ctx = serde_json::json!({
            "trigger": {"id": "evt-1", "a": "A", "b": "B"},
            "loop": {"item": {"id": "fixed", "customer": "A"}, "index": 0}
        });
        assert!(
            !parse_expr("concat(trigger.id, ':', loop.item.id)")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(
                    &literal_iter_ctx,
                    literal_batch_ti.as_ref(),
                )
        );
        assert!(
            parse_expr("concat(trigger.id, ':', loop.item.customer)")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(
                    &literal_iter_ctx,
                    literal_batch_ti.as_ref(),
                )
        );

        // Repeated dynamic array bindings (same $expr or distinct $exprs resolving to equal values) must NOT establish loop identity
        let dup_expr_spec = serde_json::json!([
            {"id": {"$expr": "trigger.account"}, "customer": {"$expr": "trigger.a"}},
            {"id": {"$expr": "trigger.account"}, "customer": {"$expr": "trigger.b"}}
        ]);
        let dup_root_ctx =
            serde_json::json!({"trigger": {"id": "ev1", "account": "shop1", "a": "A", "b": "B"}});
        let dup_batch_ti =
            collect_for_each_trigger_identity(Some(&dup_expr_spec), &dup_root_ctx, None);
        let dup_iter_ctx = serde_json::json!({
            "trigger": dup_root_ctx["trigger"],
            "loop": {"item": {"id": "shop1", "customer": "A"}, "index": 0}
        });
        assert!(
            !parse_expr("concat(trigger.id, ':', loop.item.id)")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&dup_iter_ctx, dup_batch_ti.as_ref())
        );
        assert!(
            parse_expr("concat(trigger.id, ':', loop.item.customer)")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&dup_iter_ctx, dup_batch_ti.as_ref())
        );

        // Distinct expressions resolving to identical runtime values are also rejected
        let equal_expr_spec = serde_json::json!([
            {"id": {"$expr": "trigger.x"}},
            {"id": {"$expr": "trigger.y"}}
        ]);
        let equal_ctx = serde_json::json!({"trigger": {"id": "ev1", "x": "shop1", "y": "shop1"}});
        let equal_batch_ti =
            collect_for_each_trigger_identity(Some(&equal_expr_spec), &equal_ctx, None);
        let equal_iter = serde_json::json!({
            "trigger": equal_ctx["trigger"],
            "loop": {"item": {"id": "shop1"}, "index": 0}
        });
        assert!(
            !parse_expr("concat(trigger.id, ':', loop.item.id)")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(&equal_iter, equal_batch_ti.as_ref())
        );

        // Pairwise-distinct literal array fields satisfy loop identity with dynamic prefix, not alone
        let distinct_lit_spec = serde_json::json!([{"id": "a"}, {"id": "b"}]);
        let distinct_lit_ti =
            collect_for_each_trigger_identity(Some(&distinct_lit_spec), &dup_root_ctx, None);
        let distinct_lit_iter = serde_json::json!({
            "trigger": dup_root_ctx["trigger"],
            "loop": {"item": {"id": "a"}, "index": 0}
        });
        assert!(
            parse_expr("concat(trigger.id, ':', loop.item.id)")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(
                    &distinct_lit_iter,
                    distinct_lit_ti.as_ref(),
                )
        );
        assert!(
            !parse_expr("loop.item.id")
                .unwrap()
                .has_resolved_dynamic_identity_in_context(
                    &distinct_lit_iter,
                    distinct_lit_ti.as_ref(),
                )
        );
    }

    #[test]
    fn commerce_expr_functions_are_pure_deterministic_and_bounded() {
        let ctx = json!({
            "trigger": {
                "title": "  VIP Order #42  ",
                "tags": "vip, priority, wholesale",
                "items": [{"sku": "SKU-1", "price": "19.99"}, {"sku": "SKU-2", "price": "0.01"}],
                "nums": [10, 20, 30],
                "null_list": null
            }
        });
        let run = |src: &str| eval_expr(&parse_expr(src).unwrap(), &ctx);

        assert_eq!(run("trim(trigger.title)"), Ok(json!("VIP Order #42")));
        assert_eq!(
            run("split(trigger.tags, ', ')"),
            Ok(json!(["vip", "priority", "wholesale"]))
        );
        assert_eq!(run("split('ab', '')"), Ok(json!(["a", "b"])));
        assert_eq!(
            run("join(split(trigger.tags, ', '), '|')"),
            Ok(json!("vip|priority|wholesale"))
        );
        assert_eq!(
            run("replace(trim(trigger.title), 'VIP', 'Gold')"),
            Ok(json!("Gold Order #42"))
        );
        assert_eq!(run("slice('A😀éZ', 1, 3)"), Ok(json!("😀é")));
        assert_eq!(run("slice('abcdef', -2)"), Ok(json!("ef")));
        assert_eq!(run("slice(trigger.nums, 1, 3)"), Ok(json!([20, 30])));
        assert_eq!(run("slice(trigger.nums, -1)"), Ok(json!([30])));
        assert_eq!(run("contains(trigger.title, 'VIP')"), Ok(json!(true)));
        assert_eq!(run("contains(trigger.nums, 20)"), Ok(json!(true)));
        assert_eq!(run("contains(trigger.nums, 20.0)"), Ok(json!(true)));
        assert_eq!(run("contains(trigger.nums, 99)"), Ok(json!(false)));
        assert_eq!(
            run("starts_with(trim(trigger.title), 'VIP')"),
            Ok(json!(true))
        );
        assert_eq!(
            run("ends_with(trim(trigger.title), '#42')"),
            Ok(json!(true))
        );
        assert_eq!(run("at(trigger.nums, 0)"), Ok(json!(10)));
        assert_eq!(run("at(trigger.nums, -1)"), Ok(json!(30)));
        assert_eq!(run("at(trigger.nums, 9)"), Ok(Value::Null));
        assert_eq!(run("at(trigger.null_list, 0)"), Ok(Value::Null));

        assert_eq!(run("add(0.1, 0.2)"), Ok(json!(0.3)));
        assert_eq!(run("add(19.99, 0.01)"), Ok(json!(20)));
        assert_eq!(run("sub(20, 0.01)"), Ok(json!(19.99)));
        assert_eq!(run("mul(19.99, 3)"), Ok(json!(59.97)));
        assert_eq!(run("div(10, 4)"), Ok(json!(2.5)));
        assert_eq!(run("div(10, 2)"), Ok(json!(5)));
        assert!(matches!(run("div(10, 0)"), Err(ExprError::Argument(_))));

        assert_eq!(run("round(19.995, 2)"), Ok(json!(20)));
        assert_eq!(run("round(19.994, 2)"), Ok(json!(19.99)));
        assert_eq!(run("round(2.5)"), Ok(json!(3)));
        assert_eq!(run("round(-2.5)"), Ok(json!(-3)));
        assert_eq!(run("parse_float(' 19.99 ')"), Ok(json!(19.99)));
        assert_eq!(run("parse_float('42')"), Ok(json!(42)));
        assert!(matches!(
            run("parse_float('NaN')"),
            Err(ExprError::Argument(_))
        ));
        assert!(matches!(
            run("parse_float('Infinity')"),
            Err(ExprError::Argument(_))
        ));
        assert_eq!(
            run("json_stringify(at(trigger.items, 0))"),
            Ok(json!("{\"price\":\"19.99\",\"sku\":\"SKU-1\"}"))
        );

        let big = "a".repeat(200_000);
        let big_ctx = json!({"trigger": {"s": big, "rep": "b".repeat(1000)}});
        assert!(matches!(
            eval_expr(
                &parse_expr("replace(trigger.s, 'a', trigger.rep)").unwrap(),
                &big_ctx
            ),
            Err(ExprError::Limit(_))
        ));
    }
}
