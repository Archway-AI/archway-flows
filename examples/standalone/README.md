# Standalone Commerce Examples

These four Shopify webhook flow definitions work out of the box with the bundled `@archwayai/flows-commerce-mcp` server (60 executable tools across 12 commerce providers) and require no external Archway Connect or Archway Estate modules.

| File | Shopify Webhook | Connectors Used |
| --- | --- | --- |
| `shopify-webhook-vip-order-tag.flow.json` | `orders/paid` | Shopify |
| `shopify-webhook-high-value-hold-slack.flow.json` | `orders/create` | Shopify, Slack |
| `shopify-webhook-customer-vip-klaviyo.flow.json` | `orders/paid` | Shopify, Klaviyo, Slack |
| `shopify-webhook-order-cancel-triage.flow.json` | `orders/cancelled` | Shopify, Gorgias, Slack |

## Usage

1. Start the standalone quickstart stack (`docker compose -f compose.quickstart.yml up`) or run `@archwayai/flows-commerce-mcp` locally.
2. Validate or import any file directly with the Flows CLI or API — every tool reference and `schemaHash` pin matches the bundled `commerce-mcp` registry with zero `UNKNOWN_TOOL` findings.
