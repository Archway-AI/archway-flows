# Wave 0.1 Temporal Rust gate for Wave 0.4

Wave 0.4 has a GO decision to build the FlowRun interpreter on `temporalio-sdk` 1.4.0.
All five Temporal operations passed on Temporal Server 1.32.2. The immutable
plan supplies activity names, and the worker registers each supported name. The
SDK schedules an activity name from a string, and the worker has no catch-all
activity handler.

| Real-server check | Observed result |
| --- | --- |
| Workflow ID | Both a running conflict and a closed ID reuse returned `AlreadyStarted`. The workflow returned 1 and the worker counter was 1. |
| Timer and signal | History recorded a started timer before `approval_decision`. The approval payload round-tripped. With no signal, the one-second timer fired and returned `Expired`. Both histories replayed without error. |
| Dynamic activities | History recorded `connect.shopify_get_order` and then `ledger.create_action`, each with one `json/plain` input. The second output included the first step's order ID and amount. |
| Children | Three items, including a repeated SKU, returned their original JSON and distinct parent-derived IDs in input order. |
| Schedule | Described an hourly interval, type, queue, and ID. Verified pause and note, triggered the schedule while paused, read one action and its completed workflow result, deleted the schedule, and observed gRPC `NotFound`. |

The worker runs local fixtures for Connect and Action Ledger. No provider
calls, credentials, warrant validation, or external writes ran during this
spike. The approval payload is test data. Production writes still require the
Action Ledger contract. This gate verifies SDK behavior on the development
server. It does not measure production throughput, failover, cross-version
replay compatibility, or tenant isolation.

## Reproduce

Run these commands from the repository root with Rust 1.95.0 and Temporal CLI 1.10.1 on `PATH`:

```sh
cargo test --manifest-path crates/temporal-spike/Cargo.toml -- --nocapture
cargo clippy --manifest-path crates/temporal-spike/Cargo.toml --all-targets -- -D warnings
cargo fmt --manifest-path crates/temporal-spike/Cargo.toml -- --check
cargo metadata --manifest-path crates/temporal-spike/Cargo.toml --format-version 1
```

Six integration tests passed with none ignored. Clippy and formatting passed.
The [test helper](tests/support/mod.rs) uses namespace `default` and accepts
`TEMPORAL_ADDRESS` as an HTTP URL or host and port. Use a test namespace on a
disposable server. Each case creates a unique queue and workflow ID, and each
schedule gets its own UUID. Completed histories remain on a reused server.

With no listener at the default `http://127.0.0.1:17233`, the first test starts
`temporal server start-dev --port 17233 --ui-port 18233`. Local overrides use
the requested port and UI port plus 1000. Startup retries the SDK connection.
The last lease kills and waits for the owned process, including during normal
error unwinding. A forced kill of the test process bypasses Rust destructors.
Two additional runs against one pre-started server passed with both address
forms. The same PID survived both runs, and the outer check stopped it.

The standalone workspace uses edition 2024, a local lockfile, and no
development debug symbols. The initial dependency build with an empty library
took 54.43 s on a 12-core arm64 macOS host, excluding metadata fetch. This is a
build observation, not a runtime benchmark. Disabling SDK and client default
features avoids environment profiles and Prometheus dependencies. Client
feature `vendored-protox` allows the build without a system `protoc`. The
macros expand to absolute crate paths, so keep `futures`, `temporalio-common`,
and `temporalio-workflow` as direct dependencies. The test helper uses async
closures and let chains, so use the tested toolchain even when an older
compiler supports edition 2024.

## Verified 1.4.0 patterns

These excerpts use the types in [src/lib.rs](src/lib.rs) and the assertions in
[tests/five_primitives.rs](tests/five_primitives.rs). The SDK and client examples shipped in the 1.4.0 crates were the API reference.

### Connect and run a worker

```rust
use temporalio_client::{Client, ClientOptions, Connection, ConnectionOptions, Url};
use temporalio_sdk::{Runtime, Worker, WorkerOptions};
use temporalio_macros::{activities, workflow, workflow_methods};

let runtime = Runtime::from_current_tokio(Default::default())?;
let url = Url::parse("http://127.0.0.1:17233")?;
let conn = Connection::connect(ConnectionOptions::new(url).build()).await?;
let client = Client::new(conn, ClientOptions::new("default").build())?;
let options = WorkerOptions::new(&queue)
    .register_workflow::<Pipeline>()?
    .register_activities(Fixtures(counter))
    .build();
let mut worker = Worker::new(&runtime, client.clone(), options)?;
let shutdown = worker.shutdown_handle();
let run = worker.run();
tokio::pin!(run);
```

Register every workflow type, including children, on the intended queue. Poll
the pinned worker alongside the client test with `tokio::select!`. Call
`shutdown()` and await the same run future before dropping the runtime. The
test helper returns test errors after shutdown and bounds waits. Polling on the
current task avoids a `Send` bound on the worker future.

### 1. Idempotent starts

```rust
use temporalio_client::{WorkflowStartOptions, WorkflowIdReusePolicy,
    WorkflowIdConflictPolicy, errors::WorkflowStartError};

let id = format!("org_demo:commerce.order_review:evt_{}", uuid::Uuid::new_v4());
let opts = WorkflowStartOptions::new(&queue, &id)
    .id_reuse_policy(WorkflowIdReusePolicy::RejectDuplicate)
    .id_conflict_policy(WorkflowIdConflictPolicy::Fail)
    .build();
let h = client.start_workflow(CountOnce::run, (), opts.clone()).await?;
assert!(matches!(client.start_workflow(CountOnce::run, (), opts).await,
    Err(WorkflowStartError::AlreadyStarted { .. })));
h.signal(CountOnce::release, (), Default::default()).await?;
let count = h.get_result(Default::default()).await?;
```

Use the client policy enums. The release signal keeps the run open through the
first duplicate attempt. The test repeats the attempt after completion.
Generate UUIDs only in the test helper. `FlowRun` must reuse the original
`tenant:flowId:event_id` across deliveries. Closed-ID protection is bounded by
history retention. Activities may retry, so preserve downstream idempotency.

### 2. Durable wait with a named signal

```rust
use temporalio_sdk::{CancellableFuture, SyncWorkflowContext, TimerResult,
    WorkflowContext, WorkflowResult, WorkflowTermination};

#[workflow]
#[derive(Default)]
pub struct ApprovalGate { approval: Option<Approval> }

#[workflow_methods]
impl ApprovalGate {
    #[signal(name = "approval_decision")]
    pub fn decide(&mut self, _ctx: &mut SyncWorkflowContext<Self>, a: Approval) {
        if a.decision == "approved" { self.approval.get_or_insert(a); }
    }

    #[run]
    pub async fn run(ctx: &mut WorkflowContext<Self>, ttl: Duration) -> WorkflowResult<Outcome> {
        let timer = ctx.timer(ttl);
        tokio::pin!(timer);
        tokio::select! {
            biased;
            ready = ctx.wait_condition(|s| s.approval.is_some()) => {
                ready?;
                timer.cancel();
                Ok(Outcome::Approved(ctx.state_mut(|s| s.approval.take().unwrap())))
            }
            result = &mut timer => match result {
                TimerResult::Fired => Ok(Outcome::Expired),
                TimerResult::Cancelled => Err(WorkflowTermination::cancelled()),
            }
        }
    }
}
```

Send signals with `handle.signal(ApprovalGate::decide, approval, Default::default()).await?`.
The synchronous handler stores the first approved decision, and other decisions
do not resolve this fixture. Biased polling gives the signal priority when both
futures are ready in the same poll. Default Tokio selection randomizes the
first branch and risks replay divergence. Poll only workflow futures inside
this race. Keep network I/O, wall time, and randomness outside workflow code.
The tests ran `temporalio_sdk::workflow_replayer::WorkflowReplayer` on both
completed histories without forcing a simultaneous tie.

### 3. Runtime strings with JSON input and output

```rust
use serde_json::{Value, json};
use temporalio_common::ActivityDefinition;
use temporalio_sdk::{ActivityOptions, activities::{ActivityContext, ActivityError}};

struct JsonActivity(String);
impl ActivityDefinition for JsonActivity {
    type Input = Value;
    type Output = Value;
    fn name(&self) -> &str { &self.0 }
}

let args = json!({"input": step.input, "steps": steps});
let output = ctx.execute_activity(JsonActivity(step.activity_name), args,
    ActivityOptions::start_to_close_timeout(Duration::from_secs(5))).await?;
steps[step.step_id] = json!({"output": output});
```

The input is `Vec<Step>` with string fields `step_id`, `activity_name`, and
`input: Value`. The worker's `#[activities]` implementation uses
`#[activity(name = "connect.shopify_get_order")]` on
`pub async fn order(_ctx: ActivityContext, input: Value) -> Result<Value, ActivityError>`.
For shared state, methods take `self: Arc<Self>` before the context. Named
attributes avoid the default `Type::method` naming convention.

Serde supplies `TemporalSerializable` and `TemporalDeserializable` for `Value`.
The converter handles encoding without a `Json<T>` wrapper.
`temporalio_common::UntypedActivity::new(name)` takes and returns
`temporalio_common::data_converters::RawValue`, which holds raw payloads with
encoding metadata. Use that API when preserving raw payloads matters.

Source inspection showed exact registration through `AD::definition().name()`
in SDK `src/activities.rs`. A lookup miss in SDK `src/lib.rs` returns
`UnregisteredActivity`. Validate activity names and unique step IDs against a
pinned catalog before scheduling. Pass only referenced prior outputs in
Wave 0.4, because copying every output at every step makes history grow
quadratically for equal-sized outputs.

### 4. Child fan-out

```rust
use futures::future::join_all;
use temporalio_sdk::ChildWorkflowOptions;

let mut results = Vec::new();
for (idx, item) in items.into_iter().enumerate() {
    let id = format!("{}:item:{idx}", ctx.workflow_id());
    let child = ctx.start_child_workflow(Item::run, item,
        ChildWorkflowOptions::workflow_id(id)).await?;
    results.push(child.result());
}
let outputs = join_all(results).await.into_iter().collect::<Result<Vec<_>, _>>()?;
```

The parent awaits child starts one by one. Child execution may overlap, and
`join_all` preserves input order. Each child reports its own
`ctx.workflow_id()`. Use stable input ordering, include the node ID when a
parent has multiple loops, and bound fan-out for large batches.

### 5. High-level Schedules client

```rust
use temporalio_client::schedules::{CreateScheduleOptions, ScheduleAction,
    ScheduleError, ScheduleOverlapPolicy, ScheduleSpec};
use temporalio_client::tonic::Code;

let schedule = client.create_schedule(schedule_id, CreateScheduleOptions::builder()
    .action(ScheduleAction::start_workflow(Item::run, input, &queue, &id))
    .spec(ScheduleSpec::from_interval(Duration::from_secs(3600)))
    .build()).await?;
let desc = schedule.describe(Default::default()).await?;
schedule.pause(Some("Wave 0.1 manual trigger"), Default::default()).await?;
assert!(schedule.describe(Default::default()).await?.paused());
schedule.trigger(ScheduleOverlapPolicy::Unspecified, Default::default()).await?;
let started = tokio::time::timeout(Duration::from_secs(30), async {
    loop {
        let desc = schedule.describe(Default::default()).await?;
        if let Some(action) = desc.recent_actions().pop() {
            break Ok::<_, ScheduleError>(action);
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}).await??;
let h = client.get_workflow_handle::<Item>(&started.workflow_id);
let result = h.get_result(Default::default()).await?;
schedule.delete(Default::default()).await?;
assert!(matches!(schedule.describe(Default::default()).await,
    Err(ScheduleError::Rpc(s)) if s.code() == Code::NotFound));
```

No direct `WorkflowService` calls were needed. Use `desc.action()` for the
type, queue, and ID, and `desc.raw().schedule` for the normalized interval. The
test sets a future start time to rule out automatic ticks. A manual trigger
works while paused and returns before the action appears in `recent_actions()`.
Read the workflow ID from `recent_actions()`. Delete the test schedule even if
the bounded verification returns an error.

## Dependency and license audit

The unfiltered metadata command returned 303 packages and 303 resolved nodes
with identical ID sets. The local Apache-2.0 spike is the only path package.
All 302 dependencies came from the public crates.io registry, including build,
development, and target-specific packages. The audit found 0 AGPL, 0 SUL, 0 GPL,
0 private dependencies, and 0 unresolved licenses under the allowlist. This
audit covers the locked Rust dependency graph and excludes the installed
Temporal CLI binary.

| Dependency group | Locked versions |
| --- | --- |
| Direct Temporal | `temporalio-sdk`, `temporalio-client`, `temporalio-common`, `temporalio-macros`, `temporalio-workflow` all 1.4.0 |
| Transitive Temporal | `temporalio-common-wasm` 1.4.0, `temporalio-protos` and `temporalio-sdk-core` 0.13.0 |
| Other direct | `futures` 0.3.34, `serde` 1.0.230, `serde_json` 1.0.157, `tokio` 1.54.2 |
| Test-only direct | `anyhow` 1.0.105, `uuid` 1.29.3 |

[Cargo.lock](Cargo.lock) lists every version and checksum. Its SHA-256 is
`9fdd3e638e1d33d95e649e5c1cf2d02676563ae50ae5af91e16a6b80272ca47a`. All eight
`temporalio-*` manifests use `license-file = "LICENSE.txt"` with no SPDX field.
Inspection confirmed the MIT License text in all eight files, with identical
SHA-256 `cf8fe04521deeb6f99f644570bc8bee71c11dc410dbb72bccfb3a51829860c7b`.

For each dependency, the audit selected the first permitted alternative in each
`OR` group, treated legacy slash syntax as a choice, and kept every `AND`
obligation. In particular, `r-efi` 7.2.0 offers
`MIT OR Apache-2.0 OR LGPL-2.1-or-later`, and this audit selects MIT. No
dependency requires a GPL-family license.

| Selected terms per dependency | Count |
| --- | ---: |
| MIT, including the eight license files | 222 |
| Apache-2.0 | 45 |
| Unicode-3.0 | 18 |
| Zlib | 6 |
| 0BSD | 3 |
| ISC | 2 |
| BSD-3-Clause | 1 |
| Apache-2.0 + ISC (`aws-lc-rs`, `ring`) | 2 |
| Apache-2.0 + BSD-3-Clause + ISC + MIT (`aws-lc-sys`) | 1 |
| Apache-2.0 + BSD-3-Clause (`prost-wkt-types`) | 1 |
| MIT + Unicode-3.0 (`unicode-ident`) | 1 |
| Total | 302 |

Re-run this audit after any lockfile or feature change.
