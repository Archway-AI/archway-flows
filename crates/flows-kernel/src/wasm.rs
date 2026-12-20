//! Native-testable JSON protocol plus the wasm32 linear-memory adapter.
//! Inputs stay owned by the host. The host also frees each returned buffer
//! with the exact pointer and length from the high and low halves of the i64.
use crate::{canonical, expr, filter, validate};
use serde_json::{Value, json};

fn error(code: &str, message: &str) -> Value {
    json!({"ok":false,"error":{"code":code,"message":message}})
}

fn response<T: serde::Serialize, E: std::fmt::Display>(code: &str, result: Result<T, E>) -> Value {
    match result {
        Ok(value) => json!({"ok":true,"value":value}),
        Err(err) => error(code, &err.to_string()),
    }
}

pub fn dispatch_validate_flow(raw: &Value) -> Value {
    json!({"ok":true,"value":validate::validate_flow_value(raw)})
}

pub fn dispatch_eval_filter(input: &Value) -> Value {
    let (Some(raw), Some(ctx)) = (input.get("filter"), input.get("context")) else {
        return error("INVALID_INPUT", "Expected filter and context.");
    };
    response(
        "FILTER_ERROR",
        filter::parse_filter(raw).and_then(|node| filter::evaluate_filter(&node, ctx)),
    )
}

pub fn dispatch_eval_expr(input: &Value) -> Value {
    let (Some(source), Some(ctx)) = (input["expr"].as_str(), input.get("context")) else {
        return error("INVALID_INPUT", "Expected expr string and context.");
    };
    response(
        "EXPR_ERROR",
        expr::parse_expr(source).and_then(|parsed| expr::eval_expr(&parsed, ctx)),
    )
}

pub fn dispatch_canonicalize(input: &Value) -> Value {
    response("CANONICAL_ERROR", canonical::canonicalize_json(input))
}

pub fn dispatch_canonical_digest(input: &Value) -> Value {
    let (Some(domain), Some(value)) = (input["domain"].as_str(), input.get("value")) else {
        return error("INVALID_INPUT", "Expected domain string and value.");
    };
    response(
        "CANONICAL_ERROR",
        canonical::canonical_digest(domain, value),
    )
}

pub fn dispatch_tool_digest(input: &Value) -> Value {
    response("TOOL_DIGEST_ERROR", canonical::tool_digest(input))
}

#[cfg(any(target_arch = "wasm32", test))]
fn process(bytes: &[u8], dispatch: fn(&Value) -> Value) -> Vec<u8> {
    let result = match serde_json::from_slice(bytes) {
        Ok(input) => dispatch(&input),
        Err(_) => error("INVALID_JSON", "Expected a valid UTF-8 JSON value."),
    };
    serde_json::to_vec(&result).expect("response is JSON")
}

#[cfg(target_arch = "wasm32")]
mod abi {
    use super::*;
    use std::{
        alloc::{self, Layout},
        ptr, slice,
    };

    #[unsafe(no_mangle)]
    pub extern "C" fn alloc(len: usize) -> *mut u8 {
        if len == 0 {
            return ptr::dangling_mut();
        }
        let Ok(layout) = Layout::from_size_align(len, 1) else {
            return ptr::null_mut();
        };
        // SAFETY: Valid nonzero layout, caller takes ownership.
        unsafe { alloc::alloc(layout) }
    }

    /// # Safety
    /// A nonempty buffer must be a live allocation from this module of exactly len bytes.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
        if len == 0 || ptr.is_null() {
            return;
        }
        if let Ok(layout) = Layout::from_size_align(len, 1) {
            // SAFETY: The host passes the original pointer and length exactly once.
            unsafe {
                alloc::dealloc(ptr, layout);
            }
        }
    }

    macro_rules! export {
        ($name:ident, $dispatch:ident) => {
            /// # Safety
            /// The host provides len initialized bytes in a live allocation
            /// and does not mutate them until this operation returns.
            #[unsafe(no_mangle)]
            pub unsafe extern "C" fn $name(ptr: *const u8, len: usize) -> u64 {
                let bytes = if ptr.is_null() || len == 0 || len > isize::MAX as usize {
                    &[]
                } else {
                    // SAFETY: See the host contract above.
                    unsafe { slice::from_raw_parts(ptr, len) }
                };
                // A boxed slice has exactly the layout dealloc expects, unlike
                // a Vec whose capacity may exceed the serialized length.
                let output = process(bytes, $dispatch).into_boxed_slice();
                let size = output.len() as u64;
                let address = Box::into_raw(output) as *mut u8;
                ((address as u64) << 32) | size
            }
        };
    }
    export!(validate_flow_json, dispatch_validate_flow);
    export!(eval_filter_json, dispatch_eval_filter);
    export!(eval_expr_json, dispatch_eval_expr);
    export!(canonicalize_json, dispatch_canonicalize);
    export!(canonical_digest_json, dispatch_canonical_digest);
    export!(tool_digest_json, dispatch_tool_digest);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protocol_distinguishes_invalid_input_from_invalid_flow() {
        for bytes in [&b"{"[..], br#""\ud800""#, b"NaN", b"1e999", b"\xff"] {
            let result: Value =
                serde_json::from_slice(&process(bytes, dispatch_canonicalize)).unwrap();
            assert_eq!(result["error"]["code"], "INVALID_JSON");
        }
        let report = dispatch_validate_flow(&Value::Null);
        assert_eq!(report["ok"], true);
        assert_eq!(report["value"]["valid"], false);
        for call in [
            dispatch_eval_filter,
            dispatch_eval_expr,
            dispatch_canonical_digest,
            dispatch_tool_digest,
        ] {
            let result = call(&Value::Null);
            assert_eq!(result["ok"], false);
            assert!(result["error"]["code"].is_string());
        }
        assert_eq!(dispatch_canonicalize(&json!(-0.0))["ok"], false);
        assert_eq!(
            dispatch_eval_expr(&json!({"expr":"null","context":null})),
            json!({"ok":true,"value":null})
        );
        assert_eq!(
            dispatch_eval_filter(
                &json!({"filter":{"op":"eq","path":"x","value":null},"context":{}})
            ),
            json!({"ok":true,"value":true})
        );
    }
}
