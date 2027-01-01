# Connector Authoring Guide

Archway Flows executes third-party commerce integrations through the Apache-2.0 `packages/commerce-mcp` sidecar (or Archway Connect), keeping every third-party OAuth token and API key strictly outside Flows PostgreSQL.

You can add a new connector via two paths:

| Path | Best for | Code required | Shipping speed |
| --- | --- | --- | --- |
| **Path A: No-Code OpenAPI Pack** | Any REST/JSON API with an OpenAPI 3.0 or 3.1 spec and standard header auth (Bearer, API key) | **Zero TypeScript** — generate a pack JSON and set `COMMERCE_MCP_OPENAPI_PACKS` | ~5 minutes |
| **Path B: Native TypeScript Connector** | GraphQL APIs, async job polling, custom auth (Basic / HMAC), response reshaping, or bundled Top-25 catalog inclusion | TypeScript descriptor + handler + demo fixtures + unit/live-mock tests | PR to `packages/extensions` + `packages/commerce-mcp` |

---

## Architectural Non-Negotiables (Both Paths)

1. **Zero third-party credentials in Flows Postgres.** Store API keys and OAuth tokens exclusively in `commerce-mcp` (encrypted AES-256-GCM vault or sidecar env) or Archway Connect.
2. **Deterministic `schemaHash` pinning (`connect-tool-digest/v1`).** Every tool descriptor's canonical JSON digest (`computeToolDigest()`) is pinned in workflow definitions so unexpected upstream schema changes fail closed instead of silently mutating live orders.
3. **Honest `sideEffects` and MCP annotations.** Never mark a mutating or non-idempotent call as read-only or idempotent; Flows' publish validator uses these annotations to enforce `idempotencyKey` requirements and dry-run write suppression.
4. **Fail-closed network and path handling.** Never interpolate unvalidated arguments into URLs, never follow redirects blindly (`redirect: 'error'`), cap response bytes, and never fall back to demo fixtures in `live` mode.

---

## Path A: No-Code OpenAPI Pack (`COMMERCE_MCP_OPENAPI_PACKS`)

Any OpenAPI 3.0 or 3.1 YAML or JSON specification (up to 2 MiB and 200 operations) can be compiled into a deterministic, hash-pinned `archway.connect.openapi-pack.v1` file and loaded directly by `packages/commerce-mcp/src/connectors/openapi-runtime.ts`.

### 1. Generate the OpenAPI connector pack

Run `archway-flows import-openapi` against your spec:

```sh
archway-flows import-openapi ./specs/shipbob.yaml \
  --prefix shipbob \
  --slug shipbob-fulfillment \
  --auth api_key \
  --max-tools 50 \
  --out ./packs/shipbob.pack.json
```

`import-openapi` enforces fail-closed security rules at generation time:

- Rejects Swagger 2.0, remote/external `$ref` pointers, YAML anchors/aliases, and specs exceeding 2 MiB.
- Scans the spec with `scanRawSecrets` and refuses generation if an example or description contains a raw credential.
- Computes a deterministic `schemaHash` (`sha256:...`) for every tool and a `packDigest` for the whole pack.
- Produces an `archway.connect.openapi-pack.v1` JSON document matching `OpenApiConnectorPack` (`packages/extensions/src/connectors/openapi-pack.ts`):

```json
{
  "schema": "archway.connect.openapi-pack.v1",
  "slug": "shipbob-fulfillment",
  "name": "ShipBob Fulfillment",
  "specVersion": "3.0.3",
  "baseUrl": "https://api.shipbob.com/1.0",
  "authKind": "api_key",
  "packDigest": "sha256:...",
  "tools": [
    {
      "name": "shipbob_get_order",
      "title": "Get order",
      "description": "Fetch a ShipBob order by ID.",
      "kind": "query",
      "sideEffects": "none",
      "defaultRisk": "low",
      "inputSchema": {
        "type": "object",
        "properties": { "orderId": { "type": "string", "maxLength": 64 } },
        "required": ["orderId"],
        "additionalProperties": false
      },
      "outputSchema": { "type": "object" },
      "annotations": {
        "readOnlyHint": true,
        "destructiveHint": false,
        "idempotentHint": true,
        "openWorldHint": true
      },
      "schemaHash": "sha256:...",
      "http": {
        "method": "GET",
        "path": "/order/{orderId}",
        "pathParams": ["orderId"],
        "queryParams": [],
        "headerParams": [],
        "body": "none",
        "responseContentType": "application/json"
      }
    }
  ]
}
```

### 2. Mount the pack and configure auth in `commerce-mcp`

Point `COMMERCE_MCP_OPENAPI_PACKS` at one or more comma-separated pack paths and configure header authentication per pack slug via `COMMERCE_MCP_OPENAPI_AUTH_JSON`:

```env
COMMERCE_MCP_MODE=live
COMMERCE_MCP_DEMO_MODE=0
COMMERCE_MCP_OPENAPI_PACKS=/etc/archway-flows/packs/shipbob.pack.json
COMMERCE_MCP_OPENAPI_AUTH_JSON={"shipbob-fulfillment":{"headerName":"Authorization","prefix":"Bearer ","valueEnv":"SHIPBOB_API_KEY"}}
```

Keep `SHIPBOB_API_KEY` inside your sealed AES-256-GCM credentials vault (`COMMERCE_MCP_CREDENTIALS_FILE` + `COMMERCE_MCP_MASTER_KEY`) rather than placing a plaintext `"value"` inside `COMMERCE_MCP_OPENAPI_AUTH_JSON`.

`COMMERCE_MCP_OPENAPI_AUTH_JSON` supports these fields per pack slug (see `parseOpenApiAuthFromEnv` in `packages/commerce-mcp/src/config.ts`):

- `headerName` — HTTP header name (defaults to `"Authorization"`).
- `prefix` — String prepended to the credential (defaults to `"Bearer "` when `headerName` is `"Authorization"`, otherwise `""`).
- `valueEnv` — Name of the environment or vault variable holding the secret (preferred over inline `value`).

### 3. Built-in runtime protections in `openapi-runtime.ts`

Every OpenAPI pack tool registered by `registerOpenApiPackTools` automatically inherits:

- **Path traversal blocking (`assertSafePathSegment` + `assertPathWithinBase`):** Rejects non-scalar values, `.` / `..`, `/`, `\`, control characters, and up to 8 nested percent-encoding passes, and verifies the final `URL` stays within the pack's exact `origin` and `baseUrl` path prefix.
- **Protected header isolation (`BLOCKED_UNTRUSTED_HEADERS`):** Rejects tool arguments that attempt to set `authorization`, `proxy-authorization`, `cookie`, `host`, the configured `auth.headerName`, or any CRLF/NUL characters.
- **Idempotency key propagation:** Automatically attaches `Idempotency-Key` when `tool.sideEffects === 'non_idempotent'` and `ctx.idempotencyKey` is present.
- **Bounded HTTP execution (`boundedHttpFetch` + `assertUpstreamOk`):** Enforces `redirect: 'error'`, request timeout (`COMMERCE_MCP_TIMEOUT_MS`), and a 2 MiB streaming response byte cap.
- **Startup collision check:** Duplicate tool names across OpenAPI packs or built-in connectors fail fast on startup.

### 4. Verify your OpenAPI pack

```sh
curl -fsS http://127.0.0.1:4105/healthz
archway-flows discover-tools store-primary --refresh \
  --api http://127.0.0.1:4101 --token "$ARCHWAY_FLOWS_TOKEN"
```

Confirm `"openapi"` appears in `configuredProviders` and your prefixed tools (`shipbob_*`) appear with pinned `sha256:` schema hashes.

---

## Path B: Native TypeScript Connector

Contribute a native TypeScript connector when a provider uses GraphQL, multi-step job polling, non-standard authentication, or needs normalized commerce outputs in the bundled Top-25 connector pack.

### Quick start: 1-command connector scaffold

Generate a starter descriptor, fail-closed connector handler, and offline behavioral contract test suite with one command:

```sh
node scripts/scaffold-connector.mjs \
  --provider shipbob \
  --display-name "ShipBob" \
  --out ./tmp/shipbob-connector \
  --base-url https://api.shipbob.com/1.0 \
  --auth api_key \
  --category operations
```

By default, `scripts/scaffold-connector.mjs` preflights all target files and **refuses to overwrite any existing file** (exiting non-zero without writing any file) so contributor edits cannot be silently clobbered. Pass `--force` to intentionally overwrite existing scaffold files.

The command writes three files into `--out`:

- `<slug>.descriptor.mjs`: Closed-schema tool definitions (`additionalProperties: false`), all four MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), and deterministic `connect-tool-digest/v1` `schemaHash` pins compatible with `packages/extensions/src/connectors/top25.ts`.
- `<slug>.connector.mjs`: Bounded HTTP client (`redirect: 'error'`, request timeout, response byte limit), safe path-segment validation (`encodeSafePathSegment` and `assertUrlWithinBase`), fail-closed `PROVIDER_UNCONFIGURED` (503) checks, and fail-closed resource-ID verification that rejects mismatched upstream IDs.
- `<slug>.test.mjs`: Loopback `node:http` behavioral contract test suite verifying positive read and write calls, `Idempotency-Key` forwarding, path-traversal blocking with zero HTTP calls, upstream error and redirect refusal with zero secret leakage, resource-ID mismatch rejection, and unconfigured provider refusal.

Run the generated contract suite directly with Node:

```sh
node --test ./tmp/shipbob-connector/shipbob.test.mjs
```

Verify the scaffold generator itself from the repository root with `node --test scripts/scaffold-connector.test.mjs`. When ready to bundle the connector into `@archwayai/flows-commerce-mcp` and `TOP25_CONNECTOR_PACK`, wire the descriptor and handler using Steps 1 through 6 below.

### Step 1: Declare tool descriptors and `computeToolDigest()` pins in `top25.ts`

Edit `packages/extensions/src/connectors/top25.ts` and add a `connector(...)` entry to `RAW_CONNECTOR_PACK`.

`buildTool(spec)` automatically derives MCP annotations and pins `schemaHash` via `computeToolDigest()` (RFC 8785 canonical JSON, `connect-tool-digest/v1`):

```ts
connector(
  'shipbob',
  'ShipBob',
  'operations',
  'api_key',
  'Read fulfillment orders and create cancellation requests in ShipBob.',
  false,
  [
    {
      name: 'shipbob_get_order',
      title: 'Get ShipBob order',
      description: 'Fetch a ShipBob fulfillment order by ID.',
      kind: 'query',
      sideEffects: 'none',
      defaultRisk: 'low',
      inputSchema: obj({ order_id: str(64) }, ['order_id']),
      outputSchema: obj(
        {
          order_id: str(64),
          status: str(32),
          tracking_number: nullableStr(128),
        },
        ['order_id', 'status'],
      ),
    },
    {
      name: 'shipbob_cancel_order',
      title: 'Cancel ShipBob order',
      description: 'Cancel an unshipped ShipBob fulfillment order.',
      kind: 'action',
      sideEffects: 'non_idempotent',
      defaultRisk: 'high',
      inputSchema: obj({ order_id: str(64), reason: str(500) }, ['order_id']),
      outputSchema: obj({ order_id: str(64), cancelled: bool() }, ['order_id', 'cancelled']),
    },
  ],
),
```

#### Honest `sideEffects`, `idempotentHint`, and `destructiveHint` rules

`buildTool` maps your descriptor fields directly to MCP annotations:

| `sideEffects` | `defaultRisk` | Resulting `annotations` | Flow publish / runtime effect |
| --- | --- | --- | --- |
| `'none'` | `'low'` | `readOnlyHint: true`, `idempotentHint: true`, `destructiveHint: false` | Usable in `query` and `refresh_entity` steps; no `idempotencyKey` required |
| `'idempotent'` | `'low'` or `'standard'` | `readOnlyHint: false`, `idempotentHint: true`, `destructiveHint: false` | Safe to retry (e.g., add/remove tag, set metafield, overwrite note) |
| `'non_idempotent'` | `'standard'` | `readOnlyHint: false`, `idempotentHint: false`, `destructiveHint: false` | **Publish validator requires `idempotencyKey`** (e.g., send email, create ticket, place hold) |
| `'non_idempotent'` | `'high'` | `readOnlyHint: false`, `idempotentHint: false`, `destructiveHint: true` | Requires `idempotencyKey` and flags destructive risk for Action Ledger approval gates (e.g., cancel order, issue refund) |

Always set `additionalProperties: false` and explicit `maxLength` / `maxItems` / `required` bounds on `inputSchema`—`commerce-mcp` validates every `tools/call` against `inputSchema` with `matchesJsonSchema` before calling your handler.

### Step 2: Add provider config and credential broker wiring

1. **`packages/commerce-mcp/src/types.ts`:**
   - Add your provider slug (e.g. `'shipbob'`) to `ProviderName`.
   - Define `ShipBobProviderConfig` (always include `baseUrl: string` so live-mock tests can inject a local loopback server without touching real networks).
   - Add `readonly shipbob?: ShipBobProviderConfig;` to `ProviderConfigs`.
2. **`packages/commerce-mcp/src/config.ts`:**
   - Parse provider environment variables from `resolvedEnv` (returned by `loadSidecarCredentials(env)` so sealed AES-256-GCM vaults work identically to env vars).
   - Register a `CredentialBrokerEntry` with exact `allowedHosts` in `parseCredentialsFromEnv(...)` so `http_request` steps using `connect:` references are host-pinned.

### Step 3: Implement the native handler (`packages/commerce-mcp/src/connectors/<provider>.ts`)

Follow the exact safety pattern used by `loop-returns.ts`, `hubspot.ts`, and `shopify.ts`:

```ts
import { isObject } from '@archwayai/flows-extensions';
import {
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type ShipBobProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

export function createShipBobHandlers(cfg: ShipBobProviderConfig): Record<string, ToolHandler> {
  const headers = (withBody = false, idempotencyKey?: string): Record<string, string> => ({
    authorization: `Bearer ${cfg.apiKey}`,
    accept: 'application/json',
    ...(withBody ? { 'content-type': 'application/json' } : {}),
    ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
  });

  return {
    async shipbob_get_order(args, ctx) {
      const rawId = String(args.order_id).trim();
      const encodedId = encodeSafePathSegment('shipbob', 'order_id', rawId);

      const url = new URL(`${cfg.baseUrl}/order/${encodedId}`);
      assertUrlWithinBase('shipbob', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'shipbob',
        url.toString(),
        { method: 'GET', headers: headers() },
        ctx,
      );
      assertUpstreamOk('shipbob', response, 'shipbob_get_order');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'shipbob returned non-JSON body', {
          provider: 'shipbob',
          status: response.status,
        });
      }
      return {
        order_id: String(response.json.id ?? rawId),
        status: String(response.json.status ?? 'unknown').toLowerCase(),
        tracking_number: typeof response.json.tracking_number === 'string'
          ? response.json.tracking_number
          : null,
      };
    },

    async shipbob_cancel_order(args, ctx) {
      const rawId = String(args.order_id).trim();
      const encodedId = encodeSafePathSegment('shipbob', 'order_id', rawId);

      const url = new URL(`${cfg.baseUrl}/order/${encodedId}/cancel`);
      assertUrlWithinBase('shipbob', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'shipbob',
        url.toString(),
        {
          method: 'POST',
          headers: headers(true, ctx.idempotencyKey),
          body: JSON.stringify(typeof args.reason === 'string' ? { reason: args.reason } : {}),
        },
        ctx,
      );
      assertUpstreamOk('shipbob', response, 'shipbob_cancel_order');
      return { order_id: rawId, cancelled: true };
    },
  };
}
```

#### Strict fail-closed handler rules

- **Always call `encodeSafePathSegment(provider, paramName, value)`** on every path parameter (blocks `.` / `..`, `/`, `\`, `?`, `#`, control chars, and recursive percent-encoding) and **`assertUrlWithinBase(provider, cfg.baseUrl, url)`** on every constructed URL.
- **Always use `boundedHttpFetch` + `assertUpstreamOk`** instead of raw `fetch`—never follow HTTP redirects (`redirect: 'error'`) and always respect `ctx.signal`, `ctx.timeoutMs`, and `ctx.maxResponseBytes`.
- **Throw typed `CommerceMcpError` codes** (`INVALID_ARGUMENTS`, `PROVIDER_UNCONFIGURED`, `UPSTREAM_HTTP_ERROR`, `UPSTREAM_GRAPHQL_ERROR`, `SHOPIFY_USER_ERRORS`, `UPSTREAM_TIMEOUT`, `UPSTREAM_NETWORK_ERROR`, `RESPONSE_TOO_LARGE`). Never include API keys, `Authorization` headers, or unredacted upstream error payloads in thrown error messages.
- **For GraphQL providers:** Check both top-level `errors` AND mutation `userErrors` / `*UserErrors` arrays and fail closed whenever either is non-empty.

### Step 4: Register the provider in `packages/commerce-mcp/src/registry.ts`

1. Add your provider slug to `BUILTIN_PROVIDERS`.
2. Inside `if (mode === 'live')` in `buildCommerceToolRegistry(config)`, register your handlers when `config.providers.<provider>` is present:

```ts
if (config.providers.shipbob) {
  configuredProviders.push('shipbob');
  Object.assign(handlers, createShipBobHandlers(config.providers.shipbob));
}
```

When `mode === 'live'` and `config.providers.<provider>` is not configured, the registry automatically fails closed with `PROVIDER_UNCONFIGURED` (`status: 503`).

### Step 5: Add deterministic demo fixtures in `packages/commerce-mcp/src/demo-fixtures.ts`

Add a `case` in `executeDemoToolFixture(toolName, args)` for **every** new tool. Fixtures MUST:

- Be 100% deterministic (derive synthetic IDs via `stableHex(...)`—never `Math.random()` or `Date.now()`).
- Match every required field and type in the tool's `outputSchema` in `top25.ts`.

```ts
case 'shipbob_get_order': {
  const orderId = strArg(args, 'order_id', 'sb_1001');
  return { order_id: orderId, status: 'processing', tracking_number: `1ZDEMO${stableHex(orderId).toUpperCase()}` };
}
case 'shipbob_cancel_order':
  return { order_id: strArg(args, 'order_id', 'sb_1001'), cancelled: true };
```

### Step 6: Unit and live-mock test requirements

Every native connector PR must include automated tests under `packages/commerce-mcp/test/` covering all five areas:

1. **Registry & schema parity:**
   - Every tool declared in `top25.ts` for your provider is exposed by `tools/list` with a valid `sha256:` `_meta.digest` matching `computeToolDigest()`.
   - Every demo fixture in `demo-fixtures.ts` passes `matchesJsonSchema(output, tool.outputSchema)` in `mode: 'demo'`.
2. **Live-mock HTTP contract tests (no external network):**
   - Stand up a local `node:http` mock server (or pass `fetchImpl` to `createCommerceMcpServer`) with `mode: 'live'` and `baseUrl` pointed at the mock.
   - Verify exact HTTP method, URL path, auth header, JSON body serialization, `idempotency-key` header on `non_idempotent` calls, and normalized response payload for every tool.
3. **Fail-closed security tests:**
   - Path traversal attempts (`../secret`, `%2e%2e`, `%252f`, `id?extra=1`, `id#frag`, NUL/CRLF) fail with `INVALID_ARGUMENTS` and make **zero** HTTP requests.
   - Missing provider config in `mode: 'live'` returns `isError: true` with `PROVIDER_UNCONFIGURED` (never falls back to demo fixtures).
   - Upstream `401`/`404`/`500`, `302` redirects, non-JSON bodies, timeouts, and responses exceeding `maxResponseBytes` fail closed with typed `CommerceMcpError` codes and zero leaked credentials.
4. **Encrypted vault round-trip test:**
   - Seal the new provider's env vars with `sealCredentials(...)`, load via `loadCommerceMcpConfigFromEnv(...)`, and confirm the provider activates in `live` mode.
5. **Required repo checks before opening a PR:**

```sh
pnpm --filter @archwayai/flows-extensions run typecheck && pnpm --filter @archwayai/flows-extensions test
pnpm --filter @archwayai/flows-commerce-mcp run typecheck && pnpm --filter @archwayai/flows-commerce-mcp test
pnpm --filter @archwayai/flows-cli run typecheck && pnpm --filter @archwayai/flows-cli test
node scripts/check-invariants.mjs
node scripts/check-source-grep-tests.mjs
```

---

## Pull Request Checklist

- [ ] Apache-2.0 compatible dependencies only (`node scripts/check-invariants.mjs` passes with zero license errors).
- [ ] Zero third-party credentials stored in Flows Postgres (`sql/*` untouched).
- [ ] Honest `sideEffects`, `idempotentHint`, and `destructiveHint` annotations on every tool.
- [ ] `encodeSafePathSegment` + `assertUrlWithinBase` + `boundedHttpFetch` + `assertUpstreamOk` used on every outbound HTTP request.
- [ ] Deterministic `demo-fixtures.ts` entry matching `outputSchema` for every new tool.
- [ ] Unit + live-mock + traversal/fail-closed tests passing locally.
- [ ] Compatibility matrix (`docs/COMPATIBILITY-MATRIX.md`) and `.env.example` updated to document the new provider's environment variables.
