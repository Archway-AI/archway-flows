import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { scanRawSecrets, simulateFlowDryRun, validateFlowDefinition } from '@archwayai/flows-config';
import { validateFlow } from '@archwayai/flows-kernel-wasm';
import {
  SHOPIFY_BRIDGE_SIGNATURE_CONTEXT,
  SHOPIFY_RECIPE_CATALOG,
  STANDALONE_SHOPIFY_RECIPE_CATALOG,
  createEstateExtensionRegistry,
  exportTop25ConnectTools,
  getShopifyRecipe,
  getStandaloneShopifyRecipe,
  listShopifyRecipes,
  listStandaloneShopifyRecipes,
  signShopifyFlowsBridgeRequest,
  verifyShopifyFlowsBridgeSignature,
} from '../dist/index.js';

const CATEGORIES = new Set(['retention', 'reviews', 'orders', 'inventory', 'marketing']);
const toolPins = new Map<string, string>([
  ...Object.entries(createEstateExtensionRegistry().exportConnectToolDescriptors()).map(([name, d]) => [name, d.schemaHash] as [string, string]),
  ...exportTop25ConnectTools().map(t => [t.name, t.schemaHash] as [string, string]),
]);

test('the curated Shopify catalog lists six unique, well-formed recipes', () => {
  assert.equal(SHOPIFY_RECIPE_CATALOG.length, 6);
  assert.deepEqual(SHOPIFY_RECIPE_CATALOG.map(r => r.slug), [
    'shopify-vip-churn-rescue',
    'shopify-negative-review-escalation',
    'shopify-high-intent-crm-handoff',
    'shopify-high-value-order-hold',
    'shopify-vip-spend-tier-tagging',
    'shopify-low-inventory-restock-alert',
  ]);
  for (const recipe of SHOPIFY_RECIPE_CATALOG) {
    assert.match(recipe.slug, /^[a-z0-9][a-z0-9-]{0,62}$/);
    assert.ok(recipe.title.length > 0 && recipe.summary.length > 0 && recipe.triggerLabel.length > 0, recipe.slug);
    assert.ok(CATEGORIES.has(recipe.category), recipe.slug);
    assert.ok(Number.isSafeInteger(recipe.estimatedMinutesSaved) && recipe.estimatedMinutesSaved > 0, recipe.slug);
    assert.ok(recipe.requiredModules.every(m => /^[a-z]+$/.test(m)), recipe.slug);
  }
  assert.deepEqual(getShopifyRecipe('shopify-vip-churn-rescue')?.requiredModules, ['subscriptions', 'crm', 'helpdesk', 'campaigns']);
  assert.deepEqual(getShopifyRecipe('shopify-negative-review-escalation')?.requiredModules, ['reviews', 'crm', 'helpdesk', 'campaigns']);
  assert.deepEqual(getShopifyRecipe('shopify-high-intent-crm-handoff')?.requiredModules, ['convert', 'crm', 'campaigns']);
  for (const slug of ['shopify-high-value-order-hold', 'shopify-vip-spend-tier-tagging', 'shopify-low-inventory-restock-alert']) {
    assert.deepEqual(getShopifyRecipe(slug)?.requiredModules, []);
  }
  assert.equal(getShopifyRecipe('unknown-recipe'), undefined);
  assert.equal(getShopifyRecipe('../shopify-vip-churn-rescue'), undefined);
  assert.equal(getShopifyRecipe('Shopify-VIP'), undefined);
});

test('core Shopify recipes require no Slack workspace, contain no vault refs, and approval still gates a hold', () => {
  for (const recipe of SHOPIFY_RECIPE_CATALOG.filter(item => item.requiredModules.length === 0)) {
    assert.doesNotMatch(JSON.stringify(recipe.buildDefinition()), /slack_postMessage|slack_post_message|notify_hold|vault:/);
  }
  const hold = getShopifyRecipe('shopify-high-value-order-hold')!.buildDefinition();
  assert.deepEqual(hold.edges.filter(edge => edge.to === 'hold_fulfillment'), [
    { from: 'approve_hold', port: 'approved', to: 'hold_fulfillment' },
  ]);
});

test('standalone Shopify webhook recipes handle raw Shopify webhook payloads and normalized payloads cleanly', async () => {
  assert.equal(STANDALONE_SHOPIFY_RECIPE_CATALOG.length, 4);
  assert.equal(listStandaloneShopifyRecipes().length, 4);
  assert.equal(getStandaloneShopifyRecipe('unknown'), undefined);

  for (const recipe of STANDALONE_SHOPIFY_RECIPE_CATALOG) {
    const def = recipe.buildDefinition({ connectProfileSlug: 'acme-shop' });
    assert.equal(def.tenant.connectProfileSlug, 'acme-shop');
    assert.doesNotMatch(JSON.stringify(def), /slack_postMessage|vault:/);
    assert.deepEqual(scanRawSecrets(def), [], recipe.slug);
    const validation = validateFlowDefinition(def, { strict: true });
    assert.deepEqual(validation.findings, [], recipe.slug);
    assert.equal(validation.ok, true);
    if (process.env.FLOWS_REQUIRE_WASM === '1') {
      assert.deepEqual(await validateFlow(def), { valid: true, errors: [], warnings: [] }, recipe.slug);
    }
    for (const node of def.nodes) {
      if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') {
        assert.equal(node.schemaHash, toolPins.get(String(node.tool)), `${recipe.slug}.${node.id}`);
      }
    }
    const sim = await simulateFlowDryRun(def, { strictKernelExpr: true });
    assert.equal(sim.ok, true, `${recipe.slug}: ${JSON.stringify(sim)}`);
    assert.equal(sim.executedExternalWrites, 0);
    assert.equal(sim.finalStatus, 'succeeded');
  }

  const vipTag = getStandaloneShopifyRecipe('shopify-webhook-vip-order-tag')!.buildDefinition();
  const normalizeNode = vipTag.nodes.find(n => n.id === 'normalize_order') as unknown as { code: string };
  const runNormalize = new Function('input', normalizeNode.code) as (input: { payload: unknown }) => Record<string, unknown>;
  const rawShopifyPayload = {
    id: 9912345678,
    order_number: 5100,
    total_price: '249.95',
    currency: 'USD',
    line_items: [{ sku: 'COAT-1', quantity: 2 }],
  };
  const goldNormalized = runNormalize({ payload: rawShopifyPayload });
  assert.deepEqual(goldNormalized, {
    order_id: '9912345678',
    order_number: '5100',
    total_cents: 24995,
    currency: 'USD',
    item_count: 2,
  });
  const rawShopifyGold = await simulateFlowDryRun(vipTag, {
    strictKernelExpr: true,
    triggerPayload: rawShopifyPayload,
    pinData: { normalize_order: goldNormalized },
  });
  assert.equal(rawShopifyGold.ok, true);
  assert.deepEqual(rawShopifyGold.steps.map(s => s.nodeId), ['normalize_order', 'spend_tier', 'tag_gold']);

  const smallPayload = { order_id: 'ord_small', total_cents: 4500, currency: 'USD' };
  const smallNormalized = runNormalize({ payload: smallPayload });
  assert.equal(smallNormalized.total_cents, 4500);
  const normalizedStandard = await simulateFlowDryRun(vipTag, {
    strictKernelExpr: true,
    triggerPayload: smallPayload,
    pinData: { normalize_order: smallNormalized },
  });
  assert.equal(normalizedStandard.ok, true);
  assert.deepEqual(normalizedStandard.steps.map(s => s.nodeId), ['normalize_order', 'spend_tier', 'tag_standard']);
});

test('every recipe builds a strictly valid, secret-free definition that dry-runs cleanly', async () => {
  for (const recipe of SHOPIFY_RECIPE_CATALOG) {
    for (const options of [undefined, { connectProfileSlug: 'acme-store' }]) {
      const definition = recipe.buildDefinition(options);
      assert.equal(definition.schema, 'archway.flows.definition.v1');
      assert.equal(definition.slug, recipe.slug);
      assert.equal(definition.tenant.connectProfileSlug, options?.connectProfileSlug ?? 'store-primary');
      assert.deepEqual(scanRawSecrets(definition), [], recipe.slug);
      const validation = validateFlowDefinition(definition, { strict: true });
      assert.deepEqual(validation.findings, [], recipe.slug);
      assert.equal(validation.ok, true);
      if (process.env.FLOWS_REQUIRE_WASM === '1') {
        assert.deepEqual(await validateFlow(definition), { valid: true, errors: [], warnings: [] }, recipe.slug);
      }
      for (const node of definition.nodes) {
        if (node.type === 'connect_tool' || node.type === 'query' || node.type === 'refresh_entity') {
          assert.equal(node.schemaHash, toolPins.get(String(node.tool)), `${recipe.slug}.${node.id}`);
        }
      }
      const sim = await simulateFlowDryRun(definition, { strictKernelExpr: true });
      assert.equal(sim.ok, true, `${recipe.slug}: ${JSON.stringify(sim)}`);
      assert.equal(sim.dryRun, true);
      assert.equal(sim.executedExternalWrites, 0);
      assert.equal(sim.finalStatus, 'succeeded');
    }
  }
  const tierTagDefinition = getShopifyRecipe('shopify-vip-spend-tier-tagging')!.buildDefinition();
  const tierTagRun = await simulateFlowDryRun(tierTagDefinition, { strictKernelExpr: true });
  assert.deepEqual(tierTagRun.steps.map(s => s.nodeId), ['spend_tier', 'tag_platinum']);
  const standardRun = await simulateFlowDryRun(tierTagDefinition, {
    strictKernelExpr: true,
    triggerPayload: {
      event_id: 'evt_order_paid_small',
      properties: { order_id: 'ord_small', order_number: '1002', total_cents: 4500, currency: 'USD', financial_status: 'paid' },
    },
  });
  assert.equal(standardRun.ok, true);
  assert.deepEqual(standardRun.steps.map(s => s.nodeId), ['spend_tier', 'tag_standard']);
  assert.throws(() => SHOPIFY_RECIPE_CATALOG[0]!.buildDefinition({ connectProfileSlug: 'Bad Profile' }), /connectProfileSlug/);
});

test('recipe definitions and listings are isolated deep clones of a frozen catalog', () => {
  assert.ok(Object.isFrozen(SHOPIFY_RECIPE_CATALOG));
  for (const recipe of SHOPIFY_RECIPE_CATALOG) {
    assert.ok(Object.isFrozen(recipe));
    assert.ok(Object.isFrozen(recipe.requiredModules));
    const first = recipe.buildDefinition();
    const second = recipe.buildDefinition();
    assert.deepEqual(first, second);
    assert.notEqual(first, second);
    first.nodes[0]!.id = 'edited';
    first.tenant.connectProfileSlug = 'edited';
    assert.notEqual(recipe.buildDefinition().nodes[0]!.id, 'edited');
    assert.equal(recipe.buildDefinition().tenant.connectProfileSlug, 'store-primary');
  }
  const listed = listShopifyRecipes();
  assert.equal(listed.length, 6);
  assert.equal('buildDefinition' in listed[0]!, false);
  (listed[0]!.requiredModules as string[]).push('edited');
  (listed[0] as { title: string }).title = 'edited';
  assert.deepEqual(listShopifyRecipes()[0]!.requiredModules, ['subscriptions', 'crm', 'helpdesk', 'campaigns']);
  assert.notEqual(listShopifyRecipes()[0]!.title, 'edited');
});

const secret = 'shopify-flows-bridge-secret-material-0001';
const nowSec = 1_766_000_000;

function reference(method: string, pathname: string, shopDomain: string, shopId: string, timestamp: string, nonce: string, rawBody: string): string {
  return `v2=${createHmac('sha256', secret).update([SHOPIFY_BRIDGE_SIGNATURE_CONTEXT, method, pathname, shopDomain, shopId, timestamp, nonce, rawBody].join('\n')).digest('hex')}`;
}

test('verifyShopifyFlowsBridgeSignature accepts exact shopify-flows-bridge-v1 GET and POST signatures', () => {
  assert.equal(SHOPIFY_BRIDGE_SIGNATURE_CONTEXT, 'shopify-flows-bridge-v1');
  const get = {
    method: 'GET', pathname: '/v1/recipes/shopify', shopDomain: 'acme.myshopify.com', shopId: '548380009',
    timestamp: String(nowSec), nonce: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', rawBody: '',
  };
  const getSignature = reference(get.method, get.pathname, get.shopDomain, get.shopId, get.timestamp, get.nonce, '');
  assert.equal(signShopifyFlowsBridgeRequest({ ...get, secret }), getSignature);
  assert.deepEqual(verifyShopifyFlowsBridgeSignature({ ...get, secret, signature: getSignature, nowSec }), {
    ok: true, shopDomain: 'acme.myshopify.com', shopId: '548380009', timestampSec: nowSec,
  });

  const rawBody = JSON.stringify({ shopDomain: 'acme.myshopify.com', shopId: 'gid://shopify/Shop/548380009', enabledModules: ['reviews'] });
  const post = { ...get, method: 'POST', pathname: '/v1/recipes/shopify/shopify-high-value-order-hold/install', shopId: 'gid://shopify/Shop/548380009', rawBody };
  const postSignature = reference(post.method, post.pathname, post.shopDomain, post.shopId, post.timestamp, post.nonce, rawBody);
  const verified = verifyShopifyFlowsBridgeSignature({ ...post, secret, signature: postSignature, nowSec });
  assert.deepEqual(verified, { ok: true, shopDomain: 'acme.myshopify.com', shopId: '548380009', timestampSec: nowSec });
  assert.equal(verifyShopifyFlowsBridgeSignature({ ...post, rawBody: Buffer.from(rawBody, 'utf8'), secret, signature: postSignature, nowSec }).ok, true);
  assert.equal(verifyShopifyFlowsBridgeSignature({ ...post, secret, signature: postSignature, nowSec: nowSec + 300 }).ok, true);
  assert.equal(verifyShopifyFlowsBridgeSignature({ ...post, secret, signature: postSignature, nowSec: nowSec - 300 }).ok, true);
});

test('verifyShopifyFlowsBridgeSignature rejects tampering, stale timestamps and malformed inputs', () => {
  const base = {
    method: 'POST', pathname: '/v1/recipes/shopify/shopify-high-value-order-hold/install', shopDomain: 'acme.myshopify.com',
    shopId: '548380009', timestamp: String(nowSec), nonce: 'nonce_0123456789abcdef', rawBody: '{"shopId":"548380009"}',
  };
  const signature = signShopifyFlowsBridgeRequest({ ...base, secret });
  const verify = (overrides: Record<string, unknown>) =>
    verifyShopifyFlowsBridgeSignature({ ...base, secret, signature, nowSec, ...overrides } as Parameters<typeof verifyShopifyFlowsBridgeSignature>[0]);
  assert.equal(verify({}).ok, true);
  assert.deepEqual(verify({ shopDomain: 'other.myshopify.com' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ shopId: '548380010' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ rawBody: '{"shopId":"548380010"}' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ method: 'GET' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ pathname: '/v1/recipes/shopify/shopify-low-inventory-restock-alert/install' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ nonce: 'nonce_0123456789abcdeX' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ secret: 'another-bridge-secret-material-000000001' }), { ok: false, reason: 'signature_mismatch' });
  assert.deepEqual(verify({ nowSec: nowSec + 301 }), { ok: false, reason: 'timestamp_out_of_window' });
  assert.deepEqual(verify({ nowSec: nowSec - 301 }), { ok: false, reason: 'timestamp_out_of_window' });
  assert.deepEqual(verify({ signature: signature.replace('v2=', 'v1=') }), { ok: false, reason: 'invalid_signature_format' });
  assert.deepEqual(verify({ signature: signature.slice(3) }), { ok: false, reason: 'invalid_signature_format' });
  assert.deepEqual(verify({ signature: signature.toUpperCase() }), { ok: false, reason: 'invalid_signature_format' });
  assert.deepEqual(verify({ signature: `${signature}0` }), { ok: false, reason: 'invalid_signature_format' });
  assert.deepEqual(verify({ shopDomain: 'acme.example.com' }), { ok: false, reason: 'invalid_shop_domain' });
  assert.deepEqual(verify({ shopDomain: 'ACME.myshopify.com' }), { ok: false, reason: 'invalid_shop_domain' });
  assert.deepEqual(verify({ shopDomain: '-acme.myshopify.com' }), { ok: false, reason: 'invalid_shop_domain' });
  assert.deepEqual(verify({ shopId: '0123' }), { ok: false, reason: 'invalid_shop_id' });
  assert.deepEqual(verify({ shopId: 'gid://shopify/Customer/5' }), { ok: false, reason: 'invalid_shop_id' });
  assert.deepEqual(verify({ shopId: ' 548380009' }), { ok: false, reason: 'invalid_shop_id' });
  assert.deepEqual(verify({ timestamp: '17660000.5' }), { ok: false, reason: 'invalid_timestamp' });
  assert.deepEqual(verify({ timestamp: '' }), { ok: false, reason: 'invalid_timestamp' });
  assert.deepEqual(verify({ nonce: 'short' }), { ok: false, reason: 'invalid_nonce' });
  assert.deepEqual(verify({ nonce: 'has space 0123456789' }), { ok: false, reason: 'invalid_nonce' });
  assert.deepEqual(verify({ method: 'post' }), { ok: false, reason: 'invalid_method' });
  assert.deepEqual(verify({ pathname: 'v1/recipes/shopify' }), { ok: false, reason: 'invalid_pathname' });
  assert.deepEqual(verify({ pathname: '/v1/recipes/shopify?x=1' }), { ok: false, reason: 'invalid_pathname' });
  assert.deepEqual(verify({ secret: 'too-short' }), { ok: false, reason: 'invalid_secret' });
});
