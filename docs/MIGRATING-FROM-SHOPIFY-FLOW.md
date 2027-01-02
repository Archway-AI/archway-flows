# Migrating from Shopify Flow to Archway Flows

This guide explains how to import Shopify Flow automations and map Shopify Flow triggers, conditions, waits, loops, code steps, and actions to Archway Flows (`archway.flows.definition.v1`).

## Automated import (CLI and Flows Studio)

Want to see a Shopify Flow import and zero-write dry-run locally before touching Postgres, Temporal, or Docker? Run one-time setup (`pnpm install && pnpm build`), then execute the zero-Docker demo (~3 s warm / ~16 s cold on Linux x86_64):

```sh
pnpm install && pnpm build
pnpm demo
```

The demo imports a real Shopify Flow export (and a sample n8n workflow), validates both with the TypeScript and Rust WASM kernels, verifies zero raw secrets, and runs a deterministic dry-run with zero external writes.

To convert your own workflow, export it from Shopify Flow as a `.flow` or JSON file and convert it with the CLI or the Flows Studio importer. From a fresh repo checkout, run from the repository root via `node packages/cli/dist/index.js` or `pnpm run flows` (or `archway-flows` directly after `npm link` / `npm install -g @archwayai/flows-cli`):

```sh
node packages/cli/dist/index.js import-shopify-flow order-tag.flow \
  --slug commerce-tag-high-value \
  --profile store-primary \
  --timezone America/New_York \
  --out commerce-tag-high-value.flow.json

# Or via the root workspace script / global install:
# pnpm run flows import-shopify-flow order-tag.flow --slug commerce-tag-high-value --profile store-primary --timezone America/New_York --out commerce-tag-high-value.flow.json
# archway-flows import-shopify-flow order-tag.flow --slug commerce-tag-high-value --profile store-primary --timezone America/New_York --out commerce-tag-high-value.flow.json
```

Pass `--json` instead of `--out` to inspect the converted definition and migration report on stdout.

The importer performs these checks before producing output:

- Parses checksum-prefixed `.flow` exports (`root.steps`, `config_field_values`, `shopify::admin::*`, with hex or 32-byte binary prefix) as well as plain JSON exports.
- Classifies Shopify triggers explicitly as **exact** (27 1:1 Shopify webhook or schedule mappings) or **derived** (6 approximate webhook substitutions flagged with `SHOPIFY_TRIGGER_APPROXIMATION` and `manualReviewRequired: true`).
- Compiles Shopify Liquid expressions, control tags (`if`, `unless`, `for`, `assign`, `capture`), and 47 Liquid filters (24 core plus 23 commerce, formatting, and collection filters) into `$expr` expressions or isolated QuickJS-NG `code` steps.
- Converts Shopify `run_code` actions into isolated QuickJS-NG `code` steps and maps Shopify Admin GraphQL (`2026-10`) actions, triggers, and lookups onto hash-pinned MCP tools (26 Shopify tools inside the bundled 88-tool `commerce-mcp` sidecar across 25 built-in providers).
- **Automatically inserts a post-wait `refresh_entity` step** (`shopify_get_order`, `shopify_get_customer`, `shopify_get_product`, `shopify_get_draft_order`, or `shopify_get_fulfillment_order`) whenever downstream conditions or actions read mutable fields after a `wait`.
- Strips embedded credentials and fails closed if `scanRawSecrets` finds a raw secret in the output or report.
- Validates the generated flow definition before writing `--out`.

In Flows Studio, open the import dialog to upload a `.flow` export, review auto-inserted refresh steps, derived trigger warnings, fallback steps, and connected accounts before publishing.

## Trigger fidelity: 27 exact vs 6 derived mappings

Shopify Flow exposes internal store triggers that do not all have 1:1 public Shopify Admin webhook topics. `import-shopify-flow` tracks 33 built-in trigger mappings split into **27 exact mappings** (`triggerFidelity: "exact"`) and **6 derived approximations** (`triggerFidelity: "derived"`).

### 27 exact trigger mappings

These 27 triggers map 1:1 onto their Shopify Admin `2026-10` webhook topic or Temporal `schedule` trigger:

| Category | Shopify Flow Trigger(s) | Mapped Archway Flows Trigger / Topic |
| --- | --- | --- |
| Orders (9) | `order_created`, `order_paid`, `order_cancelled`, `order_canceled`, `order_fulfilled`, `order_updated`, `order_edited`, `order_partially_fulfilled`, `order_deleted` | `orders/create`, `orders/paid`, `orders/cancelled`, `orders/fulfilled`, `orders/updated`, `orders/edited`, `orders/partially_fulfilled`, `orders/delete` |
| Customers (3) | `customer_created`, `customer_updated`, `customer_deleted` | `customers/create`, `customers/update`, `customers/delete` |
| Products (3) | `product_created`, `product_updated`, `product_deleted` | `products/create`, `products/update`, `products/delete` |
| Inventory (5) | `inventory_quantity_changed`, `product_variant_inventory_quantity_changed`, `inventory_level_updated`, `inventory_level_connected`, `inventory_level_disconnected` | `inventory_levels/update`, `inventory_levels/connect`, `inventory_levels/disconnect` |
| Refunds & Fulfillments (3) | `refund_created`, `fulfillment_created`, `fulfillment_updated` | `refunds/create`, `fulfillments/create`, `fulfillments/update` |
| Draft Orders (3) | `draft_order_created`, `draft_order_updated`, `draft_order_deleted` | `draft_orders/create`, `draft_orders/update`, `draft_orders/delete` |
| Schedule (1) | `scheduled_time` | `trigger` (`type: "schedule"`) |

### 6 derived trigger mappings (require explicit guard & review before activation)

These 6 Shopify Flow triggers have **no 1:1 public Shopify webhook**. The importer maps them onto the closest public webhook topic, marks the trigger with `triggerFidelity: "derived"`, `triggerApproximation: true`, and `manualReviewRequired: true`, and emits a `SHOPIFY_TRIGGER_APPROXIMATION` warning:

| Shopify Flow Trigger | Substituted Webhook Topic | Why an explicit guard and review are required before activation |
| --- | --- | --- |
| `order_risk_analyzed` | `orders/updated` | Shopify fires `orders/updated` on **every** order mutation (tag edits, notes, refunds, fulfillments), not only when fraud risk analysis completes. Add a guard condition verifying order risk state and preventing repeat runs. |
| `order_ready_to_fulfill` | `orders/updated` | `orders/updated` fires on every order update regardless of fulfillment readiness. Add a guard condition checking fulfillment readiness/status and deduplicating repeat executions. |
| `order_transaction_created` | `orders/paid` | `order_transaction_created` fires on authorizations, captures, voids, refunds, and failed attempts, whereas `orders/paid` fires **only** when an order becomes paid and misses non-paid, failed, or refund transactions. Review the trigger and add an explicit transaction/financial-status guard (or pair with an order/refund topic) before activating. |
| `product_status_updated` | `products/update` | `products/update` fires on any product edit (title, tags, variants, images, metafields), not only status changes. Add a guard condition checking `trigger.payload.status` before activating. |
| `fulfillment_event_created` | `fulfillments/update` | `fulfillments/update` fires on any fulfillment mutation, not only shipment tracking events. Add a guard condition checking shipment status before activating. |
| `inventory_item_created` | `inventory_levels/connect` | `inventory_levels/connect` fires whenever any new **or existing** inventory item is connected to a location, not only when an inventory item is first created. Add a guard condition before activating. |

**Why derived triggers must never be activated blindly:** An unguarded `orders/updated` or `products/update` substitution will re-fire on unrelated edits (and can even create a self-triggering loop if the workflow itself tags or edits the same order or product), while `order_transaction_created` -> `orders/paid` will silently miss failed or refunded transactions. Always inspect `SHOPIFY_TRIGGER_APPROXIMATION` warnings, add an explicit guard branch + idempotent key, and dry-run + test on a Shopify Partners development store before activating.

## Concept mapping

| Shopify Flow | Archway Flows | Notes |
| --- | --- | --- |
| Trigger (for example Order created) | `trigger` (`connections_event` or `webhook`) | Event-driven through Archway Connections with consent gating and event-level `filter` AST, or direct signed Shopify `2026-10` webhooks (27 exact + 6 derived with `SHOPIFY_TRIGGER_APPROXIMATION` review) |
| Condition (`If / Then / Otherwise`) | `branch` or `switch` | Deterministic workflow code with `any`, `all`, and `none` list quantifiers in Filter AST |
| Wait (`Wait 48 hours`) | `wait` (`durationSec`) or `hold_until` | Backed by durable Temporal timers that survive deploys and restarts |
| Mid-wait edits & state refresh | Pinned `flow_version_id` + auto-inserted `refresh_entity` (`shopify_get_order`, etc.) | Shopify Flow resumes waiting runs using subsequently edited workflow logic; Archway Flows pins every run to an immutable `flow_version_id` snapshot with Temporal replay safety and automatically inserts an explicit `refresh_entity` step after `wait` so downstream steps read live store state instead of the original webhook payload |
| Liquid templates & tags | `$expr` or QuickJS-NG `code` | Compiles Liquid control tags (`if`/`unless`/`for`/`assign`/`capture`) and 47 filters (24 core + 23 commerce/collection/formatting filters) deterministically |
| For each (`For each line item`) | `for_each` | Runs a bounded sub-graph per item with deterministic ordering |
| Get order or customer data (`shopify::admin::*`) | `query` (`sideEffects: "none"`) | Calls read-only MCP tools (`shopify_get_order`, `shopify_get_order_data`, etc.) against Shopify Admin GraphQL `2026-10` with pinned `schemaHash` |
| Action (Add tag, Hold fulfillment, Hide/Publish product, Send Admin API request, Send Slack) | `connect_tool` | Declares `sideEffects` (`idempotent` or `non_idempotent`) and `idempotencyKey`; runs against the bundled 88-tool `packages/commerce-mcp` sidecar (26 Shopify Admin `2026-10` tools across 25 built-in providers) or Archway Connect. Channel-targeted `shopify_hide_product` / `shopify_publish_product` calls require the `write_publications` scope alongside `write_products`. |
| Manual approval (not native in Shopify Flow) | `approval` + `connect_tool` | Pauses durably for a human approval — works standalone out of the box via built-in HMAC-SHA256-signed approvals (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`, no external Ledger required) or pairs with an optional external Action Ledger for multi-tenant governance, passing `warrant.actionId` as the idempotency key |
| Send HTTP request | `http_request` | SSRF-hardened client with `$secretRef` headers and response size caps |
| Run code (`run_code` JavaScript) | `code` (inline JS/TS or WebAssembly) or `transform` | Imported `run_code` actions convert directly into isolated QuickJS-NG `code` steps (`flows-js-runner`, QuickJS-NG + OXC, up to 512 KiB) with zero network access. WebAssembly (`wasmBase64`) runs in `wasmi`. Pure field mapping uses `transform` in the Rust kernel. |
| Scheduled time trigger | `trigger` (`schedule`) | Backed by Temporal Schedules with overlap protection (`skip` by default) |

## Key behavioral differences

1. **Immutable `flow_version_id` snapshots and explicit post-wait `refresh_entity`.** Shopify Flow refreshes store data after a wait, but resumes waiting runs using subsequently edited workflow logic. Archway Flows pins every run to an immutable `flow_version_id` snapshot with Temporal replay safety, and when importing a `.flow` file it inspects downstream steps after each `wait` and **automatically inserts an explicit `refresh_entity` step** (`shopify_get_order`, `shopify_get_customer`, `shopify_get_product`, `shopify_get_draft_order`, or `shopify_get_fulfillment_order`) so downstream branches and actions read live store state rather than the initial webhook payload.
2. **Standalone self-hosting with the bundled `packages/commerce-mcp` sidecar.** You do not need an external SaaS control plane to self-host Shopify automations. The quickstart (`./deploy/single-host/up.sh`) ships the Apache-2.0 `packages/commerce-mcp` sidecar with 88 executable tools across 25 built-in providers (Shopify 26 + 62 across 24 ecosystem providers: HubSpot 6, Salesforce 6, Zendesk 5, Stripe 4, Gorgias 4, Klaviyo 3, Slack 2, Resend 2, Postmark 2, Linear 2, GitHub 2, Google Sheets 2, Airtable 2, Twilio 2, Intercom 2, Notion 2, Jira 2, ShipStation 2, Recharge 2, Loop Returns 2, Attentive 2, HTTP & Webhooks 2, Postgres 1, Segment 1), Shopify Dev Dashboard (`dev.shopify.com`) 24-hour client-credentials auto-refresh, an OpenAPI pack runtime, and an AES-256-GCM encrypted sidecar credentials vault so all third-party credentials stay out of Flows Postgres (or pair with Archway Connect for multi-tenant OAuth custody). When scoping your Shopify Admin `2026-10` app, include all 14 minimal scopes from [docs/SHOPIFY-QUICKSTART.md](SHOPIFY-QUICKSTART.md) — including `write_publications` for sales-channel publish/unpublish (`shopify_publish_product` / `shopify_hide_product`), `write_draft_orders`, `write_order_edits`, and the fulfillment-order hold scopes (`write_merchant_managed_fulfillment_orders`, `write_assigned_fulfillment_orders`, `write_third_party_fulfillment_orders`). Always validate imported workflows against a Shopify Partners development store before production cutover.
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
node packages/cli/dist/index.js validate commerce-unfulfilled-48h-alert.flow.json
node packages/cli/dist/index.js test commerce-unfulfilled-48h-alert.flow.json --dry-run
```

See all 10 standalone OSS merchant workflows in `examples/standalone/` (starting with `examples/standalone/shopify-webhook-vip-order-tag.flow.json` and `examples/standalone/shopify-webhook-high-value-hold-slack.flow.json`) and all 18 paired estate starter templates in `examples/templates/` for commerce, subscriptions, reviews, campaigns, convert, crm, helpdesk, and operations patterns.
