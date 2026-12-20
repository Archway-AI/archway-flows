# Archway Flows — Agent Instructions

This repository is `Archway-AI/archway-flows` (Apache-2.0).

## Hard Invariants

1. **Permissive OSS only:** MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, Unlicense, Zlib, Unicode-3.0, MPL-2.0 (unmodified), PostgreSQL. Zero private dependencies, zero `ee/`/`enterprise/` packages, zero AGPL/GPL/SUL dependencies. (Note: `temporalio-*` crates ship MIT via `license-file = "LICENSE.txt"` verified SHA-256 `cf8fe045...`.)
2. **Zero provider credentials in Flows:** Flows holds graph definitions, trigger subscriptions, run projections, and KV/dedupe state. Third-party OAuth/API credentials live in Archway Connect (`mcp-server`) or Archway Console. Raw secrets in Flow definitions or Config-as-Code manifests must fail closed.
3. **Fail-closed multi-tenancy (`FORCE ROW LEVEL SECURITY`):** Every tenant table in Postgres 18 enforces `FORCE ROW LEVEL SECURITY` scoped by `current_setting('app.org_id', true)`. Runtime queries connect as a `NOSUPERUSER NOBYPASSRLS` application role (`flows_app`).
4. **Temporal determinism:** `FlowRun` always loads an immutable `flow_version_id` snapshot. Never perform I/O, system clock reads, or random generation inside workflow code — isolate all side effects in Temporal Activities.
5. **Governed side effects:** Every `non_idempotent` tool/action node must declare an `idempotencyKey` expression. Governed writes verify the Action Ledger `war_v1` warrant immediately before executing, pass `warrant.actionId` as the downstream idempotency key, and seal `succeeded | failed | unknown` via `/v1/actions/:id/complete`.
6. **RFC 8785 canonical JSON parity:** Canonicalization must sort object keys by UTF-16 code units (matching `archway-action-ledger/conformance/v1/vectors.json` and `mcp-server/lib/connect/tool-digest.ts`) and reject lone surrogates and non-finite floats.
7. **Connections webhook verification parity:** Verify `t=<unixSec>,v1=<hex>` HMAC-SHA256 over `${timestampSec}.${rawBody}` using constant-time comparison and a 300s default replay window over raw request bytes only.
8. **Explicit data context:** No n8n implicit `items[]` fan-out. Data flows through explicit `trigger`, `steps.<id>.output`, `vars`, and `loop.item`.

## Commands

- Rust: `cargo test --workspace` and `cargo clippy --workspace --all-targets -- -D warnings`
- WASM: `cargo build -p flows-kernel --target wasm32-unknown-unknown --release`
- TypeScript: `pnpm install && pnpm -r typecheck && pnpm -r test`
