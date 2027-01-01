# Archway Flows

[![CI](https://github.com/Archway-AI/archway-flows/actions/workflows/ci.yml/badge.svg)](https://github.com/Archway-AI/archway-flows/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/live_demo-flows.archwayai.com-0f766e.svg)](https://flows.archwayai.com)
[![Temporal](https://img.shields.io/badge/durable_runtime-Temporal_(MIT)-141414.svg)](https://temporal.io)
[![Rust + QuickJS-NG](https://img.shields.io/badge/engine-Rust_%2B_QuickJS--NG-b7410e.svg)](docs/BENCHMARKS.md)
[![PostgreSQL 18](https://img.shields.io/badge/database-PostgreSQL_18_FORCE_RLS-336791.svg)](docs/database.md)

Archway Flows is an Apache-2.0 durable workflow engine for Shopify merchants, commerce agencies, and operations teams. Import real Shopify Flow `.flow` exports and n8n JSON workflows, edit and dry-run them in Flows Studio, and execute pinned versions durably on Temporal (MIT) with a Rust worker (`temporalio-sdk`, `wasmi`, QuickJS-NG, and `rmcp`) backed by PostgreSQL 18 (`FORCE ROW LEVEL SECURITY`).

![Flows Studio editing an imported Shopify Flow export with a 48-hour durable wait, auto-inserted post-wait Shopify order refresh, Liquid compilation, and Slack escalation](docs/assets/studio-shopify-flow-editor.png)

*An imported Shopify `.flow` export running in Flows Studio. After the 48-hour durable wait, the importer automatically inserts a `refresh_entity` (`shopify_get_order`) step so downstream conditions read live order state instead of a stale webhook snapshot.*

## Try it in 3 seconds (zero Docker)

Import a Shopify Flow workflow and an n8n workflow, validate them, and run a deterministic zero-write dry-run locally without starting Postgres, Temporal, or Docker:

```sh
pnpm install && pnpm build && pnpm demo
```

## Self-hosted quickstart (one command)

Start PostgreSQL 18 (`FORCE ROW LEVEL SECURITY`), schema bootstrap (`db-init`), Temporal, the bundled Commerce MCP sidecar (38 commerce tools with demo fixtures enabled until real provider keys are added), `flows-api`, `flows-worker`, and `flows-studio` in one command. The script generates a mode-600 `.env` with strong local secrets on first run and preserves your existing `.env` on reruns.

```sh
./deploy/single-host/up.sh
```

Verify readiness, save a draft flow, and run a zero-write dry-run simulation:

```sh
set -a && . ./.env && set +a
curl -fsS http://127.0.0.1:4101/readyz
curl -fsS -X POST http://127.0.0.1:4101/v1/flows -H "Authorization: Bearer $ARCHWAY_FLOWS_TOKEN" -H "Content-Type: application/json" \
  -d '{"slug":"hello-sim","title":"Normalize warehouse","definition":{"schema":"archway.flows.definition.v1","slug":"hello-sim","title":"Normalize warehouse","tenant":{"connectProfileSlug":"local"},"trigger":{"id":"start","type":"manual"},"nodes":[{"id":"shape","type":"transform","input":{},"fields":{"warehouse":{"$expr":"upper(trigger.warehouse)"}}}],"edges":[{"from":"start","port":"out","to":"shape"}]}}'
curl -fsS -X POST http://127.0.0.1:4101/v1/flows/hello-sim/simulate -H "Authorization: Bearer $ARCHWAY_FLOWS_TOKEN" -H "Content-Type: application/json" -d '{"triggerPayload":{"warehouse":"pdx"}}'
```

All ports bind to `127.0.0.1` by default (`4102` for `flows-studio`, `4101` for `flows-api`, `4105` for `commerce-mcp`, `8233` for Temporal UI, `7233` for Temporal gRPC, and `5439` for PostgreSQL 18). Prebuilt multi-arch images (`linux/amd64` and `linux/arm64`) publish to GitHub Container Registry as `ghcr.io/archway-ai/flows-api`, `ghcr.io/archway-ai/flows-studio`, and `ghcr.io/archway-ai/flows-worker`.

See the [database guide](docs/database.md#privilege-manifest-and-timing) for privilege checks and cold and warm startup measurements, and [deploy/single-host/README.md](deploy/single-host/README.md) for single-host Linux systemd deployments with atomic nightly PostgreSQL and blob backups.

## How it compares

| Capability | Shopify Flow | n8n | Archway Flows |
| --- | --- | --- | --- |
| License | Proprietary (Shopify only) | Sustainable Use License (source-available) | **Apache-2.0** (OSI open source) |
| Durable waits and crash recovery | Shopify managed | DB polling / Redis queue mode | **Temporal (MIT)** event-sourced replay with pinned `flow_version_id` |
| Post-wait stale webhook data | Silent stale read unless manually refetched | Manual HTTP refetch | **Auto-inserted `refresh_entity`** on `.flow` import |
| Code execution sandbox | Restricted Run Code | Node VM / task runners | **Isolated QuickJS-NG process + `wasmi` WASM** (`0.56 ms` warm median) |
| Multi-tenant isolation | Single store | Enterprise RBAC / separate instances | **PostgreSQL 18 `FORCE ROW LEVEL SECURITY`** + per-tenant fair queuing |
| Credential custody | Shopify app OAuth | Encrypted in n8n database | **Zero credentials in Flows DB** (external MCP sidecar / Archway Connect) |
| Commerce connectors | Shopify ecosystem | 400+ generic nodes | **38 commerce MCP tools** (Shopify Admin GraphQL `2026-10`, Slack, Stripe, Klaviyo, Gorgias, Zendesk, Resend) + OpenAPI pack runtime |
| Migration importers | Native `.flow` | Native JSON | **Real Shopify `.flow` + Liquid compiler** and **n8n JSON importer** |

### Honest trade-offs and current non-goals

- **Smaller built-in connector count than n8n.** We prioritize core commerce connectors (Shopify, Stripe, Slack, Klaviyo, Gorgias, Zendesk, Resend) plus an OpenAPI-to-MCP pack importer rather than maintaining 400+ generic SaaS wrappers.
- **Heavier footprint than a single SQLite container.** Durability and multi-tenant isolation come from PostgreSQL 18 (`FORCE RLS`) and Temporal, which adds moving parts compared to an in-process scheduler.
- **Explicit data context by design.** There is no implicit `items[]` auto-fan-out; workflows pass data explicitly through `trigger`, `steps.<id>.output`, `vars`, `split_out`, `aggregate`, and `for_each` (`loop.item`).
- **Governed approvals pair with Action Ledger.** Standalone quickstart boots without an external Action Ledger for authoring, simulation, and non-warranted execution; cryptographic approval warrants for governed live writes require Action Ledger.

## Visual tour

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/studio-code-editor.png" alt="Inline QuickJS JavaScript and TypeScript editor alongside an Action Ledger approval branch" />
      <p align="center"><strong>Inline QuickJS code editor + approval graph</strong><br/>Imported Shopify <code>run_code</code> nodes compile directly into isolated QuickJS-NG steps with live preview and Action Ledger approval branches.</p>
    </td>
    <td width="50%">
      <img src="docs/assets/studio-runs-history.png" alt="Live Temporal run history showing completed Shopify webhook, n8n, and manual runs with per-step receipts" />
      <p align="center"><strong>Live Temporal run history &amp; step traces</strong><br/>Every Shopify <code>2026-10</code> webhook, n8n workflow, and manual run records deterministic per-step receipts in PostgreSQL 18.</p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/studio-automations.png" alt="Automations workspace listing active Shopify, n8n, and manual workflows with pause and delete controls" />
      <p align="center"><strong>Automations workspace</strong><br/>Manage active, paused, and draft Shopify, n8n, and manual workflows with one-click Pause/Resume that preserves webhook URLs and tokens.</p>
    </td>
    <td width="50%">
      <img src="docs/assets/studio-extensions.png" alt="App steps catalog displaying commerce triggers, lookups, and actions" />
      <p align="center"><strong>Commerce app steps &amp; MCP tools</strong><br/>Browse pinned triggers, lookups, and actions across 7 estate manifests and the curated Top-25 commerce connector catalog.</p>
    </td>
  </tr>
</table>

## Architecture

```mermaid
flowchart LR
  TRIG["Flows Studio (WASM kernel via /api/kernel-wasm), CLI, webhooks, and schedules"] --> API["Flows API (Hono + Node 24)"]
  API --> PG[("PostgreSQL 18 (FORCE RLS)")]
  API --> TEMP["Temporal Server (MIT)"]
  TEMP --> WORKER["flows-worker (Rust + wasmi + flows-js-runner)"]
  WORKER --> PG
  WORKER -.->|"MCP tools (rmcp)"| CONNECT["Commerce MCP / Archway Connect"]
  WORKER -.->|"Optional approvals"| LEDGER["Action Ledger"]
```

## Measured performance

Every figure below comes from release builds on one 12-core Apple M6 arm64 machine under shared load, with zero errors across all runs. Run `node scripts/bench/run-all.mjs` to reproduce, and read [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for methodology, ranges, and caveats.

| Benchmark | Measured result | Scope |
| --- | --- | --- |
| Warm QuickJS-NG sandbox vs fresh Node.js process per call | **61.6x faster** median (0.563 ms vs 34.703 ms, cold sandbox 1.836 ms) | 7 alternating rounds of 100 calls (`WasmSandbox::execute_js`) |
| Rust kernel vs TypeScript authoring validator | **3.5x to 4.4x faster** median (validation 3.9x at 33.55 µs, expressions 3.5x at 0.316 µs, filters 4.4x at 0.506 µs) | 7 alternating rounds (`flows-kernel` vs `@archwayai/flows-config`) |
| Per-tenant fair queue under noisy-tenant burst | **92.6 ms vs 1,053.5 ms** median (quiet tenant finishes first in all 5 runs) | 5 end-to-end runs of 20 Temporal workflows (16 noisy, 4 quiet, limit 2) |

## Authoring, triggers, and importers

- **Flows Studio (`apps/studio`).** Visual editor with orthogonal edges, horizontal and vertical layouts, structured condition editing, inline step numbers and anomaly sparklines, an inline JavaScript and TypeScript code editor with isolated preview, past-run shadow comparison, provenance inspection, hosted form and chat pages (`/forms/[token]` and `/chat/[token]`), Connect binding management, and an interactive trigger tester.
- **Triggers and runtime.** Supports `connections_event`, `webhook` (including declarative lifecycle management for Shopify `2026-10`, Stripe, GitHub, Linear, and Zendesk), `schedule`, `poll`, `form`, `chat`, `email`, `manual`, `subflow`, and `mcp_tool`. Also supports `file_transform`, native multi-provider `llm` steps, `agent`, `agent_loop`, mid-flow human input resume, and `runMode` (`live`, `manual`, `draft`).
- **Public forms and chat.** Per-link run and paid-answer limits, synchronous concurrency caps, idempotency conflict checks, and trusted proxy caller-address rules are documented in [docs/PUBLIC-FORMS-AND-CHAT.md](docs/PUBLIC-FORMS-AND-CHAT.md).
- **Importers.** Import automations from Shopify Flow (`.flow` files with checksum verification, post-wait `refresh_entity` auto-insertion, `run_code`, Admin GraphQL, and Liquid-to-`$expr` translation via `archway-flows import-shopify-flow` or Flows Studio) and n8n JSON exports (via `archway-flows import-n8n`, `archway_flows_import_n8n`, or Flows Studio) with pre-publish account and credential checks.

## Documentation

- [Measured runtime benchmarks](docs/BENCHMARKS.md) covers warm QuickJS-NG isolation, Rust kernel throughput, per-tenant fair-queue isolation, and reproduction commands.
- [Standalone and paired deployments](docs/ESTATE-COMPATIBILITY.md) explains template availability, Connect profiles, and CRM and Help Desk compatibility checks.
- [Public forms and chat](docs/PUBLIC-FORMS-AND-CHAT.md) documents per-link limits, idempotency rules, and trusted proxy caller-address settings.
- [Architecture RFC](docs/RFC-PHASE-0.md) documents the architecture, security invariants, schemas, and phased roadmap.
- [Operations and autoscaling](docs/OPERATIONS-AUTOSCALING.md) covers Temporal worker scaling, shared blob storage, PostgreSQL 18 and PgBouncer sizing, tenant quotas, rolling upgrades, and disaster recovery.
- [Migrating from Shopify Flow](docs/MIGRATING-FROM-SHOPIFY-FLOW.md) covers `archway-flows import-shopify-flow`, Studio import, inline JS/TS `code` nodes, and trigger, wait, loop, and action mappings.
- [Migrating from n8n](docs/MIGRATING-FROM-N8N.md) covers `archway-flows import-n8n`, inline JS/TS (`QuickJS-NG`) and WebAssembly (`wasmi`) `code` nodes, data nodes, and Action Ledger approvals.
- [Runtime performance](docs/RUNTIME-PERFORMANCE.md) documents paired `--release` benchmarks showing a 9.6x to 135x end-to-end speedup and a reduction from 89 to 10 Temporal history events.
- [Database guide](docs/database.md) documents the PostgreSQL 18 `FORCE ROW LEVEL SECURITY` schema, migration phases, and role privileges.
- [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md), and [CHANGELOG.md](CHANGELOG.md) document vulnerability reporting, security invariants, contributor guidelines, community standards, and release history.

## Workspace layout

### Rust crates (`crates/`, 7 workspace crates)

- `crates/flows-kernel` is the zero-I/O deterministic Rust core compiled as an `rlib` and a `wasm32` `cdylib`. It parses Flow IR, checks 11 publish-time static rules, evaluates Connections-compatible Filter ASTs with `any`, `all`, and `none` list quantifiers, evaluates `$expr` expressions, and matches RFC 8785 canonical JSON and `connect-tool-digest/v1`.
- `crates/flows-data` runs deterministic data shaping (`transform`, `split_out`, `aggregate`, `sort`, `limit`, `dedupe`, and `compare_datasets`), externalizes payloads larger than 64 KiB off Temporal history as `$blobRef` references, and manages tenant-scoped `FlowStateKv`.
- `crates/flows-http` implements an SSRF-hardened HTTP client that blocks private, loopback, metadata, and IPv6-embedded addresses, pins resolved DNS addresses, checks redirects, caps streamed response bytes, paginates responses, and resolves `$secretRef` credentials.
- `crates/flows-sandbox` runs multi-tenant WebAssembly code under `#![forbid(unsafe_code)]` with `wasmi`, zero host imports, fuel, memory, and wall-clock caps, and a Rust transform compiler.
- `crates/flows-js-runner` runs inline JavaScript and TypeScript `code` nodes (up to 512 KiB) in a separate process launched with `env_clear()`, OXC type stripping and semantic checks, QuickJS-NG memory, stack, and interrupt limits, lossless recursive JSON output validation, and hard `SIGKILL` deadlines.
- `crates/flows-runner-archd` runs opt-in isolated CLI commands on per-organization `flows-runner-<org>` task queues. It requires an Action Ledger high-risk warrant, checks a SHA-256 binary allowlist, clears the environment with `env_clear()`, scrubs encoded credentials, writes a crash-safe `Sealed` journal, and fails closed when Linux namespaces, Landlock, or seccomp are unavailable.
- `crates/flows-worker` runs the Tokio and `temporalio-sdk` worker. It executes pinned-version `FlowRun` graphs, calls Archway Connect through `rmcp`, verifies Action Ledger warrants and receipts, syncs Temporal Schedules, cancels runs on consent withdrawal, enforces per-tenant concurrency and connector rate limits, and hosts a signed internal HTTP bridge.

### TypeScript and WebAssembly packages (`packages/` and `apps/`)

- `packages/kernel-wasm` bridges `flows-kernel` into Node and browsers over raw linear WebAssembly memory.
- `packages/db` provides the PostgreSQL 18 `FORCE ROW LEVEL SECURITY` schema driven by `sql/migrations.json` (9 transactional migrations, `sql/setup-app-role.sql`, `sql/setup-backup-role.sql`, and 4 concurrent index migrations), bootstrap helpers, and typed repositories across all 12 `fl_*` tables.
- `packages/config` implements the `archway.flows.config.v1` config-as-code engine with `diff`, `plan`, `apply`, `$secretRef` handling, a raw-secret scanner, Shopify Flow and n8n importers, and `simulateFlowDryRun`.
- `packages/extensions` provides the `archway.flow-extension.v1` registry, all 7 estate manifests (`commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, `crm`, and `helpdesk`), the curated Top-25 connector pack, 18 validated starter templates in `examples/templates/` and `packages/extensions/src/templates/`, the `mcp_tool` JSON-RPC 2.0 bridge, 24 `archway_flows_*` control-plane MCP tools, and the Archway Console OAuth 2.1 JWKS verifier.
- `packages/commerce-mcp` provides an Apache-2.0 standalone MCP sidecar with 38 commerce tools (18 Shopify Admin GraphQL `2026-10` tools plus Slack, Stripe, Klaviyo, Gorgias, Zendesk, Resend) and an OpenAPI pack runtime so third-party tokens stay outside Flows Postgres.
- `packages/agent-worker` runs bounded TypeScript agent tasks on the `flows-agent` queue or over a signed HTTP activity endpoint. It enforces `allowedTools`, defaults to read-only Connect tools, blocks self-approval, validates `outputSchema`, and emits Langfuse-compatible OpenTelemetry GenAI traces.
- `packages/cli` ships the `archway-flows` CLI (`--help`, `--version`, `init`, `validate`, `test`, `import-n8n`, `import-shopify-flow`, `import-openapi`, `verify-bundle`, `plan`, `apply`, `export`, `runs`, `replay`, `discover-tools`, `trigger`, `watch`, `mint-token`, and `approvals`).
- `apps/api` is the Hono HTTP control plane for flow versions, three-tier Console RBAC (`owner`/`admin`, `editor`, `viewer`), per-org run and step quotas (`GET/PUT /v1/quotas`, `GET /v1/usage`), immutable audit export (`GET /v1/audit/export`), Connections and Action Ledger `v0.2` HMAC ingress, signed webhooks, `POST /v1/mcp`, `POST /v1/mcp/control-plane`, `POST /v1/mcp/agent`, `GET /v1/extensions`, route-class tenant rate limiting, safe step replay, and run projections.
- `apps/studio` is the Flows Studio visual editor built with Next.js 16, React 19, `@archwayai/ui`, and `@xyflow/react` (MIT). It serves the compiled Rust WASM kernel at `/api/kernel-wasm` and runs standalone or mounts inside Archway Console through `FlowsStudioWorkspace`.
- `schemas/`, `examples/`, `console-app.manifest.json`, `agent-pack/`, and `deploy/single-host/` contain the JSON Schema 2020-12 contracts, 18 validated starter templates, Console manifest, verifiable GitOps agent pack, and Linux systemd deployment kit.

## Local development and verification

```sh
# Zero-Docker 3-second import and dry-run demo
pnpm demo

# Start local Postgres 18 (127.0.0.1:5439) and Temporal development server (127.0.0.1:7233, UI :8233)
docker compose up -d

# Run full Phase 0 through Phase 4 verification
bash scripts/verify-phase4.sh

# Launch Flows Studio locally at http://127.0.0.1:4102
pnpm --filter @archwayai/flows-studio dev
```
