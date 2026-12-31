# Archway Flows

Archway Flows is an Apache-2.0 durable automation engine for commerce, operations, and AI agents. Build and simulate workflows locally. The self-hosted runtime uses Temporal, Rust and Postgres 18. Workflows can use Archway Connections for events, Archway Connect for tools and Archway Action Ledger for approvals.

## Simulate your first order review

Try the [order review workflow](examples/commerce-order-review.flow.json) from the repository root with Node.js 24+ and pnpm 10+. The demo runs locally without Docker, API keys or an Archway account.

```sh
pnpm --filter '@archwayai/flows-cli...' install --frozen-lockfile --ignore-scripts
pnpm demo
```

The [sample order](examples/triggers/pre-order.json) contains a pre-order item. Follow the four steps in the JSON trace. The order matches the review rule. The simulator previews the lookup, assumes approval and shows the note it would write for `demo-1042`. Look for `"finalStatus": "succeeded"` and `"executedExternalWrites": 0`.

To see the other path, run the CLI without a trigger payload. The branch returns `false` and the simulation ends after one step.

```sh
node packages/cli/dist/index.js test examples/commerce-order-review.flow.json --dry-run
```

For the full editor and worker, follow the [self-host quickstart](#turnkey-self-host-quickstart).

## Architecture, Operations, and Migration Docs

- [Standalone and paired deployments](docs/ESTATE-COMPATIBILITY.md) explains template availability, Connect profiles and how to verify CRM and Help Desk compatibility.
- [docs/RFC-PHASE-0.md](docs/RFC-PHASE-0.md) documents the architecture RFC, security invariants, schemas, and phased roadmap.
- [docs/OPERATIONS-AUTOSCALING.md](docs/OPERATIONS-AUTOSCALING.md) covers production scaling for Temporal worker fleets, shared blob storage, Postgres 18 and PgBouncer sizing, tenant quotas, and disaster recovery.
- [docs/MIGRATING-FROM-SHOPIFY-FLOW.md](docs/MIGRATING-FROM-SHOPIFY-FLOW.md) maps Shopify Flow triggers, waits, loops, and actions to `archway.flows.definition.v1`.
- [docs/MIGRATING-FROM-N8N.md](docs/MIGRATING-FROM-N8N.md) maps n8n triggers, data nodes, WASM code execution, and Action Ledger approvals.
- [docs/RUNTIME-PERFORMANCE.md](docs/RUNTIME-PERFORMANCE.md) documents the runtime performance architecture, paired `--release` benchmarks showing a 9.6x to 135x end-to-end speedup and a reduction from 89 to 10 history events, and reproduction steps.
- [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CHANGELOG.md](CHANGELOG.md) document vulnerability reporting, security invariants, contributor guidelines, and release history.
- Phase verification logs: [Phase 0](docs/PHASE-0-EVIDENCE.md), [Phase 1](docs/PHASE-1-EVIDENCE.md), [Phase 2](docs/PHASE-2-EVIDENCE.md), and [Phase 3](docs/PHASE-3-EVIDENCE.md).

## Workspace Layout

### Rust Crates (`crates/`)

- `crates/flows-kernel` is the zero-I/O deterministic Rust core compiled as an `rlib` and a `wasm32` `cdylib`. It parses Flow IR, checks 11 publish-time static rules, evaluates Connections-compatible Filter ASTs with `any`, `all`, and `none` list quantifiers, evaluates `$expr` expressions, and matches RFC 8785 canonical JSON and `connect-tool-digest/v1`.
- `crates/flows-data` runs deterministic data shaping (`transform`, `split_out`, `aggregate`, `sort`, `limit`, `dedupe`, and `compare_datasets`), externalizes payloads larger than 64 KiB off Temporal history as `$blobRef` references, and manages tenant-scoped `FlowStateKv`.
- `crates/flows-http` implements an SSRF-hardened HTTP client that blocks private, loopback, metadata, and IPv6-embedded addresses, pins resolved DNS addresses, checks redirects, caps streamed response bytes, paginates responses, and resolves `$secretRef` credentials.
- `crates/flows-sandbox` runs multi-tenant WebAssembly code under `#![forbid(unsafe_code)]` with `wasmi`, zero host imports, fuel, memory, and wall-clock caps, and a Rust transform compiler.
- `crates/flows-runner-archd` runs opt-in isolated CLI commands on per-organization `flows-runner-<org>` task queues. It requires an Action Ledger high-risk warrant, checks a SHA-256 binary allowlist, clears the environment with `env_clear()`, scrubs encoded credentials, writes a crash-safe `Sealed` journal, and fails closed when Linux namespaces, Landlock, or seccomp are unavailable.
- `crates/flows-worker` runs the Tokio and `temporalio-sdk` worker. It executes pinned-version `FlowRun` graphs, calls Archway Connect through `rmcp`, verifies Action Ledger warrants and receipts, syncs Temporal Schedules, cancels runs on consent withdrawal, enforces per-tenant concurrency and connector rate limits, and hosts a signed internal HTTP bridge.

### TypeScript and WebAssembly Packages (`packages/` and `apps/`)

- `packages/kernel-wasm` bridges `flows-kernel` into Node and browsers over raw linear WebAssembly memory.
- `packages/db` provides the Postgres 18 `FORCE ROW LEVEL SECURITY` schema driven by the unified `sql/migrations.json` manifest (`sql/0001_init.sql`, `sql/0002_phase1_runtime.sql`, `sql/0003_phase4_quotas_audit.sql`, `sql/0004_perf_quota_rpcs.sql`, `sql/0005_agent_ops_quota_reap_ids.sql`, `sql/0009_enc_kv_webhook_secret_ref.sql`, `sql/0010_harden_definer_search_path_and_temp.sql`, `sql/0011_table_comments.sql`, `sql/0012_rls_org_helper.sql`, `sql/setup-app-role.sql`, and concurrent `sql/0006_agent_callback_indexes.sql`, `sql/0007_replay_audit_index.sql`, `sql/0008_run_list_indexes.sql`, and `sql/0013_callback_provenance_audit_index.sql`), bootstrap helpers, and typed repositories across all 12 `fl_*` tables.
- `packages/config` implements the `archway.flows.config.v1` config-as-code engine with `diff`, `plan`, `apply`, `$secretRef` handling, a raw-secret scanner, and `simulateFlowDryRun`.
- `packages/extensions` provides the `archway.flow-extension.v1` registry, all 6 estate manifests (`commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, and `helpdesk`), the curated Top-25 connector pack, 18 validated starter templates in `examples/templates/` and `packages/extensions/src/templates/`, the `mcp_tool` JSON-RPC 2.0 bridge, and the Archway Console OAuth 2.1 JWKS verifier.
- `packages/agent-worker` runs bounded TypeScript agent tasks on the `flows-agent` queue or over a signed HTTP activity endpoint. It enforces `allowedTools`, defaults to read-only Connect tools, blocks self-approval, validates `outputSchema`, and emits Langfuse-compatible OpenTelemetry GenAI traces.
- `packages/cli` ships the `archway-flows` CLI with `init`, `validate`, `plan`, `apply`, `export`, `runs`, `test --dry-run`, and `replay --from`.
- `apps/api` is the Hono HTTP control plane for flow versions, three-tier Console RBAC (`owner`/`admin`, `editor`, `viewer`), per-org run and step quotas (`GET/PUT /v1/quotas`, `GET /v1/usage`), immutable audit export (`GET /v1/audit/export`), Connections and Action Ledger `v0.2` HMAC ingress, signed webhooks, `POST /v1/mcp`, `GET /v1/extensions`, route-class tenant rate limiting, safe step replay, and run projections.
- `apps/studio` is the Flows Studio visual editor built with Next.js 16, React 19, `@archwayai/ui`, and `@xyflow/react` (MIT). It runs standalone or mounts inside Archway Console through `FlowsStudioWorkspace`.
- `schemas/`, `examples/`, `console-app.manifest.json`, `agent-pack/`, and `deploy/single-host/` contain the JSON Schema 2020-12 contracts, 18 validated starter templates, Console manifest, verifiable GitOps agent pack, and Linux systemd deployment kit.

## Turnkey Self-Host Quickstart

1. Copy `.env.example` to `.env` and fill the required secrets (`openssl rand -hex 24`):

```sh
cp .env.example .env
```

2. Launch Postgres 18, schema bootstrap (`db-init`), Temporal, `flows-api` (`127.0.0.1:4101`), `flows-worker`, and `flows-studio` (`127.0.0.1:4102`):

```sh
docker compose -f compose.quickstart.yml up --build
```

All ports bind to `127.0.0.1` by default (`4101` for `flows-api`, `4102` for `flows-studio`, `7233` for Temporal, `8233` for Temporal UI, and `5439` for Postgres 18). Prebuilt multi-arch images (`linux/amd64` and `linux/arm64`) are published to GitHub Container Registry as `ghcr.io/archway-ai/flows-api`, `ghcr.io/archway-ai/flows-studio`, and `ghcr.io/archway-ai/flows-worker`.

See the [database guide](docs/database.md#privilege-manifest-and-timing) for privilege checks and the open cold and warm startup measurements.

For single-host Linux systemd production deployments with atomic nightly Postgres and blob backups (supporting optional `age` encryption), see [deploy/single-host/README.md](deploy/single-host/README.md).

## Public Forms and Chat

Public form and chat links (`/v1/ingress/forms/{token}`, `/v1/ingress/chat/{token}`) apply these limits per link, before the organization quota is used:

| Limit | Default | Organization setting |
| --- | --- | --- |
| Open runs per link | 25 | `max_open_runs_per_link` |
| Runs per UTC day per link | 1,000 | `max_runs_per_day_per_link` |
| Paid chat answers per UTC day per link (chat flows with an `agent` or `agent_loop` step, including steps inside subflows) | 200 | `max_paid_chat_answers_per_day_per_link` |

A link over a limit answers `429` with `{"ok":false,"error":"link_limit_exceeded"}` and a `Retry-After` header. Other links and automations of the organization are not affected. Operators set the values with a signed `PUT /internal/orgs/{orgId}/link-limits`; each value sent must be a positive integer, an open-run value must stay below the organization concurrent run quota, a daily run value below the organization daily run quota, and the paid answer value at or below the daily run value. A `null` value restores the default. The response lists the configured values and, under `effective`, the values in force.

Each request uses the lower of the configured value and a tenth of the matching organization quota (at least 1), so each link stays well below a small or lowered organization quota. The monthly run quota of the organization counts for all links together. The paid answer limit never exceeds the daily run limit in force. Pending runs that never started and are older than 5 minutes are marked `timed_out` before the open-run limit is checked. A run counts against the daily limits of the UTC day it started, and a run that fails to start is taken off that day. A retried run that had timed out must fit within the open-run limit.

At most 2 synchronous replies wait at the same time for each link and caller address. A further message answers `429` with `sync_ingress_busy`.

A chat message or form submission sent again with the same `messageId`, `submissionId` or `x-idempotency-key` returns the stored reply of the flow's `respond_to_webhook` step only when the content matches the first request: `message`, `sessionId` and `metadata` for chat, `fields` for forms, and the signed-in user on `authenticated` links. Any other request with that ID answers `409` with `idempotency_conflict`.

A required `boolean` form field must be `true`.

### Caller address

Rate limits are counted per caller address. The API reads the address only from a source you configure:

| Setting | Source |
| --- | --- |
| `ARCHWAY_FLOWS_TRUSTED_PROXY_HEADER` | One header that the edge overwrites: `cf-connecting-ip`, `do-connecting-ip`, `true-client-ip` or `x-real-ip`. |
| `ARCHWAY_FLOWS_TRUSTED_PROXY_HOPS` | The number of trusted proxies in front of the API. The address is the entry that many places from the right of `X-Forwarded-For`. A shorter list gives no address. |
| `x-archway-forwarded-for` with `x-archway-forwarded-signature` | An address signed with `ARCHWAY_FLOWS_FORWARDED_IP_SECRET` (minimum 32 bytes) by a trusted caller of the API. Used only when the signature is valid. Set `ARCHWAY_FLOWS_FORWARDED_IP_SECRET_PREVIOUS` (comma-separated) during key rotation. |

With none of these configured, `cf-connecting-ip`, `x-real-ip` and `x-forwarded-for` are ignored, callers are counted by the connection's peer address, and the API logs one warning at startup. IPv6 addresses are counted per `/64` and `::ffff:` addresses are read as IPv4.

| Host | Header to configure |
| --- | --- |
| Cloudflare (proxied) | `cf-connecting-ip`, only when the origin accepts connections from Cloudflare alone |
| DigitalOcean App Platform | `do-connecting-ip` (it carries the client address; `X-Forwarded-For` reflects the ingress server) |
| Nginx or Caddy reverse proxy | `x-real-ip`, only when the proxy sets it from `$remote_addr` |

## Authoring, Triggers, and Importers

- **Flows Studio (`apps/studio`).** Visual flow editor with orthogonal edges, horizontal and vertical layout switching, structured condition editing, inline step numbers and anomaly sparklines, a code step editor with isolated preview, past-run comparison, provenance inspection, hosted public form and chat pages (`/forms/[token]` and `/chat/[token]`), Connect binding management, and an interactive trigger tester.
- **Triggers and runtime.** Supports `connections_event`, `webhook` (including declarative lifecycle management for Stripe, GitHub, Linear, and Zendesk), `schedule`, `poll`, `form`, `chat`, `email`, `manual`, `subflow`, and `mcp_tool`, alongside `file_transform`, native multi-provider `llm` steps, `agent`, `agent_loop`, mid-flow human input resume, and `runMode` (`live`, `manual`, `draft`).
- **Importers.** Import automations from Shopify Flow (`.flow` with checksum verification and Liquid-to-`$expr` translation) and n8n JSON exports with pre-publish account and credential checks.

## Local Development and Verification

```sh
# Start local Postgres 18 (127.0.0.1:5439) and Temporal development server (127.0.0.1:7233, UI :8233)
docker compose up -d

# Run full Phase 0 through Phase 4 verification
bash scripts/verify-phase4.sh

# Launch Flows Studio locally at http://127.0.0.1:4102
pnpm --filter @archwayai/flows-studio dev
```
