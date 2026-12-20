use crate::SandboxError;
use flows_kernel::{canonical::canonicalize_json, validate::secrets};
use serde_json::Value;

pub(crate) fn parse_output(bytes: &[u8]) -> Result<Value, SandboxError> {
    let text = std::str::from_utf8(bytes).map_err(|_| SandboxError::InvalidOutputJson)?;
    let value = serde_json::from_str(text).map_err(|_| SandboxError::InvalidOutputJson)?;
    validate_output(&value)?;
    Ok(value)
}

/// Apply the same policy to embedded constants and live guest output.
pub(crate) fn validate_output(value: &Value) -> Result<(), SandboxError> {
    canonicalize_json(value).map_err(|_| SandboxError::InvalidOutputJson)?;

    // The kernel treats references and expressions specially. Still scan every
    // key and string in them, and give unsafe keys precedence over secrets.
    let mut pending = vec![value];
    let mut secret = false;
    while let Some(item) = pending.pop() {
        match item {
            Value::Array(items) => pending.extend(items),
            Value::Object(map) => {
                for (key, child) in map {
                    if matches!(key.as_str(), "__proto__" | "constructor" | "prototype") {
                        return Err(SandboxError::UnsafeOutputKey);
                    }
                    secret |= key == "$secretRef" || secrets::contains_secret(key);
                    pending.push(child);
                }
            }
            Value::String(text) => secret |= secrets::contains_secret(text),
            _ => {}
        }
    }
    match secrets::inspect(value) {
        Err("JSON_DEPTH") => Err(SandboxError::InvalidOutputJson),
        Ok(()) if !secret => Ok(()),
        _ => Err(SandboxError::OutputSecretDetected),
    }
}
