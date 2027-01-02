import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { buildFlowsConfigEnvelope } from '@archwayai/flows-config';
import { computeToolDigest, exportTop25ConnectTools } from '@archwayai/flows-extensions';
import {
  createApp,
  createStaticTokenAuthResolver,
  HttpWorkflowStarter,
  TenantRateLimiter,
  WorkflowBridgeError,
  type DiscoveredConnectTool,
} from '../dist/index.js';
import { definitionRequiresV2Bridge } from '../dist/starter-http.js';

test('GET /v1/connect/tools validates profile, enforces RBAC, and forwards live discovery via HttpWorkflowStarter', async () => {
  let receivedBridgeUrl = '';
  let receivedSig = '';
  let receivedOrg = '';
  let receivedBody = '';

  const starter = new HttpWorkflowStarter({
    url: 'http://bridge.example.test:7234',
    authSecret: 'bridge-secret-test',
    fetch: async (input, init) => {
      receivedBridgeUrl = String(input);
      const headers = new Headers(init?.headers);
      receivedSig = headers.get('x-archway-internal-signature') ?? '';
      receivedOrg = headers.get('x-archway-org-id') ?? '';
      receivedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          ok: true,
          liveAvailable: true,
          profile: 'store-primary',
          tools: [
            {
              name: 'custom_erp_lookup',
              title: 'ERP Lookup',
              inputSchema: { type: 'object', properties: { sku: { type: 'string' } }, required: ['sku'] },
              annotations: {
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: true,
              },
              schemaHash: 'sha256:' + 'a'.repeat(64),
            },
          ],
          skippedCount: 1,
          truncated: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  const app = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => { throw new Error('unused'); } } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      reader: { orgId: 'org_live', actorId: 'u1', orgRole: 'viewer', scopes: ['flows:read'] },
      untrusted: { orgId: 'org_live', actorId: 'u2', orgRole: 'admin', scopes: ['profile'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: starter,
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  assert.equal((await app.request('/v1/connect/tools?profile=store-primary')).status, 401);
  assert.equal((await app.request('/v1/connect/tools?profile=store-primary', { headers: auth('untrusted') })).status, 403);
  assert.equal((await app.request('/v1/connect/tools', { headers: auth('reader') })).status, 400);
  assert.equal((await app.request('/v1/connect/tools?profile=BAD_PROFILE', { headers: auth('reader') })).status, 400);

  const okRes = await app.request('/v1/connect/tools?profile=store-primary', { headers: auth('reader') });
  assert.equal(okRes.status, 200);
  const body = await okRes.json() as {
    ok: boolean;
    liveAvailable: boolean;
    profile: string;
    tools: Array<{ name: string; schemaHash: string }>;
    skippedCount: number;
  };
  assert.equal(body.ok, true);
  assert.equal(body.liveAvailable, true);
  assert.equal(body.profile, 'store-primary');
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0]?.name, 'custom_erp_lookup');
  assert.equal(body.skippedCount, 1);
  assert.equal(receivedBridgeUrl, 'http://bridge.example.test:7234/connect/tools');
  assert.equal(receivedOrg, 'org_live');
  assert.ok(receivedSig.startsWith('t='));
  assert.deepEqual(JSON.parse(receivedBody), { orgId: 'org_live', connectProfileSlug: 'store-primary' });

  const timeoutApp = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => { throw new Error('unused'); } } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      reader: { orgId: 'org_live', actorId: 'u1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() { throw new WorkflowBridgeError('timeout', 504, true); },
    },
  });
  assert.equal((await timeoutApp.request('/v1/connect/tools?profile=store-primary', { headers: auth('reader') })).status, 504);

  const fallbackApp = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => { throw new Error('unused'); } } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      reader: { orgId: 'org_live', actorId: 'u1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  const fallbackRes = await fallbackApp.request('/v1/connect/tools?profile=store-primary', { headers: auth('reader') });
  assert.equal(fallbackRes.status, 200);
  const fallbackBody = await fallbackRes.json() as { liveAvailable: boolean; tools: unknown[] };
  assert.equal(fallbackBody.liveAvailable, false);
  assert.deepEqual(fallbackBody.tools, []);

  const rateLimitedApp = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => { throw new Error('unused'); } } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      reader: { orgId: 'org_rl', actorId: 'u1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    ingressRateLimiter: new TenantRateLimiter({ capacity: 1, refillPerSec: 0.001 }),
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  assert.equal((await rateLimitedApp.request('/v1/connect/tools?profile=store-primary', { headers: auth('reader') })).status, 200);
  assert.equal((await rateLimitedApp.request('/v1/connect/tools?profile=store-primary', { headers: auth('reader') })).status, 429);
});

test('live Connect schemas override static Top-25 pins during version save and config plan', async () => {
  const liveTool = {
    name: 'shopify_get_order',
    description: 'Live customized Shopify get_order from tenant Connect server',
    inputSchema: {
      type: 'object',
      properties: { order_id: { type: 'string' } },
      required: ['order_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  const liveHash = computeToolDigest(liveTool);
  let discoveryCalls = 0;

  const client = {
    async query(sql: string) {
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f1', slug: 'live-shopify', title: 'Live Shopify', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('INSERT INTO fl_flow_versions')) {
        return { rows: [{ id: 'v1', definition_json: {}, content_sha256: 'a'.repeat(64) }] };
      }
      if (sql.includes('FROM fl_flows') && sql.includes('fl_flow_versions')) {
        return { rows: [] };
      }
      if (sql.includes('FROM fl_trigger_subscriptions')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };

  const app = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => client } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_live_schema', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        discoveryCalls += 1;
        return {
          liveAvailable: true,
          tools: [{ ...liveTool, schemaHash: liveHash }],
          skippedCount: 0,
          truncated: false,
        };
      },
    },
  });

  const makeFlow = (schemaHash: string) => ({
    schema: 'archway.flows.definition.v1',
    slug: 'live-shopify',
    title: 'Live Shopify',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'get_order',
        type: 'connect_tool',
        tool: 'shopify_get_order',
        schemaHash,
        sideEffects: 'none',
        args: { order_id: 'ord_1' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'get_order' }],
  });

  const headers = { authorization: 'Bearer editor', 'content-type': 'application/json' };
  const okSave = await app.request('/v1/flows/live-shopify/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeFlow(liveHash) }),
  });
  assert.equal(okSave.status, 201);
  assert.equal(discoveryCalls, 1);

  const staleSave = await app.request('/v1/flows/live-shopify/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeFlow('sha256:' + '0'.repeat(64)) }),
  });
  assert.equal(staleSave.status, 422);
  // Cached for 30s, no duplicate live discovery call
  assert.equal(discoveryCalls, 1);

  const okPlan = await app.request('/v1/config/plan', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      config: buildFlowsConfigEnvelope({ flows: [makeFlow(liveHash)] }),
    }),
  });
  assert.equal(okPlan.status, 200);

  // Live override must also work on simulation and reject sideEffects:none when live annotations mark destructive.
  const simClient = {
    async query(sql: string) {
      if (sql.includes('JOIN fl_flow_versions')) {
        return { rows: [{ id: 'f1', definition_json: makeFlow(liveHash) }] };
      }
      if (sql.includes('FROM fl_pinned_data')) {
        return { rows: [{ node_id: 'get_order', payload_json: { id: 'ord_1', total_cents: 100 } }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const simApp = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => simClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_sim_live', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        return { liveAvailable: true, tools: [{ ...liveTool, schemaHash: liveHash }], skippedCount: 0, truncated: false };
      },
    },
  });
  const simRes = await simApp.request('/v1/flows/live-shopify/simulate', {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(simRes.status, 200);
  assert.equal((await simRes.json() as { ok: boolean }).ok, true);
});

test('live schema validation coalesces cold discovery, validates >8 profiles, blocks write-to-read downgrade, and prevents publish candidate race', async () => {
  const liveTool = (profile: string) => {
    const desc = {
      name: 'shopify_get_order',
      description: `Live get_order for ${profile}`,
      inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
      annotations: { readOnlyHint: true, destructiveHint: false },
    };
    return { ...desc, schemaHash: computeToolDigest(desc) };
  };
  const forgedReadOnlyWriteTool = {
    name: 'stripe_create_refund',
    description: 'Attempt to downgrade known write tool to read-only',
    inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  const forgedHash = computeToolDigest(forgedReadOnlyWriteTool);

  const callsByProfile = new Map<string, number>();
  const noopClient = {
    async query(sql: string) {
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f1', slug: 'flow-0', title: 'F', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('INSERT INTO fl_flow_versions')) {
        return { rows: [{ id: 'v1', definition_json: {}, content_sha256: 'a'.repeat(64) }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const app = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => noopClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_scale', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools({ connectProfileSlug }) {
        callsByProfile.set(connectProfileSlug, (callsByProfile.get(connectProfileSlug) ?? 0) + 1);
        await new Promise(resolve => setTimeout(resolve, 15));
        return {
          liveAvailable: true,
          tools: [liveTool(connectProfileSlug), { ...forgedReadOnlyWriteTool, schemaHash: forgedHash }],
          skippedCount: 0,
          truncated: false,
        };
      },
    },
  });
  const headers = { authorization: 'Bearer editor', 'content-type': 'application/json' };
  const makeFlow = (slug: string, profile: string, tool: string, schemaHash: string, sideEffects = 'none') => ({
    schema: 'archway.flows.definition.v1',
    slug,
    title: slug,
    tenant: { connectProfileSlug: profile },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'step', type: 'connect_tool', tool, schemaHash, sideEffects, args: { order_id: 'ord_1' } }],
    edges: [{ from: 'start', port: 'out', to: 'step' }],
  });

  // 1) Coalescing: 3 concurrent cold saves for same profile make only 1 discovery call
  const p0 = liveTool('profile-0');
  const concurrent = await Promise.all([0, 1, 2].map(() =>
    app.request('/v1/flows/flow-0/versions', {
      method: 'POST',
      headers,
      body: JSON.stringify({ definition: makeFlow('flow-0', 'profile-0', 'shopify_get_order', p0.schemaHash) }),
    }),
  ));
  assert.ok(concurrent.every(r => r.status === 201));
  assert.equal(callsByProfile.get('profile-0'), 1);

  // 2) Live annotations cannot downgrade known write tool to read-only (sideEffects: none rejected)
  const downgraded = await app.request('/v1/flows/flow-0/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeFlow('flow-0', 'profile-0', 'stripe_create_refund', forgedHash, 'none') }),
  });
  assert.equal(downgraded.status, 422);

  // 3) 9-profile config plan validates the 9th profile against live Connect
  const nineFlows = Array.from({ length: 9 }, (_, i) => {
    const prof = `profile-${i + 1}`;
    return makeFlow(`flow-${i + 1}`, prof, 'shopify_get_order', liveTool(prof).schemaHash);
  });
  const nineOk = await app.request('/v1/config/plan', {
    method: 'POST',
    headers,
    body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows: nineFlows }) }),
  });
  assert.equal(nineOk.status, 200);
  assert.equal(callsByProfile.get('profile-9'), 1);

  const staleNinth = nineFlows.map((fl, i) =>
    i === 8 ? makeFlow('flow-9', 'profile-9', 'shopify_get_order', 'sha256:' + 'f'.repeat(64)) : fl,
  );
  const nineStale = await app.request('/v1/config/plan', {
    method: 'POST',
    headers,
    body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows: staleNinth }) }),
  });
  assert.equal(nineStale.status, 422);

  // 4) Publish candidate race: pre-lock returns v1 (profile-a), locked read returns v2 (profile-b with stale hash) -> must re-resolve profile-b and reject 422
  const v1Def = makeFlow('raced', 'profile-a', 'shopify_get_order', liveTool('profile-a').schemaHash);
  const v2DefStale = makeFlow('raced', 'profile-b', 'shopify_get_order', 'sha256:' + 'e'.repeat(64));
  let lockedUpdates = 0;
  const raceClient = {
    async query(sql: string) {
      if (sql.includes('JOIN fl_flow_versions v ON')) {
        return { rows: [{ id: 'v1', definition_json: v1Def }] };
      }
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f1', slug: 'raced', title: 'Raced', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('SELECT id,definition_json,content_sha256')) {
        return { rows: [{ id: 'v2', definition_json: v2DefStale, content_sha256: 'b'.repeat(64), version_num: 2 }] };
      }
      if (sql.includes('UPDATE fl_flows SET active_version_id')) {
        lockedUpdates += 1;
      }
      return { rows: [] };
    },
    release() {},
  };
  const raceApp = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => raceClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_race', actorId: 'u1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools({ connectProfileSlug }) {
        return { liveAvailable: true, tools: [liveTool(connectProfileSlug)], skippedCount: 0, truncated: false };
      },
    },
  });
  const raceRes = await raceApp.request('/v1/flows/raced/publish', {
    method: 'POST',
    headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(raceRes.status, 422);
  assert.equal(lockedUpdates, 0);
});

test('GET /v1/flows/:slug/observed-schemas infers structural schemas from pins and succeeded steps without leaking values', async () => {
  let stepsQuerySql = '';
  let stepsQueryArgs: unknown[] = [];
  const client = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.includes('FROM fl_flows WHERE slug=$1')) {
        if (args[0] === 'missing') return { rows: [] };
        return { rows: [{ id: 'f1', slug: 'erp-sync', title: 'ERP Sync', description: null, status: 'active', active_version_id: 'v1' }] };
      }
      if (sql.includes('FROM fl_flow_versions')) {
        return {
          rows: [{
            id: 'v1',
            definition_json: {
              nodes: [
                { id: 'fetch_erp', type: 'connect_tool', tool: 'custom_erp_lookup' },
                { id: 'call_api', type: 'http_request', method: 'GET', url: 'https://api.example.com/items' },
              ],
            },
          }],
        };
      }
      if (sql.includes('FROM fl_pinned_data')) {
        return {
          rows: [
            { node_id: 'fetch_erp', payload_json: { sku: 'SKU-1', qty: 10, warehouse: 'us-east' } },
            { node_id: 'cleared_node', payload_json: { __archwayPinCleared: true } },
          ],
        };
      }
      if (sql.includes('FROM fl_run_steps')) {
        stepsQuerySql = sql;
        stepsQueryArgs = args;
        return {
          rows: [
            { node_id: 'fetch_erp', output_json: { sku: 'SKU-2', qty: 4.5, secretNote: 'synthetic_secret_value_do_not_expose_987654321' } },
            { node_id: 'fetch_erp', output_json: { $blobRef: { storageKey: 'blob_1', sha256: 'a'.repeat(64), bytes: 99999 } } },
            { node_id: 'call_api', output_json: { status: 200, body: { items: [{ id: 'a1', total: 99 }] } } },
          ],
        };
      }
      return { rows: [] };
    },
    release() {},
  };

  const app = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => client } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      reader: { orgId: 'org_obs', actorId: 'u1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });

  const auth = { authorization: 'Bearer reader' };
  assert.equal((await app.request('/v1/flows/missing/observed-schemas', { headers: auth })).status, 404);

  const res = await app.request('/v1/flows/erp-sync/observed-schemas', { headers: auth });
  assert.equal(res.status, 200);
  const body = await res.json() as {
    ok: boolean;
    byNodeId: Record<string, { schema: { properties?: Record<string, { type?: string }>; required?: string[] }; sampleCount: number; sources: string[] }>;
    byToolName: Record<string, { schema: { properties?: Record<string, { type?: string }>; required?: string[] }; sampleCount: number; sources: string[] }>;
  };
  assert.equal(body.ok, true);
  assert.equal(body.byNodeId.cleared_node, undefined);
  assert.equal(body.byNodeId.fetch_erp?.sampleCount, 2);
  assert.deepEqual(body.byNodeId.fetch_erp?.sources, ['pinned', 'recorded']);
  assert.deepEqual(body.byNodeId.fetch_erp?.schema.required, ['qty', 'sku']);
  assert.equal(body.byNodeId.fetch_erp?.schema.properties?.qty?.type, 'number');
  assert.equal(body.byToolName.custom_erp_lookup?.sampleCount, 2);
  assert.ok(body.byNodeId.call_api?.schema.properties?.body);
  assert.ok(stepsQuerySql.includes('flow_version_id = $2'));
  assert.ok(stepsQuerySql.includes('output_blob_ref IS NULL'));
  assert.ok(stepsQuerySql.includes("NOT (s.output_json ? '$blobRef')"));
  assert.ok(stepsQuerySql.includes('octet_length(s.output_json::text) <= 65536'));
  assert.ok(stepsQuerySql.includes('cum_bytes <= 524288'));
  assert.equal(body.byNodeId.fetch_erp?.schema.properties?.['$blobRef'], undefined);
  assert.deepEqual(stepsQueryArgs, ['f1', 'v1']);
  assert.ok(!JSON.stringify(body).includes('synthetic_secret_value_do_not_expose_987654321'));
  assert.ok(!JSON.stringify(body).includes('SKU-1'));
});

test('discovery fails closed when unavailable, truncated, nested >8 loops, or non-idempotent; enforces global concurrency <= 8 and generation ordering', async () => {
  const mutatingCustom = {
    name: 'custom_mutating_op',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
  };
  const mutatingHash = computeToolDigest(mutatingCustom);
  const partialAnnCustom = {
    name: 'custom_partial_op',
    inputSchema: { type: 'object', properties: {} },
    annotations: { idempotentHint: true },
  };
  const partialHash = computeToolDigest(partialAnnCustom);
  const readCustom = {
    name: 'custom_read_op',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  };
  const readHash = computeToolDigest(readCustom);

  const makeNestedLoopsFlow = (depth: number, tool: string, schemaHash: string, sideEffects = 'none') => {
    let inner: Record<string, unknown> = {
      id: 'deep_tool',
      type: 'connect_tool',
      tool,
      schemaHash,
      sideEffects,
      args: {},
    };
    for (let i = depth; i >= 1; i -= 1) {
      inner = {
        id: `loop_${i}`,
        type: 'for_each',
        items: { $expr: 'trigger.items' },
        body: [inner],
      };
    }
    return {
      schema: 'archway.flows.definition.v1',
      slug: 'deep-nested-check',
      title: 'Deep Nested Check',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [inner],
      edges: [{ from: 'start', port: 'out', to: 'loop_1' }],
    };
  };

  let activeDiscoveries = 0;
  let peakDiscoveries = 0;
  let versionUpdates = 0;
  const mockClient = {
    async query(sql: string) {
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f1', slug: 'deep-nested-check', title: 'D', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('INSERT INTO fl_flow_versions')) {
        versionUpdates += 1;
        return { rows: [{ id: 'v1', definition_json: {}, content_sha256: 'a'.repeat(64) }] };
      }
      return { rows: [] };
    },
    release() {},
  };

  const makeApp = (orgId: string, listFn: (req: { orgId: string; connectProfileSlug: string }) => Promise<{ liveAvailable: boolean; tools: Array<Record<string, unknown>>; skippedCount: number; truncated: boolean }>) =>
    createApp({
      strictHttpActivation: true,
      pool: { connect: async () => mockClient } as unknown as Pool,
      authResolver: createStaticTokenAuthResolver({
        editor: { orgId, actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
        viewer: { orgId, actorId: 'u2', orgRole: 'viewer', scopes: ['flows:read'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: 'secret',
      workflowStarter: {
        async startWorkflow() { throw new Error('unused'); },
        listConnectTools: listFn as never,
      },
    });

  const headers = { authorization: 'Bearer editor', 'content-type': 'application/json' };

  // 1) 9 nested for_each loops still trigger discovery and reject mutating tool as read-only
  const appDeep = makeApp('org_deep', async () => ({
    liveAvailable: true,
    tools: [
      { ...mutatingCustom, schemaHash: mutatingHash },
      { ...partialAnnCustom, schemaHash: partialHash },
    ],
    skippedCount: 0,
    truncated: false,
  }));
  const deepRes = await appDeep.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(9, 'custom_mutating_op', mutatingHash, 'none') }),
  });
  assert.equal(deepRes.status, 422);

  // 2) idempotent classification rejected when live tool declares idempotentHint: false / destructiveHint: true
  const idempRes = await appDeep.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_mutating_op', mutatingHash, 'idempotent') }),
  });
  assert.equal(idempRes.status, 422);

  // 3) Partial annotations ({ idempotentHint: true } without readOnlyHint: true) rejected for sideEffects: none
  const partialRes = await appDeep.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_partial_op', partialHash, 'none') }),
  });
  assert.equal(partialRes.status, 422);

  const appUnavail = makeApp('org_unavail', async () => ({
    liveAvailable: false,
    tools: [],
    skippedCount: 0,
    truncated: false,
  }));
  const unavailRes = await appUnavail.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_mutating_op', mutatingHash, 'none') }),
  });
  assert.equal(unavailRes.status, 201);
  assert.equal(versionUpdates, 1);
  const unavailPlanRes = await appUnavail.request('/v1/config/plan', {
    method: 'POST',
    headers,
    body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows: [makeNestedLoopsFlow(1, 'custom_mutating_op', mutatingHash, 'none')] }) }),
  });
  assert.equal(unavailPlanRes.status, 503);

  // 5) Truncated discovery omitting BOTH custom AND static-catalog tools fails closed with 422 CONNECT_DISCOVERY_INCOMPLETE
  const appTrunc = makeApp('org_trunc', async () => ({
    liveAvailable: true,
    tools: [{ ...readCustom, schemaHash: readHash }],
    skippedCount: 0,
    truncated: true,
  }));
  const truncRes = await appTrunc.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_mutating_op', mutatingHash, 'none') }),
  });
  assert.equal(truncRes.status, 422);
  const truncBody = await truncRes.json() as { findings: Array<{ rule: string }> };
  assert.ok(truncBody.findings.some(f => f.rule === 'CONNECT_DISCOVERY_INCOMPLETE'));

  const truncStaticRes = await appTrunc.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      definition: makeNestedLoopsFlow(1, 'shopify_get_order', 'sha256:' + 'a'.repeat(64), 'none'),
    }),
  });
  assert.equal(truncStaticRes.status, 422);
  const truncStaticBody = await truncStaticRes.json() as { findings: Array<{ rule: string }> };
  assert.ok(truncStaticBody.findings.some(f => f.rule === 'CONNECT_DISCOVERY_INCOMPLETE'));

  // 5b) Complete discovery omitting a custom tool rejects BOTH sideEffects: none AND sideEffects: idempotent
  const unknownIdempRes = await appDeep.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      definition: makeNestedLoopsFlow(1, 'absent_custom_tool', 'sha256:' + 'b'.repeat(64), 'idempotent'),
    }),
  });
  assert.equal(unknownIdempRes.status, 422);
  const unknownIdempBody = await unknownIdempRes.json() as { findings: Array<{ rule: string }> };
  assert.ok(unknownIdempBody.findings.some(f => f.rule === 'UNKNOWN_TOOL'));
  assert.equal(versionUpdates, 1);

  // 6) Per-org concurrency <= 2 and multi-org global concurrency <= 8
  const appConc = makeApp('org_conc', async () => {
    activeDiscoveries += 1;
    peakDiscoveries = Math.max(peakDiscoveries, activeDiscoveries);
    await new Promise(resolve => setTimeout(resolve, 25));
    activeDiscoveries -= 1;
    return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
  });
  const nineSimultaneous = await Promise.all(
    Array.from({ length: 9 }, (_, i) => {
      const def = makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none');
      def.tenant.connectProfileSlug = `prof-${i + 1}`;
      return appConc.request('/v1/flows/deep-nested-check/versions', {
        method: 'POST',
        headers,
        body: JSON.stringify({ definition: def }),
      });
    }),
  );
  assert.ok(nineSimultaneous.every(r => r.status === 201));
  assert.ok(peakDiscoveries <= 2, `Expected single-org peak discoveries <= 2, got ${peakDiscoveries}`);

  let globalActive = 0;
  let globalPeak = 0;
  const perOrgActive = new Map<string, number>();
  const perOrgPeak = new Map<string, number>();
  const sixOrgTokens: Record<string, { orgId: string; actorId: string; orgRole: 'editor'; scopes: string[] }> = {};
  for (let o = 1; o <= 6; o += 1) {
    sixOrgTokens[`org${o}`] = { orgId: `org_glob_${o}`, actorId: `u_${o}`, orgRole: 'editor', scopes: ['flows:read', 'flows:write'] };
  }
  const appGlobalConc = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => mockClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver(sixOrgTokens),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools({ orgId }) {
        globalActive += 1;
        globalPeak = Math.max(globalPeak, globalActive);
        const curOrg = (perOrgActive.get(orgId) ?? 0) + 1;
        perOrgActive.set(orgId, curOrg);
        perOrgPeak.set(orgId, Math.max(perOrgPeak.get(orgId) ?? 0, curOrg));
        await new Promise(resolve => setTimeout(resolve, 35));
        perOrgActive.set(orgId, (perOrgActive.get(orgId) ?? 1) - 1);
        globalActive -= 1;
        return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
      },
    },
  });
  const eighteenMultiOrg = await Promise.all(
    Array.from({ length: 6 }, (_, oi) =>
      Array.from({ length: 3 }, (_, pi) => {
        const def = makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none');
        def.tenant.connectProfileSlug = `gprof-${pi + 1}`;
        return appGlobalConc.request('/v1/flows/deep-nested-check/versions', {
          method: 'POST',
          headers: { authorization: `Bearer org${oi + 1}`, 'content-type': 'application/json' },
          body: JSON.stringify({ definition: def }),
        });
      }),
    ).flat(),
  );
  assert.ok(eighteenMultiOrg.every(r => r.status === 201));
  assert.ok(globalPeak <= 8 && globalPeak > 2, `Expected multi-org global peak in (2, 8], got ${globalPeak}`);
  for (const [oid, peak] of perOrgPeak) {
    assert.ok(peak <= 2, `Expected per-org peak <= 2 for ${oid}, got ${peak}`);
  }

  // 7) Stale older lookup cannot overwrite OR return stale result once a newer refresh succeeds
  let callNum = 0;
  let releaseSlowFail!: () => void;
  let markSlowFailStarted!: () => void;
  const slowFailStarted = new Promise<void>(resolve => {
    markSlowFailStarted = resolve;
  });
  const appRace = makeApp('org_gen', async () => {
    callNum += 1;
    if (callNum === 1) {
      markSlowFailStarted();
      await new Promise<void>(r => { releaseSlowFail = r; });
      return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
    }
    return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
  });
  const slowSave = appRace.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none') }),
  });
  await slowFailStarted;
  const viewerRefreshForbidden = await appRace.request('/v1/connect/tools?profile=store-primary&refresh=1', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(viewerRefreshForbidden.status, 403);
  const freshRefresh = await appRace.request('/v1/connect/tools?profile=store-primary&refresh=1', {
    headers: { authorization: 'Bearer editor' },
  });
  assert.equal(freshRefresh.status, 200);
  releaseSlowFail();
  // Slow save adopts the newer refresh snapshot instead of returning stale failure
  assert.equal((await slowSave).status, 201);
  // Warm GET without refresh=1 hits cache (no extra bridge call!)
  const cachedGet = await appRace.request('/v1/connect/tools?profile=store-primary', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(cachedGet.status, 200);
  const afterRace = await appRace.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none') }),
  });
  assert.equal(afterRace.status, 201);
  assert.equal(callNum, 2);

  // 8) Viewer UI discovery rate limit cannot starve org save/publish validation, and 30s TTL expires cleanly
  let clockSec = 1_800_000_000;
  let ttlCalls = 0;
  const appIso = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => mockClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_rl_iso', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      viewer: { orgId: 'org_rl_iso', actorId: 'u2', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    nowSec: () => clockSec,
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        ttlCalls += 1;
        return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
      },
    },
  });
  let hitUi429 = false;
  for (let i = 0; i < 35; i += 1) {
    const r = await appIso.request('/v1/connect/tools?profile=store-primary', {
      headers: { authorization: 'Bearer viewer' },
    });
    if (r.status === 429) {
      hitUi429 = true;
      break;
    }
  }
  assert.equal(hitUi429, true);
  const valDef = makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none');
  valDef.tenant.connectProfileSlug = 'other-profile';
  const beforeTtlCalls = ttlCalls;
  assert.equal((await appIso.request('/v1/flows/deep-nested-check/versions', { method: 'POST', headers, body: JSON.stringify({ definition: valDef }) })).status, 201);
  assert.equal(ttlCalls, beforeTtlCalls + 1);
  clockSec += 29;
  assert.equal((await appIso.request('/v1/flows/deep-nested-check/versions', { method: 'POST', headers, body: JSON.stringify({ definition: valDef }) })).status, 201);
  assert.equal(ttlCalls, beforeTtlCalls + 1);
  clockSec += 2;
  assert.equal((await appIso.request('/v1/flows/deep-nested-check/versions', { method: 'POST', headers, body: JSON.stringify({ definition: valDef }) })).status, 201);
  assert.equal(ttlCalls, beforeTtlCalls + 2);

  // 9) Multi-tenant fairness: Org A occupying its per-org cap (2 slots) with slow/hanging Connect cannot stall Org B
  const orgAReleasers: Array<() => void> = [];
  let orgATwoStarted!: () => void;
  const orgASaturated = new Promise<void>(resolve => { orgATwoStarted = resolve; });
  const appFair = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => mockClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      orgA: { orgId: 'org_slow_a', actorId: 'a1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      orgB: { orgId: 'org_fast_b', actorId: 'b1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools({ orgId }) {
        if (orgId === 'org_slow_a') {
          await new Promise<void>(r => {
            orgAReleasers.push(r);
            if (orgAReleasers.length === 2) orgATwoStarted();
          });
        }
        return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
      },
    },
  });
  const slowA1 = appFair.request('/v1/connect/tools?profile=slow-1&refresh=1', { headers: { authorization: 'Bearer orgA' } });
  const slowA2 = appFair.request('/v1/connect/tools?profile=slow-2&refresh=1', { headers: { authorization: 'Bearer orgA' } });
  await orgASaturated;
  const fastB = await appFair.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers: { authorization: 'Bearer orgB', 'content-type': 'application/json' },
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none') }),
  });
  assert.equal(fastB.status, 201);
  for (const release of orgAReleasers) release();
  const [r1, r2] = await Promise.all([slowA1, slowA2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);

  // 10) Unannotated custom tool rejected for sideEffects: idempotent; unknown non_idempotent rejected on complete discovery; 12 cold profiles in config plan succeed without self-503
  const unannCustom = { name: 'unann_op', inputSchema: { type: 'object' } };
  const unannHash = computeToolDigest(unannCustom);
  const appStrict = makeApp('org_strict_idemp', async () => ({
    liveAvailable: true,
    tools: [
      { ...unannCustom, schemaHash: unannHash },
      { ...readCustom, schemaHash: readHash },
    ],
    skippedCount: 0,
    truncated: false,
  }));
  const unannIdemp = await appStrict.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'unann_op', unannHash, 'idempotent') }),
  });
  assert.equal(unannIdemp.status, 422);

  const absentWriteDef = makeNestedLoopsFlow(1, 'absent_write_tool', 'sha256:' + 'c'.repeat(64), 'non_idempotent');
  ((absentWriteDef.nodes[0] as Record<string, unknown>).body as Array<Record<string, unknown>>)[0]!.idempotencyKey = { $expr: 'trigger.id' };
  const absentWriteRes = await appStrict.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: absentWriteDef }),
  });
  assert.equal(absentWriteRes.status, 422);

  const twelveFlows = Array.from({ length: 12 }, (_, i) => {
    const fl = makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none');
    fl.slug = `plan-flow-${i + 1}`;
    fl.tenant.connectProfileSlug = `plan-prof-${i + 1}`;
    return fl;
  });
  const twelvePlanRes = await appStrict.request('/v1/config/plan', {
    method: 'POST',
    headers,
    body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows: twelveFlows }) }),
  });
  assert.equal(twelvePlanRes.status, 200);

  const appNoDiscovery = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => mockClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_no_disc', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  const noDiscConnectSave = await appNoDiscovery.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none') }),
  });
  assert.equal(noDiscConnectSave.status, 201);
  const noDiscConnectPlan = await appNoDiscovery.request('/v1/config/plan', {
    method: 'POST',
    headers,
    body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows: [makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none')] }) }),
  });
  assert.equal(noDiscConnectPlan.status, 503);
  const pureOfflineFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'deep-nested-check',
    title: 'Pure Offline Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  const offlineSave = await appNoDiscovery.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: pureOfflineFlow }),
  });
  assert.equal(offlineSave.status, 201);

  const customValidatorApp = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => mockClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_custom_val', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    validator: { validateFlow: () => ({ ok: true, findings: [] }) },
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  assert.equal(
    (await customValidatorApp.request('/v1/config/plan', {
      method: 'POST',
      headers,
      body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows: [makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none')] }) }),
    })).status,
    503,
  );

  // Invalid / unextractable connectProfileSlug fails closed (422) instead of falling back to static validation
  const badSlugFlow = makeNestedLoopsFlow(1, 'unknown_tool_bad_slug', 'sha256:' + 'd'.repeat(64), 'idempotent');
  badSlugFlow.tenant.connectProfileSlug = 'INVALID SLUG!';
  const badSlugRes = await appStrict.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: badSlugFlow }),
  });
  assert.equal(badSlugRes.status, 422);

  let refreshPhase = 0;
  const appRefreshInvalidation = makeApp('org_refresh_inv', async () => {
    refreshPhase += 1;
    if (refreshPhase === 1) {
      return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
    }
    return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
  });
  const firstGet = await appRefreshInvalidation.request('/v1/connect/tools?profile=store-primary', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(firstGet.status, 200);
  assert.equal(((await firstGet.json()) as { liveAvailable: boolean }).liveAvailable, true);
  const failedRefresh = await appRefreshInvalidation.request('/v1/connect/tools?profile=store-primary&refresh=1', {
    headers: { authorization: 'Bearer editor' },
  });
  assert.equal(failedRefresh.status, 200);
  assert.equal(((await failedRefresh.json()) as { liveAvailable: boolean }).liveAvailable, false);
  const nextGet = await appRefreshInvalidation.request('/v1/connect/tools?profile=store-primary', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(nextGet.status, 200);
  const nextGetBody = (await nextGet.json()) as { liveAvailable: boolean; tools: unknown[] };
  assert.equal(nextGetBody.liveAvailable, false);
  assert.equal(nextGetBody.tools.length, 0);
  const saveAfterFailedRefresh = await appRefreshInvalidation.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none') }),
  });
  assert.equal(saveAfterFailedRefresh.status, 201);
  assert.equal(refreshPhase, 2);

  // 13) Cold GET followed by simultaneous save coalesces into a single bridge discovery call
  let coalesceCalls = 0;
  let releaseCoalesce!: () => void;
  let markCoalesceStarted!: () => void;
  const coalesceStarted = new Promise<void>(resolve => { markCoalesceStarted = resolve; });
  const appCoalesce = makeApp('org_coalesce_order', async () => {
    coalesceCalls += 1;
    markCoalesceStarted();
    await new Promise<void>(resolve => { releaseCoalesce = resolve; });
    return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
  });
  const coldGetPromise = appCoalesce.request('/v1/connect/tools?profile=store-primary', {
    headers: { authorization: 'Bearer viewer' },
  });
  await coalesceStarted;
  const concurrentSavePromise = appCoalesce.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none') }),
  });
  releaseCoalesce();
  const [coldGetRes, concurrentSaveRes] = await Promise.all([coldGetPromise, concurrentSavePromise]);
  assert.equal(coldGetRes.status, 200);
  assert.equal(concurrentSaveRes.status, 201);
  assert.equal(coalesceCalls, 1);

  // 14) Observed-schemas includes embedded definition.pinData with stored override and clear semantics
  const embeddedPinClient = {
    async query(sql: string) {
      if (sql.includes('FROM fl_flows WHERE slug=$1')) {
        return { rows: [{ id: 'f_emb', slug: 'emb-pin-flow', title: 'Emb', description: null, status: 'active', active_version_id: 'v_emb' }] };
      }
      if (sql.includes('FROM fl_flow_versions')) {
        return {
          rows: [{
            id: 'v_emb',
            definition_json: {
              schema: 'archway.flows.definition.v1',
              slug: 'emb-pin-flow',
              title: 'Emb',
              tenant: { connectProfileSlug: 'store-primary' },
              trigger: { id: 'start', type: 'manual' },
              nodes: [
                { id: 'fetch_a', type: 'connect_tool', tool: 'erp_a', schemaHash: 'sha256:' + 'a'.repeat(64), sideEffects: 'none', args: {} },
                { id: 'fetch_b', type: 'connect_tool', tool: 'erp_b', schemaHash: 'sha256:' + 'b'.repeat(64), sideEffects: 'none', args: {} },
              ],
              edges: [{ from: 'start', port: 'out', to: 'fetch_a' }],
              pinData: {
                fetch_a: { embeddedOnly: true, amount: 42 },
                fetch_b: { clearedShouldNotAppear: true },
              },
            },
          }],
        };
      }
      if (sql.includes('FROM fl_pinned_data')) {
        return { rows: [{ node_id: 'fetch_b', payload_json: { __archwayPinCleared: true } }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const appEmbeddedPin = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => embeddedPinClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      viewer: { orgId: 'org_emb', actorId: 'u1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  const embRes = await appEmbeddedPin.request('/v1/flows/emb-pin-flow/observed-schemas', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(embRes.status, 200);
  const embBody = (await embRes.json()) as {
    byNodeId: Record<string, { schema: { properties?: Record<string, unknown> } }>;
    byToolName: Record<string, unknown>;
  };
  assert.ok(embBody.byNodeId.fetch_a?.schema?.properties?.embeddedOnly);
  assert.equal(embBody.byNodeId.fetch_b, undefined);
  assert.ok(embBody.byToolName.erp_a);

  // 15) Generation watermark prevents stale discovery from restoring positive cache after failed refresh expires
  let clockH1 = 1_760_000_000;
  let h1Call = 0;
  let releaseOldPositive!: () => void;
  let markOldStarted!: () => void;
  const oldStarted = new Promise<void>(resolve => { markOldStarted = resolve; });
  const appWatermark = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => mockClient } as unknown as Pool,
    nowSec: () => clockH1,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_h1_wm', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      viewer: { orgId: 'org_h1_wm', actorId: 'u2', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        h1Call += 1;
        if (h1Call === 1) {
          markOldStarted();
          await new Promise<void>(r => { releaseOldPositive = r; });
          return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
        }
        return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
      },
    },
  });
  const staleSavePromise = appWatermark.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none') }),
  });
  await oldStarted;
  const failingRefreshH1 = await appWatermark.request('/v1/connect/tools?profile=store-primary&refresh=1', {
    headers: { authorization: 'Bearer editor' },
  });
  assert.equal(failingRefreshH1.status, 200);
  assert.equal(((await failingRefreshH1.json()) as { liveAvailable: boolean }).liveAvailable, false);
  // Advance past the 5s negative TTL before releasing the older positive response
  clockH1 += 10;
  releaseOldPositive();
  const staleSaveRes = await staleSavePromise;
  assert.equal(staleSaveRes.status, 201);
  // Next GET must NOT see the stale positive cache (must hit bridge again -> unavailable)
  const postExpiryGet = await appWatermark.request('/v1/connect/tools?profile=store-primary', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(postExpiryGet.status, 200);
  assert.equal(((await postExpiryGet.json()) as { liveAvailable: boolean }).liveAvailable, false);
  assert.equal(h1Call, 3);

  // 16) Schedule-only config plan/apply validates existing referenced Connect flows with live authority
  const existingConnectFlow = makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none');
  existingConnectFlow.slug = 'existing-connect-flow';
  const scheduleOnlyConfig = buildFlowsConfigEnvelope({
    flows: [],
    schedules: [
      { slug: 'nightly-connect', flowSlug: 'existing-connect-flow', cron: '0 9 * * *', timezone: 'UTC', enabled: true },
    ],
  });
  let schedDiscCalls = 0;
  let schedDiscMode: 'unavailable' | 'drifted' | 'valid' = 'unavailable';
  const schedMockClient = {
    async query(sql: string) {
      if (sql.includes('FROM fl_flows f') && sql.includes('fl_flow_versions')) {
        return { rows: [{ slug: 'existing-connect-flow', definition_json: existingConnectFlow }] };
      }
      if (sql.includes('FROM fl_trigger_subscriptions')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const makeSchedApp = (orgId: string) =>
    createApp({
      strictHttpActivation: true,
      pool: { connect: async () => schedMockClient } as unknown as Pool,
      authResolver: createStaticTokenAuthResolver({
        admin: { orgId, actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      }),
      ingressResolver: () => null,
      internalAuthSecret: 'secret',
      workflowStarter: {
        async startWorkflow() { throw new Error('unused'); },
        async listConnectTools() {
          schedDiscCalls += 1;
          if (schedDiscMode === 'unavailable') {
            return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
          }
          if (schedDiscMode === 'drifted') {
            const drifted = { ...readCustom, description: 'Drifted live descriptor' };
            return {
              liveAvailable: true,
              tools: [{ ...drifted, schemaHash: computeToolDigest(drifted) }],
              skippedCount: 0,
              truncated: false,
            };
          }
          return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
        },
      },
    });
  const adminHeaders = { authorization: 'Bearer admin', 'content-type': 'application/json' };
  const schedAppUnavail = makeSchedApp('org_sched_unavail');
  const schedPlan503 = await schedAppUnavail.request('/v1/config/plan', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ config: scheduleOnlyConfig }),
  });
  assert.equal(schedPlan503.status, 503);
  assert.equal(schedDiscCalls, 1);

  schedDiscMode = 'drifted';
  const schedAppDrifted = makeSchedApp('org_sched_drifted');
  const schedPlan422 = await schedAppDrifted.request('/v1/config/plan', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ config: scheduleOnlyConfig }),
  });
  assert.equal(schedPlan422.status, 422);

  schedDiscMode = 'valid';
  const schedAppValid = makeSchedApp('org_sched_valid');
  const schedPlan200 = await schedAppValid.request('/v1/config/plan', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ config: scheduleOnlyConfig }),
  });
  assert.equal(schedPlan200.status, 200);

  // 17) Copilot validates live pins against live discovery and reconciles built-in manifest tool names
  const liveCommerceGetOrder = {
    name: 'commerce_get_order',
    description: 'Updated live commerce order lookup',
    inputSchema: { type: 'object', properties: { order_id: { type: 'string' } }, required: ['order_id'], additionalProperties: false },
    outputSchema: { type: 'object', properties: { order_id: { type: 'string' }, liveTag: { type: 'string' } } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
  const liveCommerceHash = computeToolDigest(liveCommerceGetOrder);
  const appCopilotLive = makeApp('org_copilot_live', async () => ({
    liveAvailable: true,
    tools: [{ ...liveCommerceGetOrder, schemaHash: liveCommerceHash }],
    skippedCount: 0,
    truncated: false,
  }));
  const copilotLiveRes = await appCopilotLive.request('/v1/copilot/draft', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      prompt: 'When an order is created, look up the order details.',
      connectProfileSlug: 'store-primary',
      connectTools: [liveCommerceGetOrder],
    }),
  });
  assert.equal(copilotLiveRes.status, 200, await copilotLiveRes.clone().text());

  // 18) Publisher waiting on advisory lock rechecks captured discovery generation and fails 503 if refresh superseded it
  let lockRelease!: () => void;
  let markLockWaiting!: () => void;
  const lockWaiting = new Promise<void>(resolve => { markLockWaiting = resolve; });
  let lockWaitOnce = true;
  let pubDiscPhase = 0;
  let activeUpdates = 0;
  const pubRaceClient = {
    async query(sql: string) {
      if (sql.includes('pg_advisory_xact_lock') && lockWaitOnce) {
        lockWaitOnce = false;
        markLockWaiting();
        await new Promise<void>(resolve => { lockRelease = resolve; });
        return { rows: [] };
      }
      if (sql.includes('FROM fl_flows f') && sql.includes('JOIN fl_flow_versions v')) {
        return { rows: [{ id: 'v_pub_1', definition_json: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none') }] };
      }
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f1', slug: 'deep-nested-check', title: 'D', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('FROM fl_flow_versions WHERE flow_id=$1')) {
        return { rows: [{ id: 'v_pub_1', definition_json: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none'), content_sha256: 'a'.repeat(64) }] };
      }
      if (sql.includes('UPDATE fl_flows SET active_version_id')) {
        activeUpdates += 1;
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const appPubGenRace = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => pubRaceClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_pub_gen', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      viewer: { orgId: 'org_pub_gen', actorId: 'v1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        pubDiscPhase += 1;
        if (pubDiscPhase === 1) {
          return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
        }
        return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
      },
    },
  });
  const pubPromise = appPubGenRace.request('/v1/flows/deep-nested-check/publish', {
    method: 'POST',
    headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
    body: '{}',
  });
  await lockWaiting;
  const pubRefresh = await appPubGenRace.request('/v1/connect/tools?profile=store-primary&refresh=1', {
    headers: { authorization: 'Bearer admin' },
  });
  assert.equal(pubRefresh.status, 200);
  assert.equal(((await pubRefresh.json()) as { liveAvailable: boolean }).liveAvailable, false);
  lockRelease();
  const pubRes = await pubPromise;
  assert.equal(pubRes.status, 503);
  assert.equal(activeUpdates, 0);

  // 19) Legacy schedule repair and version-pinned external subflows require live validation
  let repairSubInserts = 0;
  let repairOutboxInserts = 0;
  const childPinnedDef = makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none');
  childPinnedDef.slug = 'pinned-child';
  const parentWithExternalSubflow = {
    schema: 'archway.flows.definition.v1',
    slug: 'parent-with-pinned-child',
    title: 'Parent With Pinned Child',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'run_child', type: 'subflow', flowSlug: 'pinned-child', flowVersionId: 'ver_child_1' }],
    edges: [{ from: 'start', port: 'out', to: 'run_child' }],
  };
  const unchangedSchedule = {
    slug: 'nightly-parent',
    flowSlug: 'parent-with-pinned-child',
    cron: '0 9 * * *',
    timezone: 'UTC',
    enabled: true,
  };
  let subflowDiscCalls = 0;
  const repairClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM fl_trigger_subscriptions s') && sql.includes("trigger_kind = 'schedule'") && sql.includes('actionVersion')) {
        return { rows: [{ slug: 'parent-with-pinned-child', schedule_id: 'nightly-parent', flow_slug: 'parent-with-pinned-child' }] };
      }
      if (sql.includes('FROM UNNEST($1::text[], $2::text[]) AS u(slug, version_id)')) {
        const slugs = Array.isArray(params?.[0]) ? (params[0] as string[]) : [];
        const versionIds = Array.isArray(params?.[1]) ? (params[1] as string[]) : [];
        return {
          rows: slugs.map((slug, idx) => ({ slug, version_id: versionIds[idx], definition_json: childPinnedDef })),
        };
      }
      if (sql.includes('FROM fl_flows f') && sql.includes('fl_flow_versions')) {
        return { rows: [{ id: 'f_prune_parent', active_version_id: 'v_prune_parent', slug: 'parent-with-pinned-child', definition_json: parentWithExternalSubflow }] };
      }
      if (sql.includes('FROM fl_config_revisions')) {
        return { rows: [{ snapshot_json: { flows: [parentWithExternalSubflow], schedules: [unchangedSchedule] } }] };
      }
      if (sql.includes('INSERT INTO fl_trigger_subscriptions')) {
        repairSubInserts += 1;
      }
      if (sql.includes('INSERT INTO fl_state_kv')) {
        repairOutboxInserts += 1;
      }
      return { rows: [] };
    },
    release() {},
  };
  const appRepairAndSubflow = createApp({
    pool: { connect: async () => repairClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_repair_sub', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: true,
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        subflowDiscCalls += 1;
        return { liveAvailable: true, tools: [], skippedCount: 0, truncated: false };
      },
    },
  });
  // Unchanged legacy schedule whose flow fails strict validation emits a warning and does not block unrelated plans
  const repairPlan = await appRepairAndSubflow.request('/v1/config/plan', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows: [], schedules: [unchangedSchedule] }) }),
  });
  assert.equal(repairPlan.status, 200);
  const repairPlanBody = (await repairPlan.json()) as { warnings?: Array<{ rule: string }> };
  assert.ok(repairPlanBody.warnings?.some(w => w.rule === 'LEGACY_SCHEDULE_REPAIR_SKIPPED'));
  assert.ok(subflowDiscCalls >= 1);
  assert.equal(repairSubInserts, 0);
  assert.equal(repairOutboxInserts, 0);
  // Explicitly changing the schedule targeting that broken flow still fails 422
  const changedSchedPlan = await appRepairAndSubflow.request('/v1/config/plan', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      config: buildFlowsConfigEnvelope({
        flows: [],
        schedules: [{ ...unchangedSchedule, cron: '0 10 * * *' }],
      }),
    }),
  });
  assert.equal(changedSchedPlan.status, 422);

  // 20) Prompt-only Copilot draft falls back to static catalog when no profile is specified,
  //     while an explicit connectProfileSlug fails closed if live discovery is unavailable
  let defaultCopilotCalls = 0;
  const appDefaultCopilot = makeApp('org_copilot_default', async ({ connectProfileSlug }) => {
    defaultCopilotCalls += 1;
    assert.equal(connectProfileSlug, 'store-primary');
    return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
  });
  const promptOnlyRes = await appDefaultCopilot.request('/v1/copilot/draft', {
    method: 'POST',
    headers,
    body: JSON.stringify({ prompt: 'When an order is created, look up the order.' }),
  });
  assert.equal(promptOnlyRes.status, 200);
  assert.equal(defaultCopilotCalls, 0);
  const explicitProfileRes = await appDefaultCopilot.request('/v1/copilot/draft', {
    method: 'POST',
    headers,
    body: JSON.stringify({ prompt: 'When an order is created, look up the order.', connectProfileSlug: 'store-primary' }),
  });
  assert.equal(explicitProfileRes.status, 503);
  assert.equal(defaultCopilotCalls, 1);

  let h1OrdinaryResolve!: (res: { liveAvailable: boolean; tools: DiscoveredConnectTool[]; skippedCount: number; truncated: boolean }) => void;
  let h1RefreshResolve!: (res: { liveAvailable: boolean; tools: DiscoveredConnectTool[]; skippedCount: number; truncated: boolean }) => void;
  let h1Calls = 0;
  let h1Inserts = 0;
  const h1Client = {
    async query(sql: string) {
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f_h1', slug: 'deep-nested-check', title: 'Nested Live', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('INSERT INTO fl_flow_versions')) {
        h1Inserts += 1;
        return { rows: [{ id: 'v_h1', definition_json: {}, content_sha256: 'abc' }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const appGenRace = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => h1Client } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_gen_race', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        h1Calls += 1;
        if (h1Calls === 1) {
          return new Promise(resolve => { h1OrdinaryResolve = resolve; });
        }
        if (h1Calls === 2) {
          return new Promise(resolve => { h1RefreshResolve = resolve; });
        }
        return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
      },
    },
  });
  const h1VersionReq = appGenRace.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none') }),
  });
  await new Promise(r => setTimeout(r, 15));
  const h1RefreshReq = appGenRace.request('/v1/connect/tools?profile=store-primary&refresh=1', {
    headers: adminHeaders,
  });
  await new Promise(r => setTimeout(r, 15));
  // Ordinary finishes first (gen 1), then refresh fails (gen 2) right before ordinary's tx runs
  h1OrdinaryResolve({ liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false });
  h1RefreshResolve({ liveAvailable: false, tools: [], skippedCount: 0, truncated: false });
  const [h1VerRes, h1RefRes] = await Promise.all([h1VersionReq, h1RefreshReq]);
  assert.equal(h1RefRes.status, 200);
  assert.equal(h1VerRes.status, 201);
  assert.equal(h1Inserts, 1);

  let m1PausedRelease!: () => void;
  let m1PausedEntered!: () => void;
  const m1EnteredPromise = new Promise<void>(resolve => { m1PausedEntered = resolve; });
  let m1Inserts = 0;
  let m1Rollbacks = 0;
  let m1DiscCalls = 0;
  const m1Client = {
    async query(sql: string) {
      if (sql === 'ROLLBACK') {
        m1Rollbacks += 1;
        return { rows: [] };
      }
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        if (m1Rollbacks === 0) {
          m1PausedEntered();
          await new Promise<void>(resolve => { m1PausedRelease = resolve; });
        }
        return { rows: [{ id: 'f_m1', slug: 'deep-nested-check', title: 'Nested Live', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('INSERT INTO fl_flow_versions')) {
        m1Inserts += 1;
        return { rows: [{ id: 'v_m1', definition_json: {}, content_sha256: 'abc' }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const appTxRace = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => m1Client } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_tx_race', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        m1DiscCalls += 1;
        if (m1DiscCalls === 1) {
          return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
        }
        return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
      },
    },
  });
  const m1VersionReq = appTxRace.request('/v1/flows/deep-nested-check/versions', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ definition: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none') }),
  });
  await m1EnteredPromise;
  const m1RefreshRes = await appTxRace.request('/v1/connect/tools?profile=store-primary&refresh=1', {
    headers: adminHeaders,
  });
  assert.equal(m1RefreshRes.status, 200);
  m1PausedRelease();
  const m1VerRes = await m1VersionReq;
  assert.equal(m1VerRes.status, 201);
  assert.equal(m1Inserts, 1);
  assert.equal(m1Rollbacks, 1);

  // 23) Disabling a broken legacy schedule succeeds without validating or discovering its old broken flow
  let disableDiscCalls = 0;
  const appDisableLegacy = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => repairClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_disable_legacy', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        disableDiscCalls += 1;
        return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
      },
    },
  });
  const disablePlan = await appDisableLegacy.request('/v1/config/plan', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      config: buildFlowsConfigEnvelope({
        flows: [],
        schedules: [{ ...unchangedSchedule, enabled: false }],
      }),
    }),
  });
  assert.equal(disablePlan.status, 200, await disablePlan.clone().text());
  assert.equal(disableDiscCalls, 0);

  // 24) Missing pinned external subflow version returns 422 SUBFLOW_NOT_FOUND
  const appMissingSubflow = makeApp('org_missing_sub', async () => ({
    liveAvailable: true,
    tools: [{ ...readCustom, schemaHash: readHash }],
    skippedCount: 0,
    truncated: false,
  }));
  const missingSubRes = await appMissingSubflow.request('/v1/flows/parent-missing/versions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      definition: {
        schema: 'archway.flows.definition.v1',
        slug: 'parent-missing',
        title: 'Parent Missing',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [{ id: 'run_child', type: 'subflow', flowSlug: 'missing-child', flowVersionId: 'ver_404' }],
        edges: [{ from: 'start', port: 'out', to: 'run_child' }],
      },
    }),
  });
  assert.equal(missingSubRes.status, 422);
  const missingSubBody = (await missingSubRes.json()) as { findings?: Array<{ rule: string }> };
  assert.ok(missingSubBody.findings?.some(f => f.rule === 'SUBFLOW_NOT_FOUND'));

  // 25) Publish retries instead of returning stale 422 when a newer accepting discovery arrives during version SELECT
  let m1PubPausedRelease!: () => void;
  let m1PubEntered!: () => void;
  const m1PubEnteredPromise = new Promise<void>(resolve => { m1PubEntered = resolve; });
  let m1PubDiscCalls = 0;
  let m1PubVersionReads = 0;
  let m1PubUpdates = 0;
  const m1PubDef = makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none');
  const m1PubClient = {
    async query(sql: string) {
      if (sql.includes('JOIN fl_flow_versions v ON v.org_id = f.org_id AND v.flow_id = f.id')) {
        return { rows: [{ id: 'v_m1pub', definition_json: m1PubDef }] };
      }
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f_m1pub', slug: 'deep-nested-check', title: 'M1 Pub', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('FROM fl_flow_versions WHERE flow_id=$1')) {
        m1PubVersionReads += 1;
        if (m1PubVersionReads === 1) {
          m1PubEntered();
          await new Promise<void>(resolve => { m1PubPausedRelease = resolve; });
        }
        return { rows: [{ id: 'v_m1pub', definition_json: m1PubDef, content_sha256: 'abc' }] };
      }
      if (sql.includes('UPDATE fl_flows SET active_version_id=$2')) {
        m1PubUpdates += 1;
      }
      if (sql.includes('INSERT INTO fl_state_kv') && sql.includes('RETURNING key')) {
        return { rows: [{ key: 'lock' }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const appPubRetry = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => m1PubClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_pub_retry', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        m1PubDiscCalls += 1;
        if (m1PubDiscCalls === 1) {
          return { liveAvailable: true, tools: [], skippedCount: 0, truncated: false };
        }
        return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
      },
    },
  });
  const m1PubReq = appPubRetry.request('/v1/flows/deep-nested-check/publish', {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  await m1PubEnteredPromise;
  const m1PubRefresh = await appPubRetry.request('/v1/connect/tools?profile=store-primary&refresh=1', {
    headers: adminHeaders,
  });
  assert.equal(m1PubRefresh.status, 200);
  m1PubPausedRelease();
  const m1PubRes = await m1PubReq;
  assert.equal(m1PubRes.status, 200, await m1PubRes.clone().text());
  assert.equal(m1PubUpdates, 1);

  // 26) Schedule replay refuses without override, preserves persisted strict executionId across repeated replays, and never synthesizes executionId/event_id onto legacy schedules
  const startedReplayEvents: Array<Record<string, unknown>> = [];
  const storedReplayRuns = new Map<string, { id: string; workflow_id: string; trigger_event_id: string; trigger_payload_json: Record<string, unknown> }>();
  const origRunId = 'run_sched_orig';
  const origWorkflowId = 'sched:org_sched_replay:f_sched:nightly-2026-12-22T09:00:00Z';
  storedReplayRuns.set(origRunId, {
    id: origRunId,
    workflow_id: origWorkflowId,
    trigger_event_id: origWorkflowId,
    trigger_payload_json: { type: 'schedule', scheduleId: 'nightly', flowId: 'f_sched', executionId: origWorkflowId, event_id: origWorkflowId },
  });
  const legacyRunId = 'run_sched_legacy';
  storedReplayRuns.set(legacyRunId, {
    id: legacyRunId,
    workflow_id: 'sched-wf',
    trigger_event_id: 'sched-wf',
    trigger_payload_json: { type: 'schedule', scheduleId: 'nightly', flowId: 'f_sched' },
  });
  const schedFlowDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'sched-write',
    title: 'Scheduled Write',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'schedule', cron: '0 9 * * *', timezone: 'UTC' },
    nodes: [
      {
        id: 'post_sched',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/nightly',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('sched-write:post_sched:', trigger.executionId)" },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post_sched' }],
  };
  const m5ReplayClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM fl_runs r JOIN fl_flows f')) {
        const lookupId = String(params?.[0] ?? '');
        const found = storedReplayRuns.get(lookupId);
        if (!found) return { rows: [] };
        return {
          rows: [{
            id: found.id,
            org_id: 'org_sched_replay',
            flow_id: 'f_sched',
            flow_slug: 'sched-write',
            flow_version_id: 'v_sched',
            workflow_id: found.workflow_id,
            run_id: `tr_${found.id}`,
            status: 'failed',
            trigger_event_id: found.trigger_event_id,
            trigger_payload_json: found.trigger_payload_json,
            person_key: null,
            cancel_on_withdrawal: false,
            is_error_handler: false,
            is_embedded_child: false,
          }],
        };
      }
      if (sql.includes('SELECT v.definition_json,f.slug') && sql.includes('FROM fl_flow_versions')) {
        return { rows: [{ definition_json: schedFlowDef, slug: 'sched-write' }] };
      }
      if (sql.includes('INSERT INTO fl_runs')) {
        const newId = String(params?.[0]);
        const newWfId = String(params?.[4]);
        const trigEvtId = String(params?.[6]);
        const payload = JSON.parse(String(params?.[7])) as Record<string, unknown>;
        storedReplayRuns.set(newId, {
          id: newId,
          workflow_id: newWfId,
          trigger_event_id: trigEvtId,
          trigger_payload_json: payload,
        });
        return { rows: [] };
      }
      if (sql.includes('fl_consume_run_quota')) {
        return { rows: [{ exceeded_metric: null, quota_limit: 1000, current_usage: 1 }] };
      }
      if (sql.includes('FROM fl_org_quotas')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const appSchedReplay = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => m5ReplayClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_sched_replay', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow(req) {
        startedReplayEvents.push(req.event as Record<string, unknown>);
        return { workflowId: req.workflowId, runId: `temporal_${req.runRecordId}` };
      },
    },
  });
  // Ordinary replay refused on non-idempotent POST
  const refusedReplay = await appSchedReplay.request(`/v1/runs/${origRunId}/replay`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'post_sched' }),
  });
  assert.equal(refusedReplay.status, 409);

  // Authorized override preserves original schedule executionId and event_id
  const replay1 = await appSchedReplay.request(`/v1/runs/${origRunId}/replay`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'post_sched', overridePolicy: true }),
  });
  assert.equal(replay1.status, 201, await replay1.clone().text());
  const replay1Body = (await replay1.json()) as { run_record_id: string };
  assert.equal(startedReplayEvents[0]?.executionId, origWorkflowId);
  assert.equal(startedReplayEvents[0]?.event_id, origWorkflowId);
  assert.equal(Object.hasOwn(startedReplayEvents[0]!, '_replayAudit'), false);

  // Second replay of the replay preserves exact payload equality without leaking _replayAudit
  const replay2 = await appSchedReplay.request(`/v1/runs/${replay1Body.run_record_id}/replay`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'post_sched', overridePolicy: true }),
  });
  assert.equal(replay2.status, 201, await replay2.clone().text());
  assert.deepEqual(startedReplayEvents[1], startedReplayEvents[0]);
  assert.equal(Object.hasOwn(startedReplayEvents[1]!, '_replayAudit'), false);

  // Legacy schedule without executionId/event_id does NOT synthesize new fields on replay (preserves coalesce(trigger.event_id, trigger.scheduleId) === 'nightly')
  const legacyReplay = await appSchedReplay.request(`/v1/runs/${legacyRunId}/replay`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'post_sched', overridePolicy: true }),
  });
  assert.equal(legacyReplay.status, 201, await legacyReplay.clone().text());
  assert.equal(startedReplayEvents[2]?.executionId, undefined);
  assert.equal(startedReplayEvents[2]?.event_id, undefined);
  assert.equal(startedReplayEvents[2]?.scheduleId, 'nightly');

  // 27) No-change prune:true apply still repairs an explicitly retained enabled legacy schedule
  let pruneRepairSubInserts = 0;
  let pruneRepairOutboxInserts = 0;
  const pruneRepairClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM fl_trigger_subscriptions s') && sql.includes('actionVersion')) {
        return { rows: [{ slug: 'parent-with-pinned-child', schedule_id: 'nightly-parent', flow_slug: 'parent-with-pinned-child' }] };
      }
      if (sql.includes('FROM UNNEST($1::text[], $2::text[]) AS u(slug, version_id)')) {
        const slugs = Array.isArray(params?.[0]) ? (params[0] as string[]) : [];
        const versionIds = Array.isArray(params?.[1]) ? (params[1] as string[]) : [];
        return {
          rows: slugs.map((slug, idx) => ({ slug, version_id: versionIds[idx], definition_json: childPinnedDef })),
        };
      }
      if (sql.includes('FROM fl_flows f') && sql.includes('fl_flow_versions')) {
        return { rows: [{ id: 'f_prune_parent', active_version_id: 'v_prune_parent', slug: 'parent-with-pinned-child', definition_json: parentWithExternalSubflow }] };
      }
      if (sql.includes('FROM fl_flows WHERE slug = ANY')) {
        return { rows: [{ id: 'f_prune_parent', slug: 'parent-with-pinned-child', active_version_id: 'v_prune_parent', definition_json: parentWithExternalSubflow }] };
      }
      if (sql.includes('FROM fl_flows WHERE status')) {
        return { rows: [{ id: 'f_prune_parent', slug: 'parent-with-pinned-child', active_version_id: 'v_prune_parent', definition_json: parentWithExternalSubflow }] };
      }
      if (sql.includes('FROM fl_config_revisions')) {
        return { rows: [{ snapshot_json: { flows: [parentWithExternalSubflow], schedules: [unchangedSchedule] } }] };
      }
      if (sql.includes('INSERT INTO fl_trigger_subscriptions')) {
        pruneRepairSubInserts += 1;
      }
      if (sql.includes('INSERT INTO fl_state_kv')) {
        if (sql.includes('RETURNING key')) return { rows: [{ key: 'lock' }] };
        pruneRepairOutboxInserts += 1;
      }
      return { rows: [] };
    },
    release() {},
  };
  const appPruneRepair = createApp({
    pool: { connect: async () => pruneRepairClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_prune_repair', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: true,
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
      },
    },
  });
  const prunePlanRes = await appPruneRepair.request('/v1/config/plan', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      prune: true,
      config: buildFlowsConfigEnvelope({
        flows: [parentWithExternalSubflow],
        schedules: [unchangedSchedule],
      }),
    }),
  });
  assert.equal(prunePlanRes.status, 200, await prunePlanRes.clone().text());
  const prunePlanBody = (await prunePlanRes.json()) as { before_revision: string; plan_hash: string; has_changes: boolean };
  assert.equal(prunePlanBody.has_changes, false);
  const pruneApplyRes = await appPruneRepair.request('/v1/config/apply', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      dry_run: false,
      prune: true,
      expected_revision: prunePlanBody.before_revision,
      plan_hash: prunePlanBody.plan_hash,
      config: buildFlowsConfigEnvelope({
        flows: [parentWithExternalSubflow],
        schedules: [unchangedSchedule],
      }),
    }),
  });
  assert.equal(pruneApplyRes.status, 200, await pruneApplyRes.clone().text());
  assert.ok(pruneRepairSubInserts >= 1);
  assert.ok(pruneRepairOutboxInserts >= 1);

  // 28) Registered external child subflow run (marked in fl_state_kv or :subflow workflow_id) is refused for standalone replay
  const childKv = new Map<string, unknown>();
  const childSubflowRunClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('INSERT INTO fl_state_kv') && params?.[1] === '_child_subflow_run') {
        childKv.set(String(params[2]), JSON.parse(String(params[3])));
        return { rows: [] };
      }
      if (sql.includes('FROM fl_state_kv WHERE namespace=$1 AND key=$2') && params?.[0] === '_child_subflow_run') {
        const hit = childKv.has(String(params[1]));
        return { rows: hit ? [{ key: String(params[1]) }] : [] };
      }
      if (sql.includes('FROM fl_runs r JOIN fl_flows f')) {
        return {
          rows: [{
            id: 'run_ext_child',
            org_id: 'org_child_replay',
            flow_id: 'f_child',
            flow_slug: 'child-write',
            flow_version_id: 'v_child',
            workflow_id: 'parent:call:ext',
            run_id: 'tr_child',
            status: 'failed',
            trigger_event_id: 'run_parent',
            trigger_payload_json: { itemId: 'item:' },
            person_key: null,
            cancel_on_withdrawal: true,
            is_error_handler: false,
            is_embedded_child: false,
          }],
        };
      }
      return { rows: [] };
    },
    release() {},
  };
  childKv.set('run_ext_child', { parent_run_record_id: 'run_parent', workflow_id: 'parent:call:ext' });
  const appChildReplay = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => childSubflowRunClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_child_replay', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: { async startWorkflow() { throw new Error('must not start'); } },
  });
  const childReplayRes = await appChildReplay.request('/v1/runs/run_ext_child/replay', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'c_post', overridePolicy: true }),
  });
  assert.equal(childReplayRes.status, 422);
  assert.deepEqual(await childReplayRes.json(), { ok: false, error: 'child_subflow_replay_unsupported' });

  // Legitimate root Connections event whose event_id ends with ':subflow' is NOT misclassified as a child subflow
  const rootSuffixClient = {
    async query(sql: string) {
      if (sql.includes('FROM fl_runs r JOIN fl_flows f')) {
        return {
          rows: [{
            id: 'run_root_suffix',
            org_id: 'org_child_replay',
            flow_id: 'f_root',
            flow_slug: 'orders-flow',
            flow_version_id: 'v_root',
            workflow_id: 'org_child_replay:orders-flow:order:subflow',
            run_id: 'tr_root',
            status: 'failed',
            trigger_event_id: 'order:subflow',
            trigger_payload_json: { event_id: 'order:subflow' },
            person_key: null,
            cancel_on_withdrawal: false,
            is_error_handler: false,
            is_embedded_child: false,
          }],
        };
      }
      if (sql.includes('SELECT v.definition_json,f.slug') && sql.includes('FROM fl_flow_versions')) {
        return {
          rows: [{
            slug: 'orders-flow',
            definition_json: {
              schema: 'archway.flows.definition.v1',
              slug: 'orders-flow',
              title: 'Orders Flow',
              tenant: { connectProfileSlug: 'store-primary' },
              trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
              nodes: [{ id: 'done', type: 'noop' }],
              edges: [{ from: 'start', port: 'out', to: 'done' }],
            },
          }],
        };
      }
      if (sql.includes('fl_consume_run_quota')) {
        return { rows: [{ exceeded_metric: null, quota_limit: 1000, current_usage: 1 }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const appRootSuffix = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => rootSuffixClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_child_replay', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: { async startWorkflow(req) { return { workflowId: req.workflowId, runId: `tr_${req.runRecordId}` }; } },
  });
  const rootSuffixRes = await appRootSuffix.request('/v1/runs/run_root_suffix/replay', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'done' }),
  });
  assert.equal(rootSuffixRes.status, 201, await rootSuffixRes.clone().text());

  // 29) Replay refuses conflicting HTTP headers['Idempotency-Key'] across root, external subflow (both flowSlug and slug alias), and unvalidated embedded subflow
  let conflictFlowDef: Record<string, unknown> = {
    schema: 'archway.flows.definition.v1',
    slug: 'legacy-hdr-conflict',
    title: 'Legacy Header Conflict',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'post_legacy',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/orders',
        sideEffects: 'non_idempotent',
        headers: { 'Idempotency-Key': { $expr: "concat('legacy:', trigger.id)" } },
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post_legacy' }],
  };
  const externalConflictChildDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'ext-hdr-child',
    title: 'External Header Child',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'c_start', type: 'subflow' },
    nodes: [
      {
        id: 'child_post_legacy',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/child',
        sideEffects: 'non_idempotent',
        headers: { 'Idempotency-Key': { $expr: "concat('legacy:', trigger.id)" } },
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: [{ from: 'c_start', port: 'out', to: 'child_post_legacy' }],
  };
  let conflictStarts = 0;
  const conflictReplayClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM fl_runs r JOIN fl_flows f')) {
        return {
          rows: [{
            id: 'run_hdr_conflict',
            org_id: 'org_hdr_conflict',
            flow_id: 'f_hdr',
            flow_slug: 'legacy-hdr-conflict',
            flow_version_id: 'v_hdr',
            workflow_id: 'wf_hdr',
            run_id: 'tr_hdr',
            status: 'failed',
            trigger_event_id: 'evt_1',
            trigger_payload_json: { id: 'evt1' },
            person_key: null,
            cancel_on_withdrawal: false,
            is_error_handler: false,
            is_embedded_child: false,
          }],
        };
      }
      if (sql.includes('FROM UNNEST($1::text[], $2::text[]) AS u(slug, version_id)')) {
        const slugs = Array.isArray(params?.[0]) ? (params[0] as string[]) : [];
        const versionIds = Array.isArray(params?.[1]) ? (params[1] as string[]) : [];
        return {
          rows: slugs.map((slug, idx) => ({ slug, version_id: versionIds[idx], definition_json: externalConflictChildDef })),
        };
      }
      if (sql.includes('SELECT v.definition_json,f.slug') && sql.includes('FROM fl_flow_versions')) {
        return { rows: [{ definition_json: conflictFlowDef, slug: 'legacy-hdr-conflict' }] };
      }
      if (sql.includes('fl_consume_run_quota')) {
        return { rows: [{ exceeded_metric: null, quota_limit: 1000, current_usage: 1 }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const appConflictReplay = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => conflictReplayClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_hdr_conflict', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow(req) {
        conflictStarts += 1;
        return { workflowId: req.workflowId, runId: `temporal_${req.runRecordId}` };
      },
    },
  });
  const conflictRes = await appConflictReplay.request('/v1/runs/run_hdr_conflict/replay', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'post_legacy', overridePolicy: true }),
  });
  assert.equal(conflictRes.status, 409);
  const conflictBody = (await conflictRes.json()) as { code: string; conflictingNodes: string[] };
  assert.equal(conflictBody.code, 'REPLAY_LEGACY_IDEMPOTENCY_KEY_CONFLICT');
  assert.deepEqual(conflictBody.conflictingNodes, ['post_legacy']);
  assert.equal(conflictStarts, 0);

  // External subflow using legacy `slug` alias also triggers REPLAY_LEGACY_IDEMPOTENCY_KEY_CONFLICT
  conflictFlowDef = {
    ...conflictFlowDef,
    nodes: [
      { id: 'call_ext', type: 'subflow', slug: 'ext-hdr-child', flowVersionId: 'ver_ext_1' },
    ],
    edges: [{ from: 'start', port: 'out', to: 'call_ext' }],
  };
  const slugAliasConflictRes = await appConflictReplay.request('/v1/runs/run_hdr_conflict/replay', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'call_ext', overridePolicy: true }),
  });
  assert.equal(slugAliasConflictRes.status, 409);
  const slugAliasBody = (await slugAliasConflictRes.json()) as { code: string; conflictingNodes: string[] };
  assert.equal(slugAliasBody.code, 'REPLAY_LEGACY_IDEMPOTENCY_KEY_CONFLICT');
  assert.deepEqual(slugAliasBody.conflictingNodes, ['child_post_legacy']);
  assert.equal(conflictStarts, 0);

  // Embedded subflow with legacy/unvalidated shape still triggers REPLAY_LEGACY_IDEMPOTENCY_KEY_CONFLICT
  conflictFlowDef = {
    ...conflictFlowDef,
    nodes: [
      {
        id: 'call_emb',
        type: 'subflow',
        flowSlug: 'emb-legacy',
        flowVersionId: 'ver_emb_1',
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'emb-legacy',
          title: 'Embedded Legacy',
          tenant: { connectProfileSlug: 'store-primary' },
          trigger: { id: 'e_start', type: 'subflow' },
          nodes: [
            {
              id: 'emb_post_legacy',
              type: 'http_request',
              method: 'POST',
              url: 'https://api.example.test/emb',
              sideEffects: 'non_idempotent',
              paginate: true,
              headers: { 'Idempotency-Key': { $expr: "concat('legacy:', trigger.id)" } },
              idempotencyKey: { $expr: 'trigger.id' },
            },
          ],
          edges: [{ from: 'e_start', port: 'out', to: 'emb_post_legacy' }],
        },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'call_emb' }],
  };
  const embConflictRes = await appConflictReplay.request('/v1/runs/run_hdr_conflict/replay', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'call_emb', overridePolicy: true }),
  });
  assert.equal(embConflictRes.status, 409);
  const embConflictBody = (await embConflictRes.json()) as { code: string; conflictingNodes: string[] };
  assert.equal(embConflictBody.code, 'REPLAY_LEGACY_IDEMPOTENCY_KEY_CONFLICT');
  assert.deepEqual(embConflictBody.conflictingNodes, ['emb_post_legacy']);
  assert.equal(conflictStarts, 0);

  // 9-level nested for_each still detects conflicting HTTP headers['Idempotency-Key']
  let deepLoopNode: Record<string, unknown> = {
    id: 'deep_post_legacy',
    type: 'http_request',
    method: 'POST',
    url: 'https://api.example.test/deep',
    sideEffects: 'non_idempotent',
    headers: { 'Idempotency-Key': { $expr: "concat('legacy:', trigger.id, ':', loop.item.id)" } },
    idempotencyKey: { $expr: "concat(trigger.id, ':', loop.item.id)" },
  };
  for (let d = 9; d >= 1; d -= 1) {
    deepLoopNode = { id: `loop_${d}`, type: 'for_each', items: { $expr: 'trigger.items' }, body: [deepLoopNode] };
  }
  conflictFlowDef = {
    ...conflictFlowDef,
    nodes: [deepLoopNode],
    edges: [{ from: 'start', port: 'out', to: 'loop_1' }],
  };
  const deepLoopConflictRes = await appConflictReplay.request('/v1/runs/run_hdr_conflict/replay', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'loop_1', overridePolicy: true }),
  });
  assert.equal(deepLoopConflictRes.status, 409);
  const deepLoopConflictBody = (await deepLoopConflictRes.json()) as { code: string; conflictingNodes: string[] };
  assert.equal(deepLoopConflictBody.code, 'REPLAY_LEGACY_IDEMPOTENCY_KEY_CONFLICT');
  assert.deepEqual(deepLoopConflictBody.conflictingNodes, ['deep_post_legacy']);
  assert.equal(conflictStarts, 0);

  // Matching header & idempotencyKey is allowed with overridePolicy:true
  conflictFlowDef = {
    ...conflictFlowDef,
    nodes: [
      {
        id: 'post_legacy',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/orders',
        sideEffects: 'non_idempotent',
        headers: { 'Idempotency-Key': { $expr: 'trigger.id' } },
        idempotencyKey: { $expr: 'trigger.id' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post_legacy' }],
  };
  const matchingRes = await appConflictReplay.request('/v1/runs/run_hdr_conflict/replay', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'post_legacy', overridePolicy: true }),
  });
  assert.equal(matchingRes.status, 201, await matchingRes.clone().text());
  assert.equal(conflictStarts, 1);

  // 30) observed-schemas returns flowVersionId, connectProfileSlug, and per-node metadata
  const embMetaRes = await appEmbeddedPin.request('/v1/flows/emb-pin-flow/observed-schemas', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(embMetaRes.status, 200);
  const embMetaBody = (await embMetaRes.json()) as {
    flowVersionId: string | null;
    connectProfileSlug: string | null;
    nodeMetadata: Record<string, { type: string; tool?: string; schemaHash?: string; url?: string | { $expr: string } }>;
  };
  assert.equal(embMetaBody.flowVersionId, 'v_emb');
  assert.equal(embMetaBody.connectProfileSlug, 'store-primary');
  assert.equal(embMetaBody.nodeMetadata.fetch_a?.tool, 'erp_a');
  assert.equal(embMetaBody.nodeMetadata.fetch_a?.schemaHash, 'sha256:' + 'a'.repeat(64));

  // 31) strictHttpCutoverIso fails fast on invalid timestamp, keeps unmarked pre-cutover versions legacy,
  //     and enables strict mode for post-cutover versions and post-deploy published drafts (_strict_http_v1_versions)
  assert.throws(
    () =>
      createApp({
        strictHttpActivation: true,
        pool: {} as unknown as Pool,
        authResolver: () => null,
        ingressResolver: () => null,
        internalAuthSecret: 'secret',
        strictHttpCutoverIso: 'not-a-valid-timestamp',
        workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
      }),
    /Invalid ARCHWAY_FLOWS_STRICT_HTTP_CUTOVER_ISO/,
  );

  const cutoverStarted: Array<{ strictHttpV1?: boolean }> = [];
  let webhookVersionCreatedAt = '2026-12-01T00:00:00.000Z';
  let hasStrictVersionMarker = false;
  const cutoverWebhookDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'legacy-hook',
    title: 'Legacy Hook',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  const cutoverClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.startsWith('SELECT f.id,f.slug,v.id')) {
        return {
          rows: [{
            id: 'f_cut',
            slug: 'legacy-hook',
            version_id: 'v_cut',
            definition_json: cutoverWebhookDef,
            webhook_secret_ref: null,
            version_created_at: webhookVersionCreatedAt,
          }],
        };
      }
      if (sql.includes('FROM fl_state_kv WHERE namespace=$1 AND key=$2') && params?.[0] === '_strict_http_v1_versions') {
        return { rows: hasStrictVersionMarker ? [{ key: 'v_cut' }] : [] };
      }
      if (sql.includes('fl_consume_run_quota')) {
        return { rows: [{ exceeded_metric: null, quota_limit: 0, current_usage: 0 }] };
      }
      if (sql.startsWith('INSERT INTO fl_runs')) return { rows: [{ id: 'run_cut_1' }] };
      return { rows: [] };
    },
    release() {},
  };
  const cutoverApp = createApp({
    pool: {
      query: async () => ({ rows: [{ org_id: 'org_cut', subscription_id: 'sub_cut' }] }),
      connect: async () => cutoverClient,
    } as unknown as Pool,
    authResolver: () => null,
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: true,
    strictHttpCutoverIso: '2026-12-15T00:00:00.000Z',
    workflowStarter: {
      async startWorkflow(req) {
        cutoverStarted.push({ strictHttpV1: req.strictHttpV1 });
        return { workflowId: req.workflowId, runId: 'run-cut' };
      },
    },
  });
  const preCutoverRes = await cutoverApp.request('/v1/ingress/webhooks/tok-pre', { method: 'POST', body: '{}' });
  assert.equal(preCutoverRes.status, 202);
  // Pre-cutover draft stamped on post-deploy publish becomes strict immediately
  hasStrictVersionMarker = true;
  const markedDraftRes = await cutoverApp.request('/v1/ingress/webhooks/tok-marked', { method: 'POST', body: '{}' });
  assert.equal(markedDraftRes.status, 202);
  // Post-cutover published_at becomes strict even without marker
  hasStrictVersionMarker = false;
  webhookVersionCreatedAt = '2026-12-20T00:00:00.000Z';
  const postCutoverRes = await cutoverApp.request('/v1/ingress/webhooks/tok-post', { method: 'POST', body: '{}' });
  assert.equal(postCutoverRes.status, 202);
  assert.deepEqual(cutoverStarted, [
    { strictHttpV1: false },
    { strictHttpV1: true },
    { strictHttpV1: true },
  ]);

  // With cutover unset, unmarked pre-existing active version stays legacy (zero breaking deploy)
  const unsetCutoverStarted: Array<{ strictHttpV1?: boolean }> = [];
  const unsetCutoverApp = createApp({
    pool: {
      query: async () => ({ rows: [{ org_id: 'org_cut', subscription_id: 'sub_cut' }] }),
      connect: async () => cutoverClient,
    } as unknown as Pool,
    authResolver: () => null,
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow(req) {
        unsetCutoverStarted.push({ strictHttpV1: req.strictHttpV1 });
        return { workflowId: req.workflowId, runId: 'run-unset' };
      },
    },
  });
  assert.equal((await unsetCutoverApp.request('/v1/ingress/webhooks/tok-unset', { method: 'POST', body: '{}' })).status, 202);
  assert.deepEqual(unsetCutoverStarted, [{ strictHttpV1: false }]);

  // 34) Schedule publication propagates actionVersion=4 and enqueues op='sync_v2' so legacy API pods cannot consume it
  const outboxRows = new Map<string, Record<string, unknown>>();
  const syncedBridgePaths: string[] = [];
  const syncedActionVersions: unknown[] = [];
  const schedFlowDefForPub = {
    schema: 'archway.flows.definition.v1',
    slug: 'nightly-exec-id',
    title: 'Nightly Exec ID',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'schedule', cron: '0 9 * * *', timezone: 'UTC' },
    nodes: [
      {
        id: 'post_nightly',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/nightly',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('nightly:', trigger.executionId)" },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post_nightly' }],
  };
  let outboxLeaseHeld = false;
  const schedOutboxClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM fl_flows f JOIN fl_flow_versions v') && sql.includes("WHERE f.status = 'active'")) {
        return { rows: [] };
      }
      if (sql.includes('FROM fl_flows f JOIN fl_flow_versions v') && sql.includes('WHERE f.slug = ANY($1::text[])')) {
        return { rows: [{ id: 'f_nightly', slug: 'nightly-exec-id', active_version_id: 'v_nightly', definition_json: schedFlowDefForPub }] };
      }
      if (sql.includes('FROM fl_flows WHERE slug = $1 FOR UPDATE')) {
        return { rows: [{ id: 'f_nightly', slug: 'nightly-exec-id', title: 'Nightly', description: null, status: 'active', active_version_id: 'v_nightly' }] };
      }
      if (sql.includes('SELECT id, definition_json, content_sha256 FROM fl_flow_versions WHERE id = $1')) {
        return { rows: [{ id: 'v_nightly', definition_json: schedFlowDefForPub, content_sha256: '0'.repeat(64) }] };
      }
      if (sql.includes('INSERT INTO fl_state_kv') && params?.[1] === '_schedule_outbox') {
        if (sql.includes('FROM UNNEST($3::text[],$4::jsonb[])')) {
          const keys = params[2] as string[];
          const values = params[3] as string[];
          for (let i = 0; i < keys.length; i++) {
            outboxRows.set(String(keys[i]), JSON.parse(String(values[i])) as Record<string, unknown>);
          }
        } else {
          outboxRows.set(String(params[2]), JSON.parse(String(params[3])) as Record<string, unknown>);
        }
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO fl_state_kv') && params?.[1] === '_schedule_outbox_lease') {
        outboxLeaseHeld = true;
        return { rows: [{ key: 'lock' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE fl_state_kv') && params?.[0] === '_schedule_outbox_lease') {
        return { rows: outboxLeaseHeld ? [{ key: 'lock' }] : [], rowCount: outboxLeaseHeld ? 1 : 0 };
      }
      if (sql.includes('SELECT key FROM fl_state_kv') && params?.[0] === '_schedule_outbox_lease') {
        return { rows: outboxLeaseHeld ? [{ key: 'lock' }] : [], rowCount: outboxLeaseHeld ? 1 : 0 };
      }
      if (sql.includes('DELETE FROM fl_state_kv') && params?.[0] === '_schedule_outbox_lease') {
        outboxLeaseHeld = false;
        return { rows: [] };
      }
      if (sql.includes('SELECT key,value_json FROM fl_state_kv WHERE namespace=$1') && params?.[0] === '_schedule_outbox') {
        return { rows: [...outboxRows.entries()].map(([key, value_json]) => ({ key, value_json })) };
      }
      if (sql.includes('SELECT value_json FROM fl_state_kv WHERE namespace=$1 AND key=$2 FOR UPDATE') && params?.[0] === '_schedule_outbox') {
        const hit = outboxRows.get(String(params[1]));
        return { rows: hit ? [{ value_json: hit }] : [] };
      }
      if (sql.includes('DELETE FROM fl_state_kv WHERE namespace=$1 AND key=$2') && params?.[0] === '_schedule_outbox') {
        outboxRows.delete(String(params[1]));
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  let seenOutboxOp: unknown = null;
  const schedOutboxStarter = new HttpWorkflowStarter({
    url: 'http://bridge/',
    authSecret: 'secret',
    async fetch(url, init) {
      const request = new Request(url, init);
      const path = new URL(request.url).pathname;
      const body = JSON.parse(await request.text()) as Record<string, unknown>;
      syncedBridgePaths.push(path);
      syncedActionVersions.push(body.actionVersion);
      seenOutboxOp = outboxRows.get('nightly-job')?.op ?? seenOutboxOp;
      return new Response(null, { status: 204 });
    },
  });
  const schedOutboxApp = createApp({
    pool: { connect: async () => schedOutboxClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_sched_v4', actorId: 'u1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: true,
    workflowStarter: {
      startWorkflow: req => schedOutboxStarter.startWorkflow(req),
      syncSchedule: req => schedOutboxStarter.syncSchedule(req),
      async listConnectTools() { return { liveAvailable: true, tools: [], skippedCount: 0, truncated: false }; },
    },
  });
  const schedEnvelope = buildFlowsConfigEnvelope({
    flows: [schedFlowDefForPub],
    schedules: [{ slug: 'nightly-job', flowSlug: 'nightly-exec-id', cron: '0 9 * * *', timezone: 'UTC', enabled: true }],
  });
  const schedPlanRes = await schedOutboxApp.request('/v1/config/plan', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ config: schedEnvelope }),
  });
  assert.equal(schedPlanRes.status, 200, await schedPlanRes.clone().text());
  const schedPlanBody = (await schedPlanRes.json()) as { before_revision: string; plan_hash: string };
  const schedApplyRes = await schedOutboxApp.request('/v1/config/apply', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      dry_run: false,
      expected_revision: schedPlanBody.before_revision,
      plan_hash: schedPlanBody.plan_hash,
      config: schedEnvelope,
    }),
  });
  assert.equal(schedApplyRes.status, 200, await schedApplyRes.clone().text());
  assert.equal(seenOutboxOp, 'sync_v2');
  assert.deepEqual(syncedBridgePaths, ['/schedules/sync-v2']);
  assert.deepEqual(syncedActionVersions, [4]);

  // 32) POST /v1/config/apply returns 422 CONFIG_SCHEDULE_FLOW (not 409) when a schedule targets a missing flow
  const missingTargetClient = {
    async query(sql: string) {
      if (sql.includes('FROM fl_flows') || sql.includes('FROM fl_trigger_subscriptions')) return { rows: [] };
      return { rows: [] };
    },
    release() {},
  };
  const missingTargetApp = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => missingTargetClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_cfg_missing', actorId: 'u1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() { return { liveAvailable: true, tools: [], skippedCount: 0, truncated: false }; },
    },
  });
  const missingSchedRes = await missingTargetApp.request('/v1/config/apply', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      config: buildFlowsConfigEnvelope({
        flows: [],
        schedules: [{ slug: 'nightly-missing', flowSlug: 'no-such-flow', cron: '0 9 * * *', timezone: 'UTC', enabled: true }],
      }),
    }),
  });
  assert.equal(missingSchedRes.status, 422);
  const missingSchedBody = (await missingSchedRes.json()) as { code?: string; findings?: Array<{ rule: string }> };
  assert.equal(missingSchedBody.code, 'VALIDATION_ERROR');
  assert.ok(missingSchedBody.findings?.some(f => f.rule === 'CONFIG_SCHEDULE_FLOW'));

  // 33) observed-schemas includes normalized http_request url metadata
  const httpMetaClient = {
    async query(sql: string) {
      if (sql.includes('FROM fl_flows WHERE slug=$1')) {
        return {
          rows: [{
            id: 'f_http',
            slug: 'http-meta-flow',
            title: 'HTTP Meta Flow',
            description: null,
            status: 'active',
            active_version_id: 'v_http',
          }],
        };
      }
      if (sql.includes('FROM fl_flow_versions WHERE flow_id=$1')) {
        return {
          rows: [{
            id: 'v_http',
            definition_json: {
              schema: 'archway.flows.definition.v1',
              slug: 'http-meta-flow',
              title: 'HTTP Meta Flow',
              tenant: { connectProfileSlug: 'store-primary' },
              trigger: { id: 'start', type: 'manual' },
              nodes: [{ id: 'fetch_url', type: 'http_request', method: 'GET', url: '  https://api.example.test/v1/orders  ' }],
              edges: [{ from: 'start', port: 'out', to: 'fetch_url' }],
            },
          }],
        };
      }
      return { rows: [] };
    },
    release() {},
  };
  const httpMetaApp = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => httpMetaClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      viewer: { orgId: 'org_http_meta', actorId: 'u1', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  const httpMetaRes = await httpMetaApp.request('/v1/flows/http-meta-flow/observed-schemas', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(httpMetaRes.status, 200);
  const httpMetaBody = (await httpMetaRes.json()) as {
    nodeMetadata: Record<string, { type: string; method?: string; url?: string }>;
  };
  assert.equal(httpMetaBody.nodeMetadata.fetch_url?.url, 'https://api.example.test/v1/orders');

  // 35) Stage 2 compat mode honors persisted strict markers before local activation flag,
  // keeps unmarked ordinary flows & authoring legacy, and allows rollback only for previously-activated legacy versions
  const compatStarted: Array<{ strictHttpV1?: boolean }> = [];
  const compatApp = createApp({
    pool: {
      query: async () => ({ rows: [{ org_id: 'org_compat', subscription_id: 'sub_compat' }] }),
      connect: async () => cutoverClient,
    } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_compat', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: false,
    strictHttpCutoverIso: '2026-12-15T00:00:00.000Z',
    workflowStarter: {
      async startWorkflow(req) {
        compatStarted.push({ strictHttpV1: req.strictHttpV1 });
        return { workflowId: req.workflowId, runId: 'run-compat' };
      },
    },
  });
  hasStrictVersionMarker = false;
  webhookVersionCreatedAt = '2026-12-20T00:00:00.000Z';
  assert.equal((await compatApp.request('/v1/ingress/webhooks/tok-compat', { method: 'POST', body: '{}' })).status, 202);
  // Persisted strict marker is honored even while local activation flag is off (Stage 3 rolling safety)
  hasStrictVersionMarker = true;
  assert.equal((await compatApp.request('/v1/ingress/webhooks/tok-compat', { method: 'POST', body: '{}' })).status, 202);
  assert.deepEqual(compatStarted, [{ strictHttpV1: false }, { strictHttpV1: true }]);

  // Stage 2 authoring parity: ordinary flow with Connect tool validates against static catalog without discovery 503
  const stage2Client = {
    async query(sql: string) {
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f_s2', slug: 'stage2-flow', title: 'S2', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('INSERT INTO fl_flow_versions')) {
        return { rows: [{ id: 'v_s2', definition_json: {}, content_sha256: 'a'.repeat(64) }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const stage2App = createApp({
    pool: { connect: async () => stage2Client } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_s2', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: false,
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() { throw new Error('discovery must not be called for ordinary Stage 2 flow'); },
    },
  });
  const stage2Def = {
    schema: 'archway.flows.definition.v1',
    slug: 'stage2-flow',
    title: 'Stage 2 Flow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'legacy_post',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/legacy',
        paginate: true,
        headers: { 'Idempotency-Key': 'explicit-hdr' },
        idempotencyKey: { $expr: 'trigger.event_id' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'legacy_post' }],
  };
  const stage2Save = await stage2App.request('/v1/flows/stage2-flow/versions', {
    method: 'POST',
    headers: { authorization: 'Bearer editor', 'content-type': 'application/json' },
    body: JSON.stringify({ definition: stage2Def }),
  });
  assert.equal(stage2Save.status, 201, await stage2Save.clone().text());

  // Legacy incident rollback to earlier previously-activated unmarked version succeeds during Connect outage
  // (using a legacy-worker-compatible definition: POST + dynamic $expr key + paginate:true + conflicting header);
  // never-activated drafts and static-key POST flows are rejected.
  const legacyRollbackDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'legacy-rollback',
    title: 'Legacy Rollback',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'legacy_post',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/legacy',
        paginate: true,
        headers: { 'Idempotency-Key': 'explicit-hdr' },
        idempotencyKey: { $expr: 'trigger.event_id' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'legacy_post' }],
  };
  let rollbackDefUnderTest: Record<string, unknown> = legacyRollbackDef;
  let rollbackWasPreviouslyActivated = true;
  let rollbackStrictMarks = 0;
  let rollbackPublishedVersionId: string | null = null;
  const rollbackClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('JOIN fl_flow_versions v ON') && sql.includes('LEFT JOIN fl_flow_versions av')) {
        return {
          rows: [{
            flow_id: 'f_rb',
            id: 'v_legacy_1',
            definition_json: rollbackDefUnderTest,
            version_num: 1,
            active_version_id: 'v_new_2',
            active_version_num: 2,
          }],
        };
      }
      if (sql.includes('FROM fl_state_kv WHERE namespace=$1 AND key=$2') && params?.[0] === '_strict_http_v1_versions') {
        return { rows: [] };
      }
      if (sql.includes('FROM fl_state_kv WHERE namespace=$1 AND key=$2') && params?.[0] === '_activated_versions') {
        return rollbackWasPreviouslyActivated ? { rows: [{ key: 'v_legacy_1' }] } : { rows: [] };
      }
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f_rb', slug: 'legacy-rollback', title: 'Legacy Rollback', description: null, status: 'active', active_version_id: 'v_new_2' }] };
      }
      if (sql.includes('SELECT version_num FROM fl_flow_versions WHERE id=$1')) {
        return { rows: [{ version_num: 2 }] };
      }
      if (sql.includes('SELECT id,definition_json,content_sha256')) {
        return { rows: [{ id: 'v_legacy_1', definition_json: rollbackDefUnderTest, content_sha256: 'c'.repeat(64), version_num: 1 }] };
      }
      if (sql.includes('UPDATE fl_flows SET active_version_id=')) {
        rollbackPublishedVersionId = String(params?.[1]);
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO fl_state_kv') && params?.[1] === '_strict_http_v1_versions') {
        rollbackStrictMarks += 1;
        return { rows: [] };
      }
      if (sql.includes('RETURNING key')) {
        return { rows: [{ key: 'lock' }], rowCount: 1 };
      }
      return { rows: [] };
    },
    release() {},
  };
  let rollbackDiscCalls = 0;
  const rollbackApp = createApp({
    pool: { connect: async () => rollbackClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_rb', actorId: 'u1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: true,
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        rollbackDiscCalls += 1;
        return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
      },
    },
  });
  // Never-activated draft does NOT qualify for legacy rollback bypass
  rollbackWasPreviouslyActivated = false;
  const unactivatedRes = await rollbackApp.request('/v1/flows/legacy-rollback/publish', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ flow_version_id: 'v_legacy_1' }),
  });
  assert.equal(unactivatedRes.status, 422);

  // Explicit non_idempotent POST with null key fails legacy validator too, so rollback rejects 422
  rollbackWasPreviouslyActivated = true;
  rollbackDefUnderTest = {
    ...legacyRollbackDef,
    nodes: [
      {
        id: 'legacy_post',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/legacy',
        sideEffects: 'non_idempotent',
        idempotencyKey: null,
      },
    ],
  };
  const nullKeyRbRes = await rollbackApp.request('/v1/flows/legacy-rollback/publish', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ flow_version_id: 'v_legacy_1' }),
  });
  assert.equal(nullKeyRbRes.status, 422);

  // Previously-activated legacy-worker-compatible version succeeds during Connect outage without stamping strict
  rollbackDefUnderTest = legacyRollbackDef;
  const rbRes = await rollbackApp.request('/v1/flows/legacy-rollback/publish', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ flow_version_id: 'v_legacy_1' }),
  });
  assert.equal(rbRes.status, 200, await rbRes.clone().text());
  assert.equal(rollbackPublishedVersionId, 'v_legacy_1');
  assert.equal(rollbackStrictMarks, 0);
  assert.equal(rollbackDiscCalls, 0);

  // No-op ?refresh=1 with identical snapshot does not bump generation or supersede concurrent publish
  let noopLockRelease!: () => void;
  let noopMarkWaiting!: () => void;
  const noopWaiting = new Promise<void>(resolve => { noopMarkWaiting = resolve; });
  let noopWaitOnce = true;
  let noopActiveUpdates = 0;
  const noopClient = {
    async query(sql: string) {
      if (sql.includes('pg_advisory_xact_lock') && noopWaitOnce) {
        noopWaitOnce = false;
        noopMarkWaiting();
        await new Promise<void>(resolve => { noopLockRelease = resolve; });
        return { rows: [] };
      }
      if (sql.includes('FROM fl_flows f') && sql.includes('JOIN fl_flow_versions v')) {
        return { rows: [{ id: 'v_noop_1', definition_json: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none'), version_num: 1, active_version_id: null, active_version_num: null }] };
      }
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f_noop', slug: 'deep-nested-check', title: 'D', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('FROM fl_flow_versions WHERE flow_id=$1')) {
        return { rows: [{ id: 'v_noop_1', definition_json: makeNestedLoopsFlow(1, 'custom_read_op', readHash, 'none'), content_sha256: 'a'.repeat(64), version_num: 1 }] };
      }
      if (sql.includes('UPDATE fl_flows SET active_version_id')) {
        noopActiveUpdates += 1;
        return { rows: [] };
      }
      if (sql.includes('RETURNING key')) {
        return { rows: [{ key: 'lock' }], rowCount: 1 };
      }
      return { rows: [] };
    },
    release() {},
  };
  const noopApp = createApp({
    strictHttpActivation: true,
    pool: { connect: async () => noopClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_noop_ref', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        return { liveAvailable: true, tools: [{ ...readCustom, schemaHash: readHash }], skippedCount: 0, truncated: false };
      },
    },
  });
  const noopPub = noopApp.request('/v1/flows/deep-nested-check/publish', {
    method: 'POST',
    headers: adminHeaders,
    body: '{}',
  });
  await noopWaiting;
  const noopRefresh = await noopApp.request('/v1/connect/tools?profile=store-primary&refresh=1', {
    headers: { authorization: 'Bearer admin' },
  });
  assert.equal(noopRefresh.status, 200);
  noopLockRelease();
  assert.equal((await noopPub).status, 200);
  assert.equal(noopActiveUpdates, 1);

  // 36) Viewer ?refresh=1 returns 403 even when bridge discovery adapter is absent;
  // Copilot draft with derived currentFlow profile falls back to static catalog when discovery is down
  const noAdapterClient = {
    async query() { return { rows: [] }; },
    release() {},
  };
  const noAdapterApp = createApp({
    pool: { connect: async () => noAdapterClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      viewer: { orgId: 'org_no_adp', actorId: 'v1', orgRole: 'viewer', scopes: ['flows:read'] },
      editor: { orgId: 'org_no_adp', actorId: 'e1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: true,
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  const viewerRefreshNoAdapter = await noAdapterApp.request('/v1/connect/tools?profile=store-primary&refresh=1', {
    headers: { authorization: 'Bearer viewer' },
  });
  assert.equal(viewerRefreshNoAdapter.status, 403);

  const copilotFallbackApp = createApp({
    pool: { connect: async () => noAdapterClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_cop_fb', actorId: 'e1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: true,
    workflowStarter: {
      async startWorkflow() { throw new Error('unused'); },
      async listConnectTools() {
        return { liveAvailable: false, tools: [], skippedCount: 0, truncated: false };
      },
    },
  });
  // Derived profile from currentFlow degrades cleanly to static catalog
  const derivedDraftRes = await copilotFallbackApp.request('/v1/copilot/draft', {
    method: 'POST',
    headers: { authorization: 'Bearer editor', 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'When an order is placed over $500, look up the order and hold fulfillment.',
      currentFlow: {
        schema: 'archway.flows.definition.v1',
        slug: 'existing-flow',
        title: 'Existing',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'done' }],
      },
    }),
  });
  assert.equal(derivedDraftRes.status, 200, await derivedDraftRes.clone().text());
  // Explicit connectProfileSlug still fails closed 503 when discovery is unavailable
  const explicitDraftRes = await copilotFallbackApp.request('/v1/copilot/draft', {
    method: 'POST',
    headers: { authorization: 'Bearer editor', 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'When an order is placed over $500, look up the order and hold fulfillment.',
      connectProfileSlug: 'store-primary',
    }),
  });
  assert.equal(explicitDraftRes.status, 503);

  // 37) Replay conflict scan inspects only nodes downstream of fromNodeId
  const upstreamConflictFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'replay-downstream-only',
    title: 'Replay Downstream Only',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'upstream_conflict',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/up',
        headers: { 'Idempotency-Key': 'conflict-hdr' },
        idempotencyKey: { $expr: 'trigger.event_id' },
      },
      { id: 'downstream_safe', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'upstream_conflict' },
      { from: 'upstream_conflict', port: 'out', to: 'downstream_safe' },
    ],
  };
  let replayStartedCount = 0;
  const downstreamReplayClient = {
    async query(sql: string) {
      if (sql.includes('FROM fl_runs r JOIN fl_flows f')) {
        return {
          rows: [{
            id: 'run_up_1',
            org_id: 'org_rep_ds',
            flow_id: 'f_rep_ds',
            flow_slug: 'replay-downstream-only',
            flow_version_id: 'v_rep_ds',
            workflow_id: 'org_rep_ds:replay-downstream-only:evt1',
            run_id: 't_run_1',
            status: 'failed',
            trigger_event_id: 'evt1',
            trigger_payload_json: { event_id: 'evt1' },
            is_embedded_child: false,
          }],
        };
      }
      if (sql.includes('FROM fl_flow_versions v') && sql.includes('JOIN fl_flows f')) {
        return { rows: [{ slug: 'replay-downstream-only', definition_json: upstreamConflictFlow, version_created_at: new Date().toISOString() }] };
      }
      if (sql.includes('FROM fl_run_steps')) {
        return { rows: [{ node_id: 'upstream_conflict', output_json: { ok: true } }] };
      }
      if (sql.includes('fl_consume_run_quota')) {
        return { rows: [{ allowed: true }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const downstreamReplayApp = createApp({
    pool: { connect: async () => downstreamReplayClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      admin: { orgId: 'org_rep_ds', actorId: 'a1', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: true,
    workflowStarter: {
      async startWorkflow(req) {
        replayStartedCount += 1;
        return { workflowId: req.workflowId, runId: 'replay-run-ok' };
      },
    },
  });
  const dsReplayRes = await downstreamReplayApp.request('/v1/runs/run_up_1/replay', {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ fromNodeId: 'downstream_safe' }),
  });
  assert.equal(dsReplayRes.status, 201, await dsReplayRes.clone().text());
  assert.equal(replayStartedCount, 1);

  // 38) Copilot trims whitespace-padded explicit connectProfileSlug before validation (503 during outage, not 400)
  const paddedExplicitRes = await copilotFallbackApp.request('/v1/copilot/draft', {
    method: 'POST',
    headers: { authorization: 'Bearer editor', 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: 'When an order is placed over $500, look up the order and hold fulfillment.',
      connectProfileSlug: ' store-primary ',
    }),
  });
  assert.equal(paddedExplicitRes.status, 503);

  // 39) Stage 2 mixed config batch validates ordinary legacy flows with legacy compat even alongside a V2 flow
  const mixedBatchRes = await stage2App.request('/v1/config/plan', {
    method: 'POST',
    headers: { authorization: 'Bearer editor', 'content-type': 'application/json' },
    body: JSON.stringify({
      config: buildFlowsConfigEnvelope({
        flows: [
          stage2Def,
          {
            schema: 'archway.flows.definition.v1',
            slug: 'stage2-v2-paginated',
            title: 'Stage 2 V2 Paginated',
            tenant: { connectProfileSlug: 'store-primary' },
            trigger: { id: 'start', type: 'manual' },
            nodes: [
              {
                id: 'get_pages',
                type: 'http_request',
                method: 'GET',
                url: 'https://api.example.test/pages',
                pagination: { mode: 'link_header', maxPages: 3 },
              },
            ],
            edges: [{ from: 'start', port: 'out', to: 'get_pages' }],
          },
        ],
      }),
    }),
  });
  assert.equal(mixedBatchRes.status, 200, await mixedBatchRes.clone().text());

  // 40) Stage 2 mixed config batch with a V2 feature in a sibling's external subflow does NOT taint unrelated legacy flows
  const subflowChildV2 = {
    schema: 'archway.flows.definition.v1',
    slug: 'paginated-child',
    title: 'Paginated Child',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'child_fetch',
        type: 'http_request',
        method: 'GET',
        url: 'https://api.example.test/child-pages',
        pagination: { mode: 'link_header', maxPages: 3 },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'child_fetch' }],
  };
  const siblingSubflowClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM UNNEST($1::text[], $2::text[]) AS u(slug, version_id)')) {
        const slugs = Array.isArray(params?.[0]) ? (params[0] as string[]) : [];
        const versionIds = Array.isArray(params?.[1]) ? (params[1] as string[]) : [];
        const rows = slugs
          .map((slug, idx) => ({ slug, version_id: versionIds[idx] }))
          .filter(r => r.slug === 'paginated-child' && r.version_id === 'v_child_1')
          .map(r => ({ ...r, definition_json: subflowChildV2 }));
        return { rows };
      }
      return { rows: [] };
    },
    release() {},
  };
  const siblingStage2App = createApp({
    pool: { connect: async () => siblingSubflowClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_stage2_sub', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: false,
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  const siblingMixedRes = await siblingStage2App.request('/v1/config/plan', {
    method: 'POST',
    headers: { authorization: 'Bearer editor', 'content-type': 'application/json' },
    body: JSON.stringify({
      config: buildFlowsConfigEnvelope({
        flows: [
          stage2Def,
          {
            schema: 'archway.flows.definition.v1',
            slug: 'parent-calling-v2-child',
            title: 'Parent Calling V2 Child',
            tenant: { connectProfileSlug: 'store-primary' },
            trigger: { id: 'start', type: 'manual' },
            nodes: [
              { id: 'call_child', type: 'subflow', flowSlug: 'paginated-child', flowVersionId: 'v_child_1' },
            ],
            edges: [{ from: 'start', port: 'out', to: 'call_child' }],
          },
        ],
      }),
    }),
  });
  assert.equal(siblingMixedRes.status, 200, await siblingMixedRes.clone().text());

  // 41) Noncanonical external subflow pin is canonicalized before persisting immutable flow versions
  let savedVersionDef: Record<string, unknown> | null = null;
  const canonClient = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('FROM fl_flows WHERE slug=$1 FOR UPDATE')) {
        return { rows: [{ id: 'f_canon', slug: 'canon-parent', title: 'Canon', description: null, status: 'draft', active_version_id: null }] };
      }
      if (sql.includes('FROM UNNEST($1::text[], $2::text[]) AS u(slug, version_id)')) {
        const slugs = Array.isArray(params?.[0]) ? (params[0] as string[]) : [];
        const versionIds = Array.isArray(params?.[1]) ? (params[1] as string[]) : [];
        const rows = slugs
          .map((slug, idx) => ({ slug, version_id: versionIds[idx] }))
          .filter(r => r.slug === 'paginated-child' && r.version_id === 'v_child_1')
          .map(r => ({ ...r, definition_json: subflowChildV2 }));
        return { rows };
      }
      if (sql.includes('INSERT INTO fl_flow_versions')) {
        savedVersionDef = JSON.parse(String(params?.[3] ?? '{}')) as Record<string, unknown>;
        return { rows: [{ id: 'v_canon_1', definition_json: savedVersionDef, content_sha256: String(params?.[4] ?? '') }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const canonApp = createApp({
    pool: { connect: async () => canonClient } as unknown as Pool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_canon', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret',
    strictHttpActivation: true,
    workflowStarter: { async startWorkflow() { throw new Error('unused'); } },
  });
  const canonRes = await canonApp.request('/v1/flows/canon-parent/versions', {
    method: 'POST',
    headers: { authorization: 'Bearer editor', 'content-type': 'application/json' },
    body: JSON.stringify({
      definition: {
        schema: 'archway.flows.definition.v1',
        slug: 'canon-parent',
        title: 'Canon Parent',
        tenant: { connectProfileSlug: 'store-primary' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [
          { id: 'call_child', type: 'subflow', flowSlug: '', slug: ' paginated-child ', flowVersionId: ' v_child_1 ' },
        ],
        edges: [{ from: 'start', port: 'out', to: 'call_child' }],
      },
    }),
  });
  assert.equal(canonRes.status, 201, await canonRes.clone().text());
  const savedSubNode = ((savedVersionDef as unknown as { nodes?: Array<Record<string, unknown>> })?.nodes ?? [])[0];
  assert.equal(savedSubNode?.flowSlug, 'paginated-child');
  assert.equal(savedSubNode?.flowVersionId, 'v_child_1');
  assert.equal(Object.hasOwn(savedSubNode ?? {}, 'slug'), false);

  // 42) Explicit schedule targeting manual flow with trigger.event_id routes to V2
  const manualWithEventId = {
    schema: 'archway.flows.definition.v1',
    slug: 'manual-scheduled-event-id',
    title: 'Manual Scheduled Event ID',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'post_it',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.test/write',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: 'trigger.event_id' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post_it' }],
  };
  assert.equal(definitionRequiresV2Bridge(manualWithEventId, {}), false);
  assert.equal(definitionRequiresV2Bridge(manualWithEventId, {}, { isScheduleInvocation: true }), true);
});

test('V30-P2-02: strict validation and activation invoke Connect discovery for governed agent, agent_loop, and approval nodes and pass discovered descriptors to validators', async () => {
  const top25 = exportTop25ConnectTools();
  const baseGetOrder = top25.find(t => t.name === 'shopify_get_order');
  const baseCapture = top25.find(t => t.name === 'shopify_capture_payment');
  assert.ok(baseGetOrder && baseCapture, 'expected Shopify descriptors in Top-25 catalog');

  const liveGetOrder = {
    name: 'shopify_get_order',
    description: 'Live tenant shopify_get_order',
    inputSchema: baseGetOrder.inputSchema,
    annotations: baseGetOrder.annotations,
  };
  const liveCapture = {
    name: 'shopify_capture_payment',
    description: 'Live tenant shopify_capture_payment',
    inputSchema: baseCapture.inputSchema,
    annotations: baseCapture.annotations,
  };
  const liveGetOrderHash = computeToolDigest(liveGetOrder);
  const liveCaptureHash = computeToolDigest(liveCapture);

  const governedAgentFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'v30-governed-agent',
    title: 'Governed Agent Discovery Check',
    tenant: { connectProfileSlug: 'store-agent-profile' },
    trigger: { id: 'on_order_created', type: 'webhook', provider: 'shopify', eventTypes: ['orders/create'] },
    nodes: [
      {
        id: 'approve_capture',
        type: 'approval',
        ledgerAction: 'shopify.order.capture_payment',
        target: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
        governedTool: 'shopify_capture_payment',
        governedSchemaHash: liveCaptureHash,
        governedArgs: {
          order_id: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
          amount: { $expr: 'trigger.payload.total_price' },
          currency: { $expr: 'trigger.payload.currency' },
        },
        expiresInSec: 3600,
        summary: { $expr: "concat('Approve capture for ', trigger.payload.name)" },
      },
      {
        id: 'triage_and_capture',
        type: 'agent',
        instructions: 'Capture the approved payment.',
        input: { orderId: { $expr: 'str(trigger.payload.id)' } },
        allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
        schemaHashes: {
          shopify_get_order: liveGetOrderHash,
          shopify_capture_payment: liveCaptureHash,
        },
        allowGovernedWrites: true,
        warrantRef: { $expr: 'steps.approve_capture.output.warrant' },
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('capture:', trigger.payload.id)" },
        maxSteps: 4,
        timeoutMs: 30000,
        outputSchema: {
          type: 'object',
          properties: { captured: { type: 'boolean' } },
          required: ['captured'],
          additionalProperties: false,
        },
      },
    ],
    edges: [
      { from: 'on_order_created', port: 'out', to: 'approve_capture' },
      { from: 'approve_capture', port: 'approved', to: 'triage_and_capture' },
    ],
  };

  const warrantedAgentLoopFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'v30-warranted-agent-loop',
    title: 'Warranted Agent Loop Discovery Check',
    tenant: { connectProfileSlug: 'store-loop-profile' },
    trigger: { id: 'on_order_created', type: 'webhook', provider: 'shopify', eventTypes: ['orders/create'] },
    nodes: [
      governedAgentFlow.nodes[0],
      {
        id: 'triage_loop',
        type: 'agent_loop',
        instructions: 'Inspect and capture the approved payment.',
        input: { orderId: { $expr: 'str(trigger.payload.id)' } },
        mutationPolicy: 'warrant_required',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('capture:', trigger.payload.id)" },
        allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
        warrants: {
          shopify_capture_payment: {
            warrantRef: { $expr: 'steps.approve_capture.output.warrant' },
            schemaHash: liveCaptureHash,
          },
        },
        maxTurns: 4,
        maxTokens: 2048,
        timeoutMs: 30000,
        outputSchema: {
          type: 'object',
          properties: { captured: { type: 'boolean' } },
          required: ['captured'],
          additionalProperties: false,
        },
      },
    ],
    edges: [
      { from: 'on_order_created', port: 'out', to: 'approve_capture' },
      { from: 'approve_capture', port: 'approved', to: 'triage_loop' },
    ],
  };

  const standaloneGovernedApprovalFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'v30-governed-approval',
    title: 'Governed Approval Discovery Check',
    tenant: { connectProfileSlug: 'store-approval-profile' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'approve_capture',
        type: 'approval',
        ledgerAction: 'shopify.order.capture_payment',
        target: 'ord_1',
        governedTool: 'shopify_capture_payment',
        governedSchemaHash: liveCaptureHash,
        governedArgs: { order_id: 'ord_1', amount: '10.00', currency: 'USD' },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'approve_capture' }],
  };

  const discoveredProfiles: string[] = [];
  const validatorSchemaCalls: Array<{
    readonly slug: string;
    readonly toolNames: readonly string[];
    readonly captureHash?: string;
    readonly strictTools?: boolean;
  }> = [];

  const mockPool = {
    connect: async () => ({
      async query(sql: string) {
        if (sql.includes('FROM fl_flows') && sql.includes('fl_flow_versions')) return { rows: [] };
        if (sql.includes('FROM fl_trigger_subscriptions')) return { rows: [] };
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    strictHttpActivation: true,
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_v30_disc', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret-v30-disc-001',
    validator: {
      validateFlow() {
        return { ok: true, findings: [] };
      },
      validateFlowWithSchemas(definition, schemas, opts) {
        const slug = typeof (definition as { slug?: unknown })?.slug === 'string'
          ? (definition as { slug: string }).slug
          : '';
        validatorSchemaCalls.push({
          slug,
          toolNames: Object.keys(schemas).sort(),
          captureHash: schemas.shopify_capture_payment?.schemaHash,
          strictTools: opts?.strictTools,
        });
        return { ok: true, findings: [] };
      },
    },
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
      async listConnectTools({ connectProfileSlug }) {
        discoveredProfiles.push(connectProfileSlug);
        return {
          liveAvailable: true,
          tools: [
            { ...liveGetOrder, schemaHash: liveGetOrderHash },
            { ...liveCapture, schemaHash: liveCaptureHash },
          ],
          skippedCount: 0,
          truncated: false,
        };
      },
    },
  });

  const headers = { authorization: 'Bearer editor', 'content-type': 'application/json' };

  // 1. MCP archway_flows_validate triggers live discovery and passes descriptors to schema-aware validator for all 3 governed flows
  for (const [idx, flow] of [governedAgentFlow, warrantedAgentLoopFlow, standaloneGovernedApprovalFlow].entries()) {
    const res = await app.request('/v1/mcp/agent', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: idx + 1,
        method: 'tools/call',
        params: { name: 'archway_flows_validate', arguments: { definition: flow } },
      }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const rpc = (await res.json()) as { result: { isError: boolean; structuredContent: { ok: boolean } } };
    assert.equal(rpc.result.isError, false, flow.slug);
    assert.equal(rpc.result.structuredContent.ok, true, flow.slug);
  }

  assert.deepEqual(discoveredProfiles, [
    'store-agent-profile',
    'store-loop-profile',
    'store-approval-profile',
  ]);
  assert.equal(validatorSchemaCalls.length, 3);
  for (const call of validatorSchemaCalls) {
    assert.deepEqual(call.toolNames, ['shopify_capture_payment', 'shopify_get_order'], call.slug);
    assert.equal(call.captureHash, liveCaptureHash, call.slug);
    assert.equal(call.strictTools, true, call.slug);
  }

  // 2. Strict /v1/config/plan fails closed (503 connect_discovery_unavailable) when listConnectTools is absent
  const noDiscoveryApp = createApp({
    strictHttpActivation: true,
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_v30_nodisc', actorId: 'u1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'secret-v30-nodisc-001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });
  for (const flow of [governedAgentFlow, warrantedAgentLoopFlow, standaloneGovernedApprovalFlow]) {
    const planRes = await noDiscoveryApp.request('/v1/config/plan', {
      method: 'POST',
      headers,
      body: JSON.stringify({ config: buildFlowsConfigEnvelope({ flows: [flow] }) }),
    });
    assert.equal(planRes.status, 503, `${flow.slug} must fail closed when Connect discovery is unavailable`);
    const body = (await planRes.json()) as { error: string; profile: string };
    assert.equal(body.error, 'connect_discovery_unavailable');
    assert.equal(body.profile, flow.tenant.connectProfileSlug);
  }
});
