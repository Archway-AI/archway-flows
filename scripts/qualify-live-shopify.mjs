#!/usr/bin/env node
/**
 * Turnkey Live Shopify Dev-Store Qualification Harness (Gate A).
 *
 * Modes:
 *   --plan                  Print the reproducible 5-step Gate A qualification test
 *                           matrix and redacted JSON qualification receipt schema.
 *   --check-env             Validate SHOPIFY_SHOP_DOMAIN and 2026 OAuth credentials
 *                           (or sealed --vault <path> with COMMERCE_MCP_MASTER_KEY)
 *                           without printing any secrets. Exits 1 when incomplete.
 *   --confirm-dev-store     Execute live read-only qualification against the confirmed
 *                           Shopify Partners development store:
 *                           1. Boot ephemeral commerce-mcp in strict live mode
 *                           2. Discover 26 pinned Shopify Admin 2026-10 tools via tools/list
 *                           3. Mint 2026 OAuth client_credentials token and run
 *                              shopify_list_orders (limit=5)
 *                           4. Run shopify_get_order on the first returned order (or --order-id)
 *                           5. Verify zero raw secrets in receipt and write --out <path>
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_DIST = path.join(ROOT, 'packages', 'config', 'dist', 'index.js');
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
      title: 'Paid order spend tiers (<$200, $200-$500, >$500)',
      workflow: 'examples/standalone/shopify-webhook-vip-order-tag.flow.json',
      expectedOutcome:
        'Three test paid orders receive spend-standard (<$200), spend-gold ($200-$500), and spend-platinum (>$500) tags in Shopify Admin with verified X-Shopify-Hmac-Sha256 ingress.',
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
        'Approved >$500 order applies a fulfillment hold using a built-in HMAC-signed standalone approval warrant; declined >$500 order exits cleanly with zero fulfillment hold mutations.',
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
  ],
  receiptSchema: {
    schema: 'archway.flows.live-shopify-qualification-receipt.v1',
    fields: {
      qualifiedAt: 'ISO-8601 UTC timestamp',
      shopDomain: 'Normalized <store>.myshopify.com dev-store hostname',
      shopDomainHash: 'sha256:... digest of shopDomain for redacted sharing',
      apiVersion: 'Shopify Admin GraphQL API version (2026-10)',
      authMode: '"oauth_client_credentials" | "static_access_token"',
      vaultUsed: 'boolean (true when loaded from encrypted AES-256-GCM vault)',
      confirmedDevStore: 'true (required fail-closed opt-in)',
      checks: {
        toolsDiscovery: '{ ok, mode, demoMode, shopifyToolCount, connectorDigest }',
        oauthAndListOrders: '{ ok, orderCount, sampleOrderIdHash }',
        getOrderRead: '{ ok, skipped, fulfillmentStatus, financialStatus, tagCount, currency }',
      },
      secretsRedacted: 'true (verified via scanRawSecrets === [])',
      manualGateASteps: '5-step checklist status template for operator completion',
    },
  },
};

function parseArgs(argv) {
  const opts = {
    help: false,
    plan: false,
    checkEnv: false,
    confirmDevStore: false,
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
    ['@archwayai/flows-commerce-mcp', COMMERCE_MCP_DIST],
  ]) {
    if (!existsSync(target)) {
      throw new Error(`Missing built artifact (${label}): ${path.relative(ROOT, target)}. Run: pnpm -r build`);
    }
  }
  const [configMod, mcpMod] = await Promise.all([
    import(pathToFileURL(CONFIG_DIST).href),
    import(pathToFileURL(COMMERCE_MCP_DIST).href),
  ]);
  return { configMod, mcpMod };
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
      'Using static SHOPIFY_ACCESS_TOKEN instead of 2026 Dev Dashboard OAuth Client Credentials (SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET).',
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
    }
  }

  const authMode = hasOAuth ? 'oauth_client_credentials' : accessToken ? 'static_access_token' : 'none';
  const ok = missing.length === 0 && errors.length === 0;

  return {
    ok,
    shopDomain: shopDomain ?? null,
    apiVersion,
    authMode,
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

  const { configMod, mcpMod } = await loadModules();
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

    // 1. Discover live Shopify tools
    const toolsList = await rpcCall(baseUrl, ephemeralToken, 'tools/list', {});
    const tools = Array.isArray(toolsList?.tools) ? toolsList.tools : [];
    const shopifyTools = tools.filter((t) => typeof t.name === 'string' && t.name.startsWith('shopify_'));
    const allHaveDigest = shopifyTools.every((t) => typeof t?._meta?.digest === 'string' && t._meta.digest.startsWith('sha256:'));
    if (toolsList?._meta?.mode !== 'live' || toolsList?._meta?.demoMode !== false) {
      throw new Error(`Expected commerce-mcp live mode without demo fallback, got ${JSON.stringify(toolsList?._meta)}`);
    }
    if (shopifyTools.length !== 26 || !allHaveDigest) {
      throw new Error(`Expected 26 pinned Shopify tools, discovered ${shopifyTools.length}`);
    }

    // 2. Execute read-only shopify_list_orders (triggers 2026 OAuth client_credentials mint)
    const listCall = await rpcCall(baseUrl, ephemeralToken, 'tools/call', {
      name: 'shopify_list_orders',
      arguments: { limit: 5 },
    });
    if (listCall?.isError) {
      const errText = listCall?.content?.[0]?.text ?? 'Unknown shopify_list_orders error';
      throw new Error(`shopify_list_orders failed: ${errText}`);
    }
    const listStructured = listCall?.structuredContent ?? {};
    const orders = Array.isArray(listStructured.orders) ? listStructured.orders : [];
    const sampleOrderId = orderId ?? (typeof orders[0]?.order_id === 'string' ? orders[0].order_id : undefined);

    // 3. Execute read-only shopify_get_order if an order exists or --order-id was provided
    let getOrderCheck = {
      ok: true,
      skipped: true,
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
      getOrderCheck = {
        ok: true,
        skipped: false,
        orderIdHash: sha256Short(String(orderData.order_id ?? sampleOrderId)),
        fulfillmentStatus: String(orderData.display_fulfillment_status ?? orderData.fulfillment_status ?? 'unknown'),
        financialStatus: String(orderData.display_financial_status ?? orderData.financial_status ?? 'unknown'),
        tagCount: Array.isArray(orderData.tags) ? orderData.tags.length : 0,
        currency: String(orderData.currency ?? 'unknown'),
      };
    }

    const receipt = {
      schema: 'archway.flows.live-shopify-qualification-receipt.v1',
      ok: true,
      qualifiedAt: new Date().toISOString(),
      shopDomain: check.shopDomain,
      shopDomainHash: sha256Short(check.shopDomain),
      apiVersion: check.apiVersion,
      authMode: check.authMode,
      vaultUsed: check.vaultUsed,
      confirmedDevStore: true,
      externalWritesExecuted: 0,
      checks: {
        toolsDiscovery: {
          ok: true,
          mode: toolsList._meta.mode,
          demoMode: toolsList._meta.demoMode,
          shopifyToolCount: shopifyTools.length,
          connectorDigest: toolsList._meta.connectorDigest,
        },
        oauthAndListOrders: {
          ok: true,
          orderCount: orders.length,
          sampleOrderIdHash: sampleOrderId ? sha256Short(sampleOrderId) : null,
        },
        getOrderRead: getOrderCheck,
      },
      secretsRedacted: true,
      manualGateASteps: GATE_A_QUALIFICATION_PLAN.steps.map((s) => ({
        step: s.step,
        id: s.id,
        workflow: s.workflow,
        status: 'pending_operator_run',
      })),
    };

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
  console.log(`Turnkey Live Shopify Dev-Store Qualification Harness (Gate A)

Usage:
  node scripts/qualify-live-shopify.mjs --plan [--json]
  node scripts/qualify-live-shopify.mjs --check-env [--vault <path>] [--json]
  node scripts/qualify-live-shopify.mjs --confirm-dev-store [--vault <path>] [--order-id <id>] [--out <receipt.json>]

Options:
  --plan                  Print the 5-step Gate A qualification matrix and receipt schema
  --check-env             Validate SHOPIFY_SHOP_DOMAIN and 2026 OAuth config (zero secrets printed)
  --vault <path>          Decrypt credentials from an AES-256-GCM vault (uses COMMERCE_MCP_MASTER_KEY)
  --confirm-dev-store     Required fail-closed opt-in to run live read-only OAuth + GraphQL checks
  --order-id <id>         Specific Shopify order ID/GID to verify with shopify_get_order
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
        console.log('5-Step Reproducible Qualification Matrix:');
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
        console.log(`  API version:         ${sanitized.apiVersion}`);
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
