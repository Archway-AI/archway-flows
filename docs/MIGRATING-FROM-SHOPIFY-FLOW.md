# Migrating from Shopify Flow to Archway Flows

This guide maps Shopify Flow concepts, triggers, conditions, waits, loops, and actions to Archway Flows JSON definitions (`archway.flows.definition.v1`).

## Concept Mapping

| Shopify Flow | Archway Flows | Notes |
|---|---|---|
| Trigger (e.g. Order created) | `trigger` (`connections_event`) | Event-driven through Archway Connections with consent gating and event-level `filter` AST |
| Condition (`If / Then / Otherwise`) | `branch` or `switch` | Pure deterministic workflow code with `any`, `all`, and `none` list quantifiers in Filter AST |
| Wait (`Wait 48 hours`) | `wait` (`durationSec`) or `hold_until` | Backed by durable Temporal timers that survive deploys and restarts |
| Stale entity data after Wait | `refresh_entity` or `query` | Explicitly re-fetches fresh state after a wait instead of relying on stale trigger snapshots |
| For each (`For each line item`) | `for_each` | Runs a bounded sub-graph per item with deterministic ordering |
| Get order / customer data | `query` (`sideEffects: "none"`) | Calls read-only Archway Connect MCP tools with pinned `schemaHash` |
| Action (Add tag, Hold fulfillment, Send Slack) | `connect_tool` | Declares `sideEffects` (`idempotent` or `non_idempotent`) and `idempotencyKey` |
| Manual approval (not native in Shopify Flow) | `approval` + `connect_tool` | Pauses durably for an Action Ledger human approval and passes `warrant.actionId` as the idempotency key |
| Send HTTP request | `http_request` | SSRF-hardened client with `$secretRef` headers and response size caps |
| Run code (JavaScript) | `code` (WASM) or `transform` | Deterministic `transform` expressions or zero-network `wasmi` WebAssembly modules |
| Scheduled time trigger | `trigger` (`schedule`) | Backed by Temporal Schedules with overlap protection (`skip` by default) |

## Key Behavioral Differences

1. **Explicit state refresh after waits:** In Shopify Flow, variables read after a long wait can reflect stale trigger snapshots unless you manually re-query. In Archway Flows, place a `refresh_entity` or `query` node immediately after `wait` and check the refreshed fields in a downstream `branch`.
2. **Idempotency is checked at publish time:** Non-idempotent writes (`sideEffects: "non_idempotent"`) require an explicit `idempotencyKey`. Publish validation rejects flows that omit it so retries cannot double-charge or double-hold orders.
3. **Consent withdrawal stops marketing automations automatically:** Set `"cancelOnWithdrawal": true` on marketing or outreach flows. If Archway Connections delivers a consent withdrawal for the run's `person_key`, Temporal cancels the workflow before the next side effect.
4. **GitOps and versioned rollbacks:** Export and diff flows as `archway.flows.config.v1` JSON files via `archway-flows export`, `archway-flows plan`, and `archway-flows apply --live`, or edit visually in Flows Studio.

## Concrete Example: Unfulfilled Order Follow-Up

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
      "tool": "slack_postMessage",
      "schemaHash": "sha256:ee623f4098f7c59f50bd8b3a6d2a790606016d99b2b676cc76df62fd2acb9fbb",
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

See all 12 starter templates in `examples/templates/` for additional commerce, subscriptions, reviews, campaigns, convert, and helpdesk patterns.
