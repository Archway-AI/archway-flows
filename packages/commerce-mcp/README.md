# `@archwayai/flows-commerce-mcp`

Standalone, Apache-2.0 commerce MCP connector sidecar for self-hosted [Archway Flows](../../README.md).

It implements the Archway Connect wire contract (`POST /api/mcp` JSON-RPC 2.0 Streamable HTTP + `POST /api/credentials/resolve` host-bound secret broker) so self-hosters can execute real commerce workflows immediately and later swap to full Archway Connect (`Archway-AI/mcp-server`) by changing only `ARCHWAY_CONNECT_URL` and `ARCHWAY_CONNECT_TOKEN`.

## Credential Ownership Boundary

All third-party API tokens, OAuth bearer tokens, and host-bound `$secretRef` values live strictly inside this independent sidecar process — **never** in Archway Flows PostgreSQL or Flow JSON definitions.

## Built-In Providers (12 Providers, 60 Tools)

Every built-in tool descriptor (`name`, `inputSchema`, `outputSchema`, `annotations`, and `connect-tool-digest/v1` `schemaHash`) is loaded directly from `TOP25_CONNECTOR_PACK` in `@archwayai/flows-extensions`. See [docs/COMPATIBILITY-MATRIX.md](../../docs/COMPATIBILITY-MATRIX.md) for the generated tool-by-tool status matrix across all 25 catalog connectors.

| Provider | Tools | Required Environment Variables | Optional Overrides |
| --- | --- | --- | --- |
| **Shopify** | 26 (`shopify_*`) | `SHOPIFY_SHOP_DOMAIN` (or `SHOPIFY_STORE_DOMAIN`) plus either `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` (2026 Dev Dashboard OAuth client-credentials with automatic 24-hour token refresh) OR static `SHOPIFY_ACCESS_TOKEN` (or `SHOPIFY_ADMIN_ACCESS_TOKEN`) | `SHOPIFY_API_VERSION` (default `2026-10`), `SHOPIFY_API_BASE_URL` |
| **HubSpot** | 6 (`hubspot_get_contact`, `hubspot_search_contacts`, `hubspot_list_deals`, `hubspot_upsert_deal`, `hubspot_log_note`, `hubspot_associate_records`) | `HUBSPOT_ACCESS_TOKEN` | `HUBSPOT_API_BASE_URL` (default `https://api.hubapi.com`) |
| **Zendesk** | 5 (`zendesk_*`) | `ZENDESK_SUBDOMAIN`, `ZENDESK_EMAIL`, `ZENDESK_API_TOKEN` | `ZENDESK_API_BASE_URL` |
| **Stripe** | 4 (`stripe_*`) | `STRIPE_SECRET_KEY` | `STRIPE_API_BASE_URL` (default `https://api.stripe.com`) |
| **Gorgias** | 4 (`gorgias_*`) | `GORGIAS_DOMAIN`, `GORGIAS_EMAIL`, `GORGIAS_API_KEY` | `GORGIAS_API_BASE_URL` |
| **Klaviyo** | 3 (`klaviyo_*`) | `KLAVIYO_API_KEY` | `KLAVIYO_API_REVISION` (default `2024-10-15`), `KLAVIYO_API_BASE_URL` |
| **Slack** | 2 (`slack_*`) | `SLACK_BOT_TOKEN` | `SLACK_API_BASE_URL` (default `https://slack.com/api`) |
| **Resend** | 2 (`resend_*`) | `RESEND_API_KEY` | `RESEND_API_BASE_URL` (default `https://api.resend.com`) |
| **Google Sheets** | 2 (`google_sheets_read_range`, `google_sheets_append_row`) | `GOOGLE_SHEETS_ACCESS_TOKEN` | `GOOGLE_SHEETS_API_BASE_URL` (default `https://sheets.googleapis.com`) |
| **ShipStation** | 2 (`shipstation_get_shipment`, `shipstation_list_awaiting_shipments`) | `SHIPSTATION_API_KEY`, `SHIPSTATION_API_SECRET` | `SHIPSTATION_API_BASE_URL` (default `https://ssapi.shipstation.com`) |
| **Recharge** | 2 (`recharge_get_subscription`, `recharge_skip_charge`) | `RECHARGE_API_TOKEN` | `RECHARGE_API_VERSION` (default `2021-11`), `RECHARGE_API_BASE_URL` |
| **Loop Returns** | 2 (`loop_returns_get_return`, `loop_returns_approve_return`) | `LOOP_RETURNS_API_KEY` | `LOOP_RETURNS_API_BASE_URL` (default `https://api.loopreturns.com/api/v1`) |
| **OpenAPI Packs** | Dynamic | `COMMERCE_MCP_OPENAPI_PACKS` (comma-separated pack JSON paths) | `COMMERCE_MCP_OPENAPI_AUTH_JSON` |

### Strict Demo Mode vs Live Production Mode & Honest Tool Discovery

- `COMMERCE_MCP_MODE=live` (default when unset and `COMMERCE_MCP_DEMO_MODE` is not `1`, or automatically activated whenever ANY live provider credential is configured):
  - Never falls back to demo fixtures.
  - `tools/list` advertises **only** tools belonging to actually configured providers (plus loaded OpenAPI packs) so Studio/API discovery never exposes unconfigured tools that immediately fail.
  - Direct `tools/call` requests for an unconfigured built-in tool still fail closed with `PROVIDER_UNCONFIGURED` (`status: 503`, MCP `isError: true`).
- `COMMERCE_MCP_MODE=demo` (or legacy `COMMERCE_MCP_DEMO_MODE=1` when NO live provider credentials are configured): Pure demo mode. `tools/list` advertises all 60 built-in tools, all tool calls execute deterministic, `outputSchema`-valid fixtures (never mixed half-live / half-simulated), attach `_meta: { simulated: true, mode: 'demo' }` to MCP tool responses, and set the `x-archway-commerce-mode: demo` HTTP response header.

### Shopify 2026 Dev Dashboard OAuth Client-Credentials Auto-Refresh

Shopify deprecated legacy custom apps on January 1, 2026; Dev Dashboard client-credentials tokens expire every 24 hours. Configure `SHOPIFY_SHOP_DOMAIN` + `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` (via env vars or the AES-256-GCM credentials vault below) and `commerce-mcp` automatically exchanges `POST https://<shopDomain>/admin/oauth/access_token` (`grant_type=client_credentials`), caches the token in memory with a 5-minute proactive refresh buffer, deduplicates concurrent refreshes, and retries once on `401 Unauthorized` without logging or exposing secrets. Static `SHOPIFY_ACCESS_TOKEN` / `SHOPIFY_ADMIN_ACCESS_TOKEN` remains supported for existing installations.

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
