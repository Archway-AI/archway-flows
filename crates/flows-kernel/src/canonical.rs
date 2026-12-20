//! RFC 8785 serialization with the Flows numeric and resource limits.
//! Rust strings are Unicode scalar sequences. JSON decoding rejects unpaired
//! surrogates before they can reach this module.

use serde_json::{Number, Value, json};
use sha2::{Digest, Sha256};
use std::io::{self, Write};
use thiserror::Error;

pub const MAX_SAFE_INTEGER: i64 = (1i64 << 53) - 1;
pub const CANONICAL_MAX_DEPTH: usize = 64;
pub const CANONICAL_MAX_VALUES: usize = 100_000;
pub const CANONICAL_MAX_BYTES: usize = 16 * 1024 * 1024;
pub const TOOL_DIGEST_ALGORITHM: &str = "connect-tool-digest/v1";

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum CanonicalError {
    #[error("expected a finite number in the safe integer range, excluding negative zero")]
    Number,
    #[error("Connect digests only admit integer numbers")]
    Fraction,
    #[error("canonical JSON depth limit exceeded")]
    Depth,
    #[error("canonical JSON value count limit exceeded")]
    Values,
    #[error("canonical JSON byte limit exceeded")]
    Bytes,
    #[error("expected an object with a non-empty tool name")]
    ToolName,
    #[error("duplicate tool name")]
    DuplicateName,
}

struct Encoder {
    bytes: Vec<u8>,
    count: usize,
    integers_only: bool,
}

// Bound even the temporary storage used for escaping control characters.
impl Write for Encoder {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if buf.len() > CANONICAL_MAX_BYTES - self.bytes.len() {
            return Err(io::ErrorKind::WriteZero.into());
        }
        self.bytes.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Encoder {
    fn new(integers_only: bool) -> Self {
        Self {
            bytes: Vec::new(),
            count: 0,
            integers_only,
        }
    }

    fn push(&mut self, s: &str) -> Result<(), CanonicalError> {
        self.write_all(s.as_bytes())
            .map_err(|_| CanonicalError::Bytes)
    }

    fn string(&mut self, s: &str) -> Result<(), CanonicalError> {
        serde_json::to_writer(self, s).map_err(|_| CanonicalError::Bytes)
    }

    fn number(&mut self, n: &Number) -> Result<(), CanonicalError> {
        let x = n.as_f64().ok_or(CanonicalError::Number)?;
        if !x.is_finite() || x.abs() > MAX_SAFE_INTEGER as f64 || (x == 0.0 && x.is_sign_negative())
        {
            return Err(CanonicalError::Number);
        }
        if x.fract() == 0.0 {
            return self.push(&(x as i64).to_string());
        }
        if self.integers_only {
            return Err(CanonicalError::Fraction);
        }
        // serde_json supplies shortest round-tripping digits. ECMAScript
        // switches to scientific notation strictly below 10^-6.
        let decimal = n.to_string();
        if let Some(mantissa) = decimal.strip_suffix("e-6") {
            if x.is_sign_negative() {
                self.push("-")?;
            }
            self.push("0.00000")?;
            return self.push(&mantissa.trim_start_matches('-').replace('.', ""));
        }
        self.push(&decimal)
    }

    fn visit(&mut self, value: &Value, depth: usize) -> Result<(), CanonicalError> {
        if depth > CANONICAL_MAX_DEPTH {
            return Err(CanonicalError::Depth);
        }
        self.count += 1;
        if self.count > CANONICAL_MAX_VALUES {
            return Err(CanonicalError::Values);
        }
        match value {
            Value::Null => self.push("null"),
            Value::Bool(b) => self.push(if *b { "true" } else { "false" }),
            Value::String(s) => self.string(s),
            Value::Number(n) => self.number(n),
            Value::Array(items) => {
                self.push("[")?;
                for (i, item) in items.iter().enumerate() {
                    if i != 0 {
                        self.push(",")?;
                    }
                    self.visit(item, depth + 1)?;
                }
                self.push("]")
            }
            Value::Object(map) => {
                if map.len() > CANONICAL_MAX_VALUES - self.count {
                    return Err(CanonicalError::Values);
                }
                let mut entries: Vec<_> = map.iter().collect();
                entries.sort_unstable_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
                self.push("{")?;
                for (i, (k, v)) in entries.into_iter().enumerate() {
                    if i != 0 {
                        self.push(",")?;
                    }
                    self.string(k)?;
                    self.push(":")?;
                    self.visit(v, depth + 1)?;
                }
                self.push("}")
            }
        }
    }

    fn encode(mut self, value: &Value) -> Result<String, CanonicalError> {
        self.visit(value, 0)?;
        Ok(String::from_utf8(self.bytes).expect("JSON output is UTF-8"))
    }
}

pub fn canonicalize_json(value: &Value) -> Result<String, CanonicalError> {
    Encoder::new(false).encode(value)
}

pub fn canonicalize_json_integers_only(value: &Value) -> Result<String, CanonicalError> {
    Encoder::new(true).encode(value)
}

/// Action Ledger domain separation is a single NUL byte.
pub fn canonical_digest(domain: &str, value: &Value) -> Result<String, CanonicalError> {
    Ok(hex::encode(
        Sha256::new()
            .chain_update(domain.as_bytes())
            .chain_update([0])
            .chain_update(canonicalize_json(value)?.as_bytes())
            .finalize(),
    ))
}

fn name(tool: &Value) -> Result<&str, CanonicalError> {
    tool.get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or(CanonicalError::ToolName)
}

fn digest(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

/// Select only the fields pinned by Connect, in canonical order. Borrowing
/// each field keeps even deeply nested untrusted schemas behind the limits.
pub fn tool_digest(tool: &Value) -> Result<String, CanonicalError> {
    name(tool)?;
    let mut enc = Encoder::new(true);
    enc.count = 1;
    enc.push("{")?;
    for key in [
        "annotations",
        "description",
        "inputSchema",
        "name",
        "outputSchema",
    ] {
        if let Some(value) = tool.get(key) {
            if enc.count > 1 {
                enc.push(",")?;
            }
            enc.string(key)?;
            enc.push(":")?;
            enc.visit(value, 1)?;
        }
    }
    enc.push("}")?;
    Ok(digest(&enc.bytes))
}

pub fn connector_digest(tools: &[Value]) -> Result<String, CanonicalError> {
    if tools.len() > (CANONICAL_MAX_VALUES - 3) / 3 {
        return Err(CanonicalError::Values);
    }
    let mut sorted = tools
        .iter()
        .map(|tool| Ok((name(tool)?, tool)))
        .collect::<Result<Vec<_>, CanonicalError>>()?;
    sorted.sort_unstable_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    if sorted.windows(2).any(|pair| pair[0].0 == pair[1].0) {
        return Err(CanonicalError::DuplicateName);
    }
    let mut pins = Vec::with_capacity(sorted.len());
    for (name, tool) in sorted {
        pins.push(json!({"name": name, "digest": tool_digest(tool)?}));
    }
    let mut connector = json!({"algorithm": TOOL_DIGEST_ALGORITHM});
    connector["tools"] = Value::Array(pins);
    Ok(digest(
        canonicalize_json_integers_only(&connector)?.as_bytes(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_and_escaping() {
        for (n, expected) in [
            (1.0, "1"),
            (1.5, "1.5"),
            (1e-6, "0.000001"),
            (-1.2e-7, "-1.2e-7"),
            (f64::from_bits(1), "5e-324"),
            (333333333.3333333, "333333333.3333333"),
        ] {
            assert_eq!(canonicalize_json(&json!(n)).unwrap(), expected);
        }
        for n in [
            json!(-0.0),
            json!(MAX_SAFE_INTEGER + 1),
            json!(-MAX_SAFE_INTEGER - 1),
        ] {
            assert_eq!(canonicalize_json(&n), Err(CanonicalError::Number));
        }
        assert_eq!(
            canonicalize_json(&json!("\u{1f}\n\u{8}\u{c}\r\t\"\\/é😀")).unwrap(),
            r#""\u001f\n\b\f\r\t\"\\/é😀""#
        );
    }

    #[test]
    fn resource_limits() {
        let mut tree = Value::Null;
        for _ in 0..CANONICAL_MAX_DEPTH {
            tree = Value::Array(vec![tree]);
        }
        assert!(canonicalize_json(&tree).is_ok());
        assert_eq!(
            canonicalize_json(&Value::Array(vec![tree])),
            Err(CanonicalError::Depth)
        );
        assert_eq!(
            canonicalize_json(&Value::Array(vec![Value::Null; CANONICAL_MAX_VALUES])),
            Err(CanonicalError::Values)
        );
        assert_eq!(
            canonicalize_json(&Value::String("x".repeat(CANONICAL_MAX_BYTES))),
            Err(CanonicalError::Bytes)
        );
    }
}
