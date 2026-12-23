use flows_sandbox::{JsSource, SandboxLimits, WasmSandbox};
use serde_json::{Value, json};
use std::io::Read;
use std::time::Instant;

fn field<'a>(workload: &'a Value, key: &str) -> &'a Value {
    workload
        .get(key)
        .unwrap_or_else(|| panic!("workload is missing {key}"))
}

fn count(workload: &Value, key: &str) -> usize {
    field(workload, key)
        .as_u64()
        .unwrap_or_else(|| panic!("{key} must be an integer")) as usize
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    let idx = ((sorted.len() - 1) as f64 * p).floor() as usize;
    sorted[idx]
}

#[tokio::main]
async fn main() {
    let mut raw = String::new();
    std::io::stdin()
        .read_to_string(&mut raw)
        .expect("read workload from stdin");
    let workload: Value = serde_json::from_str(&raw).expect("workload is JSON");
    let mode = field(&workload, "mode").as_str().expect("mode is a string");
    let source = JsSource::javascript(field(&workload, "code").as_str().expect("code is a string"));
    let inputs = field(&workload, "inputs").as_array().expect("inputs array");
    let expected = field(&workload, "expected")
        .as_array()
        .expect("expected array");
    assert_eq!(inputs.len(), expected.len());
    let iterations = count(&workload, "iterations");
    let limits = SandboxLimits {
        max_memory_bytes: 8 * 1024 * 1024,
        timeout_ms: 1_500,
        ..Default::default()
    };

    let mut errors = 0u64;
    let mut mismatches = 0u64;
    let mut completed = 0u64;
    let mut latencies_ms: Vec<f64> = Vec::with_capacity(iterations);
    let mut fuel_total = 0u64;
    let mut output_bytes_total = 0u64;

    let (elapsed_ms, cache_hits, cache_misses, standby_hits) = match mode {
        "warm" => {
            let sandbox = WasmSandbox::new();
            let warmups = count(&workload, "warmups");
            for i in 0..warmups {
                let k = i % inputs.len();
                let result = sandbox
                    .execute_js(&source, inputs[k].clone(), limits.clone())
                    .await
                    .expect("warmup execution");
                assert_eq!(result.output, expected[k]);
            }
            let hits_before = sandbox.js_cache_stats().hits;
            let standby_before = sandbox.js_standby_hits();
            let started = Instant::now();
            for i in 0..iterations {
                let k = i % inputs.len();
                let one = Instant::now();
                match sandbox
                    .execute_js(&source, inputs[k].clone(), limits.clone())
                    .await
                {
                    Ok(result) => {
                        if result.output != expected[k] {
                            mismatches += 1;
                        }
                        fuel_total += result.fuel_consumed;
                        output_bytes_total += result.output_bytes as u64;
                        completed += 1;
                    }
                    Err(_) => errors += 1,
                }
                latencies_ms.push(one.elapsed().as_secs_f64() * 1000.0);
            }
            let elapsed = started.elapsed().as_secs_f64() * 1000.0;
            let stats = sandbox.js_cache_stats();
            (
                elapsed,
                stats.hits - hits_before,
                stats.misses,
                sandbox.js_standby_hits() - standby_before,
            )
        }
        "cold" => {
            let mut hits = 0u64;
            let mut misses = 0u64;
            let started = Instant::now();
            for i in 0..iterations {
                let k = i % inputs.len();
                let sandbox = WasmSandbox::new();
                let one = Instant::now();
                match sandbox
                    .execute_js(&source, inputs[k].clone(), limits.clone())
                    .await
                {
                    Ok(result) => {
                        if result.output != expected[k] {
                            mismatches += 1;
                        }
                        fuel_total += result.fuel_consumed;
                        output_bytes_total += result.output_bytes as u64;
                        completed += 1;
                    }
                    Err(_) => errors += 1,
                }
                latencies_ms.push(one.elapsed().as_secs_f64() * 1000.0);
                let stats = sandbox.js_cache_stats();
                hits += stats.hits;
                misses += stats.misses;
            }
            (started.elapsed().as_secs_f64() * 1000.0, hits, misses, 0)
        }
        other => panic!("unknown mode {other}"),
    };

    latencies_ms.sort_by(|a, b| a.total_cmp(b));
    let report = json!({
        "profile": if cfg!(debug_assertions) { "debug" } else { "release" },
        "mode": mode,
        "iterations": iterations,
        "completed": completed,
        "errors": errors,
        "mismatches": mismatches,
        "elapsedMs": elapsed_ms,
        "avgMs": elapsed_ms / iterations as f64,
        "p50Ms": percentile(&latencies_ms, 0.5),
        "p99Ms": percentile(&latencies_ms, 0.99),
        "maxMs": latencies_ms[latencies_ms.len() - 1],
        "cacheHits": cache_hits,
        "cacheMisses": cache_misses,
        "standbyHits": standby_hits,
        "fuelTotal": fuel_total,
        "outputBytesTotal": output_bytes_total,
        "limits": {
            "maxFuel": limits.max_fuel,
            "maxMemoryBytes": limits.max_memory_bytes,
            "timeoutMs": limits.timeout_ms,
        },
    });
    println!("{report}");
}
