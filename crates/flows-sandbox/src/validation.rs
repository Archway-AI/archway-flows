use crate::SandboxError;
use flows_kernel::{canonical::canonicalize_json, validate::secrets};
use serde_json::Value;
use std::io::{self, Write};

struct LimitedWriter {
    buf: Vec<u8>,
    max: usize,
}

impl LimitedWriter {
    fn new(max: usize) -> Self {
        Self {
            buf: Vec::with_capacity(max.min(4096)),
            max,
        }
    }
}

impl Write for LimitedWriter {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.buf.len().saturating_add(data.len()) > self.max {
            return Err(io::Error::new(io::ErrorKind::WriteZero, "limit exceeded"));
        }
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub fn serialize_bounded(
    value: &Value,
    max_bytes: usize,
    overflow_error: SandboxError,
) -> Result<Vec<u8>, SandboxError> {
    let mut writer = LimitedWriter::new(max_bytes);
    serde_json::to_writer(&mut writer, value).map_err(|_| overflow_error)?;
    Ok(writer.buf)
}

pub(crate) fn parse_output(bytes: &[u8]) -> Result<Value, SandboxError> {
    let text = std::str::from_utf8(bytes).map_err(|_| SandboxError::InvalidOutputJson)?;
    let value = serde_json::from_str(text).map_err(|_| SandboxError::InvalidOutputJson)?;
    validate_output(&value)?;
    Ok(value)
}

pub fn validate_output(value: &Value) -> Result<(), SandboxError> {
    canonicalize_json(value).map_err(|_| SandboxError::InvalidOutputJson)?;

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
