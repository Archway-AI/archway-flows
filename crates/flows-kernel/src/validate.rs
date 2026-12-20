//! Publish-time checks. Preflight untrusted filters before decoding the IR,
//! then use one graph per scope for reachability, data dependencies and waits.
mod graph;
mod secrets;

use crate::{expr, filter, ir::*};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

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
            message: "A path from a wait reads trigger data without an intervening lookup.".into(),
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
    let mut report = ValidationReport {
        valid: true,
        errors: vec![],
        warnings: vec![],
    };
    if let Err(code) = secrets::inspect(raw) {
        let message = match code {
            "JSON_DEPTH" => "Flow exceeds the JSON nesting limit.",
            "INVALID_SECRET_REF" => "Expected a supported $secretRef scheme and path.",
            _ => "Replace embedded credentials with a portable $secretRef.",
        };
        report.error(code, "$", None, message);
        return report;
    }
    preflight(raw, &mut report);
    if !report.valid {
        return report;
    }
    let Ok(def) = FlowDefinitionV1::deserialize(raw) else {
        // Localize shape errors without reflecting possibly sensitive input.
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
        &BTreeSet::new(),
        false,
        false,
        &mut report,
    );
    let mut checker = graph::Checker::new(trigger, schemas, &mut report);
    checker.check(&def, raw);
    report
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn preflight(raw: &Value, report: &mut ValidationReport) {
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
                Some("branch") => {
                    check_condition(&node["condition"], &format!("{base}.condition"), id, report)
                }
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
    if condition.get("$expr").is_none() {
        check_filter(condition, path, id, report);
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

/// Traverse templates, including extension fields. An inline graph owns its
/// own expressions, so its nodes are checked with their actual predecessors.
fn expressions(
    raw: &Value,
    path: &str,
    id: &str,
    ancestors: &BTreeSet<&str>,
    in_loop: bool,
    inline_body: bool,
    report: &mut ValidationReport,
) -> bool {
    let mut condition_uses_trigger = false;
    let mut pending = vec![(raw, path.to_owned(), false)];
    while let Some((value, at, in_condition)) = pending.pop() {
        match value {
            Value::Object(map) => {
                if let Some(source) = map.get("$expr") {
                    let parsed = source
                        .as_str()
                        .filter(|_| map.len() == 1)
                        .and_then(|s| expr::parse_expr(s).ok());
                    if let Some(expr) = parsed {
                        condition_uses_trigger |= in_condition && expr::expr_uses_trigger(&expr);
                        if expr::expr_uses_loop(&expr) && !in_loop {
                            report.error(
                                "LOOP_SCOPE",
                                &at,
                                Some(id),
                                "Loop values require an enclosing item body.",
                            );
                        }
                        if expr::extract_step_refs(&expr)
                            .iter()
                            .any(|dep| !ancestors.contains(dep.as_str()))
                        {
                            report.error(
                                "NOT_UPSTREAM",
                                &at,
                                Some(id),
                                "Step must be a strict upstream ancestor.",
                            );
                        }
                    } else {
                        report.error(
                            "INVALID_EXPR",
                            &at,
                            Some(id),
                            "Expected one valid $expr string.",
                        );
                    }
                }
                for (key, v) in map {
                    if inline_body && at == path && key == "body" {
                        if let Some(body) = v.as_object() {
                            for (key, item) in body {
                                if key != "nodes" {
                                    pending.push((item, format!("{at}.body.{key}"), false));
                                }
                            }
                        }
                    } else {
                        let condition = in_condition
                            || (at == path
                                && matches!(
                                    key.as_str(),
                                    "condition"
                                        | "cases"
                                        | "expression"
                                        | "expr"
                                        | "value"
                                        | "input"
                                        | "selector"
                                        | "on"
                                ));
                        pending.push((v, format!("{at}.{key}"), condition));
                    }
                }
            }
            Value::Array(items) => pending.extend(
                items
                    .iter()
                    .enumerate()
                    .map(|(i, v)| (v, format!("{at}[{i}]"), in_condition)),
            ),
            _ => {}
        }
    }
    condition_uses_trigger
}

fn arguments_match(args: Option<&Value>, schema: &Value) -> bool {
    let schema = schema.get("inputSchema").unwrap_or(schema);
    let empty = Config::new();
    let fields = match args {
        None => &empty,
        Some(v) if v.get("$expr").is_some() => return true,
        Some(Value::Object(map)) => map,
        _ => return false,
    };
    if array(&schema["required"])
        .iter()
        .any(|v| v.as_str().is_none_or(|k| !fields.contains_key(k)))
    {
        return false;
    }
    schema["additionalProperties"] != false
        || fields.keys().all(|k| schema["properties"].get(k).is_some())
}

fn node_config(
    node: &NodeSpec,
    path: &str,
    schemas: &BTreeMap<String, Value>,
    report: &mut ValidationReport,
) {
    let id = Some(node.id.as_str());
    if node.side_effects == Some(SideEffects::NonIdempotent)
        && node
            .idempotency_key
            .as_ref()
            .is_none_or(|key| key.as_str().trim().is_empty())
    {
        report.error(
            "MISSING_IDEMPOTENCY_KEY",
            path,
            id,
            "Non-idempotent actions require an idempotencyKey.",
        );
    }
    match &node.kind {
        NodeKind::ConnectTool {
            tool,
            schema_hash,
            args,
            ..
        } => {
            if tool.trim().is_empty() {
                report.error("INVALID_TOOL", path, id, "Expected a non-empty tool name.");
            }
            if !schema_hash.strip_prefix("sha256:").is_some_and(|hex| {
                hex.len() == 64
                    && hex
                        .bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            }) {
                report.error(
                    "INVALID_SCHEMA_HASH",
                    path,
                    id,
                    "Expected sha256: and 64 lowercase hex digits.",
                );
            }
            if let Some(schema) = schemas.get(tool)
                && !arguments_match(args.as_ref(), schema)
            {
                report.error(
                    "INVALID_ARGUMENTS",
                    path,
                    id,
                    "Static arguments violate the tool input schema.",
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
        _ => {}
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
