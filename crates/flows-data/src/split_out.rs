use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{DataError, error::lookup, validate_path_segments};

pub const MAX_ITEMS: usize = 10_000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SplitOutSpec {
    pub path: String,
    #[serde(default)]
    pub include_parent_fields: Vec<String>,
    pub max_items: Option<usize>,
}

/// Parent paths are relative to the input and project to their leaf names.
pub fn split_out(input: &Value, spec: &SplitOutSpec) -> Result<Vec<Value>, DataError> {
    let cap = spec.max_items.unwrap_or(MAX_ITEMS);
    if cap > MAX_ITEMS {
        return Err(DataError::ItemLimitExceeded);
    }
    validate_path_segments(&spec.path)?;
    let items = lookup(input, &spec.path)
        .ok_or(DataError::MissingPath)?
        .as_array()
        .ok_or(DataError::NotAnArray)?;
    if items.len() > cap {
        return Err(DataError::ItemLimitExceeded);
    }
    if spec.include_parent_fields.is_empty() {
        return Ok(items.clone());
    }
    let mut parent = Map::new();
    for path in &spec.include_parent_fields {
        validate_path_segments(path)?;
        let name = path
            .rsplit_once('.')
            .map_or(path.as_str(), |(_, name)| name);
        let value = lookup(input, path).ok_or(DataError::MissingPath)?;
        if parent.insert(name.to_owned(), value.clone()).is_some() {
            return Err(DataError::DuplicateKey);
        }
    }
    let mut output = Vec::with_capacity(items.len());
    for item in items {
        let mut record = parent.clone();
        if let Value::Object(fields) = item {
            record.extend(fields.clone());
        } else {
            record.insert("item".to_owned(), item.clone());
        }
        output.push(Value::Object(record));
    }
    Ok(output)
}
