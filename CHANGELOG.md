# Changelog

All notable changes to Archway Flows are documented in this file.

## [Unreleased]

### Validation
- New and edited flows saved through the API or Flows Studio require field `pattern` schemas to start with `^` and stay within bounded variable-repeat limits. Stored live flows keep running, accepting form and human-input replies, running dry-runs, testing single steps outside edit mode, rolling back and forward across previously published versions, staying callable as pinned subflows, and passing unchanged `config/apply` or schedule updates.
- In edit mode, Flows Studio checks the flow on screen like a new one when you test a single step. If an older flow has a `pattern` that does not follow the rule, update the pattern before you test the step.
- `archway-flows validate` applies the anchored `pattern` rule to local flow files and reports the field name with a `^` suggestion when an existing file needs updating.

### Container publishing and self-hosting
- Added `deploy/single-host/up.sh` to generate or fill missing required keys in a mode-600 `.env` and start Postgres 18, `db-init`, Temporal, `flows-api`, `flows-worker`, and `flows-studio` in one command.
- Updated `.github/workflows/publish-images.yml` to build native `linux/amd64` and `linux/arm64` images for `flows-api`, `flows-studio`, and `flows-worker`, merge multi-arch manifests in GHCR, and publish semver tags on `v*.*.*` releases.
- Added pass-through environment variables in `compose.quickstart.yml` and `.env.example` for sealed webhook secret keys (`ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEYS`, `ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEY_ID`), forwarded-IP key rotation (`ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS`), and Shopify bridge signing (`ARCHWAY_FLOWS_SHOPIFY_BRIDGE_SECRET`).
- Added `/flows` route redirect in Flows Studio so `console-app.manifest.json` deep links resolve without 404 alongside `/extensions`.

### Flows Studio, importers, and runtime
- Redesigned Flows Studio with icon step cards, orthogonal edge routing, horizontal and vertical canvas layouts, a structured condition builder, consolidated Check findings, live run overlays and elapsed waits, `runMode` and `reentryPolicy` controls, a code step editor with isolated preview, past-run shadow comparison, a run provenance drawer, and a trigger tester.
- Added hosted public form and chat pages (`/forms/[token]`, `/chat/[token]`), Connect MCP binding management cards with unified per-card busy locks, independent delete tracking, and keyboard focus management, and 18 validated starter templates across all 7 estate apps (`commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, `crm`, and `helpdesk`) and operations.
- Added `--help`, `-h`, `help`, `--version`, `-v`, subcommand help, no-args usage output, and npm package metadata to `@archwayai/flows-cli`.
- Added Shopify Flow (`.flow`) and n8n workflow importers with Liquid-to-`$expr` translation and pre-publish connected-account verification.
- Added `file_transform`, native multi-provider `llm` configuration, email triggers, and `ConnectBindingStore` support across the Rust worker, kernel, WASM bundle, and API control plane.

### Security hardening
- Added `sql/0010_harden_definer_search_path_and_temp.sql` and updated `sql/setup-app-role.sql` to pin `SET search_path = pg_catalog, pg_temp` on every control-plane SQL function (`public.fl_lookup_subscription_by_token_hash`, `public.fl_reject_immutable_change`, `public.fl_consume_run_quota`, and `public.fl_record_step_usage`) and revoke `TEMPORARY ON DATABASE` from `PUBLIC` and `flows_app`. Existing installations apply `sql/0010_harden_definer_search_path_and_temp.sql` with the other transactional migrations between `sql/0009_enc_kv_webhook_secret_ref.sql` and `sql/setup-app-role.sql`.

### Public forms and chat
- Limits per link for open runs (25), runs per UTC day (1,000) and paid chat answers per UTC day (200), set per organization with `PUT /internal/orgs/{orgId}/link-limits`. A link over a limit answers `429` `link_limit_exceeded`.
- Link limits in force are the lower of the configured value and a tenth of the matching organization quota (at least 1), so each link stays well below a small or lowered organization quota. The monthly run quota of the organization counts for all links together. `null` resets the default without checking untouched values, and the response lists the values in force under `effective`.
- Stale pending runs of a link are marked `timed_out` before its open-run limit is checked. A run counts against the UTC day it started, a run that fails to start is taken off that day, and a retried timed-out run must fit within the open-run limit.
- `agent` and `agent_loop` steps inside embedded or pinned subflows count toward the paid chat answer limit.
- At most 2 synchronous replies wait at once per link and caller address.
- The caller address comes only from `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER`, `ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS` or the optional `x-archway-forwarded-for` header signed with the dedicated `ARCHWAY_FLOWS_FORWARDED_IP_SECRET` (minimum 32 bytes, with `ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS` for key rotation); IPv6 is counted per `/64` and `::ffff:` addresses as IPv4.
- Upgrade note: with neither `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER` nor `ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS` set, callers are counted by the connection peer address and the API logs a warning at startup. Deployments behind a proxy set `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER` to their edge header: `cf-connecting-ip`, `do-connecting-ip` or `x-real-ip`.
- A chat message or form submission sent again with the same ID returns the stored reply only when its content and signed-in user match the first request; otherwise it answers `409` `idempotency_conflict`.
- A required boolean form field must be `true`.
- `GET /v1/ingress/forms/:token` and `GET /v1/ingress/chat/:token` return `brandName` and an `https://` `brandLogoUrl` when the trigger sets them.

### Vendor webhook lifecycle
- Added `sql/0009_enc_kv_webhook_secret_ref.sql`, which lets `fl_trigger_subscriptions.webhook_secret_ref` hold `enc_kv:` references to sealed signing secrets. Existing installations apply it with the other transactional migrations, between `sql/0005_agent_ops_quota_reap_ids.sql` and `sql/setup-app-role.sql`. The API refuses to start with `ARCHWAY_FLOWS_CALLBACK_ENCRYPTION_KEYS` set until it is applied.
- A webhook whose vendor-generated signing secret is replaced, rolled back or removed also deletes the sealed secret row, so no `vendor:webhook_secrets` rows are left behind.
- A change to the credential reference behind a Connect binding is detected as drift. The old endpoint is deleted with the credential it was created with and the new one is created with the new credential.
- Publishing a flow while an earlier version is still reconciling no longer leaves the new version without a webhook. Publish and `/v1/config/apply` report reconcile failures and busy flows in `vendor_webhooks` instead of dropping them.

### Agent ops
- Removed `POST /v1/agent-ops/approvals/:runId/decide`. Approvals are decided in the Action Ledger. Each entry in `waitingApprovals` from `GET /v1/agent-ops/summary` now carries `actionId` and `approvalUrl` instead of `decidable`.

### Run lists
- Added `sql/0008_run_list_indexes.sql`, a concurrent index for the newest runs of an organization. Existing installations apply it outside a transaction, as with `sql/0006_agent_callback_indexes.sql`.
- `GET /v1/runs` accepts several statuses with commas between them. A run that waits for approval in one branch is found with `waiting_approval`, no longer with `running`. The MCP tool `archway_flows_list_runs` follows the same rule. Runs from both lists and from `GET /v1/runs/:runId` carry `awaiting_approval`, and one run now carries the same `flow_title`, `trigger` and `pending_action_id` as in the list.
- The Runs page asks the server for its filters and opens one run from a link (`/runs?run=<id>`). Without Console the app is called Automations.
- A smaller answer from `GET /v1/runs`: a line no longer carries `trigger_payload_json` or `person_key`. A client that reads them asks for one run with `GET /v1/runs/:runId`.

### Durable Polling, Form & Chat Triggers, Mid-Flow Human Resume, and Top-25 Connector Pack
- Added `trigger.type: "poll" | "form" | "chat"` across the Rust kernel (`crates/flows-kernel`), WASM bundle (`packages/kernel-wasm`), and pure-TS validator (`packages/config`) with strict publish-time parity validation.
- Added durable Temporal polling (`FlowPollTick` workflow, `poll.execute_tick` activity, interval and cron `ScheduleSpec` support in `crates/flows-worker`, automatic `poll.<slug>` schedule sync/delete on publish and `config/apply`, HMAC-authenticated `/internal/triggers/poll/:orgId/:flowSlug{/cursor}`, `fl_state_kv` crash-safe cursor advancement, `fl_dedupe_keys` item deduplication, and `cursorOverride` backfill support).
- Added signed/authenticated Form and Chat triggers (`POST /v1/flows/:slug/form-token`, `POST /v1/flows/:slug/chat-token`, `POST /v1/ingress/forms/:token`, `POST /v1/ingress/chat/:token`) with field/JSON Schema validation, `maxMessageBytes` caps, optional `respond_to_webhook` synchronous replies, and optional HMAC replay protection.
- Added mid-flow human resume routes (`POST /v1/runs/:runId/human-input` signaling `hold_until` events or `approval` decisions, plus dedicated-secret single-use signed public resume tokens via `POST /v1/runs/:runId/human-input-token` and `POST /v1/ingress/human-input/:token` enforced under Postgres 18 `FORCE RLS` without `SECURITY DEFINER` SQL).
- Added the curated Top-25 typed connector schema pack (`TOP25_CONNECTOR_PACK`, `exportTop25ConnectTools`, `TOP25_STARTER_TEMPLATES`) in `@archwayai/flows-extensions`, exposed via `GET /v1/connectors`, and wired `poll`, `form`, and `chat` trigger authoring and typed Data-Pill mapping into Flows Studio.

### Zero-Guessing Studio Authoring
- Added local browser-side Rust/WASM expression (`$expr`) and `FilterNode` live preview in Flows Studio (`GET /api/kernel-wasm`, `apps/studio/src/lib/wasm-preview.ts`) backed by compiled `flows_kernel.wasm` with pure-TS fallback before hydration.
- Added clickable upstream data-pill mapping (`DataPillPicker`) in `SchemaForm` and `ExpressionEditor` displaying field types and live sample values from `pinData`, recorded runs, and extension schemas, plus 1-click "Pin this output" from both `DryRunDrawer` and `RunInspector`.
- Added authenticated, Postgres 18 `FORCE RLS` tenant-isolated Server-Sent Events run streaming (`GET /v1/runs/:runId/stream` with per-org concurrency caps and abort cleanup), streaming passthrough in Studio's `/api/flows` proxy, and live status/timing/Action Ledger receipt badges on React Flow canvas nodes.
- Added schema-locked Flow Copilot (`POST /v1/copilot/draft` + Studio `CopilotPanel`) that reads registered extension manifests and Connect `tools/list` descriptors, pins exact `connect-tool-digest/v1` hashes, enforces secret scanning, configured flow validation (plus browser WASM kernel verification when loaded), and zero-write dry-run simulation, and presents an Undo-safe canvas diff.

### Inline Sandboxed JavaScript/TypeScript `code` Nodes
- Added inline JavaScript and TypeScript support on `type: "code"` nodes (`language: "javascript" | "js" | "typescript" | "ts"`, `code`, 512 KiB limit) with process-isolated execution in the dedicated `flows-js-runner` binary (`env_clear()`, zero inherited worker secrets, pre-parse structural bounds, OXC TypeScript stripping + semantic validation, QuickJS-NG memory/stack/interrupt limits, lossless recursive JSON output validation, parent-side defense-in-depth canonical/secret re-validation, and hard `SIGKILL` deadline enforcement).
- Gated strict `code` node validation and source selection in Temporal workflows behind patch ID `flows-inline-js-code-v1` to preserve replay compatibility for pre-existing workflow histories.
- Added inline JS/TS editing and JSON-aware input editing to Flows Studio's `NodeInspector` and shipped `flows-js-runner` alongside `flows-worker` in `Dockerfile` (`rust:1.95-bookworm`).

### Performance & Reliability
- Added `sql/0004_perf_quota_rpcs.sql` (`public.fl_consume_run_quota`, `public.fl_record_step_usage`) to collapse per-run quota admission and step metering to a single Postgres round trip while preserving consistent organization advisory-lock ordering and `FORCE RLS` tenant isolation. Existing installations upgrading from `0.1.0` must apply `sql/0004_perf_quota_rpcs.sql` and re-apply `sql/setup-app-role.sql` before starting the updated API; startup fails fast in `assertNonPrivilegedRuntimeRole` if either function or its `EXECUTE` grant is missing.
- Moved cold WASM transform compilation and base64 decoding in `flows-sandbox` off Tokio async executor threads onto the blocking pool while keeping hot cached small transforms inline.
- Added bounded in-process webhook wakeup notifications, eliminated `QueryWorkflow` polling on sync webhooks without `respond_to_webhook`, and added a two-generation read-locked expression parse cache in `flows-worker`.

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
