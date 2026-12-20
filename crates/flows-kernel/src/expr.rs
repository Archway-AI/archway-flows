//! The expression language has only literals, scoped reads and pure calls.
//! Parsing records all references, even in arguments coalesce may skip.

use std::collections::BTreeSet;

use serde_json::{Number, Value};
use thiserror::Error;

use crate::{canonical::CANONICAL_MAX_BYTES, filter::valid_segment, ir::valid_id};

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
    steps: BTreeSet<String>,
    trigger: bool,
    in_loop: bool,
}

#[derive(Debug, Clone, PartialEq)]
enum Term {
    Literal(Value),
    Path(Vec<String>),
    Concat(Vec<Term>),
    Coalesce(Vec<Term>),
    Unary(Unary, Box<Term>),
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Unary {
    Len,
    Lower,
    Upper,
    Str,
    Int,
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
    expr.references.steps.clone()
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
    let root = parser.term(1)?;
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

    fn term(&mut self, depth: usize) -> Result<Term, ExprError> {
        if depth > MAX_EXPR_DEPTH {
            return Err(ExprError::Limit("depth"));
        }
        self.nodes += 1;
        if self.nodes > MAX_EXPR_NODES {
            return Err(ExprError::Limit("node count"));
        }
        self.rest = self.rest.trim_start();
        if let Some(quote @ ('\'' | '"')) = self.rest.chars().next() {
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
            _ => return self.path(token),
        };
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
        let first = self.term(depth + 1)?;
        let term = match name {
            "concat" | "coalesce" => {
                let mut args = vec![first];
                while self.consume(',') {
                    args.push(self.term(depth + 1)?);
                }
                if name == "concat" {
                    Term::Concat(args)
                } else {
                    Term::Coalesce(args)
                }
            }
            _ => {
                let function = match name {
                    "len" => Unary::Len,
                    "lower" => Unary::Lower,
                    "upper" => Unary::Upper,
                    "str" => Unary::Str,
                    "int" => Unary::Int,
                    _ => return Err(ExprError::Syntax("unknown function")),
                };
                Term::Unary(function, Box::new(first))
            }
        };
        if !self.consume(')') {
            return Err(ExprError::Syntax("expected closing parenthesis"));
        }
        Ok(term)
    }

    fn path(&mut self, token: &str) -> Result<Term, ExprError> {
        let parts: Vec<_> = token.split('.').collect();
        if !parts.iter().all(|part| valid_segment(part)) {
            return Err(ExprError::Syntax("invalid or blocked path segment"));
        }
        match parts.as_slice() {
            ["trigger", ..] => self.references.trigger = true,
            ["steps", id, ..] if valid_id(id) => {
                self.references.steps.insert((*id).to_owned());
            }
            ["vars", _, ..] => {}
            ["loop", "item", ..] | ["loop", "index"] => self.references.in_loop = true,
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
                    let piece = stringify(arg.eval(ctx)?);
                    if piece.len() > CANONICAL_MAX_BYTES - output.len() {
                        return Err(ExprError::Limit("string output"));
                    }
                    output.push_str(&piece);
                }
                Ok(Value::String(output))
            }
            Self::Unary(function, arg) => function.apply(arg.eval(ctx)?),
        }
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
            Self::Str => Ok(Value::String(stringify(value))),
            Self::Int => integer(&value).map(Value::from).ok_or(ExprError::Argument(
                "int requires a whole number in i64 range or a boolean",
            )),
        }
    }
}

fn stringify(value: Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => s,
        Value::Number(n) if n.is_f64() => n.to_string().trim_end_matches(".0").to_owned(),
        other => other.to_string(),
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
            // Preserve all 64 bits of integer strings, including at the endpoints.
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
}
