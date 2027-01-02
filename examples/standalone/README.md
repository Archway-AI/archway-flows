# Standalone Commerce Examples

10 standalone self-hosted commerce workflows validated against bundled `@archwayai/flows-commerce-mcp` discovery (88 executable tools across 25 built-in providers, including 26 Shopify Admin `2026-10` tools) and controlled loopback mock suites; verify on a Shopify Partners development store before production cutover. None of these workflows require external Archway Connect or Archway Estate modules.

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
| 8 | `shopify-loop-return-triage.flow.json` | Loop Returns `return.created`, `return.updated` | Multi-provider | Loop Returns, Shopify, Gorgias | `write_orders` | `archway-flows test examples/standalone/shopify-loop-return-triage.flow.json` |
| 9 | `shopify-recharge-failed-charge-recovery.flow.json` | Recharge `charge/failed` | Multi-provider | Recharge, Klaviyo, Resend | None | `archway-flows test examples/standalone/shopify-recharge-failed-charge-recovery.flow.json` |
| 10 | `shopify-vip-order-thank-you-email.flow.json` | Shopify `orders/paid` | Multi-provider | Shopify, Resend | `read_orders`, `read_customers`, `write_customers` | `archway-flows test examples/standalone/shopify-vip-order-thank-you-email.flow.json` |

## Webhook Ingress & Merchant Configuration Notes

- **Native signed webhook ingress for all 10 recipes (`Shopify`, `Loop Returns`, and `Recharge`):** Every shipped standalone recipe declares a native webhook provider and `eventTypes` filter out of the box. Archway Flows ingress verifies each provider's native signature directly against a token-bound `env:ARCHWAY_FLOWS_WH_*` secret reference (matching `^ARCHWAY_FLOWS_WH_[A-Z0-9_]{1,64}$` in `apps/api/src/server.ts`) with fail-closed `401` enforcement. No generic `X-Archway-Signature` wrapper or upstream verification relay is required:
  - **Shopify (`#1`–`#7`, `#10`):** `provider: "shopify"` verifies `X-Shopify-Hmac-Sha256` (canonical base64 HMAC-SHA256 over the raw request body).
  - **Loop Returns (`#8`):** `provider: "loop_returns"` (`eventTypes: ["return.created", "return.updated"]`) verifies `X-Loop-Signature` (canonical base64 HMAC-SHA256 over the raw request body using your Loop Admin webhook signing secret).
  - **Recharge (`#9`):** `provider: "recharge"` (`eventTypes: ["charge/failed"]`) verifies Recharge V2 webhooks via `X-Recharge-Webhook-Signature` (`t=<unix>,v1=<hex>`, HMAC-SHA256 over `"<ts>.<rawBody>"`) + `X-Recharge-Webhook-Timestamp` (5-minute replay window), and also accepts legacy `X-Recharge-Hmac-Sha256` (`SHA-256(clientSecret + rawBody)` hex, not plain HMAC-SHA256 over the raw body) when V2 headers are absent.
  Mint and bind each provider webhook token via CLI:
  ```sh
  export ARCHWAY_FLOWS_WH_LOOP_RETURNS='<loop-webhook-signing-secret>'
  archway-flows mint-token shopify-loop-return-triage --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_LOOP_RETURNS

  export ARCHWAY_FLOWS_WH_RECHARGE='<recharge-webhook-or-client-secret>'
  archway-flows mint-token shopify-recharge-failed-charge-recovery --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_RECHARGE
  ```
- **Configurable merchant placeholders:** Before activating any workflow in production, replace the starter placeholder values to match your store:
  - **Sender email addresses:** `billing@store.example` (`#9`) and `concierge@store.example` (`#10`) must be updated to a verified Resend sending domain.
  - **Slack channels:** `#ops-orders`, `#ops-vip`, `#ops-support`, `#ops-fulfillment`, and `#ops-inventory` should be updated to your workspace channels (and the Slack app invited to each channel).
  - **Thresholds & SLA windows:** Review spend-tier cutoffs (`$500` / `$200`), VIP thresholds (`orders_count >= 3` or `$250+`), low-inventory threshold (`< 10`), and the 48-hour unfulfilled wait duration before go-live.

## Usage

1. Start the standalone quickstart stack (`docker compose -f compose.quickstart.yml up`) or run `@archwayai/flows-commerce-mcp` locally with the provider env vars (or encrypted credentials vault) for the workflow you want to run.
2. Validate or dry-run any workflow locally with the Flows CLI — every tool reference and `schemaHash` pin matches the bundled 88-tool `commerce-mcp` registry across 25 built-in providers with zero `UNKNOWN_TOOL` findings and passes both the strict TypeScript validator and the Rust/WASM kernel validator:

```sh
archway-flows validate examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json
archway-flows test examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json
```

3. Each `.flow.json` includes sample `pinData` so default dry-runs succeed offline. When testing custom trigger inputs against unpinned branches, pass `--ignore-pins` alongside `--trigger <payload.json>` so pinned trigger/query fixtures do not mask your custom input:

```sh
archway-flows test examples/standalone/shopify-webhook-vip-order-tag.flow.json --trigger ./my-order-payload.json --ignore-pins
```

4. See [`docs/COMPATIBILITY-MATRIX.md`](../../docs/COMPATIBILITY-MATRIX.md) for current verification status (controlled loopback HTTP/GraphQL mocks; live Shopify Partners dev-store verification pending) before promoting workflows to production.
