# Runtime performance

## Reproduce the measurements

Run the examples one at a time from the workspace root with the Temporal CLI on
`PATH`. Use the same release target directory for both. Wait for other builds
to finish before timing the binaries again.

```sh
cargo run --release -p flows-sandbox --example sandbox_bench
cargo run --release -p flows-worker --example perf_bench
```

The worker example starts its own local Temporal server, worker, HTTP step sink,
and MCP server. A1 includes signing and starting each workflow, awaiting its
result, and fetching history. The sink checks all eight steps in order and
checks selected outputs. A1 and A2 check the remote activity count for every
history. A2 runs 20 flows concurrently with live schema checks. B1 counts MCP
POSTs for read-only calls declared with `sideEffects: "none"` after warmup.
C1 uses plain HTTP with a pinned loopback address, so it does not measure TLS
handshake costs. E1 measures the synchronous webhook response. The Postgres 18
integration tests run in a separate test suite.

The sandbox example checks a 50,000-iteration loop (D1), the original
compile-and-execute path and a warm transform cache (D2), and 64 concurrent
calls (D3). D2 cached compares the `execute_transform` API on a warm transform
cache against uncached recompilation of the same arithmetic spec through
`compile_transform_to_wasm` and `execute` on every call. That path may still
reuse compiled WebAssembly modules. Both paths check every result. Each cached
run checks for 500 hits in 500 calls. The benchmarks use synthetic data and
make no production calls.

## Runtime settings and rollout

* `ARCHWAY_FLOWS_CONNECT_SCHEMA_CACHE_TTL_SEC` defaults to `0` in the worker
  and library. A positive TTL applies only to reads declared with
  `sideEffects: "none"` that have no warrant or idempotency key. Governed
  writes, other writes, and calls with unspecified side effects always check
  the live schema. A cached pin may miss schema drift until expiry. A missing
  tool or mismatched pin forces a fresh check. Sessions isolate state by
  organization, profile, endpoint, and bearer digest.
* `ARCHWAY_FLOWS_WORKER_THREADS` accepts integers from 1 through 64. The default
  uses available parallelism clamped from 2 to 32, with a fallback of 4.
* The worker flushes up to 16 steps at once and splits large batches. The API
  accepts up to 64 records per transaction. A 404 on the batch route falls back
  to single-step POSTs unless the response body returns
  `{"error":"not_found"}`, which means the run is missing. Interim steps may
  become visible after execution. The worker flushes before sleeping, before
  starting child work, and at terminal states.
* Temporal may repeat local work after a workflow task fails. Local Connect
  execution requires a read declared with `sideEffects: "none"`, no warrant, no
  retry override, no idempotency key, at most three attempts, and a timeout of
  at most 30 seconds. When `ARCHWAY_FLOWS_ACTIVITY_TIMEOUT_SEC` is unset,
  read-only local Connect calls cap their local activity timeout at 30 seconds
  (`flows-default-local-reads-v1`), while explicit settings above 30 seconds
  stay remote. Pure `code` nodes with no retry override and `timeoutMs <= 250`
  (matching the default budget and 250 ms remote heartbeat cancellation window)
  attempt a single 15-second local activity (`flows-local-code-v1`) with a
  250 ms permit wait and transparent remote fallback on contention. Unpaginated
  read-only `http_request` nodes (`GET`/`HEAD`/`OPTIONS`, explicit
  `sideEffects: "none"`, no retry override, no dedupe scope) attempt a single
  30-second local activity (`flows-local-http-read-v1`) with transparent remote
  fallback on transient/timeout errors so longer redirect/429 budgets remain
  intact. Consecutive local activities checkpoint to a remote activity once a
  workflow task accumulates 1 MiB of marker payloads (`flows-local-task-budget-v1`)
  or immediately after an early `respond_to_webhook` so queries are never
  blocked behind open workflow tasks. Writes always run remotely.
* `flows-http` pools `reqwest::Client` instances per `(org_id, host,
  ordered_pinned_addrs)` with a 30-second TTL, 32-entry per-org cap, and
  256-entry global cap while preserving DNS resolver preference order, running
  fresh DNS + SSRF validation on every hop, and keeping TLS session resumption
  disabled.
* Keep `flows-runtime-batch-v1`, `flows-bounded-local-reads-v1`,
  `flows-default-local-reads-v1`, `flows-local-code-v1`,
  `flows-local-http-read-v1`, `flows-local-task-budget-v1`, and
  `flows-local-timeout-error-v1` until older histories drain. Replay recomputes inline results and checks their size to
  decide whether to schedule blob storage. Any change to inline `flows_data`
  behavior or `DEFAULT_EXTERNALIZE_THRESHOLD_BYTES` requires a new Temporal
  patch ID and must preserve the old behavior during replay.
* Upgrade bridge and activity workers together. New decisions and Action Ledger
  activity results carry public claims and a digest. Workers fetch the approved
  warrant with `GET /v1/actions/:id` before verification. The Action Ledger
  identity must have permission to read that warrant. Existing stored histories
  stay unchanged. Replay tests verify new histories with a local Action Ledger
  fixture.
* [Wasmi 2.0.6](https://docs.rs/wasmi/2.0.6/wasmi/struct.Config.html#method.consume_fuel)
  provides fuel metering and lacks native epoch interrupts. External bytecode
  uses adaptive fuel slices with a deadline and a cancellation check between
  slices. A timeout may return before the blocking task releases its permit.
  Only cached transforms from the built-in emitter with a module and input each
  at most 1 KiB and a fuel budget of at most 64,000 may run inline. Higher
  budgets always use the blocking pool and watchdog, including on cache hits.

## Release measurements on 2026-12-23 (default local fast paths + pooled HTTP)

Measured on the 12-core arm64 macOS host (`--release --locked`, `perf_bench`)
comparing `c0a2027` against `perf/runtime-10x`:

| Workload | Before (`c0a2027`) | After (`perf/runtime-10x`) | Speedup |
| --- | ---: | ---: | ---: |
| A1 default (`timeout=90`, live) | 77.24 ms (p50 99.96 ms, 12.9/s, 28 events) | 6.17 ms (p50 6.01 ms, 162.0/s, 18 events) | 12.5x mean / 16.6x p50 |
| A2 default (`timeout=90`, 20 conc) | 150.90 ms (132.5/s) | 67.37 ms (296.9/s) | 2.24x |
| C1 HTTP (100 seq, SSRF-pinned) | 12.68 ms (0.13 ms, 7,886/s, 100 TCP) | 6.03 ms (0.06 ms, 16,592/s, 1 TCP) | 2.10x |
| D1 `code` E2E (20 seq, 2-step) | Remote activity baseline (~100 ms) | 4.75 ms (p50 4.26 ms, 210.7/s, 0 remote) | ~20x |
| D2 HTTP read E2E (20 seq, 2-step) | Remote activity baseline (~100 ms) | 5.25 ms (p50 4.63 ms, 190.3/s, 0 remote) | ~19x |
| E1 sync webhook (20 seq) | 8.26 ms (p50 6.40 ms, p95 15.26 ms) | 4.75 ms (p50 3.22 ms, p95 8.98 ms) | 1.74x mean / 2.0x p50 |

## Release measurements after review, 2026-12-20

The default worker completed the eight-step A1 flow in 77.92 ms, 9.6x faster
than the saved `main` baseline of 750.21 ms. Two remote reads remain. With a
30-second activity timeout, both reads ran locally and the median fell to
5.72 ms with live schema checks. The read cache removed two more MCP POSTs per
flow, and the timing ranges overlap.

These measurements come from five fresh rounds on `perf/runtime-10x` with the
review fixes applied to `2aa1905`. The host and release toolchain match the
initial trials below. Each round ran the same two release binaries, sandbox
first, after compilation finished. The baseline comes from the initial trials
and was not remeasured in these rounds. Each row reports the median and range
of five run means, or five batch durations for A2 and D3.

| Workload | Median | Range | Work per run |
| --- | ---: | ---: | --- |
| A1 default, live | 77.92 ms | 75.39 to 79.22 ms | 20 flows, 22 events in the final history |
| A1 30 s timeout, live | 5.72 ms | 5.47 to 9.82 ms | 20 flows, 10 events in the final history |
| A1 30 s timeout, 30 s TTL | 5.53 ms | 5.24 to 7.52 ms | 20 flows, 10 events in the final history |
| A2 default, live | 158.17 ms | 114.42 to 187.53 ms | 20 concurrent flows, 20 step POSTs |
| A2 30 s timeout, live | 44.77 ms | 38.30 to 65.80 ms | 20 concurrent flows, 20 step POSTs |
| B1 live | 0.25 ms | 0.22 to 0.51 ms | 100 reads, 200 POSTs |
| B1 30 s TTL | 0.10 ms | 0.08 to 0.33 ms | 100 reads, 100 POSTs |
| C1 HTTP | 0.12 ms | 0.11 to 0.57 ms | 100 requests |
| E1 webhook | 7.79 ms | 7.39 to 11.10 ms | 20 synchronous responses |
| D1 loop | 134.4 µs | 130.2 to 147.5 µs | 200 calls, 650,018 fuel per call |
| D2 original API | 19.5 µs | 13.4 to 98.1 µs | 500 recompilations |
| D2 cached, 2,000,000 fuel | 13.6 µs | 8.9 to 33.3 µs | 500 hits with watchdog |
| D2 cached, 64,000 fuel | 2.0 µs | 1.9 to 2.1 µs | 500 inline hits |
| D3 concurrent | 1.80 ms | 1.73 to 4.68 ms | 64 concurrent calls |

All A1 cases sent one telemetry POST per flow. B1 uses `prepare_read` without
the prior synthetic idempotency key. The earlier 2.5 µs cached D2 result no
longer holds at 2,000,000 fuel. The 64,000-fuel row changes the execution
budget and isolates the bounded inline path.

## Initial release measurements on 2026-12-20

Five rounds alternated `main` at `b9effed8f3d82d70e00ab773715909ec24c52220`
and the initial `perf/runtime-10x` changes recorded in `2aa1905`. Both ran with
`--release` on the same shared 12-core arm64 macOS host using Rust 1.95.0 and
Temporal CLI 1.10.1 with Server 1.32.2. The saved baseline executables included
the baseline benchmark examples as working-tree files. The optimized examples
added assertions and cache variants. These trials predate the read timeout and
fuel limits above.

The rerun columns report metrics from the median run by elapsed time for each
workload. Times are means except for A2 and D3, which measure a whole
concurrent batch. The first numeric column preserves the initial measurements.
The cache variants share the uncached comparison. Host load varied during the
trials.

| Workload | Supplied baseline | Baseline rerun | Optimized |
| --- | --- | --- | --- |
| A1 live | 750.14 ms / 750.33 p50 / 1.3/s | 750.21 ms / 750.56 p50 / 1.3/s | 9.68 ms / 9.13 p50 / 103.3/s |
| A1 30 s TTL | 750.14 ms / 750.33 p50 / 1.3/s | 750.21 ms / 750.56 p50 / 1.3/s | 8.53 ms / 6.90 p50 / 117.2/s |
| A2 live | 793.11 ms / 25.2/s | 789.39 ms / 25.3/s | 59.52 ms / 336.0/s |
| B1 live | 1.09 ms / 920.1/s / 5.00 POSTs | 1.49 ms / 669.3/s / 5.00 POSTs | 0.38 ms / 2624.7/s / 2.00 POSTs |
| B1 30 s TTL | 1.09 ms / 920.1/s / 5.00 POSTs | 1.49 ms / 669.3/s / 5.00 POSTs | 0.15 ms / 6563.8/s / 1.00 POSTs |
| C1 HTTP | 0.23 ms / 4389.3/s | 0.29 ms / 3467.9/s | 0.21 ms / 4800.7/s |
| E1 webhook | 50.30 ms / 49.89 p50 / 54.00 p95 | 49.32 ms / 50.27 p50 / 53.68 p95 | 11.20 ms / 10.08 p50 / 19.90 p95 |
| D1 loop | 190.0 µs / 5263.3/s | 197.4 µs / 5066.3/s | 158.4 µs / 6313.1/s |
| D2 original API | 26.1 µs / 38242.7/s | 20.6 µs / 48555.9/s | 16.2 µs / 61916.6/s |
| D2 cached | 26.1 µs / 38242.7/s | 20.6 µs / 48555.9/s | 2.5 µs / 398168.4/s |
| D3 concurrent | 2.65 ms / 24119.5/s | 2.77 ms / 23069.6/s | 2.17 ms / 29441.1/s |

In all five rounds, A1 dropped from 89 to 10 history events and from 8.0 to 1.0
step POSTs per flow. MCP POSTs fell from 10.0 to 4.0 with live discovery or 2.0
with a 30-second TTL. A2 step POSTs fell from 160 to 20. D1 consumed 650,018
fuel on both versions. The timing spread below matters most for short HTTP and
sandbox calls.

The A1 mean latency drop of 77x live and 88x with a 30-second TTL came from
removing 14 sequential Temporal remote activity hops of 50 ms each on this
server. Four small data operations ran inline, eight telemetry writes became
one batched `LocalActivity`, and two read-only Connect calls ran locally. Eager
workflow start removed the initial queue wait when a worker was available. The
50 ms hop cost is an estimate from loopback timings. These ratios apply to the
local-read path.

D1, D3, and C1 fall within loopback trial variance. Each was faster in four of
five rounds by total elapsed time. None reached 5% significance on a two-sided
exact sign test (n = 5 pairs, p = 0.375 for each). This sample size does not
establish equal performance between versions.

### Individual trials

Elapsed time appears in the same units as above, in run order. A1 times include
the history fetch. The per-flow history count comes from the last sequential
flow in each trial.

| Workload | Baseline | Optimized |
| --- | --- | --- |
| A1 live | 750.27, 750.51, 750.21, 750.03, 749.95 | 17.64, 9.68, 9.31, 7.39, 13.32 |
| A1 30 s TTL | 750.27, 750.51, 750.21, 750.03, 749.95 | 19.63, 9.13, 7.13, 5.84, 8.53 |
| A2 live | 905.97, 806.91, 778.69, 774.49, 789.39 | 82.57, 53.19, 48.52, 59.52, 68.06 |
| B1 live | 1.57, 2.67, 1.49, 0.61, 0.62 | 0.73, 0.38, 0.39, 0.24, 0.26 |
| B1 30 s TTL | 1.57, 2.67, 1.49, 0.61, 0.62 | 0.27, 0.15, 0.28, 0.11, 0.15 |
| C1 HTTP | 0.45, 0.84, 0.29, 0.13, 0.19 | 0.41, 0.21, 0.42, 0.13, 0.13 |
| E1 webhook | 49.50, 49.32, 48.50, 48.47, 50.43 | 19.59, 9.92, 11.41, 10.34, 11.20 |
| D1 loop | 225.7, 567.2, 197.4, 148.0, 153.9 | 223.5, 169.7, 144.7, 136.5, 158.4 |
| D2 original API | 20.6, 110.9, 36.9, 17.0, 18.9 | 13.6, 16.2, 26.2, 20.9, 13.3 |
| D2 cached | 20.6, 110.9, 36.9, 17.0, 18.9 | 1.9, 2.8, 2.5, 2.1, 2.5 |
| D3 concurrent | 4.01, 4.77, 2.61, 2.77, 2.26 | 2.17, 2.00, 2.28, 1.66, 2.36 |
