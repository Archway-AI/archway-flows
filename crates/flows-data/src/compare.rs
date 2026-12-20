use std::collections::BTreeMap;

use flows_kernel::canonical::canonicalize_json;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    DataError,
    error::{lookup, validate_item_count},
    validate_path_segments,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChangedRecord {
    pub key: Value,
    pub before: Value,
    pub after: Value,
}

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct DatasetDiff {
    pub only_in_a: Vec<Value>,
    pub only_in_b: Vec<Value>,
    pub same: Vec<Value>,
    pub changed: Vec<ChangedRecord>,
}

fn index<'a>(
    rows: &'a [Value],
    field: &str,
) -> Result<BTreeMap<String, (&'a Value, &'a Value)>, DataError> {
    let mut by_key = BTreeMap::new();
    for row in rows {
        let key = lookup(row, field)
            .filter(|k| !k.is_null())
            .ok_or(DataError::MissingPath)?;
        if by_key.insert(canonicalize_json(key)?, (key, row)).is_some() {
            return Err(DataError::DuplicateKey);
        }
    }
    Ok(by_key)
}

pub fn compare_datasets(
    a: &[Value],
    b: &[Value],
    key_field: &str,
) -> Result<DatasetDiff, DataError> {
    validate_item_count(a)?;
    validate_item_count(b)?;
    validate_path_segments(key_field)?;
    let left = index(a, key_field)?;
    let mut right = index(b, key_field)?;
    let mut diff = DatasetDiff::default();
    for (id, (key, before)) in left {
        let Some((_, after)) = right.remove(&id) else {
            diff.only_in_a.push(before.clone());
            continue;
        };
        if canonicalize_json(before)? == canonicalize_json(after)? {
            diff.same.push(before.clone());
        } else {
            diff.changed.push(ChangedRecord {
                key: key.clone(),
                before: before.clone(),
                after: after.clone(),
            });
        }
    }
    diff.only_in_b = right.into_values().map(|(_, row)| row.clone()).collect();
    Ok(diff)
}
