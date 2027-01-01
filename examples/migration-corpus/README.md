# Public Migration Compatibility Corpus

This directory contains 12 anonymized real-world automation exports (8 Shopify Flow `.flow` exports and 4 n8n JSON workflows) used to verify importer fidelity, validation parity, secret safety, and zero-write dry-run execution in CI.

## Contents

- `manifest.json`: Expected import status, blocker counts, post-wait refresh checks, 64-bit ID preservation checks, and strict dry-run inputs for all 12 fixtures.
- `shopify/`: 8 Shopify Flow `.flow` fixtures covering VIP tagging, high-value fulfillment hold with durable wait and auto-inserted post-wait refresh, payment capture shop-money review blocker, low-stock inventory alerting, derived `order_risk_analyzed` fraud escalation, cancelled-order escalation, raw 32-byte binary-digest-prefixed export parsing, and Liquid control tags with 64-bit order IDs.
- `n8n/`: 4 n8n workflow exports covering Order to Slack and Klaviyo sync, explicit `for_each` batch loop flattening (`splitInBatches`), JavaScript `code` node transformation, and an unsupported node durable review blocker.

## Verify the corpus

Build the workspace, then run the verifier with the Rust WASM kernel required:

```sh
pnpm -r build
FLOWS_REQUIRE_WASM=1 node scripts/verify-migration-corpus.mjs
```

Pass `--json` to emit the structured pass report as JSON.
