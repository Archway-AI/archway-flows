# Archway Flows runtime benchmarks

This page reports measured results for three runtime behaviors of Archway Flows. Every number comes from a release build on one machine, and every table reproduces with one command.

## Summary

| Benchmark | Verdict | Median | Range | Runs | Errors |
| --- | --- | --- | --- | --- | --- |
| Sandboxed JS call, warm runner pool, against a fresh Node.js process per call | Faster, 61.6 times | 0.563 ms against 34.703 ms | 0.384 to 1.889 ms against 29.579 to 48.466 ms | 7 alternating rounds of 100 calls | 0 |
| Sandboxed JS call, cold (new sandbox per call) | Measured alone, no comparison | 1.836 ms | 1.543 to 4.364 ms | 7 rounds of 20 calls | 0 |
| Flow validation, Rust kernel against TypeScript validator | Faster, 3.9 times | 33.55 µs against 131.36 µs per flow | 33.35 to 34.26 µs against 130.65 to 131.59 µs per flow | 7 alternating rounds of 2,000 flows | 0 |
| Expression parse and evaluate, Rust against TypeScript | Faster, 3.5 times | 0.316 µs against 1.089 µs per call | 0.296 to 0.331 µs against 1.086 to 1.095 µs per call | 7 alternating rounds of 35,000 calls | 0 |
| Filter parse and evaluate, Rust against TypeScript | Faster, 4.4 times | 0.506 µs against 2.238 µs per call | 0.502 to 0.513 µs against 2.207 to 2.256 µs per call | 7 alternating rounds of 10,000 calls | 0 |
| Per-tenant fair queue, quiet tenant against noisy tenant burst | Quiet tenant finishes first in every run | 92.55 ms against 1,053.45 ms | 91.42 to 99.22 ms against 1,052.56 to 1,056.53 ms | 5 end to end runs of 20 workflow runs | 0 |

The JS sandbox runs QuickJS-NG in a native runner process, not inside WebAssembly. The WebAssembly path in `flows-sandbox` runs compiled transforms only. The JS numbers below measure the shipped native path, `WasmSandbox::execute_js`.

### How to read the `61.6x` figure (latency layers separated)

The `61.6x` ratio is strictly an **isolated-sandbox microbenchmark**, not an end-to-end workflow speedup. Keep four separate latency layers distinct when interpreting it:

| Latency layer | Measured / typical cost | What it tells you |
| --- | --- | --- |
| **In-process JS (no isolation)** | `~0.0003 ms` median | Calling the same function inside an already-warm Node.js process is faster than either isolated path because there is no process boundary. |
| **Warm QuickJS-NG sandbox (`execute_js`, standby runner)** | `0.563 ms` median (`0.384–1.889 ms`) | Numerator of `61.6x`: source cache hit + pipe round trip to standby `flows-js-runner` + fresh QuickJS context + JSON marshal/validate. |
| **Cold QuickJS-NG sandbox (new `WasmSandbox` per call)** | `1.836 ms` median (`1.543–4.364 ms`) | `3.3x` slower than warm, `18.9x` faster than spawning a fresh `node` process per call. |
| **Fresh `node --no-warnings -e` subprocess per call** | `34.703 ms` median (`29.579–48.466 ms`) | Denominator of `61.6x`: ~77% (`26.61 ms`) is V8 + Node.js process startup, not JS execution speed. |
| **Temporal scheduling & history persistence** | Tens of milliseconds per run/activity | Compare the `92.55 ms` median for 4 quiet-tenant runs against a `20 ms` mock server floor in the fair-queue test; outside the `execute_js` timed region. |
| **External provider HTTP / GraphQL latency** | Typically `50–500+ ms` per live call | Real commerce automations (Shopify Admin GraphQL, Slack, Stripe, Gorgias) spend almost all wall-clock time on upstream network I/O and durable waits, so sandbox call time is under 1% of total run latency. |

## What each benchmark measures

| Benchmark | Measures | Does not measure |
| --- | --- | --- |
| JS isolation | One call to `execute_js` from Rust, including source cache lookup, a pipe round trip to a runner process, a fresh QuickJS context, input and output JSON marshaling, and output validation. | A JS step inside a Temporal workflow. Activity dispatch, retries and history writes are outside the timed region. |
| Node.js comparison | One `node --no-warnings -e` process per call, started with `spawnSync`, running the same function source, with output parsed and compared. | Other Node isolation options such as worker threads, `vm` contexts or `isolated-vm`. The verdict applies to a fresh process per call only. |
| Kernel throughput | Rust `validate_flow_value`, `parse_expr` with `eval_expr`, and `parse_filter` with `evaluate_filter`, against `validateFlowDefinition`, `evaluateKernelExpr` and `evaluateKernelFilter` from `@archwayai/flows-config`. Each call parses its input. | Step scheduling, Temporal history or I/O. The kernel exposes no public step planner, so planning cost appears only inside flow validation. |
| Fair queue | The existing end to end test `wave2_4_phase2_e2e` against a local Temporal dev server. Twenty runs start together, 16 for a noisy tenant and 4 for a quiet tenant, with a per-tenant limit of 2. | Throughput. The test has no unfair queue to compare against, so it reports isolation, not a speedup. |
| Postgres hot paths | Not run for this page. `scripts/bench-hotpaths.mjs` needs a dedicated Postgres 18 database. | Everything on this page. |

## Test machine

| Item | Value |
| --- | --- |
| Hardware | Apple M6, 12 cores, 32 GiB memory, arm64 |
| OS | macOS, Darwin 27.3.0 |
| Rust | rustc 1.100.1, cargo 1.100.1 |
| Node.js | v26.15.0 |
| Release build | Cargo `release` profile with the workspace setting `lto = "thin"`. Optimization level 3, no debug assertions, no other flags. |
| Load average before the final run | 3.14, 4.22, 3.47 (1, 5 and 15 minutes) |
| Load average after the final run | 3.61, 4.32, 3.57 |
| Other work on the machine | Node.js processes from other jobs used CPU during the runs. I could not stop them, so every comparison alternates sides and both sides saw the same noise. |

The load was not idle. Treat the ranges as the honest measure of noise. The warm sandbox side shows the most spread because its calls take under a millisecond.

## Sandboxed JS isolation

Claim tested. A warm `execute_js` call is faster than starting a fresh Node.js process for the same function.

### Workload

The function enriches a JSON order and applies business rules. It maps 3 to 8 line items, applies bulk and tier discounts in integer cents, looks up tax by region, computes shipping, raises four risk flags and picks one of three actions. The workload cycles through 32 generated orders. Both sides receive the identical function text and the identical inputs.

The sandbox runs with `max_memory_bytes` of 8 MiB, `timeout_ms` of 1,500 and the default `max_fuel` of 500,000.

### Results

| Side | Median per call | Range per call | Calls per second at the median |
| --- | --- | --- | --- |
| A, `execute_js`, warm source cache and standby runner | 0.563 ms | 0.384 to 1.889 ms | 1,776 |
| B, fresh `node --no-warnings -e` process | 34.703 ms | 29.579 to 48.466 ms | 28.8 |
| A, cold, new `WasmSandbox` per call | 1.836 ms | 1.543 to 4.364 ms | 545 |

Verdict. Side A is 61.6 times faster than side B at the median. The ranges do not overlap, since the slowest A round (1.889 ms) is far below the fastest B round (29.579 ms). The cold measurement is a separate leg of each round and is not compared against Node.js. A cold call is 3.3 times slower than a warm call at the median, and still 18.9 times faster than the fresh Node.js process.

### Run count and errors

Each of the 7 rounds ran side A warm for 100 calls, then side B for 100 calls, then side A cold for 20 calls. The run had 0 errors across 840 sandbox calls and 700 Node.js calls.

### Proof the work happened

The Rust example compares every output to the expected JSON and counts mismatches, and the script fails on any error or mismatch. The Node.js side parses the child output and deep compares it to the same expected JSON on every call. The warm loops reported 700 source cache hits and 699 standby runner hits across 700 timed calls, and 700,000 fuel units in total. The cold loops reported 0 cache hits and 20 cache misses in every round.

### Why not double

The Node.js side is bound by process start. An empty `node --no-warnings -e ""` takes a median of 26.61 ms, which is 77 percent of the 34.70 ms per call. In an unreported profile run of 100 Node.js calls under `/usr/bin/time`, wall time was 28.8 ms per call and CPU time was 28.4 ms per call, so the process was busy the whole time. The function itself, called in process, takes a median of 0.0003 ms. The 61.6 times gap is the cost of starting V8 and Node.js on every call, not the speed of the JS engine. Calling the same function inside an already running Node.js process is faster than either side.

The sandbox side does not start a process in the timed path. The standby pool keeps a runner process ready, and each call pays a pipe round trip and a fresh QuickJS context. In a 3,000 call profile run, wall time was 0.35 ms per call and CPU time was 1.35 ms per call. CPU time above wall time means the parent and runner processes work in parallel, and I did not split the CPU time between them. I did not profile below the process level, so I cannot name a single function as the floor for side A.

### Does it matter

A warm JS step that costs `0.563 ms` (or `1.836 ms` cold) is under 1% of the `92.55 ms` Temporal orchestration + mock-server time the quiet tenant burst took in the fair queue test — and a tiny fraction of a single `50–500 ms` external Shopify Admin GraphQL or Slack HTTP round trip. Removing the sandbox call completely would not noticeably change end-to-end workflow latency. The value of the warm standby runner pool is keeping **process-isolated** multi-tenant JS execution cheap enough that code steps never become a worker bottleneck alongside Temporal scheduling and external provider I/O. I did not time a JS step inside a Temporal run, so the end-to-end share for a JS step stays an estimate.

## Kernel throughput

Claim tested. The Rust kernel validates flows and evaluates expressions and filters faster than the TypeScript implementation that the authoring tools use.

### Workload

Flow validation uses `examples/commerce-order-review.flow.json`, validated 2,000 times per pass. Expression and filter tests use 5,000 generated order contexts. Seven expressions run against each context, covering `concat`, `coalesce`, `upper`, `len`, `int` and step reads. A trigger filter and a branch condition from the example flow run against each context. Each call parses its source, so parse cost is included.

### Results

| Test | Rust release, median per pass | TypeScript, median per pass | Speedup at the median | Rust per call | TypeScript per call |
| --- | --- | --- | --- | --- | --- |
| Flow validation, 2,000 flows | 67.107 ms | 262.726 ms | 3.9 times | 33.55 µs | 131.36 µs |
| Expression parse and evaluate, 35,000 calls | 11.047 ms | 38.104 ms | 3.5 times | 0.316 µs | 1.089 µs |
| Filter parse and evaluate, 10,000 calls | 5.061 ms | 22.377 ms | 4.4 times | 0.506 µs | 2.238 µs |

| Test | Rust range per pass | TypeScript range per pass |
| --- | --- | --- |
| Flow validation | 66.694 to 68.526 ms | 261.302 to 263.186 ms |
| Expression parse and evaluate | 10.345 to 11.581 ms | 38.002 to 38.317 ms |
| Filter parse and evaluate | 5.022 to 5.135 ms | 22.075 to 22.563 ms |

Verdict. Rust is faster in all three tests, by 3.5 to 4.4 times at the median. No Rust range overlaps a TypeScript range. Rust spends 33.55 µs validating one flow, which is 29,803 flows per second. TypeScript validates 7,613 flows per second.

### Run count and errors

Seven rounds alternated one Rust process with one TypeScript pass, after one warmup inside the Rust process and three warmup passes in Node.js. The run had 0 errors. Rust timing excludes process start, because the example times each pass internally.

### Proof the work happened

Both sides computed the same totals on every round, and the script fails on any difference. Totals per pass were 2,000 valid flows with 0 findings, 35,000 expression results with 616,177 output bytes, and 5,815 filter matches out of 10,000 evaluations. The script also compares the first 21 expression outputs between Rust and TypeScript for exact equality.

### Why not double

Both sides spend most of flow validation scanning for secrets. A macOS `sample` run of the Rust example showed 31 percent of samples in the `validate::secrets` functions alone, with more time in memory comparison and string search that I did not attribute. A `node --cpu-prof` run of the TypeScript validator showed about 53 percent of self time in `secret-scanner.js` and `canonical-json.js`. The two sides do the same scan, and Rust does it about 3.9 times faster.

### Does it matter

Validation runs when an author saves or publishes a flow, and not on each step of a run. At 33.55 µs per flow, validation is 0.04 percent of the 92.55 ms quiet tenant burst, even if it ran once per run. The Rust speedup matters for batch validation and server side checks. It does not change the latency of a running flow.

## Per-tenant fair queue

Claim tested. A tenant that sends a burst cannot delay a quiet tenant.

### Workload

The test starts a local Temporal dev server and a worker with a per-tenant limit of 2 concurrent runs. It starts 20 `connect_tool` runs at the same moment, 16 for the noisy tenant and 4 for the quiet tenant. The noisy tenant's Connect server takes 120 ms per call. The quiet tenant's takes 10 ms.

### Results

| Measure | Median | Range |
| --- | --- | --- |
| Quiet tenant, time until the last of 4 runs completes | 92.55 ms | 91.42 to 99.22 ms |
| Noisy tenant, time until the last of 16 runs completes | 1,053.45 ms | 1,052.56 to 1,056.53 ms |
| Quiet time as a share of noisy time | 8.8 percent | |

Verdict. The quiet tenant finishes first in all 5 runs, at 8.8 percent of the noisy tenant's time. This benchmark shows isolation. It does not show a speedup, because the test has no unfair queue to compare against.

### Run count and errors

Five end to end runs, each with a fresh Temporal dev server. Each run took about 5.7 seconds in total. The runs had 0 errors.

### Proof the work happened

Each run completed 20 workflow runs, 100 in total. The test asserts the exact Connect call counts, 16 for the noisy tenant and 4 for the quiet tenant, and asserts that the peak concurrent calls stay between 1 and 2 for each tenant. The peak for the noisy tenant was 2 in all 5 runs. The test replays every run against Temporal history, so every run is also deterministic.

### Why not double

The noisy tenant's limiter is arithmetic. Sixteen runs at a limit of 2 with 120 ms per call take 960 ms at best, and the measured median is 1,053.45 ms, which is 93.45 ms over that floor. The quiet tenant's floor is 20 ms, and the measured median is 92.55 ms. I did not profile the gap above those floors. It covers Temporal workflow start, task dispatch and worker scheduling on a loaded machine.

### Does it matter

The noisy tenant waited about 1.05 seconds for its own burst, and the quiet tenant saw 0.09 seconds. I did not measure a queue without per-tenant limits, so this page makes no claim about how much worse that would be.

## Reproduce

Install the prerequisites once. You need Rust, Node.js 24 or newer, pnpm, and the `temporal` CLI on your path.

```sh
pnpm install
```

Run every local benchmark and print one JSON summary.

```sh
node scripts/bench/run-all.mjs
```

The command builds the release binaries, builds `packages/config` if `dist` is missing, and runs the three benchmarks in turn. It takes about one to two minutes after the first build. Each benchmark also runs alone.

```sh
cargo build --release --example bench_js_sandbox -p flows-sandbox
cargo build --release --example bench_kernel_eval -p flows-kernel
cargo build --release -p flows-js-runner
node scripts/bench/bench-js-isolation.mjs
node scripts/bench/bench-kernel-throughput.mjs
node scripts/bench/bench-fair-queue.mjs
```

Set these variables to change the workload. Round counts below 7 for the JS and kernel benchmarks, and below 5 for the fair queue, fail on purpose.

| Variable | Default | Effect |
| --- | --- | --- |
| `FLOWS_BENCH_ROUNDS` | 7 | Alternating rounds for the JS and kernel benchmarks |
| `FLOWS_BENCH_JS_ITERATIONS` | 100 | Calls per side per round |
| `FLOWS_BENCH_JS_COLD_ITERATIONS` | 20 | Cold calls per round |
| `FLOWS_BENCH_KERNEL_FLOW_ITERATIONS` | 2000 | Flow validations per pass |
| `FLOWS_BENCH_KERNEL_CONTEXTS` | 5000 | Generated contexts per pass |
| `FLOWS_BENCH_FAIR_RUNS` | 5 | End to end fair queue runs |
| `FLOWS_BENCH_SKIP_FAIR_QUEUE` | unset | Set to 1 to skip the fair queue when no `temporal` CLI is installed |

The summary lists the CPU, core count, operating system, load average before and after, Rust and Node.js versions, run count, median, minimum, maximum, error count and the work done proof for every benchmark.

To include the Postgres hot path benchmark, point it at a dedicated Postgres 18 database and build the packages it imports.

```sh
pnpm --filter @archwayai/flows-db build
pnpm --filter @archwayai/flows-api build
FLOWS_BENCH_DATABASE_URL=postgres://localhost/flows_bench \
FLOWS_BENCH_APP_PASSWORD=choose-a-password-of-16-or-more-characters \
node scripts/bench/run-all.mjs
```

Your numbers will differ from the tables above. Compare ratios and ranges, and check that the error count is 0 before you trust a result.
