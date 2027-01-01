/**
 * Behavioral tests for scripts/qualify-live-shopify.mjs:
 * - Gate A --plan boundary thresholds ($199.99, $200.00, $499.99, $500.00 -> >= $500.00 platinum)
 * - Gate A Scenario 6 (payment settlement uncertainty & Reconciliation Queue)
 * - Exact MCP tool set & descriptor pin parity checks (fail closed on missing tool or pin mismatch)
 * - Receipt semantics: authMode separation, skipped_empty_store (never ok: true),
 *   requestedApiVersion vs effectiveApiVersion, custom_endpoint_override vs official_shopify_domain,
 *   raw shopDomain redaction by default vs --include-raw-shop opt-in, and gateAComplete: false
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TOP25_CONNECTOR_PACK } from '../packages/extensions/dist/index.js';
import {
  GATE_A_QUALIFICATION_PLAN,
  classifyProviderEndpoint,
  inspectShopifyEnv,
  runLiveShopifyQualification,
  verifyShopifyToolDiscovery,
} from './qualify-live-shopify.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUALIFY_SCRIPT = path.join(ROOT, 'scripts', 'qualify-live-shopify.mjs');

async function withMockShopifyServer(handler, fn) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    let bodyJson = null;
    try {
      bodyJson = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      bodyJson = null;
    }
    handler({ req, res, bodyText, bodyJson });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('qualify-live-shopify --plan documents exact >= $500.00 platinum boundary checks and Scenario 6 reconciliation queue', () => {
  const runJson = spawnSync(process.execPath, [QUALIFY_SCRIPT, '--plan', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(runJson.status, 0, `Plan JSON failed:\n${runJson.stderr || runJson.stdout}`);
  const plan = JSON.parse(runJson.stdout);

  assert.equal(plan.steps.length, 6);
  assert.equal(plan.receiptSchema.schema, 'archway.flows.live-shopify-qualification-receipt.v2');
  assert.equal(GATE_A_QUALIFICATION_PLAN.receiptSchema.schema, 'archway.flows.live-shopify-qualification-receipt.v2');

  const step1 = plan.steps[0];
  assert.equal(step1.id, 'paid-order-spend-tiers');
  assert.match(step1.title, />=\$500\.00/);
  assert.doesNotMatch(step1.title, />\$500\b/);
  assert.match(step1.expectedOutcome, />=\s*\$500\.00/);
  assert.match(step1.expectedOutcome, /\$199\.99/);
  assert.match(step1.expectedOutcome, /\$200\.00/);
  assert.match(step1.expectedOutcome, /\$499\.99/);
  assert.match(step1.expectedOutcome, /\$500\.00/);
  assert.deepEqual(
    step1.boundaryCases.map((c) => [c.amount, c.expectedTag]),
    [
      ['$199.99', 'spend-standard'],
      ['$200.00', 'spend-gold'],
      ['$499.99', 'spend-gold'],
      ['$500.00', 'spend-platinum'],
    ],
  );

  const step6 = plan.steps[5];
  assert.equal(step6.step, 6);
  assert.equal(step6.id, 'payment-settlement-uncertainty-reconciliation-queue');
  assert.match(step6.title, /Reconciliation Queue/);
  assert.match(step6.expectedOutcome, /reconciliation_required/);
  assert.match(step6.expectedOutcome, /\/runs/);

  const runText = spawnSync(process.execPath, [QUALIFY_SCRIPT, '--plan'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(runText.status, 0);
  assert.match(runText.stdout, /6-Step Reproducible Qualification Matrix/);
  assert.match(runText.stdout, /\$199\.99/);
  assert.match(runText.stdout, /\$200\.00/);
  assert.match(runText.stdout, /\$499\.99/);
  assert.match(runText.stdout, /\$500\.00/);
  assert.match(runText.stdout, /reconciliation_required/);
});

test('classifyProviderEndpoint and inspectShopifyEnv distinguish official_shopify_domain from custom_endpoint_override', async () => {
  assert.equal(classifyProviderEndpoint('acme-dev.myshopify.com', undefined), 'official_shopify_domain');
  assert.equal(
    classifyProviderEndpoint('acme-dev.myshopify.com', 'http://127.0.0.1:49999'),
    'custom_endpoint_override',
  );

  const official = await inspectShopifyEnv({
    env: {
      SHOPIFY_SHOP_DOMAIN: 'acme-dev.myshopify.com',
      SHOPIFY_CLIENT_ID: 'cid_test_1234',
      SHOPIFY_CLIENT_SECRET: 'csec_test_1234',
    },
  });
  assert.equal(official.ok, true);
  assert.equal(official.authMode, 'oauth_client_credentials');
  assert.equal(official.providerEndpointKind, 'official_shopify_domain');

  const staticCustom = await inspectShopifyEnv({
    env: {
      SHOPIFY_SHOP_DOMAIN: 'acme-dev.myshopify.com',
      SHOPIFY_ACCESS_TOKEN: 'shpat_static_mock_only_0000',
      SHOPIFY_API_BASE_URL: 'http://127.0.0.1:49999',
    },
  });
  assert.equal(staticCustom.ok, true);
  assert.equal(staticCustom.authMode, 'static_admin_token');
  assert.equal(staticCustom.providerEndpointKind, 'custom_endpoint_override');
});

test('verifyShopifyToolDiscovery fails closed on missing tool or descriptor pin mismatch', () => {
  const shopifyConnector = TOP25_CONNECTOR_PACK.find((c) => c.slug === 'shopify');
  const validTools = shopifyConnector.tools.map((t) => ({
    name: t.name,
    _meta: { digest: t.schemaHash, digestAlgorithm: 'connect-tool-digest/v1' },
  }));

  const ok = verifyShopifyToolDiscovery(
    {
      tools: validTools,
      _meta: { mode: 'live', demoMode: false, connectorDigest: 'sha256:test' },
    },
    shopifyConnector.tools,
  );
  assert.equal(ok.verifiedExactToolSet, true);
  assert.equal(ok.verifiedExactPins, true);
  assert.equal(ok.expectedToolNames.length, 26);

  assert.throws(
    () =>
      verifyShopifyToolDiscovery(
        {
          tools: validTools.slice(1),
          _meta: { mode: 'live', demoMode: false, connectorDigest: 'sha256:test' },
        },
        shopifyConnector.tools,
      ),
    /tool set mismatch/i,
  );

  const tampered = validTools.map((t, idx) =>
    idx === 0 ? { ...t, _meta: { ...t._meta, digest: 'sha256:deadbeef' } } : t,
  );
  assert.throws(
    () =>
      verifyShopifyToolDiscovery(
        {
          tools: tampered,
          _meta: { mode: 'live', demoMode: false, connectorDigest: 'sha256:test' },
        },
        shopifyConnector.tools,
      ),
    /pin mismatch/i,
  );
});

test('runLiveShopifyQualification redacts raw shopDomain by default, marks empty stores skipped_empty_store, and flags custom_endpoint_override', async () => {
  await withMockShopifyServer(
    ({ req, res }) => {
      if (req.url?.includes('/graphql.json')) {
        res.writeHead(200, {
          'content-type': 'application/json',
          'x-shopify-api-version': '2026-10',
        });
        res.end(
          JSON.stringify({
            data: {
              orders: {
                edges: [],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    },
    async (baseUrl) => {
      const receipt = await runLiveShopifyQualification({
        confirmDevStore: true,
        env: {
          SHOPIFY_SHOP_DOMAIN: 'acme-secret-dev.myshopify.com',
          SHOPIFY_ACCESS_TOKEN: 'shpat_mock_static_token_for_unit_test_1234',
          SHOPIFY_API_BASE_URL: baseUrl,
        },
      });

      assert.equal(receipt.schema, 'archway.flows.live-shopify-qualification-receipt.v2');
      assert.equal(receipt.qualificationScope, 'connectivity_and_read_only_prerequisite');
      assert.equal(receipt.gateAComplete, false);
      assert.equal(receipt.prerequisiteReadCoverage, 'partial_empty_store');
      assert.equal(receipt.authMode, 'static_admin_token');
      assert.equal(receipt.providerEndpointKind, 'custom_endpoint_override');
      assert.equal(receipt.requestedApiVersion, '2026-10');
      assert.equal(receipt.effectiveApiVersion, '2026-10');

      // Raw shop hostname MUST be redacted by default.
      assert.equal(receipt.shopDomain, undefined);
      assert.equal(receipt.shopDomainRedacted, true);
      assert.match(receipt.shopDomainHash, /^sha256:[0-9a-f]{16}$/);
      assert.equal(JSON.stringify(receipt).includes('acme-secret-dev.myshopify.com'), false);

      // Static token check is NOT mislabeled oauthAndListOrders.
      assert.equal(receipt.checks.oauthAndListOrders, undefined);
      assert.equal(receipt.checks.auth.status, 'passed');
      assert.equal(receipt.checks.auth.authMode, 'static_admin_token');
      assert.equal(receipt.checks.auth.oauthTokenEndpointVerified, false);

      // Exact MCP tool discovery parity verified.
      assert.equal(receipt.checks.toolsDiscovery.status, 'passed');
      assert.equal(receipt.checks.toolsDiscovery.verifiedExactToolSet, true);
      assert.equal(receipt.checks.toolsDiscovery.verifiedExactPins, true);
      assert.equal(receipt.checks.toolsDiscovery.expectedToolNames.length, 26);

      // Empty store order read MUST be skipped_empty_store (NEVER ok: true).
      assert.equal(receipt.checks.orderReadCheck.status, 'skipped_empty_store');
      assert.equal(receipt.checks.orderReadCheck.ok, undefined);

      // All 6 manual Gate A scenarios remain pending_operator_run.
      assert.equal(receipt.manualGateASteps.length, GATE_A_QUALIFICATION_PLAN.steps.length);
      assert.equal(receipt.manualGateASteps.length, 6);
      assert.ok(receipt.manualGateASteps.every((s) => s.status === 'pending_operator_run'));
    },
  );
});

test('runLiveShopifyQualification verifies oauth_client_credentials, passed orderReadCheck, unobserved API version, and --include-raw-shop opt-in', async () => {
  await withMockShopifyServer(
    ({ req, res, bodyJson }) => {
      if (req.url?.includes('/admin/oauth/access_token')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'mock_ephemeral_token_abc', expires_in: 86399 }));
        return;
      }
      if (req.url?.includes('/graphql.json')) {
        // Deliberately omit x-shopify-api-version header to verify effectiveApiVersion === 'unobserved'.
        res.writeHead(200, { 'content-type': 'application/json' });
        const query = String(bodyJson?.query ?? '');
        if (query.includes('order(id:')) {
          res.end(
            JSON.stringify({
              data: {
                order: {
                  id: 'gid://shopify/Order/9001',
                  name: '#9001',
                  email: 'buyer@example.com',
                  note: null,
                  tags: ['spend-platinum'],
                  displayFulfillmentStatus: 'UNFULFILLED',
                  displayFinancialStatus: 'PAID',
                  currentTotalPriceSet: {
                    shopMoney: { amount: '500.00', currencyCode: 'USD' },
                    presentmentMoney: { amount: '500.00', currencyCode: 'USD' },
                  },
                  customer: { id: 'gid://shopify/Customer/1' },
                  fulfillmentOrders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
                  transactions: [],
                },
              },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            data: {
              orders: {
                edges: [
                  {
                    node: {
                      id: 'gid://shopify/Order/9001',
                      name: '#9001',
                      displayFulfillmentStatus: 'UNFULFILLED',
                      displayFinancialStatus: 'PAID',
                      currentTotalPriceSet: { shopMoney: { amount: '500.00' } },
                    },
                  },
                ],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('not found');
    },
    async (baseUrl) => {
      const receipt = await runLiveShopifyQualification({
        confirmDevStore: true,
        includeRawShop: true,
        env: {
          SHOPIFY_SHOP_DOMAIN: 'acme-oauth-dev.myshopify.com',
          SHOPIFY_CLIENT_ID: 'client_id_mock_1234',
          SHOPIFY_CLIENT_SECRET: 'client_secret_mock_5678',
          SHOPIFY_API_BASE_URL: baseUrl,
        },
      });

      assert.equal(receipt.authMode, 'oauth_client_credentials');
      assert.equal(receipt.checks.auth.oauthTokenEndpointVerified, true);
      assert.equal(receipt.schema, 'archway.flows.live-shopify-qualification-receipt.v2');
      assert.equal(receipt.checks.orderReadCheck.status, 'passed');
      assert.equal(receipt.checks.orderReadCheck.currency, 'USD');
      assert.equal(receipt.prerequisiteReadCoverage, 'full');
      assert.equal(receipt.requestedApiVersion, '2026-10');
      assert.equal(receipt.effectiveApiVersion, 'unobserved');
      assert.equal(receipt.shopDomain, 'acme-oauth-dev.myshopify.com');
      assert.equal(receipt.shopDomainRedacted, false);
      assert.equal(receipt.gateAComplete, false);
    },
  );
});

test('runLiveShopifyQualification refuses to run without --confirm-dev-store', async () => {
  await assert.rejects(
    () => runLiveShopifyQualification({ confirmDevStore: false }),
    /Refusing to contact a live Shopify store without --confirm-dev-store/,
  );
});
