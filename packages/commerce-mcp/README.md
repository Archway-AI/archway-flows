# `@archwayai/flows-commerce-mcp`

Standalone, Apache-2.0 commerce MCP connector sidecar for self-hosted [Archway Flows](../../README.md).

It implements the Archway Connect wire contract (`POST /api/mcp` JSON-RPC 2.0 Streamable HTTP + `POST /api/credentials/resolve` host-bound secret broker) so self-hosters can execute real commerce workflows immediately and later swap to full Archway Connect (`Archway-AI/mcp-server`) by changing only `ARCHWAY_CONNECT_URL` and `ARCHWAY_CONNECT_TOKEN`.

## Credential Ownership Boundary

All third-party API tokens, OAuth bearer tokens, and host-bound `$secretRef` values live strictly inside this independent sidecar process — **never** in Archway Flows PostgreSQL or Flow JSON definitions.

## Built-In Providers (25 Providers, 88 Tools)

Every built-in tool descriptor (`name`, `inputSchema`, `outputSchema`, `annotations`, and `connect-tool-digest/v1` `schemaHash`) is loaded directly from `TOP25_CONNECTOR_PACK` in `@archwayai/flows-extensions` — covering **100% (88/88)** of curated Top-25 tools with zero catalog-only stubs. See [docs/COMPATIBILITY-MATRIX.md](../../docs/COMPATIBILITY-MATRIX.md) for the generated tool-by-tool status matrix across all 25 providers.

| Provider | Tools | Required Environment Variables | Optional Overrides |
| --- | --- | --- | --- |
| **Shopify** | 26 (`shopify_*`) | `SHOPIFY_SHOP_DOMAIN` (or `SHOPIFY_STORE_DOMAIN`) plus either `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` (2026 Dev Dashboard OAuth client-credentials with automatic 24-hour token refresh) OR static `SHOPIFY_ACCESS_TOKEN` (or `SHOPIFY_ADMIN_ACCESS_TOKEN`) | `SHOPIFY_API_VERSION` (default `2026-10`), `SHOPIFY_API_BASE_URL` |
| **HubSpot** | 6 (`hubspot_*`) | `HUBSPOT_ACCESS_TOKEN` | `HUBSPOT_API_BASE_URL` (default `https://api.hubapi.com`) |
| **Salesforce** | 6 (`salesforce_*`) | `SALESFORCE_INSTANCE_URL`, `SALESFORCE_ACCESS_TOKEN` | `SALESFORCE_API_VERSION` (default `v61.0`), `SALESFORCE_CASE_EXTERNAL_ID_FIELD`, `SALESFORCE_ACTIVITY_EXTERNAL_ID_FIELD` |
| **Zendesk** | 5 (`zendesk_*`) | `ZENDESK_SUBDOMAIN`, `ZENDESK_EMAIL`, `ZENDESK_API_TOKEN` | `ZENDESK_API_BASE_URL` |
| **Stripe** | 4 (`stripe_*`) | `STRIPE_SECRET_KEY` | `STRIPE_API_BASE_URL` (default `https://api.stripe.com`) |
| **Gorgias** | 4 (`gorgias_*`) | `GORGIAS_DOMAIN`, `GORGIAS_EMAIL`, `GORGIAS_API_KEY` | `GORGIAS_API_BASE_URL` |
| **Klaviyo** | 3 (`klaviyo_*`) | `KLAVIYO_API_KEY` | `KLAVIYO_API_REVISION` (default `2026-07-15`), `KLAVIYO_API_BASE_URL` |
| **Slack** | 2 (`slack_*`) | `SLACK_BOT_TOKEN` | `SLACK_API_BASE_URL` (default `https://slack.com/api`) |
| **Resend** | 2 (`resend_*`) | `RESEND_API_KEY` | `RESEND_API_BASE_URL` (default `https://api.resend.com`) |
| **Postmark** | 2 (`postmark_*`) | `POSTMARK_SERVER_TOKEN` | `POSTMARK_API_BASE_URL` (default `https://api.postmarkapp.com`) |
| **Linear** | 2 (`linear_*`) | `LINEAR_API_KEY` (or `LINEAR_ACCESS_TOKEN`) | `LINEAR_API_BASE_URL` (default `https://api.linear.app/graphql`) |
| **GitHub** | 2 (`github_*`) | `GITHUB_TOKEN` (or `GITHUB_ACCESS_TOKEN`) | `GITHUB_API_BASE_URL` (default `https://api.github.com`) |
| **Google Sheets** | 2 (`google_sheets_*`) | `GOOGLE_SHEETS_ACCESS_TOKEN` | `GOOGLE_SHEETS_API_BASE_URL` (default `https://sheets.googleapis.com`) |
| **Airtable** | 2 (`airtable_*`) | `AIRTABLE_API_KEY` (or `AIRTABLE_ACCESS_TOKEN`) | `AIRTABLE_API_BASE_URL` (default `https://api.airtable.com`) |
| **Twilio** | 2 (`twilio_*`) | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` | `TWILIO_API_BASE_URL` (default `https://api.twilio.com`) |
| **Intercom** | 2 (`intercom_*`) | `INTERCOM_ACCESS_TOKEN` | `INTERCOM_ADMIN_ID`, `INTERCOM_API_VERSION` (default `2.11`), `INTERCOM_API_BASE_URL` |
| **Notion** | 2 (`notion_*`) | `NOTION_API_KEY` (or `NOTION_ACCESS_TOKEN`) | `NOTION_VERSION` (default `2022-06-28`), `NOTION_API_BASE_URL` |
| **Jira** | 2 (`jira_*`) | `JIRA_BASE_URL`, `JIRA_API_TOKEN` (or `JIRA_ACCESS_TOKEN`) | `JIRA_EMAIL` (enables HTTP Basic `email:token`; omit for Bearer) |
| **ShipStation** | 2 (`shipstation_*`) | `SHIPSTATION_API_KEY`, `SHIPSTATION_API_SECRET` | `SHIPSTATION_API_BASE_URL` (default `https://ssapi.shipstation.com`) |
| **Recharge** | 2 (`recharge_*`) | `RECHARGE_API_TOKEN` | `RECHARGE_API_VERSION` (default `2021-11`), `RECHARGE_API_BASE_URL` |
| **Loop Returns** | 2 (`loop_returns_*`) | `LOOP_RETURNS_API_KEY` | `LOOP_RETURNS_API_BASE_URL` (default `https://api.loopreturns.com/api/v1`) |
| **Attentive** | 2 (`attentive_*`) | `ATTENTIVE_API_KEY` | `ATTENTIVE_API_BASE_URL` (default `https://api.attentivemobile.com`) |
| **HTTP & Webhooks** | 2 (`http_webhook_*`) | Any of `HTTP_WEBHOOK_FEEDS_JSON`, `HTTP_WEBHOOK_FEED_BASE_URL`, `HTTP_WEBHOOK_DESTINATIONS_JSON`, `HTTP_WEBHOOK_DESTINATION_BASE_URL`, `HTTP_WEBHOOK_SIGNING_SECRET` (required for `http_webhook_post_signed`) | `HTTP_WEBHOOK_ALLOWED_HOSTS` (strict SSRF guard always blocks loopback, RFC1918, IPv6 ULA/link-local/mapped-IPv4, IMDS metadata, and non-HTTPS URLs) |
| **Postgres** | 1 (`postgres_query_readonly`) | `POSTGRES_READONLY_URL` | `POSTGRES_READONLY_VIEWS_JSON`, `POSTGRES_READONLY_ALLOWED_VIEWS`, `POSTGRES_READONLY_MAX_ROWS` (strictly enforces `BEGIN TRANSACTION READ ONLY` + `SET LOCAL statement_timeout` + pre-flight SELECT/WITH-only SQL validation) |
| **Segment** | 1 (`segment_track_event`) | `SEGMENT_WRITE_KEY` | `SEGMENT_API_BASE_URL` (default `https://api.segment.io`) |
| **OpenAPI Packs** | Dynamic | `COMMERCE_MCP_OPENAPI_PACKS` (comma-separated pack JSON paths) | `COMMERCE_MCP_OPENAPI_AUTH_JSON` |

### Strict Demo Mode vs Live Production Mode & Honest Tool Discovery

- `COMMERCE_MCP_MODE=live` (default when unset and `COMMERCE_MCP_DEMO_MODE` is not `1`, or automatically activated whenever ANY live provider credential is configured):
  - Never falls back to demo fixtures.
  - `tools/list` advertises **only** tools belonging to actually configured providers (plus loaded OpenAPI packs) so Studio/API discovery never exposes unconfigured tools that immediately fail.
  - Direct `tools/call` requests for an unconfigured built-in tool still fail closed with `PROVIDER_UNCONFIGURED` (`status: 503`, MCP `isError: true`).
- `COMMERCE_MCP_MODE=demo` (or legacy `COMMERCE_MCP_DEMO_MODE=1` when NO live provider credentials are configured): Pure demo mode. `tools/list` advertises all 88 built-in tools across all 25 providers, all tool calls execute deterministic, `outputSchema`-valid fixtures (never mixed half-live / half-simulated), attach `_meta: { simulated: true, mode: 'demo' }` to MCP tool responses, and set the `x-archway-commerce-mode: demo` HTTP response header.

### Side-Effect-Safe HTTP 429/502/503/504 Backoff & Shopify GraphQL `THROTTLED` Cost-Bucket Retry

- **Read-only / safe-to-retry HTTP transport (`boundedHttpFetch`):** `GET` and `HEAD` requests (and read-only `POST` queries explicitly marked `safeToRetry: true`) automatically retry HTTP `429` (parsing `Retry-After` delta-seconds and HTTP-date headers), `502`, `503`, `504`, and transient network resets with bounded exponential backoff + jitter strictly clamped within the remaining `ctx.timeoutMs` budget and aborted immediately on `ctx.signal`.
- **Zero duplicate writes on mutations:** Non-idempotent `POST`/`PATCH`/`PUT`/`DELETE` mutations NEVER retry ambiguous `500`/`502`/`503`/`504` or network failures unless the caller explicitly sets `safeToRetry: true`. When a `429` `Retry-After` exceeds the remaining timeout budget, the client fails fast with `UPSTREAM_RATE_LIMITED` (`status: 429`, `retryAfterMs`).
- **Shopify GraphQL `THROTTLED` cost-bucket retry:** Detects pre-execution Shopify GraphQL `errors[].extensions.code === 'THROTTLED'` responses, computes exact wait time from `extensions.cost.throttleStatus` (`(requestedQueryCost - currentlyAvailable) / restoreRate * 1000`), and retries up to 3 attempts within the remaining `ctx.timeoutMs` budget.

### Shopify 2026 Dev Dashboard OAuth Client-Credentials Auto-Refresh

Shopify deprecated legacy custom apps on January 1, 2026; Dev Dashboard client-credentials tokens expire every 24 hours. Configure `SHOPIFY_SHOP_DOMAIN` + `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` (via env vars or the AES-256-GCM credentials vault below) and `commerce-mcp` automatically exchanges `POST https://<shopDomain>/admin/oauth/access_token` (`grant_type=client_credentials`), caches the token in memory with a 5-minute proactive refresh buffer, deduplicates concurrent refreshes, and retries once on `401 Unauthorized` without logging or exposing secrets. Static `SHOPIFY_ACCESS_TOKEN` / `SHOPIFY_ADMIN_ACCESS_TOKEN` remains supported for existing installations.

## Operation-Level Idempotency & Retry Guarantees

Archway Flows and `@archwayai/flows-commerce-mcp` layer three distinct idempotency mechanisms depending on what the upstream provider supports:

| Mechanism | Scope & Behavior | Built-In Operations |
| --- | --- | --- |
| **Provider-native idempotency** | Deduplicated directly by the upstream API via set-semantics mutations, caller-supplied unique IDs, or forwarded `Idempotency-Key` HTTP headers. Survives sidecar restarts and multi-replica deployments. | **Shopify** (`shopify_add_order_tag`, `shopify_remove_order_tags`, `shopify_update_order_note`, `shopify_release_fulfillment_order_hold`, `shopify_add_customer_tags`, `shopify_remove_customer_tags`, `shopify_add_product_tags`, `shopify_remove_product_tags`, `shopify_set_metafield`, `shopify_archive_order`, `shopify_hide_product`, `shopify_publish_product`); **Stripe** (`stripe_create_refund` forwards `Idempotency-Key`); **Resend** (`resend_send_email` forwards `Idempotency-Key`); **Klaviyo** (`klaviyo_track_event` via `unique_id`/`event_id`, `klaviyo_add_profile_to_list`); **HubSpot** (`hubspot_upsert_deal` via `archway_external_id`, `hubspot_associate_records` `PUT`); **Zendesk** (`zendesk_update_ticket_tags`, `zendesk_add_ticket_tag` `PUT`); **Recharge** (`recharge_skip_charge` by `charge_id`); **OpenAPI packs** (forward `Idempotency-Key` on `non_idempotent` actions). |
| **In-process coalescing + bounded TTL cache** | Because Slack `chat.postMessage` has no native idempotency key, `slack_post_message` combines an **in-flight promise coalescing map** (`inFlightByKey`) with a bounded **1-hour / 2,000-entry TTL cache** keyed by `(orgId, profileSlug, Idempotency-Key)`. Two concurrent calls with the same key on the same sidecar coalesce into **one** upstream HTTP request; failed calls evict their in-flight entry in `finally` so retries proceed cleanly. `hubspot_log_note` likewise uses a 1-hour / 2,000-entry TTL cache keyed by `(orgId, profileSlug, external_id)`. *Note:* in-process caches do not survive process restarts or unsharded multi-replica deployments; rely on Temporal's single-attempt policy below or Archway Connect for cross-process deduplication. | `slack_post_message`, `hubspot_log_note` |
| **Temporal single-attempt policy (`max_attempts = 1`)** | In `crates/flows-worker`, any `non_idempotent` action (requiring a dynamic `$expr` `idempotencyKey`), warrant-governed `connect_tool`, or `agent` with `allowGovernedWrites: true` executes with Temporal `RetryPolicy::maximum_attempts(1)`. Flows never blindly auto-retries ambiguous network failures on non-idempotent mutations — preventing duplicate captures, holds, cancellations, tickets, or appended rows. Read-only queries (`sideEffects: "none"`) and naturally idempotent actions (`sideEffects: "idempotent"`) default to 3 attempts with exponential backoff. | `shopify_capture_payment`, `shopify_hold_fulfillment_order`, `shopify_cancel_order`, `shopify_create_draft_order`, `shopify_send_order_invoice`, `shopify_add_order_line_item`, `shopify_graphql_request`, `gorgias_create_ticket`, `gorgias_add_internal_note`, `zendesk_create_ticket`, `google_sheets_append_row`, `loop_returns_approve_return`, `slack_post_message`, `stripe_create_refund`, `resend_send_email` |

### Pagination Completeness (`shopify_get_inventory_data`)

`shopify_get_inventory_data` queries `inventoryLevels(first: 100)` with `pageInfo { hasNextPage endCursor }` and automatically paginates `inventoryItem(id: $id) { inventoryLevels(first: 100, after: $cursor) }` up to a bounded 20-page safety cap (2,000 locations per item) so `total_available` sums across all merchant locations. Every response includes `locations_complete: boolean` and `truncated: boolean` (`!locations_complete`) so downstream restock workflows can guard against truncated counts instead of firing false zero-stock alerts.

## Encrypted Local Credentials Vault (`AES-256-GCM`)

Operators who prefer not to keep plaintext provider tokens in `.env` can seal all provider tokens and `/api/credentials/resolve` secrets into an AES-256-GCM encrypted vault file using only Node's built-in `node:crypto` module.

### Envelope Format (v1)

```json
{
  "version": 1,
  "alg": "aes-256-gcm",
  "kdf": "raw | scrypt",
  "salt": "<base64 16B random salt, present when kdf=scrypt>",
  "iv": "<base64 12B random IV>",
  "tag": "<base64 16B GCM auth tag>",
  "ciphertext": "<base64 ciphertext>"
}
```

- Authenticated Associated Data (AAD): `archway.commerce-mcp.credentials.v1`
- Master key (`COMMERCE_MCP_MASTER_KEY`):
  - **64-char hex** (`openssl rand -hex 32`) or **32-byte base64** (`openssl rand -base64 32`) -> used directly (`kdf: "raw"`).
  - **Passphrase** -> 32-byte key derived via `scryptSync` (`N=16384, r=8, p=1`) with a per-file random 16-byte salt (`kdf: "scrypt"`).

### Plaintext Vault Input Shape

```json
{
  "SHOPIFY_SHOP_DOMAIN": "my-store.myshopify.com",
  "SHOPIFY_ADMIN_ACCESS_TOKEN": "shpat_...",
  "HUBSPOT_ACCESS_TOKEN": "pat-na1-...",
  "SHIPSTATION_API_KEY": "...",
  "SHIPSTATION_API_SECRET": "...",
  "secrets": {
    "connect:shopify/default": {
      "value": "shpat_...",
      "allowedHosts": ["my-store.myshopify.com"]
    },
    "logistics.lookup_authorization": {
      "profileSlug": "store-primary",
      "value": "Bearer ...",
      "allowedHosts": ["logistics.example.com"]
    }
  }
}
```

### Sealing and Verifying a Vault File

```sh
export COMMERCE_MCP_MASTER_KEY="$(openssl rand -hex 32)"
pnpm --filter @archwayai/flows-commerce-mcp run seal-credentials \
  --in ./secrets.plain.json \
  --out ./vault.enc.json

# Verify decryption without printing plaintext secrets:
pnpm --filter @archwayai/flows-commerce-mcp run seal-credentials \
  --verify ./vault.enc.json
```

`seal-credentials` writes the output file with mode `0600`. Delete `./secrets.plain.json` after sealing.

### Startup Resolution & Precedence

Configure the sidecar with:

```env
COMMERCE_MCP_CREDENTIALS_FILE=/run/secrets/commerce-mcp.vault.enc.json
COMMERCE_MCP_MASTER_KEY=<64-hex, 32-byte base64, or passphrase>
```

1. **Fail closed:** If `COMMERCE_MCP_CREDENTIALS_FILE` is set without `COMMERCE_MCP_MASTER_KEY`, or if the file cannot be read, has an invalid envelope, fails GCM authentication, or uses the wrong master key, startup fails immediately without leaking key material or plaintext.
2. **Precedence:** Explicit non-empty environment variables take precedence over values in the encrypted vault (so operators can override a single token temporarily without resealing). Empty env vars (`KEY=`) fall through to the vault.
3. **Host-bound broker secrets:** Entries under `secrets` are merged into `/api/credentials/resolve` behind explicit `COMMERCE_MCP_CREDENTIALS_JSON` entries and ahead of auto-derived provider defaults. Keys formatted as `connect:<profile>/<key>` resolve both by `(x-archway-connect-profile: <profile>, credentialKey: <key>)` and by the full literal key.

## HTTP Endpoints

- `GET /healthz` and `GET /health` — Unauthenticated liveness probes returning `mode`, `demoMode`, `configuredProviders`, `unconfiguredProviders`, `availableToolCount`, `catalogToolCount`, and `toolCount`.
- `POST /api/mcp` — Bearer-authenticated (`COMMERCE_MCP_TOKEN`) MCP JSON-RPC 2.0 endpoint (`initialize`, `ping`, `tools/list`, `tools/call`).
- `DELETE /api/mcp` — Bearer-authenticated session teardown (`204`).
- `POST /api/credentials/resolve` — Bearer-authenticated host-bound credential resolver enforcing `allowedHosts` per secret entry.
