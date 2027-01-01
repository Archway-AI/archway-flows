# Shopify Quickstart: Dev Store to First Live Workflow

This guide takes a Shopify merchant or developer from a fresh clone to a live, verified workflow running against a **Shopify Partners Development Store** on Admin GraphQL **`2026-10`**. You will create and install an app in the **Shopify Dev Dashboard (`dev.shopify.com`)**, seal your client credentials inside an AES-256-GCM sidecar vault (never in Flows Postgres) with automatic 24-hour token refresh, verify HMAC-signed webhooks, import and dry-run a real `.flow` export, execute a real store action, run approval-gated workflows with standalone built-in approvals (no external Action Ledger required), and prove that a 48-hour wait survives a Temporal worker restart.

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

## Step 1: Create a Shopify Partners Development Store and Dev Dashboard App

Never test a new automation directly against a production storefront. Create an isolated development store first, then create your app in the **Shopify Dev Dashboard (`dev.shopify.com`)**.

> **2026 Shopify API note:** As of January 1, 2026, Shopify deprecated creating new legacy custom apps inside Shopify Admin (`Settings -> Apps and sales channels -> Develop apps`). New apps are created, scoped, versioned, and installed from the [Shopify Dev Dashboard](https://dev.shopify.com/) and exchange `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` for short-lived 24-hour access tokens via Shopify's client-credentials grant.

1. Sign in to [Shopify Partners](https://partners.shopify.com/) and open **Stores -> Add store -> Create development store**.
2. Choose **Create a store to test and build**, select the option to **start with test data** (so you have sample products and can place test orders immediately), and note your store domain (for example, `my-dev-store.myshopify.com`).
3. Open the **[Shopify Dev Dashboard](https://dev.shopify.com/)** and click **Apps -> Create app** (for example, `Archway Flows Dev`).
4. Under **Versions -> Access** (or your app's `shopify.app.toml` configuration), pin the Admin GraphQL API & webhook version to **`2026-10`** and request **only** these 13 minimal scopes:

| Scope | Used by |
| --- | --- |
| `read_orders` | Reading order state and post-wait `refresh_entity` (`shopify_get_order`, `shopify_list_orders`, `shopify_get_order_data`) |
| `write_orders` | Tagging orders, updating order notes, cancelling or archiving orders, capturing payments, setting order metafields (`shopify_add_order_tag`, `shopify_update_order_note`, `shopify_cancel_order`, `shopify_archive_order`, `shopify_capture_payment`, `shopify_set_metafield`) |
| `write_draft_orders` | Creating draft orders and sending order invoices (`shopify_create_draft_order`, `shopify_send_order_invoice`) |
| `write_order_edits` | Adding line items to open orders via Shopify Order Edit mutations (`shopify_add_order_line_item`) |
| `read_customers` | Reading customer history and consent state (`shopify_get_customer`) |
| `write_customers` | Adding or removing customer tags and setting customer metafields (`shopify_add_customer_tags`, `shopify_remove_customer_tags`, `shopify_set_metafield`) |
| `read_products` | Reading product status, variants, and tags (`shopify_get_product`, `shopify_get_product_data`) |
| `write_products` | Adding or removing product tags, hiding or publishing products, and setting product metafields (`shopify_add_product_tags`, `shopify_remove_product_tags`, `shopify_hide_product`, `shopify_publish_product`, `shopify_set_metafield`) |
| `read_inventory` | Checking inventory levels and restock thresholds (`shopify_get_inventory_data`) |
| `read_fulfillments` | Inspecting fulfillment and fulfillment-order state |
| `write_merchant_managed_fulfillment_orders` | Placing and releasing fulfillment holds on merchant-managed fulfillment orders — required for standard Shopify dev-store locations (`shopify_hold_fulfillment_order`, `shopify_release_fulfillment_order_hold`) |
| `write_assigned_fulfillment_orders` | Placing and releasing fulfillment holds on app-assigned fulfillment orders (`shopify_hold_fulfillment_order`, `shopify_release_fulfillment_order_hold`) |
| `write_third_party_fulfillment_orders` | Placing and releasing fulfillment holds on third-party fulfillment service orders (`shopify_hold_fulfillment_order`, `shopify_release_fulfillment_order_hold`) |

> **Fulfillment hold scopes note:** Shopify's `fulfillmentOrderHold` and `fulfillmentOrderReleaseHold` mutations check the write scope matching the location that owns each fulfillment order. Standard Shopify Partners development stores use merchant-managed locations (`write_merchant_managed_fulfillment_orders`); include `write_assigned_fulfillment_orders` and `write_third_party_fulfillment_orders` when your store also routes orders through app-assigned or third-party fulfillment services.

5. Release the app version in the Dev Dashboard, then click **Install app** and select your Partners development store (`my-dev-store.myshopify.com`).
6. Open **Settings** for your app in the Shopify Dev Dashboard and copy these values into your password manager (never commit them to Git):
   - **Client ID** (`SHOPIFY_CLIENT_ID`) — paired with the Client Secret in Step 2 so `commerce-mcp` automatically exchanges and refreshes 24-hour Admin API access tokens.
   - **Client secret** (`SHOPIFY_CLIENT_SECRET`, `shpss_...`) — sealed into the `commerce-mcp` encrypted vault in Step 2. This secret also signs app-registered webhooks via `X-Shopify-Hmac-Sha256` (if you create webhooks manually inside Shopify Admin under **Settings -> Notifications -> Webhooks**, use the signing secret displayed on that page for `ARCHWAY_FLOWS_WH_SHOPIFY` in Step 3).

---

## Step 2: Configure `commerce-mcp` in Live Mode with an Encrypted Vault

Archway Flows enforces a strict **credential ownership boundary**: third-party API tokens and OAuth secrets never enter Flows PostgreSQL. Instead, `flows-worker` calls the `commerce-mcp` sidecar (port `127.0.0.1:4105`), which holds credentials in memory after decrypting an AES-256-GCM vault file at startup.

### Why client-credentials auto-refresh matters for 48-hour+ durable waits

Shopify Dev Dashboard apps using the client-credentials grant issue **24-hour** Admin API access tokens (`POST https://<shop>/admin/oauth/access_token`). If you pasted a single short-lived token into a static environment variable, a 48-hour Temporal `wait` would resume to `401 Unauthorized` when its post-wait `refresh_entity` (`shopify_get_order`) call fired.

When you configure `SHOPIFY_SHOP_DOMAIN`, `SHOPIFY_CLIENT_ID`, and `SHOPIFY_CLIENT_SECRET` in `commerce-mcp`, the sidecar automatically exchanges and refreshes the 24-hour token in memory ahead of expiry so 48-hour+ durable waits and long-running workflows stay authenticated without manual rotation.

### `demo` mode vs `live` mode

| Behavior | `COMMERCE_MCP_MODE=demo` | `COMMERCE_MCP_MODE=live` |
| --- | --- | --- |
| Outbound HTTP calls | **None** — returns deterministic fixtures from `demo-fixtures.ts` | **Real API calls** to Shopify Admin GraphQL `2026-10` and configured providers |
| HTTP response header | `x-archway-commerce-mode: demo` | `x-archway-commerce-mode: live` |
| Tool call metadata | `_meta: { simulated: true, mode: "demo" }` | No simulated flag; live upstream response |
| Unconfigured provider | Returns demo fixture | **Fails closed** with `PROVIDER_UNCONFIGURED` (`503`) — never silently falls back to fake data |
| When to use | Local Studio exploration without store credentials | Dev-store testing, staging, and production |

> **Important:** When `COMMERCE_MCP_MODE` is unset, `commerce-mcp` stays in `demo` mode only when `COMMERCE_MCP_DEMO_MODE=1` and zero live provider credentials are present. Always set `COMMERCE_MCP_MODE=live` and `COMMERCE_MCP_DEMO_MODE=0` explicitly once you connect a real store so a missing secret fails loudly instead of returning fixture data.

### Seal your Shopify Dev Dashboard credentials with `archway-commerce-mcp-seal`

1. Generate a 32-byte hex master key (keep this key separate from the vault file):

```sh
export COMMERCE_MCP_MASTER_KEY="$(openssl rand -hex 32)"
```

2. Write a temporary plaintext credentials file with mode `0600` containing your Dev Dashboard client credentials:

```sh
umask 077
cat > /tmp/commerce-creds.json <<'JSON'
{
  "SHOPIFY_SHOP_DOMAIN": "my-dev-store.myshopify.com",
  "SHOPIFY_CLIENT_ID": "replace_with_your_dev_dashboard_client_id",
  "SHOPIFY_CLIENT_SECRET": "shpss_replace_with_your_dev_dashboard_client_secret",
  "SHOPIFY_API_VERSION": "2026-10"
}
JSON
```

> **Alternative for pre-existing OAuth offline tokens:** If your store already uses a static offline Admin API token (`shpat_...`) from an existing OAuth installation or legacy custom app, you can seal `"SHOPIFY_ACCESS_TOKEN": "shpat_..."` (plus an optional `"secrets"` entry for `"connect:store-primary/shopify.access_token"` scoped to `"allowedHosts": ["my-dev-store.myshopify.com"]`) instead of `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`.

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
{"ok":true,"file":"./commerce-vault.enc.json","kdf":"raw","envKeys":4,"secrets":0}
```

4. Add live mode and vault settings to `.env` (for Docker quickstart, mount `./commerce-vault.enc.json` read-only into `commerce-mcp` at `/run/secrets/commerce-vault.enc.json`, or pass the host file path on a single-host systemd deployment):

```env
COMMERCE_MCP_MODE=live
COMMERCE_MCP_DEMO_MODE=0
COMMERCE_MCP_CREDENTIALS_FILE=/run/secrets/commerce-vault.enc.json
COMMERCE_MCP_MASTER_KEY=<paste-your-64-hex-master-key>
```

*(For quick local testing without mounting a vault file, setting `SHOPIFY_SHOP_DOMAIN`, `SHOPIFY_CLIENT_ID`, and `SHOPIFY_CLIENT_SECRET` — or a static `SHOPIFY_ACCESS_TOKEN` — directly in `.env` also works; explicit non-empty environment variables take precedence over vault keys.)*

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
  "inconclusive": ["is_unfulfilled"],
  "steps": [
    { "nodeId": "wait_48h", "type": "wait", "status": "succeeded", "provenance": "simulated", "reason": "timer_simulated" },
    { "nodeId": "refresh_order", "type": "refresh_entity", "status": "succeeded", "provenance": "simulated", "reason": "synthetic_read_only_output" },
    { "nodeId": "is_unfulfilled", "type": "branch", "status": "succeeded", "provenance": "executed", "reason": "kernel_evaluated", "inconclusive": true, "dependsOnSyntheticSteps": ["refresh_order"] },
    { "nodeId": "tag_order", "type": "connect_tool", "status": "succeeded", "provenance": "suppressed", "reason": "external_write_suppressed" },
    { "nodeId": "already_fulfilled", "type": "noop", "status": "unreached", "provenance": "skipped", "reason": "unreached" }
  ]
}
```

Every step is explicitly classified as `executed` (pure kernel/transform/branch or JavaScript `code` evaluated inside a bounded isolated `node:vm` sandbox), `simulated` (synthetic dry-run output), `pinned` (user `pinData`), `suppressed` (external write, HTTP write, or approval skipped in dry-run), or `skipped` (`draft` mode or unreached branch), and `externalCallsExecuted` is always `0`. Any branch that reads from a `simulated` or `suppressed` step (such as `is_unfulfilled` after an unpinned `refresh_order`) is explicitly flagged in `provenance.inconclusive` so you can pin realistic mock data before relying on its path.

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
   - `commerce-mcp` refreshes the 24-hour Shopify Dev Dashboard access token automatically using your vaulted `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`, so even a 48-hour+ wait resumes without a `401 Unauthorized` failure.
   - The auto-inserted `refresh_entity` (`shopify_get_order`) step calls Shopify Admin GraphQL `2026-10` to fetch the **current** order state (so if you fulfilled the order during the wait, the unfulfilled-order branch does **not** fire!).
   - Downstream actions execute at most once (guarded by `idempotencyKey` and `fl_dedupe_keys`), and Flows Studio records the completed step trace.

---

## Step 6: Run Approval-Gated Workflows with Built-In Standalone Approvals

High-risk Shopify workflows (such as holding fulfillment on high-value orders or cancelling suspicious orders) use an `approval` node to pause for a human decision before mutating the store. You do **not** need an external Action Ledger deployment to run them.

1. **Leave `ACTION_LEDGER_URL` unset and keep `ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`** (the default in local standalone quickstart):

```env
ACTION_LEDGER_URL=
ARCHWAY_FLOWS_STANDALONE_APPROVALS=1
```

When `ACTION_LEDGER_URL` is empty and `ARCHWAY_FLOWS_STANDALONE_APPROVALS=1`, `flows-worker` activates built-in standalone approvals and mints HMAC-SHA256-signed local warrants derived from `ARCHWAY_FLOWS_INTERNAL_SECRET`.

2. **Deploy and trigger the standalone approval-gated Shopify recipe** (`examples/standalone/shopify-high-value-hold-slack.flow.json`, slug `shopify-webhook-high-value-hold-slack`), which executes directly against bundled `commerce-mcp` tools (`shopify_get_order`, `shopify_hold_fulfillment_order`, `shopify_add_order_tag`, and `slack_post_message`):

```sh
set -a && . ./.env && set +a
pnpm --filter @archwayai/flows-cli exec archway-flows apply \
  examples/standalone/shopify-high-value-hold-slack.flow.json \
  --live --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"
```

> **Standalone OSS vs paired Archway Estate templates:** `examples/standalone/` contains standalone OSS templates executable directly with the bundled `commerce-mcp` sidecar (`shopify_*`, `slack_*`, `klaviyo_*`, `gorgias_*`, etc.). `examples/templates/` contains paired Archway Estate templates (using `commerce_*`, `crm_*`, `helpdesk_*`, and other estate tools) documented in [Standalone and paired deployments](ESTATE-COMPATIBILITY.md).

3. **List runs waiting for approval** via the CLI or Flows Studio (`http://127.0.0.1:4102`):

```sh
pnpm --filter @archwayai/flows-cli exec archway-flows approvals \
  --flow shopify-webhook-high-value-hold-slack \
  --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"
```

4. **Approve or decline the pending run** directly in Flows Studio or through `POST /v1/runs/<run-id>/human-input`:

```sh
curl -fsS -X POST "http://127.0.0.1:4101/v1/runs/<run-id>/human-input" \
  -H "Authorization: Bearer $ARCHWAY_FLOWS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"kind":"approval","actionId":"<action-id>","decision":"approved","reason":"Verified buyer in Shopify Admin"}'
```

`flows-worker` verifies the local HMAC-signed warrant, executes the governed Shopify action (`shopify_hold_fulfillment_order` when approved, or `shopify_add_order_tag` if declined), and records the full step receipt in PostgreSQL 18. When you later need centralized cross-service policy or separation of duties across multiple apps, set `ACTION_LEDGER_URL` and `ACTION_LEDGER_API_KEY` to hand approval governance off to an external Action Ledger (which automatically disables standalone local warrants).

---

## Next Steps

- Start with the 4 standalone OSS Shopify recipes in `examples/standalone/` (`shopify-webhook-high-value-hold-slack` in `examples/standalone/shopify-high-value-hold-slack.flow.json`, `shopify-webhook-vip-order-tag`, `shopify-webhook-customer-vip-klaviyo`, and `shopify-webhook-order-cancel-triage`), which execute directly with the bundled `commerce-mcp` sidecar.
- Deploying alongside Archway Connect and estate modules? Review the 18 paired Archway Estate templates in `examples/templates/` and [Standalone and paired deployments](ESTATE-COMPATIBILITY.md).
- Read [Migrating from Shopify Flow](MIGRATING-FROM-SHOPIFY-FLOW.md) for the complete trigger, Liquid filter, loop, and action mapping reference.
- Set up automated backups and rehearse disaster recovery using the [Backup and Restore Runbook](BACKUP-AND-RESTORE.md).
- Need a provider beyond the 12 bundled commerce connectors? Follow the [Connector Authoring Guide](CONNECTOR-AUTHORING.md).
