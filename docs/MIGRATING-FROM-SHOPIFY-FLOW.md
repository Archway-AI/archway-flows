# Migrating from Shopify Flow to Archway Flows

This guide explains how to import Shopify Flow automations and map Shopify Flow triggers, conditions, waits, loops, code steps, and actions to Archway Flows (`archway.flows.definition.v1`).

## Automated import (CLI and Flows Studio)

Want to see a Shopify Flow import and zero-write dry-run locally before touching Postgres, Temporal, or Docker? Run one-time setup (`pnpm install && pnpm build`), then execute the zero-Docker demo (~3 s warm / ~16 s cold on Linux x86_64):

```sh
pnpm install && pnpm build
pnpm demo
```

The demo imports a real Shopify Flow export (and a sample n8n workflow), validates both with the TypeScript and Rust WASM kernels, verifies zero raw secrets, and runs a deterministic dry-run with zero external writes.

To convert your own workflow, export it from Shopify Flow as a `.flow` or JSON file and convert it with the CLI or the Flows Studio importer:

```sh
archway-flows import-shopify-flow order-tag.flow \
  --slug commerce-tag-high-value \
  --profile store-primary \
  --timezone America/New_York \
  --out commerce-tag-high-value.flow.json
```

Pass `--json` instead of `--out` to inspect the converted definition and migration report on stdout.

The importer performs these checks before producing output:

- Parses checksum-prefixed `.flow` exports (`root.steps`, `config_field_values`, `shopify::admin::*`, with hex or 32-byte binary prefix) as well as plain JSON exports.
- Compiles Shopify Liquid expressions, control tags (`if`, `unless`, `for`, `assign`, `capture`), and 47 Liquid filters (24 core plus 23 commerce, formatting, and collection filters) into `$expr` expressions or isolated QuickJS-NG `code` steps.
- Converts Shopify `run_code` actions into isolated QuickJS-NG `code` steps and maps Shopify Admin GraphQL (`2026-10`) actions, triggers, and lookups onto hash-pinned MCP tools.
- **Automatically inserts a post-wait `refresh_entity` step** (`shopify_get_order`, `shopify_get_customer`, `shopify_get_product`, `shopify_get_draft_order`, or `shopify_get_fulfillment_order`) whenever downstream conditions or actions read mutable fields after a `wait`.
- Strips embedded credentials and fails closed if `scanRawSecrets` finds a raw secret in the output or report.
- Validates the generated flow definition before writing `--out`.

In Flows Studio, open the import dialog to upload a `.flow` export, review auto-inserted refresh steps, fallback steps, and warnings, and verify connected accounts before publishing.

## Concept mapping

| Shopify Flow | Archway Flows | Notes |
| --- | --- | --- |
| Trigger (for example Order created) | `trigger` (`connections_event` or `webhook`) | Event-driven through Archway Connections with consent gating and event-level `filter` AST, or direct signed Shopify `2026-10` webhooks |
| Condition (`If / Then / Otherwise`) | `branch` or `switch` | Deterministic workflow code with `any`, `all`, and `none` list quantifiers in Filter AST |
| Wait (`Wait 48 hours`) | `wait` (`durationSec`) or `hold_until` | Backed by durable Temporal timers that survive deploys and restarts |
| Mid-wait edits & state refresh | Pinned `flow_version_id` + auto-inserted `refresh_entity` (`shopify_get_order`, etc.) | Shopify Flow resumes waiting runs using subsequently edited workflow logic; Archway Flows pins every run to an immutable `flow_version_id` snapshot with Temporal replay safety and automatically inserts an explicit `refresh_entity` step after `wait` so downstream steps read live store state instead of the original webhook payload |
| Liquid templates & tags | `$expr` or QuickJS-NG `code` | Compiles Liquid control tags (`if`/`unless`/`for`/`assign`/`capture`) and 47 filters (24 core + 23 commerce/collection/formatting filters) deterministically |
| For each (`For each line item`) | `for_each` | Runs a bounded sub-graph per item with deterministic ordering |
| Get order or customer data (`shopify::admin::*`) | `query` (`sideEffects: "none"`) | Calls read-only MCP tools (`shopify_get_order`, `shopify_get_order_data`, etc.) against Shopify Admin GraphQL `2026-10` with pinned `schemaHash` |
| Action (Add tag, Hold fulfillment, Send Admin API request, Send Slack) | `connect_tool` | Declares `sideEffects` (`idempotent` or `non_idempotent`) and `idempotencyKey`; runs against the bundled `packages/commerce-mcp` sidecar or Archway Connect (supports Admin GraphQL `2026-10`) |
| Manual approval (not native in Shopify Flow) | `approval` + `connect_tool` | Pauses durably for an Action Ledger human approval and passes `warrant.actionId` as the idempotency key |
| Send HTTP request | `http_request` | SSRF-hardened client with `$secretRef` headers and response size caps |
| Run code (`run_code` JavaScript) | `code` (inline JS/TS or WebAssembly) or `transform` | Imported `run_code` actions convert directly into isolated QuickJS-NG `code` steps (`flows-js-runner`, QuickJS-NG + OXC, up to 512 KiB) with zero network access. WebAssembly (`wasmBase64`) runs in `wasmi`. Pure field mapping uses `transform` in the Rust kernel. |
| Scheduled time trigger | `trigger` (`schedule`) | Backed by Temporal Schedules with overlap protection (`skip` by default) |

## Key behavioral differences

1. **Immutable `flow_version_id` snapshots and explicit post-wait `refresh_entity`.** Shopify Flow refreshes store data after a wait, but resumes waiting runs using subsequently edited workflow logic. Archway Flows pins every run to an immutable `flow_version_id` snapshot with Temporal replay safety, and when importing a `.flow` file it inspects downstream steps after each `wait` and **automatically inserts an explicit `refresh_entity` step** (`shopify_get_order`, `shopify_get_customer`, `shopify_get_product`, `shopify_get_draft_order`, or `shopify_get_fulfillment_order`) so downstream branches and actions read live store state rather than the initial webhook payload.
2. **Standalone self-hosting with the bundled `packages/commerce-mcp` sidecar.** You do not need an external SaaS control plane to self-host Shopify automations. The quickstart (`./deploy/single-host/up.sh`) ships the Apache-2.0 `packages/commerce-mcp` sidecar with 52 executable tools across 12 commerce providers (Shopify 18, HubSpot 6, Zendesk 5, Stripe 4, Gorgias 4, Klaviyo 3, Slack 2, Resend 2, Google Sheets 2, ShipStation 2, Recharge 2, Loop Returns 2), an OpenAPI pack runtime, and an AES-256-GCM encrypted sidecar credentials vault so all third-party credentials stay out of Flows Postgres (or pair with Archway Connect for multi-tenant OAuth custody). Validate imported workflows against a Shopify development store before production cutover.
3. **Idempotency is checked at publish time.** Non-idempotent writes (`sideEffects: "non_idempotent"`) require an explicit `idempotencyKey`. Publish validation rejects flows that omit it so retries cannot double-charge or double-hold orders.
4. **Consent withdrawal stops marketing automations automatically.** Set `"cancelOnWithdrawal": true` on marketing or outreach flows. If Archway Connections delivers a consent withdrawal for the run's `person_key`, Temporal cancels the workflow before the next side effect.
5. **Zero-network `code` nodes (including imported `run_code` and complex Liquid).** Inline JavaScript and TypeScript `code` nodes—whether authored directly, converted from Shopify `run_code`, or compiled from Liquid control tags (`if`/`unless`/`for`/`assign`/`capture`) and filters—run inside the process-isolated `flows-js-runner` binary (QuickJS-NG + OXC) with `env_clear()`, memory and interrupt limits, and no outbound network access. Place external API calls in `http_request` or `connect_tool` steps before or after the `code` step.
6. **GitOps and versioned rollbacks.** Export and diff flows as `archway.flows.config.v1` JSON files with `archway-flows export`, `archway-flows plan`, and `archway-flows apply --live`, or edit visually in Flows Studio.

## Concrete example: unfulfilled order follow-up

A common Shopify Flow pattern waits 48 hours after `order_created`, checks whether the order is still unfulfilled, and alerts operations.

In Archway Flows:

```json
{
  "schema": "archway.flows.definition.v1",
  "slug": "commerce-unfulfilled-48h-alert",
  "title": "Alert ops when an order remains unfulfilled after 48 hours",
  "tenant": { "connectProfileSlug": "store-primary" },
  "trigger": {
    "id": "on_order",
    "type": "connections_event",
    "eventName": "order_created",
    "idempotencyKey": { "$expr": "trigger.event_id" },
    "filter": { "op": "gte", "path": "properties.total_cents", "value": 10000 }
  },
  "nodes": [
    { "id": "wait_48h", "type": "wait", "durationSec": 172800 },
    {
      "id": "reload_order",
      "type": "refresh_entity",
      "tool": "commerce_get_order",
      "schemaHash": "sha256:976328e0a37258ca90ed1f211a5b0a6378e97c06c97f9fd80e30c38df53f8e7d",
      "sideEffects": "none",
      "args": { "order_id": { "$expr": "trigger.properties.order_id" } }
    },
    {
      "id": "still_unfulfilled",
      "type": "branch",
      "condition": {
        "op": "eq",
        "path": "steps.reload_order.output.fulfillment_status",
        "value": "unfulfilled"
      }
    },
    {
      "id": "notify_ops",
      "type": "connect_tool",
      "tool": "slack_post_message",
      "schemaHash": "sha256:19b69eb8f2dcacbbb2c514640c9404dfd5934d14c1bb8a0ccd962b24f41fe213",
      "sideEffects": "idempotent",
      "args": {
        "channel": "#ops-fulfillment",
        "text": { "$expr": "concat('Order ', steps.reload_order.output.order_number, ' is still unfulfilled after 48h.')" }
      },
      "idempotencyKey": { "$expr": "concat('unfulfilled_48h:', trigger.event_id)" }
    },
    { "id": "done", "type": "noop" }
  ],
  "edges": [
    { "from": "on_order", "port": "out", "to": "wait_48h" },
    { "from": "wait_48h", "port": "out", "to": "reload_order" },
    { "from": "reload_order", "port": "out", "to": "still_unfulfilled" },
    { "from": "still_unfulfilled", "port": "true", "to": "notify_ops" },
    { "from": "still_unfulfilled", "port": "false", "to": "done" }
  ]
}
```

Validate and dry-run locally before publishing:

```sh
archway-flows validate commerce-unfulfilled-48h-alert.flow.json
archway-flows test commerce-unfulfilled-48h-alert.flow.json --dry-run
```

See all 18 starter templates in `examples/templates/` for commerce, subscriptions, reviews, campaigns, convert, crm, helpdesk, and operations patterns.
