use std::collections::BTreeMap;

use flows_kernel::{
    canonical::{CANONICAL_MAX_DEPTH, canonicalize_json},
    expr::{eval_expr, parse_expr},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{DataError, validate_path_segments};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct TransformSpec {
    pub fields: BTreeMap<String, Value>,
    pub pick: Option<Vec<String>>,
    pub omit: Vec<String>,
    pub merge: Vec<Value>,
    pub rename: BTreeMap<String, String>,
}

fn validate_keys(value: &Value, depth: usize) -> Result<(), DataError> {
    if depth > CANONICAL_MAX_DEPTH {
        return Err(DataError::DepthLimitExceeded);
    }
    match value {
        Value::Array(items) => {
            for item in items {
                validate_keys(item, depth + 1)?;
            }
        }
        Value::Object(fields) => {
            for (name, value) in fields {
                validate_path_segments(name)?;
                validate_keys(value, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

fn template(value: &Value, ctx: &Value, depth: usize) -> Result<Value, DataError> {
    if depth > CANONICAL_MAX_DEPTH {
        return Err(DataError::DepthLimitExceeded);
    }
    match value {
        Value::Object(fields) => {
            if let Some(expr) = fields.get("$expr") {
                let source = expr
                    .as_str()
                    .filter(|_| fields.len() == 1)
                    .ok_or(DataError::InvalidTemplate)?;
                let output = eval_expr(&parse_expr(source)?, ctx)?;
                validate_keys(&output, depth)?;
                return Ok(output);
            }
            let mut object = Map::new();
            for (key, child) in fields {
                validate_path_segments(key)?;
                object.insert(key.clone(), template(child, ctx, depth + 1)?);
            }
            Ok(Value::Object(object))
        }
        Value::Array(items) => items
            .iter()
            .map(|item| template(item, ctx, depth + 1))
            .collect::<Result<_, _>>()
            .map(Value::Array),
        _ => Ok(value.clone()),
    }
}

fn assemble(input: &Value, ctx: &Value, spec: &TransformSpec) -> Result<Value, DataError> {
    let input_fields = input.as_object().ok_or(DataError::NotAnObject)?;
    validate_keys(input, 0)?;
    let mut output = if let Some(pick) = &spec.pick {
        let mut projected = Map::new();
        for key in pick {
            validate_path_segments(key)?;
            if let Some(value) = input_fields.get(key) {
                projected.insert(key.clone(), value.clone());
            }
        }
        projected
    } else {
        input_fields.clone()
    };
    for key in &spec.omit {
        validate_path_segments(key)?;
        output.remove(key);
    }
    for source in &spec.merge {
        let Value::Object(fields) = template(source, ctx, 0)? else {
            return Err(DataError::NotAnObject);
        };
        output.extend(fields);
    }
    for (key, value) in &spec.fields {
        validate_path_segments(key)?;
        output.insert(key.clone(), template(value, ctx, 1)?);
    }
    let mut moved = Map::new();
    for (from, to) in &spec.rename {
        validate_path_segments(from)?;
        validate_path_segments(to)?;
        if let Some(value) = output.remove(from)
            && moved.insert(to.clone(), value).is_some()
        {
            return Err(DataError::DuplicateKey);
        }
    }
    for (key, value) in moved {
        if output.insert(key, value).is_some() {
            return Err(DataError::DuplicateKey);
        }
    }
    Ok(Value::Object(output))
}

/// Pick and omit input fields, apply merges in order, set fields, then rename simultaneously.
pub fn transform(input: &Value, ctx: &Value, spec: &TransformSpec) -> Result<Value, DataError> {
    let output = assemble(input, ctx, spec)?;
    canonicalize_json(&output)?;
    Ok(output)
}

pub fn transform_canonical(
    input: &Value,
    ctx: &Value,
    spec: &TransformSpec,
) -> Result<String, DataError> {
    Ok(canonicalize_json(&assemble(input, ctx, spec)?)?)
}
