use flows_sandbox::{
    HARD_MAX_FUEL, JsLanguage, JsSource, SandboxError, SandboxLimits, WasmSandbox,
};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};

fn test_limits() -> SandboxLimits {
    SandboxLimits {
        timeout_ms: 1_500,
        ..Default::default()
    }
}

async fn eval_js(code: &str, input: Value) -> Result<Value, SandboxError> {
    let sandbox = WasmSandbox::new();
    let res = sandbox
        .execute_js(&JsSource::javascript(code), input, test_limits())
        .await?;
    Ok(res.output)
}

async fn eval_ts(code: &str, input: Value) -> Result<Value, SandboxError> {
    let sandbox = WasmSandbox::new();
    let res = sandbox
        .execute_js(&JsSource::typescript(code), input, test_limits())
        .await?;
    Ok(res.output)
}

#[tokio::test]
async fn supports_all_js_and_ts_authoring_styles_and_caches_compilation() {
    let sandbox = WasmSandbox::with_cache_capacity(8);

    let ts_module = JsSource::typescript(
        r#"
        interface OrderItem { sku: string; priceCents: number; qty: number; }
        interface Order { id: string; items: OrderItem[]; tier?: "vip" | "standard"; }
        export default function run(input: Order): { orderId: string; totalCents: number; isVip: boolean } {
          const totalCents = input.items.reduce((acc, item) => acc + item.priceCents * item.qty, 0);
          return { orderId: input.id, totalCents, isVip: input.tier === "vip" || totalCents >= 10000 };
        }
        "#,
    );
    let payload = json!({
        "id": "ord_42",
        "items": [{"sku": "A", "priceCents": 3500, "qty": 2}, {"sku": "B", "priceCents": 4000, "qty": 1}],
        "tier": "standard"
    });
    let first = sandbox
        .execute_js(&ts_module, payload.clone(), test_limits())
        .await
        .unwrap();
    assert_eq!(
        first.output,
        json!({"orderId": "ord_42", "totalCents": 11000, "isVip": true})
    );
    assert_eq!(sandbox.js_cache_stats().misses, 1);
    assert_eq!(sandbox.js_cache_stats().hits, 0);

    let second = sandbox
        .execute_js(
            &ts_module,
            json!({"id": "ord_43", "items": [{"sku": "C", "priceCents": 500, "qty": 1}]}),
            SandboxLimits::default(),
        )
        .await
        .unwrap();
    assert_eq!(
        second.output,
        json!({"orderId": "ord_43", "totalCents": 500, "isVip": false})
    );
    assert_eq!(sandbox.js_cache_stats().hits, 1);

    assert_eq!(
        eval_js(
            "export default (input) => ({ doubled: input.n * 2 });",
            json!({"n": 21})
        )
        .await
        .unwrap(),
        json!({"doubled": 42})
    );

    assert_eq!(
        eval_ts(
            "type Payload = { tags: string[] }; function run(input: Payload) { return { upper: input.tags.map(t => t.toUpperCase()) }; }",
            json!({"tags": ["vip", "rush"]})
        )
        .await
        .unwrap(),
        json!({"upper": ["VIP", "RUSH"]})
    );

    assert_eq!(
        eval_js(
            "const sum = input.values.reduce((a, b) => a + b, 0); return { sum, count: input.values.length };",
            json!({"values": [10, 20, 12]})
        )
        .await
        .unwrap(),
        json!({"sum": 42, "count": 3})
    );

    // Template literals containing long operator sequences (e.g. 80 hyphens) compile cleanly.
    let dashes = "-".repeat(80);
    assert_eq!(
        eval_js(
            &format!("const tag = 'ok'; return `${{tag}}:{dashes}`;"),
            Value::Null
        )
        .await
        .unwrap(),
        json!(format!("ok:{dashes}"))
    );
}

#[tokio::test]
async fn isolates_capabilities_imports_exports_and_cross_call_globals() {
    for bad in [
        r#"import fs from "fs"; export default function run() { return {}; }"#,
        r#"export default function run() { return import("fs"); }"#,
        r#"export const leaked = 1; export default function run() { return {}; }"#,
        r#"export { foo } from "os"; export default function run() { return {}; }"#,
        r#"export * from "os"; export default function run() { return {}; }"#,
        r#"return import("node:fs");"#,
    ] {
        assert_eq!(
            eval_js(bad, Value::Null).await,
            Err(SandboxError::DisallowedImport),
            "expected DisallowedImport for {bad}"
        );
    }
    assert_eq!(
        eval_ts(
            r#"import fs = require("fs"); export default function run() { return {}; }"#,
            Value::Null
        )
        .await,
        Err(SandboxError::DisallowedImport)
    );

    assert_eq!(
        eval_js(
            "return 1; }; export default function evil() { return 2; } {",
            Value::Null
        )
        .await,
        Err(SandboxError::CompilationFailed)
    );

    // Zero host globals: no process, fetch, require, direct global eval, performance, Deno, Bun.
    let probe = eval_js(
        r#"return {
            hasProcess: typeof process !== "undefined",
            hasFetch: typeof fetch !== "undefined",
            hasRequire: typeof require !== "undefined",
            hasEval: typeof eval !== "undefined",
            hasPerformance: typeof performance !== "undefined",
            hasDeno: typeof Deno !== "undefined",
            hasBun: typeof Bun !== "undefined"
        };"#,
        Value::Null,
    )
    .await
    .unwrap();
    assert_eq!(
        probe,
        json!({
            "hasProcess": false,
            "hasFetch": false,
            "hasRequire": false,
            "hasEval": false,
            "hasPerformance": false,
            "hasDeno": false,
            "hasBun": false
        })
    );

    let sandbox = WasmSandbox::new();
    let writer = JsSource::javascript("globalThis.leaked = 'tenant-a'; return { ok: true };");
    let reader = JsSource::javascript("return { leaked: typeof globalThis.leaked };");
    assert_eq!(
        sandbox
            .execute_js(&writer, Value::Null, test_limits())
            .await
            .unwrap()
            .output,
        json!({"ok": true})
    );
    assert_eq!(
        sandbox
            .execute_js(&reader, Value::Null, test_limits())
            .await
            .unwrap()
            .output,
        json!({"leaked": "undefined"})
    );
}

#[tokio::test]
async fn enforces_memory_stack_fuel_timeout_and_redos_limits() {
    let sandbox = WasmSandbox::with_cache_and_concurrency(8, 1);

    for bomb in [
        "return 'x'.repeat(50_000_000);",
        "const buf = new Uint8Array(50_000_000); return buf.length;",
        "const arr = []; while (true) { arr.push('x'.repeat(32768)); }",
    ] {
        let res = sandbox
            .execute_js(
                &JsSource::javascript(bomb),
                Value::Null,
                SandboxLimits {
                    max_fuel: HARD_MAX_FUEL,
                    max_memory_bytes: 4 * 1024 * 1024,
                    timeout_ms: 2_000,
                    ..Default::default()
                },
            )
            .await;
        assert_eq!(
            res,
            Err(SandboxError::MemoryLimitExceeded),
            "expected MemoryLimitExceeded for {bomb}"
        );
    }

    assert_eq!(
        eval_js(
            "function boom(n) { return boom(n + 1); } return boom(0);",
            Value::Null
        )
        .await,
        Err(SandboxError::Trap)
    );

    assert_eq!(
        sandbox
            .execute_js(
                &JsSource::javascript("while (true) {}"),
                Value::Null,
                SandboxLimits {
                    max_fuel: 2_000,
                    timeout_ms: 2_000,
                    ..Default::default()
                },
            )
            .await,
        Err(SandboxError::OutOfFuel)
    );

    let started = Instant::now();
    assert_eq!(
        sandbox
            .execute_js(
                &JsSource::javascript("while (true) {}"),
                Value::Null,
                SandboxLimits {
                    max_fuel: HARD_MAX_FUEL,
                    timeout_ms: 50,
                    ..Default::default()
                },
            )
            .await,
        Err(SandboxError::TimedOut)
    );
    assert!(started.elapsed().as_millis() < 1_500);

    // Promise constructor interrupt-swallow is hard-killed at deadline and releases permit.
    assert_eq!(
        sandbox
            .execute_js(
                &JsSource::javascript("for (;;) { new Promise(() => { for (;;) {} }); }"),
                Value::Null,
                SandboxLimits {
                    max_fuel: HARD_MAX_FUEL,
                    timeout_ms: 80,
                    ..Default::default()
                },
            )
            .await,
        Err(SandboxError::TimedOut)
    );

    // Native BigInt CPU loop is hard-killed at deadline and releases permit.
    assert_eq!(
        sandbox
            .execute_js(
                &JsSource::javascript("const b = 2n ** 500000n; for (;;) { b * b; }"),
                Value::Null,
                SandboxLimits {
                    max_fuel: HARD_MAX_FUEL,
                    timeout_ms: 80,
                    ..Default::default()
                },
            )
            .await,
        Err(SandboxError::TimedOut)
    );

    // Deeply nested / unary / binary AST bombs fail compilation without aborting host.
    for bomb in [
        format!("return {}{}", "[".repeat(100_000), "]".repeat(100_000)),
        format!("return {}1", "!".repeat(200_000)),
        format!("return 1{}", "+1".repeat(100_000)),
    ] {
        assert_eq!(
            sandbox
                .execute_js(
                    &JsSource::javascript(bomb),
                    Value::Null,
                    SandboxLimits {
                        timeout_ms: 1_000,
                        ..Default::default()
                    },
                )
                .await,
            Err(SandboxError::CompilationFailed)
        );
    }

    assert_eq!(
        sandbox
            .execute_js(
                &JsSource::javascript("return { ok: true };"),
                Value::Null,
                SandboxLimits {
                    timeout_ms: 1_000,
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .output,
        json!({"ok": true})
    );

    let redos = sandbox
        .execute_js(
            &JsSource::javascript(r#"return /^(a+)+$/.test("a".repeat(36) + "!");"#),
            Value::Null,
            SandboxLimits {
                max_fuel: HARD_MAX_FUEL,
                timeout_ms: 80,
                ..Default::default()
            },
        )
        .await;
    assert!(
        matches!(redos, Err(SandboxError::TimedOut | SandboxError::OutOfFuel)),
        "expected ReDoS interruption, got {redos:?}"
    );
}

#[tokio::test]
async fn rejects_lossy_values_non_enumerable_getters_spoofed_errors_and_handles_boundary_sizes() {
    for invalid in [
        "export default async function run() { return { ok: true }; }",
        "return Promise.resolve({ ok: true });",
        "return { p: Promise.resolve(1) };",
        "return undefined;",
        "return [undefined];",
        "return [1, , 3];",
        "const a = [1]; a.extra = 2; return a;",
        "const a = [1]; Object.defineProperty(a, 'hidden', { value: 2, enumerable: false }); return a;",
        "const a = []; Object.defineProperty(a, 0, { get() { return 1; }, enumerable: true }); return a;",
        "const o = { id: 1 }; Object.defineProperty(o, 'total', { value: 42, enumerable: false }); return o;",
        "return { get x() { return 1; } };",
        "const o = {}; Object.defineProperty(o, Symbol('hidden'), { value: 1, enumerable: false }); return o;",
        "return NaN;",
        "return { v: NaN };",
        "return Infinity;",
        "return -Infinity;",
        "return -0;",
        "return { z: -0 };",
        "return () => 1;",
        "return new Map([['a', 1]]);",
        "return new Set([1, 2]);",
        "return new Date(NaN);",
        "return /abc/;",
        "return new Uint8Array([1, 2]);",
        "class Box { constructor() { this.x = 1; } } return new Box();",
        "return { toJSON() { return { ok: true }; } };",
        "const s = Symbol('k'); return { [s]: 1 };",
        "const a = {}; a.self = a; return a;",
    ] {
        assert_eq!(
            eval_js(invalid, Value::Null).await,
            Err(SandboxError::InvalidOutputJson),
            "expected InvalidOutputJson for {invalid}"
        );
    }

    assert_eq!(
        eval_js(
            "const o = Object.create(null); o.ok = true; return o;",
            Value::Null
        )
        .await
        .unwrap(),
        json!({"ok": true})
    );

    // Exact boundary outputs: 1-byte integer under 1-byte limit, 132,001-byte array
    // and 240,002-byte heavily escaped quote string under default 256 KiB output limit.
    let sandbox = WasmSandbox::with_cache_capacity(8);
    assert_eq!(
        sandbox
            .execute_js(
                &JsSource::javascript("return 0;"),
                Value::Null,
                SandboxLimits {
                    max_output_bytes: 1,
                    timeout_ms: 1_500,
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .output,
        json!(0)
    );
    let large_array = sandbox
        .execute_js(
            &JsSource::javascript("return Array(66000).fill(0);"),
            Value::Null,
            SandboxLimits {
                max_fuel: HARD_MAX_FUEL,
                max_memory_bytes: 16 * 1024 * 1024,
                timeout_ms: 2_000,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(large_array.output_bytes, 132_001);

    // 120,000 quotes serialize as 240,002 JSON bytes (`"\"\"..."`). Binary stdout
    // framing must pass it cleanly without JSON double-escaping inflation.
    let escaped_quotes = sandbox
        .execute_js(
            &JsSource::javascript("return '\"'.repeat(120000);"),
            Value::Null,
            SandboxLimits {
                max_fuel: HARD_MAX_FUEL,
                timeout_ms: 2_000,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(escaped_quotes.output_bytes, 240_002);

    // 34,000 `{"":1}` objects = 68,001 JSON values (238,001 bytes), which exceeded 100k when
    // object keys were double-counted as values, and succeeds cleanly with separated key-byte accounting.
    let many_objects = sandbox
        .execute_js(
            &JsSource::javascript(
                "const out = []; for (let i = 0; i < 34000; i++) out.push({ '': 1 }); return out;",
            ),
            Value::Null,
            SandboxLimits {
                max_fuel: HARD_MAX_FUEL,
                max_memory_bytes: 16 * 1024 * 1024,
                timeout_ms: 2_000,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(many_objects.output_bytes, 238_001);

    // 100,000 elements (100,001 values including outer array) stays mapped to OutputTooLarge.
    assert_eq!(
        sandbox
            .execute_js(
                &JsSource::javascript("return Array(100000).fill(0);"),
                Value::Null,
                SandboxLimits {
                    max_fuel: HARD_MAX_FUEL,
                    max_memory_bytes: 16 * 1024 * 1024,
                    timeout_ms: 2_000,
                    ..Default::default()
                },
            )
            .await,
        Err(SandboxError::OutputTooLarge)
    );

    assert_eq!(
        eval_js(
            r#"const o = {}; Object.defineProperty(o, "__proto__", { value: { admin: true }, enumerable: true }); return o;"#,
            Value::Null
        )
        .await,
        Err(SandboxError::UnsafeOutputKey)
    );
    assert_eq!(
        eval_js(r#"return { constructor: { prototype: {} } };"#, Value::Null).await,
        Err(SandboxError::UnsafeOutputKey)
    );

    assert_eq!(
        eval_js(
            r#"return { token: "sk_live_1234567890abcdef123456" };"#,
            Value::Null
        )
        .await,
        Err(SandboxError::OutputSecretDetected)
    );
    assert_eq!(
        eval_js(r#"return { "$secretRef": "env:API_KEY" };"#, Value::Null).await,
        Err(SandboxError::OutputSecretDetected)
    );

    for spoof in [
        r#"throw Object.assign(new Error("out of memory"), { name: "SyntaxError" });"#,
        r#"throw Object.assign(new Error("out of memory"), { name: "InternalError" });"#,
        r#"throw { name: "SyntaxError", message: "out of memory" };"#,
        r#"throw new SyntaxError("fake");"#,
        r#"throw null;"#,
    ] {
        assert_eq!(
            eval_js(spoof, Value::Null).await,
            Err(SandboxError::Trap),
            "expected Trap for spoof {spoof}"
        );
    }

    assert_eq!(
        eval_js(
            "export default function run(a, a) { return a; }",
            Value::Null
        )
        .await,
        Err(SandboxError::CompilationFailed)
    );
    assert_eq!(
        eval_ts("export default interface Foo { x: number; }", Value::Null).await,
        Err(SandboxError::MissingExport)
    );

    assert_eq!(
        sandbox
            .execute_js(
                &JsSource::javascript("return { pad: 'a'.repeat(4096) };"),
                Value::Null,
                SandboxLimits {
                    max_output_bytes: 512,
                    timeout_ms: 1_500,
                    ..Default::default()
                },
            )
            .await,
        Err(SandboxError::OutputTooLarge)
    );
    assert_eq!(
        sandbox
            .execute_js(
                &JsSource::javascript("return { ok: true };"),
                json!({"big": "x".repeat(2048)}),
                SandboxLimits {
                    max_input_bytes: 256,
                    timeout_ms: 1_500,
                    ..Default::default()
                },
            )
            .await,
        Err(SandboxError::InputTooLarge)
    );

    let padded = JsSource::javascript(format!(
        "const pad = '{}'; return {{ len: pad.length }};",
        "a".repeat(200)
    ));
    assert_eq!(
        sandbox
            .execute_js(
                &padded,
                Value::Null,
                SandboxLimits {
                    max_module_bytes: 1024,
                    timeout_ms: 1_500,
                    ..Default::default()
                },
            )
            .await
            .unwrap()
            .output,
        json!({"len": 200})
    );
    assert_eq!(
        sandbox
            .execute_js(
                &padded,
                Value::Null,
                SandboxLimits {
                    max_module_bytes: 100,
                    timeout_ms: 1_500,
                    ..Default::default()
                },
            )
            .await,
        Err(SandboxError::ModuleTooLarge)
    );

    let err = eval_js(
        r#"throw new Error("secret sk_live_1234567890abcdef123456");"#,
        Value::Null,
    )
    .await
    .unwrap_err();
    assert_eq!(err, SandboxError::Trap);
    assert!(!err.to_string().contains("sk_live_"));

    assert_eq!(JsLanguage::parse_label("js"), Some(JsLanguage::JavaScript));
    assert_eq!(JsLanguage::parse_label("ts"), Some(JsLanguage::TypeScript));
    assert_eq!(JsLanguage::parse_label("python"), None);
}

#[test]
fn cold_typescript_prep_runs_off_async_executor_and_cancellation_reaps_child_before_releasing_guard()
 {
    let rt = tokio::runtime::Builder::new_current_thread()
        .max_blocking_threads(1)
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(async {
        let sandbox = WasmSandbox::with_cache_and_concurrency(8, 1);
        let source = JsSource::typescript(
            "export default function run(input: { x: number }): { y: number } { return { y: input.x + 1 }; }",
        );

        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let blocker = tokio::task::spawn_blocking(move || {
            let _ = started_tx.send(());
            let _ = release_rx.blocking_recv();
        });
        started_rx.await.unwrap();

        let cold = sandbox.execute_js(
            &source,
            json!({"x": 41}),
            SandboxLimits {
                timeout_ms: 2_000,
                ..Default::default()
            },
        );
        tokio::pin!(cold);

        for _ in 0..3 {
            tokio::select! {
                biased;
                res = &mut cold => panic!("cold JS/TS unexpectedly completed inline: {res:?}"),
                _ = tokio::task::yield_now() => {}
            }
        }
        assert_eq!(sandbox.js_cache_stats().misses, 0);

        release_tx.send(()).unwrap();
        blocker.await.unwrap();
        assert_eq!(cold.await.unwrap().output, json!({"y": 42}));
        assert_eq!(sandbox.js_cache_stats().misses, 1);

        // External cancellation keeps the caller's guard owned by the supervising task
        // until SIGKILL + child.wait() completes, then releases both permits cleanly.
        let guard_dropped = Arc::new(AtomicBool::new(false));
        let (drop_tx, drop_rx) = tokio::sync::oneshot::channel::<()>();
        struct Guard {
            flag: Arc<AtomicBool>,
            tx: Option<tokio::sync::oneshot::Sender<()>>,
        }
        impl Drop for Guard {
            fn drop(&mut self) {
                self.flag.store(true, Ordering::Release);
                if let Some(tx) = self.tx.take() {
                    let _ = tx.send(());
                }
            }
        }

        let spin = JsSource::javascript("for (;;) { new Promise(() => { for (;;) {} }); }");
        let spinning = sandbox.execute_js_with_guard(
            &spin,
            Value::Null,
            SandboxLimits {
                max_fuel: HARD_MAX_FUEL,
                timeout_ms: 5_000,
                ..Default::default()
            },
            Guard {
                flag: Arc::clone(&guard_dropped),
                tx: Some(drop_tx),
            },
        );
        let cancelled = tokio::time::timeout(Duration::from_millis(80), spinning).await;
        assert!(
            cancelled.is_err(),
            "expected outer timeout to cancel in-flight execution"
        );
        // Guard is NOT prematurely dropped synchronously with caller cancellation; it drops
        // once the supervisor kills and reaps the child.
        tokio::time::timeout(Duration::from_secs(2), drop_rx)
            .await
            .expect("supervisor must kill and reap child and release guard promptly")
            .unwrap();
        assert!(guard_dropped.load(Ordering::Acquire));

        let recovered = sandbox
            .execute_js(
                &source,
                json!({"x": 99}),
                SandboxLimits {
                    timeout_ms: 2_000,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(recovered.output, json!({"y": 100}));
    });
}

#[tokio::test]
async fn standby_pool_preserves_single_use_isolation_and_tight_memory_limits() {
    let sandbox = WasmSandbox::with_cache_and_concurrency(8, 4);
    let writer = JsSource::javascript(
        "globalThis.tenantSecret = input.tag; return { tag: input.tag, prev: typeof globalThis.prev };",
    );
    let probe = JsSource::javascript("return { leaked: typeof globalThis.tenantSecret };");

    for i in 0..8 {
        let tag = format!("tenant-{i}");
        let res = sandbox
            .execute_js(&writer, json!({"tag": tag}), test_limits())
            .await
            .unwrap();
        assert_eq!(
            res.output,
            json!({"tag": format!("tenant-{i}"), "prev": "undefined"})
        );

        let check = sandbox
            .execute_js(&probe, Value::Null, test_limits())
            .await
            .unwrap();
        assert_eq!(check.output, json!({"leaked": "undefined"}));
    }

    for _ in 0..40 {
        if sandbox.js_standby_hits() > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
        let check = sandbox
            .execute_js(&probe, Value::Null, test_limits())
            .await
            .unwrap();
        assert_eq!(check.output, json!({"leaked": "undefined"}));
    }
    assert!(
        sandbox.js_standby_hits() > 0,
        "expected at least one pre-warmed standby checkout"
    );

    let tight = sandbox
        .execute_js(
            &JsSource::javascript("return 1;"),
            Value::Null,
            SandboxLimits {
                max_memory_bytes: 1024,
                timeout_ms: 1_500,
                ..Default::default()
            },
        )
        .await;
    assert_eq!(tight, Err(SandboxError::MemoryLimitExceeded));
}

#[tokio::test]
async fn developer_ergonomics_console_web_helpers_json_normalization_regex_and_diagnostics() {
    assert_eq!(
        eval_js(
            r#"
            for (let i = 0; i < 200; i++) {
                console.log("line", i, { ok: true });
                console.warn("warn");
                console.info("info");
                console.error("err");
            }
            return { ok: true };
            "#,
            Value::Null
        )
        .await
        .unwrap(),
        json!({"ok": true})
    );

    assert_eq!(
        eval_js(
            r#"
            return {
                id: "ord_1",
                note: undefined,
                createdAt: new Date(0),
                nested: { keep: 1, drop: undefined, at: new Date("2026-01-02T03:04:05.678Z") }
            };
            "#,
            Value::Null
        )
        .await
        .unwrap(),
        json!({
            "id": "ord_1",
            "createdAt": "1970-01-01T00:00:00.000Z",
            "nested": { "keep": 1, "at": "2026-01-02T03:04:05.678Z" }
        })
    );

    assert_eq!(
        eval_js(
            r#"
            const encoded = btoa("hello:world");
            const decoded = atob(encoded);
            const te = new TextEncoder();
            const td = new TextDecoder();
            const roundtrip = td.decode(te.encode("café 🚀"));
            const u = new URL("https://shop.example.com/orders?status=open&tag=vip");
            u.searchParams.append("tag", "rush");
            u.searchParams.set("page", "2");
            const sp = new URLSearchParams({ a: "1", b: "two words" });
            return {
                encoded,
                decoded,
                roundtrip,
                host: u.hostname,
                path: u.pathname,
                tags: u.searchParams.getAll("tag"),
                href: u.href,
                qs: sp.toString()
            };
            "#,
            Value::Null
        )
        .await
        .unwrap(),
        json!({
            "encoded": "aGVsbG86d29ybGQ=",
            "decoded": "hello:world",
            "roundtrip": "café 🚀",
            "host": "shop.example.com",
            "path": "/orders",
            "tags": ["vip", "rush"],
            "href": "https://shop.example.com/orders?status=open&tag=vip&tag=rush&page=2",
            "qs": "a=1&b=two+words"
        })
    );

    assert_eq!(
        eval_js(
            r#"
            const stripped = input.text.replace(/"/g, "'").replace(/['\[\(]/g, "_");
            const hasQuote = /"/.test(input.text);
            return { stripped, hasQuote };
            "#,
            json!({"text": "a\"b[c(d"})
        )
        .await
        .unwrap(),
        json!({"stripped": "a_b_c_d", "hasQuote": true})
    );

    let sandbox = WasmSandbox::new();
    let runtime_err = sandbox
        .execute_js_detailed(
            &JsSource::javascript("const x = undefined; return x.sku;"),
            Value::Null,
            test_limits(),
        )
        .await
        .unwrap_err();
    assert_eq!(runtime_err.error, SandboxError::Trap);
    assert!(
        runtime_err
            .detail
            .as_deref()
            .is_some_and(|d| d.contains("TypeError") && d.len() <= 256),
        "expected sanitized TypeError detail, got {runtime_err:?}"
    );

    let secret_err = sandbox
        .execute_js_detailed(
            &JsSource::javascript(
                r#"throw new Error("failed with sk_live_1234567890abcdef123456");"#,
            ),
            Value::Null,
            test_limits(),
        )
        .await
        .unwrap_err();
    assert_eq!(secret_err.error, SandboxError::Trap);
    assert!(!secret_err.to_string().contains("sk_live_"));

    let syntax_err = sandbox
        .execute_js_detailed(
            &JsSource::javascript("const broken = ;"),
            Value::Null,
            test_limits(),
        )
        .await
        .unwrap_err();
    assert_eq!(syntax_err.error, SandboxError::CompilationFailed);
    assert!(
        syntax_err
            .detail
            .as_deref()
            .is_some_and(|d| !d.is_empty() && d.len() <= 256),
        "expected sanitized compile diagnostic, got {syntax_err:?}"
    );
}
