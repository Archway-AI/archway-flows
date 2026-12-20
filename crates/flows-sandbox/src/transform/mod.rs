//! The emitter uses only the three ABI exports, one memory and two functions.
mod arithmetic;
mod binary;

use crate::{HARD_MAX_OUTPUT_BYTES, SandboxError, validation::validate_output};
use binary::Code;
use flows_kernel::canonical::MAX_SAFE_INTEGER;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::borrow::Borrow;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum TransformSpec {
    Identity,
    Constant(Value),
    Wrap { key: String },
    IntArithmetic { op: ArithmeticOp, operand: i64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ArithmeticOp {
    Add,
    Sub,
    Mul,
}

/// Emit an import-free Wasm binary. Integer operands, inputs and results must
/// stay in the kernel's safe integer range. Invalid guest arithmetic traps.
pub fn compile_transform_to_wasm(
    spec: impl Borrow<TransformSpec>,
) -> Result<Vec<u8>, SandboxError> {
    let mut data = Vec::new();
    let mut run = Code::default();
    let mut input_offset = 0;
    match spec.borrow() {
        TransformSpec::Identity => {
            // alloc returns zero, so the high word is already correct.
            run.get(1);
            run.emit(&[0xad]); // i64.extend_i32_u
        }
        TransformSpec::Constant(value) => {
            validate_output(value)?;
            data = serde_json::to_vec(value).map_err(|_| SandboxError::InvalidOutputJson)?;
            if data.len() > HARD_MAX_OUTPUT_BYTES {
                return Err(SandboxError::OutputTooLarge);
            }
            input_offset = data.len();
            run.i64(data.len() as i64);
        }
        TransformSpec::Wrap { key } => {
            if key.is_empty() {
                return Err(SandboxError::UnsafeOutputKey);
            }
            // Check sensitive field names as well as embedded tokens.
            validate_output(&json!({(key): "value"}))?;
            data.push(b'{');
            serde_json::to_writer(&mut data, key).map_err(|_| SandboxError::InvalidOutputJson)?;
            data.push(b':');
            input_offset = data.len() + 1;
            if input_offset + 1 > HARD_MAX_OUTPUT_BYTES {
                return Err(SandboxError::OutputTooLarge);
            }
            // Leave a byte between the prefix and the input. Move the input
            // down with overlapping memory.copy, then append the closing brace.
            run.i32(data.len() as i32);
            run.get(0);
            run.get(1);
            run.emit(&[0xfc, 0x0a, 0, 0]); // memory.copy
            run.i32(data.len() as i32);
            run.get(1);
            run.emit(&[0x6a]); // i32.add
            run.i32(i32::from(b'}'));
            run.emit(&[0x3a, 0, 0]); // i32.store8
            run.get(1);
            run.i32(input_offset as i32);
            run.emit(&[0x6a, 0xad]); // i32.add, i64.extend_i32_u
        }
        TransformSpec::IntArithmetic { op, operand } => {
            if operand.unsigned_abs() > MAX_SAFE_INTEGER as u64 {
                return Err(SandboxError::InvalidOutputJson);
            }
            arithmetic::emit(&mut run, *op, *operand);
        }
    }
    Ok(binary::module(&data, input_offset, run))
}
