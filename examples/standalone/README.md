# Standalone Commerce Examples

These 10 production-ready webhook flow definitions work out of the box with the bundled `@archwayai/flows-commerce-mcp` server (60 executable tools across 12 commerce providers) and require no external Archway Connect or Archway Estate modules.

| # | File | Trigger | Required Providers | Required Shopify Admin Scopes | CLI Dry-Run Command |
| ---: | --- | --- | --- | --- | --- |
| 1 | `shopify-webhook-vip-order-tag.flow.json` | Shopify `orders/paid` | Shopify | `read_orders`, `write_orders` | `archway-flows test examples/standalone/shopify-webhook-vip-order-tag.flow.json` |
| 2 | `shopify-webhook-high-value-hold-slack.flow.json` | Shopify `orders/create` | Shopify, Slack | `read_orders`, `write_orders`, `read_merchant_managed_fulfillment_orders`, `write_merchant_managed_fulfillment_orders` | `archway-flows test examples/standalone/shopify-webhook-high-value-hold-slack.flow.json` |
| 3 | `shopify-webhook-customer-vip-klaviyo.flow.json` | Shopify `orders/paid` | Shopify, Klaviyo, Slack | `read_customers`, `write_customers` | `archway-flows test examples/standalone/shopify-webhook-customer-vip-klaviyo.flow.json` |
| 4 | `shopify-webhook-order-cancel-triage.flow.json` | Shopify `orders/cancelled` | Gorgias, Slack (Shopify webhook source) | None (webhook payload only) | `archway-flows test examples/standalone/shopify-webhook-order-cancel-triage.flow.json` |
| 5 | `shopify-webhook-48h-unfulfilled-alert.flow.json` | Shopify `orders/create` (+ 48h `wait` + `refresh_entity`) | Shopify, Slack | `read_orders`, `write_orders` | `archway-flows test examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json` |
| 6 | `shopify-webhook-low-inventory-restock.flow.json` | Shopify `inventory_levels/update` | Shopify, Slack | `read_inventory`, `read_locations` | `archway-flows test examples/standalone/shopify-webhook-low-inventory-restock.flow.json` |
| 7 | `shopify-webhook-high-risk-approval-capture.flow.json` | Shopify `orders/create` (+ governed `approval`) | Shopify | `read_orders`, `write_orders` | `archway-flows test examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json` |
| 8 | `shopify-loop-return-triage.flow.json` | Webhook (Loop Returns) | Loop Returns, Shopify, Gorgias | `write_orders` | `archway-flows test examples/standalone/shopify-loop-return-triage.flow.json` |
| 9 | `shopify-recharge-failed-charge-recovery.flow.json` | Webhook (Recharge) | Recharge, Klaviyo, Resend | None | `archway-flows test examples/standalone/shopify-recharge-failed-charge-recovery.flow.json` |
| 10 | `shopify-vip-order-thank-you-email.flow.json` | Shopify `orders/paid` | Shopify, Resend | `read_orders`, `read_customers`, `write_customers` | `archway-flows test examples/standalone/shopify-vip-order-thank-you-email.flow.json` |

## Usage

1. Start the standalone quickstart stack (`docker compose -f compose.quickstart.yml up`) or run `@archwayai/flows-commerce-mcp` locally with the provider env vars (or encrypted credentials vault) for the workflow you want to run.
2. Validate or dry-run any workflow locally with the Flows CLI — every tool reference and `schemaHash` pin matches the bundled 60-tool `commerce-mcp` registry with zero `UNKNOWN_TOOL` findings and passes both the strict TypeScript validator and the Rust/WASM kernel validator:

```sh
archway-flows validate examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json
archway-flows test examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json
```

3. Supply a custom webhook payload envelope with `--trigger <payload.json>` to test unpinned branches, or import the `.flow.json` directly through the Flows API or Studio.
