// For an isolated Compose quickstart. Verifies draft dry-run, commerce-mcp health & discovery,
// API -> worker -> commerce-mcp Connect tool discovery, and live webhook publish + execution.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const token = process.env.ARCHWAY_FLOWS_TOKEN;
assert.ok(token, 'Set ARCHWAY_FLOWS_TOKEN for the isolated test stack');
const mcpToken = process.env.COMMERCE_MCP_TOKEN || process.env.ARCHWAY_CONNECT_TOKEN || process.env.ARCHWAY_FLOWS_BRIDGE_SECRET;
assert.ok(mcpToken, 'Set COMMERCE_MCP_TOKEN, ARCHWAY_CONNECT_TOKEN, or ARCHWAY_FLOWS_BRIDGE_SECRET');

const root = `http://127.0.0.1:${Number(process.env.FLOWS_API_PORT ?? 4101)}`;
const mcpRoot = `http://127.0.0.1:${Number(process.env.COMMERCE_MCP_PORT ?? 4105)}`;

async function apiRequest(method, path, data) {
  const response = await fetch(root + path, {
    method,
    redirect: 'error',
    headers: {
      authorization: `Bearer ${token}`,
      ...(data !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  assert.ok(response.ok, `${method} ${path} returned ${response.status}: ${text}`);
  return text ? JSON.parse(text) : undefined;
}

const slug = 'warehouse-' + randomUUID();
const title = 'Normalize a warehouse code';
const definition = {
  schema: 'archway.flows.definition.v1',
  slug,
  title,
  tenant: { connectProfileSlug: 'local' },
  trigger: { id: 'start', type: 'manual' },
  nodes: [{ id: 'shape', type: 'transform', input: {}, fields: { warehouse: { $expr: 'upper(trigger.warehouse)' } } }],
  edges: [{ from: 'start', port: 'out', to: 'shape' }],
};
const saved = await apiRequest('POST', '/v1/flows', { slug, title, definition });
assert.equal(saved.status, 'draft');
const run = await apiRequest('POST', `/v1/flows/${slug}/simulate`, { triggerPayload: { warehouse: 'pdx' } });
assert.equal(run.finalStatus, 'succeeded');
assert.equal(run.executedExternalWrites, 0);
assert.equal(run.steps[0].output.warehouse, 'PDX');

const mcpHealthRes = await fetch(`${mcpRoot}/healthz`, { signal: AbortSignal.timeout(10_000) });
assert.equal(mcpHealthRes.status, 200, 'commerce-mcp /healthz must return 200');
const mcpHealth = await mcpHealthRes.json();
assert.equal(mcpHealth.ok, true);
assert.equal(mcpHealth.service, 'archway-commerce-mcp');
assert.ok(mcpHealth.toolCount >= 38, `expected >= 38 commerce-mcp tools, got ${mcpHealth.toolCount}`);

const mcpListRes = await fetch(`${mcpRoot}/api/mcp`, {
  method: 'POST',
  headers: { authorization: `Bearer ${mcpToken}`, 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  signal: AbortSignal.timeout(10_000),
});
assert.equal(mcpListRes.status, 200, 'commerce-mcp tools/list must return 200');
const mcpListBody = await mcpListRes.json();
const mcpTools = mcpListBody.result?.tools ?? [];
assert.ok(mcpTools.some(t => t.name === 'shopify_get_order'), 'commerce-mcp missing shopify_get_order');
assert.ok(mcpTools.some(t => t.name === 'slack_post_message'), 'commerce-mcp missing slack_post_message');

const discovered = await apiRequest('GET', '/v1/connect/tools?profile=store-primary');
const shopifyOrderTool = (discovered.tools ?? []).find(t => t.name === 'shopify_get_order');
assert.ok(shopifyOrderTool && /^sha256:[0-9a-f]{64}$/.test(shopifyOrderTool.schemaHash), 'flows-api discovery missing shopify_get_order');

const liveSlug = 'shopify-smoke-' + randomUUID().slice(0, 8);
const liveFlow = {
  schema: 'archway.flows.definition.v1',
  slug: liveSlug,
  title: 'Live Shopify order lookup smoke flow',
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: { id: 'on_hook', type: 'webhook' },
  nodes: [
    {
      id: 'lookup_order',
      type: 'query',
      tool: 'shopify_get_order',
      schemaHash: shopifyOrderTool.schemaHash,
      sideEffects: 'none',
      args: { order_id: { $expr: 'trigger.order_id' } },
    },
    {
      id: 'reply',
      type: 'respond_to_webhook',
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        order_id: { $expr: 'steps.lookup_order.output.order_id' },
        order_number: { $expr: 'steps.lookup_order.output.order_number' },
        total_cents: { $expr: 'steps.lookup_order.output.total_cents' },
      },
    },
  ],
  edges: [
    { from: 'on_hook', port: 'out', to: 'lookup_order' },
    { from: 'lookup_order', port: 'out', to: 'reply' },
  ],
};
const createdLive = await apiRequest('POST', '/v1/flows', { slug: liveSlug, title: liveFlow.title, definition: liveFlow });
assert.equal(createdLive.status, 'draft');
await apiRequest('POST', `/v1/flows/${liveSlug}/publish`, { flow_version_id: createdLive.version.id });
const minted = await apiRequest('POST', `/v1/flows/${liveSlug}/webhook-token`, {});
assert.equal(minted.ok, true);
assert.ok(typeof minted.ingress_path === 'string' && minted.ingress_path.startsWith('/v1/ingress/webhooks/'));

const hookRes = await fetch(root + minted.ingress_path, {
  method: 'POST',
  redirect: 'error',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ order_id: '5678904821' }),
  signal: AbortSignal.timeout(30_000),
});
const hookText = await hookRes.text();
assert.equal(hookRes.status, 200, `live webhook returned ${hookRes.status}: ${hookText}`);
const hookBody = JSON.parse(hookText);
assert.equal(hookBody.order_id, '5678904821');
assert.equal(hookBody.total_cents, 78500);

console.log('Standalone smoke passed: draft dry-run, commerce-mcp discovery, and live webhook -> worker -> commerce-mcp execution.');
