//! Connections filter predicates, extended with element-scoped array quantifiers.
//! Use [parse_filter] for untrusted input so bounds are checked before serde recurses.

use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};
use std::borrow::Cow;
use std::cmp::Ordering;
use thiserror::Error;

pub const MAX_FILTER_DEPTH: usize = 10;
pub const MAX_FILTER_NODES: usize = 64;
pub const MAX_PATH_SEGMENTS: usize = 8;
pub const MAX_PATH_LEN: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum FilterError {
    #[error("filter exceeds maximum depth of {MAX_FILTER_DEPTH}")]
    Depth,
    #[error("filter exceeds maximum of {MAX_FILTER_NODES} nodes")]
    Nodes,
    #[error("invalid filter shape or operand type")]
    Shape,
    #[error("expected 1 to 32 child filters")]
    Children,
    #[error("invalid or blocked filter path")]
    Path,
    #[error("expected 1 to 64 scalar choices")]
    Choices,
    #[error("expected a scalar with at most 512 UTF-16 code units for strings")]
    Scalar,
    #[error("filter text exceeds 256 UTF-16 code units")]
    Text,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum FilterNode {
    And {
        children: Vec<FilterNode>,
    },
    Or {
        children: Vec<FilterNode>,
    },
    Not {
        child: Box<FilterNode>,
    },
    Eq {
        path: String,
        value: Value,
    },
    Neq {
        path: String,
        value: Value,
    },
    In {
        path: String,
        values: Vec<Value>,
    },
    NotIn {
        path: String,
        values: Vec<Value>,
    },
    Gt {
        path: String,
        value: Number,
    },
    Gte {
        path: String,
        value: Number,
    },
    Lt {
        path: String,
        value: Number,
    },
    Lte {
        path: String,
        value: Number,
    },
    Contains {
        path: String,
        value: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        case_insensitive: Option<bool>,
    },
    StartsWith {
        path: String,
        value: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        case_insensitive: Option<bool>,
    },
    EndsWith {
        path: String,
        value: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        case_insensitive: Option<bool>,
    },
    Exists {
        path: String,
        value: bool,
    },
    Any {
        path: String,
        #[serde(rename = "where")]
        predicate: Box<FilterNode>,
    },
    All {
        path: String,
        #[serde(rename = "where")]
        predicate: Box<FilterNode>,
    },
    None {
        path: String,
        #[serde(rename = "where")]
        predicate: Box<FilterNode>,
    },
}

pub(crate) fn valid_segment(segment: &str) -> bool {
    let mut bytes = segment.bytes();
    segment.len() <= 64
        && !matches!(segment, "__proto__" | "constructor" | "prototype")
        && bytes
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == b'_')
        && bytes.all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn validate_path(path: &str) -> Result<(), FilterError> {
    if path.len() > MAX_PATH_LEN
        || path
            .split('.')
            .enumerate()
            .any(|(i, s)| i >= MAX_PATH_SEGMENTS || !valid_segment(s))
    {
        return Err(FilterError::Path);
    }
    Ok(())
}

fn validate_scalar(value: &Value) -> Result<(), FilterError> {
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => Ok(()),
        Value::String(s) if s.encode_utf16().take(513).count() <= 512 => Ok(()),
        _ => Err(FilterError::Scalar),
    }
}

fn validate_choices(values: &[Value]) -> Result<(), FilterError> {
    if !(1..=64).contains(&values.len()) {
        return Err(FilterError::Choices);
    }
    values.iter().try_for_each(validate_scalar)
}

/// Check every possible nested field, including malformed ones. Internally tagged
/// serde enums can buffer an entire subtree before deciding which variant it is.
pub fn parse_filter(raw: &Value) -> Result<FilterNode, FilterError> {
    let mut stack = vec![(raw, 1)];
    let mut count = 0;
    while let Some((node, depth)) = stack.pop() {
        if depth > MAX_FILTER_DEPTH {
            return Err(FilterError::Depth);
        }
        count += 1;
        if count > MAX_FILTER_NODES {
            return Err(FilterError::Nodes);
        }
        for (key, field) in node.as_object().ok_or(FilterError::Shape)? {
            match key.as_str() {
                "child" | "where" => stack.push((field, depth + 1)),
                "children" => {
                    let children = field.as_array().ok_or(FilterError::Shape)?;
                    if !(1..=32).contains(&children.len()) {
                        return Err(FilterError::Children);
                    }
                    stack.extend(children.iter().map(|child| (child, depth + 1)));
                }
                "values" => validate_choices(field.as_array().ok_or(FilterError::Shape)?)?,
                "caseInsensitive" if !field.is_boolean() => return Err(FilterError::Shape),
                _ if field.is_array() || field.is_object() => return Err(FilterError::Shape),
                _ => {}
            }
        }
    }
    let node = FilterNode::deserialize(raw).map_err(|_| FilterError::Shape)?;
    validate_filter(&node)?;
    Ok(node)
}

pub fn validate_filter_raw(raw: &Value) -> Result<(), FilterError> {
    parse_filter(raw).map(|_| ())
}

/// Validate programmatically constructed filters too, including branches that
/// would be skipped by short-circuit evaluation.
pub fn validate_filter(root: &FilterNode) -> Result<(), FilterError> {
    use FilterNode::*;
    let mut stack = vec![(root, 1)];
    let mut count = 0;
    while let Some((node, depth)) = stack.pop() {
        if depth > MAX_FILTER_DEPTH {
            return Err(FilterError::Depth);
        }
        count += 1;
        if count > MAX_FILTER_NODES {
            return Err(FilterError::Nodes);
        }
        let path = match node {
            And { children } | Or { children } => {
                if !(1..=32).contains(&children.len()) {
                    return Err(FilterError::Children);
                }
                stack.extend(children.iter().map(|child| (child, depth + 1)));
                continue;
            }
            Not { child } => {
                stack.push((child, depth + 1));
                continue;
            }
            Any { path, predicate } | All { path, predicate } | None { path, predicate } => {
                stack.push((predicate, depth + 1));
                path
            }
            Eq { path, value } | Neq { path, value } => {
                validate_scalar(value)?;
                path
            }
            In { path, values } | NotIn { path, values } => {
                validate_choices(values)?;
                path
            }
            Contains { path, value, .. }
            | StartsWith { path, value, .. }
            | EndsWith { path, value, .. } => {
                if value.encode_utf16().take(257).count() > 256 {
                    return Err(FilterError::Text);
                }
                path
            }
            Exists { path, .. }
            | Gt { path, .. }
            | Gte { path, .. }
            | Lt { path, .. }
            | Lte { path, .. } => path,
        };
        validate_path(path)?;
    }
    Ok(())
}

// Missing properties and explicit null have identical semantics for all ops.
fn lookup<'a>(context: &'a Value, path: &str) -> &'a Value {
    path.split('.')
        .try_fold(context, |v, key| v.get(key))
        .unwrap_or(&Value::Null)
}

fn compare_numbers(left: &Number, right: &Number) -> Ordering {
    fn integer_float(i: i128, f: f64) -> Ordering {
        // Truncation saturates outside i128, well beyond any JSON i64 or u64.
        i.cmp(&(f as i128))
            .then_with(|| 0.0_f64.partial_cmp(&f.fract()).unwrap())
    }
    match (left.as_i128(), right.as_i128()) {
        (Some(a), Some(b)) => a.cmp(&b),
        (Some(a), None) => integer_float(a, right.as_f64().unwrap()),
        (None, Some(b)) => integer_float(b, left.as_f64().unwrap()).reverse(),
        (None, None) => left
            .as_f64()
            .unwrap()
            .partial_cmp(&right.as_f64().unwrap())
            .unwrap(),
    }
}

pub(crate) fn equals(actual: &Value, expected: &Value) -> bool {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => compare_numbers(a, b).is_eq(),
        _ => actual == expected,
    }
}

fn text(s: &str, case_insensitive: bool) -> Cow<'_, str> {
    if case_insensitive {
        Cow::Owned(s.to_lowercase())
    } else {
        Cow::Borrowed(s)
    }
}

pub fn evaluate_filter(node: &FilterNode, context: &Value) -> Result<bool, FilterError> {
    validate_filter(node)?;
    Ok(matches_filter(node, context))
}

/// A checked predicate for evaluating a stream of events against one filter.
pub struct ValidatedFilter(FilterNode);

impl ValidatedFilter {
    pub fn new(node: &FilterNode) -> Result<Self, FilterError> {
        validate_filter(node)?;
        Ok(Self(node.clone()))
    }

    pub fn matches(&self, context: &Value) -> bool {
        matches_filter(&self.0, context)
    }
}

fn matches_filter(node: &FilterNode, context: &Value) -> bool {
    use FilterNode::*;
    match node {
        And { children } => children.iter().all(|child| matches_filter(child, context)),
        Or { children } => children.iter().any(|child| matches_filter(child, context)),
        Not { child } => !matches_filter(child, context),
        Exists { path, value } => lookup(context, path).is_null() != *value,
        Eq { path, value } => equals(lookup(context, path), value),
        Neq { path, value } => !equals(lookup(context, path), value),
        In { path, values } | NotIn { path, values } => {
            let actual = lookup(context, path);
            values.iter().any(|v| equals(actual, v)) == matches!(node, In { .. })
        }
        Gt { path, value } | Gte { path, value } | Lt { path, value } | Lte { path, value } => {
            let Value::Number(actual) = lookup(context, path) else {
                return false;
            };
            let order = compare_numbers(actual, value);
            match node {
                Gt { .. } => order.is_gt(),
                Gte { .. } => order.is_ge(),
                Lt { .. } => order.is_lt(),
                _ => order.is_le(),
            }
        }
        Contains {
            path,
            value,
            case_insensitive,
        }
        | StartsWith {
            path,
            value,
            case_insensitive,
        }
        | EndsWith {
            path,
            value,
            case_insensitive,
        } => {
            let fold = case_insensitive.unwrap_or(false);
            let needle = text(value, fold);
            match lookup(context, path) {
                Value::String(s) => {
                    let haystack = text(s, fold);
                    match node {
                        Contains { .. } => haystack.contains(needle.as_ref()),
                        StartsWith { .. } => haystack.starts_with(needle.as_ref()),
                        _ => haystack.ends_with(needle.as_ref()),
                    }
                }
                Value::Array(items) if matches!(node, Contains { .. }) => items
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|s| text(s, fold) == needle),
                _ => false,
            }
        }
        Any { path, predicate } | All { path, predicate } | None { path, predicate } => {
            let Some(items) = lookup(context, path).as_array() else {
                return false;
            };
            let test = |item: &Value| matches_filter(predicate, item);
            match node {
                Any { .. } => items.iter().any(test),
                All { .. } => items.iter().all(test),
                _ => !items.iter().any(test),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn check(filter: Value, context: &Value) -> bool {
        let node = parse_filter(&filter).unwrap();
        assert_eq!(serde_json::to_value(&node).unwrap(), filter);
        evaluate_filter(&node, context).unwrap()
    }

    #[test]
    fn paths_are_bounded_safe_identifiers() {
        let valid =
            |path: &str| validate_filter_raw(&json!({"op":"eq","path":path,"value":true})).is_ok();
        assert!(valid("_A.a-b_0"));
        assert!(valid("a.b.c.d.e.f.g.h"));
        let exact = [
            "a".repeat(64),
            "b".repeat(64),
            "c".repeat(64),
            "d".repeat(61),
        ]
        .join(".");
        assert!(valid(&exact));
        assert!(!valid(&format!("{exact}z")));
        assert!(!valid(&"a".repeat(65)));
        for path in [
            "",
            ".",
            "a..b",
            "9abc",
            "-a",
            "á",
            "a.0",
            "a[0]",
            "a.b.c.d.e.f.g.h.i",
            "__proto__.foo",
            "foo.constructor",
            "a.prototype.b",
        ] {
            assert!(!valid(path), "{path:?}");
        }
    }

    #[test]
    fn equality_and_membership_share_missing_and_number_rules() {
        for ctx in [json!({}), json!({"x":null}), json!({"x":{"y":null}})] {
            assert!(check(json!({"op":"eq","path":"x.y","value":null}), &ctx));
            assert!(!check(json!({"op":"neq","path":"x.y","value":null}), &ctx));
            assert!(check(
                json!({"op":"in","path":"x.y","values":[false,null]}),
                &ctx
            ));
            assert!(!check(
                json!({"op":"not_in","path":"x.y","values":[null]}),
                &ctx
            ));
            assert!(check(
                json!({"op":"exists","path":"x.y","value":false}),
                &ctx
            ));
        }
        let ctx = json!({"x":1.0,"y":false});
        assert!(check(json!({"op":"eq","path":"x","value":1}), &ctx));
        assert!(check(
            json!({"op":"not_in","path":"x","values":[true,"1"]}),
            &ctx
        ));
        assert!(check(json!({"op":"exists","path":"y","value":true}), &ctx));
    }

    #[test]
    fn integer_precision_survives_all_numeric_predicates() {
        for (greater, lesser) in [
            (json!(9007199254740993u64), json!(9007199254740992u64)),
            (json!(9007199254740993u64), json!(9007199254740992.0)),
            (json!(-9007199254740992.0), json!(-9007199254740993i64)),
            (json!(u64::MAX), json!(i64::MAX)),
            (json!(18446744073709551616.0), json!(u64::MAX)),
            (json!(1e100), json!(u64::MAX)),
            (json!(i64::MIN), json!(-1e100)),
            (json!(-1), json!(-1.25)),
            (json!(1.25), json!(1)),
            (json!(0), json!(-5e-324)),
        ] {
            for (actual, expected, gt) in [(&greater, &lesser, true), (&lesser, &greater, false)] {
                let ctx = json!({"x":actual});
                for (op, result) in [
                    ("eq", false),
                    ("neq", true),
                    ("gt", gt),
                    ("gte", gt),
                    ("lt", !gt),
                    ("lte", !gt),
                    ("in", false),
                    ("not_in", true),
                ] {
                    let filter = if matches!(op, "in" | "not_in") {
                        json!({"op":op,"path":"x","values":[expected]})
                    } else {
                        json!({"op":op,"path":"x","value":expected})
                    };
                    assert_eq!(check(filter, &ctx), result, "{actual} {op} {expected}");
                }
            }
        }
    }

    #[test]
    fn comparisons_require_numbers() {
        for (op, expected) in [("gt", false), ("gte", true), ("lt", false), ("lte", true)] {
            let node = json!({"op":op,"path":"x","value":2});
            assert_eq!(check(node.clone(), &json!({"x":2})), expected);
            assert!(!check(node.clone(), &json!({"x":"2"})));
            assert!(!check(node, &json!({})));
        }
    }

    #[test]
    fn nested_predicates_use_each_elements_context_and_exact_membership() {
        let ctx = json!({"orders":[{"items":[]},{"items":[{"tags":["pre-order","VIP"]}]}]});
        let mut node = json!({"op":"any","path":"orders","where":{
            "op":"any","path":"items","where":{"op":"contains","path":"tags","value":"vip","caseInsensitive":false}
        }});
        assert!(!check(node.clone(), &ctx));
        node["where"]["where"]["caseInsensitive"] = json!(true);
        assert!(check(node.clone(), &ctx));
        node["where"]["where"]["value"] = json!("order");
        assert!(!check(node, &ctx));
        for (op, value) in [
            ("contains", "fé"),
            ("starts_with", "ca"),
            ("ends_with", "É"),
        ] {
            let ctx = json!({"s":"CAFÉ"});
            assert!(check(
                json!({"op":op,"path":"s","value":value,"caseInsensitive":true}),
                &ctx
            ));
        }
        assert!(check(
            json!({"op":"contains","path":"s","value":"ord"}),
            &json!({"s":"order"})
        ));
    }

    #[test]
    fn quantifiers_fail_closed_on_missing_and_non_arrays() {
        for op in ["any", "all", "none"] {
            let node = json!({"op":op,"path":"items","where":{"op":"eq","path":"x","value":true}});
            for context in [
                json!({}),
                json!({"items":null}),
                json!({"items":{}}),
                json!({"items":"hello"}),
            ] {
                assert!(!check(node.clone(), &context));
            }
            assert_eq!(check(node, &json!({"items":[]})), op != "any");
        }
    }

    #[test]
    fn rejects_invalid_shapes_and_types() {
        for raw in [
            json!({"op":"unknown"}),
            json!({"op":"and","children":[]}),
            json!({"op":"or","children":vec![json!({"op":"eq","path":"x","value":1});33]}),
            json!({"op":"any","path":"x"}),
            json!({"op":"eq","path":"x"}),
            json!({"op":"eq","path":"x","value":[]}),
            json!({"op":"eq","path":"x","value":"a".repeat(513)}),
            json!({"op":"in","path":"x","values":[]}),
            json!({"op":"in","path":"x","values":[{}]}),
            json!({"op":"not_in","path":"x","values":vec![1;65]}),
            json!({"op":"gt","path":"x","value":"1"}),
            json!({"op":"exists","path":"x","value":1}),
            json!({"op":"contains","path":"x","value":"a","caseInsensitive":null}),
            json!({"op":"starts_with","path":"x","value":"😀".repeat(129)}),
        ] {
            assert!(validate_filter_raw(&raw).is_err(), "{raw}");
        }
    }

    #[test]
    fn rejects_extreme_depth_before_recursive_deserialization() {
        let mut node = json!({"op":"eq","path":"x","value":1});
        for _ in 0..10_000 {
            node = Value::Object(
                [("op".into(), json!("not")), ("child".into(), node)]
                    .into_iter()
                    .collect(),
            );
        }
        assert_eq!(validate_filter_raw(&node), Err(FilterError::Depth));
        // Drop the test input iteratively too.
        while let Some(child) = node.get_mut("child") {
            node = child.take();
        }
    }
}
