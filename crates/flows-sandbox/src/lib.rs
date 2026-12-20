//! Deterministic, fuel-metered WebAssembly transforms without host imports.
//!
//! # Canonical Guest Linear-Memory ABI
//!
//! Each invocation starts with a fresh store and instance. The guest exports
//! a 32-bit linear memory named `memory` and two functions. The host calls
//! `alloc(len: i32) -> i32` once, then writes exactly `len` UTF-8 JSON bytes
//! at the returned nonnegative byte offset. There is no NUL terminator.
//! `run(ptr: i32, len: i32) -> i64` returns the packed output range
//! `((out_ptr as u64) << 32) | (out_len as u64)`. It may alias the input.
//! The host bounds-checks both ranges and validates the returned JSON before
//! releasing the instance. No guest pointer or instance survives a call.

#![forbid(unsafe_code)]

pub const ABI_MEMORY_EXPORT: &str = "memory";
pub const ABI_ALLOC_EXPORT: &str = "alloc";
pub const ABI_RUN_EXPORT: &str = "run";

mod cache;
mod error;
mod limiter;
mod limits;
mod runtime;
mod transform;
mod validation;

pub use cache::{CacheStats, CompiledModuleCache, DEFAULT_CACHE_CAPACITY};
pub use error::SandboxError;
pub use limits::*;
pub use runtime::{DEFAULT_MAX_CONCURRENCY, SandboxExecutionResult, WasmSandbox};
pub use transform::{ArithmeticOp, TransformSpec, compile_transform_to_wasm};
