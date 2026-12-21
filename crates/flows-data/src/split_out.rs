use std::io;

use flows_kernel::canonical::CANONICAL_MAX_BYTES;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{
    DataError,
    error::{lookup, validate_data_keys},
    validate_path_segments,
};

pub const MAX_ITEMS: usize = 10_000;
pub const MAX_SPLIT_OUT_BYTES: usize = CANONICAL_MAX_BYTES;
const JSON_OBJECT_BRACES_BYTES: usize = 2;
const JSON_ARRAY_BRACKETS_BYTES: usize = 2;

struct LimitedByteCounter {
    count: usize,
    limit: usize,
}

impl io::Write for LimitedByteCounter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.count = self.count.saturating_add(bytes.len());
        if self.count > self.limit {
            return Err(io::ErrorKind::WriteZero.into());
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Exact escaped JSON size, or None as soon as serialization exceeds the limit.
pub fn bounded_json_size(
    value: &(impl Serialize + ?Sized),
    limit: usize,
) -> Result<Option<usize>, DataError> {
    let mut counter = LimitedByteCounter { count: 0, limit };
    match serde_json::to_writer(&mut counter, value) {
        Ok(()) => Ok(Some(counter.count)),
        Err(_) if counter.count > limit => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn serialized_len(value: &(impl Serialize + ?Sized)) -> Result<usize, DataError> {
    bounded_json_size(value, MAX_SPLIT_OUT_BYTES)?.ok_or(DataError::ByteLimitExceeded)
}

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
    let mut parent = Map::new();
    let mut parent_bytes = JSON_OBJECT_BRACES_BYTES;
    for path in &spec.include_parent_fields {
        validate_path_segments(path)?;
        let name = path
            .rsplit_once('.')
            .map_or(path.as_str(), |(_, name)| name);
        let value = lookup(input, path).ok_or(DataError::MissingPath)?;
        if parent.contains_key(name) {
            return Err(DataError::DuplicateKey);
        }
        validate_data_keys(value, 1)?;
        parent_bytes +=
            usize::from(!parent.is_empty()) + serialized_len(name)? + 1 + serialized_len(value)?;
        if parent_bytes.saturating_mul(items.len().max(1)) > MAX_SPLIT_OUT_BYTES {
            return Err(DataError::ByteLimitExceeded);
        }
        parent.insert(name.to_owned(), value.clone());
    }

    let mut bytes = JSON_ARRAY_BRACKETS_BYTES + items.len().saturating_sub(1);
    if !parent.is_empty() {
        bytes += parent_bytes * items.len();
    }
    let mut output = Vec::with_capacity(items.len());
    for item in items {
        let wrapped = !parent.is_empty() && !item.is_object();
        validate_data_keys(item, usize::from(wrapped))?;
        let size = serialized_len(item)?;
        bytes += match item {
            _ if parent.is_empty() => size,
            Value::Object(fields) => {
                if fields.keys().any(|key| parent.contains_key(key)) {
                    return Err(DataError::DuplicateKey);
                }
                size - JSON_OBJECT_BRACES_BYTES + usize::from(!fields.is_empty())
            }
            _ => {
                if parent.contains_key("item") {
                    return Err(DataError::DuplicateKey);
                }
                size + br#","item":"#.len()
            }
        };
        if bytes > MAX_SPLIT_OUT_BYTES {
            return Err(DataError::ByteLimitExceeded);
        }
        if parent.is_empty() {
            output.push(item.clone());
            continue;
        }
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
