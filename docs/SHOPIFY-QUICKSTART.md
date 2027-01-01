# Shopify Quickstart: Dev Store to First Live Workflow

This guide takes a Shopify merchant or developer from a fresh clone to a live, verified workflow running against a **Shopify Partners Development Store** on Admin GraphQL **`2026-10`**. You will create and install an app in the **Shopify Dev Dashboard (`dev.shopify.com`)**, seal your client credentials inside an AES-256-GCM sidecar vault (never in Flows Postgres) mounted via `compose.override.yml`, complete a **1-store, 1-test-order VIP order-tagging tutorial** with zero Slack/Klaviyo prerequisites, import and dry-run a real `.flow` export, prove a 48-hour wait survives a Temporal worker restart, and run approval-gated workflows with built-in standalone approvals (no external Action Ledger required).

## Prerequisites

- Docker Compose v2 and `openssl` (for the one-command local stack)
- **Build-from-source prerequisites (for workspace CLIs):** **Node.js 24+**, **pnpm 10+**, and the **Rust toolchain** (`cargo` + `rustup`) with the `wasm32-unknown-unknown` target (`rustup target add wasm32-unknown-unknown`), because `pnpm build` compiles the Rust WASM flow validator kernel (`crates/flows-kernel` -> `packages/kernel-wasm`)
- A free [Shopify Partners](https://partners.shopify.com/) account
- An HTTPS tunnel for local webhook delivery (such as `cloudflared tunnel --url http://127.0.0.1:4101` or `ngrok http 4101`)

Start the local stack once so PostgreSQL 18, Temporal, `commerce-mcp`, `flows-api`, `flows-worker`, and `flows-studio` are up on loopback:

```sh
./deploy/single-host/up.sh
```

Build the workspace CLIs from source (requires **Node.js 24+**, **pnpm 10+**, and **Rust with `wasm32-unknown-unknown`** to compile the Rust WASM flow validator kernel; skip this step if you install `@archwayai/flows-cli` and `@archwayai/flows-commerce-mcp` globally):

```sh
rustup target add wasm32-unknown-unknown
pnpm install && pnpm build
```

### How to invoke `archway-flows`

From a fresh repo checkout, run from the **repository root** right after `pnpm install && pnpm build` (so relative paths like `examples/standalone/...` and `./vault.enc.json` always resolve from the repo root):

```sh
pnpm run flows --version
# or directly (zero pnpm header — ideal for piping JSON to jq):
node packages/cli/dist/index.js --version
```

If you linked or installed the CLI globally (`cd packages/cli && npm link`, or `npm install -g @archwayai/flows-cli`), replace `node packages/cli/dist/index.js` (or `pnpm run flows`) with `archway-flows` in any command below:

```sh
archway-flows --version
```

Every command in this guide uses `node packages/cli/dist/index.js ...` from the repository root (`pnpm run flows ...` works identically as a convenience alias) so you can copy-paste directly from a fresh checkout and pipe JSON output cleanly.

---

## Step 1: Create a Shopify Partners Development Store and Dev Dashboard App

Never test a new automation directly against a production storefront. Create an isolated development store first, then create your app in the **Shopify Dev Dashboard (`dev.shopify.com`)**.

> **2026 Shopify API note:** As of January 1, 2026, Shopify deprecated creating new legacy custom apps inside Shopify Admin (`Settings -> Apps and sales channels -> Develop apps`). New apps are created, scoped, versioned, and installed from the [Shopify Dev Dashboard](https://dev.shopify.com/) and exchange `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` for short-lived 24-hour access tokens via Shopify's Client Credentials Grant.

> **Client Credentials Grant org-ownership constraint (2026):** Shopify's Client Credentials Grant (`SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` with automatic 24-hour token refresh) applies **only to apps owned by the same Shopify organization as the target store** (for example, a merchant's own custom app on its own stores, or a Partners Dev Dashboard app installed on a development store inside the same Shopify Partners organization). **Agencies and Shopify Partners managing external client stores outside their own organization** cannot use the Client Credentials Grant on client stores; instead, install the app via the standard OAuth authorization code flow (sealing the resulting offline `SHOPIFY_ACCESS_TOKEN` `shpat_...` in Step 2) or use **Archway Connect** for multi-store OAuth custody.

1. Sign in to [Shopify Partners](https://partners.shopify.com/) and open **Stores -> Add store -> Create development store**.
2. Choose **Create a store to test and build**, select the option to **start with test data** (so you have sample products and can place test orders immediately), and note your store domain (for example, `my-dev-store.myshopify.com`).
3. Open the **[Shopify Dev Dashboard](https://dev.shopify.com/)** and click **Apps -> Create app** (for example, `Archway Flows Dev`).
4. Under **Versions -> Access** (or your app's `shopify.app.toml` configuration), pin the Admin GraphQL API & webhook version to **`2026-10`** and request **only** these 14 minimal scopes:

| Scope | Used by |
| --- | --- |
| `read_orders` | Reading order state and post-wait `refresh_entity` (`shopify_get_order`, `shopify_list_orders`, `shopify_get_order_data`) |
| `write_orders` | Tagging orders, updating order notes, cancelling or archiving orders, capturing payments, setting order metafields (`shopify_add_order_tag`, `shopify_remove_order_tags`, `shopify_update_order_note`, `shopify_cancel_order`, `shopify_archive_order`, `shopify_capture_payment`, `shopify_set_metafield`) |
| `write_draft_orders` | Creating draft orders and sending order invoices (`shopify_create_draft_order`, `shopify_send_order_invoice`) |
| `write_order_edits` | Adding line items to open orders via Shopify Order Edit mutations (`shopify_add_order_line_item`) |
| `read_customers` | Reading customer history and consent state (`shopify_get_customer`) |
| `write_customers` | Adding or removing customer tags and setting customer metafields (`shopify_add_customer_tags`, `shopify_remove_customer_tags`, `shopify_set_metafield`) |
| `read_products` | Reading product status, variants, and tags (`shopify_get_product`, `shopify_get_product_data`) |
| `write_products` | Adding or removing product tags, updating product status, and setting product metafields (`shopify_add_product_tags`, `shopify_remove_product_tags`, `shopify_hide_product`, `shopify_publish_product`, `shopify_set_metafield`) |
| `write_publications` | Publishing or unpublishing products on sales channels (`publishablePublish` / `publishableUnpublish`) when passing `publication_id` (`shopify_publish_product`, `shopify_hide_product`) |
| `read_inventory` | Checking inventory levels and restock thresholds (`shopify_get_inventory_data`) |
| `read_fulfillments` | Inspecting fulfillment and fulfillment-order state |
| `write_merchant_managed_fulfillment_orders` | Placing and releasing fulfillment holds on merchant-managed fulfillment orders — required for standard Shopify dev-store locations (`shopify_hold_fulfillment_order`, `shopify_release_fulfillment_order_hold`) |
| `write_assigned_fulfillment_orders` | Placing and releasing fulfillment holds on app-assigned fulfillment orders (`shopify_hold_fulfillment_order`, `shopify_release_fulfillment_order_hold`) |
| `write_third_party_fulfillment_orders` | Placing and releasing fulfillment holds on third-party fulfillment service orders (`shopify_hold_fulfillment_order`, `shopify_release_fulfillment_order_hold`) |

> **Fulfillment hold & publication scopes note:** Shopify's `fulfillmentOrderHold` and `fulfillmentOrderReleaseHold` mutations check the write scope matching the location that owns each fulfillment order (merchant-managed dev stores need `write_merchant_managed_fulfillment_orders`; add `write_assigned_fulfillment_orders` and `write_third_party_fulfillment_orders` for app-assigned or 3PL locations). Likewise, `write_publications` is required whenever `shopify_publish_product` or `shopify_hide_product` targets a specific sales-channel `publication_id`.

5. Release the app version in the Dev Dashboard, then click **Install app** and select your Partners development store (`my-dev-store.myshopify.com`).
6. Open **Settings** for your app in the Shopify Dev Dashboard and copy these values into your password manager (never commit them to Git):
   - **Client ID** (`SHOPIFY_CLIENT_ID`) — paired with the Client Secret in Step 2 so `commerce-mcp` automatically exchanges and refreshes 24-hour Admin API access tokens.
   - **Client secret** (`SHOPIFY_CLIENT_SECRET`, `shpss_...`) — sealed into the `commerce-mcp` encrypted vault in Step 2. This secret also signs app-registered webhooks via `X-Shopify-Hmac-Sha256` (if you create webhooks manually inside Shopify Admin under **Settings -> Notifications -> Webhooks**, use the signing secret displayed on that page for `ARCHWAY_FLOWS_WH_SHOPIFY` in Step 3).

---

## Step 2: Configure `commerce-mcp` in Live Mode with an Encrypted Vault

Archway Flows enforces a strict **credential ownership boundary**: third-party API tokens and OAuth secrets never enter Flows PostgreSQL. Instead, `flows-worker` calls the `commerce-mcp` sidecar (port `127.0.0.1:4105`), which holds credentials in memory after decrypting an AES-256-GCM vault file at startup.

### Why client-credentials auto-refresh matters for 48-hour+ durable waits

Shopify Dev Dashboard apps using the Client Credentials Grant issue **24-hour** Admin API access tokens (`POST https://<shop>/admin/oauth/access_token`). If you pasted a single short-lived token into a static environment variable, a 48-hour Temporal `wait` would resume to `401 Unauthorized` when its post-wait `refresh_entity` (`shopify_get_order`) call fired.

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

1. Generate a 32-byte hex master key (`COMMERCE_MCP_MASTER_KEY`, kept separate from the vault file):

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

> **Alternative for agencies / external client stores (OAuth offline tokens):** If the store is outside your Shopify organization (or already uses an offline OAuth Admin API token `shpat_...`), seal `"SHOPIFY_ACCESS_TOKEN": "shpat_..."` (plus an optional `"secrets"` entry for `"connect:store-primary/shopify.access_token"` scoped to `"allowedHosts": ["my-dev-store.myshopify.com"]`) instead of `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`.

3. From the **repository root**, seal the JSON into a mode-`0600` AES-256-GCM vault (`./vault.enc.json`, AAD `archway.commerce-mcp.credentials.v1`), verify it without printing plaintext, and delete the temporary plaintext file immediately. Running `node packages/commerce-mcp/dist/seal-cli.js` from the repository root writes `./vault.enc.json` directly into the exact directory mounted by `compose.override.yml` below:

```sh
node packages/commerce-mcp/dist/seal-cli.js \
  --in /tmp/commerce-creds.json \
  --out ./vault.enc.json

node packages/commerce-mcp/dist/seal-cli.js \
  --verify ./vault.enc.json

rm -f /tmp/commerce-creds.json
```

If `@archwayai/flows-commerce-mcp` is installed on `PATH`, the same binary is available directly as `archway-commerce-mcp-seal --in /tmp/commerce-creds.json --out ./vault.enc.json`.

Expected output:

```json
{"ok":true,"file":"./vault.enc.json","kdf":"raw","envKeys":4,"secrets":0}
```

4. Add live mode and the master key to `.env` (keep `vault.enc.json` out of Git):

```env
COMMERCE_MCP_MODE=live
COMMERCE_MCP_DEMO_MODE=0
COMMERCE_MCP_CREDENTIALS_FILE=/run/secrets/vault.enc.json
COMMERCE_MCP_MASTER_KEY=<paste-your-64-hex-master-key>
```

5. Create `compose.override.yml` in the repository root to bind-mount `./vault.enc.json` read-only into `commerce-mcp` (this keeps the encrypted vault outside the container image and outside Flows Postgres):

```yaml
# compose.override.yml
services:
  commerce-mcp:
    volumes:
      - ./vault.enc.json:/run/secrets/vault.enc.json:ro
    environment:
      COMMERCE_MCP_MODE: live
      COMMERCE_MCP_DEMO_MODE: "0"
      COMMERCE_MCP_CREDENTIALS_FILE: /run/secrets/vault.enc.json
      COMMERCE_MCP_MASTER_KEY: "${COMMERCE_MCP_MASTER_KEY:?Set COMMERCE_MCP_MASTER_KEY in .env}"
```

6. Reload `commerce-mcp` with `compose.override.yml` and confirm `/healthz` reports `"mode": "live"` and `"shopify"` in `configuredProviders`:

```sh
docker compose --env-file .env -f compose.quickstart.yml -f compose.override.yml up -d commerce-mcp
curl -fsS http://127.0.0.1:4105/healthz
```

Confirm Flows API discovers the **26 live Shopify Admin `2026-10` tools** and their SHA-256 schema hashes. In `COMMERCE_MCP_MODE=live`, `commerce-mcp` **only advertises configured providers** — with a Shopify-only vault you will see 26 live Shopify tools rather than all 60 built-in tools across 12 providers (additional ecosystem providers appear automatically once you seal their credentials into `./vault.enc.json`; all 60 built-in tools are advertised when all 12 providers are configured or in `demo` mode):

```sh
set -a && . ./.env && set +a
node packages/cli/dist/index.js discover-tools store-primary \
  --refresh \
  --api http://127.0.0.1:4101 \
  --token "$ARCHWAY_FLOWS_TOKEN"
```

---

## Step 3: First Live Workflow — 1-Store, 1-Test-Order VIP Tag Tutorial

Start with **`examples/standalone/shopify-webhook-vip-order-tag.flow.json`** (`shopify-webhook-vip-order-tag`). It requires **only your 1 Shopify development store** — zero Slack, Klaviyo, or Gorgias credentials. When a paid order webhook arrives (`orders/paid`), it fetches the order via `shopify_get_order`, evaluates its total spend, and writes an order tag via `shopify_add_order_tag`:

- **`spend-platinum`** for paid orders **`>= $500.00`** (`total_cents >= 50000`)
- **`spend-gold`** for paid orders **`>= $200.00`** (`total_cents >= 20000`)
- **`spend-standard`** for paid orders under `$200.00`

Order currency minor-unit conversion in `commerce-mcp` uses the canonical **166 active ISO-4217 Table A.1 decimal codes** (for example `0` decimal places for `JPY`, `2` for `USD`, `3` for `KWD`), excluding retired historical codes such as `BGN`, `ANG`, `HRK`, `SLL`, and `ZWL`.

*(Want a custom VIP tag name such as `vip-high-value`? Copy `examples/standalone/shopify-webhook-vip-order-tag.flow.json`, edit `"tag": "spend-platinum"` in `tag_platinum` to `"tag": "vip-high-value"`, and apply your copy instead.)*

### 1. Configure the token-bound Shopify webhook signing secret (`ARCHWAY_FLOWS_WH_*`)

`flows-api` verifies every inbound signed provider webhook using **token-bound secret references**, with no global unnamed webhook signing env var for provider triggers. Each minted webhook token binds to an explicit secret reference via `mint-token --kind webhook --secret-ref env:ARCHWAY_FLOWS_WH_...` (validated against `^ARCHWAY_FLOWS_WH_[A-Z0-9_]{1,64}$`), so multiple stores or providers can each use their own signing secret without any secret entering Postgres.

- **Shopify** (`provider: "shopify"`, for example `--secret-ref env:ARCHWAY_FLOWS_WH_SHOPIFY`): verifies constant-time base64 HMAC-SHA256 (`X-Shopify-Hmac-Sha256`) over raw request bytes and deduplicates retries via `X-Shopify-Webhook-Id`.
- **Loop Returns** (`provider: "loop_returns"`, for example `--secret-ref env:ARCHWAY_FLOWS_WH_LOOP_RETURNS`): verifies constant-time HMAC-SHA256 (`X-Loop-Signature`) over raw request bytes. `examples/standalone/shopify-loop-return-triage.flow.json` ships with a native `provider: "loop_returns"` webhook trigger configured out of the box.
- **Recharge** (`provider: "recharge"`, for example `--secret-ref env:ARCHWAY_FLOWS_WH_RECHARGE`): supports both Recharge's recommended timestamp-bound V2 signature (`X-Recharge-Webhook-Signature: t=<epoch>,v1=<hex>` paired with `X-Recharge-Webhook-Timestamp`, computed via `HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")`) and Recharge's legacy header (`X-Recharge-Hmac-Sha256`, computed via `SHA-256(clientSecret + rawBody)`). `examples/standalone/shopify-recharge-failed-charge-recovery.flow.json` ships with a native `provider: "recharge"` webhook trigger configured out of the box.
- **Missing delivery ID header fallback:** When a Loop Returns or Recharge delivery arrives without a delivery ID header, `flows-api` falls back to a verified event+payload digest rather than colliding on mutable return or charge IDs.

Add your Shopify webhook signing secret to `.env` under a descriptive `ARCHWAY_FLOWS_WH_*` variable (for example `ARCHWAY_FLOWS_WH_SHOPIFY`) and restart `flows-api`:

```env
ARCHWAY_FLOWS_WH_SHOPIFY=<your-shopify-webhook-signing-secret>
```

```sh
docker compose --env-file .env -f compose.quickstart.yml -f compose.override.yml up -d flows-api
```

### 2. Validate and zero-write dry-run the VIP tagging recipe locally

Run both checks locally — `examples/standalone/shopify-webhook-vip-order-tag.flow.json` ships with built-in `pinData` for a `$610.00` `orders/paid` order and makes zero external API calls:

```sh
node packages/cli/dist/index.js validate \
  examples/standalone/shopify-webhook-vip-order-tag.flow.json

node packages/cli/dist/index.js test \
  examples/standalone/shopify-webhook-vip-order-tag.flow.json \
  --dry-run
```

Confirm `"ok": true`, `"simulatedDecisionPathVerified": true` (canonical field; `"businessOutcomeVerified"` is a deprecated compatibility alias), `"liveProviderVerified": false`, `"externalCallsExecuted": 0`, and that the dry-run takes the `platinum` -> `tag_platinum` branch. All 32 repository examples (`10` standalone + `18` estate templates + `3` extension starters + `1` root `examples/commerce-order-review.flow.json`) verify cleanly under `test --strict` (`simulatedDecisionPathVerified: true`, `liveProviderVerified: false`). To dry-run with a custom order payload instead of static step `pinData` (for example, a `$10.00` order with a 64-bit Shopify ID preserved losslessly), pass `--input` with `--ignore-pins` (and add `--strict` in CI to verify the **simulated decision path** — exiting `1` whenever `simulatedDecisionPathVerified` is `false` due to unpinned lookups listed in `requiredFixtures` or shadowed `pinWarnings`, still with zero live provider writes and `"liveProviderVerified": false`):

```sh
node packages/cli/dist/index.js test \
  examples/standalone/shopify-webhook-vip-order-tag.flow.json \
  --input '{"payload":{"id":9007199254740993,"total_price":"10.00"}}' \
  --ignore-pins \
  --dry-run
```

### 3. Plan, apply live, and mint the HMAC-bound webhook ingress token

```sh
set -a && . ./.env && set +a

node packages/cli/dist/index.js plan \
  examples/standalone/shopify-webhook-vip-order-tag.flow.json \
  --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"

node packages/cli/dist/index.js apply \
  examples/standalone/shopify-webhook-vip-order-tag.flow.json \
  --live --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"

node packages/cli/dist/index.js mint-token shopify-webhook-vip-order-tag \
  --kind webhook \
  --secret-ref env:ARCHWAY_FLOWS_WH_SHOPIFY \
  --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"
```

The `mint-token` command returns a unique token (`flw_...`) and path:

```json
{
  "ok": true,
  "token": "flw_...",
  "ingress_path": "/v1/ingress/webhooks/flw_..."
}
```

### 4. Verify HMAC rejection and acceptance locally

Before sending traffic from Shopify, prove that an invalid signature fails closed with HTTP `401` and a validly signed payload is accepted (and deduplicated on retry):

```sh
set -a && . ./.env && set +a
WEBHOOK_TOKEN="flw_replace_with_minted_token"
BODY='{"id":820982911946154500,"name":"#1042","total_price":"610.00","currency":"USD","financial_status":"paid","email":"buyer@example.com"}'
SIG="$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$ARCHWAY_FLOWS_WH_SHOPIFY" -binary | openssl base64)"

# 1. Invalid signature must fail closed with HTTP 401
curl -i -sS -X POST "http://127.0.0.1:4101/v1/ingress/webhooks/${WEBHOOK_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "X-Shopify-Topic: orders/paid" \
  -H "X-Shopify-Webhook-Id: test-deliv-001" \
  -H "X-Shopify-Hmac-Sha256: AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" \
  --data-raw "$BODY"

# 2. Valid signature succeeds (re-sending with the same X-Shopify-Webhook-Id deduplicates cleanly)
curl -fsS -X POST "http://127.0.0.1:4101/v1/ingress/webhooks/${WEBHOOK_TOKEN}" \
  -H "Content-Type: application/json" \
  -H "X-Shopify-Topic: orders/paid" \
  -H "X-Shopify-Webhook-Id: test-deliv-001" \
  -H "X-Shopify-Hmac-Sha256: ${SIG}" \
  --data-raw "$BODY"
```

When `trigger.provider` is `"shopify"`, `flows-api` validates `X-Shopify-Hmac-Sha256` and delivers this exact normalized trigger envelope to the workflow as `trigger`:

```json
{
  "provider": "shopify",
  "eventType": "orders/paid",
  "deliveryId": "b54557e4-bdd9-4b37-8a5f-bf7d70bcd043",
  "verified": true,
  "receivedAt": "2026-10-15T18:42:10.000Z",
  "payload": {
    "id": 820982911946154500,
    "admin_graphql_api_id": "gid://shopify/Order/820982911946154500",
    "name": "#1042",
    "total_price": "610.00",
    "currency": "USD",
    "financial_status": "paid",
    "fulfillment_status": null,
    "email": "buyer@example.com",
    "customer": { "id": 115310627314723950 }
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
| `payload` | Parsed raw Shopify webhook JSON body | Access order fields via `trigger.payload.id`, `trigger.payload.admin_graphql_api_id`, `trigger.payload.name`, `trigger.payload.total_price` |

### 5. Register the `orders/paid` webhook and place 1 live test order

1. Expose `http://127.0.0.1:4101` over HTTPS with your tunnel (for example, `cloudflared tunnel --url http://127.0.0.1:4101`).
2. In your Shopify dev store Admin, open **Settings -> Notifications -> Webhooks -> Create webhook**, select **Order payment** (`orders/paid`), set URL to `https://<your-tunnel-host>/v1/ingress/webhooks/flw_...`, Format **JSON**, API version **`2026-10`**, and save.
3. In Shopify Admin, place **1 paid test order over `$500.00`** (for example, **Orders -> Create order**, add a `$610.00` custom item, and click **Collect payment -> Mark as paid** — or check out on the dev storefront using Shopify's Bogus Gateway).
4. Inspect the live Temporal run from the CLI (or **Flows Studio (`http://127.0.0.1:4102`) -> Runs**):

```sh
set -a && . ./.env && set +a
node packages/cli/dist/index.js runs \
  --flow shopify-webhook-vip-order-tag --limit 5 \
  --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"

node packages/cli/dist/index.js watch <run-id> \
  --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"
```

5. **Success criterion:** Reload your test order in **Shopify Admin -> Orders**, check the **Tags** panel on the right, and confirm the **`spend-platinum`** tag (or your custom `vip-high-value` tag if you customized `tag_platinum`) landed automatically on the order — with every step (`extract_order` -> `get_order` -> `spend_tier` -> `tag_platinum`) showing `succeeded` and SHA-256 input/output digests in Flows Studio.

---

## Step 4: Import Your Own `.flow` Export and Dry-Run with Provenance

Once your first live Shopify workflow is verified, import any existing Shopify Flow automation safely before activating it.

### 1. Export and import your Shopify Flow workflow

In Shopify Flow, open any workflow and choose **More actions -> Export -> Download `.flow`**. Convert it with `import-shopify-flow` (or upload it in Flows Studio via **Import -> Shopify Flow (.flow)**):

```sh
node packages/cli/dist/index.js import-shopify-flow high-value-order-followup.flow \
  --slug high-value-order-followup \
  --profile store-primary \
  --timezone America/New_York \
  --out high-value-order-followup.flow.json
```

If you want to pin tool `schemaHash` values directly against your live `commerce-mcp` server instead of the bundled Top-25 catalog, save `discover-tools` output to `tools.json` and pass `--descriptors tools.json`.

### 2. Inspect the Migration Assessment report

Run the importer with `--json` (without `--out`) to review the full Migration Assessment report before deploying:

```sh
node packages/cli/dist/index.js import-shopify-flow high-value-order-followup.flow \
  --slug high-value-order-followup \
  --profile store-primary \
  --json
```

Check these fields in `report`:

- `mappedNodes` vs `fallbackNodes` vs `totalSourceNodes` — confirm every critical Shopify action mapped to a pinned `connect_tool` or `query` rather than a fallback `noop` placeholder.
- `translatedExpressions` — number of Shopify Liquid expressions/filters compiled into `$expr` or QuickJS-NG `code` steps.
- `strippedCredentials` — confirms embedded secrets were stripped (the importer fails closed if `scanRawSecrets` detects any raw secret).
- `warnings` — look for:
  - `SHOPIFY_TRIGGER_APPROXIMATION` warnings on any of the 6 derived triggers (`order_risk_analyzed`, `order_ready_to_fulfill`, `order_transaction_created`, `product_status_updated`, `fulfillment_event_created`, `inventory_item_created`), which require an explicit guard condition before activation (see [Migrating from Shopify Flow](MIGRATING-FROM-SHOPIFY-FLOW.md)).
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

node packages/cli/dist/index.js validate high-value-order-followup.flow.json
node packages/cli/dist/index.js test high-value-order-followup.flow.json \
  --input sample-order-paid.json \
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

Every step is explicitly classified as `executed` (pure kernel/transform/branch or JavaScript `code` evaluated inside a bounded isolated `node:vm` sandbox), `simulated` (synthetic dry-run output), `pinned` (user `pinData`), `suppressed` (external write, HTTP write, or approval skipped in dry-run), or `skipped` (`draft` mode or unreached branch), and `externalCallsExecuted` is always `0`. Any branch that reads from a `simulated` or `suppressed` step (such as `is_unfulfilled` after an unpinned `refresh_order`) is explicitly flagged in `provenance.inconclusive` so you can pin realistic mock data before relying on its path. Whenever `provenance.inconclusive` is non-empty (or static `pinData` shadows custom `--input`), top-level `simulatedDecisionPathVerified` (canonical field; `businessOutcomeVerified` is a deprecated compatibility alias) is `false` and `--strict` exits `1`; `liveProviderVerified` is always `false` in `test` output because dry-runs verify the simulated decision path rather than live provider writes.

---

## Step 5: Test a Temporal Worker Restart Mid-48h-Wait Safely

Unlike an in-memory scheduler, `flows-worker` delegates every `wait` timer to Temporal and pins every run to an immutable `flow_version_id` in PostgreSQL 18. You can prove crash/deploy survival in under two minutes:

1. **Trigger a run that enters a `wait` step.** Use your imported 48-hour (`durationSec: 172800`) workflow — or temporarily test a copy with `durationSec: 90` first if you want to watch the timer complete in real time, then repeat with `172800`.
2. **Confirm the run is durably waiting.**
   - Open Temporal UI at `http://127.0.0.1:8233`, click the running workflow (`org_demo:<slug>:webhook:...`), and confirm `TimerStarted` is recorded in its event history.
   - Confirm `node packages/cli/dist/index.js runs --flow <slug> --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"` reports the run in `waiting` state and records its pinned `flow_version_id`.
3. **Hard-restart `flows-worker` mid-wait:**
   - Docker quickstart:
     ```sh
     docker compose --env-file .env -f compose.quickstart.yml -f compose.override.yml kill flows-worker
     docker compose --env-file .env -f compose.quickstart.yml -f compose.override.yml up -d flows-worker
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

2. **Deploy and trigger the standalone approval-gated Shopify recipe** (`examples/standalone/shopify-webhook-high-value-hold-slack.flow.json`, slug `shopify-webhook-high-value-hold-slack`), which executes directly against bundled `commerce-mcp` tools (`shopify_get_order`, `shopify_hold_fulfillment_order`, `shopify_add_order_tag`, and `slack_post_message`; add `SLACK_BOT_TOKEN` to your vault when running the Slack notification step live):

```sh
set -a && . ./.env && set +a
node packages/cli/dist/index.js apply \
  examples/standalone/shopify-webhook-high-value-hold-slack.flow.json \
  --live --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"

node packages/cli/dist/index.js mint-token shopify-webhook-high-value-hold-slack \
  --kind webhook \
  --secret-ref env:ARCHWAY_FLOWS_WH_SHOPIFY \
  --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"
```

> **Standalone OSS vs paired Archway Estate templates:** `examples/standalone/` contains standalone OSS templates executable directly with the bundled `commerce-mcp` sidecar (`shopify_*`, `slack_*`, `klaviyo_*`, `gorgias_*`, etc.). `examples/templates/` contains paired Archway Estate templates (using `commerce_*`, `crm_*`, `helpdesk_*`, and other estate tools) documented in [Standalone and paired deployments](ESTATE-COMPATIBILITY.md).

3. **List runs waiting for approval** via the CLI or Flows Studio (`http://127.0.0.1:4102`):

```sh
node packages/cli/dist/index.js approvals \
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

- Explore all 10 standalone OSS merchant workflows in `examples/standalone/` (see `examples/standalone/README.md` for required providers and scopes):
  - `examples/standalone/shopify-webhook-vip-order-tag.flow.json` (1-store VIP spend-tier order tagging)
  - `examples/standalone/shopify-webhook-high-value-hold-slack.flow.json` (approval-gated multi-location fulfillment hold + Slack alert)
  - `examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json` (48h durable wait + post-wait `refresh_entity` + Slack alert + metafield)
  - `examples/standalone/shopify-webhook-low-inventory-restock.flow.json` (paginated multi-location low-inventory alert)
  - `examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json` (approval-gated payment capture, Shopify only)
  - Plus 5 ecosystem workflows: Klaviyo VIP sync, Gorgias cancel triage, `examples/standalone/shopify-loop-return-triage.flow.json` (native `provider: "loop_returns"` webhook trigger configured out of the box, verifying `X-Loop-Signature` HMAC-SHA256 via `env:ARCHWAY_FLOWS_WH_*`), `examples/standalone/shopify-recharge-failed-charge-recovery.flow.json` (native `provider: "recharge"` webhook trigger configured out of the box, supporting Recharge's recommended V2 timestamp-bound `X-Recharge-Webhook-Signature: t=<epoch>,v1=<hex>` + `X-Recharge-Webhook-Timestamp` via `HMAC-SHA256(clientSecret, "<timestamp>.<rawBody>")` and legacy `X-Recharge-Hmac-Sha256` via `SHA-256(clientSecret + rawBody)` with `env:ARCHWAY_FLOWS_WH_*`), and Resend VIP thank-you email. Missing delivery headers on Loop Returns and Recharge webhooks fall back to verified event+payload digests rather than colliding on mutable return or charge IDs.
- All 32 repository examples (`10` standalone + `18` estate templates + `3` extension starters + `1` root `examples/commerce-order-review.flow.json`) verify cleanly under `node packages/cli/dist/index.js test <file> --strict` (`simulatedDecisionPathVerified: true`, `liveProviderVerified: false`). To reproduce **Developer preview mock-backed multi-process verification**, run `node scripts/e2e-standalone-stack.mjs` (and the 10-workflow Node harness). Those runs exercise real `commerce-mcp`, `flows-api`, and optional Temporal Rust worker processes (`demo` vs Shopify-only live discovery and `10/10` standalone `connect-tool-digest/v1` parity) against controlled loopback mock provider servers, which is distinct from live external vendor store qualification on your Shopify Partners development store and provider sandboxes.
- Deploying alongside Archway Connect and estate modules? Review the 18 paired Archway Estate templates in `examples/templates/` and [Standalone and paired deployments](ESTATE-COMPATIBILITY.md).
- Read [Migrating from Shopify Flow](MIGRATING-FROM-SHOPIFY-FLOW.md) for the complete 27 exact vs 6 derived trigger mapping, Liquid filter, loop, and action reference.
- Set up automated backups and rehearse disaster recovery using the [Backup and Restore Runbook](BACKUP-AND-RESTORE.md).
- Need a provider beyond the 12 bundled commerce connectors? Follow the [Connector Authoring Guide](CONNECTOR-AUTHORING.md).
