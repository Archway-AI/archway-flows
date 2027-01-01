# Archway Flows

[![CI](https://github.com/Archway-AI/archway-flows/actions/workflows/ci.yml/badge.svg)](https://github.com/Archway-AI/archway-flows/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Live Demo](https://img.shields.io/badge/live_demo-flows.archwayai.com-0f766e.svg)](https://flows.archwayai.com)
[![Temporal](https://img.shields.io/badge/durable_runtime-Temporal_(MIT)-141414.svg)](https://temporal.io)
[![Rust + QuickJS-NG](https://img.shields.io/badge/engine-Rust_%2B_QuickJS--NG-b7410e.svg)](docs/BENCHMARKS.md)
[![PostgreSQL 18](https://img.shields.io/badge/database-PostgreSQL_18_FORCE_RLS-336791.svg)](docs/database.md)

**Import a Shopify Flow or n8n workflow, inspect what changed, test with zero writes, and run it durably on a self-hosted Rust + Temporal engine.**

Archway Flows is an Apache-2.0 self-hostable commerce automation engine backed by a Rust worker (`temporalio-sdk`, `wasmi`, QuickJS-NG, and `rmcp`) and PostgreSQL 18 (`FORCE ROW LEVEL SECURITY`). Every run pins an immutable `flow_version_id` snapshot on Temporal (MIT) so mid-wait edits never corrupt in-flight timers.

> **Status: Developer preview.** Engine invariants, all 10 standalone recipes, and 30 built-in connector tools across 9 providers are **Workflow-tested in CI** through mock-backed multi-process verification (`scripts/e2e-standalone-stack.mjs`, the 10-workflow Node harness, and local Temporal worker restarts against controlled loopback mock provider servers), not live external vendor store qualification. Verify imported workflows and vaulted credentials on a **Shopify Partners development store** and provider sandboxes before production cutover.

![Flows Studio editing an imported Shopify Flow export with a 48-hour durable wait, auto-inserted post-wait Shopify order refresh, Liquid compilation, and Slack escalation](docs/assets/studio-shopify-flow-editor.png)

*An imported Shopify `.flow` export running in Flows Studio. Every run pins an immutable `flow_version_id` snapshot on Temporal, and after the 48-hour durable wait the importer automatically inserts an explicit `refresh_entity` (`shopify_get_order`) step to fetch live order state before downstream conditions run.*

## Simulate your first order review

Try the [order review workflow](examples/commerce-order-review.flow.json) from the repository root with Node.js 24+ and pnpm 10+. The demo runs locally without Docker, API keys or an Archway account.

```sh
pnpm --filter '@archwayai/flows-cli...' install --frozen-lockfile --ignore-scripts
pnpm demo:order-review
```

The [sample order](examples/triggers/pre-order.json) contains a pre-order item. Follow the four steps in the JSON trace. The order matches the review rule. The simulator previews the lookup, assumes approval and shows the note it would write for `demo-1042`. Look for `"finalStatus": "succeeded"` and `"executedExternalWrites": 0`.

To see the other path, run the CLI without a trigger payload. The branch returns `false` and the simulation ends after one step.

```sh
node packages/cli/dist/index.js test examples/commerce-order-review.flow.json --dry-run
```

For the full editor and worker, follow the [self-host quickstart](#self-hosted-quickstart-one-command).

## Try it locally (zero Docker)

Import a Shopify Flow workflow and an n8n workflow, validate them, and run a deterministic zero-write dry-run locally without starting Postgres, Temporal, or Docker.

**Build-from-source prerequisites:** **Node.js 24+**, **pnpm 10+**, and the **Rust toolchain** (`cargo` + `rustup`) with the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`). `pnpm build` compiles the Rust WASM flow validator kernel (`crates/flows-kernel` -> `packages/kernel-wasm`), so building from source requires Rust in addition to Node.js. *(If you only want to run the Dockerized self-hosted stack without building from source, skip ahead to [Self-hosted quickstart](#self-hosted-quickstart-one-command).)*

One-time setup on a fresh clone (adds the Rust WASM target, installs workspace dependencies, and builds TypeScript + Rust WASM):

```sh
rustup target add wasm32-unknown-unknown
pnpm install && pnpm build
```

Run the zero-Docker import and dry-run demo (~3 s warm / ~16 s cold on Linux x86_64), or invoke the CLI directly from the repository root (`pnpm run flows ...` or `node packages/cli/dist/index.js ...`; use `archway-flows` directly after `npm link` or a global install):

```sh
pnpm demo
pnpm run demo:durable-recovery
pnpm run flows --version
```

Run `pnpm run demo:durable-recovery` for the 90-second durable recovery sequence (Stage 1 imports a Shopify `.flow` export with a 48-hour wait, auto-inserts `refresh_entity`, and runs a strict zero-write dry-run; Stage 2 executes a distinct 4-second real Temporal graceful worker shutdown/restart (`worker1.shutdown()` -> `worker2`) and pinned-version replay test against `commerce-mcp-mock` when `temporal` CLI and `cargo` are installed, or pass `--offline` for a zero-Docker preview; unplanned `SIGKILL` crash recovery requires an independent process-termination test). In Flows Studio, open `/playground` for the zero-install stateless Studio playground (no account, no database storage; workflows are evaluated server-side at `/api/playground/evaluate` with `Cache-Control: no-store`, fail-closed secret scanning, and untrusted JS `code` execution disabled).

## Reproduce every claim

Every command below runs from the repository root after `pnpm install && pnpm build`:

| Claim | Command | What it verifies |
| --- | --- | --- |
| CLI runs from a fresh repo clone | `pnpm run flows --version` (or `node packages/cli/dist/index.js --version`) | Prints the CLI version from the repo root with zero global install |
| Import Shopify Flow + n8n and zero-write dry-run (zero Docker) | `pnpm demo` | Imports a real Shopify `.flow` export and an n8n JSON workflow, validates in TypeScript and Rust WASM, scans for raw secrets, and runs dry-runs with `0` external writes |
| 90-second durable recovery proof (live Temporal or `--offline`) | `pnpm run demo:durable-recovery` | Stage 1 imports a 48h Shopify `.flow` wait workflow and verifies TS + Rust WASM parity and strict dry-run (`0` writes); Stage 2 runs a real Temporal graceful worker shutdown/restart (`worker1.shutdown()` -> `worker2`) + pinned `flow_version_id` replay test against `commerce-mcp-mock` (or `--offline` preview without Docker) |
| Public migration compatibility corpus (12 fixtures: 9 strict dry-run + 3 expected blockers) | `FLOWS_REQUIRE_WASM=1 node scripts/verify-migration-corpus.mjs` | Verifies 8 Shopify `.flow` exports (including binary-digest prefix, Liquid control tags, 64-bit IDs, post-wait refresh, and shop-money blocker) and 4 n8n JSON exports in TS, Rust WASM, and CLI `--strict` dry-runs (9 strict zero-write dry-runs + 3 fail-closed activation blockers; [corpus](examples/migration-corpus/README.md)) |
| Turnkey live Shopify dev-store qualification (Gate A) | `node scripts/qualify-live-shopify.mjs --plan` | Prints the 6-step Gate A dev-store test matrix (including exact `>= $500.00` spend-tier boundaries and Reconciliation Queue) and receipt schema; run `--check-env` to validate 2026 OAuth config fail-closed and `--confirm-dev-store --out <receipt.json>` for the redacted read-only connectivity prerequisite receipt (`gateAComplete: false`) |
| Community connector scaffold SDK + behavioral contract test | `node --test scripts/scaffold-connector.test.mjs` | Scaffolds a closed-schema connector, `connect-tool-digest/v1` `schemaHash` descriptor, and offline contract test suite via `scripts/scaffold-connector.mjs` and executes all generated tests |
| Dry-run with lossless 64-bit IDs, `--ignore-pins` & `--strict` (32/32 examples) | `node packages/cli/dist/index.js test examples/commerce-order-review.flow.json --dry-run` | Emits `simulatedDecisionPathVerified` (canonical field; `businessOutcomeVerified` is a deprecated compatibility alias), `liveProviderVerified: false`, `requiredFixtures`, and per-step `provenance` with `externalCallsExecuted: 0`. All 32 repository examples (`10` standalone + `18` estate templates + `3` extension starters + `1` root `examples/commerce-order-review.flow.json`) verify cleanly under `test --strict` (`simulatedDecisionPathVerified: true`, `liveProviderVerified: false`; pass `--input <file\|json> --ignore-pins` for custom payloads) |
| Architecture, SQL `FORCE RLS`, determinism & OSS license checks | `pnpm check` (`node scripts/check-invariants.mjs`) | Verifies PostgreSQL 18 `FORCE RLS`, zero credential columns in SQL, Temporal workflow determinism, 0 enterprise dirs, and permissive OSS licenses |
| Documentation & CLI command drift check | `node scripts/check-doc-drift.mjs` | Verifies tool counts, quickstart commands, Recharge V2 vs legacy webhook accuracy, canonical 166 active ISO-4217 Table A.1 decimal codes, Klaviyo revision drift in optional `packages/commerce-mcp/README.md` and `examples/standalone/README.md` when present, and executes `node packages/cli/dist/index.js --version` |
| Standalone stack E2E verification (Developer preview, mock-backed) | `node scripts/e2e-standalone-stack.mjs` | Runs mock-backed multi-process verification across `commerce-mcp`, `flows-api`, and an optional Rust Temporal worker against controlled loopback mock servers (`demo` vs Shopify-only live discovery and `10/10` standalone `connect-tool-digest/v1` parity). Distinct from live external vendor store qualification; verify on a Shopify Partners development store before production cutover |
| One-command self-hosted stack | `./deploy/single-host/up.sh` | Starts Postgres 18, Temporal, `commerce-mcp`, `flows-api`, `flows-worker`, and `flows-studio` on `127.0.0.1` with generated mode-600 `.env` |
| Isolated sandbox, Rust kernel & fair-queue benchmarks | `node scripts/bench/run-all.mjs` | Reproduces warm/cold QuickJS-NG, Rust kernel, and Temporal per-tenant fair-queue measurements ([methodology](docs/BENCHMARKS.md)) |

## What works without an Archway account?

| Capability | Works without an Archway account? | Standalone behavior |
| --- | --- | --- |
| CLI importers (`import-shopify-flow`, `import-n8n`, `import-openapi`), `validate`, zero-write `test --dry-run` | **Yes (zero Docker)** | Runs locally via `pnpm run flows ...` or `node packages/cli/dist/index.js ...` with bundled Top-25 descriptors and bounded JS `code` evaluation |
| Full self-hosted stack (`flows-api`, `flows-worker`, `flows-studio`, PostgreSQL 18 `FORCE RLS`, Temporal) | **Yes** | `./deploy/single-host/up.sh` bootstraps local secrets and binds all services to `127.0.0.1` |
| Commerce connectors & credential custody | **Yes** | Bundled Apache-2.0 `commerce-mcp` sidecar (60 executable tools across 12 commerce providers — 26 Shopify Admin `2026-10` with 24h Dev Dashboard client-credentials auto-refresh + 34 across 11 ecosystem providers, OpenAPI 3.x packs, AES-256-GCM vault outside Flows Postgres) |
| Human approvals (`approval` nodes) | **Yes** | Built-in HMAC-SHA256-signed local warrants (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1` when `ACTION_LEDGER_URL` is unset) |
| Offline run provenance verification (`verify-bundle`) | **Yes** | Verifies hash chains and HMAC signatures locally without a server |
| Multi-store agency OAuth custody, paired estate templates (`examples/templates/`), centralized cross-service Action Ledger policies | **Optional (paired Archway Estate)** | Add Archway Connect, Console, Connections, or Action Ledger only when you need multi-org OAuth custody or centralized estate governance ([details](docs/ESTATE-COMPATIBILITY.md)) |

## Self-hosted quickstart (one command)

Start PostgreSQL 18 (`FORCE ROW LEVEL SECURITY`), schema bootstrap (`db-init`), Temporal, the bundled Commerce MCP sidecar (60 executable tools across 12 built-in commerce providers — 26 Shopify Admin `2026-10` + 34 across 11 ecosystem providers — with demo fixtures enabled until real provider keys are added, 2026 Shopify Dev Dashboard 24-hour client-credentials auto-refresh, an OpenAPI pack runtime, and an AES-256-GCM encrypted sidecar credentials vault), `flows-api`, `flows-worker` (with standalone built-in HMAC-signed approvals active by default when `ACTION_LEDGER_URL` is unset), and `flows-studio` in one command. The script generates a mode-600 `.env` with strong local secrets on first run and preserves your existing `.env` on reruns.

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

All ports bind to `127.0.0.1` by default (`4102` for `flows-studio`, `4101` for `flows-api`, `4105` for `commerce-mcp`, `8233` for Temporal UI, `7233` for Temporal gRPC, and `5439` for PostgreSQL 18). By default, `./deploy/single-host/up.sh` builds `flows-api`, `flows-worker`, `flows-studio`, and `commerce-mcp` locally from source (`docker compose -f compose.quickstart.yml up -d --build`); if you manage `.env` yourself, run `docker compose -f compose.quickstart.yml up -d --build` directly. Prebuilt multi-arch images (`linux/amd64` and `linux/arm64`) are published to GitHub Container Registry as `ghcr.io/archway-ai/flows-api`, `ghcr.io/archway-ai/flows-studio`, and `ghcr.io/archway-ai/flows-worker`, and currently require authenticated GHCR access (`docker login ghcr.io`) until public anonymous image visibility is enabled.

See the [database guide](docs/database.md#privilege-manifest-and-timing) for privilege checks and cold and warm startup measurements, and [deploy/single-host/README.md](deploy/single-host/README.md) for single-host Linux systemd deployments with atomic nightly PostgreSQL and blob backups.

### Starter templates: standalone OSS vs paired Archway Estate

- **Standalone self-hosted OSS (`examples/standalone/`):** Start here when running Archway Flows standalone with the bundled `commerce-mcp` sidecar. Ships 10 ready-to-run standalone merchant workflows wired directly to `commerce-mcp` tools (`shopify_*`, `slack_*`, `klaviyo_*`, `gorgias_*`, `loop_returns_*`, `recharge_*`, `resend_*`), all validated with zero `UNKNOWN_TOOL` against live sidecar discovery:
  - `examples/standalone/shopify-webhook-vip-order-tag.flow.json` — zero-dependency 1-store starter tagging paid orders (`orders/paid`) by spend tier (`spend-platinum` `$500+`, `spend-gold` `$200+`, `spend-standard` under `$200`).
  - `examples/standalone/shopify-webhook-high-value-hold-slack.flow.json` — `$500+` `orders/create` multi-location fulfillment hold gated behind built-in standalone HMAC-signed approvals + Slack notification.
  - `examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json` — durable 48-hour wait + `refresh_entity` live order recheck + Slack escalation and metafield stamping.
  - `examples/standalone/shopify-webhook-low-inventory-restock.flow.json` — paginated multi-location `shopify_get_inventory_data` alert when `total_available < 10`.
  - `examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json` — approval-gated `shopify_capture_payment` + order tagging (Shopify only).
  - Plus 5 more standalone recipes in `examples/standalone/README.md`: VIP customer Klaviyo sync, cancelled order Gorgias triage, `examples/standalone/shopify-loop-return-triage.flow.json` (native `provider: "loop_returns"` webhook trigger configured out of the box), `examples/standalone/shopify-recharge-failed-charge-recovery.flow.json` (native `provider: "recharge"` webhook trigger configured out of the box), and VIP Resend thank-you email. Missing delivery headers on Loop Returns and Recharge webhooks fall back to verified event+payload digests rather than colliding on mutable return or charge IDs.
  Follow [docs/SHOPIFY-QUICKSTART.md](docs/SHOPIFY-QUICKSTART.md) for the copy-pasteable 1-store, 1-test-order VIP tagging tutorial and live Dev Dashboard vault setup.
- **Paired Archway Estate (`examples/templates/`):** 18 multi-app templates (`commerce_*`, `crm_*`, `helpdesk_*`, `reviews_*`, `subscriptions_*`, `campaigns_*`, and `convert_*`) intended for deployments paired with Archway Connect and estate modules; see [Standalone and paired deployments](docs/ESTATE-COMPATIBILITY.md).
- **Strict dry-run verification (`32/32` examples):** All 32 repository examples (`10` standalone in `examples/standalone/` + `18` estate templates in `examples/templates/` + `3` extension starters in `examples/extensions/` + `1` root `examples/commerce-order-review.flow.json`) verify cleanly under `test --strict` (`simulatedDecisionPathVerified: true`, `liveProviderVerified: false`).

## How it compares

| Capability | Shopify Flow | n8n | Archway Flows |
| --- | --- | --- | --- |
| License | Proprietary (Shopify only) | Sustainable Use License (source-available) | **Apache-2.0** (OSI open source) |
| Durable waits and crash recovery | Shopify managed | DB polling / Redis queue mode | **Temporal (MIT)** event-sourced replay with pinned `flow_version_id` |
| Mid-wait edits & version pinning | Resumes waiting runs using subsequently edited workflow logic | DB-persisted execution snapshot (no event-sourced replay) | **Pinned immutable `flow_version_id` snapshot** with Temporal replay safety and explicit `refresh_entity` steps |
| Code execution sandbox | Restricted Run Code | Node VM / task runners | **Isolated QuickJS-NG process + `wasmi` WASM** (`0.56 ms` warm sandbox call; `1.84 ms` cold) |
| Multi-tenant isolation | Single store | Enterprise RBAC / separate instances | **PostgreSQL 18 `FORCE ROW LEVEL SECURITY`** + per-tenant fair queuing |
| Credential custody | Shopify app OAuth | Encrypted in n8n database | **Zero credentials in Flows DB** (AES-256-GCM encrypted MCP sidecar vault with 2026 Shopify Dev Dashboard 24-hour client-credentials auto-refresh / Archway Connect) |
| Commerce connectors | Shopify ecosystem | 400+ generic nodes | **60 executable tools across 12 built-in commerce providers** (26 Shopify Admin `2026-10` + 34 across 11 ecosystem providers: HubSpot 6, Zendesk 5, Stripe 4, Gorgias 4, Klaviyo 3, Slack 2, Resend 2, Google Sheets 2, ShipStation 2, Recharge 2, Loop Returns 2) + OpenAPI pack runtime + AES-256-GCM encrypted sidecar credentials vault |
| Migration importers | Native `.flow` | Native JSON | **Shopify `.flow` + Liquid compiler** (27 exact + 6 derived triggers flagged for review) and **n8n JSON importer** (explicit hazard detection for unknown fields, dropped parameters, and cardinality mismatches) |

### Honest trade-offs and current non-goals

- **Strong durable engine paired with a focused, honestly tested commerce connector suite.** Archway Flows ships 60 executable tools across 12 built-in commerce providers (26 Shopify Admin `2026-10` + 34 across 11 ecosystem providers: HubSpot 6, Zendesk 5, Stripe 4, Gorgias 4, Klaviyo 3, Slack 2, Resend 2, Google Sheets 2, ShipStation 2, Recharge 2, Loop Returns 2), an OpenAPI-to-MCP pack runtime, and an AES-256-GCM encrypted sidecar credentials vault with Shopify Dev Dashboard (`dev.shopify.com`) 24-hour client-credentials auto-refresh rather than maintaining 400+ generic SaaS wrappers like n8n. In CI (Developer preview), `scripts/e2e-standalone-stack.mjs`, the 10-workflow Node harness, and all 10 standalone workflows in `examples/standalone/` covering 30 tools across 9 providers run **mock-backed multi-process verification** (**Workflow tested**) in strict `live` mode against controlled loopback mock HTTP/GraphQL servers (with the remaining 30 built-in tools **Contract tested** against controlled mocks), alongside real Rust Temporal `merchant_workflows_e2e` local worker-restart tests. That mock-backed verification is distinct from live external vendor store qualification; always validate imported workflows and credentials on your own Shopify Partners development store and provider sandboxes (**Provider verified**) before production cutover.
- **Heavier footprint than a single SQLite container.** Durability and multi-tenant isolation come from PostgreSQL 18 (`FORCE RLS`) and Temporal, which adds moving parts compared to an in-process scheduler.
- **Explicit data context by design.** There is no implicit `items[]` auto-fan-out; workflows pass data explicitly through `trigger`, `steps.<id>.output`, `vars`, `split_out`, `aggregate`, and `for_each` (`loop.item`).
- **Built-in standalone approvals with zero external services; optional external Action Ledger for enterprise governance.** When `ACTION_LEDGER_URL` is unset (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`, active by default in standalone quickstart), `flows-worker` issues HMAC-SHA256-signed local approval warrants so approval-gated workflows (such as high-value order holds) run end-to-end with zero external services. Pair an external Action Ledger (`ACTION_LEDGER_URL`) when you want centralized cross-service warrant governance, separation of duties, or enterprise approval policies.

### Compatibility status legend

| Status | Meaning | Current coverage in this release |
| --- | --- | --- |
| **Verified (Engine)** | Tested end-to-end in CI and live-harness runs | Temporal durable replay with pinned `flow_version_id`, PostgreSQL 18 `FORCE RLS`, Rust kernel & WASM validator, QuickJS-NG & `wasmi` sandboxes, standalone HMAC-signed local approvals, Shopify `.flow` & n8n JSON import + zero-write dry-runs (with bounded isolated JS evaluation and inconclusive branch detection), offline provenance bundle verification |
| **Workflow tested** | Mock-backed multi-process verification: executable HTTP/GraphQL handlers exercised end-to-end in strict `COMMERCE_MCP_MODE=live` against **controlled loopback mock provider servers** (positive, negative, duplicate/idempotency, 503/unconfigured fail-closed, and safe-recovery paths) | `scripts/e2e-standalone-stack.mjs`, all 10 standalone `.flow.json` workflows, and the 10-workflow Node harness covering 30 tools across 9 providers (Shopify, Stripe, Slack, Gorgias, Klaviyo, Resend, ShipStation, Recharge, Loop Returns), plus real Rust Temporal worker-restart `merchant_workflows_e2e` tests (distinct from live external vendor store qualification) |
| **Contract tested** | Executable handler in `commerce-mcp` with `connect-tool-digest/v1` schema-hash parity, mocked-HTTP contract unit tests, and demo fixtures | Remaining 30 built-in commerce MCP tools (60 built-in executable tools total across 12 providers: 26 Shopify Admin `2026-10` + 34 across 11 ecosystem providers), AES-256-GCM encrypted sidecar credentials vault with Shopify Dev Dashboard client-credentials auto-refresh, OpenAPI 3.x pack runtime |
| **Provider verified** | Validated end-to-end against **real live vendor sandboxes** or a Shopify Partners development store using real credentials | Operator-verified per deployment — follow [docs/SHOPIFY-QUICKSTART.md](docs/SHOPIFY-QUICKSTART.md) to verify Shopify Dev Dashboard Admin GraphQL `2026-10` (with 24-hour client-credentials auto-refresh) and your target provider sandboxes before production cutover |
| **Partial** | Core subset converted automatically; unmapped steps or approximate triggers emit explicit fallback placeholders and review warnings | Shopify Flow actions/triggers outside the 27 exact trigger mappings (including 6 derived triggers flagged with `SHOPIFY_TRIGGER_APPROXIMATION`), n8n SaaS nodes without matching Connect descriptors, Liquid constructs beyond the 47 supported filters |
| **Manual** | Requires explicit operator setup before live writes | Sealing live Shopify Dev Dashboard (`SHOPIFY_CLIENT_ID`/`SHOPIFY_CLIENT_SECRET`) or provider credentials into the sidecar vault, configuring optional external Action Ledger (`ACTION_LEDGER_URL`) for enterprise warrant governance, replacing fallback `noop` steps with live Connect/OpenAPI tools |
| **Unsupported** | Out of scope by architectural boundary | Storing third-party OAuth/API credentials in Flows Postgres, implicit n8n `items[]` auto-fan-out, outbound network calls from inside `code` nodes, arbitrary non-`for_each` cyclic graphs |

### Honest framing & FAQ

- **What is the difference between Developer preview / Workflow-tested and Live provider-verified?** Core engine invariants (Temporal pinned-version replay, PostgreSQL 18 `FORCE RLS`, isolated QuickJS-NG/`wasmi` sandboxes), `scripts/e2e-standalone-stack.mjs`, all 10 standalone recipes in `examples/standalone/`, and the 10-workflow Node harness covering 30 built-in connector tools across 9 providers are **Workflow-tested in CI** via mock-backed multi-process verification against controlled loopback mock provider servers and local Temporal worker restarts, not live external vendor store qualification. Treat this release as **Developer preview** and complete **Provider verified** testing against your own **Shopify Partners development store** and provider sandboxes before production cutover.
- **How do I prevent an inconclusive dry-run from passing CI?** `archway-flows test` reports top-level `simulatedDecisionPathVerified` as the canonical field (`businessOutcomeVerified` is a deprecated compatibility alias; both are `true` only when `ok`, zero `inconclusive` branches, and zero shadowed `pinWarnings`), `liveProviderVerified: false`, and `requiredFixtures`. All 32 repository examples (`10` standalone + `18` estate templates + `3` extension starters + `1` root `examples/commerce-order-review.flow.json`) verify cleanly under `test --strict` (`simulatedDecisionPathVerified: true`, `liveProviderVerified: false`). Pass `--strict` in CI to verify the **simulated decision path** (exiting `1` whenever `simulatedDecisionPathVerified` is `false`) — it performs zero live provider writes and does not replace dev-store or provider-sandbox verification.
- **Are Slack channels, email addresses, and tags in `examples/standalone/` hardcoded?** No. Channels (for example `#ops-orders` or `#fulfillment-alerts`), sample emails, tags, and spend thresholds inside `examples/standalone/*.flow.json` are **configurable defaults** — edit them to match your store's real channels, verified sender domains, and business policies before running `apply --live`.

## Visual tour

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/studio-code-editor.png" alt="Inline QuickJS JavaScript and TypeScript editor alongside an Action Ledger approval branch" />
      <p align="center"><strong>Inline QuickJS code editor + approval graph</strong><br/>Imported Shopify <code>run_code</code> nodes compile directly into isolated QuickJS-NG steps with live preview and approval branches.</p>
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
  WORKER -.->|"Optional enterprise approvals"| LEDGER["Action Ledger (optional; standalone approvals built-in)"]
```

## Measured performance

Every figure below comes from release builds on one 12-core Apple M6 arm64 machine under shared load, with zero errors across all runs. Run `node scripts/bench/run-all.mjs` to reproduce, and read [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for methodology, ranges, and caveats.

| Benchmark | Measured result | Scope |
| --- | --- | --- |
| Warm QuickJS-NG sandbox vs fresh Node.js subprocess per call | **61.6x faster** median (0.563 ms warm vs 34.703 ms fresh `node` spawn; cold sandbox 1.836 ms) | 7 alternating rounds of 100 calls (`WasmSandbox::execute_js`; process-isolation overhead only) |
| Rust kernel vs TypeScript authoring validator | **3.5x to 4.4x faster** median (validation 3.9x at 33.55 µs, expressions 3.5x at 0.316 µs, filters 4.4x at 0.506 µs) | 7 alternating rounds (`flows-kernel` vs `@archwayai/flows-config`) |
| Per-tenant fair queue under noisy-tenant burst | **92.6 ms vs 1,053.5 ms** median (quiet tenant finishes first in all 5 runs) | 5 end-to-end runs of 20 Temporal workflows (16 noisy, 4 quiet, limit 2) |

> **How to read the `61.6x` figure:** It is strictly an **isolated-sandbox microbenchmark**, not an end-to-end workflow speedup. Separate the four latency layers transparently:
> - **Cold vs. warm sandbox:** `0.563 ms` is a warm standby-pool call; a cold sandbox (`WasmSandbox::new` per call) takes `1.836 ms` median (`3.3x` slower than warm, `18.9x` faster than spawning fresh `node`).
> - **In-process JS vs. subprocess startup:** Spawning a fresh `node` subprocess per call costs `34.703 ms` (~77% / `26.61 ms` is V8/Node startup). Running the same function **in-process** in an already-warm Node runtime takes `~0.0003 ms` (faster than either isolated path).
> - **Temporal scheduling latency:** Activity dispatch and Temporal history persistence add tens of milliseconds (compare `92.6 ms` median for 4 quiet-tenant runs above), making a `0.563 ms` code step `<1%` of orchestration overhead.
> - **External provider HTTP latency:** Live Shopify Admin GraphQL, Slack, or Stripe API round trips (`~50–500+ ms` each) and durable waits dominate real workflow wall-clock time. See [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for the full breakdown.

## Authoring, triggers, and importers

- **Flows Studio (`apps/studio`).** Visual editor with orthogonal edges, horizontal and vertical layouts, structured condition editing, inline step numbers and anomaly sparklines, an inline JavaScript and TypeScript code editor with isolated preview, past-run shadow comparison, provenance inspection, hosted form and chat pages (`/forms/[token]` and `/chat/[token]`), Connect binding management, and an interactive trigger tester.
- **Triggers and runtime.** Supports `connections_event`, `webhook` (token-bound signed ingress via `mint-token --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_...` with native signature verification for Shopify `X-Shopify-Hmac-Sha256` via HMAC-SHA256, Loop Returns `X-Loop-Signature` via HMAC-SHA256, and Recharge via both the recommended timestamp-bound V2 header `X-Recharge-Webhook-Signature: t=<epoch>,v1=<hex>` + `X-Recharge-Webhook-Timestamp` computed as `HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")` and the legacy header `X-Recharge-Hmac-Sha256` computed as `SHA-256(clientSecret + rawBody)`, falling back to verified event+payload digests when delivery headers are missing; plus declarative lifecycle management for Shopify `2026-10`, Stripe, GitHub, Linear, and Zendesk), `schedule`, `poll`, `form`, `chat`, `email`, `manual`, `subflow`, and `mcp_tool`. Also supports `file_transform`, native multi-provider `llm` steps, `agent`, `agent_loop`, mid-flow human input resume, and `runMode` (`live`, `manual`, `draft`).
- **Public forms and chat.** Per-link run and paid-answer limits, synchronous concurrency caps, idempotency conflict checks, and trusted proxy caller-address rules are documented in [docs/PUBLIC-FORMS-AND-CHAT.md](docs/PUBLIC-FORMS-AND-CHAT.md).
- **Importers.** Import automations from Shopify Flow (checksum-prefixed `.flow` export parsing, 27 exact + 6 derived trigger fidelity checks, post-wait `refresh_entity` auto-insertion, `run_code`, Admin GraphQL, and Liquid-to-`$expr` translation via `archway-flows import-shopify-flow` or Flows Studio) and n8n JSON exports (via `archway-flows import-n8n`, `archway_flows_import_n8n`, or Flows Studio) with bundled `TOP25_CONNECTOR_PACK` tool descriptors (overridable via `--descriptors <path>`), explicit hazard warnings (`N8N_UNKNOWN_OUTPUT_FIELD`, `N8N_PARAMETER_DROPPED`, `N8N_COLLECTION_CARDINALITY_MISMATCH`), and pre-publish account and credential checks.

## Documentation

- [Shopify dev-store quickstart](docs/SHOPIFY-QUICKSTART.md) walks through creating a 2026 Shopify Dev Dashboard (`dev.shopify.com`) app on a Partners development store with 14 minimal Admin GraphQL `2026-10` scopes (including `write_publications`, `write_draft_orders`, `write_order_edits`, `write_merchant_managed_fulfillment_orders`, `write_assigned_fulfillment_orders`, and `write_third_party_fulfillment_orders`), sealing `SHOPIFY_CLIENT_ID`/`SHOPIFY_CLIENT_SECRET` with `node packages/commerce-mcp/dist/seal-cli.js` (or global `archway-commerce-mcp-seal`) and mounting `./vault.enc.json` via `compose.override.yml`, running a copy-pasteable 1-store, 1-test-order VIP tagging tutorial (`examples/standalone/shopify-webhook-vip-order-tag.flow.json`), importing and dry-running a `.flow` export, running standalone built-in approvals with `examples/standalone/shopify-webhook-high-value-hold-slack.flow.json`, and testing a mid-wait Temporal worker restart.
- [Production readiness operations guide](docs/PRODUCTION-READINESS.md) consolidates PostgreSQL 18 and encrypted blob backup/restore drills (`deploy/single-host/backup.test.sh`), Phase 2 soak and runtime benchmarks (`scripts/soak-phase2.mjs`), credential vault rotation, Temporal worker restart and replay safety (`replay_origin_main_compat`), local source-build vs authenticated GHCR image guidance, and the Gate D 30-day controlled live production soak checklist (Developer preview).
- [Backup and restore runbook](docs/BACKUP-AND-RESTORE.md) provides copy-pasteable PostgreSQL 18 `pg_dump`/`pg_restore`, Temporal persistence, encrypted `commerce-mcp` vault, and blob backups plus an isolated restore verification drill (`FORCE RLS`, `archway-flows list`, and immutability triggers).
- [Connector authoring guide](docs/CONNECTOR-AUTHORING.md) shows how to contribute connectors via no-code OpenAPI 3.x packs (`COMMERCE_MCP_OPENAPI_PACKS`), the 1-command community scaffold SDK (`scripts/scaffold-connector.mjs`), or native TypeScript handlers in `packages/commerce-mcp`.
- [Compatibility matrix](docs/COMPATIBILITY-MATRIX.md) tracks live registry-generated compatibility across Shopify Admin `2026-10`, ecosystem connectors, importers, and runtime capabilities.
- [Measured runtime benchmarks](docs/BENCHMARKS.md) covers warm QuickJS-NG isolation, Rust kernel throughput, per-tenant fair-queue isolation, and reproduction commands.
- [Standalone and paired deployments](docs/ESTATE-COMPATIBILITY.md) explains built-in standalone approvals, template availability, Connect profiles, and CRM and Help Desk compatibility checks.
- [Public forms and chat](docs/PUBLIC-FORMS-AND-CHAT.md) documents per-link limits, idempotency rules, and trusted proxy caller-address settings.
- [Architecture RFC](docs/RFC-PHASE-0.md) documents the architecture, security invariants, schemas, and phased roadmap.
- [Operations and autoscaling](docs/OPERATIONS-AUTOSCALING.md) covers Temporal worker scaling, shared blob storage, PostgreSQL 18 and PgBouncer sizing, tenant quotas, rolling upgrades, and disaster recovery.
- [Migrating from Shopify Flow](docs/MIGRATING-FROM-SHOPIFY-FLOW.md) covers `archway-flows import-shopify-flow`, Studio import, 27 exact vs 6 derived trigger mappings, inline JS/TS `code` nodes, and wait, loop, and action mappings.
- [Migrating from n8n](docs/MIGRATING-FROM-N8N.md) covers `archway-flows import-n8n`, the 5-stage migration honesty model, explicit hazard detection, inline JS/TS (`QuickJS-NG`) and WebAssembly (`wasmi`) `code` nodes, data nodes, and approvals.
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
- `crates/flows-worker` runs the Tokio and `temporalio-sdk` worker. It executes pinned-version `FlowRun` graphs, calls Archway Connect through `rmcp`, verifies built-in standalone HMAC-signed warrants or external Action Ledger warrants and receipts, syncs Temporal Schedules, cancels runs on consent withdrawal, enforces per-tenant concurrency and connector rate limits, and hosts a signed internal HTTP bridge.

### TypeScript and WebAssembly packages (`packages/` and `apps/`)

- `packages/kernel-wasm` bridges `flows-kernel` into Node and browsers over raw linear WebAssembly memory.
- `packages/db` provides the PostgreSQL 18 `FORCE ROW LEVEL SECURITY` schema driven by `sql/migrations.json` (9 transactional migrations, `sql/setup-app-role.sql`, `sql/setup-backup-role.sql`, and 4 concurrent index migrations), bootstrap helpers, and typed repositories across all 12 `fl_*` tables.
- `packages/config` implements the `archway.flows.config.v1` config-as-code engine with `diff`, `plan`, `apply`, `$secretRef` handling, a raw-secret scanner, Shopify Flow and n8n importers, and `simulateFlowDryRun`.
- `packages/extensions` provides the `archway.flow-extension.v1` registry, all 7 estate manifests (`commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, `crm`, and `helpdesk`), the curated Top-25 connector pack, 10 standalone OSS merchant workflows (exported to `examples/standalone/`), 18 paired estate starter templates in `examples/templates/` and `packages/extensions/src/templates/`, the `mcp_tool` JSON-RPC 2.0 bridge, 24 `archway_flows_*` control-plane MCP tools, and the Archway Console OAuth 2.1 JWKS verifier.
- `packages/commerce-mcp` provides an Apache-2.0 standalone MCP sidecar with 60 executable tools across 12 built-in commerce providers (26 Shopify Admin `2026-10` + 34 across 11 ecosystem providers: HubSpot 6, Zendesk 5, Stripe 4, Gorgias 4, Klaviyo 3, Slack 2, Resend 2, Google Sheets 2, ShipStation 2, Recharge 2, Loop Returns 2), canonical 166 active ISO-4217 Table A.1 decimal currency precision (excluding retired historical codes like `BGN`, `ANG`, `HRK`, `SLL`, `ZWL`), Shopify Dev Dashboard 24-hour client-credentials auto-refresh (`SHOPIFY_CLIENT_ID`/`SHOPIFY_CLIENT_SECRET` or static `SHOPIFY_ACCESS_TOKEN`), an OpenAPI pack runtime, and an AES-256-GCM encrypted sidecar credentials vault so third-party tokens stay outside Flows Postgres.
- `packages/agent-worker` runs bounded TypeScript agent tasks on the `flows-agent` queue or over a signed HTTP activity endpoint. It enforces `allowedTools`, defaults to read-only Connect tools, blocks self-approval, validates `outputSchema`, and emits Langfuse-compatible OpenTelemetry GenAI traces.
- `packages/cli` ships the `archway-flows` CLI (`--help`, `--version`, `init`, `validate`, `test` with lossless 64-bit integer JSON parsing across all CLI boundaries, `--ignore-pins`, `--strict`, `simulatedDecisionPathVerified` (canonical; `businessOutcomeVerified` deprecated compatibility alias) / `liveProviderVerified: false` / `requiredFixtures`, bounded isolated JS `code` evaluation, per-step dry-run provenance, and `inconclusive` branch detection, `import-n8n`, `import-shopify-flow`, `import-openapi`, `verify-bundle`, `plan`, `apply`, `list`, `export`, `runs`, `replay`, `discover-tools`, `trigger`, `watch`, `mint-token`, and `approvals`).
- `apps/api` is the Hono HTTP control plane for flow versions, three-tier Console RBAC (`owner`/`admin`, `editor`, `viewer`), per-org run and step quotas (`GET/PUT /v1/quotas`, `GET /v1/usage`), immutable audit export (`GET /v1/audit/export`), Connections and Action Ledger `v0.2` HMAC ingress, token-bound signed webhooks (`mint-token --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_...`, including native Shopify `X-Shopify-Hmac-Sha256` HMAC-SHA256, Loop Returns `X-Loop-Signature` HMAC-SHA256, and Recharge V2 `X-Recharge-Webhook-Signature` + `X-Recharge-Webhook-Timestamp` `HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")` plus legacy `X-Recharge-Hmac-Sha256` `SHA-256(clientSecret + rawBody)` verification), `POST /v1/mcp`, `POST /v1/mcp/control-plane`, `POST /v1/mcp/agent`, `GET /v1/extensions`, route-class tenant rate limiting, safe step replay, and run projections.
- `apps/studio` is the Flows Studio visual editor built with Next.js 16, React 19, `@archwayai/ui`, and `@xyflow/react` (MIT). It serves the compiled Rust WASM kernel at `/api/kernel-wasm` and runs standalone or mounts inside Archway Console through `FlowsStudioWorkspace`.
- `schemas/`, `examples/`, `console-app.manifest.json`, `agent-pack/`, and `deploy/single-host/` contain the JSON Schema 2020-12 contracts, 10 standalone OSS merchant workflows in `examples/standalone/` and 18 paired estate starter templates in `examples/templates/`, Console manifest, verifiable GitOps agent pack, and Linux systemd deployment kit.

## Local development and verification

```sh
# Zero-Docker import and dry-run demo (~3 s warm / ~16 s cold on Linux x86_64, after one-time `pnpm install && pnpm build`)
pnpm demo

# Start local Postgres 18 (127.0.0.1:5439) and Temporal development server (127.0.0.1:7233, UI :8233)
docker compose up -d

# Run full Phase 0 through Phase 4 verification
bash scripts/verify-phase4.sh

# Launch Flows Studio locally at http://127.0.0.1:4102
pnpm --filter @archwayai/flows-studio dev
```
