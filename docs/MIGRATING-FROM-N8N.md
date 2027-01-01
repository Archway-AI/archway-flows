# Migrating from n8n to Archway Flows

This guide explains how to import n8n JSON exports and map n8n nodes, credentials, code steps, and execution semantics to Archway Flows.

## Automated import (CLI, MCP, and Flows Studio)

Want to try an n8n import and zero-write dry-run locally without starting Postgres, Temporal, or Docker? Run one-time setup (`pnpm install && pnpm build`), then execute the zero-Docker demo (~3 s warm / ~16 s cold on Linux x86_64):

```sh
pnpm install && pnpm build
pnpm demo
```

The demo imports a sample n8n workflow (alongside a Shopify Flow export), validates both in TypeScript and the compiled Rust WASM kernel, checks for raw secrets, and runs a deterministic zero-write dry-run.

To convert your own workflow, export it from n8n as JSON and convert it with the CLI, the MCP control plane, or Flows Studio:

```sh
archway-flows import-n8n workflow.n8n.json \
  --slug stripe-payment-alert \
  --profile billing \
  --out stripe-payment-alert.flow.json
```

Pass `--stdout` instead of `--out` to print only the converted flow definition JSON. Autonomous agents can call the `archway_flows_import_n8n` MCP tool on `/v1/mcp/agent` or `/v1/mcp/control-plane` to convert an export without writing to the database.

In Flows Studio, upload the n8n JSON in the import dialog to review mapped steps, fallback nodes, and pre-publish account and credential checks.

## Node and feature mapping

| n8n | Archway Flows | Notes |
| --- | --- | --- |
| Webhook Trigger + Respond to Webhook | `trigger` (`webhook`) + `respond_to_webhook` | Signed HMAC-SHA256 ingress with replay-window protection and sanitized sync response headers |
| Schedule Trigger | `trigger` (`schedule`) | Temporal Schedules with overlap policy (`skip` default) |
| Execute Sub-workflow | `subflow` + `trigger` (`subflow`) | Runs a child Temporal workflow on a pinned snapshot version |
| Error Trigger | `errorFlowSlug` + `trigger` (`error`) | Launches the declared error flow once per failed run |
| IF / Switch | `branch` / `switch` | Explicit named output ports (`true`, `false`, case keys, `default`) |
| Merge | `merge` (`mode`: `all`, `any`, `n_of`) | Explicit join semantics validated at publish time; no silent hangs on unvisited branches |
| Set / Edit Fields | `transform` | Pure deterministic `$expr` mapping executed inside the Rust kernel |
| Split Out / Aggregate / Sort / Limit / Remove Duplicates / Compare Datasets | `split_out`, `aggregate`, `sort`, `limit`, `dedupe`, `compare_datasets` | Built-in deterministic data nodes backed by `crates/flows-data` |
| Wait | `wait` / `hold_until` | Durable Temporal timers and signal waits (days or weeks with zero open worker threads) |
| Code node (JS/TS) | `code` (inline JS/TS or WebAssembly) or `transform` | Inline JavaScript and TypeScript (`language: "javascript" | "js" | "typescript" | "ts"`, `code`, up to 512 KiB) run in the process-isolated `flows-js-runner` binary (QuickJS-NG + OXC) with zero network access. WebAssembly (`wasmBase64`) runs in `wasmi` with fuel, memory, and wall-clock caps. |
| HTTP Request | `http_request` | SSRF-hardened with DNS pinning, redirect checks, pagination, and `$secretRef` auth |
| App / SaaS Connector nodes | `connect_tool` | Calls hash-pinned MCP tools (`schemaHash`) via the bundled 52-tool `packages/commerce-mcp` sidecar (12 commerce providers, OpenAPI 3.x pack runtime, AES-256-GCM encrypted sidecar credentials vault) or Archway Connect, with centralized token custody outside Flows Postgres |
| AI Agent node | `agent` or `agent_loop` | Runs on `flows-agent` with required `allowedTools`, `maxSteps`, `outputSchema`, and read-only default |
| Human in the Loop | `approval` | Backed by Action Ledger warrants, spend caps, kill switches, and hash-chained receipts |
| Pin Data | `pinData` (inline or `PUT /v1/flows/:slug/pin-data/:nodeId`) | Supported in Flows Studio and CLI `archway-flows test --dry-run` |

## Architectural differences to plan for

1. **Credentials never live inside workflow JSON or Flows Postgres.** In n8n, workflows reference credentials stored in n8n's database. In Archway Flows, OAuth tokens, connector credentials, and HTTP API keys live outside Flows Postgres—either in the bundled standalone `packages/commerce-mcp` sidecar (52 executable tools across 12 commerce providers: Shopify 18, HubSpot 6, Zendesk 5, Stripe 4, Gorgias 4, Klaviyo 3, Slack 2, Resend 2, Google Sheets 2, ShipStation 2, Recharge 2, Loop Returns 2, plus an OpenAPI pack runtime for custom SaaS APIs imported via `archway-flows import-openapi` and an AES-256-GCM encrypted sidecar credentials vault) or in Archway Connect (`tenant.connectProfileSlug`). HTTP headers reference credentials via `{ "$secretRef": "connect:<profile>/<key>", "prefix": "Bearer " }` with mandatory Connect `allowedHosts` destination binding. Local single-tenant development also supports `{ "$secretRef": "env:<NAME>" }` via `ARCHWAY_FLOWS_DEV_SECRET_BINDINGS` plus the referenced `ARCHWAY_FLOWS_DEV_SECRET_*` env vars passed to `flows-worker` when `ARCHWAY_FLOWS_SINGLE_TENANT_DEV=1` (for Compose quickstart, forward them in a local `compose.override.yml` and start with `docker compose -f compose.quickstart.yml -f compose.override.yml up -d`). Publish validation rejects raw secrets.
2. **Deterministic replay via Temporal.** n8n persists per-execution JSON snapshots in its own database. Archway Flows runs every graph inside Temporal so mid-run worker crashes resume from the last recorded activity without re-executing completed side effects.
3. **Strict merge and cycle validation.** n8n allows arbitrary cyclic wiring and ambiguous Merge inputs. Archway Flows validates the DAG at publish time. Cycles are confined to `for_each`, every `parallel` fork matches a `merge` with explicit `all`, `any`, or `n_of` semantics, and `$expr` paths are verified against upstream nodes.
4. **Zero-network inline JS/TS and WASM `code` nodes.** Inline JavaScript and TypeScript `code` nodes run in the isolated `flows-js-runner` helper binary (QuickJS-NG + OXC) with `env_clear()`, memory and interrupt limits, and hard `SIGKILL` deadlines; WebAssembly `code` nodes run in `wasmi`. Replace any n8n Code node that makes outbound HTTP calls with a pure `code` or `transform` node followed by an `http_request` or `connect_tool` node.
5. **Apache-2.0 licensing and config-as-code.** Archway Flows is Apache-2.0 licensed (including Flows Studio, built on MIT `@xyflow/react`) and supports declarative GitOps packs (`archway.flows.config.v1`) with `plan` hashes and optimistic revision checks.

## Concrete example: webhook to sync response

```json
{
  "schema": "archway.flows.definition.v1",
  "slug": "ops-sync-triage-webhook",
  "title": "Classify inbound webhook and return structured result",
  "tenant": { "connectProfileSlug": "ops-primary" },
  "trigger": {
    "id": "in_hook",
    "type": "webhook"
  },
  "nodes": [
    {
      "id": "shape_payload",
      "type": "transform",
      "output": {
        "ticketId": { "$expr": "trigger.ticket_id" },
        "priority": { "$expr": "trigger.priority" }
      }
    },
    {
      "id": "check_urgent",
      "type": "branch",
      "condition": { "op": "eq", "path": "steps.shape_payload.output.priority", "value": "urgent" }
    },
    {
      "id": "reply_urgent",
      "type": "respond_to_webhook",
      "status": 202,
      "body": { "queued": true, "priority": "urgent", "ticketId": { "$expr": "steps.shape_payload.output.ticketId" } }
    },
    {
      "id": "reply_standard",
      "type": "respond_to_webhook",
      "status": 200,
      "body": { "queued": true, "priority": "standard", "ticketId": { "$expr": "steps.shape_payload.output.ticketId" } }
    }
  ],
  "edges": [
    { "from": "in_hook", "port": "out", "to": "shape_payload" },
    { "from": "shape_payload", "port": "out", "to": "check_urgent" },
    { "from": "check_urgent", "port": "true", "to": "reply_urgent" },
    { "from": "check_urgent", "port": "false", "to": "reply_standard" }
  ]
}
```

## Step-by-step migration checklist

1. Run `archway-flows import-n8n <workflow.json> --out <flow.json>` (or upload the file in Flows Studio) to convert triggers, expressions, and nodes automatically and get a report of any fallback steps.
2. Map SaaS app actions to MCP tools from the bundled 52-tool `packages/commerce-mcp` sidecar (or override bundled descriptors via `--descriptors <path>`), a custom OpenAPI 3.x pack generated with `archway-flows import-openapi <spec.yaml>`, or Archway Connect (`archway-flows discover-tools <profile>` or `tools/list` returns each tool's pinned `schemaHash`).
3. Keep pure JavaScript or TypeScript logic inside inline `code` nodes (QuickJS-NG + OXC), and split any n8n Code node that makes HTTP calls into a pure `code` or `transform` step plus an explicit `http_request` or `connect_tool` step.
4. Add `sideEffects` and `idempotencyKey` to every write node, and place an `approval` node before irreversible or high-value actions.
5. Capture sample trigger payloads in `pinData` and run `archway-flows test <file> --dry-run` until every branch matches expected outputs with zero external writes.
6. Deploy with `archway-flows plan` and `archway-flows apply --live`, then monitor `GET /v1/usage` and `GET /v1/audit/export`.

See all 18 starter templates in `examples/templates/` for additional commerce, subscriptions, reviews, campaigns, convert, crm, helpdesk, and operations patterns.
