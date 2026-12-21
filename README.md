# Archway Flows

Open-source, durable, governed automation engine for commerce, operations, and AI agents (Apache-2.0).

Combines Shopify Flow's commerce-native clarity with n8n's all-estate automation breadth on **Temporal (MIT)**, **Rust (`temporalio-sdk` + `wasmi` + `rmcp`)**, **Postgres 18 (`FORCE ROW LEVEL SECURITY`)**, **Archway Connections**, **Archway Connect**, and **Archway Action Ledger**.

## Architecture & Verification Evidence

- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) — Architecture RFC, security invariants, schemas, and phased roadmap.
- [docs/PHASE-0-EVIDENCE.md](docs/PHASE-0-EVIDENCE.md) — Phase 0 (Proof & Foundation) verification log (`scripts/verify-phase0.sh`).
- [docs/PHASE-1-EVIDENCE.md](docs/PHASE-1-EVIDENCE.md) — Phase 1 (Durable Core, Data/HTTP, Replay & Estate Extensions) verification log (`scripts/verify-phase1.sh`).
- [docs/PHASE-2-EVIDENCE.md](docs/PHASE-2-EVIDENCE.md) — Phase 2 (`wasmi` Code Sandbox, Bounded Agent Worker, Isolated CLI Runner & Hardening) verification log (`scripts/verify-phase2.sh`).
- [docs/PHASE-3-EVIDENCE.md](docs/PHASE-3-EVIDENCE.md) — Phase 3 (Flows Studio Visual Editor, Expression Autocomplete, Inline `pinData`, Live `dry_run`, GitOps Diff & 6-App / 12-Template Catalog) verification log (`scripts/verify-phase3.sh`).
- [docs/RUNTIME-PERFORMANCE.md](docs/RUNTIME-PERFORMANCE.md) — Runtime performance architecture, paired `--release` benchmarks (9.6×–135× E2E speedup, 89 → 10 history events), and reproduction guide.

## Workspace Layout

### Rust Crates (`crates/`)
- `crates/flows-kernel` — Zero-I/O deterministic Rust core (`rlib` + `wasm32` `cdylib`): Flow IR parser, 11 publish-time static rules, Connections-compatible Filter AST (+ `any`/`all`/`none` list quantifiers), deterministic `$expr` evaluator, RFC 8785 canonical JSON & `connect-tool-digest/v1` parity.
- `crates/flows-data` — Deterministic data shaping (`transform`, `split_out`, `aggregate`, `sort`, `limit`, `dedupe`, `compare_datasets`), `$blobRef` externalization (>64 KiB off Temporal history), and tenant-scoped `FlowStateKv`.
- `crates/flows-http` — SSRF-hardened Rust HTTP client (private/loopback/metadata/IPv6-embedded blocking, DNS pinning, redirect hardening, streaming byte caps, pagination, `$secretRef` auth).
- `crates/flows-sandbox` — `#![forbid(unsafe_code)]` multi-tenant `wasmi` WebAssembly code sandbox (zero host imports, fuel/memory/wall-clock caps, pure-Rust transform compiler).
- `crates/flows-runner-archd` — Opt-in isolated CLI runner for per-org `flows-runner-<org>` task queues (mandatory Action Ledger `high`-risk warrant, SHA-256 binary allowlist, `env_clear()`, encoded credential scrubbing, crash-safe `Sealed` journal, fail-closed Linux namespaces/Landlock/seccomp).
- `crates/flows-worker` — Tokio + `temporalio-sdk` Rust worker: pinned-version `FlowRun` interpreter, `rmcp` Connect client, Action Ledger warrant/receipt integration, Schedules, consent-withdrawal cancellation, per-tenant concurrency & connector rate limits, signed internal HTTP bridge.

### TypeScript & WASM Packages (`packages/` & `apps/`)
- `packages/kernel-wasm` — Raw linear-memory WASM loader bridging `flows-kernel` into Node & browser.
- `packages/db` — Postgres 18 `FORCE ROW LEVEL SECURITY` schema (`sql/0001_init.sql`, `sql/0002_phase1_runtime.sql`), bootstrap & typed repositories.
- `packages/config` — `archway.flows.config.v1` config-as-code engine (`diff`, `plan`, `apply`, `$secretRef`, raw-secret scanner, deterministic `simulateFlowDryRun`).
- `packages/extensions` — `archway.flow-extension.v1` registry, all 6 estate manifests (`commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, `helpdesk`), 12 validated starter templates (`examples/templates/`), `mcp_tool` JSON-RPC 2.0 bridge, and Console OAuth 2.1 JWKS verifier.
- `packages/agent-worker` — Bounded TypeScript agent worker (`flows-agent` queue / signed HTTP activity, strict Connect MCP `allowedTools` & read-only default, anti-self-approval, `outputSchema`, Langfuse-compatible OpenTelemetry GenAI traces).
- `packages/cli` — `archway-flows` CLI (`init`, `validate`, `plan`, `apply`, `export`, `runs`, `test --dry-run`, `replay --from`).
- `apps/api` — Hono HTTP control plane (flow versions, Connections & Action Ledger `v0.2` HMAC ingress, signed webhooks, `POST /v1/mcp`, `GET /v1/extensions`, route-class tenant rate limiting, safe step replay, run projections).
- `apps/studio` — Flows Studio visual editor (`Next.js 16` + `React 19` + `@archwayai/ui` + `@xyflow/react` MIT): standalone app & mountable `FlowsStudioWorkspace` for Console, lossless React Flow graph round-trip, typed `$expr` autocomplete & JSON tree picker, inline `pinData` editor, live `dry_run` trace drawer, GitOps `archway.flows.config.v1` diff/export, version rollback, and 12-template gallery.
- `schemas/` & `examples/` — JSON Schema 2020-12 contracts, reference flows, and 12 validated starter templates (`examples/templates/`).

## Quickstart & Verification

```sh
# Start local Postgres 18 (127.0.0.1:5439) and Temporal dev server (127.0.0.1:7233, UI :8233)
docker compose up -d

# Run full Phase 0 + Phase 1 + Phase 2 + Phase 3 end-to-end verification (546 tests + Rust/npm license audit + 15 CLI dry-runs + live Studio SSR + Temporal E2E)
bash scripts/verify-phase3.sh

# Launch Flows Studio locally (http://127.0.0.1:4102)
pnpm --filter @archwayai/flows-studio dev
```
