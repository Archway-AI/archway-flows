# Migrating from Shopify Flow to Archway Flows

This guide explains how to import Shopify Flow automations and map Shopify Flow triggers, conditions, waits, loops, code steps, and actions to Archway Flows (`archway.flows.definition.v1`).

## Automated import (CLI and Flows Studio)

Export a workflow from Shopify Flow as a `.flow` or JSON file and convert it with the CLI or the Flows Studio importer.

```sh
archway-flows import-shopify-flow order-tag.flow \
  --slug commerce-tag-high-value \
  --profile store-primary \
  --timezone America/New_York \
  --out commerce-tag-high-value.flow.json
```

Pass `--json` instead of `--out` to inspect the converted definition and migration report on stdout.

The importer performs these checks before producing output:

- Accepts plain JSON exports as well as Shopify `.flow` files carrying a hex checksum or 32-byte binary digest prefix.
- Translates Shopify Liquid expressions into `$expr` expressions and maps Shopify triggers and actions onto hash-pinned Connect tools from the curated Top-25 connector pack.
- Strips embedded credentials and fails closed if `scanRawSecrets` finds a raw secret in the output or report.
- Validates the generated flow definition before writing `--out`.

In Flows Studio, open the import dialog to upload a `.flow` export, review fallback steps and warnings, and verify connected accounts before publishing.

## Concept mapping

| Shopify Flow | Archway Flows | Notes |
| --- | --- | --- |
| Trigger (for example Order created) | `trigger` (`connections_event` or `webhook`) | Event-driven through Archway Connections with consent gating and event-level `filter` AST, or direct signed Shopify webhooks |
| Condition (`If / Then / Otherwise`) | `branch` or `switch` | Deterministic workflow code with `any`, `all`, and `none` list quantifiers in Filter AST |
| Wait (`Wait 48 hours`) | `wait` (`durationSec`) or `hold_until` | Backed by durable Temporal timers that survive deploys and restarts |
| Stale entity data after Wait | `refresh_entity` or `query` | Re-fetches fresh state after a wait instead of reading stale trigger snapshots |
| For each (`For each line item`) | `for_each` | Runs a bounded sub-graph per item with deterministic ordering |
| Get order or customer data | `query` (`sideEffects: "none"`) | Calls read-only Archway Connect MCP tools with pinned `schemaHash` |
| Action (Add tag, Hold fulfillment, Send Slack) | `connect_tool` | Declares `sideEffects` (`idempotent` or `non_idempotent`) and `idempotencyKey` |
| Manual approval (not native in Shopify Flow) | `approval` + `connect_tool` | Pauses durably for an Action Ledger human approval and passes `warrant.actionId` as the idempotency key |
| Send HTTP request | `http_request` | SSRF-hardened client with `$secretRef` headers and response size caps |
| Run code (JavaScript) | `code` (inline JS/TS or WebAssembly) or `transform` | Inline JavaScript and TypeScript (`language: "javascript" | "js" | "typescript" | "ts"`, `code`, up to 512 KiB) run in the isolated `flows-js-runner` binary (QuickJS-NG + OXC) with zero network access. WebAssembly (`wasmBase64`) runs in `wasmi`. Pure field mapping uses `transform` in the Rust kernel. |
| Scheduled time trigger | `trigger` (`schedule`) | Backed by Temporal Schedules with overlap protection (`skip` by default) |

## Key behavioral differences

1. **Explicit state refresh after waits.** In Shopify Flow, variables read after a long wait can reflect stale trigger snapshots unless you re-query. In Archway Flows, place a `refresh_entity` or `query` node immediately after `wait` and check the refreshed fields in a downstream `branch`.
2. **Idempotency is checked at publish time.** Non-idempotent writes (`sideEffects: "non_idempotent"`) require an explicit `idempotencyKey`. Publish validation rejects flows that omit it so retries cannot double-charge or double-hold orders.
3. **Consent withdrawal stops marketing automations automatically.** Set `"cancelOnWithdrawal": true` on marketing or outreach flows. If Archway Connections delivers a consent withdrawal for the run's `person_key`, Temporal cancels the workflow before the next side effect.
4. **Zero-network `code` nodes.** Inline JavaScript and TypeScript `code` nodes run inside the process-isolated `flows-js-runner` binary (QuickJS-NG + OXC) with `env_clear()`, memory and interrupt limits, and no outbound network access. Place external API calls in `http_request` or `connect_tool` steps before or after the `code` step.
5. **GitOps and versioned rollbacks.** Export and diff flows as `archway.flows.config.v1` JSON files with `archway-flows export`, `archway-flows plan`, and `archway-flows apply --live`, or edit visually in Flows Studio.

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
