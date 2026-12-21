# Archway Flows agent instructions

This repository is `Archway-AI/archway-flows` under the Apache-2.0 license.

## Hard invariants

1. **Permissive open-source dependencies only.** Allow only MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Unlicense, Zlib, Unicode-3.0, unmodified MPL-2.0, and PostgreSQL licenses. Reject private dependencies, `ee/` or `enterprise/` packages, and AGPL, GPL, or SUL dependencies. The `temporalio-*` crates ship under the MIT License via `license-file = "LICENSE.txt"` with verified SHA-256 prefix `cf8fe045`.
2. **Zero provider credentials in Flows.** Archway Flows stores graph definitions, trigger subscriptions, run projections, and key-value or deduplication state. Archway Connect (`mcp-server`) and Archway Console store third-party OAuth and API credentials. Raw secrets in flow definitions or config-as-code manifests must fail closed.
3. **Fail-closed multi-tenancy in Postgres 18.** Every tenant table in Postgres 18 enforces `FORCE ROW LEVEL SECURITY` scoped by `current_setting('app.org_id', true)`. Runtime queries connect through the `NOSUPERUSER NOBYPASSRLS` application role `flows_app`.
4. **Temporal workflow determinism.** `FlowRun` loads an immutable `flow_version_id` snapshot at start. Keep network I/O, system clock reads, and random generation out of workflow code. Isolate all side effects in Temporal Activities.
5. **Governed side effects.** Every `non_idempotent` tool or action node must declare an `idempotencyKey` expression. Governed writes verify the Action Ledger `war_v1` warrant before execution, pass `warrant.actionId` as the downstream idempotency key, and record `succeeded`, `failed`, or `unknown` through `/v1/actions/:id/complete`.
6. **RFC 8785 canonical JSON parity.** Canonicalization must sort object keys by UTF-16 code units, matching `archway-action-ledger/conformance/v1/vectors.json` and `mcp-server/lib/connect/tool-digest.ts`. Reject lone surrogates and non-finite floats.
7. **Connections webhook verification parity.** Verify `t=<unixSec>,v1=<hex>` HMAC-SHA256 signatures over `${timestampSec}.${rawBody}` using constant-time comparison and a 300-second default replay window over raw request bytes.
8. **Explicit data context.** Do not use implicit `items[]` fan-out. Pass data through `trigger`, `steps.<id>.output`, `vars`, and `loop.item`.

## Commands

- Run Rust tests and lints with `cargo test --workspace` and `cargo clippy --workspace --all-targets -- -D warnings`.
- Build the WebAssembly kernel with `cargo build -p flows-kernel --target wasm32-unknown-unknown --release`.
- Install, typecheck, and test TypeScript packages with `pnpm install && pnpm -r typecheck && pnpm -r test`.
