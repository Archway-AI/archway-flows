mod ecma_regex;
mod graph;
pub mod secrets;
mod wave4;

pub use ecma_regex::{is_ecma_whitespace, trim_ecma_whitespace};

use crate::{canonical, expr, filter, ir::*};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ValidateOptions {
    pub strict_tools: bool,
    pub allow_legacy_code: bool,
    pub allow_legacy_triggers: bool,
    pub allow_legacy_http: bool,
    pub allow_legacy_wave4: bool,
    pub allow_legacy_patterns: bool,
    pub allow_legacy_approvals: bool,
    pub allow_legacy_whitespace: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Error,
    Warning,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ValidationIssue {
    pub code: String,
    pub severity: Severity,
    pub path: String,
    pub node_id: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ValidationReport {
    pub valid: bool,
    pub errors: Vec<ValidationIssue>,
    pub warnings: Vec<ValidationIssue>,
}

impl ValidationReport {
    fn error(&mut self, code: &str, path: &str, id: Option<&str>, message: &str) {
        self.valid = false;
        self.errors.push(ValidationIssue {
            code: code.into(),
            severity: Severity::Error,
            path: path.into(),
            node_id: id.map(str::to_owned),
            message: message.into(),
        });
    }

    fn stale(&mut self, path: &str, id: &str) {
        self.warnings.push(ValidationIssue {
            code: "STALE_TRIGGER_AFTER_WAIT".into(),
            severity: Severity::Warning,
            path: path.into(),
            node_id: Some(id.into()),
            message: "A path from a wait or approval reads mutable trigger data without a refresh."
                .into(),
        });
    }
}

pub fn validate_flow(def: &FlowDefinitionV1) -> ValidationReport {
    validate_flow_value(&serde_json::to_value(def).expect("flow fields are JSON values"))
}

pub fn validate_flow_value(raw: &Value) -> ValidationReport {
    validate_flow_with_schemas(raw, &BTreeMap::new())
}

/// Schemas are keyed by tool name and may be either input schemas or full
/// Connect tool descriptions. A dynamic args expression is resolved at runtime.
pub fn validate_flow_with_schemas(
    raw: &Value,
    schemas: &BTreeMap<String, Value>,
) -> ValidationReport {
    validate_flow_with_schemas_opts(raw, schemas, ValidateOptions::default())
}

pub fn validate_flow_with_schemas_opts(
    raw: &Value,
    schemas: &BTreeMap<String, Value>,
    options: ValidateOptions,
) -> ValidationReport {
    let mut memo = graph::SubflowValidationMemo::default();
    validate_definition(
        raw,
        graph::CheckContext {
            connect_profile_slug: "",
            schemas,
            external_subflows: None,
            options,
            depth: 0,
            caller_loop: None,
        },
        false,
        &mut memo,
    )
}

pub fn validate_flow_with_schemas_and_subflows_opts(
    raw: &Value,
    schemas: &BTreeMap<String, Value>,
    external_subflows: &BTreeMap<String, Value>,
    options: ValidateOptions,
) -> ValidationReport {
    let mut memo = graph::SubflowValidationMemo::default();
    validate_definition(
        raw,
        graph::CheckContext {
            connect_profile_slug: "",
            schemas,
            external_subflows: Some(external_subflows),
            options,
            depth: 0,
            caller_loop: None,
        },
        false,
        &mut memo,
    )
}

pub const MAX_SUBFLOW_DEPTH: usize = 4;
pub const MAX_SUBFLOW_EXPANSIONS: usize = 64;

fn validate_definition(
    raw: &Value,
    ctx: graph::CheckContext<'_>,
    inspect_secrets: bool,
    memo: &mut graph::SubflowValidationMemo,
) -> ValidationReport {
    let schemas = ctx.schemas;
    let external_subflows = ctx.external_subflows;
    let options = ctx.options;
    let depth = ctx.depth;
    let caller_loop = ctx.caller_loop;
    let mut report = ValidationReport {
        valid: true,
        errors: vec![],
        warnings: vec![],
    };
    if (depth == 0 || inspect_secrets)
        && let Err(code) = secrets::inspect(raw)
    {
        let message = match code {
            "JSON_DEPTH" => "Flow exceeds the JSON nesting limit.",
            "INVALID_SECRET_REF" => "Expected a supported $secretRef scheme and path.",
            _ => "Replace embedded credentials with a portable $secretRef.",
        };
        report.error(code, "$", None, message);
        return report;
    }
    preflight(raw, options, &mut report);
    if !report.valid {
        return report;
    }
    let Ok(def) = FlowDefinitionV1::deserialize(raw) else {
        for (i, node) in array(&raw["nodes"]).iter().enumerate() {
            if NodeSpec::deserialize(node).is_err() {
                report.error(
                    "INVALID_NODE",
                    &format!("nodes[{i}]"),
                    node["id"].as_str(),
                    "Unknown node type or missing or malformed node configuration.",
                );
            }
        }
        if report.valid {
            report.error(
                "INVALID_DEFINITION",
                "$",
                None,
                "Expected a v1 flow envelope, trigger, nodes and edges.",
            );
        }
        return report;
    };
    envelope(&def, schemas, options, &mut report);
    let trigger = &def.trigger.id;
    expressions(
        &raw["trigger"],
        "trigger",
        trigger,
        &Provenance::default(),
        false,
        None,
        &mut report,
    );
    let mut checker = graph::Checker::new(
        trigger,
        graph::CheckContext {
            connect_profile_slug: &def.tenant.connect_profile_slug,
            schemas,
            external_subflows,
            options,
            depth,
            caller_loop,
        },
        memo,
        &mut report,
    );
    checker.check(&def, raw);
    report
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn preflight(raw: &Value, options: ValidateOptions, report: &mut ValidationReport) {
    let nodes = array(&raw["nodes"]);
    if !(1..=200).contains(&nodes.len()) || array(&raw["edges"]).len() > 400 {
        report.error(
            "GRAPH_SIZE",
            "$",
            None,
            "Expected 1–200 nodes and at most 400 edges.",
        );
        return;
    }
    // Serde structs may deserialize from positional arrays. These fields
    // have to be JSON objects in the public v1 schema.
    for path in [
        "/tenant",
        "/tenant/consentPolicy",
        "/trigger",
        "/pinData",
        "/ui",
    ] {
        if raw.pointer(path).is_some_and(|v| !v.is_object()) {
            report.error("INVALID_FIELD", path, None, "Expected a JSON object.");
        }
    }
    check_edges(&raw["edges"], "edges", report);
    // JSON Schema optional fields can be absent, but do not accept null.
    for path in [
        "/description",
        "/errorFlowSlug",
        "/tenant/consentPolicy/cancelOnWithdrawal",
        "/trigger/eventName",
        "/trigger/cron",
        "/trigger/timezone",
        "/trigger/idempotencyKey",
    ] {
        if raw.pointer(path).is_some_and(Value::is_null) {
            report.error(
                "INVALID_FIELD",
                path,
                None,
                "Optional field cannot be null.",
            );
        }
    }
    if let Some(filter) = raw["trigger"].get("filter") {
        check_filter(
            filter,
            "trigger.filter",
            raw["trigger"]["id"].as_str(),
            report,
        );
    }
    let profile = raw
        .pointer("/tenant/connectProfileSlug")
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut pending = vec![(
        raw["trigger"]["id"].as_str(),
        nodes,
        String::from("nodes"),
        raw.get("edges").filter(|edges| !edges.is_null()),
    )];
    let mut count = 0;
    while let Some((entry, group, path, edges)) = pending.pop() {
        let approvals = approval_nodes(group);
        let scopes = item_loop_scopes(group, edges);
        count += group.len();
        if count > 200 {
            report.error(
                "GRAPH_SIZE",
                &path,
                None,
                "Too many nodes including loop bodies.",
            );
            return;
        }
        for (i, node) in group.iter().enumerate() {
            let id = node["id"].as_str();
            let base = format!("{path}[{i}]");
            if !node.is_object() {
                report.error("INVALID_NODE", &base, None, "Expected a node object.");
                continue;
            }
            if !options.allow_legacy_http && node.get("sideEffects").is_some_and(Value::is_null) {
                report.error(
                    "INVALID_SIDE_EFFECTS",
                    &format!("{base}.sideEffects"),
                    id,
                    "sideEffects cannot be null.",
                );
            }
            if !options.allow_legacy_http && node.get("idempotencyKey").is_some_and(Value::is_null)
            {
                report.error(
                    "INVALID_IDEMPOTENCY_KEY",
                    &format!("{base}.idempotencyKey"),
                    id,
                    "idempotencyKey cannot be null.",
                );
            }
            if !options.allow_legacy_wave4 {
                wave4::check_node(
                    node,
                    &base,
                    id,
                    profile,
                    options.allow_legacy_patterns,
                    options.allow_legacy_approvals,
                    options.allow_legacy_whitespace,
                    report,
                );
            }
            match node["type"].as_str() {
                Some("query" | "refresh_entity")
                    if node.get("sideEffects").is_some_and(|value| value != "none") =>
                {
                    report.error(
                        "INVALID_SIDE_EFFECTS",
                        &format!("{base}.sideEffects"),
                        id,
                        "Queries and entity refreshes must be read-only.",
                    );
                }
                Some("llm") if node.get("sideEffects").is_some_and(|value| value != "none") => {
                    report.error(
                        "INVALID_SIDE_EFFECTS",
                        &format!("{base}.sideEffects"),
                        id,
                        "LLM nodes are pure generation and must declare sideEffects none if provided.",
                    );
                }
                Some("branch") => {
                    check_condition(&node["condition"], &format!("{base}.condition"), id, report)
                }
                Some("code") => check_code(node, &base, id, options, report),
                Some("approval") => check_approval(node, &base, id, options, report),
                Some("agent") => {
                    check_agent_bounds(node, &base, id, options, report);
                    check_governed_agent(
                        node,
                        &base,
                        id,
                        &approvals_in_scope(&approvals, &scopes, id),
                        entry,
                        group,
                        edges,
                        options,
                        report,
                    );
                }
                Some("agent_loop") => check_agent_loop(
                    node,
                    &base,
                    id,
                    &approvals_in_scope(&approvals, &scopes, id),
                    entry,
                    group,
                    edges,
                    options,
                    report,
                ),
                Some("hold_until") => {
                    if let Some(f) = node.get("filter") {
                        check_filter(f, &format!("{base}.filter"), id, report);
                    }
                }
                Some("switch") => {
                    for (j, case) in array(&node["cases"]).iter().enumerate() {
                        if let Some(c) = case.get("condition").or_else(|| case.get("when")) {
                            check_condition(c, &format!("{base}.cases[{j}].condition"), id, report);
                        }
                    }
                }
                Some("for_each") => {
                    if let Some(body) = node.get("body") {
                        let (body_entry, children, body_edges, body_path) = if body.is_array() {
                            let children = array(body);
                            let body_entry = children
                                .first()
                                .and_then(|child| child.get("id"))
                                .and_then(Value::as_str);
                            (body_entry, children, None, format!("{base}.body"))
                        } else {
                            check_edges(&body["edges"], &format!("{base}.body.edges"), report);
                            let children = array(&body["nodes"]);
                            let body_entry =
                                body.get("entry").and_then(Value::as_str).or_else(|| {
                                    children
                                        .first()
                                        .and_then(|child| child.get("id"))
                                        .and_then(Value::as_str)
                                });
                            (
                                body_entry,
                                children,
                                body.get("edges").filter(|edges| !edges.is_null()),
                                format!("{base}.body.nodes"),
                            )
                        };
                        let governs_agent = children.iter().any(|child| {
                            matches!(
                                child.get("type").and_then(Value::as_str),
                                Some("agent_loop")
                            ) || (child.get("type").and_then(Value::as_str) == Some("agent")
                                && child.get("allowGovernedWrites").and_then(Value::as_bool)
                                    == Some(true))
                        });
                        if body_edges.is_none() && governs_agent {
                            for (j, child) in children.iter().enumerate() {
                                if child.get("type").and_then(Value::as_str) == Some("approval") {
                                    report.error(
                                        "INVALID_APPROVAL_SCOPE",
                                        &format!("{body_path}[{j}]"),
                                        child.get("id").and_then(Value::as_str),
                                        "An approval inside a for_each body requires an explicit graph-form body whose edges route its approved port to each governed step.",
                                    );
                                }
                            }
                        }
                        pending.push((body_entry, children, body_path, body_edges));
                    }
                }
                _ => {}
            }
        }
    }
}

fn check_edges(edges: &Value, path: &str, report: &mut ValidationReport) {
    if array(edges).iter().any(|e| !e.is_object()) {
        report.error("INVALID_EDGE", path, None, "Each edge must be an object.");
    }
}

fn check_condition(condition: &Value, path: &str, id: Option<&str>, report: &mut ValidationReport) {
    if !is_expression(condition) {
        check_filter(condition, path, id, report);
    }
}

const MAX_INLINE_CODE_BYTES: usize = 512 * 1024;

fn trim_ascii_ws(s: &str) -> &str {
    s.trim_matches(|c: char| matches!(c, ' ' | '\t' | '\n' | '\r'))
}

pub(crate) fn safe_integer_value(value: &Value) -> Option<i64> {
    if let Some(n) = value.as_i64() {
        return (n.unsigned_abs() <= canonical::MAX_SAFE_INTEGER as u64).then_some(n);
    }
    if let Some(f) = value.as_f64() {
        const MAX: f64 = canonical::MAX_SAFE_INTEGER as f64;
        if f.is_finite()
            && f.fract() == 0.0
            && (-MAX..=MAX).contains(&f)
            && !(f == 0.0 && f.is_sign_negative())
        {
            return Some(f as i64);
        }
    }
    None
}

fn valid_transform_spec(spec: &Value) -> bool {
    match spec {
        Value::String(name) => name == "Identity",
        Value::Object(map) if map.len() == 1 => {
            if map.contains_key("Constant") {
                true
            } else if let Some(Value::Object(wrap)) = map.get("Wrap") {
                wrap.len() == 1
                    && wrap
                        .get("key")
                        .and_then(Value::as_str)
                        .is_some_and(|key| !key.is_empty())
            } else if let Some(Value::Object(arith)) = map.get("IntArithmetic") {
                arith.len() == 2
                    && matches!(
                        arith.get("op").and_then(Value::as_str),
                        Some("Add" | "Sub" | "Mul")
                    )
                    && arith.get("operand").and_then(safe_integer_value).is_some()
            } else {
                false
            }
        }
        _ => false,
    }
}

fn check_code(
    node: &Value,
    path: &str,
    id: Option<&str>,
    options: ValidateOptions,
    report: &mut ValidationReport,
) {
    if options.allow_legacy_code {
        return;
    }
    let has_code = node.get("code").is_some();
    let has_wasm = node.get("wasmBase64").is_some();
    let has_transform = node.get("transformSpec").is_some();
    let source_count = usize::from(has_code) + usize::from(has_wasm) + usize::from(has_transform);
    if source_count != 1 {
        report.error(
            "INVALID_CODE",
            path,
            id,
            "Code node must specify exactly one of code, wasmBase64, or transformSpec.",
        );
    }
    if let Some(code) = node.get("code") {
        match code.as_str() {
            Some(text)
                if !trim_ascii_ws(text).is_empty() && text.len() <= MAX_INLINE_CODE_BYTES => {}
            _ => report.error(
                "INVALID_CODE",
                &format!("{path}.code"),
                id,
                "Inline code must be a non-empty string within the 512 KiB limit.",
            ),
        }
    }
    if let Some(wasm) = node.get("wasmBase64")
        && wasm
            .as_str()
            .is_none_or(|text| trim_ascii_ws(text).is_empty())
    {
        report.error(
            "INVALID_CODE",
            &format!("{path}.wasmBase64"),
            id,
            "wasmBase64 must be a non-empty string.",
        );
    }
    if let Some(spec) = node.get("transformSpec")
        && !valid_transform_spec(spec)
    {
        report.error(
            "INVALID_CODE",
            &format!("{path}.transformSpec"),
            id,
            "Unsupported transformSpec for code node.",
        );
    }
    if let Some(language) = node.get("language") {
        let valid = if has_code {
            matches!(
                language.as_str(),
                Some("javascript" | "js" | "typescript" | "ts")
            )
        } else {
            matches!(language.as_str(), Some("wasm"))
        };
        if !valid {
            report.error(
                "INVALID_CODE",
                &format!("{path}.language"),
                id,
                "Unsupported language for code node source.",
            );
        }
    }
}

fn is_expression(value: &Value) -> bool {
    value
        .as_object()
        .is_some_and(|map| map.len() == 1 && map.get("$expr").is_some_and(Value::is_string))
}

pub const AGENT_LOOP_MAX_INSTRUCTION_CHARS: usize = 16_000;
pub const AGENT_LOOP_MAX_TOOLS: usize = 32;
pub const AGENT_LOOP_MAX_STOP_PHRASE_CHARS: usize = 256;
pub const AGENT_LOOP_TURNS: std::ops::RangeInclusive<i64> = 1..=25;
pub const AGENT_LOOP_TOKENS: std::ops::RangeInclusive<i64> = 512..=200_000;
pub const AGENT_LOOP_TIMEOUT_MS: std::ops::RangeInclusive<i64> = 1_000..=300_000;
pub const AGENT_LOOP_TOOL_OUTPUT_BYTES: std::ops::RangeInclusive<i64> = 1..=524_288;
pub const AGENT_LOOP_TEMPERATURE: std::ops::RangeInclusive<f64> = 0.0..=2.0;
pub const AGENT_TASK_QUEUE: &str = "flows-agent";
pub const AGENT_MAX_MODEL_CHARS: usize = 128;

fn valid_agent_task_queue(value: &Value) -> bool {
    value.as_str() == Some(AGENT_TASK_QUEUE)
}

fn valid_agent_model(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        !trim_ecma_whitespace(s).is_empty()
            && s.chars().count() <= AGENT_MAX_MODEL_CHARS
            && !s.bytes().any(|b| b <= 0x1f || b == 0x7f)
    })
}

pub(crate) fn agent_loop_text(
    value: &Value,
    max_chars: usize,
    allow_legacy_approvals: bool,
    allow_legacy_whitespace: bool,
) -> bool {
    fn trim_str(text: &str, allow_legacy_whitespace: bool) -> &str {
        if allow_legacy_whitespace {
            text.trim()
        } else {
            trim_ecma_whitespace(text)
        }
    }
    match value {
        Value::String(text) => {
            !trim_str(text, allow_legacy_whitespace).is_empty() && text.chars().count() <= max_chars
        }
        other if allow_legacy_approvals => is_expression(other),
        other => match inspect_approval_expr(other) {
            StaticApprovalExpr::Dynamic => true,
            StaticApprovalExpr::Static(Value::String(text)) => {
                !trim_str(&text, allow_legacy_whitespace).is_empty()
                    && text.chars().count() <= max_chars
            }
            _ => false,
        },
    }
}

fn agent_loop_dynamic_key(value: &Value) -> bool {
    let Some(source) = value
        .as_object()
        .filter(|map| map.len() == 1)
        .and_then(|map| map.get("$expr"))
        .and_then(Value::as_str)
    else {
        return false;
    };
    expr::parse_expr(source).is_ok_and(|expr| expr.is_dynamic())
}

fn agent_loop_tools(value: &Value) -> Option<BTreeSet<&str>> {
    let names = value.as_array()?;
    let unique: BTreeSet<&str> = names
        .iter()
        .filter_map(Value::as_str)
        .filter(|name| valid_tool_name(name))
        .collect();
    ((1..=AGENT_LOOP_MAX_TOOLS).contains(&names.len()) && unique.len() == names.len())
        .then_some(unique)
}

type ApprovalNodes<'a> = BTreeMap<&'a str, &'a Value>;
type LoopScopes<'a> = BTreeMap<&'a str, BTreeSet<&'a str>>;

fn approval_nodes(nodes: &[Value]) -> ApprovalNodes<'_> {
    nodes
        .iter()
        .filter(|node| node.get("type").and_then(Value::as_str) == Some("approval"))
        .filter_map(|node| node.get("id").and_then(Value::as_str).map(|id| (id, node)))
        .collect()
}

fn item_loop_scopes<'a>(nodes: &'a [Value], edges: Option<&'a Value>) -> LoopScopes<'a> {
    let mut scopes = LoopScopes::new();
    let Some(edges) = edges else { return scopes };
    let mut outgoing: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    let mut item_targets: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for edge in array(edges) {
        let (Some(from), Some(port), Some(to)) = (
            edge.get("from").and_then(Value::as_str),
            edge.get("port").and_then(Value::as_str),
            edge.get("to").and_then(Value::as_str),
        ) else {
            continue;
        };
        outgoing.entry(from).or_default().push(to);
        if port == "item" {
            item_targets.entry(from).or_default().push(to);
        }
    }
    for node in nodes {
        if node.get("type").and_then(Value::as_str) != Some("for_each") {
            continue;
        }
        let Some(loop_id) = node.get("id").and_then(Value::as_str) else {
            continue;
        };
        let mut seen = BTreeSet::new();
        let mut stack = item_targets.get(loop_id).cloned().unwrap_or_default();
        while let Some(current) = stack.pop() {
            if !seen.insert(current) {
                continue;
            }
            scopes.entry(current).or_default().insert(loop_id);
            if let Some(next) = outgoing.get(current) {
                stack.extend(next.iter().copied());
            }
        }
    }
    scopes
}

fn approvals_in_scope<'a>(
    approvals: &ApprovalNodes<'a>,
    scopes: &LoopScopes<'a>,
    id: Option<&str>,
) -> ApprovalNodes<'a> {
    let empty = BTreeSet::new();
    let scope = id.and_then(|node| scopes.get(node)).unwrap_or(&empty);
    approvals
        .iter()
        .filter(|(approval, _)| scopes.get(*approval).unwrap_or(&empty) == scope)
        .map(|(approval, node)| (*approval, *node))
        .collect()
}

const APPROVAL_EXPIRY_RANGE: std::ops::RangeInclusive<i64> = 1..=604_800;
const AGENT_MAX_TOOLS: usize = 64;
const AGENT_STEPS: std::ops::RangeInclusive<i64> = 1..=25;
const AGENT_TIMEOUT_MS: std::ops::RangeInclusive<i64> = 100..=300_000;
const AGENT_TOTAL_TOKENS: std::ops::RangeInclusive<i64> = 1..=250_000;
const AGENT_OUTPUT_TOKENS: std::ops::RangeInclusive<i64> = 1..=250_000;
const AGENT_TOOL_OUTPUT_BYTES: std::ops::RangeInclusive<i64> = 1..=524_288;
const AGENT_TOOL_CALLS_PER_TURN: std::ops::RangeInclusive<i64> = 1..=16;
const AGENT_TEMPERATURE: std::ops::RangeInclusive<f64> = 0.0..=2.0;

enum StaticApprovalExpr {
    Invalid,
    Dynamic,
    Static(Value),
}

fn inspect_approval_expr(value: &Value) -> StaticApprovalExpr {
    if !is_expression(value) {
        return StaticApprovalExpr::Invalid;
    }
    let Some(source) = value["$expr"].as_str() else {
        return StaticApprovalExpr::Invalid;
    };
    let Ok(parsed) = expr::parse_expr(source) else {
        return StaticApprovalExpr::Invalid;
    };
    if !parsed.is_purely_static() {
        return StaticApprovalExpr::Dynamic;
    }
    match expr::eval_expr(&parsed, &serde_json::json!({})) {
        Ok(evaluated) => StaticApprovalExpr::Static(evaluated),
        Err(_) => StaticApprovalExpr::Invalid,
    }
}

fn static_approval_string(value: &Value) -> Option<String> {
    match value {
        Value::String(s) => Some(s.clone()),
        _ => match inspect_approval_expr(value) {
            StaticApprovalExpr::Static(Value::String(s)) => Some(s),
            _ => None,
        },
    }
}

fn valid_non_empty_string_or_expr(value: &Value) -> bool {
    match value {
        Value::String(s) => !trim_ecma_whitespace(s).is_empty(),
        _ => match inspect_approval_expr(value) {
            StaticApprovalExpr::Dynamic => true,
            StaticApprovalExpr::Static(Value::String(s)) => !trim_ecma_whitespace(&s).is_empty(),
            _ => false,
        },
    }
}

fn valid_schema_hash_or_expr(value: &Value) -> bool {
    match value {
        Value::String(s) => valid_schema_hash(s),
        _ => match inspect_approval_expr(value) {
            StaticApprovalExpr::Dynamic => true,
            StaticApprovalExpr::Static(Value::String(s)) => valid_schema_hash(&s),
            _ => false,
        },
    }
}

fn valid_approval_target(value: &Value) -> bool {
    valid_non_empty_string_or_expr(value)
}

fn valid_approval_expiry(value: &Value) -> bool {
    safe_integer_value(value).is_some_and(|sec| APPROVAL_EXPIRY_RANGE.contains(&sec))
}

fn valid_approval_input_object(value: &Value) -> bool {
    let Some(map) = value.as_object() else {
        return false;
    };
    if map.contains_key("$secretRef") {
        return false;
    }
    if map.contains_key("$expr") {
        return match inspect_approval_expr(value) {
            StaticApprovalExpr::Dynamic => true,
            StaticApprovalExpr::Static(evaluated) => evaluated.is_object(),
            StaticApprovalExpr::Invalid => false,
        };
    }
    true
}

fn approval_input_alias_object(approval: &Value) -> Option<&serde_json::Map<String, Value>> {
    approval
        .get("input")
        .and_then(Value::as_object)
        .filter(|map| !map.contains_key("$secretRef") && !map.contains_key("$expr"))
}

fn valid_agent_tool_name(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

fn is_dominated_by_approved_port(
    entry: Option<&str>,
    group: &[Value],
    edges: Option<&Value>,
    approval_id: &str,
    target_id: &str,
) -> bool {
    let Some(entry_id) = entry else {
        return false;
    };
    if approval_id == target_id {
        return false;
    }
    let mut edge_list: Vec<(&str, &str, &str)> = Vec::new();
    if let Some(raw_edges) = edges {
        for edge in array(raw_edges) {
            if let (Some(from), Some(port), Some(to)) = (
                edge.get("from").and_then(Value::as_str),
                edge.get("port").and_then(Value::as_str),
                edge.get("to").and_then(Value::as_str),
            ) {
                edge_list.push((from, port, to));
            }
        }
    } else {
        let ids: Vec<&str> = group
            .iter()
            .filter_map(|n| n.get("id").and_then(Value::as_str))
            .collect();
        for pair in ids.windows(2) {
            edge_list.push((pair[0], "out", pair[1]));
        }
    }
    let reachable_from = |skip_approved_of: Option<&str>| -> BTreeSet<&str> {
        let mut seen = BTreeSet::new();
        let mut stack = vec![entry_id];
        while let Some(cur) = stack.pop() {
            if !seen.insert(cur) {
                continue;
            }
            for &(from, port, to) in &edge_list {
                if from != cur {
                    continue;
                }
                if skip_approved_of == Some(from) && port == "approved" {
                    continue;
                }
                stack.push(to);
            }
        }
        seen
    };
    let full = reachable_from(None);
    if !full.contains(approval_id) || !full.contains(target_id) {
        return false;
    }
    let without_approved = reachable_from(Some(approval_id));
    !without_approved.contains(target_id)
}

#[derive(Clone, Copy)]
enum ApprovalBindingKind {
    String,
    SchemaHash,
    Object,
}

enum ApprovalBindingField<'a> {
    Absent,
    Present(&'a Value),
    Invalid,
}

/// Unified approval field alias, null, and conflict policy matching `packages/config`
/// and `crates/flows-worker/src/workflow/approval.rs` (`Binding::resolve`):
/// 1. Explicit `null` at top-level or in any `input` alias is ALWAYS rejected (never falls back).
/// 2. Wrong value kind / empty string / invalid or statically-mistyped `$expr` is ALWAYS rejected.
/// 3. Multiple present sources (top-level + `input` canonical/legacy aliases) must be structurally
///    equal under canonical JSON; any mismatch is rejected as a conflicting alias.
/// 4. If one (or multiple structurally equal) valid value(s) is present, resolves it.
fn resolve_approval_binding_field<'a>(
    approval: &'a Value,
    name: &str,
    aliases: &[&str],
    kind: ApprovalBindingKind,
) -> ApprovalBindingField<'a> {
    let mut candidates: Vec<&'a Value> = Vec::new();
    if let Some(top) = approval.get(name) {
        candidates.push(top);
    }
    if let Some(input) = approval_input_alias_object(approval) {
        if let Some(v) = input.get(name) {
            candidates.push(v);
        }
        for alias in aliases {
            if let Some(v) = input.get(*alias) {
                candidates.push(v);
            }
        }
    }
    if candidates.is_empty() {
        return ApprovalBindingField::Absent;
    }
    let mut first_val: Option<&'a Value> = None;
    let mut first_canon: Option<String> = None;
    for candidate in candidates {
        if candidate.is_null() {
            return ApprovalBindingField::Invalid;
        }
        match kind {
            ApprovalBindingKind::String => {
                if !valid_non_empty_string_or_expr(candidate) {
                    return ApprovalBindingField::Invalid;
                }
            }
            ApprovalBindingKind::SchemaHash => {
                if !valid_schema_hash_or_expr(candidate) {
                    return ApprovalBindingField::Invalid;
                }
            }
            ApprovalBindingKind::Object => {
                if !valid_approval_input_object(candidate) {
                    return ApprovalBindingField::Invalid;
                }
            }
        }
        let Ok(canon) = canonical::canonicalize_json(candidate) else {
            return ApprovalBindingField::Invalid;
        };
        if let Some(prev) = &first_canon {
            if prev != &canon {
                return ApprovalBindingField::Invalid;
            }
        } else {
            first_canon = Some(canon);
            first_val = Some(candidate);
        }
    }
    match first_val {
        Some(v) => ApprovalBindingField::Present(v),
        None => ApprovalBindingField::Absent,
    }
}

fn approval_warrant_ref_id(reference: &Value) -> Option<&str> {
    if !is_expression(reference) {
        return None;
    }
    reference["$expr"]
        .as_str()
        .and_then(|source| source.strip_prefix("steps."))
        .and_then(|rest| rest.strip_suffix(".output.warrant"))
}

fn approval_has_governed_args(approval: &Value) -> bool {
    let ApprovalBindingField::Present(candidate) = resolve_approval_binding_field(
        approval,
        "governedArgs",
        &["_governed_args"],
        ApprovalBindingKind::Object,
    ) else {
        return false;
    };
    candidate.as_object().is_some_and(|map| {
        !map.is_empty() && !map.contains_key("$expr") && !map.contains_key("$secretRef")
    })
}

fn check_approval(
    node: &Value,
    base: &str,
    id: Option<&str>,
    options: ValidateOptions,
    report: &mut ValidationReport,
) {
    if options.allow_legacy_approvals {
        return;
    }
    if let Some(input) = node.get("input")
        && !valid_approval_input_object(input)
    {
        report.error(
            "INVALID_APPROVAL",
            &format!("{base}.input"),
            id,
            "Approval input must be a JSON object.",
        );
    }
    let input_obj = approval_input_alias_object(node);

    if let Some(risk) = node.get("risk")
        && !risk.is_string()
    {
        report.error(
            "INVALID_APPROVAL",
            &format!("{base}.risk"),
            id,
            "Approval risk must be a string when provided.",
        );
    }

    // Top-level ledgerAction is unconditionally required by approval.rs:decide.
    let valid_ledger_action = match node.get("ledgerAction") {
        Some(Value::String(action)) if !trim_ecma_whitespace(action).is_empty() => {
            Some(action.as_str())
        }
        Some(_) => {
            report.error(
                "INVALID_APPROVAL",
                &format!("{base}.ledgerAction"),
                id,
                "Approval ledgerAction must be a non-empty string.",
            );
            None
        }
        None => {
            report.error(
                "INVALID_APPROVAL",
                &format!("{base}.ledgerAction"),
                id,
                "Approval node requires a non-empty ledgerAction.",
            );
            None
        }
    };
    if let Some(input_action) = input_obj.and_then(|m| m.get("ledgerAction")) {
        let valid_input = input_action
            .as_str()
            .is_some_and(|s| !trim_ecma_whitespace(s).is_empty())
            && valid_ledger_action.is_none_or(|top| input_action.as_str() == Some(top));
        if !valid_input {
            report.error(
                "INVALID_APPROVAL",
                &format!("{base}.ledgerAction"),
                id,
                "Approval input.ledgerAction cannot be null or conflict with ledgerAction.",
            );
        }
    }

    // Top-level target is unconditionally required by approval.rs:decide.
    let valid_target_canon = match node.get("target") {
        Some(target) if valid_approval_target(target) => {
            match canonical::canonicalize_json(target) {
                Ok(canon) => Some(canon),
                Err(_) => {
                    report.error(
                        "INVALID_APPROVAL",
                        &format!("{base}.target"),
                        id,
                        "Approval target must be a non-empty string or valid $expr.",
                    );
                    None
                }
            }
        }
        Some(_) => {
            report.error(
                "INVALID_APPROVAL",
                &format!("{base}.target"),
                id,
                "Approval target must be a non-empty string or valid $expr.",
            );
            None
        }
        None => {
            report.error(
                "INVALID_APPROVAL",
                &format!("{base}.target"),
                id,
                "Approval node requires a non-empty string or $expr target.",
            );
            None
        }
    };
    if let Some(input_target) = input_obj.and_then(|m| m.get("target")) {
        let input_canon = (!input_target.is_null() && valid_approval_target(input_target))
            .then(|| canonical::canonicalize_json(input_target).ok())
            .flatten();
        if input_canon.is_none()
            || valid_target_canon
                .as_ref()
                .is_some_and(|top| input_canon.as_ref() != Some(top))
        {
            report.error(
                "INVALID_APPROVAL",
                &format!("{base}.target"),
                id,
                "Approval input.target cannot be null or conflict with target.",
            );
        }
    }

    // Top-level expiresInSec must be a safe integer in 1..=604800 when present (defaults to 86400).
    let top_expiry = node.get("expiresInSec");
    let top_expiry_int = top_expiry.and_then(safe_integer_value);
    if let Some(raw_expiry) = top_expiry
        && !valid_approval_expiry(raw_expiry)
    {
        report.error(
            "INVALID_EXPIRY",
            &format!("{base}.expiresInSec"),
            id,
            "Approval expiresInSec must be an integer from 1 to 604800 seconds.",
        );
    }
    if let Some(input_expiry) = input_obj.and_then(|m| m.get("expiresInSec")) {
        let input_ok = valid_approval_expiry(input_expiry)
            && !(top_expiry.is_some_and(valid_approval_expiry)
                && safe_integer_value(input_expiry) != top_expiry_int);
        if !input_ok {
            report.error(
                "INVALID_EXPIRY",
                &format!("{base}.expiresInSec"),
                id,
                "Approval input.expiresInSec cannot be null, out of range, or conflict with expiresInSec.",
            );
        }
    }

    // Unified alias, null, and conflict checks for governance binding fields.
    if matches!(
        resolve_approval_binding_field(
            node,
            "governedTool",
            &["tool", "_governed_tool"],
            ApprovalBindingKind::String,
        ),
        ApprovalBindingField::Invalid
    ) {
        report.error(
            "INVALID_APPROVAL",
            &format!("{base}.governedTool"),
            id,
            "Approval governedTool cannot be null, empty, or conflict across aliases.",
        );
    }
    if matches!(
        resolve_approval_binding_field(
            node,
            "governedSchemaHash",
            &["schemaHash", "_governed_schema_hash"],
            ApprovalBindingKind::SchemaHash,
        ),
        ApprovalBindingField::Invalid
    ) {
        report.error(
            "INVALID_APPROVAL",
            &format!("{base}.governedSchemaHash"),
            id,
            "Approval governedSchemaHash cannot be null, empty, or conflict across aliases.",
        );
    }
    if matches!(
        resolve_approval_binding_field(
            node,
            "governedArgs",
            &["_governed_args"],
            ApprovalBindingKind::Object,
        ),
        ApprovalBindingField::Invalid
    ) {
        report.error(
            "INVALID_APPROVAL",
            &format!("{base}.governedArgs"),
            id,
            "Approval governedArgs cannot be null, non-object, or conflict across aliases.",
        );
    }
}

fn check_agent_bounds(
    node: &Value,
    base: &str,
    id: Option<&str>,
    options: ValidateOptions,
    report: &mut ValidationReport,
) {
    if options.allow_legacy_approvals {
        return;
    }
    let allowed_tools: Option<BTreeSet<&str>> = node
        .get("allowedTools")
        .and_then(Value::as_array)
        .and_then(|names| {
            let unique: BTreeSet<&str> = names
                .iter()
                .filter_map(Value::as_str)
                .filter(|name| valid_agent_tool_name(name))
                .collect();
            ((1..=AGENT_MAX_TOOLS).contains(&names.len()) && unique.len() == names.len())
                .then_some(unique)
        });
    if allowed_tools.is_none() {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.allowedTools"),
            id,
            "Agent allowedTools must contain 1 to 64 unique valid tool names.",
        );
    }
    if !node
        .get("maxSteps")
        .and_then(safe_integer_value)
        .is_some_and(|steps| AGENT_STEPS.contains(&steps))
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.maxSteps"),
            id,
            "Agent maxSteps must be an integer from 1 to 25.",
        );
    }
    let timeout_fields = [
        node.get("timeoutMs"),
        node.get("timeoutSec"),
        node.get("timeout"),
    ];
    let all_timeouts_well_typed = timeout_fields
        .iter()
        .all(|field| field.is_none_or(|value| safe_integer_value(value).is_some_and(|n| n >= 0)));
    let normalized_timeout_ms = timeout_fields[0].and_then(safe_integer_value).or_else(|| {
        timeout_fields[1]
            .or(timeout_fields[2])
            .and_then(safe_integer_value)
            .and_then(|sec| sec.checked_mul(1000))
    });
    if !all_timeouts_well_typed
        || !normalized_timeout_ms.is_some_and(|ms| AGENT_TIMEOUT_MS.contains(&ms))
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.timeoutMs"),
            id,
            "Agent timeout must normalize to an integer from 100 to 300000 milliseconds.",
        );
    }
    if !node
        .get("instructions")
        .is_some_and(valid_non_empty_string_or_expr)
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.instructions"),
            id,
            "Agent requires non-empty instructions or a valid $expr.",
        );
    }
    if let Some(allow_writes) = node.get("allowGovernedWrites")
        && !allow_writes.is_boolean()
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.allowGovernedWrites"),
            id,
            "Agent allowGovernedWrites must be a boolean.",
        );
    }
    if let Some(value) = node.get("maxTotalTokens")
        && !safe_integer_value(value).is_some_and(|n| AGENT_TOTAL_TOKENS.contains(&n))
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.maxTotalTokens"),
            id,
            "Agent maxTotalTokens must be an integer from 1 to 250000.",
        );
    }
    if let Some(value) = node.get("maxOutputTokens")
        && !safe_integer_value(value).is_some_and(|n| AGENT_OUTPUT_TOKENS.contains(&n))
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.maxOutputTokens"),
            id,
            "Agent maxOutputTokens must be an integer from 1 to 250000.",
        );
    }
    if let Some(value) = node.get("maxToolOutputBytes")
        && !safe_integer_value(value).is_some_and(|n| AGENT_TOOL_OUTPUT_BYTES.contains(&n))
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.maxToolOutputBytes"),
            id,
            "Agent maxToolOutputBytes must be an integer from 1 to 524288.",
        );
    }
    if let Some(value) = node.get("maxToolCallsPerTurn")
        && !safe_integer_value(value).is_some_and(|n| AGENT_TOOL_CALLS_PER_TURN.contains(&n))
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.maxToolCallsPerTurn"),
            id,
            "Agent maxToolCallsPerTurn must be an integer from 1 to 16.",
        );
    }
    if let Some(value) = node.get("temperature")
        && !value
            .as_f64()
            .is_some_and(|t| t.is_finite() && AGENT_TEMPERATURE.contains(&t))
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.temperature"),
            id,
            "Agent temperature must be a finite number from 0 to 2.",
        );
    }
    if let Some(value) = node.get("model")
        && !valid_agent_model(value)
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.model"),
            id,
            "Agent model must be a non-empty string without control characters.",
        );
    }
    if let Some(value) = node.get("taskQueue")
        && !valid_agent_task_queue(value)
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.taskQueue"),
            id,
            "Agent taskQueue must be \"flows-agent\" when specified.",
        );
    }
    if let Some(value) = node.get("idempotencyKey")
        && !value.is_null()
        && !valid_non_empty_string_or_expr(value)
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.idempotencyKey"),
            id,
            "Agent idempotencyKey must be a non-empty string or valid $expr.",
        );
    }
    if let Some(value) = node.get("preloadToolSchemas")
        && !value.is_boolean()
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.preloadToolSchemas"),
            id,
            "Agent preloadToolSchemas must be a boolean.",
        );
    }
    if let Some(value) = node.get("toolResultSecretPolicy")
        && !matches!(value.as_str(), Some("redact" | "fail_closed"))
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.toolResultSecretPolicy"),
            id,
            "Agent toolResultSecretPolicy must be \"redact\" or \"fail_closed\".",
        );
    }
    if let Some(schema_hashes) = node.get("schemaHashes") {
        let valid_hashes = schema_hashes.as_object().is_some_and(|map| {
            map.iter().all(|(tool, hash)| {
                valid_agent_tool_name(tool)
                    && allowed_tools
                        .as_ref()
                        .is_none_or(|allowed| allowed.contains(tool.as_str()))
                    && hash.as_str().is_some_and(valid_schema_hash)
            })
        });
        if !valid_hashes {
            report.error(
                "INVALID_AGENT",
                &format!("{base}.schemaHashes"),
                id,
                "Agent schemaHashes must map allowed tool names to valid sha256:<64-hex> digests.",
            );
        }
    }
    if !node
        .get("outputSchema")
        .and_then(Value::as_object)
        .is_some_and(|schema| !schema.is_empty())
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.outputSchema"),
            id,
            "Agent requires a non-empty outputSchema object.",
        );
    }
}

#[allow(clippy::too_many_arguments)]
fn check_governed_agent(
    node: &Value,
    base: &str,
    id: Option<&str>,
    approvals: &ApprovalNodes,
    entry: Option<&str>,
    group: &[Value],
    edges: Option<&Value>,
    options: ValidateOptions,
    report: &mut ValidationReport,
) {
    if options.allow_legacy_approvals {
        return;
    }
    if node.get("allowGovernedWrites").and_then(Value::as_bool) != Some(true) {
        return;
    }
    let Some((approval_id, approval)) = node.get("warrantRef").and_then(|reference| {
        let step_id = approval_warrant_ref_id(reference)?;
        let approval = approvals.get(step_id).copied()?;
        Some((step_id, approval))
    }) else {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.warrantRef"),
            id,
            "Governed agent requires warrantRef pointing to an in-scope approval node (steps.<approvalId>.output.warrant).",
        );
        return;
    };
    if let Some(target_id) = id
        && !is_dominated_by_approved_port(entry, group, edges, approval_id, target_id)
    {
        report.error(
            "INVALID_AGENT",
            &format!("{base}.warrantRef"),
            id,
            "Governed agent must be reached exclusively through the approved port of the approval node referenced by warrantRef.",
        );
        return;
    }
    match resolve_approval_binding_field(
        approval,
        "governedTool",
        &["tool", "_governed_tool"],
        ApprovalBindingKind::String,
    ) {
        ApprovalBindingField::Absent => {
            report.error(
                "INVALID_AGENT",
                &format!("{base}.warrantRef"),
                id,
                "Approval gating a governed agent must declare governedTool matching one of the agent allowedTools.",
            );
        }
        ApprovalBindingField::Invalid => {
            report.error(
                "INVALID_AGENT",
                &format!("{base}.warrantRef"),
                id,
                "Approval gating a governed agent has an invalid, null, or conflicting governedTool binding.",
            );
        }
        ApprovalBindingField::Present(tool_val) => {
            let Some(tool) = static_approval_string(tool_val) else {
                let allowed_list = node.get("allowedTools").and_then(Value::as_array);
                let hashes = node.get("schemaHashes").and_then(Value::as_object);
                let missing_pin = match (allowed_list, hashes) {
                    (Some(list), Some(map)) if !list.is_empty() => list.iter().any(|entry| {
                        entry.as_str().is_none_or(|tool_name| {
                            !map.get(tool_name)
                                .and_then(Value::as_str)
                                .is_some_and(valid_schema_hash)
                        })
                    }),
                    _ => true,
                };
                if missing_pin {
                    report.error(
                        "INVALID_AGENT",
                        &format!("{base}.schemaHashes"),
                        id,
                        "Governed agent with dynamic approval governedTool requires a valid sha256 pin in schemaHashes for every tool in allowedTools.",
                    );
                }
                match resolve_approval_binding_field(
                    approval,
                    "governedSchemaHash",
                    &["schemaHash", "_governed_schema_hash"],
                    ApprovalBindingKind::SchemaHash,
                ) {
                    ApprovalBindingField::Invalid => {
                        report.error(
                            "INVALID_AGENT",
                            &format!("{base}.warrantRef"),
                            id,
                            "Approval gating a governed agent has an invalid, null, or conflicting governedSchemaHash binding.",
                        );
                    }
                    ApprovalBindingField::Present(hash_val) => {
                        if !missing_pin
                            && let Some(approval_hash) = static_approval_string(hash_val)
                            && let (Some(list), Some(map)) = (allowed_list, hashes)
                            && !list.iter().any(|entry| {
                                entry
                                    .as_str()
                                    .and_then(|tool_name| map.get(tool_name))
                                    .and_then(Value::as_str)
                                    == Some(approval_hash.as_str())
                            })
                        {
                            report.error(
                                "INVALID_AGENT",
                                &format!("{base}.warrantRef"),
                                id,
                                "Approval governedSchemaHash must match a pinned digest in the governed agent's schemaHashes.",
                            );
                        }
                    }
                    ApprovalBindingField::Absent => {}
                }
                return;
            };
            let allowed = node
                .get("allowedTools")
                .and_then(Value::as_array)
                .is_some_and(|list| {
                    list.iter()
                        .any(|entry| entry.as_str() == Some(tool.as_str()))
                });
            if !allowed {
                report.error(
                    "INVALID_AGENT",
                    &format!("{base}.warrantRef"),
                    id,
                    &format!(
                        "Approval governedTool \"{tool}\" must be included in the governed agent's allowedTools."
                    ),
                );
                return;
            }
            let agent_hash = node
                .get("schemaHashes")
                .and_then(Value::as_object)
                .and_then(|hashes| hashes.get(tool.as_str()))
                .and_then(Value::as_str)
                .filter(|hash| valid_schema_hash(hash));
            let Some(agent_hash) = agent_hash else {
                report.error(
                    "INVALID_AGENT",
                    &format!("{base}.schemaHashes"),
                    id,
                    &format!(
                        "Governed agent requires a valid sha256 pin in schemaHashes[\"{tool}\"]."
                    ),
                );
                return;
            };
            match resolve_approval_binding_field(
                approval,
                "governedSchemaHash",
                &["schemaHash", "_governed_schema_hash"],
                ApprovalBindingKind::SchemaHash,
            ) {
                ApprovalBindingField::Invalid => {
                    report.error(
                        "INVALID_AGENT",
                        &format!("{base}.warrantRef"),
                        id,
                        "Approval gating a governed agent has an invalid, null, or conflicting governedSchemaHash binding.",
                    );
                }
                ApprovalBindingField::Present(hash_val) => {
                    if let Some(approval_hash) = static_approval_string(hash_val)
                        && agent_hash != approval_hash
                    {
                        report.error(
                            "INVALID_AGENT",
                            &format!("{base}.warrantRef"),
                            id,
                            &format!(
                                "Approval governedSchemaHash must match agent schemaHashes[\"{tool}\"]."
                            ),
                        );
                    }
                }
                ApprovalBindingField::Absent => {}
            }
        }
    }
}

fn warrant_ref_approval<'a>(reference: &Value, approvals: &ApprovalNodes<'a>) -> Option<&'a Value> {
    approval_warrant_ref_id(reference).and_then(|step| approvals.get(step).copied())
}

fn agent_loop_warrants(value: &Value, tools: &BTreeSet<&str>, approvals: &ApprovalNodes) -> bool {
    value.as_object().is_some_and(|warrants| {
        !warrants.is_empty()
            && warrants.iter().all(|(tool, warrant)| {
                tools.contains(tool.as_str())
                    && warrant.as_object().is_some_and(|fields| {
                        fields.len() == 2
                            && fields.get("warrantRef").is_some_and(|reference| {
                                warrant_ref_approval(reference, approvals).is_some()
                            })
                            && fields
                                .get("schemaHash")
                                .and_then(Value::as_str)
                                .is_some_and(valid_schema_hash)
                    })
            })
    })
}

fn warrant_binding_conflict(
    value: &Value,
    approvals: &ApprovalNodes,
    allow_legacy_approvals: bool,
) -> bool {
    value.as_object().is_some_and(|warrants| {
        warrants.iter().any(|(tool, warrant)| {
            warrant
                .get("warrantRef")
                .and_then(|reference| warrant_ref_approval(reference, approvals))
                .is_some_and(|approval| {
                    let tool_res = resolve_approval_binding_field(
                        approval,
                        "governedTool",
                        &["tool", "_governed_tool"],
                        ApprovalBindingKind::String,
                    );
                    let hash_res = resolve_approval_binding_field(
                        approval,
                        "governedSchemaHash",
                        &["schemaHash", "_governed_schema_hash"],
                        ApprovalBindingKind::SchemaHash,
                    );
                    let expected_hash = warrant.get("schemaHash").and_then(Value::as_str);
                    let resolved_tool = match tool_res {
                        ApprovalBindingField::Present(v) => static_approval_string(v),
                        _ => None,
                    };
                    let resolved_hash = match hash_res {
                        ApprovalBindingField::Present(v) => static_approval_string(v),
                        _ => None,
                    };
                    if allow_legacy_approvals {
                        let tool_bad = resolved_tool.as_deref().is_some_and(|g| g != tool);
                        let hash_bad = resolved_hash
                            .as_deref()
                            .is_some_and(|g| expected_hash != Some(g));
                        tool_bad || hash_bad
                    } else {
                        let tool_ok = resolved_tool.as_deref() == Some(tool.as_str());
                        let hash_ok =
                            resolved_hash.is_some() && resolved_hash.as_deref() == expected_hash;
                        !tool_ok || !hash_ok
                    }
                })
        })
    })
}

fn warrant_missing_governed_args(value: &Value, approvals: &ApprovalNodes) -> bool {
    value.as_object().is_some_and(|warrants| {
        warrants.values().any(|warrant| {
            warrant
                .get("warrantRef")
                .and_then(|reference| warrant_ref_approval(reference, approvals))
                .is_some_and(|approval| !approval_has_governed_args(approval))
        })
    })
}

fn warrant_not_dominated_by_approved_port(
    value: &Value,
    entry: Option<&str>,
    group: &[Value],
    edges: Option<&Value>,
    target_id: Option<&str>,
) -> bool {
    let Some(target_id) = target_id else {
        return false;
    };
    value.as_object().is_some_and(|warrants| {
        warrants.values().any(|warrant| {
            warrant
                .get("warrantRef")
                .and_then(approval_warrant_ref_id)
                .is_some_and(|approval_id| {
                    !is_dominated_by_approved_port(entry, group, edges, approval_id, target_id)
                })
        })
    })
}

#[allow(clippy::too_many_arguments)]
fn check_agent_loop(
    node: &Value,
    base: &str,
    id: Option<&str>,
    approvals: &ApprovalNodes,
    entry: Option<&str>,
    group: &[Value],
    edges: Option<&Value>,
    options: ValidateOptions,
    report: &mut ValidationReport,
) {
    let mut reject = |field: &str, message: &str| {
        report.error(
            "INVALID_AGENT_LOOP",
            &format!("{base}.{field}"),
            id,
            message,
        );
    };
    if !node.get("instructions").is_some_and(|text| {
        agent_loop_text(
            text,
            AGENT_LOOP_MAX_INSTRUCTION_CHARS,
            options.allow_legacy_approvals,
            options.allow_legacy_whitespace,
        )
    }) {
        reject(
            "instructions",
            "Expected non-empty instructions of at most 16000 characters or one $expr.",
        );
    }
    let tools = node.get("allowedTools").and_then(agent_loop_tools);
    if tools.is_none() {
        reject(
            "allowedTools",
            "Expected 1 to 32 unique Connect tool names.",
        );
    }
    let llm_max_tokens = (!options.allow_legacy_wave4)
        .then(|| {
            node.get("llm")
                .and_then(Value::as_object)
                .and_then(|llm| llm.get("maxTokens"))
        })
        .flatten();
    for (field, range, message) in [
        (
            "maxTurns",
            AGENT_LOOP_TURNS,
            "Expected an integer turn bound from 1 to 25.",
        ),
        (
            "maxTokens",
            AGENT_LOOP_TOKENS,
            "Expected an integer token budget from 512 to 200000.",
        ),
        (
            "timeoutMs",
            AGENT_LOOP_TIMEOUT_MS,
            "Expected an integer timeout from 1000 to 300000 milliseconds.",
        ),
    ] {
        if field == "maxTokens"
            && node.get(field).is_none()
            && let Some(llm_tokens) = llm_max_tokens
        {
            if !safe_integer_value(llm_tokens).is_some_and(|bound| {
                (*AGENT_LOOP_TOKENS.start()..=wave4::LLM_MAX_TOKENS).contains(&bound)
            }) {
                reject(
                    "llm.maxTokens",
                    "Expected an integer token budget from 512 to 128000.",
                );
            }
            continue;
        }
        if !node
            .get(field)
            .and_then(safe_integer_value)
            .is_some_and(|bound| range.contains(&bound))
        {
            reject(field, message);
        }
    }
    if node.get("maxToolOutputBytes").is_some_and(|value| {
        !safe_integer_value(value)
            .is_some_and(|bytes| AGENT_LOOP_TOOL_OUTPUT_BYTES.contains(&bytes))
    }) {
        reject(
            "maxToolOutputBytes",
            "Expected an integer tool output limit from 1 to 524288 bytes.",
        );
    }
    if node.get("temperature").is_some_and(|value| {
        !value
            .as_f64()
            .is_some_and(|temperature| AGENT_LOOP_TEMPERATURE.contains(&temperature))
    }) {
        reject("temperature", "Expected a finite temperature from 0 to 2.");
    }
    if !options.allow_legacy_approvals
        && let Some(value) = node.get("model")
        && !valid_agent_model(value)
    {
        reject(
            "model",
            "Expected model to be a non-empty string without control characters.",
        );
    }
    if !options.allow_legacy_approvals
        && let Some(value) = node.get("taskQueue")
        && !valid_agent_task_queue(value)
    {
        reject(
            "taskQueue",
            "Expected taskQueue to be \"flows-agent\" when specified.",
        );
    }
    if !options.allow_legacy_approvals
        && node.get("mutationPolicy").and_then(Value::as_str) != Some("warrant_required")
        && let Some(value) = node.get("idempotencyKey")
        && !value.is_null()
        && !valid_non_empty_string_or_expr(value)
    {
        reject(
            "idempotencyKey",
            "Expected idempotencyKey to be a non-empty string or valid $expr.",
        );
    }
    let side_effects = node.get("sideEffects").and_then(Value::as_str);
    match node.get("mutationPolicy").map(Value::as_str) {
        None | Some(Some("read_only")) => {
            if node.get("warrants").is_some() {
                reject(
                    "warrants",
                    "Warrants are only accepted with mutationPolicy warrant_required.",
                );
            }
            if node.get("sideEffects").is_some() && side_effects != Some("none") {
                reject(
                    "sideEffects",
                    "A read_only agent loop must declare sideEffects none.",
                );
            }
        }
        Some(Some("warrant_required")) => {
            let empty = BTreeSet::new();
            if !node.get("warrants").is_some_and(|w| {
                agent_loop_warrants(w, tools.as_ref().unwrap_or(&empty), approvals)
            }) {
                reject(
                    "warrants",
                    "Expected an approval warrantRef such as steps.<approvalId>.output.warrant and a pinned sha256 schemaHash for each warranted allowed tool.",
                );
            } else if node.get("warrants").is_some_and(|w| {
                warrant_binding_conflict(w, approvals, options.allow_legacy_approvals)
            }) {
                reject(
                    "warrants",
                    "Warranted tool and schemaHash must match the approval governedTool and governedSchemaHash it references.",
                );
            } else if !options.allow_legacy_approvals
                && node
                    .get("warrants")
                    .is_some_and(|w| warrant_missing_governed_args(w, approvals))
            {
                reject(
                    "warrants",
                    "An approval gating a warrant_required agent_loop must declare a non-empty governedArgs object.",
                );
            } else if !options.allow_legacy_approvals
                && node.get("warrants").is_some_and(|w| {
                    warrant_not_dominated_by_approved_port(w, entry, group, edges, id)
                })
            {
                reject(
                    "warrants",
                    "A warrant_required agent_loop must be reached exclusively through the approved port of each referenced approval node.",
                );
            }
            if side_effects != Some("non_idempotent") {
                reject(
                    "sideEffects",
                    "A warrant_required agent loop must declare sideEffects non_idempotent.",
                );
            }
            if !node
                .get("idempotencyKey")
                .is_some_and(agent_loop_dynamic_key)
            {
                reject(
                    "idempotencyKey",
                    "A warrant_required agent loop requires a dynamic $expr idempotencyKey.",
                );
            }
        }
        Some(_) => reject("mutationPolicy", "Expected read_only or warrant_required."),
    }
    if let Some(schema) = node.get("outputSchema")
        && !valid_form_input_schema(schema, 0, options.allow_legacy_patterns)
    {
        let message = find_schema_pattern_issue(schema, 0, "", options.allow_legacy_patterns)
            .map(|issue| format_schema_pattern_issue(&issue))
            .unwrap_or_else(|| {
                "Expected an object schema in the safe Connect JSON Schema subset.".to_string()
            });
        reject("outputSchema", &message);
    }
    match node.get("stopCondition") {
        None => {}
        Some(Value::String(phrase))
            if (if options.allow_legacy_whitespace {
                phrase.trim()
            } else {
                trim_ecma_whitespace(phrase)
            })
            .is_empty()
                || phrase.chars().count() > AGENT_LOOP_MAX_STOP_PHRASE_CHARS =>
        {
            reject(
                "stopCondition",
                "Expected a stop phrase of 1 to 256 characters or a filter.",
            );
        }
        Some(Value::String(_)) => {}
        Some(filter) => check_filter(filter, &format!("{base}.stopCondition"), id, report),
    }
}

fn check_filter(filter: &Value, path: &str, id: Option<&str>, report: &mut ValidationReport) {
    if let Err(e) = filter::validate_filter_raw(filter) {
        report.error("INVALID_FILTER", path, id, &e.to_string());
    }
}

fn slug(s: &str, profile: bool) -> bool {
    (2..=63).contains(&s.len())
        && s.as_bytes()[0].is_ascii_lowercase()
        && s.bytes().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || (profile && c == b'_')
        })
}

fn envelope(
    def: &FlowDefinitionV1,
    schemas: &BTreeMap<String, Value>,
    options: ValidateOptions,
    report: &mut ValidationReport,
) {
    let trigger = &def.trigger;
    let checks = [
        ("schema", def.schema == "archway.flows.definition.v1"),
        ("slug", slug(&def.slug, false)),
        ("title", (1..=160).contains(&def.title.chars().count())),
        (
            "description",
            def.description
                .as_ref()
                .is_none_or(|s| s.chars().count() <= 1000),
        ),
        (
            "tenant.connectProfileSlug",
            slug(&def.tenant.connect_profile_slug, true),
        ),
        (
            "errorFlowSlug",
            def.error_flow_slug.as_ref().is_none_or(|s| slug(s, false)),
        ),
        ("trigger.id", valid_id(&trigger.id)),
        (
            "trigger.eventName",
            trigger.event_name.as_ref().is_none_or(|s| {
                s.len() <= 128
                    && s.starts_with(|c: char| c.is_ascii_lowercase())
                    && s.bytes()
                        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
            }),
        ),
        (
            "trigger.cron",
            trigger.cron.as_ref().is_none_or(|s| {
                if options.allow_legacy_triggers {
                    (5..=128).contains(&s.chars().count())
                } else {
                    valid_cron(s)
                }
            }),
        ),
        (
            "trigger.timezone",
            trigger.timezone.as_ref().is_none_or(|s| {
                if options.allow_legacy_triggers {
                    (1..=64).contains(&s.chars().count())
                } else {
                    !trim_ascii_ws(s).is_empty() && (1..=64).contains(&s.chars().count())
                }
            }),
        ),
    ];
    for (path, ok) in checks {
        if !ok {
            report.error(
                "INVALID_FIELD",
                path,
                None,
                "Field does not match the v1 definition schema.",
            );
        }
    }
    check_trigger_config(
        trigger,
        &def.tenant.connect_profile_slug,
        schemas,
        options,
        report,
    );
}

fn valid_cron_atom(atom: &str, min: u32, max: u32) -> bool {
    if atom.is_empty() {
        return false;
    }
    let (range_part, step) = match atom.split_once('/') {
        Some((lhs, rhs)) => {
            if rhs.is_empty() || !rhs.bytes().all(|b| b.is_ascii_digit()) {
                return false;
            }
            let Ok(s) = rhs.parse::<u32>() else {
                return false;
            };
            if s == 0 || s > max.saturating_sub(min).max(1) {
                return false;
            }
            (lhs, Some(s))
        }
        None => (atom, None),
    };
    if range_part == "*" {
        return true;
    }
    if let Some((start_s, end_s)) = range_part.split_once('-') {
        if start_s.is_empty()
            || end_s.is_empty()
            || !start_s.bytes().all(|b| b.is_ascii_digit())
            || !end_s.bytes().all(|b| b.is_ascii_digit())
        {
            return false;
        }
        let (Ok(start), Ok(end)) = (start_s.parse::<u32>(), end_s.parse::<u32>()) else {
            return false;
        };
        return start >= min && end <= max && start <= end;
    }
    if !range_part.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(val) = range_part.parse::<u32>() else {
        return false;
    };
    let _ = step;
    val >= min && val <= max
}

pub fn valid_cron(expr: &str) -> bool {
    let trimmed = trim_ascii_ws(expr);
    if trimmed.is_empty()
        || !(5..=128).contains(&expr.chars().count())
        || expr.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return false;
    }
    let parts: Vec<&str> = trimmed.split_ascii_whitespace().collect();
    if parts.len() != 5 {
        return false;
    }
    let bounds = [(0, 59), (0, 23), (1, 31), (1, 12), (0, 7)];
    parts.into_iter().zip(bounds).all(|(field, (min, max))| {
        !field.is_empty() && field.split(',').all(|atom| valid_cron_atom(atom, min, max))
    })
}

pub fn is_forbidden_poll_header(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "host"
            | "connection"
            | "content-length"
            | "transfer-encoding"
            | "forwarded"
            | "via"
            | "te"
            | "trailer"
            | "upgrade"
            | "proxy-connection"
            | "__proto__"
            | "prototype"
            | "constructor"
    ) || lower.starts_with("x-forwarded-")
        || lower.starts_with("cf-")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SchemaPatternReason {
    Unanchored,
    QuantifierBudget,
    Unsafe,
    Invalid,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SchemaPatternIssue {
    pub(crate) field: Option<String>,
    pub(crate) pattern: String,
    pub(crate) reason: SchemaPatternReason,
}

fn dec_gt(lhs: &str, rhs: &str) -> bool {
    let l = lhs.trim_start_matches('0');
    let r = rhs.trim_start_matches('0');
    l.len() > r.len() || (l.len() == r.len() && l > r)
}

fn check_schema_pattern_structure(
    pattern: &str,
    allow_legacy_patterns: bool,
) -> Result<(), SchemaPatternReason> {
    if pattern.is_empty() || pattern.len() > 256 {
        return Err(SchemaPatternReason::Invalid);
    }
    let bytes = pattern.as_bytes();
    let mut in_class = false;
    let mut escaped = false;
    let mut unbounded = 0usize;
    let mut branch_start = true;
    let mut branch_anchored = false;
    let mut branch_unbounded = 0usize;
    let mut branch_var_count = 0usize;
    let mut branch_var_product = 1u64;
    let mut total_branch_work = 0u64;
    let mut groups: Vec<bool> = Vec::new();
    let mut last_group_complex = false;
    let mut prev_was_quantifier = false;
    let finish_branch = |anchored: &mut bool,
                         start: &mut bool,
                         b_unbounded: &mut usize,
                         b_var_count: &mut usize,
                         b_var_product: &mut u64,
                         total_work: &mut u64|
     -> Result<(), SchemaPatternReason> {
        let work = if *b_unbounded > 0 {
            if !*anchored {
                return Err(SchemaPatternReason::Unanchored);
            }
            if *b_var_product > 64 {
                return Err(SchemaPatternReason::QuantifierBudget);
            }
            b_var_product.saturating_mul(64)
        } else if *b_var_count > 0 {
            if *b_var_product > 4096 {
                return Err(SchemaPatternReason::QuantifierBudget);
            }
            if !*anchored {
                if *b_var_product > 64 {
                    return Err(if *b_var_count == 1 {
                        SchemaPatternReason::Unanchored
                    } else {
                        SchemaPatternReason::QuantifierBudget
                    });
                }
                b_var_product.saturating_mul(64)
            } else if *b_var_count == 1 {
                *b_var_product
            } else {
                if *b_var_product > 1024 {
                    return Err(SchemaPatternReason::QuantifierBudget);
                }
                b_var_product.saturating_mul(4)
            }
        } else {
            1
        };
        *total_work = total_work.saturating_add(work);
        if *total_work > 4096 {
            return Err(SchemaPatternReason::QuantifierBudget);
        }
        *start = true;
        *anchored = false;
        *b_unbounded = 0;
        *b_var_count = 0;
        *b_var_product = 1;
        Ok(())
    };
    let mut i = 0usize;
    while i < bytes.len() {
        let c = bytes[i];
        if escaped {
            if (b'1'..=b'9').contains(&c) || (c == b'k' && !in_class) {
                return Err(SchemaPatternReason::Unsafe);
            }
            escaped = false;
            last_group_complex = false;
            branch_start = false;
            prev_was_quantifier = false;
            i += 1;
            continue;
        }
        if c == b'\\' {
            escaped = true;
            branch_start = false;
            prev_was_quantifier = false;
            i += 1;
            continue;
        }
        if c == b'[' {
            in_class = true;
            branch_start = false;
            prev_was_quantifier = false;
            i += 1;
            continue;
        }
        if c == b']' && in_class {
            in_class = false;
            prev_was_quantifier = false;
            i += 1;
            continue;
        }
        if in_class {
            i += 1;
            continue;
        }
        if c == b'^' && branch_start && groups.is_empty() {
            branch_anchored = true;
            branch_start = false;
            last_group_complex = false;
            prev_was_quantifier = false;
            i += 1;
            continue;
        }
        if c == b'(' {
            if bytes.get(i + 1) == Some(&b'?') {
                if matches!(bytes.get(i + 2), Some(b'=' | b'!')) {
                    return Err(SchemaPatternReason::Unsafe);
                }
                if bytes.get(i + 2) == Some(&b'<') && matches!(bytes.get(i + 3), Some(b'=' | b'!'))
                {
                    return Err(SchemaPatternReason::Unsafe);
                }
                if bytes.get(i + 2) == Some(&b':') {
                    i += 2;
                }
            }
            groups.push(false);
            last_group_complex = false;
            branch_start = false;
            prev_was_quantifier = false;
            i += 1;
            continue;
        }
        if c == b')' {
            let complex = groups.pop().unwrap_or(true);
            last_group_complex = complex;
            if complex && let Some(parent) = groups.last_mut() {
                *parent = true;
            }
            branch_start = false;
            prev_was_quantifier = false;
            i += 1;
            continue;
        }
        if c == b'|' {
            if let Some(parent) = groups.last_mut() {
                *parent = true;
            } else if !allow_legacy_patterns {
                finish_branch(
                    &mut branch_anchored,
                    &mut branch_start,
                    &mut branch_unbounded,
                    &mut branch_var_count,
                    &mut branch_var_product,
                    &mut total_branch_work,
                )?;
            }
            last_group_complex = false;
            prev_was_quantifier = false;
            i += 1;
            continue;
        }
        let brace_quantifier = if c == b'{' {
            pattern[i..].find('}').and_then(|rel| {
                let inner = &pattern[i + 1..i + rel];
                if let Some((a, b)) = inner.split_once(',') {
                    if !a.is_empty()
                        && a.bytes().all(|d| d.is_ascii_digit())
                        && b.bytes().all(|d| d.is_ascii_digit())
                    {
                        if b.is_empty() {
                            Some((rel, true, 1u64))
                        } else {
                            let span = if dec_gt(b, a) {
                                match (a.parse::<u64>(), b.parse::<u64>()) {
                                    (Ok(lo), Ok(hi)) => {
                                        hi.saturating_sub(lo).saturating_add(1).min(4097)
                                    }
                                    _ => 4097,
                                }
                            } else {
                                1
                            };
                            Some((rel, false, span))
                        }
                    } else {
                        None
                    }
                } else if !inner.is_empty() && inner.bytes().all(|d| d.is_ascii_digit()) {
                    Some((rel, false, 1u64))
                } else {
                    None
                }
            })
        } else {
            None
        };
        if matches!(c, b'*' | b'+' | b'?') || brace_quantifier.is_some() {
            if c == b'?' && prev_was_quantifier {
                last_group_complex = false;
                branch_start = false;
                prev_was_quantifier = false;
                i += 1;
                continue;
            }
            if last_group_complex {
                return Err(SchemaPatternReason::Unsafe);
            }
            if let Some(parent) = groups.last_mut() {
                *parent = true;
            }
            let is_unbounded =
                matches!(c, b'*' | b'+') || brace_quantifier.is_some_and(|(_, unb, _)| unb);
            if is_unbounded {
                if !allow_legacy_patterns && !branch_anchored {
                    return Err(SchemaPatternReason::Unanchored);
                }
                unbounded += 1;
                if unbounded > 1 {
                    return Err(SchemaPatternReason::QuantifierBudget);
                }
                branch_unbounded += 1;
            } else if !allow_legacy_patterns {
                let span = if c == b'?' {
                    2
                } else {
                    brace_quantifier.map_or(1, |(_, _, s)| s)
                };
                if span > 1 {
                    branch_var_count += 1;
                    branch_var_product = branch_var_product.saturating_mul(span).min(4097);
                }
            }
            if let Some((rel, _, _)) = brace_quantifier {
                i += rel;
            }
            last_group_complex = false;
            branch_start = false;
            prev_was_quantifier = true;
            i += 1;
            continue;
        }
        last_group_complex = false;
        branch_start = false;
        prev_was_quantifier = false;
        i += 1;
    }
    if !allow_legacy_patterns {
        finish_branch(
            &mut branch_anchored,
            &mut branch_start,
            &mut branch_unbounded,
            &mut branch_var_count,
            &mut branch_var_product,
            &mut total_branch_work,
        )?;
    }
    Ok(())
}

fn check_schema_pattern(
    pattern: &str,
    allow_legacy_patterns: bool,
) -> Result<(), SchemaPatternReason> {
    check_schema_pattern_structure(pattern, allow_legacy_patterns)?;
    if !with_compiled_schema_pattern(pattern, |re| re.is_some()) {
        return Err(SchemaPatternReason::Invalid);
    }
    Ok(())
}

const MAX_STATIC_PATTERN_STRING_CHARS: i64 = 4096;
const SCHEMA_REGEX_SIZE_LIMIT_BYTES: usize = 4 * 1024 * 1024;
const SCHEMA_REGEX_CACHE_MAX_ENTRIES: usize = 256;

thread_local! {
    static SCHEMA_REGEX_CACHE: RefCell<HashMap<String, Option<regex::Regex>>> =
        RefCell::new(HashMap::new());
}

fn compile_schema_pattern_uncached(pattern: &str) -> Option<regex::Regex> {
    let normalized = ecma_regex::normalize_js_unicode_pattern(pattern).ok()?;
    regex::RegexBuilder::new(&normalized)
        .size_limit(SCHEMA_REGEX_SIZE_LIMIT_BYTES)
        .dfa_size_limit(SCHEMA_REGEX_SIZE_LIMIT_BYTES)
        .build()
        .ok()
}

fn with_compiled_schema_pattern<R>(pattern: &str, f: impl FnOnce(Option<&regex::Regex>) -> R) -> R {
    SCHEMA_REGEX_CACHE.with(|cache| {
        let mut map = cache.borrow_mut();
        if let Some(entry) = map.get(pattern) {
            return f(entry.as_ref());
        }
        let compiled = compile_schema_pattern_uncached(pattern);
        if map.len() >= SCHEMA_REGEX_CACHE_MAX_ENTRIES {
            map.clear();
        }
        let entry = map.entry(pattern.to_owned()).or_insert(compiled);
        f(entry.as_ref())
    })
}

fn matches_static_string_constraints(
    value: &str,
    map: &serde_json::Map<String, Value>,
    non_empty: bool,
) -> bool {
    let len = value.chars().count() as i64;
    if non_empty && len < 1 {
        return false;
    }
    if let Some(lo) = map.get("minLength").and_then(safe_integer_value)
        && len < lo
    {
        return false;
    }
    if let Some(hi) = map.get("maxLength").and_then(safe_integer_value)
        && len > hi
    {
        return false;
    }
    if let Some(max_bytes) = map.get("x-maxUtf8Bytes").and_then(safe_integer_value)
        && (max_bytes < 0 || (value.len() as i64) > max_bytes)
    {
        return false;
    }
    if let Some(pat) = map.get("pattern").and_then(Value::as_str) {
        if len > MAX_STATIC_PATTERN_STRING_CHARS {
            return false;
        }
        if !pat.is_empty() {
            if check_schema_pattern_structure(pat, true).is_err() {
                return false;
            }
            if !with_compiled_schema_pattern(pat, |re| re.is_some_and(|r| r.is_match(value))) {
                return false;
            }
        }
    }
    true
}

fn safe_schema_pattern(pattern: &str, allow_legacy_patterns: bool) -> bool {
    check_schema_pattern(pattern, allow_legacy_patterns).is_ok()
}

pub(crate) fn find_schema_pattern_issue(
    schema: &Value,
    depth: usize,
    field_path: &str,
    allow_legacy_patterns: bool,
) -> Option<SchemaPatternIssue> {
    if depth > 32 {
        return None;
    }
    let map = schema.as_object()?;
    if let Some(pat) = map.get("pattern").and_then(Value::as_str)
        && let Err(reason) = check_schema_pattern(pat, allow_legacy_patterns)
    {
        return Some(SchemaPatternIssue {
            field: (!field_path.is_empty()).then(|| field_path.to_string()),
            pattern: pat.to_string(),
            reason,
        });
    }
    if let Some(props) = map.get("properties").and_then(Value::as_object) {
        for (k, v) in props {
            if matches!(k.as_str(), "__proto__" | "prototype" | "constructor") {
                continue;
            }
            let next = if field_path.is_empty() {
                k.clone()
            } else {
                format!("{field_path}.{k}")
            };
            if let Some(issue) =
                find_schema_pattern_issue(v, depth + 1, &next, allow_legacy_patterns)
            {
                return Some(issue);
            }
        }
    }
    if let Some(items) = map.get("items") {
        let next = if field_path.is_empty() {
            "[]".to_string()
        } else {
            format!("{field_path}[]")
        };
        if let Some(issue) =
            find_schema_pattern_issue(items, depth + 1, &next, allow_legacy_patterns)
        {
            return Some(issue);
        }
    }
    if let Some(ap) = map.get("additionalProperties").filter(|v| v.is_object()) {
        let next = if field_path.is_empty() {
            "*".to_string()
        } else {
            format!("{field_path}.*")
        };
        if let Some(issue) = find_schema_pattern_issue(ap, depth + 1, &next, allow_legacy_patterns)
        {
            return Some(issue);
        }
    }
    None
}

pub(crate) fn format_schema_pattern_issue(issue: &SchemaPatternIssue) -> String {
    let label = match issue.field.as_deref() {
        Some(field) if !field.is_empty() => format!("The pattern for `{field}`"),
        _ => "This schema pattern".to_string(),
    };
    match issue.reason {
        SchemaPatternReason::Unanchored => {
            if issue.pattern.starts_with('^') {
                format!("{label} must start with ^ on every branch.")
            } else {
                let example = if issue.pattern.ends_with('$') {
                    format!("^{}", issue.pattern)
                } else {
                    format!("^{}$", issue.pattern)
                };
                if example.len() <= 48 && check_schema_pattern(&example, false).is_ok() {
                    format!("{label} must start with ^, such as {example}.")
                } else {
                    format!("{label} must start with ^ on every branch.")
                }
            }
        }
        SchemaPatternReason::QuantifierBudget => {
            format!("{label} has too many variable repeats. Simplify or bound the repetition.")
        }
        SchemaPatternReason::Unsafe => {
            format!(
                "{label} uses unsupported regex features such as nested repeats, lookarounds, or backreferences."
            )
        }
        SchemaPatternReason::Invalid => {
            format!("{label} is not a valid regular expression within 256 bytes.")
        }
    }
}

fn value_matches_schema_type(value: &Value, kind: &Value) -> bool {
    match kind {
        Value::String(name) => matches_type(value, name),
        Value::Array(types) => types
            .iter()
            .filter_map(Value::as_str)
            .any(|name| matches_type(value, name)),
        _ => false,
    }
}

fn value_satisfies_leaf_constraints(value: &Value, map: &serde_json::Map<String, Value>) -> bool {
    if let Some(kind) = map.get("type")
        && !value_matches_schema_type(value, kind)
    {
        return false;
    }
    match value {
        Value::Number(num) => {
            if let Some(x) = num.as_f64() {
                if let Some(lo) = map.get("minimum").and_then(safe_integer_value)
                    && x < lo as f64
                {
                    return false;
                }
                if let Some(hi) = map.get("maximum").and_then(safe_integer_value)
                    && x > hi as f64
                {
                    return false;
                }
            }
        }
        Value::String(s) => {
            if !matches_static_string_constraints(s, map, false) {
                return false;
            }
        }
        Value::Array(arr) => {
            let len = arr.len() as i64;
            if let Some(lo) = map.get("minItems").and_then(safe_integer_value)
                && len < lo
            {
                return false;
            }
            if let Some(hi) = map.get("maxItems").and_then(safe_integer_value)
                && len > hi
            {
                return false;
            }
        }
        _ => {}
    }
    true
}

fn valid_form_input_schema(schema: &Value, depth: usize, allow_legacy_patterns: bool) -> bool {
    valid_json_schema_subset(schema, depth, true, allow_legacy_patterns)
}

fn valid_json_schema_subset(
    schema: &Value,
    depth: usize,
    require_constrained_object_root: bool,
    allow_legacy_patterns: bool,
) -> bool {
    if depth > 32 {
        return false;
    }
    let Some(map) = schema.as_object() else {
        return false;
    };
    const ALLOWED_KEYS: &[&str] = &[
        "type",
        "properties",
        "required",
        "items",
        "additionalProperties",
        "description",
        "title",
        "enum",
        "const",
        "minLength",
        "maxLength",
        "x-maxUtf8Bytes",
        "minimum",
        "maximum",
        "minItems",
        "maxItems",
        "pattern",
        "format",
        "default",
        "examples",
        "$schema",
    ];
    if map.keys().any(|k| {
        matches!(k.as_str(), "__proto__" | "prototype" | "constructor")
            || !ALLOWED_KEYS.contains(&k.as_str())
    }) {
        return false;
    }
    if depth == 0 && require_constrained_object_root {
        if map.get("type").and_then(Value::as_str) != Some("object") {
            return false;
        }
        let has_props = map
            .get("properties")
            .and_then(Value::as_object)
            .is_some_and(|p| !p.is_empty());
        let closed = map.get("additionalProperties") == Some(&Value::Bool(false));
        if !has_props && !closed {
            return false;
        }
    }
    if let Some(kind) = map.get("type") {
        let ok = match kind {
            Value::String(s) => matches!(
                s.as_str(),
                "null" | "boolean" | "object" | "array" | "number" | "integer" | "string"
            ),
            Value::Array(arr) => {
                let mut seen = BTreeSet::new();
                !arr.is_empty()
                    && arr.iter().all(|v| {
                        v.as_str().is_some_and(|s| {
                            seen.insert(s)
                                && matches!(
                                    s,
                                    "null"
                                        | "boolean"
                                        | "object"
                                        | "array"
                                        | "number"
                                        | "integer"
                                        | "string"
                                )
                        })
                    })
            }
            _ => false,
        };
        if !ok {
            return false;
        }
    }
    for k in ["description", "title", "format", "$schema"] {
        if let Some(v) = map.get(k)
            && !v.is_string()
        {
            return false;
        }
    }
    if let Some(fmt) = map.get("format")
        && !matches!(fmt.as_str(), Some("date-time" | "uuid" | "uri"))
    {
        return false;
    }
    if let Some(pat) = map.get("pattern")
        && pat
            .as_str()
            .is_none_or(|p| !safe_schema_pattern(p, allow_legacy_patterns))
    {
        return false;
    }
    for k in [
        "minLength",
        "maxLength",
        "x-maxUtf8Bytes",
        "minItems",
        "maxItems",
    ] {
        if let Some(v) = map.get(k)
            && safe_integer_value(v).is_none_or(|n| n < 0)
        {
            return false;
        }
    }
    for k in ["minimum", "maximum"] {
        if let Some(v) = map.get(k)
            && safe_integer_value(v).is_none()
        {
            return false;
        }
    }
    for (lo_k, hi_k) in [
        ("minimum", "maximum"),
        ("minLength", "maxLength"),
        ("minLength", "x-maxUtf8Bytes"),
        ("minItems", "maxItems"),
    ] {
        if let (Some(lo), Some(hi)) = (
            map.get(lo_k).and_then(safe_integer_value),
            map.get(hi_k).and_then(safe_integer_value),
        ) && lo > hi
        {
            return false;
        }
    }
    if let Some(en) = map.get("enum") {
        let Some(arr) = en.as_array() else {
            return false;
        };
        if arr.is_empty() || arr.len() > 100 {
            return false;
        }
        if arr
            .iter()
            .any(|v| !value_satisfies_leaf_constraints(v, map))
        {
            return false;
        }
    }
    if let Some(constant) = map.get("const") {
        if !value_satisfies_leaf_constraints(constant, map) {
            return false;
        }
        if let Some(arr) = map.get("enum").and_then(Value::as_array) {
            let Ok(const_canon) = canonical::canonicalize_json(constant) else {
                return false;
            };
            if !arr
                .iter()
                .any(|v| canonical::canonicalize_json(v).is_ok_and(|c| c == const_canon))
            {
                return false;
            }
        }
    }
    if let Some(req) = map.get("required") {
        let Some(arr) = req.as_array() else {
            return false;
        };
        let mut seen = BTreeSet::new();
        for v in arr {
            let Some(k) = v.as_str() else {
                return false;
            };
            if matches!(k, "__proto__" | "prototype" | "constructor") || !seen.insert(k) {
                return false;
            }
        }
        if map.get("additionalProperties") == Some(&Value::Bool(false)) {
            let props = map.get("properties").and_then(Value::as_object);
            if arr
                .iter()
                .filter_map(Value::as_str)
                .any(|k| props.is_none_or(|p| !p.contains_key(k)))
            {
                return false;
            }
        }
    }
    if let Some(props) = map.get("properties") {
        let Some(pmap) = props.as_object() else {
            return false;
        };
        if pmap.iter().any(|(k, v)| {
            matches!(k.as_str(), "__proto__" | "prototype" | "constructor")
                || !valid_json_schema_subset(
                    v,
                    depth + 1,
                    require_constrained_object_root,
                    allow_legacy_patterns,
                )
        }) {
            return false;
        }
    }
    if let Some(items) = map.get("items")
        && !valid_json_schema_subset(
            items,
            depth + 1,
            require_constrained_object_root,
            allow_legacy_patterns,
        )
    {
        return false;
    }
    if let Some(ap) = map.get("additionalProperties")
        && !ap.is_boolean()
        && !valid_json_schema_subset(
            ap,
            depth + 1,
            require_constrained_object_root,
            allow_legacy_patterns,
        )
    {
        return false;
    }
    depth > 0 || !has_forbidden_keys_recursive(schema, 0)
}

fn valid_ident_segment(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && !matches!(s, "__proto__" | "prototype" | "constructor")
        && (s.as_bytes()[0].is_ascii_alphabetic() || s.as_bytes()[0] == b'_')
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn safe_trigger_path(s: &str) -> bool {
    if s.is_empty() || s.len() > 256 {
        return false;
    }
    let parts: Vec<&str> = s.split('.').collect();
    (1..=8).contains(&parts.len()) && parts.into_iter().all(valid_ident_segment)
}

fn valid_tool_name(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn valid_query_param(s: &str, allow_brackets: bool) -> bool {
    (1..=64).contains(&s.len())
        && s.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'_' | b'.' | b'-')
                || (allow_brackets && matches!(b, b'[' | b']'))
        })
}

fn is_secret_ref_object(v: &Value) -> bool {
    let Some(m) = v.as_object() else {
        return false;
    };
    let has_ref = m
        .get("$secretRef")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    if !has_ref {
        return false;
    }
    match m.len() {
        1 => true,
        2 => matches!(
            m.get("prefix").and_then(Value::as_str),
            Some("Bearer " | "Basic " | "Token " | "Bot " | "ApiKey " | "SSWS ")
        ),
        _ => false,
    }
}

fn has_forbidden_keys_recursive(value: &Value, depth: usize) -> bool {
    if depth > 64 {
        return true;
    }
    match value {
        Value::Object(map) => map.iter().any(|(k, v)| {
            matches!(k.as_str(), "__proto__" | "prototype" | "constructor")
                || has_forbidden_keys_recursive(v, depth + 1)
        }),
        Value::Array(items) => items
            .iter()
            .any(|v| has_forbidden_keys_recursive(v, depth + 1)),
        _ => false,
    }
}

fn schema_allows_type(schema: &Value, target: &str) -> bool {
    schema_allows_type_opts(schema, target, false)
}

fn schema_allows_type_opts(schema: &Value, target: &str, non_empty_string: bool) -> bool {
    if let Value::Bool(allowed) = schema {
        return *allowed;
    }
    let Some(map) = schema.as_object() else {
        return false;
    };
    let type_ok = match map.get("type") {
        None => true,
        Some(Value::String(s)) => s == target,
        Some(Value::Array(arr)) => arr.iter().any(|v| v.as_str() == Some(target)),
        _ => false,
    };
    if !type_ok {
        return false;
    }
    match target {
        "string" => {
            let min_len = map.get("minLength").and_then(safe_integer_value);
            let max_len = map.get("maxLength").and_then(safe_integer_value);
            let max_utf8_bytes = map.get("x-maxUtf8Bytes").and_then(safe_integer_value);
            if max_utf8_bytes.is_some_and(|hi| hi < 0) {
                return false;
            }
            if let (Some(lo), Some(hi)) = (min_len, max_len)
                && lo > hi
            {
                return false;
            }
            if let (Some(lo), Some(hi)) = (min_len, max_utf8_bytes)
                && lo > hi
            {
                return false;
            }
            if non_empty_string
                && (max_len.is_some_and(|hi| hi < 1) || max_utf8_bytes.is_some_and(|hi| hi < 1))
            {
                return false;
            }
        }
        "integer" | "number" => {
            if let (Some(lo), Some(hi)) = (
                map.get("minimum").and_then(Value::as_f64),
                map.get("maximum").and_then(Value::as_f64),
            ) && lo > hi
            {
                return false;
            }
        }
        "array" => {
            if let (Some(lo), Some(hi)) = (
                map.get("minItems").and_then(safe_integer_value),
                map.get("maxItems").and_then(safe_integer_value),
            ) && lo > hi
            {
                return false;
            }
        }
        _ => {}
    }
    let value_fits = |v: &Value| -> bool {
        if !matches_type(v, target) {
            return false;
        }
        match v {
            Value::String(s) => {
                if !matches_static_string_constraints(s, map, non_empty_string) {
                    return false;
                }
            }
            Value::Number(n) => {
                if let Some(x) = n.as_f64() {
                    if let Some(lo) = map.get("minimum").and_then(Value::as_f64)
                        && x < lo
                    {
                        return false;
                    }
                    if let Some(hi) = map.get("maximum").and_then(Value::as_f64)
                        && x > hi
                    {
                        return false;
                    }
                }
            }
            Value::Array(items) => {
                let len = items.len() as i64;
                if let Some(lo) = map.get("minItems").and_then(safe_integer_value)
                    && len < lo
                {
                    return false;
                }
                if let Some(hi) = map.get("maxItems").and_then(safe_integer_value)
                    && len > hi
                {
                    return false;
                }
            }
            _ => {}
        }
        true
    };
    match (map.get("const"), map.get("enum").and_then(Value::as_array)) {
        (Some(constant), Some(en)) => {
            let Ok(const_canon) = canonical::canonicalize_json(constant) else {
                return false;
            };
            en.iter()
                .any(|v| canonical::canonicalize_json(v).is_ok_and(|c| c == const_canon))
                && value_fits(constant)
        }
        (Some(constant), None) => value_fits(constant),
        (None, Some(en)) => en.iter().any(value_fits),
        (None, None) => true,
    }
}

fn schema_allows_scalar_key(schema: &Value) -> bool {
    schema_allows_type_opts(schema, "string", true)
        || schema_allows_type(schema, "integer")
        || schema_allows_type(schema, "number")
}

fn resolve_schema_dot_path<'a>(root: &'a Value, dot_path: &str) -> Result<Option<&'a Value>, ()> {
    if dot_path == "$" {
        return Ok(Some(root));
    }
    let mut current = root;
    for seg in dot_path.split('.') {
        let Some(map) = current.as_object() else {
            return Err(());
        };
        if !schema_allows_type(current, "object") {
            return Err(());
        }
        if let Some(sub) = map
            .get("properties")
            .and_then(Value::as_object)
            .and_then(|props| props.get(seg))
        {
            current = sub;
        } else if map.get("additionalProperties") == Some(&Value::Bool(false)) {
            return Err(());
        } else if let Some(ap) = map.get("additionalProperties").filter(|v| v.is_object()) {
            current = ap;
        } else {
            return Ok(None);
        }
    }
    Ok(Some(current))
}

fn check_trigger_config(
    trigger: &TriggerSpec,
    connect_profile_slug: &str,
    schemas: &BTreeMap<String, Value>,
    options: ValidateOptions,
    report: &mut ValidationReport,
) {
    let id = Some(trigger.id.as_str());
    if !options.allow_legacy_wave4 {
        let raw_trigger = Value::Object(trigger.extra.clone());
        wave4::check_reentry_policy(&raw_trigger, id, report);
        wave4::check_email_trigger(
            &raw_trigger,
            matches!(trigger.kind, TriggerType::Email),
            id,
            report,
        );
    }
    match trigger.kind {
        TriggerType::Poll => {
            let has_cron = trigger.cron.is_some();
            let interval_val = trigger.extra.get("intervalSec");
            let has_interval = interval_val.is_some();
            if has_cron == has_interval {
                report.error(
                    "INVALID_POLL_TRIGGER",
                    "trigger",
                    id,
                    "Poll trigger requires exactly one of cron or intervalSec.",
                );
            }
            if let Some(val) = interval_val
                && safe_integer_value(val).is_none_or(|n| !(30..=86_400).contains(&n))
            {
                report.error(
                    "INVALID_POLL_TRIGGER",
                    "trigger.intervalSec",
                    id,
                    "intervalSec must be an integer between 30 and 86400.",
                );
            }
            match trigger.extra.get("source").and_then(Value::as_object) {
                None => report.error(
                    "INVALID_POLL_TRIGGER",
                    "trigger.source",
                    id,
                    "Poll trigger requires a source object.",
                ),
                Some(source) => match source.get("kind").and_then(Value::as_str) {
                    Some("connect_tool") => {
                        if source
                            .get("tool")
                            .and_then(Value::as_str)
                            .is_none_or(|s| !valid_tool_name(s))
                        {
                            report.error(
                                "INVALID_POLL_TRIGGER",
                                "trigger.source.tool",
                                id,
                                "Connect poll source requires a valid tool name.",
                            );
                        }
                        if source
                            .get("schemaHash")
                            .and_then(Value::as_str)
                            .is_none_or(|s| !valid_schema_hash(s))
                        {
                            report.error(
                                "INVALID_POLL_TRIGGER",
                                "trigger.source.schemaHash",
                                id,
                                "Connect poll source requires a pinned sha256 schemaHash.",
                            );
                        }
                        if source.get("args").is_some_and(|v| !v.is_object()) {
                            report.error(
                                "INVALID_POLL_TRIGGER",
                                "trigger.source.args",
                                id,
                                "Connect poll source args must be an object.",
                            );
                        } else if source
                            .get("args")
                            .is_some_and(|v| contains_runtime_template(v, 0))
                        {
                            report.error(
                                "INVALID_ARGUMENTS",
                                "trigger.source.args",
                                id,
                                "Static poll arguments cannot contain $expr or $secretRef objects.",
                            );
                        }
                        if let Some(cp) = source.get("cursorParam") {
                            if cp.as_str().is_none_or(|s| !valid_ident_segment(s)) {
                                report.error(
                                    "INVALID_POLL_TRIGGER",
                                    "trigger.source.cursorParam",
                                    id,
                                    "cursorParam must be a safe identifier.",
                                );
                            } else if let (Some(cp_str), Some(args_obj)) =
                                (cp.as_str(), source.get("args").and_then(Value::as_object))
                                && args_obj.contains_key(cp_str)
                            {
                                report.error(
                                    "INVALID_POLL_TRIGGER",
                                    "trigger.source.cursorParam",
                                    id,
                                    "cursorParam cannot collide with a static key in source.args.",
                                );
                            }
                        }
                        if let Some(se) = source.get("sideEffects")
                            && se.as_str() != Some("none")
                        {
                            report.error(
                                "INVALID_POLL_TRIGGER",
                                "trigger.source.sideEffects",
                                id,
                                "Poll sources must be read-only (sideEffects: none).",
                            );
                        }
                        if let Some(tool) = source.get("tool").and_then(Value::as_str) {
                            let hash = source.get("schemaHash").and_then(Value::as_str);
                            if let Some(entry) = schemas.get(tool) {
                                if let Some(name) = entry.get("name")
                                    && (name != tool
                                        || hash.is_some_and(|pin| {
                                            canonical::tool_digest(entry).as_deref() != Ok(pin)
                                        }))
                                {
                                    report.error(
                                        "SCHEMA_HASH_MISMATCH",
                                        "trigger.source",
                                        id,
                                        "Poll tool name or schema hash does not match the Connect descriptor.",
                                    );
                                }
                                if !static_arguments_match(source.get("args"), entry) {
                                    report.error(
                                        "INVALID_ARGUMENTS",
                                        "trigger.source.args",
                                        id,
                                        "Static poll arguments violate the tool input schema.",
                                    );
                                }
                                if let Some(cp_str) = source
                                    .get("cursorParam")
                                    .and_then(Value::as_str)
                                    .filter(|s| valid_ident_segment(s))
                                    && let Some(in_schema) =
                                        entry.get("inputSchema").and_then(Value::as_object)
                                {
                                    let is_req = in_schema
                                        .get("required")
                                        .and_then(Value::as_array)
                                        .is_some_and(|req| {
                                            req.iter().any(|v| v.as_str() == Some(cp_str))
                                        });
                                    let prop = in_schema
                                        .get("properties")
                                        .and_then(Value::as_object)
                                        .and_then(|p| p.get(cp_str));
                                    if is_req {
                                        report.error(
                                            "INVALID_POLL_TRIGGER",
                                            "trigger.source.cursorParam",
                                            id,
                                            "cursorParam cannot reference a required static input parameter.",
                                        );
                                    } else if let Some(prop_schema) = prop {
                                        if !schema_allows_type_opts(prop_schema, "string", true) {
                                            report.error(
                                                "INVALID_POLL_TRIGGER",
                                                "trigger.source.cursorParam",
                                                id,
                                                "cursorParam must accept non-empty string cursor values.",
                                            );
                                        }
                                    } else if in_schema.get("additionalProperties")
                                        == Some(&Value::Bool(false))
                                    {
                                        report.error(
                                            "INVALID_POLL_TRIGGER",
                                            "trigger.source.cursorParam",
                                            id,
                                            "cursorParam is not accepted by the tool input schema.",
                                        );
                                    } else if let Some(ap) = in_schema
                                        .get("additionalProperties")
                                        .filter(|v| *v != &Value::Bool(true))
                                        && !schema_allows_type_opts(ap, "string", true)
                                    {
                                        report.error(
                                            "INVALID_POLL_TRIGGER",
                                            "trigger.source.cursorParam",
                                            id,
                                            "cursorParam must satisfy additionalProperties string constraint.",
                                        );
                                    }
                                }
                                let is_read_only = entry
                                    .get("annotations")
                                    .and_then(Value::as_object)
                                    .is_some_and(|a| {
                                        a.get("readOnlyHint") == Some(&Value::Bool(true))
                                            && a.get("destructiveHint") != Some(&Value::Bool(true))
                                    });
                                if !is_read_only {
                                    report.error(
                                        "INVALID_POLL_TRIGGER",
                                        "trigger.source.tool",
                                        id,
                                        "Connect poll source must reference a tool with readOnlyHint: true and non-destructive annotations.",
                                    );
                                }
                                if let Some(out_schema) =
                                    entry.get("outputSchema").filter(|v| v.is_object())
                                {
                                    if let Some(ip) = trigger
                                        .extra
                                        .get("itemsPath")
                                        .and_then(Value::as_str)
                                        .filter(|p| *p == "$" || safe_trigger_path(p))
                                    {
                                        match resolve_schema_dot_path(out_schema, ip) {
                                            Err(()) => report.error(
                                                "INVALID_POLL_TRIGGER",
                                                "trigger.itemsPath",
                                                id,
                                                "Poll itemsPath must resolve to an array in the tool outputSchema.",
                                            ),
                                            Ok(Some(target)) => {
                                                if !schema_allows_type(target, "array") {
                                                    report.error(
                                                        "INVALID_POLL_TRIGGER",
                                                        "trigger.itemsPath",
                                                        id,
                                                        "Poll itemsPath must resolve to an array in the tool outputSchema.",
                                                    );
                                                } else if let Some(item_schema) = target
                                                    .get("items")
                                                    .filter(|v| v.is_object())
                                                    && let Some(dk) = trigger
                                                        .extra
                                                        .get("dedupeKeyPath")
                                                        .and_then(Value::as_str)
                                                        .filter(|p| safe_trigger_path(p))
                                                {
                                                    match resolve_schema_dot_path(item_schema, dk) {
                                                        Err(()) => report.error(
                                                            "INVALID_POLL_TRIGGER",
                                                            "trigger.dedupeKeyPath",
                                                            id,
                                                            "Poll dedupeKeyPath must resolve to a scalar field in array items.",
                                                        ),
                                                        Ok(Some(dk_schema))
                                                            if !schema_allows_scalar_key(
                                                                dk_schema,
                                                            ) =>
                                                        {
                                                            report.error(
                                                                "INVALID_POLL_TRIGGER",
                                                                "trigger.dedupeKeyPath",
                                                                id,
                                                                "Poll dedupeKeyPath must resolve to a scalar field in array items.",
                                                            );
                                                        }
                                                        Ok(_) => {}
                                                    }
                                                }
                                            }
                                            Ok(None) => {}
                                        }
                                    }
                                    if let Some(cp) = trigger
                                        .extra
                                        .get("cursorPath")
                                        .and_then(Value::as_str)
                                        .filter(|p| safe_trigger_path(p))
                                    {
                                        match resolve_schema_dot_path(out_schema, cp) {
                                            Err(()) => report.error(
                                                "INVALID_POLL_TRIGGER",
                                                "trigger.cursorPath",
                                                id,
                                                "Poll cursorPath must resolve to a scalar field in the tool outputSchema.",
                                            ),
                                            Ok(Some(cp_schema))
                                                if !schema_allows_scalar_key(cp_schema) =>
                                            {
                                                report.error(
                                                    "INVALID_POLL_TRIGGER",
                                                    "trigger.cursorPath",
                                                    id,
                                                    "Poll cursorPath must resolve to a scalar field in the tool outputSchema.",
                                                );
                                            }
                                            Ok(_) => {}
                                        }
                                    }
                                }
                            } else if options.strict_tools || !schemas.is_empty() {
                                report.error(
                                    "UNKNOWN_TOOL",
                                    "trigger.source.tool",
                                    id,
                                    "Poll tool is absent from the supplied schemas.",
                                );
                            }
                        }
                    }
                    Some("http_request") => {
                        if let Some(method) = source.get("method")
                            && method.as_str() != Some("GET")
                        {
                            report.error(
                                "INVALID_POLL_TRIGGER",
                                "trigger.source.method",
                                id,
                                "HTTP poll source only allows GET.",
                            );
                        }
                        if source.get("url").and_then(Value::as_str).is_none_or(|u| {
                            u.len() > 2048
                                || !(u.starts_with("https://") || u.starts_with("http://"))
                                || u.bytes().any(|b| b <= 0x20 || b == 0x7f)
                        }) {
                            report.error(
                                "INVALID_POLL_TRIGGER",
                                "trigger.source.url",
                                id,
                                "HTTP poll source requires a valid http(s) URL.",
                            );
                        }
                        if let Some(headers) = source.get("headers") {
                            let ok = headers.as_object().is_some_and(|map| {
                                let mut seen = BTreeSet::new();
                                map.iter().all(|(k, v)| {
                                    !k.is_empty()
                                        && !is_forbidden_poll_header(k)
                                        && seen.insert(k.to_ascii_lowercase())
                                        && (v.is_string() || is_secret_ref_object(v))
                                })
                            });
                            if !ok {
                                report.error(
                                    "INVALID_POLL_TRIGGER",
                                    "trigger.source.headers",
                                    id,
                                    "HTTP poll headers must map unique safe header names to strings or $secretRef objects.",
                                );
                            } else if !options.allow_legacy_http
                                && let Some(map) = headers.as_object()
                            {
                                validate_connect_secret_profiles(
                                    map,
                                    connect_profile_slug,
                                    "trigger.source.headers",
                                    id,
                                    report,
                                );
                            }
                        }
                        if let Some(qp) = source.get("cursorQueryParam")
                            && qp
                                .as_str()
                                .is_none_or(|s| !valid_query_param(s, !options.allow_legacy_http))
                        {
                            report.error(
                                "INVALID_POLL_TRIGGER",
                                "trigger.source.cursorQueryParam",
                                id,
                                "cursorQueryParam must be a safe query parameter name.",
                            );
                        }
                    }
                    _ => report.error(
                        "INVALID_POLL_TRIGGER",
                        "trigger.source.kind",
                        id,
                        "Poll source kind must be connect_tool or http_request.",
                    ),
                },
            }
            if trigger
                .extra
                .get("itemsPath")
                .and_then(Value::as_str)
                .is_none_or(|s| s != "$" && !safe_trigger_path(s))
            {
                report.error(
                    "INVALID_POLL_TRIGGER",
                    "trigger.itemsPath",
                    id,
                    "Poll trigger requires itemsPath (safe dot path or $).",
                );
            }
            if trigger
                .extra
                .get("dedupeKeyPath")
                .and_then(Value::as_str)
                .is_none_or(|s| !safe_trigger_path(s))
            {
                report.error(
                    "INVALID_POLL_TRIGGER",
                    "trigger.dedupeKeyPath",
                    id,
                    "Poll trigger requires a safe dedupeKeyPath.",
                );
            }
            if let Some(cp) = trigger.extra.get("cursorPath") {
                if cp.as_str().is_none_or(|s| !safe_trigger_path(s)) {
                    report.error(
                        "INVALID_POLL_TRIGGER",
                        "trigger.cursorPath",
                        id,
                        "cursorPath must be a safe dot path.",
                    );
                } else if let Some(source) = trigger.extra.get("source").and_then(Value::as_object)
                {
                    match source.get("kind").and_then(Value::as_str) {
                        Some("connect_tool")
                            if source
                                .get("cursorParam")
                                .and_then(Value::as_str)
                                .is_none_or(|s| !valid_ident_segment(s)) =>
                        {
                            report.error(
                                "INVALID_POLL_TRIGGER",
                                "trigger.source.cursorParam",
                                id,
                                "cursorPath requires source.cursorParam on connect_tool polls.",
                            );
                        }
                        Some("http_request")
                            if source
                                .get("cursorQueryParam")
                                .and_then(Value::as_str)
                                .is_none_or(|s| {
                                    !valid_query_param(s, !options.allow_legacy_http)
                                }) =>
                        {
                            report.error(
                                "INVALID_POLL_TRIGGER",
                                "trigger.source.cursorQueryParam",
                                id,
                                "cursorPath requires source.cursorQueryParam on http_request polls.",
                            );
                        }
                        _ => {}
                    }
                }
            }
            if let Some(max) = trigger.extra.get("maxItemsPerPoll")
                && safe_integer_value(max).is_none_or(|n| !(1..=100).contains(&n))
            {
                report.error(
                    "INVALID_POLL_TRIGGER",
                    "trigger.maxItemsPerPoll",
                    id,
                    "maxItemsPerPoll must be an integer between 1 and 100.",
                );
            }
        }
        TriggerType::Form => {
            if let Some(mode) = trigger.extra.get("authMode")
                && !matches!(mode.as_str(), Some("public_signed" | "authenticated"))
            {
                report.error(
                    "INVALID_FORM_TRIGGER",
                    "trigger.authMode",
                    id,
                    "authMode must be public_signed or authenticated.",
                );
            }
            if let Some(title) = trigger.extra.get("title")
                && title
                    .as_str()
                    .is_none_or(|s| !(1..=160).contains(&s.chars().count()))
            {
                report.error(
                    "INVALID_FORM_TRIGGER",
                    "trigger.title",
                    id,
                    "Form title must be 1..=160 characters.",
                );
            }
            if let Some(label) = trigger.extra.get("submitLabel")
                && label
                    .as_str()
                    .is_none_or(|s| !(1..=80).contains(&s.chars().count()))
            {
                report.error(
                    "INVALID_FORM_TRIGGER",
                    "trigger.submitLabel",
                    id,
                    "submitLabel must be 1..=80 characters.",
                );
            }
            if let Some(fields_val) = trigger.extra.get("fields") {
                match fields_val.as_array() {
                    Some(fields) if (1..=50).contains(&fields.len()) => {
                        let mut seen = BTreeSet::new();
                        for (idx, field) in fields.iter().enumerate() {
                            let fpath = format!("trigger.fields[{idx}]");
                            let Some(obj) = field.as_object() else {
                                report.error(
                                    "INVALID_FORM_TRIGGER",
                                    &fpath,
                                    id,
                                    "Form field must be an object.",
                                );
                                continue;
                            };
                            let Some(name) = obj.get("name").and_then(Value::as_str) else {
                                report.error(
                                    "INVALID_FORM_TRIGGER",
                                    &fpath,
                                    id,
                                    "Form field requires a safe name.",
                                );
                                continue;
                            };
                            if !valid_ident_segment(name) || !seen.insert(name) {
                                report.error(
                                    "INVALID_FORM_TRIGGER",
                                    &fpath,
                                    id,
                                    "Form field names must be unique safe identifiers.",
                                );
                            }
                            if obj
                                .get("label")
                                .and_then(Value::as_str)
                                .is_none_or(|s| !(1..=120).contains(&s.chars().count()))
                            {
                                report.error(
                                    "INVALID_FORM_TRIGGER",
                                    &fpath,
                                    id,
                                    "Form field requires a 1..=120 character label.",
                                );
                            }
                            let kind = obj.get("type").and_then(Value::as_str);
                            if !matches!(
                                kind,
                                Some(
                                    "string"
                                        | "number"
                                        | "integer"
                                        | "boolean"
                                        | "email"
                                        | "select"
                                        | "textarea"
                                )
                            ) {
                                report.error(
                                    "INVALID_FORM_TRIGGER",
                                    &fpath,
                                    id,
                                    "Unsupported form field type.",
                                );
                            }
                            if obj.get("required").is_some_and(|v| !v.is_boolean()) {
                                report.error(
                                    "INVALID_FORM_TRIGGER",
                                    &fpath,
                                    id,
                                    "Form field required flag must be boolean.",
                                );
                            }
                            if kind == Some("select") {
                                let valid_opts = obj
                                    .get("options")
                                    .and_then(Value::as_array)
                                    .is_some_and(|opts| {
                                        (1..=50).contains(&opts.len())
                                            && opts.iter().all(|o| {
                                                o.as_str().is_some_and(|s| {
                                                    (1..=120).contains(&s.chars().count())
                                                })
                                            })
                                    });
                                if !valid_opts {
                                    report.error(
                                        "INVALID_FORM_TRIGGER",
                                        &fpath,
                                        id,
                                        "Select form field requires 1..=50 non-empty options.",
                                    );
                                }
                            }
                        }
                    }
                    _ => report.error(
                        "INVALID_FORM_TRIGGER",
                        "trigger.fields",
                        id,
                        "Form fields must be a non-empty array of at most 50 fields.",
                    ),
                }
            }
            if trigger.extra.get("fields").is_none() && trigger.extra.get("inputSchema").is_none() {
                report.error(
                    "INVALID_FORM_TRIGGER",
                    "trigger",
                    id,
                    "Form trigger requires fields or inputSchema.",
                );
            }
            if let Some(schema) = trigger.extra.get("inputSchema")
                && !valid_form_input_schema(schema, 0, options.allow_legacy_patterns)
            {
                let message =
                    find_schema_pattern_issue(schema, 0, "", options.allow_legacy_patterns)
                        .map(|issue| format_schema_pattern_issue(&issue))
                        .unwrap_or_else(|| {
                            "Form inputSchema must be a valid constrained JSON object schema."
                                .to_string()
                        });
                report.error("INVALID_FORM_TRIGGER", "trigger.inputSchema", id, &message);
            }
        }
        TriggerType::Chat => {
            if let Some(mode) = trigger.extra.get("authMode")
                && !matches!(mode.as_str(), Some("public_signed" | "authenticated"))
            {
                report.error(
                    "INVALID_CHAT_TRIGGER",
                    "trigger.authMode",
                    id,
                    "authMode must be public_signed or authenticated.",
                );
            }
            if let Some(sk) = trigger.extra.get("sessionKeyPath")
                && sk.as_str().is_none_or(|s| !safe_trigger_path(s))
            {
                report.error(
                    "INVALID_CHAT_TRIGGER",
                    "trigger.sessionKeyPath",
                    id,
                    "sessionKeyPath must be a safe dot path.",
                );
            }
            if let Some(msg) = trigger.extra.get("welcomeMessage")
                && msg
                    .as_str()
                    .is_none_or(|s| !(1..=500).contains(&s.chars().count()))
            {
                report.error(
                    "INVALID_CHAT_TRIGGER",
                    "trigger.welcomeMessage",
                    id,
                    "welcomeMessage must be 1..=500 characters.",
                );
            }
            if let Some(max) = trigger.extra.get("maxMessageBytes")
                && safe_integer_value(max).is_none_or(|n| !(64..=65_536).contains(&n))
            {
                report.error(
                    "INVALID_CHAT_TRIGGER",
                    "trigger.maxMessageBytes",
                    id,
                    "maxMessageBytes must be an integer between 64 and 65536.",
                );
            }
        }
        TriggerType::Webhook => {
            if let Some(provider) = trigger.extra.get("provider")
                && !matches!(
                    provider.as_str(),
                    Some(
                        "archway"
                            | "shopify"
                            | "stripe"
                            | "slack"
                            | "github"
                            | "linear"
                            | "gorgias"
                            | "zendesk"
                            | "intercom"
                            | "hubspot"
                            | "klaviyo"
                            | "resend"
                            | "postmark"
                            | "twilio"
                            | "loop_returns"
                            | "recharge"
                            | "standard_webhooks"
                    )
                )
            {
                report.error(
                    "INVALID_WEBHOOK_TRIGGER",
                    "trigger.provider",
                    id,
                    "Unsupported webhook provider.",
                );
            }
            if let Some(event_types_val) = trigger.extra.get("eventTypes") {
                match event_types_val.as_array() {
                    Some(items) if (1..=50).contains(&items.len()) => {
                        let mut seen = BTreeSet::new();
                        for (idx, item) in items.iter().enumerate() {
                            let ok = item.as_str().is_some_and(|s| {
                                (1..=128).contains(&s.len())
                                    && s.bytes().all(|b| {
                                        b.is_ascii_alphanumeric()
                                            || matches!(b, b'.' | b'_' | b':' | b'/' | b'-')
                                    })
                                    && seen.insert(s)
                            });
                            if !ok {
                                report.error(
                                    "INVALID_WEBHOOK_TRIGGER",
                                    &format!("trigger.eventTypes[{idx}]"),
                                    id,
                                    "eventTypes entries must be unique valid event type identifiers.",
                                );
                            }
                        }
                    }
                    _ => report.error(
                        "INVALID_WEBHOOK_TRIGGER",
                        "trigger.eventTypes",
                        id,
                        "eventTypes must be a non-empty array of at most 50 event types.",
                    ),
                }
            }
        }
        TriggerType::McpTool if !options.allow_legacy_patterns => {
            if let Some(schema) = trigger.extra.get("inputSchema") {
                let is_object_root = schema
                    .as_object()
                    .and_then(|m| m.get("type"))
                    .and_then(Value::as_str)
                    == Some("object");
                if !is_object_root || !valid_json_schema_subset(schema, 0, false, false) {
                    let message = find_schema_pattern_issue(schema, 0, "", false)
                        .map(|issue| format_schema_pattern_issue(&issue))
                        .unwrap_or_else(|| {
                            "MCP tool inputSchema must be a valid JSON object schema.".to_string()
                        });
                    report.error(
                        "INVALID_MCP_TOOL_TRIGGER",
                        "trigger.inputSchema",
                        id,
                        &message,
                    );
                }
            }
            if let Some(schema) = trigger.extra.get("outputSchema")
                && !valid_json_schema_subset(schema, 0, false, false)
            {
                let message = find_schema_pattern_issue(schema, 0, "", false)
                    .map(|issue| format_schema_pattern_issue(&issue))
                    .unwrap_or_else(|| {
                        "MCP tool outputSchema must be a valid JSON Schema.".to_string()
                    });
                report.error(
                    "INVALID_MCP_TOOL_TRIGGER",
                    "trigger.outputSchema",
                    id,
                    &message,
                );
            }
        }
        _ => {}
    }
    if trigger.kind != TriggerType::Webhook {
        if trigger.extra.contains_key("provider") {
            report.error(
                "INVALID_WEBHOOK_TRIGGER",
                "trigger.provider",
                id,
                "provider is only valid on webhook triggers.",
            );
        }
        if trigger.extra.contains_key("eventTypes") {
            report.error(
                "INVALID_WEBHOOK_TRIGGER",
                "trigger.eventTypes",
                id,
                "eventTypes is only valid on webhook triggers.",
            );
        }
    }
}

#[derive(Clone, Default)]
struct Provenance<'a> {
    ancestors: BTreeSet<&'a str>,
    output_ancestors: BTreeSet<&'a str>,
    output_dominators: BTreeSet<&'a str>,
}

impl Provenance<'_> {
    fn check(&self, reference: &expr::StepRef) -> Option<(&'static str, &'static str)> {
        let step = reference.step_id.as_str();
        if !self.ancestors.contains(step) {
            return Some(("NOT_UPSTREAM", "Step must be a strict upstream ancestor."));
        }
        if reference.field == expr::StepField::Output {
            if !self.output_ancestors.contains(step) {
                return Some((
                    "ERROR_PORT_OUTPUT",
                    "Step output is unavailable on its error path.",
                ));
            }
            if !reference.in_coalesce && !self.output_dominators.contains(step) {
                return Some((
                    "NON_DOMINATING_STEP_REF",
                    "Use coalesce for a step output unavailable on some paths.",
                ));
            }
        }
        None
    }
}

fn expressions(
    raw: &Value,
    path: &str,
    id: &str,
    provenance: &Provenance<'_>,
    in_loop: bool,
    kind: Option<&NodeKind>,
    report: &mut ValidationReport,
) {
    let mut pending = vec![(raw, path.to_owned())];
    while let Some((value, at)) = pending.pop() {
        let item_key = matches!(kind, Some(NodeKind::Dedupe(_)))
            && matches!(at.strip_prefix(path), Some(".keyExpr" | ".key"));
        let source = match value {
            Value::String(_) if item_key => Some(value),
            Value::Object(map) => map.get("$expr"),
            _ => None,
        };
        if let Some(source) = source {
            let parsed = source
                .as_str()
                .filter(|_| value.as_object().is_none_or(|map| map.len() == 1))
                .and_then(|s| expr::parse_expr(s).ok());
            if let Some(expr) = parsed {
                let join_key = matches!(
                    kind,
                    Some(NodeKind::Merge {
                        mode: MergeMode::JoinByKey,
                        ..
                    })
                ) && at.strip_prefix(path) == Some(".joinKey");
                if expr::expr_uses_loop(&expr) && !in_loop && !join_key && !item_key {
                    report.error(
                        "LOOP_SCOPE",
                        &at,
                        Some(id),
                        "Loop values require an enclosing item body.",
                    );
                }
                for reference in expr.step_refs() {
                    if let Some((code, message)) = provenance.check(reference) {
                        report.error(code, &at, Some(id), message);
                    }
                }
            } else {
                report.error(
                    "INVALID_EXPR",
                    &at,
                    Some(id),
                    "Expected one valid expression string.",
                );
            }
        }
        match value {
            Value::Object(map) => {
                for (key, v) in map {
                    if at == path
                        && key == "definition"
                        && matches!(kind, Some(NodeKind::Subflow(_)))
                    {
                        continue;
                    }
                    if at == path && key == "body" && matches!(kind, Some(NodeKind::ForEach { .. }))
                    {
                        if let Some(body) = v.as_object() {
                            for (key, item) in body {
                                if key != "nodes" {
                                    pending.push((item, format!("{at}.body.{key}")));
                                }
                            }
                        }
                    } else {
                        pending.push((v, format!("{at}.{key}")));
                    }
                }
            }
            Value::Array(items) => pending.extend(
                items
                    .iter()
                    .enumerate()
                    .map(|(i, v)| (v, format!("{at}[{i}]"))),
            ),
            _ => {}
        }
    }
}

fn arguments_match(args: Option<&Value>, entry: &Value) -> bool {
    let schema = entry.get("inputSchema").unwrap_or(entry);
    matches_schema(args.unwrap_or(&Value::Object(Config::new())), schema, 0)
}

const MAX_SCHEMA_DEPTH: usize = 64;

fn runtime_value(value: &Value) -> bool {
    is_expression(value)
        || value.as_object().is_some_and(|map| {
            map.len() == 1 && map.get("$secretRef").is_some_and(Value::is_string)
        })
}

fn matches_constant(value: &Value, expected: &Value, depth: usize) -> bool {
    if depth > MAX_SCHEMA_DEPTH {
        return false;
    }
    if runtime_value(value) {
        return true;
    }
    match (value, expected) {
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b)
                    .all(|(x, y)| matches_constant(x, y, depth + 1))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(k, x)| b.get(k).is_some_and(|y| matches_constant(x, y, depth + 1)))
        }
        _ => filter::equals(value, expected),
    }
}

fn matches_type(value: &Value, kind: &str) -> bool {
    match kind {
        "object" => value.is_object(),
        "array" => value.is_array(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "null" => value.is_null(),
        "number" => value.is_number(),
        "integer" => value.as_f64().is_some_and(|x| x.fract() == 0.0),
        _ => false,
    }
}

fn contains_runtime_template(value: &Value, depth: usize) -> bool {
    if depth > MAX_SCHEMA_DEPTH {
        return true;
    }
    match value {
        Value::Object(map) => {
            map.contains_key("$expr")
                || map.contains_key("$secretRef")
                || map
                    .values()
                    .any(|child| contains_runtime_template(child, depth + 1))
        }
        Value::Array(items) => items
            .iter()
            .any(|item| contains_runtime_template(item, depth + 1)),
        _ => false,
    }
}

pub fn validate_static_tool_arguments(args: &Value, input_schema: &Value) -> bool {
    !contains_runtime_template(args, 0) && matches_schema_opts(args, input_schema, 0, false)
}

fn static_arguments_match(args: Option<&Value>, entry: &Value) -> bool {
    let schema = entry.get("inputSchema").unwrap_or(entry);
    let empty = Value::Object(serde_json::Map::new());
    matches_schema_opts(args.unwrap_or(&empty), schema, 0, false)
}

fn matches_schema(value: &Value, schema: &Value, depth: usize) -> bool {
    matches_schema_opts(value, schema, depth, true)
}

fn matches_schema_opts(
    value: &Value,
    schema: &Value,
    depth: usize,
    allow_runtime_templates: bool,
) -> bool {
    if depth > MAX_SCHEMA_DEPTH {
        return false;
    }
    if allow_runtime_templates && runtime_value(value) {
        return true;
    }
    if let Value::Bool(allowed) = schema {
        return *allowed;
    }
    let Some(fields) = schema.as_object() else {
        return false;
    };
    if let Some(kind) = fields.get("type") {
        let valid = match kind {
            Value::String(name) => matches_type(value, name),
            Value::Array(types) => {
                types.iter().all(Value::is_string)
                    && types
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|name| matches_type(value, name))
            }
            _ => false,
        };
        if !valid {
            return false;
        }
    }
    if let Some(choices) = fields.get("enum")
        && !array(choices)
            .iter()
            .any(|v| matches_constant(value, v, depth))
    {
        return false;
    }
    if let Some(expected) = fields.get("const")
        && !matches_constant(value, expected, depth)
    {
        return false;
    }
    match value {
        Value::String(s) => matches_static_string_constraints(s, fields, false),
        Value::Number(num) => {
            if let Some(x) = num.as_f64() {
                if let Some(min) = fields.get("minimum").and_then(Value::as_f64)
                    && x < min
                {
                    return false;
                }
                if let Some(max) = fields.get("maximum").and_then(Value::as_f64)
                    && x > max
                {
                    return false;
                }
            }
            true
        }
        Value::Array(items) => {
            let len = items.len() as i64;
            if let Some(min_items) = fields.get("minItems").and_then(safe_integer_value)
                && len < min_items
            {
                return false;
            }
            if let Some(max_items) = fields.get("maxItems").and_then(safe_integer_value)
                && len > max_items
            {
                return false;
            }
            fields.get("items").is_none_or(|sub| {
                items
                    .iter()
                    .all(|item| matches_schema_opts(item, sub, depth + 1, allow_runtime_templates))
            })
        }
        Value::Object(object) => {
            if let Some(required) = fields.get("required")
                && !required.as_array().is_some_and(|names| {
                    names
                        .iter()
                        .all(|name| name.as_str().is_some_and(|k| object.contains_key(k)))
                })
            {
                return false;
            }
            object.iter().all(|(key, child)| {
                if let Some(sub) = schema["properties"].get(key) {
                    return matches_schema_opts(child, sub, depth + 1, allow_runtime_templates);
                }
                match fields.get("additionalProperties") {
                    None => true,
                    Some(Value::Bool(allowed)) => *allowed,
                    Some(sub) => {
                        matches_schema_opts(child, sub, depth + 1, allow_runtime_templates)
                    }
                }
            })
        }
        _ => true,
    }
}

fn http_method(node: &NodeSpec) -> Option<&str> {
    let NodeKind::HttpRequest { extra, .. } = &node.kind else {
        return None;
    };
    extra.get("method")?.as_str()
}

/// Only a literal read method is safe to replay. A runtime default or
/// expression does not establish that the pinned definition is a read.
pub fn is_read_only_http(node: &NodeSpec) -> bool {
    http_method(node).is_some_and(|method| {
        ["GET", "HEAD", "OPTIONS"]
            .iter()
            .any(|verb| method.eq_ignore_ascii_case(verb))
    })
}

pub fn needs_idempotency_key(node: &NodeSpec) -> bool {
    if node.side_effects == Some(SideEffects::NonIdempotent) {
        return true;
    }
    match &node.kind {
        NodeKind::Cli { .. } => true,
        NodeKind::FileTransform(config) => {
            config.get("operation").and_then(Value::as_str) == Some("blob_put")
        }
        NodeKind::HttpRequest { .. } if !is_read_only_http(node) => {
            !(node.side_effects == Some(SideEffects::Idempotent)
                && http_method(node).is_some_and(|method| {
                    method.eq_ignore_ascii_case("PUT") || method.eq_ignore_ascii_case("DELETE")
                }))
        }
        _ => false,
    }
}

pub(crate) fn loop_scoped_write_subject(
    node: &NodeSpec,
    options: ValidateOptions,
) -> Option<&'static str> {
    match &node.kind {
        NodeKind::HttpRequest { .. } if !options.allow_legacy_http => {
            Some("Non-idempotent HTTP write")
        }
        NodeKind::AgentLoop(extra)
            if extra.get("mutationPolicy").and_then(Value::as_str) == Some("warrant_required") =>
        {
            Some("Warranted agent loop mutation")
        }
        _ => None,
    }
}

/// The field shorthand accepts only plain identifiers. The expression language
/// also allows hyphens in path segments, so exclude them here.
pub fn dedupe_field_expr(field: &Value) -> Result<String, &'static str> {
    const PREFIX: &str = "loop.item.";
    let path = field.as_str().ok_or("INVALID_FIELD")?;
    if path.len() > expr::MAX_EXPR_LEN - PREFIX.len()
        || path.contains('-')
        || !path.split('.').all(filter::valid_segment)
    {
        return Err("INVALID_FIELD");
    }
    Ok(format!("{PREFIX}{path}"))
}

fn node_config(
    node: &NodeSpec,
    connect_profile_slug: &str,
    path: &str,
    schemas: &BTreeMap<String, Value>,
    options: ValidateOptions,
    report: &mut ValidationReport,
) {
    let id = Some(node.id.as_str());
    if needs_idempotency_key(node) {
        match &node.idempotency_key {
            None => report.error(
                "MISSING_IDEMPOTENCY_KEY",
                path,
                id,
                "Non-idempotent actions require an idempotencyKey.",
            ),
            Some(ExprOrString::Expr(key))
                if expr::parse_expr(&key.source).is_ok_and(|expr| expr.is_dynamic()) => {}
            Some(_) => report.error(
                "INVALID_IDEMPOTENCY_KEY",
                path,
                id,
                "Expected an idempotencyKey expression using trigger, steps or loop data.",
            ),
        }
    }
    match &node.kind {
        NodeKind::Dedupe(config) => {
            if let Some(field) = config.get("field")
                && let Err(code) = dedupe_field_expr(field)
            {
                report.error(
                    code,
                    &format!("{path}.field"),
                    id,
                    "Expected a plain dot-separated item path.",
                );
            }
        }
        NodeKind::Agent {
            allowed_tools,
            max_steps,
            timeout_ms,
            timeout_sec,
            timeout,
            output_schema,
            extra,
        } => {
            if allowed_tools.is_empty()
                || allowed_tools.iter().any(|s| {
                    let trimmed = if options.allow_legacy_whitespace {
                        s.trim()
                    } else {
                        trim_ecma_whitespace(s)
                    };
                    trimmed.is_empty()
                })
                || *max_steps == 0
                || ![timeout_ms, timeout_sec, timeout]
                    .iter()
                    .any(|t| t.is_some_and(|n| n > 0))
                || output_schema.is_empty()
            {
                report.error(
                    "INVALID_AGENT",
                    path,
                    id,
                    "Agent requires tools, positive step and time limits and an output schema.",
                );
            } else if !options.allow_legacy_patterns {
                let schema = Value::Object(output_schema.clone());
                if !valid_json_schema_subset(&schema, 0, false, false) {
                    let message = find_schema_pattern_issue(&schema, 0, "", false)
                        .map(|issue| format_schema_pattern_issue(&issue))
                        .unwrap_or_else(|| {
                            "Agent outputSchema uses a JSON Schema keyword that Flows does not support.".to_string()
                        });
                    report.error(
                        "INVALID_AGENT",
                        &format!("{path}.outputSchema"),
                        id,
                        &message,
                    );
                }
            }
            if (!schemas.is_empty() || options.strict_tools)
                && let Some(schema_hashes) = extra.get("schemaHashes").and_then(Value::as_object)
            {
                for (tool, hash) in schema_hashes {
                    if let Some(pin) = hash.as_str().filter(|pin| valid_schema_hash(pin)) {
                        check_descriptor_schema_hash(
                            tool,
                            pin,
                            &format!("{path}.schemaHashes.{tool}"),
                            id,
                            schemas,
                            options,
                            report,
                        );
                    }
                }
            }
        }
        NodeKind::AgentLoop(extra) => {
            if !schemas.is_empty() || options.strict_tools {
                if let Some(warrants) = extra.get("warrants").and_then(Value::as_object) {
                    for (tool, warrant) in warrants {
                        if let Some(pin) = warrant
                            .get("schemaHash")
                            .and_then(Value::as_str)
                            .filter(|pin| valid_schema_hash(pin))
                        {
                            check_descriptor_schema_hash(
                                tool,
                                pin,
                                &format!("{path}.warrants.{tool}.schemaHash"),
                                id,
                                schemas,
                                options,
                                report,
                            );
                        }
                    }
                }
                if let Some(schema_hashes) = extra.get("schemaHashes").and_then(Value::as_object) {
                    for (tool, hash) in schema_hashes {
                        if let Some(pin) = hash.as_str().filter(|pin| valid_schema_hash(pin)) {
                            check_descriptor_schema_hash(
                                tool,
                                pin,
                                &format!("{path}.schemaHashes.{tool}"),
                                id,
                                schemas,
                                options,
                                report,
                            );
                        }
                    }
                }
            }
        }
        NodeKind::Approval { input, extra, .. } => {
            if !schemas.is_empty() || options.strict_tools {
                let mut approval_obj = extra.clone();
                if let Some(input_val) = input {
                    approval_obj.insert("input".to_owned(), input_val.clone());
                }
                let approval_val = Value::Object(approval_obj);
                if let (
                    ApprovalBindingField::Present(tool_val),
                    ApprovalBindingField::Present(hash_val),
                ) = (
                    resolve_approval_binding_field(
                        &approval_val,
                        "governedTool",
                        &["tool", "_governed_tool"],
                        ApprovalBindingKind::String,
                    ),
                    resolve_approval_binding_field(
                        &approval_val,
                        "governedSchemaHash",
                        &["schemaHash", "_governed_schema_hash"],
                        ApprovalBindingKind::SchemaHash,
                    ),
                ) && let (Some(static_tool), Some(static_hash)) = (
                    static_approval_string(tool_val),
                    static_approval_string(hash_val),
                ) {
                    check_descriptor_schema_hash(
                        &static_tool,
                        &static_hash,
                        &format!("{path}.governedSchemaHash"),
                        id,
                        schemas,
                        options,
                        report,
                    );
                }
            }
        }
        NodeKind::Cli {
            runner_queue, risk, ..
        } if risk != "high"
            || !runner_queue.strip_prefix("flows-runner-").is_some_and(|s| {
                !s.is_empty()
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            }) =>
        {
            report.error(
                "INVALID_CLI",
                path,
                id,
                "CLI requires a flows-runner- queue and high risk.",
            );
        }
        NodeKind::HttpRequest { headers, extra, .. } => {
            if !options.allow_legacy_http {
                if let Some(map) = headers.as_ref().and_then(Value::as_object) {
                    validate_connect_secret_profiles(
                        map,
                        connect_profile_slug,
                        &format!("{path}.headers"),
                        id,
                        report,
                    );
                    if let Some(key_spec) = &node.idempotency_key
                        && let Ok(key_val) = serde_json::to_value(key_spec)
                        && let Ok(key_canon) = crate::canonical::canonicalize_json(&key_val)
                    {
                        for (header_name, header_val) in map {
                            if !header_name.eq_ignore_ascii_case("idempotency-key") {
                                continue;
                            }
                            let same = crate::canonical::canonicalize_json(header_val)
                                .is_ok_and(|hdr_canon| hdr_canon == key_canon);
                            if !same {
                                report.error(
                                    "INVALID_IDEMPOTENCY_KEY",
                                    &format!("{path}.headers.{header_name}"),
                                    id,
                                    "Explicit Idempotency-Key header conflicts with idempotencyKey; remove the header or match idempotencyKey.",
                                );
                            }
                        }
                    }
                }
                validate_http_pagination(node, extra, path, id, report);
            }
        }
        _ => validate_tool(node, path, schemas, options, report),
    }
}

fn valid_connect_secret_key(key: &str) -> bool {
    (1..=128).contains(&key.len())
        && key.as_bytes()[0].is_ascii_alphabetic()
        && !key.contains("..")
        && !key.starts_with('/')
        && !key.ends_with('/')
        && !key.contains("//")
        && key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'/'))
}

fn validate_connect_secret_profiles(
    headers: &serde_json::Map<String, Value>,
    connect_profile_slug: &str,
    headers_path: &str,
    id: Option<&str>,
    report: &mut ValidationReport,
) {
    for (name, value) in headers {
        let Some(secret_ref) = value.get("$secretRef").and_then(Value::as_str) else {
            continue;
        };
        let Some(rest) = secret_ref.strip_prefix("connect:") else {
            continue;
        };
        let Some((profile, key)) = rest.split_once('/') else {
            report.error(
                "FORBIDDEN_SECRET_PROFILE",
                &format!("{headers_path}.{name}"),
                id,
                "Connect secretRef must use connect:<profile>/<key> matching tenant.connectProfileSlug.",
            );
            continue;
        };
        if rest.len() > 161 {
            report.error(
                "INVALID_SECRET_REF",
                &format!("{headers_path}.{name}"),
                id,
                "Connect secretRef path must be at most 161 characters.",
            );
        } else if profile != connect_profile_slug {
            report.error(
                "FORBIDDEN_SECRET_PROFILE",
                &format!("{headers_path}.{name}"),
                id,
                "Connect secretRef profile must match tenant.connectProfileSlug.",
            );
        } else if !valid_connect_secret_key(key) {
            report.error(
                "INVALID_SECRET_REF",
                &format!("{headers_path}.{name}"),
                id,
                "Connect secretRef key must be 1..=128 safe path characters starting with an ASCII letter.",
            );
        }
    }
}

fn valid_http_query_param(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-' | b'[' | b']'))
}

fn valid_http_dot_path(path: &str, allow_root: bool) -> bool {
    if allow_root && path == "$" {
        return true;
    }
    let mut segments = 0usize;
    for key in path.split('.') {
        segments += 1;
        if segments > 8
            || key.is_empty()
            || key.encode_utf16().count() > 64
            || matches!(key, "__proto__" | "constructor" | "prototype")
        {
            return false;
        }
    }
    segments > 0
}

fn validate_http_pagination(
    node: &NodeSpec,
    extra: &Config,
    path: &str,
    id: Option<&str>,
    report: &mut ValidationReport,
) {
    if extra.contains_key("maxPages") {
        report.error(
            "INVALID_HTTP_PAGINATION",
            &format!("{path}.maxPages"),
            id,
            "maxPages must be nested inside pagination, not at the top level of http_request.",
        );
    }
    let legacy = extra.get("paginate");
    let structured = extra.get("pagination").filter(|v| !v.is_null());
    if legacy.is_some() && structured.is_some() {
        report.error(
            "INVALID_HTTP_PAGINATION",
            &format!("{path}.pagination"),
            id,
            "Specify either paginate or pagination, not both.",
        );
        return;
    }
    let read_only =
        is_read_only_http(node) && matches!(node.side_effects, None | Some(SideEffects::None));
    if let Some(flag) = legacy {
        match flag.as_bool() {
            None => report.error(
                "INVALID_HTTP_PAGINATION",
                &format!("{path}.paginate"),
                id,
                "paginate must be a boolean.",
            ),
            Some(true) if !read_only => report.error(
                "INVALID_HTTP_PAGINATION",
                &format!("{path}.paginate"),
                id,
                "Paginated http_request nodes must use a read-only method (GET, HEAD, OPTIONS) and sideEffects: none.",
            ),
            _ => {}
        }
        return;
    }
    let Some(raw) = structured else {
        return;
    };
    let ppath = format!("{path}.pagination");
    let Some(obj) = raw.as_object() else {
        report.error(
            "INVALID_HTTP_PAGINATION",
            &ppath,
            id,
            "pagination must be an object.",
        );
        return;
    };
    let Some(mode) = obj.get("mode").and_then(Value::as_str) else {
        report.error(
            "INVALID_HTTP_PAGINATION",
            &format!("{ppath}.mode"),
            id,
            "pagination.mode must be none, link_header, json_cursor, or offset.",
        );
        return;
    };
    let allowed_keys: &[&str] = match mode {
        "none" => &["mode"],
        "link_header" => &["mode", "maxPages"],
        "json_cursor" => &["mode", "maxPages", "cursorPath", "queryParam"],
        "offset" => &[
            "mode",
            "maxPages",
            "offsetParam",
            "limitParam",
            "limit",
            "startOffset",
            "itemsPath",
            "hasMorePath",
        ],
        _ => {
            report.error(
                "INVALID_HTTP_PAGINATION",
                &format!("{ppath}.mode"),
                id,
                "pagination.mode must be none, link_header, json_cursor, or offset.",
            );
            return;
        }
    };
    if mode != "none" && !read_only {
        report.error(
            "INVALID_HTTP_PAGINATION",
            &ppath,
            id,
            "Paginated http_request nodes must use a read-only method (GET, HEAD, OPTIONS) and sideEffects: none.",
        );
    }
    if matches!(mode, "json_cursor" | "offset")
        && http_method(node).is_some_and(|m| m.eq_ignore_ascii_case("HEAD"))
    {
        report.error(
            "INVALID_HTTP_PAGINATION",
            &ppath,
            id,
            "HEAD requests cannot use body-dependent pagination (json_cursor or offset); use link_header.",
        );
    }
    if let Some(max_pages) = obj.get("maxPages") {
        let valid = max_pages.as_u64().is_some_and(|n| (1..=10).contains(&n));
        if !valid || mode == "none" {
            report.error(
                "INVALID_HTTP_PAGINATION",
                &format!("{ppath}.maxPages"),
                id,
                "pagination.maxPages must be an integer from 1 to 10 on paginated modes.",
            );
        }
    }
    for key in obj.keys() {
        if !allowed_keys.contains(&key.as_str()) {
            report.error(
                "INVALID_HTTP_PAGINATION",
                &format!("{ppath}.{key}"),
                id,
                "Unknown pagination option for the selected mode.",
            );
        }
    }
    match mode {
        "json_cursor" => {
            if !obj
                .get("cursorPath")
                .and_then(Value::as_str)
                .is_some_and(|p| valid_http_dot_path(p, false))
            {
                report.error(
                    "INVALID_HTTP_PAGINATION",
                    &format!("{ppath}.cursorPath"),
                    id,
                    "json_cursor pagination requires a valid cursorPath.",
                );
            }
            if !obj
                .get("queryParam")
                .and_then(Value::as_str)
                .is_some_and(valid_http_query_param)
            {
                report.error(
                    "INVALID_HTTP_PAGINATION",
                    &format!("{ppath}.queryParam"),
                    id,
                    "json_cursor pagination requires a valid queryParam.",
                );
            }
        }
        "offset" => {
            let offset_param = obj.get("offsetParam").and_then(Value::as_str);
            if !offset_param.is_some_and(valid_http_query_param) {
                report.error(
                    "INVALID_HTTP_PAGINATION",
                    &format!("{ppath}.offsetParam"),
                    id,
                    "offset pagination requires a valid offsetParam.",
                );
            }
            if let Some(lp) = obj.get("limitParam")
                && !lp
                    .as_str()
                    .is_some_and(|p| valid_http_query_param(p) && Some(p) != offset_param)
            {
                report.error(
                    "INVALID_HTTP_PAGINATION",
                    &format!("{ppath}.limitParam"),
                    id,
                    "offset pagination limitParam must be a valid query param distinct from offsetParam.",
                );
            }
            if !obj
                .get("limit")
                .and_then(Value::as_u64)
                .is_some_and(|n| (1..=10_000).contains(&n))
            {
                report.error(
                    "INVALID_HTTP_PAGINATION",
                    &format!("{ppath}.limit"),
                    id,
                    "offset pagination requires an integer limit from 1 to 10000.",
                );
            }
            if let Some(start) = obj.get("startOffset")
                && start.as_u64().is_none_or(|n| n > 9_007_199_254_740_991)
            {
                report.error(
                    "INVALID_HTTP_PAGINATION",
                    &format!("{ppath}.startOffset"),
                    id,
                    "offset pagination startOffset must be a non-negative safe integer.",
                );
            }
            let has_items = obj.contains_key("itemsPath");
            let has_more = obj.contains_key("hasMorePath");
            if !has_items {
                report.error(
                    "INVALID_HTTP_PAGINATION",
                    &format!("{ppath}.itemsPath"),
                    id,
                    "offset pagination requires itemsPath.",
                );
            } else if !obj
                .get("itemsPath")
                .and_then(Value::as_str)
                .is_some_and(|p| valid_http_dot_path(p, true))
            {
                report.error(
                    "INVALID_HTTP_PAGINATION",
                    &format!("{ppath}.itemsPath"),
                    id,
                    "offset pagination itemsPath must be a valid dot path or $.",
                );
            }
            if has_more
                && !obj
                    .get("hasMorePath")
                    .and_then(Value::as_str)
                    .is_some_and(|p| valid_http_dot_path(p, false))
            {
                report.error(
                    "INVALID_HTTP_PAGINATION",
                    &format!("{ppath}.hasMorePath"),
                    id,
                    "offset pagination hasMorePath must be a valid dot path.",
                );
            }
        }
        _ => {}
    }
}

pub fn valid_schema_hash(pin: &str) -> bool {
    pin.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}

/// A query has a single argument template. Explicit null is still a template.
pub fn query_args<'a>(
    args: Option<&'a Value>,
    extra: &'a Config,
) -> Result<Option<&'a Value>, &'static str> {
    let mut supplied = [args, extra.get("params"), extra.get("query")]
        .into_iter()
        .flatten();
    let first = supplied.next();
    if supplied.next().is_some() {
        return Err("INVALID_ARGUMENTS");
    }
    Ok(first)
}

fn check_descriptor_schema_hash(
    tool: &str,
    pin: &str,
    path: &str,
    id: Option<&str>,
    schemas: &BTreeMap<String, Value>,
    options: ValidateOptions,
    report: &mut ValidationReport,
) {
    if let Some(entry) = schemas.get(tool) {
        if let Some(name) = entry.get("name") {
            if name != tool || canonical::tool_digest(entry).as_deref() != Ok(pin) {
                report.error(
                    "SCHEMA_HASH_MISMATCH",
                    path,
                    id,
                    "Tool name or schema hash does not match the Connect descriptor.",
                );
            }
        } else if let Some(expected_hash) = entry.get("schemaHash").and_then(Value::as_str)
            && expected_hash != pin
        {
            report.error(
                "SCHEMA_HASH_MISMATCH",
                path,
                id,
                "Tool name or schema hash does not match the Connect descriptor.",
            );
        }
    } else if options.strict_tools {
        report.error(
            "UNKNOWN_TOOL",
            path,
            id,
            "Tool is absent from the supplied schemas.",
        );
    }
}

fn validate_tool(
    node: &NodeSpec,
    path: &str,
    schemas: &BTreeMap<String, Value>,
    options: ValidateOptions,
    report: &mut ValidationReport,
) {
    let id = Some(node.id.as_str());
    let (tool, hash, args) = match &node.kind {
        NodeKind::ConnectTool {
            tool,
            schema_hash,
            args,
            ..
        } => {
            if node.side_effects.is_none() {
                report.error(
                    "MISSING_SIDE_EFFECTS",
                    path,
                    id,
                    "Connect tools require explicit sideEffects.",
                );
            }
            (Some(tool), Some(schema_hash), args.as_ref())
        }
        NodeKind::Query {
            tool,
            schema_hash,
            args,
            extra,
            ..
        }
        | NodeKind::RefreshEntity {
            tool,
            schema_hash,
            args,
            extra,
            ..
        } => {
            let args = match query_args(args.as_ref(), extra) {
                Ok(args) => args,
                Err(code) => {
                    report.error(code, path, id, "Set at most one of args, params or query.");
                    return;
                }
            };
            (tool.as_ref(), schema_hash.as_ref(), args)
        }
        _ => return,
    };
    if tool.is_none_or(|name| name.trim().is_empty()) {
        report.error("INVALID_TOOL", path, id, "Expected a non-empty tool name.");
    }
    if hash.is_none_or(|pin| !valid_schema_hash(pin)) {
        report.error(
            "INVALID_SCHEMA_HASH",
            path,
            id,
            "Expected sha256: and 64 lowercase hex digits.",
        );
    }
    let Some(tool) = tool else { return };
    if let Some(entry) = schemas.get(tool) {
        if let Some(name) = entry.get("name")
            && (name != tool
                || hash.is_some_and(|pin| canonical::tool_digest(entry).as_ref() != Ok(pin)))
        {
            report.error(
                "SCHEMA_HASH_MISMATCH",
                path,
                id,
                "Tool name or schema hash does not match the Connect descriptor.",
            );
        }
        if !arguments_match(args, entry) {
            report.error(
                "INVALID_ARGUMENTS",
                path,
                id,
                "Static arguments violate the tool input schema.",
            );
        }
        if !options.allow_legacy_http && entry.get("name").is_some() {
            let ann = entry.get("annotations").and_then(Value::as_object);
            let read_only = ann.is_some_and(|a| {
                a.get("readOnlyHint") == Some(&Value::Bool(true))
                    && a.get("destructiveHint") != Some(&Value::Bool(true))
            });
            let idempotent = ann.is_some_and(|a| {
                (a.get("idempotentHint") == Some(&Value::Bool(true))
                    || a.get("readOnlyHint") == Some(&Value::Bool(true)))
                    && a.get("destructiveHint") != Some(&Value::Bool(true))
            });
            let claims_read_only = matches!(
                node.kind,
                NodeKind::Query { .. } | NodeKind::RefreshEntity { .. }
            ) || node.side_effects == Some(SideEffects::None);
            if !read_only && claims_read_only {
                report.error(
                    "INVALID_SIDE_EFFECTS",
                    path,
                    id,
                    "Tool annotations do not permit read-only execution; sideEffects cannot be none.",
                );
            }
            if !idempotent && node.side_effects == Some(SideEffects::Idempotent) {
                report.error(
                    "INVALID_SIDE_EFFECTS",
                    path,
                    id,
                    "Tool annotations do not establish idempotency; use sideEffects: non_idempotent with an idempotencyKey.",
                );
            }
        }
    } else if options.strict_tools {
        report.error(
            "UNKNOWN_TOOL",
            path,
            id,
            "Tool is absent from the supplied schemas.",
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn static_and_dynamic_tool_arguments() {
        let schema = json!({"required":["id"],"properties":{"id":{}},"additionalProperties":false});
        assert!(!arguments_match(None, &schema));
        assert!(!arguments_match(Some(&json!({"id":1,"extra":2})), &schema));
        assert!(arguments_match(
            Some(&json!({"id":{"$expr":"trigger.id"}})),
            &schema
        ));
        assert!(arguments_match(
            Some(&json!({"$expr":"vars.input"})),
            &schema
        ));
    }

    #[test]
    fn poll_form_and_chat_trigger_validation() {
        let hash = format!("sha256:{}", "a".repeat(64));
        let wrap = |trigger: Value| {
            json!({
                "schema": "archway.flows.definition.v1",
                "slug": "trigger-check",
                "title": "Trigger Check",
                "tenant": {"connectProfileSlug": "store-primary"},
                "trigger": trigger,
                "nodes": [{"id": "done", "type": "noop"}],
                "edges": [{"from": "start", "port": "out", "to": "done"}]
            })
        };
        let valid_poll_connect = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "connect_tool",
                "tool": "stripe_list_disputes",
                "schemaHash": hash,
                "cursorParam": "starting_after",
                "sideEffects": "none"
            },
            "itemsPath": "disputes",
            "cursorPath": "next_cursor",
            "dedupeKeyPath": "dispute_id",
            "maxItemsPerPoll": 25
        }));
        assert!(validate_flow_value(&valid_poll_connect).valid);

        let valid_poll_http = wrap(json!({
            "id": "start",
            "type": "poll",
            "cron": "*/5 * * * *",
            "source": {
                "kind": "http_request",
                "method": "GET",
                "url": "https://api.example.com/events",
                "headers": {"Authorization": {"$secretRef": "vault:api/token"}},
                "cursorQueryParam": "after"
            },
            "itemsPath": "$",
            "dedupeKeyPath": "id"
        }));
        assert!(validate_flow_value(&valid_poll_http).valid);

        let invalid_poll_both = wrap(json!({
            "id": "start",
            "type": "poll",
            "cron": "*/5 * * * *",
            "intervalSec": 60,
            "source": {"kind": "http_request", "method": "POST", "url": "https://api.example.com/events"},
            "itemsPath": "items",
            "dedupeKeyPath": "id"
        }));
        let report = validate_flow_value(&invalid_poll_both);
        assert!(!report.valid);
        assert!(
            report
                .errors
                .iter()
                .any(|e| e.code == "INVALID_POLL_TRIGGER")
        );

        let valid_form = wrap(json!({
            "id": "start",
            "type": "form",
            "authMode": "public_signed",
            "title": "Support Intake",
            "submitLabel": "Send",
            "fields": [
                {"name": "email", "label": "Email", "type": "email", "required": true},
                {"name": "tier", "label": "Tier", "type": "select", "options": ["standard", "vip"]}
            ],
            "inputSchema": {"type": "object", "properties": {"email": {"type": "string"}}}
        }));
        assert!(validate_flow_value(&valid_form).valid);

        let invalid_form = wrap(json!({
            "id": "start",
            "type": "form",
            "authMode": "open",
            "fields": [{"name": "tier", "label": "Tier", "type": "select", "options": []}]
        }));
        let form_report = validate_flow_value(&invalid_form);
        assert!(!form_report.valid);
        assert!(
            form_report
                .errors
                .iter()
                .any(|e| e.code == "INVALID_FORM_TRIGGER")
        );

        let valid_chat = wrap(json!({
            "id": "start",
            "type": "chat",
            "authMode": "authenticated",
            "sessionKeyPath": "metadata.session_id",
            "welcomeMessage": "How can I help?",
            "maxMessageBytes": 4096
        }));
        assert!(validate_flow_value(&valid_chat).valid);

        let invalid_chat = wrap(json!({
            "id": "start",
            "type": "chat",
            "maxMessageBytes": 16
        }));
        let chat_report = validate_flow_value(&invalid_chat);
        assert!(!chat_report.valid);
        assert!(
            chat_report
                .errors
                .iter()
                .any(|e| e.code == "INVALID_CHAT_TRIGGER")
        );

        // Strict 5-field cron rejection (blank, 6-field, */0) and forbidden HTTP poll headers
        for bad_cron in [
            "     ",
            "* * * * * *",
            "*/0 * * * *",
            "60 * * * *",
            "*/5 * *",
        ] {
            let bad = wrap(json!({
                "id": "start",
                "type": "poll",
                "cron": bad_cron,
                "source": {"kind": "http_request", "method": "GET", "url": "https://api.example.com/events"},
                "itemsPath": "$",
                "dedupeKeyPath": "id"
            }));
            let rep = validate_flow_value(&bad);
            assert!(!rep.valid, "expected cron {bad_cron:?} to fail");
            assert!(
                rep.errors
                    .iter()
                    .any(|e| e.code == "INVALID_FIELD" && e.path == "trigger.cron"),
                "unexpected errors for {bad_cron:?}: {:?}",
                rep.errors
            );
        }
        for bad_header in ["Host", "X-Forwarded-For", "Transfer-Encoding", "Connection"] {
            let bad = wrap(json!({
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": {
                    "kind": "http_request",
                    "method": "GET",
                    "url": "https://api.example.com/events",
                    "headers": { bad_header: "injected" }
                },
                "itemsPath": "$",
                "dedupeKeyPath": "id"
            }));
            let rep = validate_flow_value(&bad);
            assert!(!rep.valid, "expected header {bad_header} to fail");
            assert!(rep.errors.iter().any(|e| e.code == "INVALID_POLL_TRIGGER"));
        }

        // UTF-8 URL length cap
        let long_utf8_url = format!("https://api.example.com/{}", "é".repeat(1100));
        assert!(
            !validate_flow_value(&wrap(json!({
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": {"kind": "http_request", "method": "GET", "url": long_utf8_url},
                "itemsPath": "$",
                "dedupeKeyPath": "id"
            })))
            .valid
        );

        // Strict Connect tool validation on poll connect_tool source (including minimum/maximum and outputSchema array checks)
        let tool_desc = json!({
            "name": "stripe_list_disputes",
            "description": "List Stripe disputes",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "starting_after": {"type": "string"},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 100}
                },
                "additionalProperties": false
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "disputes": {
                        "type": "array",
                        "items": {"type": "object", "properties": {"id": {"type": "string"}}, "additionalProperties": false}
                    },
                    "next_cursor": {"type": "string"}
                },
                "additionalProperties": false
            },
            "annotations": {"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true}
        });
        let real_hash = canonical::tool_digest(&tool_desc).unwrap();
        let mut schemas = BTreeMap::new();
        schemas.insert("stripe_list_disputes".to_owned(), tool_desc);
        let opts = ValidateOptions {
            strict_tools: true,
            ..ValidateOptions::default()
        };

        let good_strict_poll = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "connect_tool",
                "tool": "stripe_list_disputes",
                "schemaHash": real_hash,
                "args": {"limit": 25},
                "sideEffects": "none"
            },
            "itemsPath": "disputes",
            "dedupeKeyPath": "id"
        }));
        assert!(validate_flow_with_schemas_opts(&good_strict_poll, &schemas, opts).valid);

        let bad_min_poll = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "connect_tool",
                "tool": "stripe_list_disputes",
                "schemaHash": real_hash,
                "args": {"limit": 0},
                "sideEffects": "none"
            },
            "itemsPath": "disputes",
            "dedupeKeyPath": "id"
        }));
        let bad_min_rep = validate_flow_with_schemas_opts(&bad_min_poll, &schemas, opts);
        assert!(
            bad_min_rep
                .errors
                .iter()
                .any(|e| e.code == "INVALID_ARGUMENTS")
        );

        // Static poll args reject minLength/maxLength violations and $expr/$secretRef templates
        let slack_desc = json!({
            "name": "slack_list_channel_messages",
            "description": "List Slack channel messages",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "channel": {"type": "string", "minLength": 1, "maxLength": 64},
                    "cursor": {"type": "string"}
                },
                "required": ["channel"],
                "additionalProperties": false
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "messages": {
                        "type": "array",
                        "items": {"type": "object", "properties": {"ts": {"type": "string"}}, "additionalProperties": false}
                    },
                    "next_cursor": {"type": "string"}
                },
                "additionalProperties": false
            },
            "annotations": {"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true}
        });
        let single_order_desc = json!({
            "name": "shopify_get_order",
            "description": "Fetch a single Shopify order",
            "inputSchema": {
                "type": "object",
                "properties": {"order_id": {"type": "string", "minLength": 1}},
                "required": ["order_id"],
                "additionalProperties": false
            },
            "outputSchema": {
                "type": "object",
                "properties": {"order_id": {"type": "string"}},
                "additionalProperties": false
            },
            "annotations": {"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true}
        });
        let slack_hash = canonical::tool_digest(&slack_desc).unwrap();
        let single_order_hash = canonical::tool_digest(&single_order_desc).unwrap();
        let mut slack_schemas = schemas.clone();
        slack_schemas.insert("slack_list_channel_messages".to_owned(), slack_desc);
        slack_schemas.insert("shopify_get_order".to_owned(), single_order_desc);
        // cursorParam colliding with static arg or required param rejected
        let colliding_cursor_poll = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "connect_tool",
                "tool": "slack_list_channel_messages",
                "schemaHash": slack_hash,
                "args": {"channel": "#ops"},
                "cursorParam": "channel",
                "sideEffects": "none"
            },
            "itemsPath": "messages",
            "cursorPath": "next_cursor",
            "dedupeKeyPath": "ts"
        }));
        assert!(
            validate_flow_with_schemas_opts(&colliding_cursor_poll, &slack_schemas, opts)
                .errors
                .iter()
                .any(|e| e.code == "INVALID_POLL_TRIGGER" && e.path == "trigger.source.cursorParam")
        );
        // Single-record outputSchema rejected for polling
        let single_obj_poll = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "connect_tool",
                "tool": "shopify_get_order",
                "schemaHash": single_order_hash,
                "args": {"order_id": "ord_1"},
                "sideEffects": "none"
            },
            "itemsPath": "orders",
            "dedupeKeyPath": "order_id"
        }));
        assert!(
            validate_flow_with_schemas_opts(&single_obj_poll, &slack_schemas, opts)
                .errors
                .iter()
                .any(|e| e.code == "INVALID_POLL_TRIGGER" && e.path == "trigger.itemsPath")
        );
        // Duplicate case-insensitive and reserved prototype HTTP poll headers rejected
        for bad_headers in [
            json!({"X-Account": "a", "x-account": "b"}),
            json!({"__PROTO__": "a"}),
            json!({"CONSTRUCTOR": "a"}),
        ] {
            let bad_hdr_poll = wrap(json!({
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": {
                    "kind": "http_request",
                    "method": "GET",
                    "url": "https://api.example.com/events",
                    "headers": bad_headers
                },
                "itemsPath": "$",
                "dedupeKeyPath": "id"
            }));
            assert!(
                validate_flow_value(&bad_hdr_poll)
                    .errors
                    .iter()
                    .any(|e| e.code == "INVALID_POLL_TRIGGER" && e.path == "trigger.source.headers"),
                "expected header rejection for {bad_headers}"
            );
        }

        // Prefixed $secretRef HTTP poll header accepted for allowlisted prefixes and rejected for unsupported prefix
        let valid_prefixed_http_poll = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "http_request",
                "method": "GET",
                "url": "https://api.example.com/events",
                "headers": {"Authorization": {"$secretRef": "vault:poller/token", "prefix": "Bearer "}}
            },
            "itemsPath": "$",
            "dedupeKeyPath": "id"
        }));
        assert!(validate_flow_value(&valid_prefixed_http_poll).valid);
        let bad_prefix_http_poll = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "http_request",
                "method": "GET",
                "url": "https://api.example.com/events",
                "headers": {"Authorization": {"$secretRef": "vault:poller/token", "prefix": "Custom "}}
            },
            "itemsPath": "$",
            "dedupeKeyPath": "id"
        }));
        assert!(!validate_flow_value(&bad_prefix_http_poll).valid);

        // Schema-valued additionalProperties, contradictory const+enum cursor, and empty scalar output constraints enforced
        let weird_tool_desc = json!({
            "name": "weird_poll_tool",
            "description": "Tests schema-valued additionalProperties, contradictory const+enum, and empty scalars",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "bad_enum_cursor": {"enum": [1, 2]},
                    "contradictory_cursor": {"const": "a", "enum": ["b"]}
                },
                "additionalProperties": {"type": "integer"}
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "str_enum": {"enum": ["a", "b"]},
                    "empty_const_cursor": {"const": ""},
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": {"type": "string"},
                                "flag": {"enum": [true, false]},
                                "empty_enum": {"enum": [""]}
                            },
                            "additionalProperties": false
                        }
                    }
                },
                "additionalProperties": false
            },
            "annotations": {"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true}
        });
        let weird_hash = canonical::tool_digest(&weird_tool_desc).unwrap();
        let mut weird_schemas = schemas.clone();
        weird_schemas.insert("weird_poll_tool".to_owned(), weird_tool_desc);
        for (bad_cursor, bad_items, bad_dedupe, bad_cursor_out, expected_path) in [
            (
                Some("extra_int_cursor"),
                "items",
                "id",
                None,
                "trigger.source.cursorParam",
            ),
            (
                Some("bad_enum_cursor"),
                "items",
                "id",
                None,
                "trigger.source.cursorParam",
            ),
            (
                Some("contradictory_cursor"),
                "items",
                "id",
                None,
                "trigger.source.cursorParam",
            ),
            (None, "str_enum", "id", None, "trigger.itemsPath"),
            (None, "items", "flag", None, "trigger.dedupeKeyPath"),
            (None, "items", "empty_enum", None, "trigger.dedupeKeyPath"),
            (
                None,
                "items",
                "id",
                Some("empty_const_cursor"),
                "trigger.cursorPath",
            ),
        ] {
            let mut src = json!({
                "kind": "connect_tool",
                "tool": "weird_poll_tool",
                "schemaHash": weird_hash,
                "sideEffects": "none"
            });
            if let Some(cp) = bad_cursor {
                src["cursorParam"] = json!(cp);
            }
            let mut trig = json!({
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": src,
                "itemsPath": bad_items,
                "dedupeKeyPath": bad_dedupe
            });
            if let Some(co) = bad_cursor_out {
                trig["cursorPath"] = json!(co);
            }
            let weird_poll = wrap(trig);
            let rep = validate_flow_with_schemas_opts(&weird_poll, &weird_schemas, opts);
            assert!(
                rep.errors
                    .iter()
                    .any(|e| e.code == "INVALID_POLL_TRIGGER" && e.path == expected_path),
                "expected INVALID_POLL_TRIGGER at {expected_path}, got {:?}",
                rep.errors
            );
        }

        let contradictory_addl_desc = json!({
            "name": "contradictory_addl_tool",
            "description": "Rejects contradictory const+enum in additionalProperties",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": {"const": "a", "enum": ["b"]}
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {"id": {"type": "string"}},
                            "additionalProperties": false
                        }
                    }
                },
                "additionalProperties": false
            },
            "annotations": {"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true}
        });
        let contradictory_addl_hash = canonical::tool_digest(&contradictory_addl_desc).unwrap();
        let mut contradictory_addl_schemas = schemas.clone();
        contradictory_addl_schemas.insert(
            "contradictory_addl_tool".to_owned(),
            contradictory_addl_desc,
        );
        let contradictory_addl_poll = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "connect_tool",
                "tool": "contradictory_addl_tool",
                "schemaHash": contradictory_addl_hash,
                "cursorParam": "extra_cursor",
                "sideEffects": "none"
            },
            "itemsPath": "items",
            "dedupeKeyPath": "id"
        }));
        let contradictory_addl_rep = validate_flow_with_schemas_opts(
            &contradictory_addl_poll,
            &contradictory_addl_schemas,
            opts,
        );
        assert!(
            contradictory_addl_rep.errors.iter().any(|e| {
                e.code == "INVALID_POLL_TRIGGER" && e.path == "trigger.source.cursorParam"
            }),
            "expected INVALID_POLL_TRIGGER at trigger.source.cursorParam, got {:?}",
            contradictory_addl_rep.errors
        );
        for bad_args in [
            json!({"channel": ""}),
            json!({"channel": "c".repeat(65)}),
            json!({"channel": {"$expr": "vars.ch"}}),
            json!({"channel": {"$secretRef": "vault:slack/ch"}}),
        ] {
            let bad_poll = wrap(json!({
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": {
                    "kind": "connect_tool",
                    "tool": "slack_list_channel_messages",
                    "schemaHash": slack_hash,
                    "args": bad_args,
                    "sideEffects": "none"
                },
                "itemsPath": "messages",
                "dedupeKeyPath": "ts"
            }));
            assert!(
                validate_flow_with_schemas_opts(&bad_poll, &slack_schemas, opts)
                    .errors
                    .iter()
                    .any(|e| e.code == "INVALID_ARGUMENTS"),
                "expected INVALID_ARGUMENTS for {bad_args}"
            );
        }
        // $expr inside poll source.args is rejected even without supplied schemas
        assert!(
            validate_flow_value(&wrap(json!({
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": {
                    "kind": "connect_tool",
                    "tool": "slack_list_channel_messages",
                    "schemaHash": slack_hash,
                    "args": {"channel": {"$expr": "vars.ch"}},
                    "sideEffects": "none"
                },
                "itemsPath": "messages",
                "dedupeKeyPath": "ts"
            })))
            .errors
            .iter()
            .any(|e| e.code == "INVALID_ARGUMENTS")
        );

        let bad_hash_poll = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "connect_tool",
                "tool": "stripe_list_disputes",
                "schemaHash": hash,
                "sideEffects": "none"
            },
            "itemsPath": "disputes",
            "dedupeKeyPath": "id"
        }));
        assert!(
            validate_flow_with_schemas_opts(&bad_hash_poll, &schemas, opts)
                .errors
                .iter()
                .any(|e| e.code == "SCHEMA_HASH_MISMATCH")
        );

        let unknown_tool_poll = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "connect_tool",
                "tool": "missing_tool",
                "schemaHash": hash,
                "sideEffects": "none"
            },
            "itemsPath": "items",
            "dedupeKeyPath": "id"
        }));
        assert!(
            validate_flow_with_schemas_opts(&unknown_tool_poll, &schemas, opts)
                .errors
                .iter()
                .any(|e| e.code == "UNKNOWN_TOOL")
        );

        // Form requires fields or constrained inputSchema; date-time/uuid/uri allowed, unsupported format and open object rejected
        assert!(!validate_flow_value(&wrap(json!({"id": "start", "type": "form"}))).valid);
        assert!(
            !validate_flow_value(&wrap(json!({
                "id": "start",
                "type": "form",
                "inputSchema": {"type": "object"}
            })))
            .valid
        );
        assert!(
            !validate_flow_value(&wrap(json!({
                "id": "start",
                "type": "form",
                "inputSchema": {"type": "object", "properties": {"a": {"type": "string", "format": "email"}}}
            })))
            .valid
        );
        assert!(
            validate_flow_value(&wrap(json!({
                "id": "start",
                "type": "form",
                "inputSchema": {
                    "type": "object",
                    "properties": {"requestId": {"type": "string", "format": "uuid"}},
                    "required": ["requestId"],
                    "additionalProperties": false
                }
            })))
            .valid
        );
        // Reject malformed enum/const/bounds/contradictory required in form inputSchema
        for bad_schema in [
            json!({"type": "object", "properties": {"a": {"type": "string", "enum": "not-array"}}}),
            json!({"type": "object", "properties": {"a": {"type": "string", "enum": []}}}),
            json!({"type": "object", "properties": {"a": {"type": "integer", "enum": ["wrong"]}}}),
            json!({"type": "object", "properties": {"a": {"type": "integer", "minimum": 5, "const": 4}}}),
            json!({"type": "object", "properties": {"a": {"type": "integer", "minimum": 5, "enum": [4]}}}),
            json!({"type": "object", "properties": {"a": {"type": "string", "minLength": 5, "const": "ab"}}}),
            json!({"type": "object", "properties": {"a": {"type": "string", "enum": ["x"], "const": "y"}}, "required": ["a"]}),
            json!({"type": "object", "properties": {"a": {"type": "integer", "minimum": 5, "maximum": 2}}}),
            json!({"type": "object", "properties": {"a": {"type": "string"}}, "required": ["missing"], "additionalProperties": false}),
            json!({"type": "object", "properties": {"a": {"type": "string", "pattern": "^(a+)+$"}}}),
        ] {
            assert!(
                !validate_flow_value(&wrap(json!({
                    "id": "start",
                    "type": "form",
                    "inputSchema": bad_schema
                })))
                .valid,
                "expected bad inputSchema to fail: {bad_schema}"
            );
        }
        assert!(
            validate_flow_value(&wrap(json!({
                "id": "start",
                "type": "form",
                "inputSchema": {"type": "object", "properties": {"a": {"type": "string", "enum": ["x", "y"], "const": "y"}}, "required": ["a"]}
            })))
            .valid
        );

        // H11: mutating, unannotated, destructive, and unknown Connect tools rejected as poll sources
        let mutating_desc = json!({
            "name": "stripe_refund_charge",
            "description": "Refund a charge",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
            "outputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
            "annotations": {"readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": true}
        });
        let unannotated_desc = json!({
            "name": "custom_unannotated_tool",
            "description": "No annotations",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
            "outputSchema": {"type": "object", "properties": {}, "additionalProperties": false}
        });
        let destructive_ro_desc = json!({
            "name": "contradictory_ro_tool",
            "description": "Claims readOnly and destructive",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
            "outputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
            "annotations": {"readOnlyHint": true, "destructiveHint": true}
        });
        let mutating_hash = canonical::tool_digest(&mutating_desc).unwrap();
        let unannotated_hash = canonical::tool_digest(&unannotated_desc).unwrap();
        let destructive_ro_hash = canonical::tool_digest(&destructive_ro_desc).unwrap();
        let mut mutating_schemas = schemas.clone();
        mutating_schemas.insert("stripe_refund_charge".to_owned(), mutating_desc);
        mutating_schemas.insert("custom_unannotated_tool".to_owned(), unannotated_desc);
        mutating_schemas.insert("contradictory_ro_tool".to_owned(), destructive_ro_desc);
        for (tool_name, tool_pin) in [
            ("stripe_refund_charge", mutating_hash.as_str()),
            ("custom_unannotated_tool", unannotated_hash.as_str()),
            ("contradictory_ro_tool", destructive_ro_hash.as_str()),
        ] {
            let bad_poll = wrap(json!({
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": {
                    "kind": "connect_tool",
                    "tool": tool_name,
                    "schemaHash": tool_pin,
                    "sideEffects": "none"
                },
                "itemsPath": "items",
                "dedupeKeyPath": "id"
            }));
            assert!(
                validate_flow_with_schemas_opts(
                    &bad_poll,
                    &mutating_schemas,
                    ValidateOptions::default()
                )
                .errors
                .iter()
                .any(|e| e.code == "INVALID_POLL_TRIGGER"),
                "expected INVALID_POLL_TRIGGER for {tool_name}"
            );
        }
        let non_strict_unknown_poll = wrap(json!({
            "id": "start",
            "type": "poll",
            "intervalSec": 60,
            "source": {
                "kind": "connect_tool",
                "tool": "unknown_poll_tool",
                "schemaHash": mutating_hash,
                "sideEffects": "none"
            },
            "itemsPath": "items",
            "dedupeKeyPath": "id"
        }));
        assert!(
            validate_flow_with_schemas_opts(
                &non_strict_unknown_poll,
                &mutating_schemas,
                ValidateOptions::default()
            )
            .errors
            .iter()
            .any(|e| e.code == "UNKNOWN_TOOL")
        );

        // H9: cursorPath requires cursorParam / cursorQueryParam
        assert!(
            !validate_flow_value(&wrap(json!({
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": {"kind": "connect_tool", "tool": "stripe_list_disputes", "schemaHash": hash, "sideEffects": "none"},
                "itemsPath": "disputes",
                "cursorPath": "next_cursor",
                "dedupeKeyPath": "dispute_id"
            })))
            .valid
        );
        assert!(
            !validate_flow_value(&wrap(json!({
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": {"kind": "http_request", "method": "GET", "url": "https://api.example.com/events"},
                "itemsPath": "items",
                "cursorPath": "next_cursor",
                "dedupeKeyPath": "id"
            })))
            .valid
        );

        // B3: Legacy schedule cron passes only with allow_legacy_triggers
        let legacy_cron_flow = wrap(json!({
            "id": "start",
            "type": "schedule",
            "cron": "0 9 * * MON-FRI",
            "timezone": "UTC"
        }));
        assert!(!validate_flow_value(&legacy_cron_flow).valid);
        assert!(
            validate_flow_with_schemas_opts(
                &legacy_cron_flow,
                &BTreeMap::new(),
                ValidateOptions {
                    allow_legacy_triggers: true,
                    ..ValidateOptions::default()
                }
            )
            .valid
        );
    }

    #[test]
    fn http_pagination_and_connect_secret_profile_rules_enforce_strict_parity_and_legacy_opt_out() {
        let make = |node_extra: Value| {
            let mut node = json!({
                "id": "fetch",
                "type": "http_request",
                "method": "GET",
                "url": "https://api.example.com/items",
                "sideEffects": "none"
            });
            for (k, v) in node_extra.as_object().unwrap() {
                node[k] = v.clone();
            }
            json!({
                "schema": "archway.flows.definition.v1",
                "slug": "http-strict-parity",
                "title": "HTTP Strict Parity",
                "tenant": {"connectProfileSlug": "primary"},
                "trigger": {"id": "start", "type": "manual"},
                "nodes": [node],
                "edges": [{"from": "start", "port": "out", "to": "fetch"}]
            })
        };

        assert!(
            validate_flow_value(&make(json!({
                "headers": {"Authorization": {"$secretRef": "connect:primary/stripe.key", "prefix": "Bearer "}},
                "pagination": {"mode": "json_cursor", "cursorPath": "meta.next", "queryParam": "page[cursor]", "maxPages": 10}
            })))
            .valid
        );

        let over_cap = validate_flow_value(&make(json!({
            "pagination": {"mode": "link_header", "maxPages": 11}
        })));
        assert!(!over_cap.valid);
        assert!(
            over_cap
                .errors
                .iter()
                .any(|e| e.code == "INVALID_HTTP_PAGINATION")
        );

        let post_paginated = make(json!({
            "method": "POST",
            "sideEffects": "non_idempotent",
            "idempotencyKey": {"$expr": "trigger.id"},
            "pagination": {"mode": "link_header"}
        }));
        assert!(!validate_flow_value(&post_paginated).valid);
        assert!(
            validate_flow_with_schemas_opts(
                &post_paginated,
                &BTreeMap::new(),
                ValidateOptions {
                    allow_legacy_http: true,
                    ..ValidateOptions::default()
                }
            )
            .valid
        );

        let wrong_profile = make(json!({
            "headers": {"Authorization": {"$secretRef": "connect:other/stripe.key", "prefix": "Bearer "}}
        }));
        let report = validate_flow_value(&wrong_profile);
        assert!(!report.valid);
        assert!(
            report
                .errors
                .iter()
                .any(|e| e.code == "FORBIDDEN_SECRET_PROFILE")
        );

        for bad_key in [
            "connect:primary/1key",
            "connect:primary/key/",
            &format!("connect:primary/{}", "a".repeat(129)),
        ] {
            let bad_ref = make(json!({
                "headers": {"Authorization": {"$secretRef": bad_key, "prefix": "Bearer "}}
            }));
            assert!(!validate_flow_value(&bad_ref).valid, "accepted {bad_key}");
        }

        let null_effects = make(json!({
            "sideEffects": null,
            "pagination": {"mode": "link_header"}
        }));
        assert!(!validate_flow_value(&null_effects).valid);

        let destructive_desc = json!({
            "name": "shopify_get_order",
            "inputSchema": {"type": "object"},
            "annotations": {"readOnlyHint": false, "destructiveHint": true, "idempotentHint": false}
        });
        let destructive_hash = canonical::tool_digest(&destructive_desc).unwrap();
        let read_only_call = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "repin-write-check",
            "title": "Repin Write Check",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [{
                "id": "call",
                "type": "connect_tool",
                "tool": "shopify_get_order",
                "schemaHash": destructive_hash,
                "sideEffects": "none",
                "args": {}
            }],
            "edges": [{"from": "start", "port": "out", "to": "call"}]
        });
        let repin_report = validate_flow_with_schemas(
            &read_only_call,
            &BTreeMap::from([("shopify_get_order".into(), destructive_desc.clone())]),
        );
        assert!(!repin_report.valid);
        assert!(
            repin_report
                .errors
                .iter()
                .any(|e| e.code == "INVALID_SIDE_EFFECTS")
        );

        let mut idempotent_call = read_only_call.clone();
        idempotent_call["nodes"][0]["sideEffects"] = json!("idempotent");
        let idemp_report = validate_flow_with_schemas(
            &idempotent_call,
            &BTreeMap::from([("shopify_get_order".into(), destructive_desc)]),
        );
        assert!(!idemp_report.valid);
        assert!(
            idemp_report
                .errors
                .iter()
                .any(|e| e.code == "INVALID_SIDE_EFFECTS")
        );

        for incomplete_desc in [
            json!({"name": "custom_q", "inputSchema": {"type": "object"}}),
            json!({"name": "custom_q", "inputSchema": {"type": "object"}, "annotations": {}}),
            json!({"name": "custom_q", "inputSchema": {"type": "object"}, "annotations": {"idempotentHint": true}}),
        ] {
            let h = canonical::tool_digest(&incomplete_desc).unwrap();
            let q_flow = json!({
                "schema": "archway.flows.definition.v1",
                "slug": "partial-ann-check",
                "title": "Partial Ann Check",
                "tenant": {"connectProfileSlug": "primary"},
                "trigger": {"id": "start", "type": "manual"},
                "nodes": [{
                    "id": "q",
                    "type": "query",
                    "tool": "custom_q",
                    "schemaHash": h,
                    "args": {}
                }],
                "edges": [{"from": "start", "port": "out", "to": "q"}]
            });
            let r = validate_flow_with_schemas(
                &q_flow,
                &BTreeMap::from([("custom_q".into(), incomplete_desc)]),
            );
            assert!(!r.valid);
            assert!(r.errors.iter().any(|e| e.code == "INVALID_SIDE_EFFECTS"));
        }

        assert!(
            validate_flow_value(&make(json!({
                "method": "HEAD",
                "pagination": {"mode": "link_header"}
            })))
            .valid
        );
        for bad_head in [
            json!({"method": "HEAD", "pagination": {"mode": "json_cursor", "cursorPath": "next", "queryParam": "c"}}),
            json!({"method": "HEAD", "pagination": {"mode": "offset", "offsetParam": "o", "limit": 10, "itemsPath": "items"}}),
        ] {
            let r = validate_flow_value(&make(bad_head));
            assert!(!r.valid);
            assert!(r.errors.iter().any(|e| e.code == "INVALID_HTTP_PAGINATION"));
        }

        // Unannotated tool cannot claim sideEffects: idempotent without affirmative idempotentHint: true
        let unann_idemp_desc = json!({"name": "custom_write", "inputSchema": {"type": "object"}});
        let unann_idemp_hash = canonical::tool_digest(&unann_idemp_desc).unwrap();
        let unann_idemp_flow = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "unann-idemp-check",
            "title": "Unann Idemp Check",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {"id": "start", "type": "manual"},
            "nodes": [{
                "id": "call",
                "type": "connect_tool",
                "tool": "custom_write",
                "schemaHash": unann_idemp_hash,
                "sideEffects": "idempotent",
                "args": {}
            }],
            "edges": [{"from": "start", "port": "out", "to": "call"}]
        });
        let unann_report = validate_flow_with_schemas(
            &unann_idemp_flow,
            &BTreeMap::from([("custom_write".into(), unann_idemp_desc)]),
        );
        assert!(!unann_report.valid);
        assert!(
            unann_report
                .errors
                .iter()
                .any(|e| e.code == "INVALID_SIDE_EFFECTS")
        );

        // Bracketed poll cursorQueryParam is rejected in legacy mode for replay parity and allowed in strict mode
        let bracket_poll = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "bracket-poll-check",
            "title": "Bracket Poll Check",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": {
                    "kind": "http_request",
                    "method": "GET",
                    "url": "https://api.example.com/events",
                    "cursorQueryParam": "page[after]"
                },
                "itemsPath": "items",
                "cursorPath": "next",
                "dedupeKeyPath": "id"
            },
            "nodes": [{"id": "done", "type": "noop"}],
            "edges": [{"from": "start", "port": "out", "to": "done"}]
        });
        assert!(validate_flow_value(&bracket_poll).valid);
        assert!(
            !validate_flow_with_schemas_opts(
                &bracket_poll,
                &BTreeMap::new(),
                ValidateOptions {
                    allow_legacy_http: true,
                    ..ValidateOptions::default()
                },
            )
            .valid
        );

        let unknown_mode = validate_flow_value(&make(json!({
            "pagination": {"mode": "bogus", "maxPages": 99}
        })));
        assert_eq!(unknown_mode.errors.len(), 1);
        assert_eq!(unknown_mode.errors[0].path, "nodes[0].pagination.mode");

        let poll_wrong_profile = json!({
            "schema": "archway.flows.definition.v1",
            "slug": "poll-profile-check",
            "title": "Poll Profile Check",
            "tenant": {"connectProfileSlug": "primary"},
            "trigger": {
                "id": "start",
                "type": "poll",
                "intervalSec": 60,
                "source": {
                    "kind": "http_request",
                    "method": "GET",
                    "url": "https://api.example.com/events",
                    "headers": {"Authorization": {"$secretRef": "connect:other/api.key", "prefix": "Bearer "}}
                },
                "itemsPath": "items",
                "dedupeKeyPath": "id"
            },
            "nodes": [{"id": "done", "type": "noop"}],
            "edges": [{"from": "start", "port": "out", "to": "done"}]
        });
        let poll_report = validate_flow_value(&poll_wrong_profile);
        assert!(!poll_report.valid);
        assert!(
            poll_report
                .errors
                .iter()
                .any(|e| e.code == "FORBIDDEN_SECRET_PROFILE")
        );
    }

    #[test]
    fn webhook_trigger_accepts_loop_returns_and_recharge_providers() {
        for (provider, event_type) in [
            ("loop_returns", "return.created"),
            ("recharge", "charge/failed"),
        ] {
            let flow = json!({
                "schema": "archway.flows.definition.v1",
                "slug": "webhook-provider-check",
                "title": "Webhook Provider Check",
                "tenant": {"connectProfileSlug": "primary"},
                "trigger": {
                    "id": "start",
                    "type": "webhook",
                    "provider": provider,
                    "eventTypes": [event_type]
                },
                "nodes": [{"id": "done", "type": "noop"}],
                "edges": [{"from": "start", "port": "out", "to": "done"}]
            });
            let report = validate_flow_value(&flow);
            assert!(
                report.valid,
                "{provider} should validate cleanly: {report:?}"
            );
            assert!(report.errors.is_empty(), "{provider}: {report:?}");
        }

        for bogus in [
            json!("bogus_provider"),
            json!("loop-returns"),
            json!(123),
            json!(null),
        ] {
            let flow = json!({
                "schema": "archway.flows.definition.v1",
                "slug": "webhook-bogus-provider",
                "title": "Webhook Bogus Provider",
                "tenant": {"connectProfileSlug": "primary"},
                "trigger": {
                    "id": "start",
                    "type": "webhook",
                    "provider": bogus
                },
                "nodes": [{"id": "done", "type": "noop"}],
                "edges": [{"from": "start", "port": "out", "to": "done"}]
            });
            let report = validate_flow_value(&flow);
            assert!(!report.valid, "bogus provider {bogus} should be rejected");
            assert!(
                report
                    .errors
                    .iter()
                    .any(|e| e.code == "INVALID_WEBHOOK_TRIGGER" && e.path == "trigger.provider"),
                "expected INVALID_WEBHOOK_TRIGGER at trigger.provider for {bogus}: {report:?}"
            );
        }
    }

    #[test]
    fn schema_enforces_x_max_utf8_bytes_at_exact_boundaries_and_accepts_canonical_page_pattern() {
        let cursor_schema = json!({
            "type": "object",
            "additionalProperties": false,
            "properties": {
                "cursor": {
                    "type": "string",
                    "minLength": 1,
                    "maxLength": 4096,
                    "x-maxUtf8Bytes": 4096
                },
                "page": {
                    "type": "string",
                    "pattern": "^(?:[1-9][0-9]{0,5}|1000000)$"
                }
            }
        });

        // Schema subset validation accepts valid x-maxUtf8Bytes and canonical page pattern in strict & legacy modes.
        assert!(valid_json_schema_subset(&cursor_schema, 0, true, false));
        assert!(valid_json_schema_subset(&cursor_schema, 0, true, true));
        assert!(check_schema_pattern("^(?:[1-9][0-9]{0,5}|1000000)$", false).is_ok());
        assert!(check_schema_pattern("^(?:[1-9][0-9]{0,5}|1000000)$", true).is_ok());

        // Invalid x-maxUtf8Bytes bounds must be rejected by schema subset validation.
        assert!(!valid_json_schema_subset(
            &json!({"type": "string", "x-maxUtf8Bytes": -1}),
            0,
            false,
            false
        ));
        assert!(!valid_json_schema_subset(
            &json!({"type": "string", "x-maxUtf8Bytes": 1.5}),
            0,
            false,
            false
        ));
        assert!(!valid_json_schema_subset(
            &json!({"type": "string", "minLength": 10, "x-maxUtf8Bytes": 9}),
            0,
            false,
            false
        ));
        assert!(!valid_json_schema_subset(
            &json!({"type": "string", "x-maxUtf8Bytes": 4, "const": "🚀🚀"}),
            0,
            false,
            false
        ));

        let string_schema = json!({
            "type": "string",
            "minLength": 1,
            "maxLength": 4096,
            "x-maxUtf8Bytes": 4096
        });

        // Exact ASCII boundaries: 4095 and 4096 bytes pass; 4097 bytes fail.
        let ascii_4095 = "a".repeat(4095);
        let ascii_4096 = "a".repeat(4096);
        let ascii_4097 = "a".repeat(4097);
        assert_eq!(ascii_4095.len(), 4095);
        assert_eq!(ascii_4096.len(), 4096);
        assert_eq!(ascii_4097.len(), 4097);
        assert!(matches_schema(&json!(ascii_4095), &string_schema, 0));
        assert!(matches_schema(&json!(ascii_4096), &string_schema, 0));
        assert!(!matches_schema(&json!(ascii_4097), &string_schema, 0));

        // 2-byte UTF-8 (é): 2048 chars (4096 bytes) pass; 2049 chars (4098 bytes, < maxLength 4096) fail.
        let accented_4096 = "é".repeat(2048);
        let accented_4098 = "é".repeat(2049);
        assert_eq!(accented_4096.len(), 4096);
        assert_eq!(accented_4098.len(), 4098);
        assert!(matches_schema(&json!(accented_4096), &string_schema, 0));
        assert!(!matches_schema(&json!(accented_4098), &string_schema, 0));

        // 4-byte UTF-8 emoji (🚀): 1024 chars (4096 bytes) pass; 1025 chars (4100 bytes, < maxLength 4096) fail;
        // also test exact 4095 (1023*🚀 + "aaa") and 4097 (1024*🚀 + "a") UTF-8 byte boundaries.
        let emoji_4095 = format!("{}aaa", "🚀".repeat(1023));
        let emoji_4096 = "🚀".repeat(1024);
        let emoji_4097 = format!("{}a", "🚀".repeat(1024));
        let emoji_4100 = "🚀".repeat(1025);
        assert_eq!(emoji_4095.len(), 4095);
        assert_eq!(emoji_4096.len(), 4096);
        assert_eq!(emoji_4097.len(), 4097);
        assert_eq!(emoji_4100.len(), 4100);
        assert!(matches_schema(&json!(emoji_4095), &string_schema, 0));
        assert!(matches_schema(&json!(emoji_4096), &string_schema, 0));
        assert!(!matches_schema(&json!(emoji_4097), &string_schema, 0));
        assert!(!matches_schema(&json!(emoji_4100), &string_schema, 0));

        // End-to-end flow validation with connect_tool inputSchema carrying x-maxUtf8Bytes: 4096.
        let tool_descriptor = json!({
            "name": "shopify.list_orders",
            "annotations": {"readOnlyHint": true},
            "inputSchema": cursor_schema
        });
        let schema_hash = canonical::tool_digest(&tool_descriptor).expect("tool digest");
        let mut schemas = BTreeMap::new();
        schemas.insert("shopify.list_orders".to_owned(), tool_descriptor);
        let make_flow = |cursor: &str| {
            json!({
                "schema": "archway.flows.definition.v1",
                "slug": "cursor-utf8-bytes-check",
                "title": "Cursor UTF-8 bytes check",
                "tenant": {"connectProfileSlug": "primary"},
                "trigger": {"id": "start", "type": "manual"},
                "nodes": [
                    {
                        "id": "list_orders",
                        "type": "connect_tool",
                        "tool": "shopify.list_orders",
                        "schemaHash": schema_hash,
                        "sideEffects": "none",
                        "args": {"cursor": cursor}
                    }
                ],
                "edges": [{"from": "start", "port": "out", "to": "list_orders"}]
            })
        };
        let ok_report = validate_flow_with_schemas(&make_flow(&emoji_4096), &schemas);
        assert!(
            ok_report.valid,
            "4096-byte emoji cursor must pass validate_flow_with_schemas: {ok_report:?}"
        );
        let over_report = validate_flow_with_schemas(&make_flow(&emoji_4100), &schemas);
        assert!(
            !over_report.valid,
            "4100-byte emoji cursor (1025 chars) must fail validate_flow_with_schemas: {over_report:?}"
        );
        assert!(
            over_report
                .errors
                .iter()
                .any(|e| e.code == "INVALID_ARGUMENTS"),
            "expected INVALID_ARGUMENTS for oversized UTF-8 cursor: {over_report:?}"
        );
    }

    #[test]
    fn static_string_pattern_enforced_across_connect_tool_query_poll_leaf_and_type_checks() {
        let canonical_page_pattern = "^(?:[1-9][0-9]{0,5}|1000000)$";
        let shipstation_descriptor = json!({
            "name": "shipstation_list_awaiting_shipments",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "cursor": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 4096,
                        "x-maxUtf8Bytes": 4096,
                        "pattern": canonical_page_pattern
                    }
                }
            },
            "outputSchema": {
                "type": "object",
                "properties": {
                    "shipments": { "type": "array", "items": { "type": "object", "properties": { "id": { "type": "string" } } } },
                    "next_cursor": { "type": "string", "pattern": canonical_page_pattern }
                }
            }
        });
        let shipstation_hash = canonical::tool_digest(&shipstation_descriptor).unwrap();

        let github_descriptor = json!({
            "name": "github_list_pull_requests",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["repo"],
                "properties": {
                    "repo": { "type": "string", "minLength": 1 },
                    "cursor": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 4096,
                        "x-maxUtf8Bytes": 4096,
                        "pattern": canonical_page_pattern
                    }
                }
            }
        });
        let github_hash = canonical::tool_digest(&github_descriptor).unwrap();

        let unsafe_descriptor = json!({
            "name": "unsafe_pattern_tool",
            "annotations": { "readOnlyHint": true },
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "cursor": { "type": "string", "pattern": "^(a+)+$" }
                }
            }
        });
        let unsafe_hash = canonical::tool_digest(&unsafe_descriptor).unwrap();

        let schemas = BTreeMap::from([
            (
                "shipstation_list_awaiting_shipments".to_owned(),
                shipstation_descriptor,
            ),
            ("github_list_pull_requests".to_owned(), github_descriptor),
            ("unsafe_pattern_tool".to_owned(), unsafe_descriptor),
        ]);

        let make_connect_tool_flow = |tool: &str, hash: &str, args: Value| {
            json!({
                "schema": "archway.flows.definition.v1",
                "slug": "cursor-connect-tool",
                "title": "Cursor connect tool",
                "tenant": { "connectProfileSlug": "primary" },
                "trigger": { "id": "start", "type": "manual" },
                "nodes": [
                    {
                        "id": "fetch",
                        "type": "connect_tool",
                        "tool": tool,
                        "schemaHash": hash,
                        "sideEffects": "none",
                        "args": args
                    }
                ],
                "edges": [{ "from": "start", "port": "out", "to": "fetch" }]
            })
        };
        let make_query_flow = |tool: &str, hash: &str, args: Value| {
            json!({
                "schema": "archway.flows.definition.v1",
                "slug": "cursor-query",
                "title": "Cursor query",
                "tenant": { "connectProfileSlug": "primary" },
                "trigger": { "id": "start", "type": "manual" },
                "nodes": [
                    {
                        "id": "fetch",
                        "type": "query",
                        "tool": tool,
                        "schemaHash": hash,
                        "args": args
                    }
                ],
                "edges": [{ "from": "start", "port": "out", "to": "fetch" }]
            })
        };
        let make_poll_flow = |tool: &str, hash: &str, args: Value| {
            json!({
                "schema": "archway.flows.definition.v1",
                "slug": "cursor-poll",
                "title": "Cursor poll",
                "tenant": { "connectProfileSlug": "primary" },
                "trigger": {
                    "id": "start",
                    "type": "poll",
                    "intervalSec": 60,
                    "source": {
                        "kind": "connect_tool",
                        "tool": tool,
                        "schemaHash": hash,
                        "args": args,
                        "sideEffects": "none"
                    },
                    "itemsPath": "shipments",
                    "dedupeKeyPath": "id"
                },
                "nodes": [{ "id": "done", "type": "noop" }],
                "edges": [{ "from": "start", "port": "out", "to": "done" }]
            })
        };

        // Valid canonical cursors PASS across connect_tool, query, and poll
        for good in ["1", "42", "999999", "1000000"] {
            let ct = validate_flow_with_schemas(
                &make_connect_tool_flow(
                    "shipstation_list_awaiting_shipments",
                    &shipstation_hash,
                    json!({"cursor": good}),
                ),
                &schemas,
            );
            assert!(ct.valid, "connect_tool good cursor {good:?}: {ct:?}");

            let q = validate_flow_with_schemas(
                &make_query_flow(
                    "github_list_pull_requests",
                    &github_hash,
                    json!({"repo": "archway/storefront", "cursor": good}),
                ),
                &schemas,
            );
            assert!(q.valid, "query good cursor {good:?}: {q:?}");

            let p = validate_flow_with_schemas(
                &make_poll_flow(
                    "shipstation_list_awaiting_shipments",
                    &shipstation_hash,
                    json!({"cursor": good}),
                ),
                &schemas,
            );
            assert!(p.valid, "poll good cursor {good:?}: {p:?}");
        }

        // Invalid cursors REJECT with INVALID_ARGUMENTS across connect_tool, query, and poll
        for bad in [
            "0",
            "01",
            "-1",
            "1000001",
            "",
            "abc",
            " 1 ",
            "{{ trigger.cursor }}",
        ] {
            let ct = validate_flow_with_schemas(
                &make_connect_tool_flow(
                    "shipstation_list_awaiting_shipments",
                    &shipstation_hash,
                    json!({"cursor": bad}),
                ),
                &schemas,
            );
            assert!(
                !ct.valid && ct.errors.iter().any(|e| e.code == "INVALID_ARGUMENTS"),
                "connect_tool bad cursor {bad:?} must reject with INVALID_ARGUMENTS: {ct:?}"
            );

            let q = validate_flow_with_schemas(
                &make_query_flow(
                    "github_list_pull_requests",
                    &github_hash,
                    json!({"repo": "archway/storefront", "cursor": bad}),
                ),
                &schemas,
            );
            assert!(
                !q.valid && q.errors.iter().any(|e| e.code == "INVALID_ARGUMENTS"),
                "query bad cursor {bad:?} must reject with INVALID_ARGUMENTS: {q:?}"
            );

            let p = validate_flow_with_schemas(
                &make_poll_flow(
                    "shipstation_list_awaiting_shipments",
                    &shipstation_hash,
                    json!({"cursor": bad}),
                ),
                &schemas,
            );
            assert!(
                !p.valid && p.errors.iter().any(|e| e.code == "INVALID_ARGUMENTS"),
                "poll bad cursor {bad:?} must reject with INVALID_ARGUMENTS: {p:?}"
            );
        }

        // Runtime template expressions (`{ "$expr": ... }`) still pass when templates are allowed
        let dyn_ct = validate_flow_with_schemas(
            &make_connect_tool_flow(
                "shipstation_list_awaiting_shipments",
                &shipstation_hash,
                json!({"cursor": {"$expr": "trigger.cursor"}}),
            ),
            &schemas,
        );
        assert!(
            dyn_ct.valid,
            "dynamic $expr cursor must pass connect_tool: {dyn_ct:?}"
        );

        let dyn_q = validate_flow_with_schemas(
            &make_query_flow(
                "github_list_pull_requests",
                &github_hash,
                json!({"repo": "archway/storefront", "cursor": {"$expr": "trigger.cursor"}}),
            ),
            &schemas,
        );
        assert!(
            dyn_q.valid,
            "dynamic $expr cursor must pass query: {dyn_q:?}"
        );

        // Poll arguments disallow runtime templates (allow_runtime_templates = false)
        let dyn_poll = validate_flow_with_schemas(
            &make_poll_flow(
                "shipstation_list_awaiting_shipments",
                &shipstation_hash,
                json!({"cursor": {"$expr": "trigger.cursor"}}),
            ),
            &schemas,
        );
        assert!(
            !dyn_poll.valid
                && dyn_poll
                    .errors
                    .iter()
                    .any(|e| e.code == "INVALID_ARGUMENTS"),
            "poll trigger must still reject dynamic $expr in static args: {dyn_poll:?}"
        );

        // Unsafe catastrophic regex patterns fail closed
        let unsafe_res = validate_flow_with_schemas(
            &make_query_flow(
                "unsafe_pattern_tool",
                &unsafe_hash,
                json!({"cursor": "aaa"}),
            ),
            &schemas,
        );
        assert!(
            !unsafe_res.valid
                && unsafe_res
                    .errors
                    .iter()
                    .any(|e| e.code == "INVALID_ARGUMENTS"),
            "unsafe regex pattern in tool schema must fail closed: {unsafe_res:?}"
        );

        // Leaf constraints (`valid_json_schema_subset` const / enum) enforce `pattern`
        assert!(valid_json_schema_subset(
            &json!({"type": "string", "pattern": canonical_page_pattern, "const": "1000000"}),
            0,
            false,
            false
        ));
        assert!(!valid_json_schema_subset(
            &json!({"type": "string", "pattern": canonical_page_pattern, "const": "01"}),
            0,
            false,
            false
        ));
        assert!(!valid_json_schema_subset(
            &json!({"type": "string", "pattern": canonical_page_pattern, "enum": ["1", "1000001"]}),
            0,
            false,
            false
        ));

        // `schema_allows_type_opts` enforces `pattern` on const / enum values
        assert!(schema_allows_type_opts(
            &json!({"type": "string", "pattern": canonical_page_pattern, "const": "1"}),
            "string",
            true
        ));
        assert!(!schema_allows_type_opts(
            &json!({"type": "string", "pattern": canonical_page_pattern, "const": "01"}),
            "string",
            true
        ));
        assert!(!schema_allows_type_opts(
            &json!({"type": "string", "pattern": canonical_page_pattern, "enum": ["01", "1000001"]}),
            "string",
            true
        ));
        assert!(schema_allows_type_opts(
            &json!({"type": "string", "pattern": canonical_page_pattern, "enum": ["01", "1000000"]}),
            "string",
            true
        ));

        // JS RegExp `'u'` semantics parity: `\d` is ASCII [0-9], `.` excludes \r/\u2028/\u2029,
        // `^[a-z]{1,4096}$` compiles cleanly, strings > 4096 chars fail pattern check, and
        // invalid / bare inline flag patterns fail closed.
        let ascii_digits = json!({"type": "string", "pattern": r"^\d+$"});
        assert!(matches_schema(&json!("12345"), &ascii_digits, 0));
        assert!(!matches_schema(&json!("١٢٣"), &ascii_digits, 0));

        let dot_schema = json!({"type": "string", "pattern": "^.$"});
        assert!(matches_schema(&json!("🚀"), &dot_schema, 0));
        assert!(!matches_schema(&json!("\n"), &dot_schema, 0));
        assert!(!matches_schema(&json!("\r"), &dot_schema, 0));
        assert!(!matches_schema(&json!("\u{2028}"), &dot_schema, 0));
        assert!(!matches_schema(&json!("\u{2029}"), &dot_schema, 0));

        let long_pat = json!({"type": "string", "pattern": "^[a-z]{1,4096}$"});
        assert!(matches_schema(&json!("a".repeat(4096)), &long_pat, 0));
        assert!(!matches_schema(&json!("a".repeat(4097)), &long_pat, 0));

        assert!(check_schema_pattern("(?i)abc", true).is_err());
        assert!(check_schema_pattern("[unclosed", true).is_err());

        // V25-P2-05: exact ECMAScript 'u' whitespace (excludes U+0085 NEL, includes NBSP/BOM/LS/PS)
        let ws = json!({"type": "string", "pattern": r"^\s+$"});
        let non_ws = json!({"type": "string", "pattern": r"^\S+$"});
        let class_ws = json!({"type": "string", "pattern": r"^[\s]+$"});
        let class_non_ws = json!({"type": "string", "pattern": r"^[^\s]+$"});
        assert!(!matches_schema(&json!("\u{0085}"), &ws, 0));
        assert!(matches_schema(&json!("\u{0085}"), &non_ws, 0));
        assert!(!matches_schema(&json!("\u{0085}"), &class_ws, 0));
        assert!(matches_schema(&json!("\u{0085}"), &class_non_ws, 0));
        assert!(!matches_schema(&json!("\u{200B}"), &ws, 0));
        assert!(matches_schema(&json!("\u{200B}"), &non_ws, 0));
        for ch in [
            " ", "\t", "\n", "\r", "\u{000B}", "\u{000C}", "\u{00A0}", "\u{1680}", "\u{2000}",
            "\u{200A}", "\u{2028}", "\u{2029}", "\u{202F}", "\u{205F}", "\u{3000}", "\u{FEFF}",
        ] {
            assert!(
                matches_schema(&json!(ch), &ws, 0),
                "expected \\s to match {ch:?}"
            );
            assert!(
                !matches_schema(&json!(ch), &non_ws, 0),
                "expected \\S to reject {ch:?}"
            );
            assert!(
                matches_schema(&json!(ch), &class_ws, 0),
                "expected [\\s] to match {ch:?}"
            );
            assert!(
                !matches_schema(&json!(ch), &class_non_ws, 0),
                "expected [^\\s] to reject {ch:?}"
            );
        }

        // V25-P2-05: Unicode general-category & script property escapes match ECMAScript 'u'
        let letter_short = json!({"type": "string", "pattern": r"^\p{L}+$"});
        let letter_long = json!({"type": "string", "pattern": r"^\p{Letter}+$"});
        let number_short = json!({"type": "string", "pattern": r"^\p{N}+$"});
        let script_latin = json!({"type": "string", "pattern": r"^\p{Script=Latin}+$"});
        assert!(matches_schema(&json!("Café"), &letter_short, 0));
        assert!(matches_schema(&json!("Hello"), &letter_long, 0));
        assert!(!matches_schema(&json!("Hello1"), &letter_short, 0));
        assert!(matches_schema(&json!("123١٢٣"), &number_short, 0));
        assert!(matches_schema(&json!("Café"), &script_latin, 0));
        assert!(!matches_schema(&json!("日本語"), &script_latin, 0));

        // Rust-only property forms fail closed like JS RegExp(pat, 'u')
        for invalid_prop in [
            r"^\pL+$",
            r"^\p{^L}+$",
            r"^\p{letter}+$",
            r"^\p{Latin}+$",
            r"^\p{Script=latin}+$",
        ] {
            assert!(
                check_schema_pattern(invalid_prop, true).is_err(),
                "expected reject for {invalid_prop}"
            );
        }

        // Bounded compiled-Regex cache stays capped at SCHEMA_REGEX_CACHE_MAX_ENTRIES and remains accurate
        SCHEMA_REGEX_CACHE.with(|cache| cache.borrow_mut().clear());
        for idx in 0..(SCHEMA_REGEX_CACHE_MAX_ENTRIES + 40) {
            let pat = format!("^item_{idx}_[0-9]+$");
            let schema = json!({"type": "string", "pattern": pat});
            assert!(matches_schema(&json!(format!("item_{idx}_42")), &schema, 0));
            assert!(!matches_schema(
                &json!(format!("item_{idx}_bad")),
                &schema,
                0
            ));
        }
        SCHEMA_REGEX_CACHE.with(|cache| {
            let len = cache.borrow().len();
            assert!(
                len > 0 && len <= SCHEMA_REGEX_CACHE_MAX_ENTRIES,
                "cache len={len}"
            );
        });
    }
}
