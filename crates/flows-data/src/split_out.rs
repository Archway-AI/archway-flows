use std::io::{self, Write};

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

// Count escaped JSON bytes without allocating a second copy of the input.
struct ByteCount(usize);

impl Write for ByteCount {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() > MAX_SPLIT_OUT_BYTES - self.0 {
            return Err(io::ErrorKind::WriteZero.into());
        }
        self.0 += buf.len();
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn serialized_len(value: &(impl Serialize + ?Sized)) -> Result<usize, DataError> {
    let mut bytes = ByteCount(0);
    serde_json::to_writer(&mut bytes, value).map_err(|_| DataError::ByteLimitExceeded)?;
    Ok(bytes.0)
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
    let mut parent_bytes = 2; // Object braces.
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

    let mut bytes = 2 + items.len().saturating_sub(1); // Array brackets and commas.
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
                // The merged record already has braces. Add one comma for non-empty items.
                size - 2 + usize::from(!fields.is_empty())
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
