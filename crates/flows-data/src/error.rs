use flows_kernel::{
    canonical::{CANONICAL_MAX_DEPTH, CanonicalError},
    expr::ExprError,
};
use serde_json::Value;
use thiserror::Error;

use crate::MAX_ITEMS;

const MAX_DATA_KEY_BYTES: usize = 1024;

#[derive(Debug, Error)]
pub enum DataError {
    #[error("invalid organization ID")]
    InvalidOrgId,
    #[error("invalid data key or path segment")]
    InvalidPath,
    #[error("required field is missing")]
    MissingPath,
    #[error("expected an array")]
    NotAnArray,
    #[error("expected an object")]
    NotAnObject,
    #[error("expected a number")]
    NotANumber,
    #[error("invalid expression template")]
    InvalidTemplate,
    #[error("nesting depth limit exceeded")]
    DepthLimitExceeded,
    #[error("item limit exceeded")]
    ItemLimitExceeded,
    #[error("split output byte limit exceeded")]
    ByteLimitExceeded,
    #[error("group-by nesting limit exceeded")]
    NestingTooDeep,
    #[error("numeric overflow")]
    NumericOverflow,
    #[error("expected a finite number")]
    NonFiniteNumber,
    #[error("duplicate key")]
    DuplicateKey,
    #[error(transparent)]
    Canonical(#[from] CanonicalError),
    #[error(transparent)]
    Expr(#[from] ExprError),
    #[error("cross-organization access denied")]
    CrossOrgAccess,
    #[error("blob not found")]
    BlobNotFound,
    #[error("blob length or SHA-256 mismatch")]
    IntegrityMismatch,
    #[error("invalid blob reference")]
    InvalidBlobRef,
    #[error("invalid state key or namespace")]
    InvalidKey,
    #[error("invalid time to live")]
    InvalidTtl,
    #[error("storage backend unavailable")]
    BackendUnavailable,
    #[error("storage I/O failed")]
    Io(#[from] std::io::Error),
    #[error("JSON encoding or decoding failed")]
    Json(#[from] serde_json::Error),
}

pub fn validate_org_id(org_id: &str) -> Result<(), DataError> {
    if !(1..=128).contains(&org_id.len())
        || !org_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(DataError::InvalidOrgId);
    }
    Ok(())
}

pub(crate) fn validate_item_count(items: &[Value]) -> Result<(), DataError> {
    if items.len() > MAX_ITEMS {
        return Err(DataError::ItemLimitExceeded);
    }
    Ok(())
}

pub(crate) fn validate_data_key(key: &str) -> Result<(), DataError> {
    if key.len() > MAX_DATA_KEY_BYTES || matches!(key, "__proto__" | "constructor" | "prototype") {
        return Err(DataError::InvalidPath);
    }
    Ok(())
}

pub(crate) fn validate_data_keys(value: &Value, depth: usize) -> Result<(), DataError> {
    if depth > CANONICAL_MAX_DEPTH {
        return Err(DataError::DepthLimitExceeded);
    }
    match value {
        Value::Array(items) => {
            for item in items {
                validate_data_keys(item, depth + 1)?;
            }
        }
        Value::Object(fields) => {
            for (name, value) in fields {
                validate_data_key(name)?;
                validate_data_keys(value, depth + 1)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub fn validate_path_segments(path: &str) -> Result<(), DataError> {
    for segment in path.split('.') {
        if segment.is_empty() {
            return Err(DataError::InvalidPath);
        }
        validate_data_key(segment)?;
    }
    Ok(())
}

pub(crate) fn lookup<'a>(input: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(input, |node, key| node.get(key))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn org_id_matches_sql_constraint() {
        for id in ["A-z_09", &"a".repeat(128)] {
            assert!(validate_org_id(id).is_ok());
        }
        for id in ["", ".", "..", "x/y", "猫", "a\n", &"a".repeat(129)] {
            assert!(matches!(validate_org_id(id), Err(DataError::InvalidOrgId)));
        }
    }

    #[test]
    fn rejects_unsafe_segments_at_every_position() {
        for key in ["", "__proto__", "constructor", "prototype"] {
            for path in [
                key.to_owned(),
                format!("a.{key}"),
                format!("{key}.b"),
                format!("a.{key}.b"),
            ] {
                assert!(matches!(
                    validate_path_segments(&path),
                    Err(DataError::InvalidPath)
                ));
            }
        }
        assert!(validate_path_segments("trigger.properties.line_items").is_ok());
    }
}
