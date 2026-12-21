# Archway Flows

Archway Flows is an Apache-2.0 durable automation engine for commerce, operations, and AI agents. It runs on Temporal (MIT), Rust (`temporalio-sdk`, `wasmi`, and `rmcp`), Postgres 18 (`FORCE ROW LEVEL SECURITY`), Archway Connections, Archway Connect, and Archway Action Ledger.

## Architecture and verification evidence

- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) documents the architecture RFC, security invariants, schemas, and phased roadmap.
- [docs/PHASE-0-EVIDENCE.md](docs/PHASE-0-EVIDENCE.md) records the Phase 0 verification log for `scripts/verify-phase0.sh`.
- [docs/PHASE-1-EVIDENCE.md](docs/PHASE-1-EVIDENCE.md) records the Phase 1 verification log for durable control flow, data shaping, HTTP, replay, and estate extensions in `scripts/verify-phase1.sh`.
- [docs/PHASE-2-EVIDENCE.md](docs/PHASE-2-EVIDENCE.md) records the Phase 2 verification log for the `wasmi` code sandbox, bounded agent worker, isolated CLI runner, and rate limiting in `scripts/verify-phase2.sh`.
- [docs/PHASE-3-EVIDENCE.md](docs/PHASE-3-EVIDENCE.md) records the Phase 3 verification log for Flows Studio, expression autocomplete, inline `pinData`, live `dry_run`, GitOps diffs, and the 6-app, 12-template catalog in `scripts/verify-phase3.sh`.
- [docs/RUNTIME-PERFORMANCE.md](docs/RUNTIME-PERFORMANCE.md) documents the runtime performance architecture, paired `--release` benchmarks showing a 9.6x to 135x end-to-end speedup and a reduction from 89 to 10 history events, and reproduction steps.

## Workspace layout

### Rust crates (`crates/`)

- `crates/flows-kernel` is the zero-I/O deterministic Rust core compiled as an `rlib` and a `wasm32` `cdylib`. It parses Flow IR, checks 11 publish-time static rules, evaluates Connections-compatible Filter ASTs with `any`, `all`, and `none` list quantifiers, evaluates `$expr` expressions, and matches RFC 8785 canonical JSON and `connect-tool-digest/v1`.
- `crates/flows-data` runs deterministic data shaping (`transform`, `split_out`, `aggregate`, `sort`, `limit`, `dedupe`, and `compare_datasets`), externalizes payloads larger than 64 KiB off Temporal history as `$blobRef` references, and manages tenant-scoped `FlowStateKv`.
- `crates/flows-http` implements an SSRF-hardened HTTP client that blocks private, loopback, metadata, and IPv6-embedded addresses, pins resolved DNS addresses, checks redirects, caps streamed response bytes, paginates responses, and resolves `$secretRef` credentials.
- `crates/flows-sandbox` runs multi-tenant WebAssembly code under `#![forbid(unsafe_code)]` with `wasmi`, zero host imports, fuel, memory, and wall-clock caps, and a Rust transform compiler.
- `crates/flows-runner-archd` runs opt-in isolated CLI commands on per-organization `flows-runner-<org>` task queues. It requires an Action Ledger high-risk warrant, checks a SHA-256 binary allowlist, clears the environment with `env_clear()`, scrubs encoded credentials, writes a crash-safe `Sealed` journal, and fails closed when Linux namespaces, Landlock, or seccomp are unavailable.
- `crates/flows-worker` runs the Tokio and `temporalio-sdk` worker. It executes pinned-version `FlowRun` graphs, calls Archway Connect through `rmcp`, verifies Action Ledger warrants and receipts, syncs Temporal Schedules, cancels runs on consent withdrawal, enforces per-tenant concurrency and connector rate limits, and hosts a signed internal HTTP bridge.

### TypeScript and WebAssembly packages (`packages/` and `apps/`)

- `packages/kernel-wasm` bridges `flows-kernel` into Node and browsers over raw linear WebAssembly memory.
- `packages/db` provides the Postgres 18 `FORCE ROW LEVEL SECURITY` schema (`sql/0001_init.sql` and `sql/0002_phase1_runtime.sql`), bootstrap helpers, and typed repositories.
- `packages/config` implements the `archway.flows.config.v1` config-as-code engine with `diff`, `plan`, `apply`, `$secretRef` handling, a raw-secret scanner, and `simulateFlowDryRun`.
- `packages/extensions` provides the `archway.flow-extension.v1` registry, all 6 estate manifests (`commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, and `helpdesk`), 12 validated starter templates in `examples/templates/`, the `mcp_tool` JSON-RPC 2.0 bridge, and the Archway Console OAuth 2.1 JWKS verifier.
- `packages/agent-worker` runs bounded TypeScript agent tasks on the `flows-agent` queue or over a signed HTTP activity endpoint. It enforces `allowedTools`, defaults to read-only Connect tools, blocks self-approval, validates `outputSchema`, and emits Langfuse-compatible OpenTelemetry GenAI traces.
- `packages/cli` ships the `archway-flows` CLI with `init`, `validate`, `plan`, `apply`, `export`, `runs`, `test --dry-run`, and `replay --from`.
- `apps/api` is the Hono HTTP control plane for flow versions, Connections and Action Ledger `v0.2` HMAC ingress, signed webhooks, `POST /v1/mcp`, `GET /v1/extensions`, route-class tenant rate limiting, safe step replay, and run projections.
- `apps/studio` is the Flows Studio visual editor built with Next.js 16, React 19, `@archwayai/ui`, and `@xyflow/react` (MIT). It runs standalone or mounts inside Archway Console through `FlowsStudioWorkspace`. It supports round-trip React Flow editing, typed `$expr` autocomplete and a JSON tree picker, an inline `pinData` editor, a live `dry_run` trace drawer, GitOps `archway.flows.config.v1` diff and export, version rollback, and a 12-template gallery.
- `schemas/` and `examples/` contain the JSON Schema 2020-12 contracts, reference flows, and 12 validated starter templates in `examples/templates/`.

## Quickstart and verification

```sh
# Start local Postgres 18 (127.0.0.1:5439) and Temporal development server (127.0.0.1:7233, UI :8233)
docker compose up -d

# Run full Phase 0 through Phase 3 verification (546 tests, Rust and npm license audit, 15 CLI dry-runs, live Studio SSR, and Temporal end-to-end suites)
bash scripts/verify-phase3.sh

# Launch Flows Studio locally at http://127.0.0.1:4102
pnpm --filter @archwayai/flows-studio dev
```
