use std::collections::BTreeMap;

use flows_kernel::canonical::{MAX_SAFE_INTEGER, canonicalize_json};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};

use crate::{
    DataError,
    error::{lookup, validate_data_key, validate_item_count},
    sort::compare_json_values,
    split_out::MAX_ITEMS,
    validate_path_segments,
};

const MAX_GROUP_BY_DEPTH: usize = 4;

fn values<'a>(
    items: &'a [Value],
    field: Option<&'a str>,
) -> Result<impl Iterator<Item = &'a Value>, DataError> {
    if let Some(field) = field {
        validate_path_segments(field)?;
    }
    Ok(items.iter().map(move |item| match field {
        Some(path) => lookup(item, path).unwrap_or(&Value::Null),
        None => item,
    }))
}

pub fn count(items: &[Value], field: Option<&str>) -> Result<u64, DataError> {
    let count = match field {
        None => items.len(),
        Some(_) => values(items, field)?
            .filter(|value| !value.is_null())
            .count(),
    };
    u64::try_from(count).map_err(|_| DataError::NumericOverflow)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum SumResult {
    Integer(i128),
    Float(f64),
}

impl SumResult {
    pub fn to_json(&self) -> Result<Value, DataError> {
        let number = match *self {
            Self::Integer(n) if n.unsigned_abs() > MAX_SAFE_INTEGER as u128 => {
                return Err(DataError::NumericOverflow);
            }
            Self::Integer(n) => Number::from(n as i64),
            Self::Float(f) if f.is_finite() && f.abs() > MAX_SAFE_INTEGER as f64 => {
                return Err(DataError::NumericOverflow);
            }
            Self::Float(f) => Number::from_f64(f).ok_or(DataError::NonFiniteNumber)?,
        };
        Ok(Value::Number(number))
    }
}

fn order_independent_float_sum(integers: i128, mut floats: Vec<f64>) -> Result<f64, DataError> {
    floats.sort_unstable_by(|a, b| a.abs().total_cmp(&b.abs()).then_with(|| a.total_cmp(b)));
    let total = integers as f64 + floats.iter().sum::<f64>();
    if !total.is_finite() {
        return Err(DataError::NonFiniteNumber);
    }
    Ok(total)
}

pub fn sum(items: &[Value], field: Option<&str>) -> Result<SumResult, DataError> {
    let mut integers = 0i128;
    let mut floats = Vec::new();
    for value in values(items, field)?.filter(|value| !value.is_null()) {
        let number = value.as_number().ok_or(DataError::NotANumber)?;
        let integer = number.as_i128().or_else(|| {
            let f = number.as_f64()?;
            let limit = -(i128::MIN as f64);
            (f.fract() == 0.0 && (-limit..limit).contains(&f)).then_some(f as i128)
        });
        if let Some(n) = integer {
            integers = integers.checked_add(n).ok_or(DataError::NumericOverflow)?;
        } else {
            floats.push(number.as_f64().ok_or(DataError::NonFiniteNumber)?);
        }
    }
    if floats.is_empty() {
        return Ok(SumResult::Integer(integers));
    }
    Ok(SumResult::Float(order_independent_float_sum(
        integers, floats,
    )?))
}

pub fn min(items: &[Value], field: Option<&str>) -> Result<Option<Value>, DataError> {
    Ok(values(items, field)?
        .filter(|value| !value.is_null())
        .min_by(|a, b| compare_json_values(a, b))
        .cloned())
}

pub fn max(items: &[Value], field: Option<&str>) -> Result<Option<Value>, DataError> {
    Ok(values(items, field)?
        .filter(|value| !value.is_null())
        .max_by(|a, b| compare_json_values(a, b))
        .cloned())
}

pub fn collect(
    items: &[Value],
    field: Option<&str>,
    skip_nulls: bool,
) -> Result<Vec<Value>, DataError> {
    if !skip_nulls && items.len() > MAX_ITEMS {
        return Err(DataError::ItemLimitExceeded);
    }
    let mut output = Vec::new();
    for value in values(items, field)?.filter(|v| !skip_nulls || !v.is_null()) {
        if output.len() == MAX_ITEMS {
            return Err(DataError::ItemLimitExceeded);
        }
        output.push(value.clone());
    }
    Ok(output)
}

pub fn group_by(items: &[Value], field: &str) -> Result<BTreeMap<String, Vec<Value>>, DataError> {
    validate_item_count(items)?;
    validate_path_segments(field)?;
    let mut groups: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    for item in items {
        let key = lookup(item, field).ok_or(DataError::MissingPath)?;
        let name = match key {
            Value::String(s) => {
                validate_data_key(s)?;
                s.clone()
            }
            _ => canonicalize_json(key)?,
        };
        let group = groups.entry(name).or_default();
        if let Some(first) = group.first()
            && lookup(first, field).is_some_and(Value::is_string) != key.is_string()
        {
            return Err(DataError::DuplicateKey);
        }
        group.push(item.clone());
    }
    Ok(groups)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AggregateSpec {
    Count {
        field: Option<String>,
    },
    Sum {
        field: Option<String>,
    },
    Min {
        field: Option<String>,
    },
    Max {
        field: Option<String>,
    },
    Collect {
        field: Option<String>,
        #[serde(default)]
        skip_nulls: bool,
    },
    GroupBy {
        field: String,
        #[serde(default)]
        aggregations: BTreeMap<String, AggregateSpec>,
    },
}

pub fn aggregate(items: &[Value], spec: &AggregateSpec) -> Result<Value, DataError> {
    validate_item_count(items)?;
    validate_grouping(spec, 0)?;
    aggregate_validated(items, spec)
}

fn validate_grouping(spec: &AggregateSpec, depth: usize) -> Result<(), DataError> {
    if let AggregateSpec::GroupBy { aggregations, .. } = spec {
        if depth >= MAX_GROUP_BY_DEPTH {
            return Err(DataError::NestingTooDeep);
        }
        for (name, child) in aggregations {
            validate_data_key(name)?;
            validate_grouping(child, depth + 1)?;
        }
    }
    Ok(())
}

fn aggregate_validated(items: &[Value], spec: &AggregateSpec) -> Result<Value, DataError> {
    match spec {
        AggregateSpec::Count { field } => Ok(Value::from(count(items, field.as_deref())?)),
        AggregateSpec::Sum { field } => sum(items, field.as_deref())?.to_json(),
        AggregateSpec::Min { field } => Ok(min(items, field.as_deref())?.unwrap_or(Value::Null)),
        AggregateSpec::Max { field } => Ok(max(items, field.as_deref())?.unwrap_or(Value::Null)),
        AggregateSpec::Collect { field, skip_nulls } => {
            Ok(Value::Array(collect(items, field.as_deref(), *skip_nulls)?))
        }
        AggregateSpec::GroupBy {
            field,
            aggregations,
        } => {
            let mut output = Map::new();
            for (key, group) in group_by(items, field)? {
                let value = if aggregations.is_empty() {
                    Value::Array(group)
                } else {
                    let mut row = Map::new();
                    for (name, sub_spec) in aggregations {
                        row.insert(name.clone(), aggregate_validated(&group, sub_spec)?);
                    }
                    Value::Object(row)
                };
                output.insert(key, value);
            }
            Ok(Value::Object(output))
        }
    }
}
