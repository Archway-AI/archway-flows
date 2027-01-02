# Standalone and paired deployments

## Standalone verification

Start a disposable [quickstart](../README.md) with an empty database and generated local secrets (`./deploy/single-host/up.sh`). Use a local token and leave Console, Connect, Connections, and Action Ledger unconfigured. Standalone self-hosting includes **built-in HMAC-SHA256-signed human approvals** out of the box (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1` with `ACTION_LEDGER_URL` and `ACTION_LEDGER_API_KEY` unset): `flows-worker` mints and verifies local approval warrants derived from `ARCHWAY_FLOWS_INTERNAL_SECRET`, so approval-gated workflows (such as `examples/standalone/shopify-webhook-high-value-hold-slack.flow.json`) run end-to-end with zero external services. An external Action Ledger (`ACTION_LEDGER_URL`) is **optional** for standalone deployments and required only for multi-tenant or paired estate governance (centralized cross-service policy, spend caps, kill switches, and separation of duties).

With the same environment and Node 24, run `node scripts/smoke-standalone.mjs`. The test saves a uniquely named draft and simulates converting `pdx` to `PDX`. It checks that the simulation performs zero external writes. The draft remains in the test database. This check covers authoring and simulation only.

## Which capabilities are available?

| Surface | Source of truth |
| --- | --- |
| Standalone OSS ([`examples/standalone/`](../examples/standalone/README.md) + `commerce-mcp`) | Ships 10 ready-to-run standalone commerce recipes (`examples/standalone/*.flow.json`) pinned to the bundled `@archwayai/flows-commerce-mcp` sidecar (88 executable tools across 25 built-in providers, including 26 Shopify Admin `2026-10` tools — 30 Workflow tested and 58 Contract tested against controlled HTTP/GraphQL mocks, 0 Cataloged-only; see [Compatibility matrix](COMPATIBILITY-MATRIX.md)), with built-in HMAC-SHA256-signed standalone approvals (`ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`) and an AES-256-GCM encrypted sidecar credentials vault. No external Console, Connect, Connections, or Action Ledger is required. |
| Paired Archway Estate (`examples/templates/`) | Ships 18 paired estate starter templates (`examples/templates/*.flow.json`) targeting estate manifests (`commerce`, `subscriptions`, `reviews`, `campaigns`, `convert`, `crm`, and `helpdesk`) via Archway Connect and optional Action Ledger governance. |
| Studio offline catalog and stored workflow snapshots | The authoring registry retains optional definitions and their existing schema pins. A template can refer to tools a deployment lacks. |
| API extension palette and copilot | The provider registry uses the CRM and Help Desk 1.0 contracts. The optional 1.1 tools are excluded. |
| Shopify recipe list and install | Connect discovery for the tenant and profile must validate every new recipe against its tool names, schema pins, inputs and side effects. A module flag alone cannot enable a tool. |
| Activation | The existing activation checks still apply. Installation creates a draft. |

Bearer clients can list `GET /v1/recipes/shopify?connectProfileSlug=acme-store` and send the same `connectProfileSlug` in the install body. The default is `store-primary`. Signed bridge v1 lists the default profile because the signature covers the path and body only. A signed install can specify its profile in the body. An installed draft remains visible and an installation retry can return that draft during a discovery outage. When no drafts are installed, discovery failure returns the upstream error, normally 503. A reachable profile with no compatible recipes returns 422. With installed drafts, the response keeps them visible and sets `discoveryUnavailable` during an outage. The Shopify order hold requires approval and works without Slack. The full Studio template retains its Slack notification.

Keep provider manifests byte-for-byte aligned with their source checkouts. Put additional authoring definitions in the matching `*.optional.json` file until the provider implements the contract. Do not alias a similarly named tool. In particular, ticket creation must specify whether it contacts the buyer. Review the effect, schema, idempotency and approval path before promoting an operation. Preserve old workflow versions for replay.

## Check a release candidate

Build Flows (including the WASM kernel) and CRM using their repository instructions. Use trusted checkouts of all three projects. From Flows run

```sh
ARCHWAY_CRM_DIR=../archway-crm ARCHWAY_HELPDESK_DIR=../archway-helpdesk \
  node scripts/verify-estate.mjs
node --test packages/extensions/test/*.test.ts
```

The first command checks the built registry against source, runs CRM's three template dry runs and verifies the Help Desk provider and VIP triage workflow pins. It fails if a checkout or build is missing. The standalone CI jobs can run without sibling repositories.

Before promoting a paired deployment, record all three commit IDs and test a synthetic tenant with the selected Connect profile. Use a second tenant to verify separation. Keep provider delivery in a sandbox and test the following cases.

- Route one event from Connections, retry it with the same event ID and verify one intended business outcome. Check consent withdrawal before a delayed action.
- Run the Help Desk VIP workflow through its MCP bridge. Verify the note, tag and queue. Verify the review path for a requested exchange without shipping the original item.
- Route a CRM lead, review score evidence and suppress outreach on an existing customer or urgent support case. Check that an unavailable downstream receiver produces a recoverable delivery record.
- Test Console sign-in, loss of the paired service and recovery. Keep the local standalone test independent of Console.
- Exercise Shopify install, uninstall and privacy requests against a development store. Record delivery and erasure evidence before distribution.

The paired contract check alone cannot establish live connector availability, merchant installation, warehouse synchronization, restore readiness or managed-service capacity. The image workflow requires the standalone, Rust, TypeScript/Postgres and Temporal jobs. Inspect the image digest, SBOM and build provenance for the exact revision before promotion.

Main builds use the full commit ID in the `sha-<commit>` tag. Version tags run the same checks and build both architectures. Only a stable version tag updates `latest`. Pin deployments by digest.
