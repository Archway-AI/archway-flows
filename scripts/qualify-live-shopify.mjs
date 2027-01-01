#!/usr/bin/env node
/**
 * Turnkey Live Shopify Dev-Store Qualification Harness (Gate A prerequisite).
 *
 * Modes:
 *   --plan                  Print the reproducible 6-step Gate A qualification test
 *                           matrix and redacted JSON qualification receipt schema.
 *   --check-env             Validate SHOPIFY_SHOP_DOMAIN and 2026 OAuth credentials
 *                           (or sealed --vault <path> with COMMERCE_MCP_MASTER_KEY)
 *                           without printing any secrets. Exits 1 when incomplete.
 *   --confirm-dev-store     Execute live read-only prerequisite checks against the confirmed
 *                           Shopify Partners development store:
 *                           1. Boot ephemeral commerce-mcp in strict live mode
 *                           2. Verify exact 26-tool Shopify Admin 2026-10 discovery & pins
 *                           3. Authenticate (oauth_client_credentials or static_admin_token)
 *                              and run shopify_list_orders (limit=5)
 *                           4. Run shopify_get_order on the first returned order (or --order-id),
 *                              marking empty stores as skipped_empty_store (never ok: true)
 *                           5. Record requestedApiVersion vs effectiveApiVersion,
 *                              providerEndpointKind, redacted shopDomainHash by default
 *                              (--include-raw-shop to opt in), and write --out <path>
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_DIST = path.join(ROOT, 'packages', 'config', 'dist', 'index.js');
const EXTENSIONS_DIST = path.join(ROOT, 'packages', 'extensions', 'dist', 'index.js');
const COMMERCE_MCP_DIST = path.join(ROOT, 'packages', 'commerce-mcp', 'dist', 'index.js');
const DEFAULT_API_VERSION = '2026-10';
const MYSHOPIFY_DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/i;

export const GATE_A_QUALIFICATION_PLAN = {
  schema: 'archway.flows.live-shopify-qualification-plan.v1',
  gate: 'Gate A. Shopify Partners Development Store Qualification',
  quickstartDoc: 'docs/SHOPIFY-QUICKSTART.md',
  apiVersion: DEFAULT_API_VERSION,
  requiredEnv: [
    'SHOPIFY_SHOP_DOMAIN (<store>.myshopify.com)',
    'SHOPIFY_CLIENT_ID (2026 Dev Dashboard app client ID)',
    'SHOPIFY_CLIENT_SECRET (2026 Dev Dashboard app client secret; prefer sealed --vault + COMMERCE_MCP_MASTER_KEY)',
  ],
  steps: [
    {
      step: 1,
      id: 'paid-order-spend-tiers',
      title: 'Paid order spend tiers (<$200.00, $200.00-$499.99, >=$500.00)',
      workflow: 'examples/standalone/shopify-webhook-vip-order-tag.flow.json',
      boundaryCases: [
        { amount: '$199.99', minorUnits: 19999, expectedTag: 'spend-standard' },
        { amount: '$200.00', minorUnits: 20000, expectedTag: 'spend-gold' },
        { amount: '$499.99', minorUnits: 49999, expectedTag: 'spend-gold' },
        { amount: '$500.00', minorUnits: 50000, expectedTag: 'spend-platinum' },
      ],
      expectedOutcome:
        'Test paid orders verify exact spend-tier boundaries in Shopify Admin with verified X-Shopify-Hmac-Sha256 ingress: $199.99 -> spend-standard (< $200.00), $200.00 -> spend-gold (>= $200.00), $499.99 -> spend-gold (< $500.00), and $500.00 -> spend-platinum (>= $500.00, gte 50000 minor units).',
    },
    {
      step: 2,
      id: 'duplicate-webhook-dedupe',
      title: 'Duplicate webhook delivery deduplication',
      workflow: 'examples/standalone/shopify-webhook-vip-order-tag.flow.json',
      expectedOutcome:
        'Replaying an identical signed Shopify webhook with the same X-Shopify-Webhook-Id returns duplicate: true and triggers zero duplicate Temporal runs or Shopify Admin writes.',
    },
    {
      step: 3,
      id: 'fulfillment-hold-approval-decline',
      title: 'High-value fulfillment hold approval and decline',
      workflow: 'examples/standalone/shopify-webhook-high-value-hold-slack.flow.json',
      expectedOutcome:
        'Approved >= $500.00 order applies a fulfillment hold using a built-in HMAC-signed standalone approval warrant; declined >= $500.00 order exits cleanly with zero fulfillment hold mutations.',
    },
    {
      step: 4,
      id: 'test-payment-capture-reconciliation',
      title: 'Test-payment capture reconciliation (presentment currency)',
      workflow: 'examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json',
      expectedOutcome:
        'Manual-capture Bogus Gateway order resolves unambiguous presentment-currency authorization and captures once under single-attempt policy (max_attempts=1) with zero double charges.',
    },
    {
      step: 5,
      id: 'mid-wait-worker-restart-and-oauth-refresh',
      title: 'Mid-wait Temporal worker restart + 24h Shopify OAuth token refresh',
      workflow: 'examples/standalone/shopify-webhook-48h-unfulfilled-alert.flow.json',
      expectedOutcome:
        'Stopping and restarting flows-worker mid-wait resumes the pinned flow_version_id snapshot, automatically refreshes an expired 24-hour Dev Dashboard OAuth token on 401/refresh window, and executes post-wait shopify_get_order before alerting.',
    },
    {
      step: 6,
      id: 'payment-settlement-uncertainty-reconciliation-queue',
      title: 'Payment settlement uncertainty & Reconciliation Queue',
      workflow: 'examples/standalone/shopify-webhook-high-risk-approval-capture.flow.json',
      expectedOutcome:
        'When a capture response has an unexpected amount or currency, shopify_capture_payment returns status: "reconciliation_required" without retrying a second capture and surfaces immediately in the Flows Studio /runs Reconciliation Queue without manually opening the run.',
    },
  ],
  receiptSchema: {
    schema: 'archway.flows.live-shopify-qualification-receipt.v1',
    fields: {
      qualifiedAt: 'ISO-8601 UTC timestamp',
      qualificationScope: '"connectivity_and_read_only_prerequisite"',
      gateAComplete: 'false (requires manual completion of all 6 Gate A scenarios)',
      prerequisiteReadCoverage: '"full" | "partial_empty_store"',
      providerEndpointKind: '"official_shopify_domain" | "custom_endpoint_override"',
      shopDomainHash: 'sha256:... digest of shopDomain (raw shopDomain omitted by default; pass --include-raw-shop to include)',
      shopDomainRedacted: 'boolean (true by default)',
      requestedApiVersion: 'Requested Shopify Admin GraphQL API version (2026-10)',
      effectiveApiVersion: 'Observed upstream X-Shopify-API-Version response header or "unobserved"',
      authMode: '"oauth_client_credentials" | "static_admin_token"',
      vaultUsed: 'boolean (true when loaded from encrypted AES-256-GCM vault)',
      confirmedDevStore: 'true (required fail-closed opt-in)',
      checks: {
        auth: '{ status: "passed" | "failed", authMode, oauthTokenEndpointVerified }',
        toolsDiscovery:
          '{ status: "passed" | "failed", mode, demoMode, shopifyToolCount, expectedToolNames, verifiedExactToolSet, verifiedExactPins, connectorDigest }',
        listOrdersRead: '{ status: "passed" | "failed", orderCount, sampleOrderIdHash }',
        orderReadCheck:
          '{ status: "passed" | "skipped_empty_store" | "failed", orderIdHash?, fulfillmentStatus?, financialStatus?, tagCount?, currency?, reason? }',
      },
      secretsRedacted: 'true (verified via scanRawSecrets === [])',
      manualGateASteps: '6-step checklist status template for operator completion (all pending_operator_run)',
    },
  },
};

export function classifyProviderEndpoint(shopDomain, apiBaseUrl) {
  return nonEmpty(apiBaseUrl) ? 'custom_endpoint_override' : 'official_shopify_domain';
}

export function verifyShopifyToolDiscovery(toolsList, expectedShopifyTools) {
  if (toolsList?._meta?.mode !== 'live' || toolsList?._meta?.demoMode !== false) {
    throw new Error(
      `Expected commerce-mcp live mode without demo fallback, got ${JSON.stringify(toolsList?._meta)}`,
    );
  }
  const expectedNames = expectedShopifyTools.map((t) => t.name).sort();
  const expectedPins = new Map(expectedShopifyTools.map((t) => [t.name, t.schemaHash]));

  const discoveredTools = Array.isArray(toolsList?.tools) ? toolsList.tools : [];
  const discoveredNames = discoveredTools
    .map((t) => (typeof t?.name === 'string' ? t.name : ''))
    .filter(Boolean)
    .sort();

  const missingTools = expectedNames.filter((name) => !discoveredNames.includes(name));
  const unexpectedTools = discoveredNames.filter((name) => !expectedPins.has(name));
  if (
    missingTools.length > 0 ||
    unexpectedTools.length > 0 ||
    discoveredTools.length !== expectedNames.length
  ) {
    throw new Error(
      `Shopify MCP tool set mismatch: expected ${expectedNames.length} tools, discovered ${discoveredTools.length}` +
        (missingTools.length ? `, missing=[${missingTools.join(', ')}]` : '') +
        (unexpectedTools.length ? `, unexpected=[${unexpectedTools.join(', ')}]` : ''),
    );
  }

  const pinMismatches = [];
  for (const tool of discoveredTools) {
    const expectedHash = expectedPins.get(tool.name);
    const actualHash = tool?._meta?.digest;
    const actualAlgo = tool?._meta?.digestAlgorithm;
    if (actualAlgo !== 'connect-tool-digest/v1' || actualHash !== expectedHash) {
      pinMismatches.push(`${tool.name} (expected ${expectedHash}, got ${actualHash ?? 'missing'} / ${actualAlgo ?? 'missing'})`);
    }
  }
  if (pinMismatches.length > 0) {
    throw new Error(`Shopify MCP tool descriptor pin mismatch: ${pinMismatches.join('; ')}`);
  }

  return {
    status: 'passed',
    mode: toolsList._meta.mode,
    demoMode: toolsList._meta.demoMode,
    shopifyToolCount: discoveredTools.length,
    expectedToolNames: expectedNames,
    verifiedExactToolSet: true,
    verifiedExactPins: true,
    connectorDigest: toolsList._meta.connectorDigest,
  };
}

function parseArgs(argv) {
  const opts = {
    help: false,
    plan: false,
    checkEnv: false,
    confirmDevStore: false,
    includeRawShop: false,
    json: false,
    vaultPath: undefined,
    outPath: undefined,
    orderId: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--plan') opts.plan = true;
    else if (arg === '--check-env') opts.checkEnv = true;
    else if (arg === '--confirm-dev-store') opts.confirmDevStore = true;
    else if (arg === '--include-raw-shop') opts.includeRawShop = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--vault') {
      opts.vaultPath = argv[++i];
      if (!opts.vaultPath) throw new Error('--vault requires a file path');
    } else if (arg === '--out') {
      opts.outPath = argv[++i];
      if (!opts.outPath) throw new Error('--out requires an output file path');
    } else if (arg === '--order-id') {
      opts.orderId = argv[++i];
      if (!opts.orderId) throw new Error('--order-id requires a Shopify order ID or GID');
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

function nonEmpty(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeDomain(raw) {
  const value = nonEmpty(raw);
  if (!value) return undefined;
  return value.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase();
}

function sha256Short(value) {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16)}`;
}

async function loadModules() {
  for (const [label, target] of [
    ['@archwayai/flows-config', CONFIG_DIST],
    ['@archwayai/flows-extensions', EXTENSIONS_DIST],
    ['@archwayai/flows-commerce-mcp', COMMERCE_MCP_DIST],
  ]) {
    if (!existsSync(target)) {
      throw new Error(`Missing built artifact (${label}): ${path.relative(ROOT, target)}. Run: pnpm -r build`);
    }
  }
  const [configMod, extensionsMod, mcpMod] = await Promise.all([
    import(pathToFileURL(CONFIG_DIST).href),
    import(pathToFileURL(EXTENSIONS_DIST).href),
    import(pathToFileURL(COMMERCE_MCP_DIST).href),
  ]);
  return { configMod, extensionsMod, mcpMod };
}

export async function inspectShopifyEnv({ env = process.env, vaultPath } = {}) {
  const { mcpMod } = await loadModules();
  const effectiveEnv = { ...env };
  if (vaultPath) {
    effectiveEnv.COMMERCE_MCP_CREDENTIALS_FILE = path.resolve(vaultPath);
  }

  let vaultUsed = false;
  let vaultError = null;
  let resolvedEnv = effectiveEnv;
  if (nonEmpty(effectiveEnv.COMMERCE_MCP_CREDENTIALS_FILE)) {
    try {
      const loaded = mcpMod.loadSidecarCredentials(effectiveEnv);
      resolvedEnv = loaded.env;
      vaultUsed = Boolean(loaded.vaultFilePath);
    } catch (error) {
      vaultError = error instanceof Error ? error.message : String(error);
    }
  }

  const shopDomain = normalizeDomain(
    nonEmpty(effectiveEnv.SHOPIFY_SHOP_DOMAIN) ??
      nonEmpty(effectiveEnv.SHOPIFY_STORE_DOMAIN) ??
      nonEmpty(resolvedEnv.SHOPIFY_SHOP_DOMAIN) ??
      nonEmpty(resolvedEnv.SHOPIFY_STORE_DOMAIN),
  );
  const clientId = nonEmpty(effectiveEnv.SHOPIFY_CLIENT_ID) ?? nonEmpty(resolvedEnv.SHOPIFY_CLIENT_ID);
  const clientSecret = nonEmpty(effectiveEnv.SHOPIFY_CLIENT_SECRET) ?? nonEmpty(resolvedEnv.SHOPIFY_CLIENT_SECRET);
  const accessToken =
    nonEmpty(effectiveEnv.SHOPIFY_ACCESS_TOKEN) ??
    nonEmpty(effectiveEnv.SHOPIFY_ADMIN_ACCESS_TOKEN) ??
    nonEmpty(resolvedEnv.SHOPIFY_ACCESS_TOKEN) ??
    nonEmpty(resolvedEnv.SHOPIFY_ADMIN_ACCESS_TOKEN);
  const apiVersion = nonEmpty(resolvedEnv.SHOPIFY_API_VERSION) ?? DEFAULT_API_VERSION;
  const apiBaseUrl = nonEmpty(resolvedEnv.SHOPIFY_API_BASE_URL);

  const missing = [];
  const warnings = [];
  const errors = [];

  if (vaultError) {
    errors.push(`Encrypted vault failed to load: ${vaultError}`);
  }
  if (!shopDomain) {
    missing.push('SHOPIFY_SHOP_DOMAIN');
  } else if (!MYSHOPIFY_DOMAIN_RE.test(shopDomain)) {
    errors.push(`SHOPIFY_SHOP_DOMAIN "${shopDomain}" must be a valid <store>.myshopify.com hostname.`);
  }

  const hasOAuth = Boolean(clientId && clientSecret);
  if (!hasOAuth && !accessToken) {
    if (!clientId) missing.push('SHOPIFY_CLIENT_ID');
    if (!clientSecret) missing.push('SHOPIFY_CLIENT_SECRET');
  } else if (!hasOAuth && accessToken) {
    warnings.push(
      'Using static_admin_token (SHOPIFY_ACCESS_TOKEN) instead of 2026 Dev Dashboard oauth_client_credentials (SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET).',
    );
  }

  if (apiBaseUrl) {
    let parsed;
    try {
      parsed = new URL(apiBaseUrl);
    } catch {
      errors.push('SHOPIFY_API_BASE_URL is not a valid URL.');
    }
    if (parsed) {
      const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
      if (parsed.protocol !== 'https:' && !isLoopback) {
        errors.push('SHOPIFY_API_BASE_URL must use https:// (plain http:// is allowed only for 127.0.0.1/localhost).');
      }
      warnings.push(
        'SHOPIFY_API_BASE_URL override is active (providerEndpointKind=custom_endpoint_override); custom endpoints do not constitute genuine Shopify upstream qualification.',
      );
    }
  }

  const authMode = hasOAuth ? 'oauth_client_credentials' : accessToken ? 'static_admin_token' : 'none';
  const providerEndpointKind = classifyProviderEndpoint(shopDomain, apiBaseUrl);
  const ok = missing.length === 0 && errors.length === 0;

  return {
    ok,
    shopDomain: shopDomain ?? null,
    apiVersion,
    requestedApiVersion: apiVersion,
    authMode,
    providerEndpointKind,
    vaultUsed,
    hasClientId: Boolean(clientId),
    hasClientSecret: Boolean(clientSecret),
    hasAccessToken: Boolean(accessToken),
    hasCustomBaseUrl: Boolean(apiBaseUrl),
    missing,
    errors,
    warnings,
    quickstartDoc: 'docs/SHOPIFY-QUICKSTART.md',
    _credentials: ok
      ? {
          shopDomain,
          apiVersion,
          ...(hasOAuth ? { clientId, clientSecret } : { accessToken }),
          ...(apiBaseUrl ? { baseUrl: apiBaseUrl } : {}),
        }
      : null,
  };
}

async function rpcCall(baseUrl, bearerToken, method, params = {}) {
  const res = await fetch(`${baseUrl}/api/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${bearerToken}`,
      'x-archway-org-id': 'org_live_qualification',
      'x-archway-connect-profile': 'shopify-dev-store',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) {
    throw new Error(`commerce-mcp HTTP ${res.status} on ${method}`);
  }
  const payload = await res.json();
  if (payload.error) {
    throw new Error(`MCP JSON-RPC error on ${method}: ${payload.error.message}`);
  }
  return payload.result;
}

export async function runLiveShopifyQualification({
  env = process.env,
  vaultPath,
  confirmDevStore = false,
  includeRawShop = false,
  orderId,
  outPath,
} = {}) {
  if (!confirmDevStore) {
    throw new Error(
      'Refusing to contact a live Shopify store without --confirm-dev-store. Confirm the target is a Shopify Partners development store, or run --plan / --check-env.',
    );
  }

  const check = await inspectShopifyEnv({ env, vaultPath });
  if (!check.ok || !check._credentials) {
    const details = [...check.errors, ...(check.missing.length ? [`Missing: ${check.missing.join(', ')}`] : [])].join(' ');
    throw new Error(`Shopify environment check failed (fail-closed). ${details} See docs/SHOPIFY-QUICKSTART.md.`);
  }

  const { configMod, extensionsMod, mcpMod } = await loadModules();
  const shopifyConnector = extensionsMod.TOP25_CONNECTOR_PACK.find((c) => c.slug === 'shopify');
  if (!shopifyConnector || !Array.isArray(shopifyConnector.tools) || shopifyConnector.tools.length === 0) {
    throw new Error('Could not resolve expected Shopify tools from TOP25_CONNECTOR_PACK.');
  }

  const observedApiVersions = new Set();
  let oauthTokenEndpointVerified = false;
  const observingFetch = async (input, init) => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const response = await fetch(input, init);
    if (urlStr.includes('/admin/oauth/access_token') && response.ok) {
      oauthTokenEndpointVerified = true;
    }
    if (urlStr.includes('/graphql.json')) {
      const headerVersion =
        nonEmpty(response.headers.get('x-shopify-api-version')) ??
        nonEmpty(response.headers.get('shopify-api-version'));
      if (headerVersion) {
        observedApiVersions.add(headerVersion);
      }
    }
    return response;
  };

  const ephemeralToken = randomBytes(24).toString('hex');
  const handle = mcpMod.createCommerceMcpServer({
    host: '127.0.0.1',
    port: 0,
    bearerToken: ephemeralToken,
    mode: 'live',
    demoMode: false,
    timeoutMs: 15_000,
    maxResponseBytes: 2 * 1024 * 1024,
    maxRequestBytes: 1024 * 1024,
    providers: { shopify: check._credentials },
    openApiPacks: [],
    openApiAuth: {},
    credentials: [],
    fetchImpl: observingFetch,
  });

  await new Promise((resolve, reject) => {
    handle.server.once('error', reject);
    handle.server.listen(0, '127.0.0.1', () => resolve());
  });

  try {
    const address = handle.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Failed to bind ephemeral commerce-mcp loopback port');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    // 1. Discover live Shopify tools and verify exact tool set + descriptor pin parity
    const toolsList = await rpcCall(baseUrl, ephemeralToken, 'tools/list', {});
    const toolsDiscovery = verifyShopifyToolDiscovery(toolsList, shopifyConnector.tools);

    // 2. Execute read-only shopify_list_orders (exercises oauth_client_credentials or static_admin_token)
    const listCall = await rpcCall(baseUrl, ephemeralToken, 'tools/call', {
      name: 'shopify_list_orders',
      arguments: { limit: 5 },
    });
    if (listCall?.isError) {
      const errText = listCall?.content?.[0]?.text ?? 'Unknown shopify_list_orders error';
      throw new Error(`shopify_list_orders failed: ${errText}`);
    }
    if (check.authMode === 'oauth_client_credentials' && !oauthTokenEndpointVerified) {
      throw new Error('Expected oauth_client_credentials flow to verify /admin/oauth/access_token.');
    }

    const listStructured = listCall?.structuredContent ?? {};
    const orders = Array.isArray(listStructured.orders) ? listStructured.orders : [];
    const sampleOrderId = orderId ?? (typeof orders[0]?.order_id === 'string' ? orders[0].order_id : undefined);

    // 3. Execute read-only shopify_get_order if an order exists or --order-id was provided
    let orderReadCheck = {
      status: 'skipped_empty_store',
      reason: 'No orders found on dev store yet; create one test order or pass --order-id <gid>.',
    };
    if (sampleOrderId) {
      const getCall = await rpcCall(baseUrl, ephemeralToken, 'tools/call', {
        name: 'shopify_get_order',
        arguments: { order_id: sampleOrderId },
      });
      if (getCall?.isError) {
        const errText = getCall?.content?.[0]?.text ?? 'Unknown shopify_get_order error';
        throw new Error(`shopify_get_order failed: ${errText}`);
      }
      const orderData = getCall?.structuredContent ?? {};
      orderReadCheck = {
        status: 'passed',
        orderIdHash: sha256Short(String(orderData.order_id ?? sampleOrderId)),
        fulfillmentStatus: String(orderData.display_fulfillment_status ?? orderData.fulfillment_status ?? 'unknown'),
        financialStatus: String(orderData.display_financial_status ?? orderData.financial_status ?? 'unknown'),
        tagCount: Array.isArray(orderData.tags) ? orderData.tags.length : 0,
        currency: String(orderData.currency ?? 'unknown'),
      };
    }

    const observedList = [...observedApiVersions];
    const effectiveApiVersion =
      observedList.length === 0 ? 'unobserved' : observedList.length === 1 ? observedList[0] : observedList.join(',');

    const receipt = {
      schema: 'archway.flows.live-shopify-qualification-receipt.v1',
      ok: true,
      qualifiedAt: new Date().toISOString(),
      qualificationScope: 'connectivity_and_read_only_prerequisite',
      gateAComplete: false,
      prerequisiteReadCoverage: orderReadCheck.status === 'passed' ? 'full' : 'partial_empty_store',
      providerEndpointKind: check.providerEndpointKind,
      ...(includeRawShop ? { shopDomain: check.shopDomain } : {}),
      shopDomainHash: sha256Short(check.shopDomain),
      shopDomainRedacted: !includeRawShop,
      requestedApiVersion: check.requestedApiVersion,
      effectiveApiVersion,
      authMode: check.authMode,
      vaultUsed: check.vaultUsed,
      confirmedDevStore: true,
      externalWritesExecuted: 0,
      checks: {
        auth: {
          status: 'passed',
          authMode: check.authMode,
          oauthTokenEndpointVerified,
        },
        toolsDiscovery,
        listOrdersRead: {
          status: 'passed',
          orderCount: orders.length,
          sampleOrderIdHash: sampleOrderId ? sha256Short(sampleOrderId) : null,
        },
        orderReadCheck,
      },
      secretsRedacted: true,
      manualGateASteps: GATE_A_QUALIFICATION_PLAN.steps.map((s) => ({
        step: s.step,
        id: s.id,
        workflow: s.workflow,
        status: 'pending_operator_run',
      })),
    };

    if (!includeRawShop && JSON.stringify(receipt).includes(check.shopDomain)) {
      throw new Error('Refusing to emit redacted receipt: raw shopDomain appeared in serialized output.');
    }

    const secretFindings = configMod.scanRawSecrets(receipt);
    if (secretFindings.length > 0) {
      throw new Error(`Refusing to emit receipt: scanRawSecrets detected ${secretFindings.length} finding(s).`);
    }

    if (outPath) {
      writeFileSync(path.resolve(outPath), JSON.stringify(receipt, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    }
    return receipt;
  } finally {
    await new Promise((resolve) => handle.server.close(() => resolve()));
  }
}

function printHelp() {
  console.log(`Turnkey Live Shopify Dev-Store Qualification Harness (Gate A Prerequisite)

Usage:
  node scripts/qualify-live-shopify.mjs --plan [--json]
  node scripts/qualify-live-shopify.mjs --check-env [--vault <path>] [--json]
  node scripts/qualify-live-shopify.mjs --confirm-dev-store [--vault <path>] [--order-id <id>] [--include-raw-shop] [--out <receipt.json>]

Options:
  --plan                  Print the 6-step Gate A qualification matrix and receipt schema
  --check-env             Validate SHOPIFY_SHOP_DOMAIN and 2026 OAuth config (zero secrets printed)
  --vault <path>          Decrypt credentials from an AES-256-GCM vault (uses COMMERCE_MCP_MASTER_KEY)
  --confirm-dev-store     Required fail-closed opt-in to run live read-only connectivity checks
  --order-id <id>         Specific Shopify order ID/GID to verify with shopify_get_order
  --include-raw-shop      Opt in to include raw shopDomain in receipt (default emits shopDomainHash only)
  --out <path>            Write the redacted JSON qualification receipt to disk (mode 0600)
  --json                  Emit machine-readable JSON output
  -h, --help              Show this help message
`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }

    if (opts.plan) {
      if (opts.json) {
        console.log(JSON.stringify(GATE_A_QUALIFICATION_PLAN, null, 2));
      } else {
        console.log(`${GATE_A_QUALIFICATION_PLAN.gate} (Shopify Admin ${GATE_A_QUALIFICATION_PLAN.apiVersion})`);
        console.log(`Quickstart guide: ${GATE_A_QUALIFICATION_PLAN.quickstartDoc}`);
        console.log('');
        console.log('6-Step Reproducible Qualification Matrix:');
        for (const s of GATE_A_QUALIFICATION_PLAN.steps) {
          console.log(`  ${s.step}. [${s.id}] ${s.title}`);
          console.log(`     Workflow: ${s.workflow}`);
          console.log(`     Verify:   ${s.expectedOutcome}`);
        }
        console.log('');
        console.log('Redacted Receipt Schema (--out <path>):');
        console.log(JSON.stringify(GATE_A_QUALIFICATION_PLAN.receiptSchema, null, 2));
      }
      process.exit(0);
    }

    if (opts.checkEnv) {
      const check = await inspectShopifyEnv({ vaultPath: opts.vaultPath });
      const sanitized = { ...check };
      delete sanitized._credentials;
      if (opts.json) {
        console.log(JSON.stringify(sanitized, null, 2));
      } else {
        console.log(`Shopify Dev-Store Env Check: ${sanitized.ok ? 'READY' : 'INCOMPLETE (fail-closed)'}`);
        console.log(`  SHOPIFY_SHOP_DOMAIN: ${sanitized.shopDomain ?? '(missing)'}`);
        console.log(`  Auth mode:           ${sanitized.authMode}`);
        console.log(`  Endpoint kind:       ${sanitized.providerEndpointKind}`);
        console.log(`  API version:         ${sanitized.requestedApiVersion}`);
        console.log(`  Encrypted vault:     ${sanitized.vaultUsed ? 'loaded' : 'not used'}`);
        for (const warning of sanitized.warnings) {
          console.log(`  Warning: ${warning}`);
        }
        if (!sanitized.ok) {
          if (sanitized.missing.length > 0) {
            console.error(`  Missing required variables: ${sanitized.missing.join(', ')}`);
          }
          for (const err of sanitized.errors) {
            console.error(`  Error: ${err}`);
          }
          console.error('');
          console.error('Next steps (see docs/SHOPIFY-QUICKSTART.md):');
          console.error('  1. Create a Shopify Partners dev store and a 2026 Dev Dashboard app (dev.shopify.com).');
          console.error('  2. Seal SHOPIFY_SHOP_DOMAIN, SHOPIFY_CLIENT_ID, and SHOPIFY_CLIENT_SECRET into ./vault.enc.json:');
          console.error('     node packages/commerce-mcp/dist/seal-cli.js --in ./creds.json --out ./vault.enc.json');
          console.error('  3. Re-run: COMMERCE_MCP_MASTER_KEY=... node scripts/qualify-live-shopify.mjs --check-env --vault ./vault.enc.json');
        }
      }
      process.exit(sanitized.ok ? 0 : 1);
    }

    const receipt = await runLiveShopifyQualification({
      vaultPath: opts.vaultPath,
      confirmDevStore: opts.confirmDevStore,
      includeRawShop: opts.includeRawShop,
      orderId: opts.orderId,
      outPath: opts.outPath,
    });
    console.log(JSON.stringify(receipt, null, 2));
    process.exit(0);
  } catch (error) {
    console.error(`FAIL: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
