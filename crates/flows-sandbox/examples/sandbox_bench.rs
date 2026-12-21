use flows_sandbox::{
    ArithmeticOp, SandboxLimits, TransformSpec, WasmSandbox, compile_transform_to_wasm,
};
use serde_json::json;
use std::time::Instant;

// Simple compute-heavy WASM module: loops 50_000 times accumulating a checksum,
// then echoes the input slice back (valid JSON) via alloc + run.
fn compute_loop_wasm() -> Vec<u8> {
    wat::parse_str(
        r#"
        (module
          (memory (export "memory") 1)
          (global $bump (mut i32) (i32.const 1024))
          (func (export "alloc") (param $len i32) (result i32)
            (local $ptr i32)
            (local.set $ptr (global.get $bump))
            (global.set $bump (i32.add (local.get $ptr) (local.get $len)))
            (local.get $ptr))
          (func (export "run") (param $ptr i32) (param $len i32) (result i64)
            (local $i i32)
            (local $acc i32)
            (loop $l
              (local.set $acc (i32.add (local.get $acc) (local.get $i)))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br_if $l (i32.lt_u (local.get $i) (i32.const 50000)))
            )
            (i64.or
              (i64.shl (i64.extend_i32_u (local.get $ptr)) (i64.const 32))
              (i64.extend_i32_u (local.get $len)))))
    "#,
    )
    .unwrap()
}

#[tokio::main]
async fn main() {
    let sandbox = WasmSandbox::new();
    let wasm = compute_loop_wasm();
    let limits = SandboxLimits {
        max_fuel: 2_000_000,
        timeout_ms: 5_000,
        ..Default::default()
    };

    // Warmup
    for _ in 0..5 {
        sandbox
            .execute(&wasm, json!({"ok": true}), limits.clone())
            .await
            .unwrap();
    }

    // D1: Compute-heavy WASM loop (200 sequential calls)
    let iters = 200;
    let start = Instant::now();
    let mut fuel = 0u64;
    for _ in 0..iters {
        let r = sandbox
            .execute(&wasm, json!({"ok": true}), limits.clone())
            .await
            .unwrap();
        assert_eq!(r.output["ok"], true);
        fuel = r.fuel_consumed;
    }
    let elapsed = start.elapsed();
    println!(
        "D1_COMPUTE_LOOP: iters={} total_ms={:.2} avg_us={:.1} calls_per_sec={:.1} fuel={}",
        iters,
        elapsed.as_secs_f64() * 1000.0,
        elapsed.as_secs_f64() * 1e6 / iters as f64,
        iters as f64 / elapsed.as_secs_f64(),
        fuel
    );

    // D2: Repeated TransformSpec (compile_transform_to_wasm + execute, 500 calls)
    let spec = TransformSpec::IntArithmetic {
        op: ArithmeticOp::Mul,
        operand: 108,
    };
    let t_iters = 500;
    let start = Instant::now();
    for i in 0..t_iters {
        let bytes = compile_transform_to_wasm(&spec).unwrap();
        let result = sandbox
            .execute(&bytes, json!(100 + i), limits.clone())
            .await
            .unwrap();
        assert_eq!(result.output, (100 + i) * 108);
    }
    let elapsed = start.elapsed();
    println!(
        "D2_TRANSFORM_SPEC: iters={} total_ms={:.2} avg_us={:.1} calls_per_sec={:.1}",
        t_iters,
        elapsed.as_secs_f64() * 1000.0,
        elapsed.as_secs_f64() * 1e6 / t_iters as f64,
        t_iters as f64 / elapsed.as_secs_f64(),
    );

    // Warm the transform key separately from the raw Wasm cache.
    sandbox
        .execute_transform(&spec, json!(100), limits.clone())
        .await
        .unwrap();
    // Keep the original high-fuel comparison and time the bounded inline case separately.
    for max_fuel in [limits.max_fuel, 64_000] {
        let cached_limits = SandboxLimits {
            max_fuel,
            ..limits.clone()
        };
        let hits = sandbox.cache().hits();
        let start = Instant::now();
        for i in 0..t_iters {
            let result = sandbox
                .execute_transform(&spec, json!(100 + i), cached_limits.clone())
                .await
                .unwrap();
            assert_eq!(result.output, (100 + i) * 108);
        }
        let elapsed = start.elapsed();
        assert_eq!(sandbox.cache().hits() - hits, t_iters as u64);
        println!(
            "D2_TRANSFORM_SPEC_CACHED: max_fuel={max_fuel} iters={} total_ms={:.2} avg_us={:.1} calls_per_sec={:.1}",
            t_iters,
            elapsed.as_secs_f64() * 1000.0,
            elapsed.as_secs_f64() * 1e6 / t_iters as f64,
            t_iters as f64 / elapsed.as_secs_f64(),
        );
    }

    // D3: 64 concurrent compute calls
    let conc = 64;
    let start = Instant::now();
    let mut set = tokio::task::JoinSet::new();
    for _ in 0..conc {
        let sb = sandbox.clone();
        let w = wasm.clone();
        let l = limits.clone();
        set.spawn(async move { sb.execute(&w, json!({"ok": true}), l).await.unwrap() });
    }
    while let Some(res) = set.join_next().await {
        assert_eq!(res.unwrap().output["ok"], true);
    }
    let elapsed = start.elapsed();
    println!(
        "D3_CONCURRENT_64: total_ms={:.2} calls_per_sec={:.1}",
        elapsed.as_secs_f64() * 1000.0,
        conc as f64 / elapsed.as_secs_f64(),
    );
}
