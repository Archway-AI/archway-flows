mod graph;
pub mod secrets;

use crate::{canonical, expr, filter, ir::*};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ValidateOptions {
    pub strict_tools: bool,
    pub allow_legacy_code: bool,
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
    validate_definition(raw, schemas, options, 0)
}

pub const MAX_SUBFLOW_DEPTH: usize = 4;

fn validate_definition(
    raw: &Value,
    schemas: &BTreeMap<String, Value>,
    options: ValidateOptions,
    depth: usize,
) -> ValidationReport {
    let mut report = ValidationReport {
        valid: true,
        errors: vec![],
        warnings: vec![],
    };
    if depth == 0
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
    envelope(&def, &mut report);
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
    let mut checker = graph::Checker::new(trigger, schemas, options, depth, &mut report);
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
    let mut pending = vec![(nodes, String::from("nodes"))];
    let mut count = 0;
    while let Some((group, path)) = pending.pop() {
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
                Some("branch") => {
                    check_condition(&node["condition"], &format!("{base}.condition"), id, report)
                }
                Some("code") => check_code(node, &base, id, options, report),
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
                        if body.is_array() {
                            pending.push((array(body), format!("{base}.body")));
                        } else {
                            check_edges(&body["edges"], &format!("{base}.body.edges"), report);
                            pending.push((array(&body["nodes"]), format!("{base}.body.nodes")));
                        }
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

fn safe_integer_value(value: &Value) -> Option<i64> {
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

fn envelope(def: &FlowDefinitionV1, report: &mut ValidationReport) {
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
            trigger
                .cron
                .as_ref()
                .is_none_or(|s| (5..=128).contains(&s.chars().count())),
        ),
        (
            "trigger.timezone",
            trigger
                .timezone
                .as_ref()
                .is_none_or(|s| (1..=64).contains(&s.chars().count())),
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

fn matches_schema(value: &Value, schema: &Value, depth: usize) -> bool {
    if depth > MAX_SCHEMA_DEPTH {
        return false;
    }
    if runtime_value(value) {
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
        Value::Array(items) => fields.get("items").is_none_or(|sub| {
            items
                .iter()
                .all(|item| matches_schema(item, sub, depth + 1))
        }),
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
                    return matches_schema(child, sub, depth + 1);
                }
                match fields.get("additionalProperties") {
                    None => true,
                    Some(Value::Bool(allowed)) => *allowed,
                    Some(sub) => matches_schema(child, sub, depth + 1),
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
    match node.kind {
        NodeKind::Cli { .. } => true,
        NodeKind::HttpRequest { .. } if !is_read_only_http(node) => {
            !(node.side_effects == Some(SideEffects::Idempotent)
                && http_method(node).is_some_and(|method| {
                    method.eq_ignore_ascii_case("PUT") || method.eq_ignore_ascii_case("DELETE")
                }))
        }
        _ => false,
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
            ..
        } if allowed_tools.is_empty()
            || allowed_tools.iter().any(|s| s.trim().is_empty())
            || *max_steps == 0
            || ![timeout_ms, timeout_sec, timeout]
                .iter()
                .any(|t| t.is_some_and(|n| n > 0))
            || output_schema.is_empty() =>
        {
            report.error(
                "INVALID_AGENT",
                path,
                id,
                "Agent requires tools, positive step and time limits and an output schema.",
            );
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
        _ => validate_tool(node, path, schemas, options, report),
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
}
