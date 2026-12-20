use std::cmp::Ordering;

use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};

use crate::{
    DataError,
    error::{lookup, validate_item_count},
    validate_path_segments,
};

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SortDirection {
    #[default]
    Asc,
    Desc,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct SortKey {
    pub field: Option<String>,
    pub direction: SortDirection,
}

fn compare_integer_float(integer: i128, float: f64) -> Ordering {
    // Saturation of the truncated float lies outside the JSON i64/u64 range.
    integer.cmp(&(float as i128)).then_with(|| {
        if float.fract() < 0.0 {
            Ordering::Greater
        } else if float.fract() > 0.0 {
            Ordering::Less
        } else {
            Ordering::Equal
        }
    })
}

fn compare_numbers(a: &Number, b: &Number) -> Ordering {
    match (a.as_i128(), b.as_i128()) {
        (Some(x), Some(y)) => x.cmp(&y),
        (Some(x), None) => compare_integer_float(x, b.as_f64().expect("finite JSON float")),
        (None, Some(y)) => {
            compare_integer_float(y, a.as_f64().expect("finite JSON float")).reverse()
        }
        (None, None) => a
            .as_f64()
            .partial_cmp(&b.as_f64())
            .unwrap_or(Ordering::Equal),
    }
}

fn rank(value: &Value) -> u8 {
    match value {
        Value::Bool(_) => 0,
        Value::Number(_) => 1,
        Value::String(_) => 2,
        Value::Array(_) => 3,
        Value::Object(_) => 4,
        Value::Null => 5,
    }
}

pub fn compare_json_values(a: &Value, b: &Value) -> Ordering {
    match (a, b) {
        (Value::Bool(a), Value::Bool(b)) => a.cmp(b),
        (Value::Number(a), Value::Number(b)) => compare_numbers(a, b),
        (Value::String(a), Value::String(b)) => a.cmp(b),
        (Value::Array(a), Value::Array(b)) => a
            .iter()
            .zip(b)
            .map(|(x, y)| compare_json_values(x, y))
            .find(|order| !order.is_eq())
            .unwrap_or_else(|| a.len().cmp(&b.len())),
        (Value::Object(a), Value::Object(b)) => {
            let mut left: Vec<_> = a.iter().collect();
            let mut right: Vec<_> = b.iter().collect();
            left.sort_unstable_by_key(|(k, _)| *k);
            right.sort_unstable_by_key(|(k, _)| *k);
            for ((key_a, x), (key_b, y)) in left.into_iter().zip(right) {
                let order = key_a.cmp(key_b).then_with(|| compare_json_values(x, y));
                if !order.is_eq() {
                    return order;
                }
            }
            a.len().cmp(&b.len())
        }
        _ => rank(a).cmp(&rank(b)),
    }
}

pub fn compare_with_nulls_last(a: &Value, b: &Value, direction: SortDirection) -> Ordering {
    if direction == SortDirection::Desc && !a.is_null() && !b.is_null() {
        compare_json_values(b, a)
    } else {
        compare_json_values(a, b)
    }
}

pub fn sort_items(items: &[Value], keys: &[SortKey]) -> Result<Vec<Value>, DataError> {
    validate_item_count(items)?;
    for field in keys.iter().filter_map(|key| key.field.as_deref()) {
        validate_path_segments(field)?;
    }
    let mut sorted = items.to_vec();
    if keys.is_empty() {
        sorted.sort_by(compare_json_values);
    } else {
        sorted.sort_by(|a, b| {
            for key in keys {
                let (x, y) = match &key.field {
                    Some(field) => (
                        lookup(a, field).unwrap_or(&Value::Null),
                        lookup(b, field).unwrap_or(&Value::Null),
                    ),
                    None => (a, b),
                };
                let order = compare_with_nulls_last(x, y, key.direction);
                if !order.is_eq() {
                    return order;
                }
            }
            Ordering::Equal
        });
    }
    Ok(sorted)
}

pub fn limit_items(
    items: &[Value],
    offset: usize,
    limit: Option<usize>,
) -> Result<Vec<Value>, DataError> {
    validate_item_count(items)?;
    Ok(items
        .iter()
        .skip(offset)
        .take(limit.unwrap_or(usize::MAX))
        .cloned()
        .collect())
}
