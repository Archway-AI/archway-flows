use flows_sandbox::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use tokio::task::JoinSet;

const MEMORY: &str = r#"(memory (export "memory") 1)"#;
const ALLOC: &str = "i32.const 0";
const ECHO: &str = "local.get 1 i64.extend_i32_u";

fn guest(declarations: &str, alloc: &str, run: &str) -> Vec<u8> {
    wat::parse_str(format!(
        r#"(module
        {declarations}
        (func (export "alloc") (param i32) (result i32) {alloc})
        (func (export "run") (param i32 i32) (result i64) {run})
    )"#
    ))
    .unwrap()
}

fn output_guest(bytes: &[u8]) -> Vec<u8> {
    let escaped = bytes
        .iter()
        .map(|byte| format!("\\{byte:02x}"))
        .collect::<String>();
    guest(
        &format!(r#"{MEMORY} (data (i32.const 0) "{escaped}")"#),
        "i32.const 65000",
        &format!("i64.const {}", bytes.len()),
    )
}

async fn execute(wasm: &[u8], input: Value) -> Result<SandboxExecutionResult, SandboxError> {
    WasmSandbox::new()
        .execute(wasm, input, SandboxLimits::default())
        .await
}

#[tokio::test]
async fn reads_input_and_returns_a_deterministic_transformation() {
    let wasm = guest(
        MEMORY,
        "i32.const 10",
        "
        i32.const 20 local.get 0 i32.load8_u i32.const 1 i32.add i32.store8
        i64.const 20 i64.const 32 i64.shl i64.const 1 i64.or",
    );
    let sandbox = WasmSandbox::new();
    let run = || sandbox.execute(&wasm, json!(6), SandboxLimits::default());
    let first = run().await.unwrap();
    assert_eq!(first.output, json!(7));
    assert_eq!(first.output_bytes, 1);
    assert!(first.fuel_consumed > 0);
    assert_eq!(run().await.unwrap(), first);
    assert_eq!(
        sandbox.cache_stats(),
        CacheStats {
            len: 1,
            capacity: 64,
            hits: 1,
            misses: 1
        }
    );
    assert!(
        sandbox
            .cache()
            .contains_digest(&Sha256::digest(wasm).into())
    );
}

#[tokio::test]
async fn infinite_alloc_and_run_exhaust_fuel_promptly() {
    let spin = "(loop $l (br $l)) unreachable";
    for (name, wasm) in [
        ("alloc", guest(MEMORY, spin, ECHO)),
        ("run", guest(MEMORY, ALLOC, spin)),
    ] {
        let limits = SandboxLimits {
            max_fuel: 16_384,
            ..Default::default()
        };
        let start = Instant::now();
        let result = WasmSandbox::new().execute(&wasm, Value::Null, limits).await;
        let elapsed = start.elapsed();
        assert_eq!(result, Err(SandboxError::OutOfFuel));
        assert!(elapsed < Duration::from_millis(50), "{name}: {elapsed:?}");
    }
}

#[test]
fn deadline_interrupts_a_finite_computation_and_releases_the_worker() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .max_blocking_threads(1)
        .enable_time()
        .build()
        .unwrap();
    runtime.block_on(check_deadline());
}

async fn check_deadline() {
    let wasm = guest(
        MEMORY,
        ALLOC,
        "
        (local $n i32) (local $acc i64)
        i32.const 360000 local.set $n
        i64.const 2718281828 local.set $acc
        (loop $slow
            local.get $acc i64.const 31337 i64.mul
            local.get $n i64.extend_i32_u i64.div_u local.set $acc
            local.get $n i32.const 1 i32.sub local.tee $n br_if $slow)
        local.get 1 i64.extend_i32_u",
    );
    let sandbox = WasmSandbox::new();
    let mut limits = SandboxLimits {
        max_fuel: HARD_MAX_FUEL,
        timeout_ms: HARD_MAX_TIMEOUT_MS,
        ..Default::default()
    };
    // Warm module compilation and cache outside timeout calibration so the
    // deadline is calibrated against cached executions, never cold compile time.
    let warmup = sandbox
        .execute(&wasm, json!(4), limits.clone())
        .await
        .unwrap();
    assert_eq!(warmup.output, json!(4));
    assert!(warmup.fuel_consumed > 100_000 && warmup.fuel_consumed < HARD_MAX_FUEL);
    assert_eq!(sandbox.cache().misses(), 1);
    assert_eq!(sandbox.cache().hits(), 0);

    const WARM_CALIBRATION_RUNS: usize = 3;
    let mut warm_samples = Vec::with_capacity(WARM_CALIBRATION_RUNS);
    for _ in 0..WARM_CALIBRATION_RUNS {
        let sample_start = Instant::now();
        let complete = sandbox
            .execute(&wasm, json!(4), limits.clone())
            .await
            .unwrap();
        warm_samples.push(sample_start.elapsed());
        assert_eq!(complete.output, json!(4));
        assert_eq!(complete.fuel_consumed, warmup.fuel_consumed);
    }
    warm_samples.sort();
    let warm_median = warm_samples[warm_samples.len() / 2];
    let warm_ms = warm_median.as_millis() as u64;
    let timeout_ms = if warm_ms >= 45 {
        (warm_ms / 3).clamp(15, 40)
    } else {
        (warm_ms / 3).max(1)
    };
    assert!(
        warm_median > Duration::from_millis(timeout_ms * 2),
        "warm finite computation median ({warm_median:?}, samples={warm_samples:?}) must exceed 2x timeout ({timeout_ms}ms)"
    );
    limits.timeout_ms = timeout_ms;
    let start = Instant::now();
    let cached_loop = sandbox.execute(&wasm, json!(4), limits);
    tokio::pin!(cached_loop);
    tokio::select! {
        biased;
        result = &mut cached_loop => panic!("loop did not yield: {result:?}"),
        _ = std::future::ready(()) => (),
    }
    assert_eq!(cached_loop.await, Err(SandboxError::TimedOut));
    tokio::time::timeout(
        Duration::from_millis(150),
        tokio::task::spawn_blocking(|| ()),
    )
    .await
    .expect("worker still busy")
    .unwrap();
    let elapsed = start.elapsed();
    assert!(
        elapsed < Duration::from_millis(timeout_ms + 150),
        "{elapsed:?} (timeout_ms={timeout_ms}, warm_median={warm_median:?}, warm_samples={warm_samples:?})"
    );
    assert_eq!(sandbox.cache().misses(), 1);
    assert_eq!(sandbox.cache().hits(), (WARM_CALIBRATION_RUNS + 1) as u64);
}

#[test]
fn cached_transform_above_64000_fuel_obeys_the_blocking_pool_deadline() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .max_blocking_threads(1)
        .enable_time()
        .build()
        .unwrap();
    runtime.block_on(async {
        let sandbox = WasmSandbox::new();
        let spec = TransformSpec::IntArithmetic {
            op: ArithmeticOp::Mul,
            operand: 2,
        };
        let run = |max_fuel, timeout_ms| {
            sandbox.execute_transform(
                &spec,
                json!(21),
                SandboxLimits {
                    max_fuel,
                    timeout_ms,
                    ..Default::default()
                },
            )
        };
        let cold = run(64_000, 250).await.unwrap();
        assert_eq!(cold.output, json!(42));

        let (release, wait) = tokio::sync::oneshot::channel();
        let worker = tokio::task::spawn_blocking(move || wait.blocking_recv());
        assert_eq!(run(64_000, 250).await.unwrap(), cold);
        assert_eq!(run(64_001, 5).await, Err(SandboxError::TimedOut));
        assert_eq!(sandbox.cache().hits(), 2);
        release.send(()).unwrap();
        worker.await.unwrap().unwrap();
        assert_eq!(run(64_001, 250).await.unwrap(), cold);
    });
}

#[tokio::test]
async fn memory_growth_and_initial_memory_are_capped() {
    for wasm in [
        guest(MEMORY, ALLOC, "i32.const 500 memory.grow drop i64.const 4"),
        guest(MEMORY, "i32.const 500 memory.grow", ECHO),
        guest(r#"(memory (export "memory") 500)"#, ALLOC, ECHO),
    ] {
        assert_eq!(
            execute(&wasm, Value::Null).await,
            Err(SandboxError::MemoryLimitExceeded)
        );
    }
}

#[tokio::test]
async fn multi_slice_alloc_and_run_share_one_exact_budget() {
    let wasm = guest(
        MEMORY,
        "i32.const 8 memory.grow drop i32.const 0",
        "i32.const 65536 i32.const 65 i32.const 524288 memory.fill local.get 1 i64.extend_i32_u",
    );
    let sandbox = WasmSandbox::new();
    let mut limits = SandboxLimits::default();
    let first = sandbox
        .execute(&wasm, json!("test"), limits.clone())
        .await
        .unwrap();
    assert!(first.fuel_consumed > 8192);
    limits.max_fuel = first.fuel_consumed;
    assert_eq!(
        sandbox
            .execute(&wasm, json!("test"), limits.clone())
            .await
            .unwrap(),
        first
    );
    limits.max_fuel -= 1;
    assert_eq!(
        sandbox.execute(&wasm, json!("test"), limits).await,
        Err(SandboxError::OutOfFuel)
    );
}

#[tokio::test]
async fn table_elements_are_capped_and_reference_instructions_are_disabled() {
    let limits = SandboxLimits {
        max_table_elements: 2,
        ..Default::default()
    };
    let wasm = guest(&format!("{MEMORY} (table 3 funcref)"), ALLOC, ECHO);
    assert_eq!(
        WasmSandbox::new().execute(&wasm, Value::Null, limits).await,
        Err(SandboxError::Trap)
    );

    let wasm = guest(
        &format!("{MEMORY} (table 1 funcref)"),
        ALLOC,
        "ref.null func i32.const 4096 table.grow drop i64.const 4",
    );
    assert_eq!(execute(&wasm, Value::Null).await, Err(SandboxError::Trap));
}

#[tokio::test]
async fn zero_imports_and_no_start_even_before_instantiation() {
    let sandbox = WasmSandbox::new();
    for import in [
        r#"(import "wasi_snapshot_preview1" "fd_write" (func (param i32 i32 i32 i32) (result i32)))"#,
        r#"(import "env" "fetch" (func))"#,
        r#"(import "env" "clock" (func (result i64)))"#,
        r#"(import "env" "random" (func (result i32)))"#,
        r#"(import "env" "memory" (memory 1))"#,
    ] {
        let wasm = guest(import, ALLOC, ECHO);
        assert_eq!(
            sandbox
                .execute(&wasm, Value::Null, SandboxLimits::default())
                .await,
            Err(SandboxError::DisallowedImport)
        );
        assert!(
            !sandbox
                .cache()
                .contains_digest(&Sha256::digest(wasm).into())
        );
    }
    let start = guest(
        &format!("{MEMORY} (func $start (loop $l (br $l))) (start $start)"),
        ALLOC,
        ECHO,
    );
    assert_eq!(
        sandbox
            .execute(&start, Value::Null, SandboxLimits::default())
            .await,
        Err(SandboxError::CompilationFailed)
    );
    assert!(sandbox.cache().is_empty());
}

#[tokio::test]
async fn only_abi_checked_modules_enter_the_cache() {
    let sandbox = WasmSandbox::new();
    let alloc = r#"(func (export "alloc") (param i32) (result i32) i32.const 0)"#;
    let run = r#"(func (export "run") (param i32 i32) (result i64) i64.const 0)"#;
    for module in [
        format!("{alloc} {run}"),
        format!("{MEMORY} {run}"),
        format!("{MEMORY} {alloc}"),
        format!(r#"(global (export "memory") i32 (i32.const 0)) {alloc} {run}"#),
        format!(r#"{MEMORY} (func (export "alloc") (result i32) i32.const 0) {run}"#),
        format!(
            r#"{MEMORY} {alloc} (func (export "run") (param i32 i32) (result i32) i32.const 1)"#
        ),
    ] {
        let wasm = wat::parse_str(format!("(module {module})")).unwrap();
        assert_eq!(
            sandbox
                .execute(&wasm, Value::Null, SandboxLimits::default())
                .await,
            Err(SandboxError::MissingExport)
        );
    }
    assert!(sandbox.cache().is_empty());
}

#[tokio::test]
async fn compiler_rejects_unbounded_declarations_and_disabled_proposals() {
    let too_many_params = format!("(func (param {}))", "i32 ".repeat(33));
    let too_many_locals = format!("(func (local {}))", "i32 ".repeat(50_001));
    for declaration in [
        &too_many_params[..],
        &too_many_locals,
        "(memory 1)",
        "(func (param v128))",
        "(func $f (return_call $f))",
        "(func (param externref))",
        "(table 1 funcref) (table 1 funcref)",
    ] {
        let wasm = guest(&format!("{MEMORY} {declaration}"), ALLOC, ECHO);
        assert_eq!(
            execute(&wasm, Value::Null).await,
            Err(SandboxError::CompilationFailed)
        );
    }
    let wasm = guest(r#"(memory (export "memory") i64 1)"#, ALLOC, ECHO);
    assert_eq!(
        execute(&wasm, Value::Null).await,
        Err(SandboxError::CompilationFailed)
    );
}

#[tokio::test]
async fn recursion_is_bounded_by_the_guest_stack() {
    let wasm = guest(
        &format!("{MEMORY} (func $recurse call $recurse)"),
        ALLOC,
        "call $recurse i64.const 4",
    );
    assert!(matches!(
        execute(&wasm, Value::Null).await,
        Err(SandboxError::Trap | SandboxError::OutOfFuel)
    ));
}

#[tokio::test]
async fn guest_ranges_are_checked_before_access() {
    for alloc in ["i32.const -1", "i32.const 65533", "i32.const 2147483647"] {
        assert_eq!(
            execute(&guest(MEMORY, alloc, ECHO), Value::Null).await,
            Err(SandboxError::Trap)
        );
    }
    for (ptr, len, error) in [
        (65536_u32, 1_u32, SandboxError::Trap),
        (65535, 2, SandboxError::Trap),
        (u32::MAX - 1, 4, SandboxError::Trap),
        (
            0,
            DEFAULT_MAX_OUTPUT_BYTES as u32 + 1,
            SandboxError::OutputTooLarge,
        ),
        (u32::MAX, u32::MAX, SandboxError::OutputTooLarge),
    ] {
        let packed = (u64::from(ptr) << 32) | u64::from(len);
        let wasm = guest(MEMORY, ALLOC, &format!("i64.const {packed}"));
        assert_eq!(execute(&wasm, Value::Null).await, Err(error));
    }
}

#[tokio::test]
async fn sizes_and_magic_are_checked_before_cache_or_compilation() {
    let sandbox = WasmSandbox::new();
    let limits = SandboxLimits {
        max_module_bytes: 8,
        max_input_bytes: 4,
        ..Default::default()
    };
    for (bytes, error) in [
        (&b"garbage!!"[..], SandboxError::ModuleTooLarge),
        (b"no magic", SandboxError::CompilationFailed),
        (b"\0asm", SandboxError::CompilationFailed),
        (b"\0asmXXXX", SandboxError::InputTooLarge),
    ] {
        assert_eq!(
            sandbox.execute(bytes, json!("abc"), limits.clone()).await,
            Err(error)
        );
    }
    assert_eq!(sandbox.cache().misses(), 0);
}

#[tokio::test]
async fn every_limit_is_positive_and_hard_capped() {
    let defaults = SandboxLimits::default();
    assert_eq!(defaults.validate(), Ok(()));
    let sandbox = WasmSandbox::new();
    macro_rules! check {
        ($field:ident, $cap:expr) => {
            for value in [0, $cap + 1] {
                let invalid = SandboxLimits {
                    $field: value,
                    ..defaults
                };
                assert_eq!(invalid.validate(), Err(SandboxError::InvalidLimits));
                assert_eq!(
                    sandbox.execute(&[], Value::Null, invalid).await,
                    Err(SandboxError::InvalidLimits)
                );
            }
            assert_eq!(
                SandboxLimits {
                    $field: $cap,
                    ..defaults
                }
                .validate(),
                Ok(())
            );
        };
    }
    check!(max_fuel, HARD_MAX_FUEL);
    check!(max_memory_bytes, HARD_MAX_MEMORY_BYTES);
    check!(timeout_ms, HARD_MAX_TIMEOUT_MS);
    check!(max_module_bytes, HARD_MAX_MODULE_BYTES);
    check!(max_input_bytes, HARD_MAX_INPUT_BYTES);
    check!(max_output_bytes, HARD_MAX_OUTPUT_BYTES);
    check!(max_tables, HARD_MAX_TABLES);
    check!(max_instances, HARD_MAX_INSTANCES);
    check!(max_table_elements, HARD_MAX_TABLE_ELEMENTS);
    assert_eq!(sandbox.cache().misses(), 0);
}

#[tokio::test]
async fn invalid_utf8_json_and_noncanonical_numbers_or_depth_do_not_escape() {
    let nested = format!("{}0{}", "[".repeat(65), "]".repeat(65));
    for bytes in [
        &b"\xff"[..],
        b"",
        b"null true",
        b"{{",
        b"-0.0",
        b"9007199254740992",
        b"1e999",
        br#""\ud800""#,
        nested.as_bytes(),
    ] {
        assert_eq!(
            execute(&output_guest(bytes), Value::Null).await,
            Err(SandboxError::InvalidOutputJson)
        );
    }
}

#[tokio::test]
async fn unsafe_keys_are_blocked_at_every_depth() {
    for key in ["__proto__", "constructor", "prototype"] {
        for value in [
            json!({key: 1}),
            json!({"nested": [{"object": {key: null}}]}),
        ] {
            let wasm = output_guest(value.to_string().as_bytes());
            assert_eq!(
                execute(&wasm, Value::Null).await,
                Err(SandboxError::UnsafeOutputKey)
            );
        }
    }
}

#[tokio::test]
async fn secret_diagnostics_are_closed_for_keys_values_and_references() {
    let fake = "sk_live_1234567890abcdef";
    for (output, marker) in [
        (json!({"nested": [fake]}), fake),
        (json!({fake: 1}), fake),
        (json!("AKIAIOSFODNN7EXAMPLE"), "AKIAIOSFODNN7EXAMPLE"),
        (json!("Bearer AbcDEfghijkLmNop"), "AbcDEfghijkLmNop"),
        (json!("-----BEGIN PRIVATE KEY-----"), "PRIVATE KEY"),
        (
            json!({"access_token": "literal-sentinel"}),
            "literal-sentinel",
        ),
        (json!({"$secretRef": "bad-ref"}), "bad-ref"),
    ] {
        let wasm = output_guest(output.to_string().as_bytes());
        let err = execute(&wasm, Value::Null).await.unwrap_err();
        assert_eq!(err, SandboxError::OutputSecretDetected);
        assert_eq!(err.code(), "SANDBOX_OUTPUT_SECRET_DETECTED");
        assert_eq!(err.to_string(), err.code());
        for diagnostic in [format!("{err}"), format!("{err:?}")] {
            assert!(!diagnostic.contains(marker));
        }
    }
}

#[tokio::test]
async fn guest_output_and_compiled_transforms_cannot_create_secret_references() {
    for output in [
        json!({"$secretRef": "vault:orders/key"}),
        json!({"nested":[{"object":{"$secretRef": "vault:orders/key"}}]}),
        json!({"$secretRef": "vault:orders/key", "prefix":"Bearer "}),
        json!([{"$secretRef":null}]),
        json!({"$secretRef": {"value":false}}),
        json!({"$secretRef": 1}),
    ] {
        let wasm = output_guest(output.to_string().as_bytes());
        assert_eq!(
            execute(&wasm, Value::Null).await,
            Err(SandboxError::OutputSecretDetected)
        );
        assert_eq!(
            compile_transform_to_wasm(TransformSpec::Constant(output)),
            Err(SandboxError::OutputSecretDetected)
        );
    }
    assert_eq!(
        compile_transform_to_wasm(TransformSpec::Wrap {
            key: "$secretRef".into()
        }),
        Err(SandboxError::OutputSecretDetected)
    );
    let unsafe_output =
        output_guest(br#"{"$secretRef":"vault:orders/key","nested":[{"__proto__":0}]}"#);
    assert_eq!(
        execute(&unsafe_output, Value::Null).await,
        Err(SandboxError::UnsafeOutputKey)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_tenants_have_independent_globals_memory_and_fuel() {
    let wasm = guest(
        &format!("{MEMORY} (global $used (mut i32) (i32.const 0))"),
        ALLOC,
        "
        global.get $used if unreachable end
        i32.const 1024 i32.load8_u if unreachable end
        i32.const 1 global.set $used
        i32.const 1024 i32.const 1 i32.store8
        local.get 1 i64.extend_i32_u",
    );
    let sandbox = WasmSandbox::new();
    let baseline = sandbox
        .execute(&wasm, json!({"tenant": 10}), SandboxLimits::default())
        .await
        .unwrap();
    let mut tasks = JoinSet::new();
    for tenant in 11..43 {
        let sandbox = sandbox.clone();
        let wasm = wasm.clone();
        let limits = SandboxLimits {
            max_fuel: baseline.fuel_consumed,
            ..Default::default()
        };
        tasks.spawn(async move {
            let input = json!({"tenant": tenant});
            let result = sandbox.execute(&wasm, input.clone(), limits).await.unwrap();
            assert_eq!(result.output, input);
            assert_eq!(result.fuel_consumed, baseline.fuel_consumed);
            assert_eq!(result.output_bytes, baseline.output_bytes);
        });
    }
    while let Some(result) = tasks.join_next().await {
        result.unwrap();
    }
    assert_eq!(sandbox.cache().hits(), 32);
}

#[tokio::test]
async fn cloned_sandboxes_share_slots_and_wait_within_the_execution_deadline() {
    let sandbox = WasmSandbox::with_max_concurrency(2);
    let other = sandbox.clone();
    let spin = guest(MEMORY, ALLOC, "(loop (br 0)) unreachable");
    let echo = guest(MEMORY, ALLOC, ECHO);
    let long = SandboxLimits {
        max_fuel: HARD_MAX_FUEL,
        timeout_ms: HARD_MAX_TIMEOUT_MS,
        ..Default::default()
    };
    let short = SandboxLimits {
        timeout_ms: 1,
        ..Default::default()
    };

    let (first, second, waiting) = tokio::join!(
        biased;
        sandbox.execute(&spin, Value::Null, long.clone()),
        other.execute(&spin, Value::Null, long),
        sandbox.execute(&echo, json!(42), short),
    );
    assert_eq!(waiting, Err(SandboxError::TimedOut));
    assert_eq!(first, Err(SandboxError::OutOfFuel));
    assert_eq!(second, Err(SandboxError::OutOfFuel));
    assert!(
        !sandbox
            .cache()
            .contains_digest(&Sha256::digest(&echo).into())
    );
    let result = other
        .execute(&echo, json!(42), SandboxLimits::default())
        .await
        .unwrap();
    assert_eq!(result.output, json!(42));
}

#[tokio::test]
async fn compiled_transforms_are_deterministic_across_memory_boundaries() {
    let input = json!({"nested": ["🙂", true, 1.25, null], "text": "a".repeat(70_000)});
    let key = "escaped\"\\\n\t🦀".repeat(16);
    let constant = json!({"payload": "b".repeat(80_000)});
    for (spec, expected) in [
        (TransformSpec::Identity, input.clone()),
        (
            TransformSpec::Wrap { key: key.clone() },
            json!({(key): input}),
        ),
        (TransformSpec::Constant(constant.clone()), constant),
    ] {
        let wasm = compile_transform_to_wasm(&spec).unwrap();
        assert_eq!(compile_transform_to_wasm(spec).unwrap(), wasm);
        let result = execute(&wasm, input.clone()).await.unwrap();
        assert_eq!(result.output, expected);
        assert_eq!(
            result.output_bytes,
            serde_json::to_vec(&expected).unwrap().len()
        );
        assert!(result.fuel_consumed > 0);
    }
}

#[test]
fn invalid_constants_keys_and_operands_are_rejected_before_emission() {
    let fake = "sk_live_1234567890abcdef";
    for key in ["__proto__", "prototype", "constructor", ""] {
        assert_eq!(
            compile_transform_to_wasm(TransformSpec::Wrap { key: key.into() }),
            Err(SandboxError::UnsafeOutputKey)
        );
    }
    for key in ["api_key", fake] {
        assert_eq!(
            compile_transform_to_wasm(TransformSpec::Wrap { key: key.into() }),
            Err(SandboxError::OutputSecretDetected)
        );
    }
    for (value, error) in [
        (
            json!({"a": [{"constructor": null}]}),
            SandboxError::UnsafeOutputKey,
        ),
        (json!({"a": [fake]}), SandboxError::OutputSecretDetected),
        (
            json!({"password": "text"}),
            SandboxError::OutputSecretDetected,
        ),
        (json!(-0.0), SandboxError::InvalidOutputJson),
        (json!(9007199254740992_i64), SandboxError::InvalidOutputJson),
    ] {
        assert_eq!(
            compile_transform_to_wasm(TransformSpec::Constant(value)),
            Err(error)
        );
    }
    for operand in [i64::MIN, i64::MAX] {
        assert_eq!(
            compile_transform_to_wasm(TransformSpec::IntArithmetic {
                op: ArithmeticOp::Mul,
                operand
            }),
            Err(SandboxError::InvalidOutputJson)
        );
    }
}

#[tokio::test]
async fn signed_decimal_guest_matches_checked_host_arithmetic() {
    use ArithmeticOp::*;
    use flows_kernel::canonical::MAX_SAFE_INTEGER as MAX;
    let sandbox = WasmSandbox::new();
    for (op, operand) in [
        (Add, 17),
        (Sub, -128),
        (Mul, -4),
        (Mul, 0),
        (Add, -MAX),
        (Sub, MAX),
        (Mul, MAX),
        (Mul, 1 << 32),
        (Add, 0),
    ] {
        let wasm = compile_transform_to_wasm(TransformSpec::IntArithmetic { op, operand }).unwrap();
        for input in [
            0,
            1,
            -1,
            -17,
            9,
            -1000,
            1 << 32,
            MAX,
            -MAX,
            MAX / 4,
            -(MAX / 4) - 1,
        ] {
            let expected = match op {
                Add => input.checked_add(operand),
                Sub => input.checked_sub(operand),
                Mul => input.checked_mul(operand),
            }
            .filter(|n| n.unsigned_abs() <= MAX as u64);
            let result = sandbox
                .execute(&wasm, json!(input), SandboxLimits::default())
                .await;
            match expected {
                Some(n) => {
                    let result = result.unwrap();
                    assert_eq!(result.output, json!(n));
                    assert_eq!(result.output_bytes, n.to_string().len());
                }
                None => assert_eq!(result, Err(SandboxError::Trap)),
            }
        }
    }
}

#[tokio::test]
async fn arithmetic_validates_the_input_before_even_multiplying_by_zero() {
    let wasm = compile_transform_to_wasm(TransformSpec::IntArithmetic {
        op: ArithmeticOp::Mul,
        operand: 0,
    })
    .unwrap();
    for input in [
        json!(1.0),
        json!(1.5),
        json!(-0.0),
        json!("2"),
        json!(true),
        json!(null),
        json!([42]),
        json!({}),
        json!(9007199254740992_i64),
        json!(i64::MIN),
        json!(u64::MAX),
    ] {
        assert_eq!(execute(&wasm, input).await, Err(SandboxError::Trap));
    }
}

#[tokio::test]
async fn cache_recency_is_based_on_actual_access_and_zero_capacity_disables_it() {
    let sandbox = WasmSandbox::with_cache_capacity(2);
    let modules =
        [1, 2, 3].map(|n| compile_transform_to_wasm(TransformSpec::Constant(json!(n))).unwrap());
    let [a, b, c] = modules.each_ref().map(|wasm| Sha256::digest(wasm).into());
    for index in [0, 1, 0, 2] {
        let output = sandbox
            .execute(&modules[index], Value::Null, SandboxLimits::default())
            .await
            .unwrap();
        assert_eq!(output.output, json!(index + 1));
    }
    let cache = sandbox.cache();
    assert!(cache.contains_digest(&a));
    assert!(!cache.contains_digest(&b));
    assert!(cache.contains_digest(&c));
    assert_eq!(
        (cache.len(), cache.capacity(), cache.hits(), cache.misses()),
        (2, 2, 1, 3)
    );
    cache.clear();
    assert!(cache.is_empty());
    assert_eq!((cache.hits(), cache.misses()), (0, 0));

    let disabled = WasmSandbox::with_cache_capacity(0);
    for _ in 0..2 {
        disabled
            .execute(&modules[0], Value::Null, SandboxLimits::default())
            .await
            .unwrap();
    }
    assert_eq!(
        disabled.cache_stats(),
        CacheStats {
            len: 0,
            capacity: 0,
            hits: 0,
            misses: 2
        }
    );
}

#[tokio::test]
async fn cached_module_still_enforces_tighter_per_call_limits() {
    let wasm = guest(
        r#"(memory (export "memory") 4) (table 8 funcref)"#,
        ALLOC,
        ECHO,
    );
    let sandbox = WasmSandbox::new();
    let baseline = sandbox
        .execute(&wasm, json!("hello"), SandboxLimits::default())
        .await
        .unwrap();
    assert_eq!(baseline.output, json!("hello"));
    assert_eq!(sandbox.cache().len(), 1);

    let tighter_module = SandboxLimits {
        max_module_bytes: wasm.len() - 1,
        ..Default::default()
    };
    assert_eq!(
        sandbox.execute(&wasm, json!("hello"), tighter_module).await,
        Err(SandboxError::ModuleTooLarge)
    );

    let tighter_memory = SandboxLimits {
        max_memory_bytes: 2 * 65_536,
        ..Default::default()
    };
    assert_eq!(
        sandbox.execute(&wasm, json!("hello"), tighter_memory).await,
        Err(SandboxError::MemoryLimitExceeded)
    );

    let tighter_table = SandboxLimits {
        max_table_elements: 4,
        ..Default::default()
    };
    assert_eq!(
        sandbox.execute(&wasm, json!("hello"), tighter_table).await,
        Err(SandboxError::Trap)
    );

    let tighter_output = SandboxLimits {
        max_output_bytes: 4,
        ..Default::default()
    };
    assert_eq!(
        sandbox.execute(&wasm, json!("hello"), tighter_output).await,
        Err(SandboxError::OutputTooLarge)
    );

    let tighter_fuel = SandboxLimits {
        max_fuel: baseline.fuel_consumed - 1,
        ..Default::default()
    };
    assert_eq!(
        sandbox.execute(&wasm, json!("hello"), tighter_fuel).await,
        Err(SandboxError::OutOfFuel)
    );
    assert_eq!(sandbox.cache().hits(), 4);
    assert_eq!(sandbox.cache().misses(), 1);
}

#[tokio::test]
async fn cached_sources_do_not_reuse_inputs_or_bypass_per_call_limits() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let sandbox = WasmSandbox::with_cache_capacity(2);
    let spec = TransformSpec::Wrap {
        key: "value".into(),
    };
    let bytes = compile_transform_to_wasm(&spec).unwrap();
    let encoded = STANDARD.encode(&bytes);
    for i in 1..=2 {
        let transformed = sandbox
            .execute_transform(&spec, json!(i), SandboxLimits::default())
            .await
            .unwrap();
        let decoded = sandbox
            .execute_base64(&encoded, json!(i), SandboxLimits::default())
            .await
            .unwrap();
        assert_eq!(transformed.output, json!({"value": i}));
        assert_eq!(transformed, decoded);
    }
    assert_eq!(
        sandbox.cache_stats(),
        CacheStats {
            len: 2,
            capacity: 2,
            hits: 2,
            misses: 2
        }
    );

    let tight = SandboxLimits {
        max_module_bytes: bytes.len() - 1,
        ..Default::default()
    };
    assert_eq!(
        sandbox
            .execute_transform(&spec, Value::Null, tight.clone())
            .await,
        Err(SandboxError::ModuleTooLarge)
    );
    assert_eq!(
        sandbox.execute_base64(&encoded, Value::Null, tight).await,
        Err(SandboxError::ModuleTooLarge)
    );
    assert_eq!(
        sandbox
            .execute_base64("!!!", Value::Null, SandboxLimits::default())
            .await,
        Err(SandboxError::CompilationFailed)
    );
    let invalid = TransformSpec::Wrap {
        key: "$secretRef".into(),
    };
    assert_eq!(
        sandbox
            .execute_transform(&invalid, Value::Null, SandboxLimits::default())
            .await,
        Err(SandboxError::OutputSecretDetected)
    );
    assert_eq!(sandbox.cache().len(), 2);
}

#[tokio::test]
async fn caller_drop_releases_the_only_slot_without_waiting_for_fuel_exhaustion() {
    let sandbox = WasmSandbox::with_max_concurrency(1);
    let spin = guest(MEMORY, ALLOC, "(loop (br 0)) unreachable");
    let quick = guest(MEMORY, ALLOC, ECHO);
    let long = SandboxLimits {
        max_fuel: HARD_MAX_FUEL,
        timeout_ms: HARD_MAX_TIMEOUT_MS,
        ..Default::default()
    };
    tokio::select! {
        biased;
        result = sandbox.execute(&spin, Value::Null, long) => panic!("unexpected completion {result:?}"),
        _ = std::future::ready(()) => (),
    }
    let limits = SandboxLimits {
        timeout_ms: 100,
        ..Default::default()
    };
    let result = sandbox.execute(&quick, json!(42), limits).await.unwrap();
    assert_eq!(result.output, json!(42));
}

#[tokio::test]
async fn cached_base64_alloc_respects_a_one_millisecond_deadline() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let sandbox = WasmSandbox::new();
    let spin = STANDARD.encode(guest(MEMORY, "(loop (br 0)) unreachable", ECHO));
    let limited = SandboxLimits {
        max_fuel: 8192,
        ..Default::default()
    };
    assert_eq!(
        sandbox.execute_base64(&spin, Value::Null, limited).await,
        Err(SandboxError::OutOfFuel)
    );
    let deadline = SandboxLimits {
        max_fuel: HARD_MAX_FUEL,
        timeout_ms: 1,
        ..Default::default()
    };
    assert_eq!(
        sandbox.execute_base64(&spin, Value::Null, deadline).await,
        Err(SandboxError::TimedOut)
    );
    assert_eq!(sandbox.cache().hits(), 1);
}

#[tokio::test]
async fn cached_arithmetic_uses_the_same_budget_and_fresh_store_as_cold_execution() {
    let sandbox = WasmSandbox::new();
    let spec = TransformSpec::IntArithmetic {
        op: ArithmeticOp::Mul,
        operand: 108,
    };
    let cold = sandbox
        .execute_transform(&spec, json!(100), SandboxLimits::default())
        .await
        .unwrap();
    assert_eq!(cold.output, json!(10800));
    let exact = SandboxLimits {
        max_fuel: cold.fuel_consumed,
        ..Default::default()
    };
    assert_eq!(
        sandbox
            .execute_transform(&spec, json!(100), exact.clone())
            .await
            .unwrap(),
        cold
    );
    let short = SandboxLimits {
        max_fuel: exact.max_fuel - 1,
        ..exact
    };
    assert_eq!(
        sandbox.execute_transform(&spec, json!(100), short).await,
        Err(SandboxError::OutOfFuel)
    );
    let tight_memory = SandboxLimits {
        max_memory_bytes: 1,
        ..Default::default()
    };
    assert_eq!(
        sandbox
            .execute_transform(&spec, json!(100), tight_memory)
            .await,
        Err(SandboxError::MemoryLimitExceeded)
    );
    assert_eq!(sandbox.cache().hits(), 3);
}
