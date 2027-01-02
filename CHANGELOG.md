# Changelog

All notable changes to Archway Flows are documented in this file.

## [Unreleased]

## [0.2.0] - 2027-01-02

### Connectors & Commerce MCP (88/88 Top-25 Executable Tools)
- Completed all **88 executable commerce tools across 25 built-in providers** in `@archwayai/flows-commerce-mcp` (`26` Shopify Admin `2026-10` tools + `62` tools across 24 ecosystem providers, `0` catalog-only stubs), aligned 1:1 with `TOP25_CONNECTOR_PACK` and `connect-tool-digest/v1` schema hashes.
- Hardened upstream connector transport with side-effect-safe HTTP `429 Retry-After` / `502` / `503` / `504` backoff, strict affirmative zero-cost Shopify GraphQL `THROTTLED` cost-bucket retries (never retrying ambiguous mutation failures), monotonic timeout deadline isolation, 4096-byte UTF-8 cursor parity, lossless keyset/page pagination (including ShipStation page identity and bounded multi-location Shopify inventory completeness), and Postgres read-only transaction rollback safety.
- Added Shopify 2026 Dev Dashboard OAuth client-credentials 24-hour auto-refresh (`SHOPIFY_CLIENT_ID`/`SHOPIFY_CLIENT_SECRET`), canonical 166 active ISO-4217 Table A.1 decimal currency precision, AES-256-GCM encrypted sidecar credentials vaulting (`packages/commerce-mcp/dist/seal-cli.js` / `archway-commerce-mcp-seal`), strict `live` vs `demo` discovery separation, and dynamic OpenAPI 3.x connector packs (`COMMERCE_MCP_OPENAPI_PACKS`).
- Shipped 10 standalone OSS merchant recipes in `examples/standalone/` with 30 tools across 9 providers exercised end-to-end in strict live-mode loopback E2E suites (`ten-merchant-workflows-e2e.test.ts`), plus native signed webhook verification for Shopify (`X-Shopify-Hmac-Sha256`), Loop Returns (`X-Loop-Signature`), and Recharge V2 (`X-Recharge-Webhook-Signature` + `X-Recharge-Webhook-Timestamp` via `HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")`) alongside legacy `X-Recharge-Hmac-Sha256` (`SHA-256(clientSecret + rawBody)`) and event+payload digest fallbacks.

### Connector Tool Schema Pin Migrations
Tightening the numeric `pageCursor` JSON Schema pattern from `^[1-9][0-9]*$` to `^(?:[1-9][0-9]{0,5}|1000000)$` (aligning schema validation with the bounded `1..1_000_000` runtime pagination limit) changed the `connect-tool-digest/v1` `schemaHash` of two built-in query tools. Existing published flows pinned to the prior digests will fail closed with `SCHEMA_HASH_MISMATCH` until operators publish a new flow version with the updated pins (historical immutable `flow_version_id` snapshots remain untouched for in-flight Temporal replay compatibility):

| Tool | Changed Fields | Previous `connect-tool-digest/v1` `schemaHash` | New `connect-tool-digest/v1` `schemaHash` |
| --- | --- | --- | --- |
| `shipstation_list_awaiting_shipments` | `inputSchema`, `outputSchema` | `sha256:25457b219d6e6036013ce281519497ac813968580bc429b83a44055a425ca0b4` (`25457b219...`) | `sha256:b84e443825cd7de3233764c9fdab47dc518737a230e2d96975f1b8ae7be0aa14` (`b84e44382...`) |
| `github_list_pull_requests` | `inputSchema`, `outputSchema` | `sha256:8142becc2f2a5081088f2f3a808bd8b89508e640692f2af987f26b1dfc5a70d6` (`8142becc2...`) | `sha256:9e78ee36e6fe1842c0d2db33dfbb6add1522584bd629fdb5b2ea4a9ecd90bd5d` (`9e78ee36e...`) |

Migration procedure (`discover -> review -> repin -> validate`):
1. **Discover** refreshed tool descriptors and digests from your live Connect / Commerce MCP profile: `archway-flows discover-tools <profile-slug> --refresh --api <api-url>` (or run `node scripts/diff-tool-schemas.mjs --base <prev-ref>` during release review).
2. **Review** the schema diff (`pageCursor` bounded to `1..1_000_000`) and confirm no flow passes out-of-range page cursors.
3. **Repin** `schemaHash` on affected `query` / `connect_tool` nodes in your GitOps flow source (creating a new immutable flow version on publish; never mutate historical `flow_version_id` rows).
4. **Validate** and test before deploying: `archway-flows validate <flow.json> && archway-flows diff <before.flow.json> <after.flow.json> && archway-flows test <flow.json> --dry-run --strict`.

### Studio Authoring & Operations
- Added zero-install stateless `/playground` in Flows Studio (evaluated server-side at `/api/playground/evaluate` with `Cache-Control: no-store`, fail-closed secret scanning, and untrusted JS `code` execution disabled).
- Added visual execution debugger, durable Reconciliation Queue with per-issue reconciliation identity and action-scoped approval cleanup, unified run reducer, and authenticated Postgres 18 `FORCE RLS` Server-Sent Events run streaming (`GET /v1/runs/:runId/stream`).
- Added graph-aware `{{ ... }}` expression autocomplete compiling authored templates cleanly to `$expr`, `/` instant canvas step jump, webhook envelope schema scoping, kernel-expression evaluation in inline Code node previews (including nested loops), 3-mode template drafts, migration assessment card, readiness filtering, first-class standalone `llm` node, and `DESIGN.md` sync.
- Redesigned Flows Studio with icon step cards, orthogonal edge routing, horizontal and vertical canvas layouts, structured condition editing, consolidated Check findings, local browser Rust/WASM expression preview (`/api/kernel-wasm`), clickable `DataPillPicker` mapping, schema-locked Flow Copilot (`POST /v1/copilot/draft`), `runMode` and `reentryPolicy` controls, past-run shadow comparison, run provenance drawer, trigger tester, hosted `/forms/[token]` & `/chat/[token]` pages, Connect MCP binding cards, `/flows` deep-link redirect, and 18 estate starter templates across all 7 estate apps (`commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, `crm`, `helpdesk`).

### Governance, Performance & Temporal Replay Safety
- Added bounded frozen expression AST cache in `@archwayai/flows-config` delivering **`3.9x` eval / `50x` parse-only speedup** on 250-item loops (`100%` warm hit rate), semantic `archway-flows diff --fail-on-risk` with executable continuation reachability across branches/loops/subflows, independent approval gate comparison, and agent-loop `warrants[tool].schemaHash` pin tracking.
- Added `archway-flows doctor` environment diagnostics and the deterministic zero-network core benchmark suite (`pnpm run bench` / `scripts/bench-core.mjs`).
- Added Temporal replay-compatibility patches (`for_each_child_provenance_v1`, `step_live_attested_v1`, `flows-http-shadow-simulated-v1`, `flows-standalone-approval-v1`, `flows-standalone-child-approval-v1`, `approval-loop-item-key-v1`, `flows-connect-simulated-meta-v1`, `flows-inline-js-code-v1`) preserving deterministic replay of pre-existing `FlowRun` histories.
- Enforced authoritative step and `for_each` child provenance across REST, SSE, and MCP responses, including empty-loop attestation, governed demo receipts, and shadow HTTP provenance.
- Added built-in HMAC-SHA256 standalone human approvals (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1` when `ACTION_LEDGER_URL` is unset), inline process-isolated QuickJS-NG JavaScript/TypeScript `code` nodes (`flows-js-runner`), durable `poll` / `form` / `chat` triggers, mid-flow human input resume (`POST /v1/runs/:runId/human-input` and single-use signed resume tokens), `file_transform`, native multi-provider `llm` steps, email triggers, and `ConnectBindingStore`.
- Hardened validation, SQL, webhooks, and public links:
  - Anchored `^` regex `pattern` validation with bounded variable-repeat limits for new/edited flows and `archway-flows validate` (preserving stored live flows).
  - Added `sql/0004_perf_quota_rpcs.sql`, `sql/0008_run_list_indexes.sql`, `sql/0009_enc_kv_webhook_secret_ref.sql`, and `sql/0010_harden_definer_search_path_and_temp.sql` (`SET search_path = pg_catalog, pg_temp` on control-plane functions and `REVOKE TEMPORARY ON DATABASE` from `PUBLIC` and `flows_app`).
  - Added per-link open-run (25), daily run (1,000), paid chat answer (200), and synchronous concurrency (2) limits for hosted forms/chat with trusted proxy caller-address configuration (`ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER`, `ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS`, `ARCHWAY_FLOWS_FORWARDED_IP_SECRET`), `409 idempotency_conflict` checks, and vendor webhook lifecycle drift reconciliation.
  - Updated `GET /v1/runs` and `archway_flows_list_runs` with comma-separated status filters, `waiting_approval` separation, `awaiting_approval` parity, and leaner list payloads; removed `POST /v1/agent-ops/approvals/:runId/decide` in favor of Action Ledger / human-input approval routing.
  - Moved cold WASM transform compilation off Tokio async threads, added bounded webhook wakeup notifications, and added a two-generation read-locked expression parse cache in `flows-worker`.

### OSS Developer Experience, Importers & Self-Hosting
- Added reusable PR governance GitHub Action [`.github/actions/flow-diff-guard`](.github/actions/flow-diff-guard/README.md) with Markdown step summaries, sticky PR comments, and exit-code-2 risk gating.
- Added fast-pull prebuilt GHCR Compose stack (`compose.ghcr.yml`), auto-detecting `./deploy/single-host/up.sh` (`--prebuilt` / `--build` / `--tag` with seamless local source fallback and mode-600 `.env` generation), multi-arch GHCR publishing (`linux/amd64`, `linux/arm64`), and managed cloud deployment templates in [`deploy/cloud/`](deploy/cloud/README.md) (Fly.io, Render, Railway, DigitalOcean App Platform).
- Added zero-Rust JS/TS build script (`pnpm run build:js`), npm publish-readiness verification (`pnpm run check:npm-pack`), community connector scaffold SDK (`scripts/scaffold-connector.mjs`), 12-fixture public migration compatibility corpus (`examples/migration-corpus/`), live Shopify dev-store qualification harness (`scripts/qualify-live-shopify.mjs`), automated doc-drift check (`scripts/check-doc-drift.mjs`), generated compatibility matrix (`docs/COMPATIBILITY-MATRIX.md`), and [`docs/AGENT-FIRST-GUIDE.md`](docs/AGENT-FIRST-GUIDE.md).
- Added Shopify Flow (`.flow` binary-digest parsing, 27 exact + 6 derived trigger checks, Liquid-to-`$expr` compiler, auto-inserted post-wait `refresh_entity`) and n8n JSON workflow importers (`import-shopify-flow`, `import-n8n`, `import-openapi`), CLI `--help`/`--version`/`diff`/`doctor`/`verify-bundle`, and lossless 64-bit integer JSON handling with `simulatedDecisionPathVerified` / `liveProviderVerified: false` strict dry-runs across all 32 repository examples.

## [0.1.0] - 2026-12-20

### Phase 0: Core Engine, Postgres 18 RLS, and Temporal Proof
- Added zero-I/O deterministic Rust kernel (`crates/flows-kernel`) compiled to native and WebAssembly (`packages/kernel-wasm`) with Flow IR parsing, 11 publish-time static checks, Connections-compatible Filter AST evaluation, `$expr` evaluation, RFC 8785 canonical JSON, and `connect-tool-digest/v1`.
- Added Postgres 18 `FORCE ROW LEVEL SECURITY` schema (`sql/0001_init.sql`, `sql/setup-app-role.sql`) and typed repositories (`packages/db`).
- Added Hono control plane (`apps/api`) with signed Connections ingress, signed webhooks, immutable flow versioning, and Action Ledger `v0.2` approval webhook handling.
- Added Rust Temporal worker (`crates/flows-worker`) using `temporalio-sdk`, `rmcp`, and Action Ledger warrant verification.
- Added `archway.flows.config.v1` GitOps engine (`packages/config`) and `archway-flows` CLI (`packages/cli`).

### Phase 1: Durable Control Flow, Data Shaping, HTTP, and Estate Extensions
- Added durable `wait`, `hold_until`, `branch`, `switch`, `parallel`, `merge`, `for_each`, `subflow`, `errorFlowSlug`, Temporal Schedules with transactional outbox delivery, consent withdrawal signaling, and safe step-level replay (`sql/0002_phase1_runtime.sql`).
- Added deterministic data shaping (`transform`, `split_out`, `aggregate`, `sort`, `limit`, `dedupe`, `compare_datasets`), 64 KiB payload externalization (`$blobRef`), and tenant-scoped `FlowStateKv` (`crates/flows-data`).
- Added SSRF-hardened HTTP client with DNS pinning, redirect validation, response byte caps, and pagination (`crates/flows-http`).
- Added `archway.flow-extension.v1` registry, 6 estate extension manifests (`commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, `helpdesk`), `POST /v1/mcp` JSON-RPC bridge, and Console OAuth 2.1 JWKS verification (`packages/extensions`).

### Phase 2: Sandboxed Code, Bounded Agents, Isolated CLI Runner, and Rate Limiting
- Added `#![forbid(unsafe_code)]` `wasmi` WebAssembly sandbox (`crates/flows-sandbox`) with fuel, memory, and wall-clock caps.
- Added bounded TypeScript agent worker (`packages/agent-worker`) with `allowedTools` allowlists, read-only default policy, self-approval blocks, `outputSchema` validation, and Langfuse-compatible OpenTelemetry GenAI spans.
- Added opt-in Linux-isolated CLI runner (`crates/flows-runner-archd`) requiring Action Ledger warrants, SHA-256 binary allowlists, `env_clear()`, Landlock, seccomp, and namespaces.
- Added per-tenant concurrency, connector rate limits, route-class token buckets, and runtime performance optimizations (9.6x to 135x end-to-end speedup).

### Phase 3: Flows Studio Visual Editor and Starter Catalog
- Added Flows Studio (`apps/studio`) built on Next.js 16, React 19, `@archwayai/ui`, and `@xyflow/react` (MIT) with round-trip graph editing, `$expr` autocomplete, inline `pinData`, live `dry_run` trace inspection, GitOps config diffs, version rollback, and Console embedding (`FlowsStudioWorkspace`).
- Added 12 validated starter templates across all 6 estate apps in `examples/templates/`.

### Phase 4: Multi-Tenant Scale, Governance, and Turnkey OSS Self-Hosting
- Added per-organization run and step quotas (`fl_org_quotas`), atomic daily and monthly usage metering (`fl_usage_meters`), three-tier RBAC (`owner`/`admin`, `editor`, `viewer`), and an immutable append-only audit log (`fl_audit_log`) with JSON and NDJSON export (`sql/0003_phase4_quotas_audit.sql`, `GET/PUT /v1/quotas`, `GET /v1/usage`, `GET /v1/audit/export`).
- Added multi-stage `Dockerfile` (`api`, `worker`, `studio`), `compose.quickstart.yml`, `.env.example`, hardened systemd units and backup kit (`deploy/single-host/`), `console-app.manifest.json`, `agent-pack/`, production autoscaling runbook (`docs/OPERATIONS-AUTOSCALING.md`), and migration guides for Shopify Flow and n8n.
