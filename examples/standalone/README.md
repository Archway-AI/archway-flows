# Standalone Commerce Examples

10 standalone self-hosted commerce workflows validated against bundled `@archwayai/flows-commerce-mcp` discovery (60 executable tools across 12 commerce providers) and controlled loopback mock suites; verify on a Shopify Partners development store before production cutover. None of these workflows require external Archway Connect or Archway Estate modules.

Every file in this directory mirrors `STANDALONE_SHOPIFY_RECIPE_CATALOG` (`@archwayai/flows-extensions`) and `TOP25_STARTER_TEMPLATES` 1:1, so Studio, the Flows API, and CLI examples stay aligned from one authoritative catalog.

**Provider requirements at a glance:**
- **Shopify-only (2 workflows):** `#1` (`shopify-webhook-vip-order-tag.flow.json`) and `#7` (`shopify-webhook-high-risk-approval-capture.flow.json`).
- **Multi-provider (8 workflows):** `#2`, `#3`, `#4`, `#5`, `#6`, `#8`, `#9`, and `#10` require additional provider credentials (`Slack`, `Klaviyo`, `Gorgias`, `Loop Returns`, `Recharge`, and/or `Resend`) alongside or instead of Shopify.

| # | File | Trigger | Provider Scope | Required Providers | Required Shopify Admin Scopes | CLI Dry-Run Command |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `shopify-webhook-vip-order-tag.flow.json` | Shopify `orders/paid` | Shopify-only | Shopify | `read_orders`, `write_orders` | `archway-flows test examples/standalone/shopify-webhook-vip-order-tag.flow.json` |
| 2 | `shopify-webhook-high-value-hold-slack.flow.json` | Shopify `orders/create` | Multi-provider | Shopify, Slack | `read_orders`, `write_orders`, `read_merchant_managed_fulfillment_orders`, `write_merchant_managed_fulfillment_orders` | `archway-flows test examples/standalone/shopify-webhook-high-value-hold-slack.flow.json` |
| 3 | `shopify-webhook-customer-vip-klaviyo.flow.json` | Shopify `orders/paid` | Multi-provider | Shopify, Klaviyo, Slack | `read_customers`, `write_customers` | `archway-flows test examples/standalone/shopify-webhook-customer-vip-klaviyo.flow.json` |
| 4 | `shopify-webhook-order-cancel-triage.flow.json` | Shopify `orders/cancelled` | Multi-provider | Gorgias, Slack (Shopify webhook source) | None (webhook payload only) | `archway-flows test examples/standalone/shopify-webhook-order-cancel-triage.flow.json` |
| 5 | `shopify-webhook-48h-unfulfilled-alert.flow.json` | Shopify `orders/create` (+ 48h `wait` + `refresh_entity`) | Multi-provider | Shopify, Slack | `read_orders`, `write_orders` | `archway-flows test examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json` |
| 6 | `shopify-webhook-low-inventory-restock.flow.json` | Shopify `inventory_levels/update` | Multi-provider | Shopify, Slack | `read_inventory`, `read_locations` | `archway-flows test examples/standalone/shopify-webhook-low-inventory-restock.flow.json` |
| 7 | `shopify-webhook-high-risk-approval-capture.flow.json` | Shopify `orders/create` (+ governed `approval`) | Shopify-only | Shopify | `read_orders`, `write_orders` | `archway-flows test examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json` |
| 8 | `shopify-loop-return-triage.flow.json` | Webhook (Loop Returns; raw or wrapped) | Multi-provider | Loop Returns, Shopify, Gorgias | `write_orders` | `archway-flows test examples/standalone/shopify-loop-return-triage.flow.json` |
| 9 | `shopify-recharge-failed-charge-recovery.flow.json` | Webhook (Recharge; raw or wrapped) | Multi-provider | Recharge, Klaviyo, Resend | None | `archway-flows test examples/standalone/shopify-recharge-failed-charge-recovery.flow.json` |
| 10 | `shopify-vip-order-thank-you-email.flow.json` | Shopify `orders/paid` | Multi-provider | Shopify, Resend | `read_orders`, `read_customers`, `write_customers` | `archway-flows test examples/standalone/shopify-vip-order-thank-you-email.flow.json` |

## Usage

1. Start the standalone quickstart stack (`docker compose -f compose.quickstart.yml up`) or run `@archwayai/flows-commerce-mcp` locally with the provider env vars (or encrypted credentials vault) for the workflow you want to run.
2. Validate or dry-run any workflow locally with the Flows CLI — every tool reference and `schemaHash` pin matches the bundled 60-tool `commerce-mcp` registry with zero `UNKNOWN_TOOL` findings and passes both the strict TypeScript validator and the Rust/WASM kernel validator:

```sh
archway-flows validate examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json
archway-flows test examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json
```

3. Each `.flow.json` includes sample `pinData` so default dry-runs succeed offline. When testing custom trigger inputs against unpinned branches, pass `--ignore-pins` alongside `--trigger <payload.json>` so pinned trigger/query fixtures do not mask your custom input:

```sh
archway-flows test examples/standalone/shopify-webhook-vip-order-tag.flow.json --trigger ./my-order-payload.json --ignore-pins
```

4. See [`docs/COMPATIBILITY-MATRIX.md`](../../docs/COMPATIBILITY-MATRIX.md) for current verification status (controlled loopback HTTP/GraphQL mocks; live Shopify Partners dev-store verification pending) before promoting workflows to production.
