# Shopify Quickstart: Dev Store to First Live Workflow

This guide takes a Shopify merchant or developer from a fresh clone to a live, verified workflow running against a **Shopify Partners Development Store** on Admin GraphQL **`2026-10`**. You will seal your Shopify token inside an AES-256-GCM sidecar vault (never in Flows Postgres), verify HMAC-signed webhooks, import and dry-run a real `.flow` export, execute a real store action, and prove that a 48-hour wait survives a Temporal worker restart.

## Prerequisites

- Docker Compose v2 and `openssl` (for the one-command local stack)
- Node.js 24+ and `pnpm` (for the `archway-flows` and `archway-commerce-mcp-seal` CLIs)
- A free [Shopify Partners](https://partners.shopify.com/) account
- An HTTPS tunnel for local webhook delivery (such as `cloudflared tunnel --url http://127.0.0.1:4101` or `ngrok http 4101`)

Start the local stack once so PostgreSQL 18, Temporal, `commerce-mcp`, `flows-api`, `flows-worker`, and `flows-studio` are up on loopback:

```sh
./deploy/single-host/up.sh
```

Build the workspace CLIs locally (or install `@archwayai/flows-cli` globally):

```sh
pnpm install && pnpm build
```

---

## Step 1: Create a Shopify Partners Development Store and Custom App

Never test a new automation directly against a production storefront. Create an isolated development store first:

1. Sign in to [Shopify Partners](https://partners.shopify.com/) and open **Stores -> Add store -> Create development store**.
2. Choose **Create a store to test and build**, select the option to **start with test data** (so you have sample products and can place test orders immediately), and note your store domain (for example, `my-dev-store.myshopify.com`).
3. Open your new dev store's Shopify Admin, then go to **Settings -> Apps and sales channels -> Develop apps -> Create an app** (for example, `Archway Flows Dev`).
4. Open **Configuration -> Admin API integration**, pin the Admin GraphQL API version to **`2026-10`**, and grant **only** these 9 minimal scopes:

| Scope | Used by |
| --- | --- |
| `read_orders` | Reading order state and post-wait `refresh_entity` (`shopify_get_order`, `shopify_list_orders`) |
| `write_orders` | Tagging orders, updating order notes, creating draft orders, cancelling orders, setting order metafields |
| `read_customers` | Reading customer history and consent state (`shopify_get_customer`) |
| `write_customers` | Adding or removing customer tags and setting customer metafields |
| `read_products` | Reading product status and tags (`shopify_get_product`) |
| `write_products` | Adding or removing product tags and setting product metafields |
| `read_inventory` | Checking inventory levels and restock thresholds |
| `read_fulfillments` | Inspecting fulfillment and fulfillment-order state |
| `write_assigned_fulfillment_orders` | Placing and releasing fulfillment holds (`shopify_hold_fulfillment_order`, `shopify_release_fulfillment_order_hold`) |

5. Click **Save**, then click **Install app**.
6. Copy and save two values in your password manager (never commit either to Git):
   - **Admin API access token** (`shpat_...`) — shown once on install; goes into the `commerce-mcp` encrypted vault in Step 2.
   - **Webhook signing secret** — found under **Settings -> Notifications -> Webhooks** (for webhooks created in Shopify Admin) or under **API credentials -> API secret key** (for app-registered webhooks); goes into `ARCHWAY_FLOWS_WH_SHOPIFY` in Step 3.

---

## Step 2: Configure `commerce-mcp` in Live Mode with an Encrypted Vault

Archway Flows enforces a strict **credential ownership boundary**: third-party API tokens and OAuth secrets never enter Flows PostgreSQL. Instead, `flows-worker` calls the `commerce-mcp` sidecar (port `127.0.0.1:4105`), which holds credentials in memory after decrypting an AES-256-GCM vault file at startup.

### `demo` mode vs `live` mode

| Behavior | `COMMERCE_MCP_MODE=demo` | `COMMERCE_MCP_MODE=live` |
| --- | --- | --- |
| Outbound HTTP calls | **None** — returns deterministic fixtures from `demo-fixtures.ts` | **Real API calls** to Shopify Admin GraphQL `2026-10` and configured providers |
| HTTP response header | `x-archway-commerce-mode: demo` | `x-archway-commerce-mode: live` |
| Tool call metadata | `_meta: { simulated: true, mode: "demo" }` | No simulated flag; live upstream response |
| Unconfigured provider | Returns demo fixture | **Fails closed** with `PROVIDER_UNCONFIGURED` (`503`) — never silently falls back to fake data |
| When to use | Local Studio exploration without store credentials | Dev-store testing, staging, and production |

> **Important:** When `COMMERCE_MCP_MODE` is unset, `commerce-mcp` stays in `demo` mode only when `COMMERCE_MCP_DEMO_MODE=1` and zero live provider credentials are present. Always set `COMMERCE_MCP_MODE=live` and `COMMERCE_MCP_DEMO_MODE=0` explicitly once you connect a real store so a missing secret fails loudly instead of returning fixture data.

### Seal your Shopify credentials with `archway-commerce-mcp-seal`

1. Generate a 32-byte hex master key (keep this key separate from the vault file):

```sh
export COMMERCE_MCP_MASTER_KEY="$(openssl rand -hex 32)"
```

2. Write a temporary plaintext credentials file with mode `0600`:

```sh
umask 077
cat > /tmp/commerce-creds.json <<'JSON'
{
  "SHOPIFY_SHOP_DOMAIN": "my-dev-store.myshopify.com",
  "SHOPIFY_ACCESS_TOKEN": "shpat_replace_with_your_dev_store_token",
  "SHOPIFY_API_VERSION": "2026-10",
  "secrets": {
    "connect:store-primary/shopify.access_token": {
      "value": "shpat_replace_with_your_dev_store_token",
      "allowedHosts": ["my-dev-store.myshopify.com"]
    }
  }
}
JSON
```

3. Seal the JSON into a mode-`0600` AES-256-GCM vault (AAD `archway.commerce-mcp.credentials.v1`), verify it without printing plaintext, and delete the temporary plaintext file immediately:

```sh
pnpm --filter @archwayai/flows-commerce-mcp run seal-credentials -- \
  --in /tmp/commerce-creds.json \
  --out ./commerce-vault.enc.json

pnpm --filter @archwayai/flows-commerce-mcp run seal-credentials -- \
  --verify ./commerce-vault.enc.json

rm -f /tmp/commerce-creds.json
```

If `@archwayai/flows-commerce-mcp` is installed on `PATH`, the same binary is available directly as `archway-commerce-mcp-seal --in /tmp/commerce-creds.json --out ./commerce-vault.enc.json`.

Expected output:

```json
{"ok":true,"file":"./commerce-vault.enc.json","kdf":"raw","envKeys":3,"secrets":1}
```

4. Add live mode and vault settings to `.env` (for Docker quickstart, mount `./commerce-vault.enc.json` read-only into `commerce-mcp` at `/run/secrets/commerce-vault.enc.json`, or pass the host file path on a single-host systemd deployment):

```env
COMMERCE_MCP_MODE=live
COMMERCE_MCP_DEMO_MODE=0
COMMERCE_MCP_CREDENTIALS_FILE=/run/secrets/commerce-vault.enc.json
COMMERCE_MCP_MASTER_KEY=<paste-your-64-hex-master-key>
```

*(For quick local testing without mounting a vault file, setting `SHOPIFY_SHOP_DOMAIN` and `SHOPIFY_ACCESS_TOKEN` directly in `.env` also works; explicit non-empty environment variables take precedence over vault keys.)*

5. Restart `commerce-mcp` and confirm it reports `"mode": "live"` and `"shopify"` in `configuredProviders`:

```sh
docker compose --env-file .env -f compose.quickstart.yml up -d commerce-mcp
curl -fsS http://127.0.0.1:4105/healthz
```

Confirm Flows API can discover the live pinned tool catalog and SHA-256 schema hashes:

```sh
set -a && . ./.env && set +a
pnpm --filter @archwayai/flows-cli exec archway-flows discover-tools store-primary \
  --refresh \
  --api http://127.0.0.1:4101 \
  --token "$ARCHWAY_FLOWS_TOKEN"
```

---

## Step 3: Register and Verify HMAC-Signed Shopify Webhooks

`flows-api` verifies every inbound Shopify webhook using base64 HMAC-SHA256 (`X-Shopify-Hmac-Sha256`) over the raw request bytes, deduplicates retries via `X-Shopify-Webhook-Id`, and reads the signing secret from an environment variable matching `^ARCHWAY_FLOWS_WH_[A-Z0-9_]{1,64}$` so the secret is never stored in Postgres.

### 1. Configure `ARCHWAY_FLOWS_WH_SHOPIFY`

Add your Shopify webhook signing secret to `.env` (or `/etc/archway-flows/api.env` on systemd) and restart `flows-api`:

```env
ARCHWAY_FLOWS_WH_SHOPIFY=<your-shopify-webhook-signing-secret>
```

```sh
docker compose --env-file .env -f compose.quickstart.yml up -d flows-api
```

### 2. Mint the webhook ingress token

Once your flow is published (Step 4), mint a webhook ingress token bound to `env:ARCHWAY_FLOWS_WH_SHOPIFY`:

```sh
set -a && . ./.env && set +a
pnpm --filter @archwayai/flows-cli exec archway-flows mint-token high-value-order-followup \
  --kind webhook \
  --secret-ref env:ARCHWAY_FLOWS_WH_SHOPIFY \
  --api http://127.0.0.1:4101 \
  --token "$ARCHWAY_FLOWS_TOKEN"
```

The command returns a unique token (`flw_...`) and path:

```json
{
  "ok": true,
  "token": "flw_...",
  "ingress_path": "/v1/ingress/webhooks/flw_..."
}
```

### 3. Register topics in your Shopify dev store

Expose `http://127.0.0.1:4101` over HTTPS with your tunnel (for example, `cloudflared tunnel --url http://127.0.0.1:4101`), then open Shopify Admin -> **Settings -> Notifications -> Webhooks -> Create webhook** and point each topic to `https://<your-tunnel-host>/v1/ingress/webhooks/flw_...` (Format: **JSON**, API version: **`2026-10`**):

- **Order payment** (`orders/paid`)
- **Order creation** (`orders/create` — Shopify Admin's topic slug for "Order created", mapped to `orders/created` in Shopify Flow exports)
- **Order cancellation** (`orders/cancelled`)

To restrict a flow to specific topics, declare `eventTypes` on the webhook trigger (non-matching topics are acknowledged with HTTP `202` `{ "ok": true, "ignored": true }`):

```json
{
  "id": "on_shopify_order",
  "type": "webhook",
  "provider": "shopify",
  "eventTypes": ["orders/paid", "orders/create", "orders/cancelled"]
}
```

### 4. Understand the exact normalized trigger envelope

When `trigger.provider` is `"shopify"`, `flows-api` validates `X-Shopify-Hmac-Sha256` and delivers this exact JSON envelope to the workflow as `trigger`:

```json
{
  "provider": "shopify",
  "eventType": "orders/paid",
  "deliveryId": "b54557e4-bdd9-4b37-8a5f-bf7d70bcd043",
  "verified": true,
  "receivedAt": "2026-10-15T18:42:10.000Z",
  "payload": {
    "id": 820982911946154500,
    "name": "#1042",
    "total_price": "249.00",
    "currency": "USD",
    "financial_status": "paid",
    "fulfillment_status": null,
    "email": "buyer@example.com",
    "customer": {
      "id": 115310627314723950
    }
  }
}
```

| Field | Source | How expressions use it |
| --- | --- | --- |
| `provider` | Fixed `"shopify"` | Identifies the verified webhook provider |
| `eventType` | `X-Shopify-Topic` header (e.g. `orders/paid`, `orders/create`, `orders/cancelled`) | Branch or filter on topic (`trigger.eventType`) |
| `deliveryId` | `X-Shopify-Webhook-Id` header (falls back to `payload.id`) | Deduplicates retries automatically and makes a safe `idempotencyKey` (`trigger.deliveryId`) |
| `verified` | `true` once `X-Shopify-Hmac-Sha256` passes constant-time verification | Confirms HMAC verification succeeded |
| `receivedAt` | ISO-8601 UTC timestamp at ingress | Audit and fallback idempotency |
| `payload` | Parsed raw Shopify webhook JSON body | Access order fields via `trigger.payload.id`, `trigger.payload.name`, `trigger.payload.total_price` |

### 5. Verify HMAC rejection and acceptance locally

Before waiting for a live store event, send a signed test delivery directly to `127.0.0.1:4101`:

```sh
set -a && . ./.env && set +a
WEBHOOK_TOKEN="flw_replace_with_minted_token"
BODY='{"id":820982911946154500,"name":"#1042","total_price":"249.00","currency":"USD","financial_status":"paid","email":"buyer@example.com"}'
SIG="$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$ARCHWAY_FLOWS_WH_SHOPIFY" -binary | openssl base64)"

# 1. Invalid signature must fail closed with HTTP 401
curl -i -sS -X POST "http://127.0.0.1:4101/v1/ingress/webhooks/${WEBHOOK_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "X-Shopify-Topic: orders/paid" \
  -H "X-Shopify-Webhook-Id: test-deliv-001" \
  -H "X-Shopify-Hmac-Sha256: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" \
  --data-raw "$BODY"

# 2. Valid signature succeeds and starts (or deduplicates) a Temporal workflow run
curl -fsS -X POST "http://127.0.0.1:4101/v1/ingress/webhooks/${WEBHOOK_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "X-Shopify-Topic: orders/paid" \
  -H "X-Shopify-Webhook-Id: test-deliv-001" \
  -H "X-Shopify-Hmac-Sha256: ${SIG}" \
  --data-raw "$BODY"
```

Re-sending the second command with the same `X-Shopify-Webhook-Id` deduplicates cleanly instead of launching a duplicate run.

---

## Step 4: Import a `.flow` Export, Dry-Run, Activate, and Verify

### 1. Export and import your Shopify Flow workflow

In Shopify Flow, open any workflow and choose **More actions -> Export -> Download `.flow`**. Convert it with `archway-flows import-shopify-flow` (or upload it in Flows Studio via **Import -> Shopify Flow (.flow)**):

```sh
pnpm --filter @archwayai/flows-cli exec archway-flows import-shopify-flow high-value-order-followup.flow \
  --slug high-value-order-followup \
  --profile store-primary \
  --timezone America/New_York \
  --out high-value-order-followup.flow.json
```

If you want to pin tool `schemaHash` values directly against your live `commerce-mcp` server instead of the bundled Top-25 catalog, save `discover-tools` output to `tools.json` and pass `--descriptors tools.json`.

### 2. Inspect the Migration Assessment report

Run the importer with `--json` (without `--out`) to review the full Migration Assessment report before deploying:

```sh
pnpm --filter @archwayai/flows-cli exec archway-flows import-shopify-flow high-value-order-followup.flow \
  --slug high-value-order-followup \
  --profile store-primary \
  --json
```

Check these fields in `report`:

- `mappedNodes` vs `fallbackNodes` vs `totalSourceNodes` — confirm every critical Shopify action mapped to a pinned `connect_tool` or `query` rather than a fallback `noop` placeholder.
- `translatedExpressions` — number of Shopify Liquid expressions/filters compiled into `$expr` or QuickJS-NG `code` steps.
- `strippedCredentials` — confirms embedded secrets were stripped (the importer fails closed if `scanRawSecrets` detects any raw secret).
- `warnings` — look for:
  - Auto-inserted post-wait `refresh_entity` (`shopify_get_order`, `shopify_get_customer`, etc.) steps that keep post-wait conditions reading live store state.
  - Any `SHOPIFY_CONNECT_TOOL_PIN_REQUIRED` or fallback placeholder warnings that require replacing a placeholder step in Flows Studio before going live.
- `validation.ok` — must be `true` with zero `error` findings.

### 3. Dry-run against a real captured order event

Save a real order event from your dev store (using the `{ provider, eventType, deliveryId, payload }` envelope from Step 3) as `sample-order-paid.json`:

```sh
cat > sample-order-paid.json <<'JSON'
{
  "provider": "shopify",
  "eventType": "orders/paid",
  "deliveryId": "dryrun-order-1042",
  "verified": true,
  "receivedAt": "2026-10-15T18:42:10.000Z",
  "payload": {
    "id": 820982911946154500,
    "name": "#1042",
    "total_price": "785.00",
    "currency": "USD",
    "financial_status": "paid",
    "fulfillment_status": null,
    "email": "buyer@example.com"
  }
}
JSON

pnpm --filter @archwayai/flows-cli exec archway-flows validate high-value-order-followup.flow.json
pnpm --filter @archwayai/flows-cli exec archway-flows test high-value-order-followup.flow.json \
  --trigger sample-order-paid.json \
  --dry-run
```

Inspect the **`provenance`** summary in the JSON output:

```json
"provenance": {
  "externalCallsExecuted": 0,
  "counts": {
    "executed": 2,
    "simulated": 2,
    "pinned": 0,
    "suppressed": 1,
    "skipped": 1
  },
  "steps": [
    { "nodeId": "wait_48h", "type": "wait", "status": "succeeded", "provenance": "simulated", "reason": "timer_simulated" },
    { "nodeId": "refresh_order", "type": "refresh_entity", "status": "succeeded", "provenance": "simulated", "reason": "synthetic_read_only_output" },
    { "nodeId": "is_unfulfilled", "type": "branch", "status": "succeeded", "provenance": "executed", "reason": "kernel_evaluated" },
    { "nodeId": "tag_order", "type": "connect_tool", "status": "succeeded", "provenance": "suppressed", "reason": "external_write_suppressed" },
    { "nodeId": "already_fulfilled", "type": "noop", "status": "unreached", "provenance": "skipped", "reason": "unreached" }
  ]
}
```

Every step is explicitly classified as `executed` (pure kernel/transform/branch/evaluated code), `simulated` (synthetic dry-run output), `pinned` (user `pinData`), `suppressed` (external write, HTTP write, or approval skipped in dry-run), or `skipped` (`draft` mode or unreached branch), and `externalCallsExecuted` is always `0`.

### 4. Activate and verify your first real store action

Preview the config-as-code plan, apply it live, and mint the webhook token:

```sh
set -a && . ./.env && set +a
pnpm --filter @archwayai/flows-cli exec archway-flows plan high-value-order-followup.flow.json \
  --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"

pnpm --filter @archwayai/flows-cli exec archway-flows apply high-value-order-followup.flow.json \
  --live --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"

pnpm --filter @archwayai/flows-cli exec archway-flows mint-token high-value-order-followup \
  --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_SHOPIFY \
  --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"
```

*(You can also publish directly from Flows Studio at `http://127.0.0.1:4102`.)*

Now place a test order in your Shopify dev store (using Shopify's **Bogus Gateway** or **Create draft order -> Mark as paid**):

1. Check recent runs from the CLI:
   ```sh
   pnpm --filter @archwayai/flows-cli exec archway-flows runs \
     --flow high-value-order-followup --limit 5 \
     --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"
   ```
2. Stream live execution events for the run ID:
   ```sh
   pnpm --filter @archwayai/flows-cli exec archway-flows watch <run-id> \
     --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"
   ```
3. Open **Flows Studio (`http://127.0.0.1:4102`) -> Runs**, click the run, and verify each step shows `succeeded` with its input/output SHA-256 digests.
4. Open the order in your Shopify dev store Admin and confirm the real action landed (for example, the new order tag, updated note, or fulfillment hold).

---

## Step 5: Test a Temporal Worker Restart Mid-48h-Wait Safely

Unlike an in-memory scheduler, `flows-worker` delegates every `wait` timer to Temporal and pins every run to an immutable `flow_version_id` in PostgreSQL 18. You can prove crash/deploy survival in under two minutes:

1. **Trigger a run that enters a `wait` step.** Use your imported 48-hour (`durationSec: 172800`) workflow — or temporarily test a copy with `durationSec: 90` first if you want to watch the timer complete in real time, then repeat with `172800`.
2. **Confirm the run is durably waiting.**
   - Open Temporal UI at `http://127.0.0.1:8233`, click the running workflow (`org_demo:<slug>:webhook:...`), and confirm `TimerStarted` is recorded in its event history.
   - Confirm `archway-flows runs --flow <slug>` reports the run in `waiting` state and records its pinned `flow_version_id`.
3. **Hard-restart `flows-worker` mid-wait:**
   - Docker quickstart:
     ```sh
     docker compose --env-file .env -f compose.quickstart.yml kill flows-worker
     docker compose --env-file .env -f compose.quickstart.yml up -d flows-worker
     ```
   - Single-host systemd:
     ```sh
     sudo systemctl restart flows-worker@1.service
     ```
4. **(Optional) Publish a v2 edit while v1 is still waiting.** Edit the workflow title or a downstream tag in Flows Studio and publish v2. The waiting run stays pinned to v1's immutable `fl_flow_versions` snapshot and will never execute half-v1 / half-v2 logic.
5. **Verify clean resumption and post-wait refresh.** When the timer fires:
   - `flows-worker` replays the Temporal history deterministically against the pinned `flow_version_id`.
   - The auto-inserted `refresh_entity` (`shopify_get_order`) step calls Shopify Admin GraphQL `2026-10` to fetch the **current** order state (so if you fulfilled the order during the wait, the unfulfilled-order branch does **not** fire!).
   - Downstream actions execute at most once (guarded by `idempotencyKey` and `fl_dedupe_keys`), and Flows Studio records the completed step trace.

---

## Next Steps

- Review all 18 validated starter templates in `examples/templates/` (including `commerce-high-value-order-hold.flow.json`, `commerce-unfulfilled-sla-escalation.flow.json`, `commerce-vip-tier-tag.flow.json`, and `commerce-inventory-low-restock.flow.json`).
- Read [Migrating from Shopify Flow](MIGRATING-FROM-SHOPIFY-FLOW.md) for the complete trigger, Liquid filter, loop, and action mapping reference.
- Set up automated backups and rehearse disaster recovery using the [Backup and Restore Runbook](BACKUP-AND-RESTORE.md).
- Need a provider beyond the 12 bundled commerce connectors? Follow the [Connector Authoring Guide](CONNECTOR-AUTHORING.md).
