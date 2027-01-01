use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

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
const MAX_DECIMAL_SCALE: u8 = 18;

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
            Self::Float(f) => {
                let normalized = if f == 0.0 { 0.0 } else { f };
                Number::from_f64(normalized).ok_or(DataError::NonFiniteNumber)?
            }
        };
        Ok(Value::Number(number))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Decimal {
    mantissa: i128,
    scale: u8,
}

impl Decimal {
    const ZERO: Self = Self {
        mantissa: 0,
        scale: 0,
    };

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
            return Some(Self::ZERO);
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

    fn from_number(number: &Number) -> Option<Self> {
        if let Some(i) = number.as_i128() {
            return Some(Self {
                mantissa: i,
                scale: 0,
            });
        }
        if let Some(u) = number.as_u128() {
            return i128::try_from(u)
                .ok()
                .map(|mantissa| Self { mantissa, scale: 0 });
        }
        Self::parse_str(&number.to_string())
    }

    fn normalize(mut self) -> Self {
        if self.mantissa == 0 {
            return Self::ZERO;
        }
        while self.scale > 0 && self.mantissa % 10 == 0 {
            self.mantissa /= 10;
            self.scale -= 1;
        }
        self
    }

    fn checked_add(self, other: Self) -> Option<Self> {
        let scale = self.scale.max(other.scale);
        let a = self
            .mantissa
            .checked_mul(10_i128.checked_pow(u32::from(scale - self.scale))?)?;
        let b = other
            .mantissa
            .checked_mul(10_i128.checked_pow(u32::from(scale - other.scale))?)?;
        Some(
            Self {
                mantissa: a.checked_add(b)?,
                scale,
            }
            .normalize(),
        )
    }

    fn to_sum_result(self) -> Result<SumResult, DataError> {
        let d = self.normalize();
        if d.scale == 0 {
            return Ok(SumResult::Integer(d.mantissa));
        }
        let f = d.to_f64()?;
        Ok(SumResult::Float(f))
    }

    fn to_f64(self) -> Result<f64, DataError> {
        let d = self.normalize();
        if d.scale == 0 {
            let f = d.mantissa as f64;
            return if f.is_finite() {
                Ok(f)
            } else {
                Err(DataError::NonFiniteNumber)
            };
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
        let f: f64 = formatted.parse().map_err(|_| DataError::NonFiniteNumber)?;
        if !f.is_finite() {
            return Err(DataError::NonFiniteNumber);
        }
        Ok(if f == 0.0 { 0.0 } else { f })
    }
}

fn parse_numeric_str_as_number(raw: &str) -> Option<Number> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(d) = Decimal::parse_str(trimmed) {
        if d.scale == 0 {
            if let Ok(i) = i64::try_from(d.mantissa) {
                return Some(Number::from(i));
            }
            if let Ok(u) = u64::try_from(d.mantissa) {
                return Some(Number::from(u));
            }
        }
        let f = d.to_f64().ok()?;
        return Number::from_f64(f);
    }
    let f: f64 = trimmed.parse().ok()?;
    if !f.is_finite() {
        return None;
    }
    Number::from_f64(if f == 0.0 { 0.0 } else { f })
}

fn parse_numeric_value(value: &Value) -> Result<(Option<Decimal>, Option<i128>, f64), DataError> {
    match value {
        Value::Number(number) => {
            let dec = Decimal::from_number(number);
            let integer = number.as_i128().or_else(|| {
                let f = number.as_f64()?;
                let limit = -(i128::MIN as f64);
                (f.fract() == 0.0 && (-limit..limit).contains(&f)).then_some(f as i128)
            });
            let f = number.as_f64().ok_or(DataError::NonFiniteNumber)?;
            Ok((dec, integer, f))
        }
        Value::String(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err(DataError::NotANumber);
            }
            if let Some(dec) = Decimal::parse_str(trimmed) {
                let integer = (dec.scale == 0).then_some(dec.mantissa);
                let f = dec.to_f64()?;
                return Ok((Some(dec), integer, f));
            }
            let f: f64 = trimmed.parse().map_err(|_| DataError::NotANumber)?;
            if !f.is_finite() {
                return Err(DataError::NotANumber);
            }
            Ok((None, None, f))
        }
        _ => Err(DataError::NotANumber),
    }
}

fn order_independent_float_sum(integers: i128, mut floats: Vec<f64>) -> Result<f64, DataError> {
    floats.sort_unstable_by(|a, b| a.abs().total_cmp(&b.abs()).then_with(|| a.total_cmp(b)));
    let total = integers as f64 + floats.iter().sum::<f64>();
    if !total.is_finite() {
        return Err(DataError::NonFiniteNumber);
    }
    Ok(if total == 0.0 { 0.0 } else { total })
}

pub fn sum(items: &[Value], field: Option<&str>) -> Result<SumResult, DataError> {
    let mut exact = Some(Decimal::ZERO);
    let mut integers = 0i128;
    let mut integers_overflowed = false;
    let mut floats = Vec::new();
    for value in values(items, field)?.filter(|value| !value.is_null()) {
        let (dec, integer, f) = parse_numeric_value(value)?;
        exact = match (exact, dec) {
            (Some(acc), Some(d)) => acc.checked_add(d),
            _ => None,
        };
        if let Some(n) = integer {
            match integers.checked_add(n) {
                Some(next) => integers = next,
                None => integers_overflowed = true,
            }
        } else {
            floats.push(f);
        }
    }
    if let Some(d) = exact {
        return d.to_sum_result();
    }
    if floats.is_empty() {
        if integers_overflowed {
            return Err(DataError::NumericOverflow);
        }
        return Ok(SumResult::Integer(integers));
    }
    if integers_overflowed {
        return Err(DataError::NumericOverflow);
    }
    Ok(SumResult::Float(order_independent_float_sum(
        integers, floats,
    )?))
}

fn sum_legacy(items: &[Value], field: Option<&str>) -> Result<SumResult, DataError> {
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

fn compare_aggregate_values(left: &Value, right: &Value) -> Ordering {
    let left_num = match left {
        Value::Number(_) => Some((left.clone(), false)),
        Value::String(s) => parse_numeric_str_as_number(s).map(|n| (Value::Number(n), true)),
        _ => None,
    };
    let right_num = match right {
        Value::Number(_) => Some((right.clone(), false)),
        Value::String(s) => parse_numeric_str_as_number(s).map(|n| (Value::Number(n), true)),
        _ => None,
    };
    match (left_num, right_num) {
        (Some((ln, l_str)), Some((rn, r_str))) => compare_json_values(&ln, &rn)
            .then_with(|| l_str.cmp(&r_str))
            .then_with(|| compare_json_values(left, right)),
        (Some(_), None) => {
            // Numeric strings rank in the numeric tier ahead of non-numeric strings.
            compare_json_values(&Value::Number(Number::from(0)), right)
        }
        (None, Some(_)) => compare_json_values(left, &Value::Number(Number::from(0))),
        (None, None) => compare_json_values(left, right),
    }
}

pub fn min(items: &[Value], field: Option<&str>) -> Result<Option<Value>, DataError> {
    Ok(values(items, field)?
        .filter(|value| !value.is_null())
        .min_by(|a, b| compare_aggregate_values(a, b))
        .cloned())
}

pub fn max(items: &[Value], field: Option<&str>) -> Result<Option<Value>, DataError> {
    Ok(values(items, field)?
        .filter(|value| !value.is_null())
        .max_by(|a, b| compare_aggregate_values(a, b))
        .cloned())
}

fn min_legacy(items: &[Value], field: Option<&str>) -> Result<Option<Value>, DataError> {
    Ok(values(items, field)?
        .filter(|value| !value.is_null())
        .min_by(|a, b| compare_json_values(a, b))
        .cloned())
}

fn max_legacy(items: &[Value], field: Option<&str>) -> Result<Option<Value>, DataError> {
    Ok(values(items, field)?
        .filter(|value| !value.is_null())
        .max_by(|a, b| compare_json_values(a, b))
        .cloned())
}

pub fn avg(items: &[Value], field: Option<&str>) -> Result<Option<Value>, DataError> {
    let mut exact = Some(Decimal::ZERO);
    let mut integers = 0i128;
    let mut integers_overflowed = false;
    let mut floats = Vec::new();
    let mut n_items = 0u64;
    for value in values(items, field)?.filter(|value| !value.is_null()) {
        let (dec, integer, f) = parse_numeric_value(value)?;
        n_items += 1;
        exact = match (exact, dec) {
            (Some(acc), Some(d)) => acc.checked_add(d),
            _ => None,
        };
        if let Some(n) = integer {
            match integers.checked_add(n) {
                Some(next) => integers = next,
                None => integers_overflowed = true,
            }
        } else {
            floats.push(f);
        }
    }
    if n_items == 0 {
        return Ok(None);
    }
    let divisor = i128::from(n_items);
    if let Some(acc) = exact {
        if acc.mantissa % divisor == 0 {
            let exact_avg = Decimal {
                mantissa: acc.mantissa / divisor,
                scale: acc.scale,
            }
            .to_sum_result()?;
            return exact_avg.to_json().map(Some);
        }
        for extra in 1..=(MAX_DECIMAL_SCALE.saturating_sub(acc.scale).min(12)) {
            if let Some(factor) = 10_i128.checked_pow(u32::from(extra))
                && let Some(scaled) = acc.mantissa.checked_mul(factor)
                && scaled % divisor == 0
            {
                let exact_avg = Decimal {
                    mantissa: scaled / divisor,
                    scale: acc.scale + extra,
                }
                .to_sum_result()?;
                return exact_avg.to_json().map(Some);
            }
        }
        let total = acc.to_f64()?;
        let mean = total / (n_items as f64);
        return SumResult::Float(mean).to_json().map(Some);
    }
    if integers_overflowed {
        return Err(DataError::NumericOverflow);
    }
    let total = if floats.is_empty() {
        integers as f64
    } else {
        order_independent_float_sum(integers, floats)?
    };
    let mean = total / (n_items as f64);
    SumResult::Float(mean).to_json().map(Some)
}

pub fn first(items: &[Value], field: Option<&str>) -> Result<Option<Value>, DataError> {
    Ok(values(items, field)?
        .find(|value| !value.is_null())
        .cloned())
}

pub fn last(items: &[Value], field: Option<&str>) -> Result<Option<Value>, DataError> {
    let mut found = None;
    for value in values(items, field)? {
        if !value.is_null() {
            found = Some(value);
        }
    }
    Ok(found.cloned())
}

pub fn count_distinct(items: &[Value], field: Option<&str>) -> Result<u64, DataError> {
    validate_item_count(items)?;
    let mut seen = BTreeSet::new();
    for value in values(items, field)?.filter(|value| !value.is_null()) {
        seen.insert(canonicalize_json(value)?);
    }
    u64::try_from(seen.len()).map_err(|_| DataError::NumericOverflow)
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
    Avg {
        field: Option<String>,
    },
    Min {
        field: Option<String>,
    },
    Max {
        field: Option<String>,
    },
    First {
        field: Option<String>,
    },
    Last {
        field: Option<String>,
    },
    CountDistinct {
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
    aggregate_validated(items, spec, false)
}

/// Replay-compatible legacy aggregate semantics used before `flows-data-shaping-v2`.
pub fn aggregate_legacy(items: &[Value], spec: &AggregateSpec) -> Result<Value, DataError> {
    validate_item_count(items)?;
    validate_grouping(spec, 0)?;
    aggregate_validated(items, spec, true)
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

fn aggregate_validated(
    items: &[Value],
    spec: &AggregateSpec,
    legacy: bool,
) -> Result<Value, DataError> {
    match spec {
        AggregateSpec::Count { field } => Ok(Value::from(count(items, field.as_deref())?)),
        AggregateSpec::Sum { field } => {
            if legacy {
                sum_legacy(items, field.as_deref())?.to_json()
            } else {
                sum(items, field.as_deref())?.to_json()
            }
        }
        AggregateSpec::Avg { field } => Ok(avg(items, field.as_deref())?.unwrap_or(Value::Null)),
        AggregateSpec::Min { field } => {
            let v = if legacy {
                min_legacy(items, field.as_deref())?
            } else {
                min(items, field.as_deref())?
            };
            Ok(v.unwrap_or(Value::Null))
        }
        AggregateSpec::Max { field } => {
            let v = if legacy {
                max_legacy(items, field.as_deref())?
            } else {
                max(items, field.as_deref())?
            };
            Ok(v.unwrap_or(Value::Null))
        }
        AggregateSpec::First { field } => {
            Ok(first(items, field.as_deref())?.unwrap_or(Value::Null))
        }
        AggregateSpec::Last { field } => Ok(last(items, field.as_deref())?.unwrap_or(Value::Null)),
        AggregateSpec::CountDistinct { field } => {
            Ok(Value::from(count_distinct(items, field.as_deref())?))
        }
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
                        row.insert(name.clone(), aggregate_validated(&group, sub_spec, legacy)?);
                    }
                    Value::Object(row)
                };
                output.insert(key, value);
            }
            Ok(Value::Object(output))
        }
    }
}
