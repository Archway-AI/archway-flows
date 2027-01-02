import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { exportTop25ConnectTools } from '@archwayai/flows-extensions';
import {
  classifySimulationStepExecutionKind as indexClassifySimulationStepExecutionKind,
  createApp,
  createStaticTokenAuthResolver,
  enrichSimulationResponse as indexEnrichSimulationResponse,
} from '../dist/index.js';
import {
  MAX_FALLBACK_CODE_EVAL_PASSES,
  SIMULATION_FORBIDDEN_KEYS,
  buildSimulationGraphIndex,
  classifySimulationStepExecutionKind,
  enrichSimulationResponse,
  resolveSimulationProvenanceSummary,
  runSimulationWithCodeEvaluator,
} from '../dist/simulation-enrichment.js';
import {
  SHADOW_REPLAY_MAX_RUNS,
  parseShadowReplayRequest,
} from '../dist/shadow-replay.js';

test('index.ts re-exports simulation-enrichment runtime functions identically', () => {
  assert.equal(indexClassifySimulationStepExecutionKind, classifySimulationStepExecutionKind);
  assert.equal(indexEnrichSimulationResponse, enrichSimulationResponse);
  assert.equal(MAX_FALLBACK_CODE_EVAL_PASSES, 32);
  assert.equal(SIMULATION_FORBIDDEN_KEYS.has('__proto__'), true);
  assert.equal(SIMULATION_FORBIDDEN_KEYS.has('constructor'), true);
  assert.equal(SIMULATION_FORBIDDEN_KEYS.has('prototype'), true);
});

test('simulation-enrichment builds graph index and propagates inconclusive branches from simulated upstream', () => {
  const definition = {
    nodes: [
      { id: 'lookup', type: 'query', resource: 'orders' },
      { id: 'route', type: 'branch', condition: { $expr: 'steps.lookup.total > 100' } },
      { id: 'notify', type: 'connect_tool', tool: 'slack.post_message', sideEffects: 'non_idempotent' },
    ],
    edges: [
      { from: 'lookup', to: 'route' },
      { from: 'route', to: 'notify', port: 'true' },
    ],
  };

  const graph = buildSimulationGraphIndex(definition);
  assert.equal(graph.nodesById.size, 3);
  assert.deepEqual([...(graph.incomingByNodeId.get('route') ?? [])], ['lookup']);

  const enriched = enrichSimulationResponse(
    {
      ok: true,
      dryRun: true,
      executedExternalWrites: 0,
      steps: [
        { nodeId: 'lookup', type: 'query', status: 'succeeded', output: { dryRun: true, simulated: true } },
        { nodeId: 'route', type: 'branch', status: 'succeeded', output: { matched: false } },
        { nodeId: 'notify', type: 'connect_tool', status: 'succeeded', skippedWrite: true },
      ],
    },
    definition,
  );

  assert.equal(enriched.steps[0]?.execution_kind, 'simulated');
  assert.equal(enriched.steps[1]?.execution_kind, 'executed');
  assert.equal(enriched.steps[2]?.execution_kind, 'suppressed');
  assert.deepEqual(enriched.provenance_summary, {
    executed: 1,
    simulated: 1,
    pinned: 0,
    suppressed: 1,
    skipped: 0,
    executed_external_writes: 0,
    inconclusive: ['route'],
  });
  assert.equal(enriched.liveProviderVerified, false);
  assert.equal(enriched.simulatedDecisionPathVerified, false);

  const summary = resolveSimulationProvenanceSummary(
    { executedExternalWrites: 0 },
    enriched.steps,
    definition,
  );
  assert.deepEqual(summary, enriched.provenance_summary);

  // Pinning the upstream lookup resolves the inconclusive branch and verifies the simulated decision path
  const pinnedEnriched = enrichSimulationResponse(
    {
      ok: true,
      dryRun: true,
      executedExternalWrites: 0,
      steps: [
        { nodeId: 'lookup', type: 'query', status: 'succeeded', usedPinData: true, output: { total: 250 } },
        { nodeId: 'route', type: 'branch', status: 'succeeded', output: { matched: true } },
        { nodeId: 'notify', type: 'connect_tool', status: 'succeeded', skippedWrite: true },
      ],
    },
    definition,
  );
  assert.deepEqual(pinnedEnriched.provenance_summary.inconclusive, []);
  assert.equal(pinnedEnriched.liveProviderVerified, false);
  assert.equal(pinnedEnriched.simulatedDecisionPathVerified, true);

  // Shadowed static pinWarnings, disabled code execution, and failed runs always report simulatedDecisionPathVerified=false
  const warnedEnriched = enrichSimulationResponse({
    ok: true,
    dryRun: true,
    executedExternalWrites: 0,
    pinWarnings: ['Static definition.pinData shadowed custom triggerPayload on step(s): lookup.'],
    steps: [{ nodeId: 'lookup', type: 'query', status: 'succeeded', usedPinData: true, output: { total: 250 } }],
  });
  assert.equal(warnedEnriched.liveProviderVerified, false);
  assert.equal(warnedEnriched.simulatedDecisionPathVerified, false);

  const codeDisabledEnriched = enrichSimulationResponse({
    ok: true,
    dryRun: true,
    executedExternalWrites: 0,
    steps: [{ nodeId: 'calc', type: 'code', status: 'succeeded', output: { dryRun: true, codeExecutionDisabled: true } }],
  });
  assert.equal(codeDisabledEnriched.liveProviderVerified, false);
  assert.equal(codeDisabledEnriched.simulatedDecisionPathVerified, false);

  const failedEnriched = enrichSimulationResponse({
    ok: false,
    dryRun: true,
    finalStatus: 'failed',
    error: 'CODE_EVALUATION_TIMEOUT',
    executedExternalWrites: 0,
    steps: [{ nodeId: 'calc', type: 'code', status: 'failed', error: 'CODE_EVALUATION_TIMEOUT' }],
  });
  assert.equal(failedEnriched.liveProviderVerified, false);
  assert.equal(failedEnriched.simulatedDecisionPathVerified, false);
});

test('runSimulationWithCodeEvaluator invokes codeEvaluator and records executed provenance', async () => {
  const definition = {
    schema: 'archway.flows.definition.v1',
    slug: 'code-eval-unit',
    title: 'Code eval unit',
    tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: false } },
    trigger: { id: 'trig', type: 'manual' },
    nodes: [
      {
        id: 'compute',
        type: 'code',
        language: 'js',
        code: 'return { doubled: (input.n || 0) * 2 };',
        input: { n: 21 },
      },
    ],
    edges: [{ from: 'trig', to: 'compute', port: 'out' }],
  };

  let invoked = 0;
  const result = await runSimulationWithCodeEvaluator(
    definition,
    { triggerPayload: {} },
    async (_node, input) => {
      invoked += 1;
      const n = typeof (input as { n?: unknown })?.n === 'number' ? (input as { n: number }).n : 21;
      return { doubled: n * 2 };
    },
  );

  assert.equal(invoked, 1);
  assert.equal(result.ok, true);
  assert.equal(result.executedExternalWrites, 0);
  const enriched = enrichSimulationResponse(result, definition);
  assert.equal(enriched.steps[0]?.execution_kind, 'executed');
  assert.equal(enriched.provenance_summary.executed, 1);
  assert.equal(enriched.provenance_summary.executed_external_writes, 0);
  assert.equal(enriched.liveProviderVerified, false);
  assert.equal(enriched.simulatedDecisionPathVerified, true);
});

test('shadow-replay parseShadowReplayRequest enforces strict schema, bounds, and secret hygiene', () => {
  assert.equal(SHADOW_REPLAY_MAX_RUNS, 20);

  assert.deepEqual(parseShadowReplayRequest(null), { ok: false, error: 'invalid_shadow_replay_request' });
  assert.deepEqual(parseShadowReplayRequest({ extra: true }), { ok: false, error: 'unknown_field' });
  assert.deepEqual(
    parseShadowReplayRequest({ definition: {}, versionId: 'ver_1' }),
    { ok: false, error: 'definition_and_version_conflict' },
  );
  assert.deepEqual(
    parseShadowReplayRequest({ limit: SHADOW_REPLAY_MAX_RUNS + 1 }),
    { ok: false, error: 'invalid_limit' },
  );
  assert.deepEqual(
    parseShadowReplayRequest({ runIds: [] }),
    { ok: false, error: 'invalid_run_ids' },
  );
  assert.deepEqual(
    parseShadowReplayRequest({ versionId: 'bad/id' }),
    { ok: false, error: 'invalid_version_id' },
  );

  const valid = parseShadowReplayRequest({
    versionId: 'ver_123',
    limit: 5,
    runIds: ['run_a', 'run_a', 'run_b'],
  });
  assert.deepEqual(valid, {
    ok: true,
    value: {
      versionId: 'ver_123',
      limit: 5,
      runIds: ['run_a', 'run_b'],
    },
  });
});

test('POST /v1/flows/:slug/simulate and MCP archway_flows_simulate emit unified liveProviderVerified and simulatedDecisionPathVerified contract', async () => {
  const top25 = exportTop25ConnectTools();
  const shopifyGetOrder = top25.find(t => t.name === 'shopify_get_order');
  const shopifyCapture = top25.find(t => t.name === 'shopify_capture_payment');
  assert.ok(shopifyGetOrder, 'shopify_get_order descriptor must exist');
  assert.ok(shopifyCapture, 'shopify_capture_payment descriptor must exist');

  const governedFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'api-mcp-governed-sim',
    title: 'Governed agent capture',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'on_order_created', type: 'webhook', provider: 'shopify', eventTypes: ['orders/create'] },
    nodes: [
      {
        id: 'approve_capture',
        type: 'approval',
        ledgerAction: 'shopify.order.capture_payment',
        target: { $expr: 'str(coalesce(trigger.payload.admin_graphql_api_id, trigger.payload.id))' },
        governedTool: 'shopify_capture_payment',
        governedSchemaHash: shopifyCapture.schemaHash,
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
        instructions: 'Capture approved payment.',
        input: { orderId: { $expr: 'str(trigger.payload.id)' } },
        allowedTools: ['shopify_get_order', 'shopify_capture_payment'],
        schemaHashes: {
          shopify_get_order: shopifyGetOrder.schemaHash,
          shopify_capture_payment: shopifyCapture.schemaHash,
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

  const inconclusiveFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'api-mcp-inconclusive-sim',
    title: 'Inconclusive branch',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'fetch_order',
        type: 'connect_tool',
        tool: 'shopify_get_order',
        schemaHash: shopifyGetOrder.schemaHash,
        sideEffects: 'none',
        args: { order_id: { $expr: 'trigger.order_id' } },
      },
      {
        id: 'check_vip',
        type: 'branch',
        condition: { op: 'eq', path: 'steps.fetch_order.output.tier', value: 'vip' },
      },
      { id: 'vip_done', type: 'noop' },
      { id: 'std_done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'fetch_order' },
      { from: 'fetch_order', port: 'out', to: 'check_vip' },
      { from: 'check_vip', port: 'true', to: 'vip_done' },
      { from: 'check_vip', port: 'false', to: 'std_done' },
    ],
  };

  const flowsBySlug: Record<string, { id: string; definition_json: Record<string, unknown> }> = {
    'api-mcp-governed-sim': { id: 'flow_gov_1', definition_json: governedFlow },
    'api-mcp-inconclusive-sim': { id: 'flow_inc_1', definition_json: inconclusiveFlow },
  };

  const mockPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM fl_flows f') && sql.includes('JOIN fl_flow_versions v')) {
          const slug = String(params?.[0] ?? '');
          const hit = flowsBySlug[slug];
          return { rows: hit ? [hit] : [] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_sim_contract', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-sim-contract-001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  const headers = {
    authorization: 'Bearer editor',
    'content-type': 'application/json',
  };

  const validTrigger = {
    payload: {
      id: 5678905099,
      admin_graphql_api_id: 'gid://shopify/Order/5678905099',
      name: '#1042',
      total_price: '920.00',
      currency: 'USD',
    },
  };

  // 1. Valid governed workflow via REST API and MCP archway_flows_simulate
  const apiGovRes = await app.request('/v1/flows/api-mcp-governed-sim/simulate', {
    method: 'POST',
    headers,
    body: JSON.stringify({ triggerPayload: validTrigger }),
  });
  assert.equal(apiGovRes.status, 200, await apiGovRes.clone().text());
  const apiGov = (await apiGovRes.json()) as Record<string, unknown>;
  assert.equal(apiGov.ok, true);
  assert.equal(apiGov.executedExternalWrites, 0);
  assert.equal(apiGov.liveProviderVerified, false);
  assert.equal(apiGov.simulatedDecisionPathVerified, true);

  const mcpGovRes = await app.request('/v1/mcp/agent', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'archway_flows_simulate',
        arguments: { slug: 'api-mcp-governed-sim', triggerPayload: validTrigger },
      },
    }),
  });
  assert.equal(mcpGovRes.status, 200, await mcpGovRes.clone().text());
  const mcpGov = (await mcpGovRes.json()) as { result: { isError: boolean; structuredContent: Record<string, unknown> } };
  assert.equal(mcpGov.result.isError, false);
  assert.equal(mcpGov.result.structuredContent.ok, true);
  assert.equal(mcpGov.result.structuredContent.executedExternalWrites, 0);
  assert.equal(mcpGov.result.structuredContent.liveProviderVerified, false);
  assert.equal(mcpGov.result.structuredContent.simulatedDecisionPathVerified, true);

  // 2. Unpinned inconclusive workflow via REST API and MCP archway_flows_simulate
  const apiIncRes = await app.request('/v1/flows/api-mcp-inconclusive-sim/simulate', {
    method: 'POST',
    headers,
    body: JSON.stringify({ triggerPayload: { order_id: 'ord_1' } }),
  });
  assert.equal(apiIncRes.status, 200);
  const apiInc = (await apiIncRes.json()) as Record<string, unknown>;
  assert.equal(apiInc.ok, true);
  assert.equal(apiInc.liveProviderVerified, false);
  assert.equal(apiInc.simulatedDecisionPathVerified, false);

  const mcpIncRes = await app.request('/v1/mcp/agent', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'archway_flows_simulate',
        arguments: { slug: 'api-mcp-inconclusive-sim', triggerPayload: { order_id: 'ord_1' } },
      },
    }),
  });
  assert.equal(mcpIncRes.status, 200);
  const mcpInc = (await mcpIncRes.json()) as { result: { isError: boolean; structuredContent: Record<string, unknown> } };
  assert.equal(mcpInc.result.isError, false);
  assert.equal(mcpInc.result.structuredContent.ok, true);
  assert.equal(mcpInc.result.structuredContent.liveProviderVerified, false);
  assert.equal(mcpInc.result.structuredContent.simulatedDecisionPathVerified, false);

  // 3. Pinning upstream via MCP archway_flows_simulate resolves inconclusive -> simulatedDecisionPathVerified: true
  const mcpPinnedRes = await app.request('/v1/mcp/agent', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'archway_flows_simulate',
        arguments: {
          slug: 'api-mcp-inconclusive-sim',
          triggerPayload: { order_id: 'ord_1' },
          pinData: { fetch_order: { tier: 'vip' } },
        },
      },
    }),
  });
  assert.equal(mcpPinnedRes.status, 200);
  const mcpPinned = (await mcpPinnedRes.json()) as { result: { isError: boolean; structuredContent: Record<string, unknown> } };
  assert.equal(mcpPinned.result.isError, false);
  assert.equal(mcpPinned.result.structuredContent.liveProviderVerified, false);
  assert.equal(mcpPinned.result.structuredContent.simulatedDecisionPathVerified, true);
});

test('V30-P1-02 / V30-P2-03: REST /v1/flows/:slug/simulate, control-plane MCP, and unified agent MCP agree on for_each loop-result provenance and simulator inconclusive signals', async () => {
  const top25 = exportTop25ConnectTools();
  const shopifyGetOrder = top25.find(t => t.name === 'shopify_get_order');
  assert.ok(shopifyGetOrder, 'shopify_get_order descriptor must exist');

  // 1. Authoritative step.inconclusive + missingFixtures override empty provenanceSummary.inconclusive
  const authoritativeEnriched = enrichSimulationResponse({
    ok: true,
    dryRun: true,
    executedExternalWrites: 0,
    provenanceSummary: {
      executed: [],
      simulated: ['lookup'],
      pinned: [],
      suppressed: ['write_order'],
      skipped: [],
      inconclusive: [],
      executedExternalWrites: 0,
    },
    steps: [
      { nodeId: 'lookup', type: 'connect_tool', status: 'succeeded', output: { dryRun: true, simulated: true } },
      { nodeId: 'write_order', type: 'connect_tool', status: 'succeeded', skippedWrite: true, inconclusive: true, missingFixtures: ['lookup'] },
    ],
  });
  assert.equal(authoritativeEnriched.steps[0]?.execution_kind, 'simulated');
  assert.deepEqual(authoritativeEnriched.provenance_summary.inconclusive, ['write_order']);
  assert.deepEqual(authoritativeEnriched.requiredFixtures, ['lookup']);
  assert.equal(authoritativeEnriched.liveProviderVerified, false);
  assert.equal(authoritativeEnriched.simulatedDecisionPathVerified, false);

  // 2. Astra v30 for_each repros: direct lookup, lookup+transform, pinned control, and output.count control
  const directLoopFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'v30-loop-direct-lookup',
    title: 'Direct unpinned connect_tool inside for_each',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'orders',
        type: 'for_each',
        items: { $expr: 'trigger.orders' },
        body: [
          {
            id: 'lookup',
            type: 'connect_tool',
            tool: 'shopify_get_order',
            schemaHash: shopifyGetOrder.schemaHash,
            sideEffects: 'none',
            args: { order_id: { $expr: 'loop.item.id' } },
          },
        ],
      },
      {
        id: 'check_paid',
        type: 'branch',
        condition: {
          op: 'any',
          path: 'steps.orders.output.results',
          where: { op: 'eq', path: 'financial_status', value: 'paid' },
        },
      },
      { id: 'paid_done', type: 'noop' },
      { id: 'unpaid_done', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'orders' },
      { from: 'orders', port: 'after_loop', to: 'check_paid' },
      { from: 'check_paid', port: 'true', to: 'paid_done' },
      { from: 'check_paid', port: 'false', to: 'unpaid_done' },
    ],
  };

  const transformLoopFlow = {
    ...directLoopFlow,
    slug: 'v30-loop-transform-lookup',
    title: 'Unpinned connect_tool + transform inside for_each',
    nodes: [
      {
        id: 'orders',
        type: 'for_each',
        items: { $expr: 'trigger.orders' },
        body: [
          {
            id: 'lookup',
            type: 'connect_tool',
            tool: 'shopify_get_order',
            schemaHash: shopifyGetOrder.schemaHash,
            sideEffects: 'none',
            args: { order_id: { $expr: 'loop.item.id' } },
          },
          {
            id: 'extract',
            type: 'transform',
            output: {
              financial_status: { $expr: 'steps.lookup.output.financial_status' },
            },
          },
        ],
      },
      ...directLoopFlow.nodes.slice(1),
    ],
  };

  const countOnlyLoopFlow = {
    ...directLoopFlow,
    slug: 'v30-loop-count-only',
    title: 'Unpinned connect_tool inside for_each branching only on output.count',
    nodes: [
      directLoopFlow.nodes[0],
      {
        id: 'check_count',
        type: 'branch',
        condition: { op: 'gt', path: 'steps.orders.output.count', value: 0 },
      },
      { id: 'has_items', type: 'noop' },
      { id: 'no_items', type: 'noop' },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'orders' },
      { from: 'orders', port: 'after_loop', to: 'check_count' },
      { from: 'check_count', port: 'true', to: 'has_items' },
      { from: 'check_count', port: 'false', to: 'no_items' },
    ],
  };

  const flowsBySlug: Record<string, { id: string; definition_json: Record<string, unknown> }> = {
    'v30-loop-direct-lookup': { id: 'flow_v30_1', definition_json: directLoopFlow },
    'v30-loop-transform-lookup': { id: 'flow_v30_2', definition_json: transformLoopFlow },
    'v30-loop-count-only': { id: 'flow_v30_3', definition_json: countOnlyLoopFlow },
  };

  const mockPool = {
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('FROM fl_flows f') && sql.includes('JOIN fl_flow_versions v')) {
          const slug = String(params?.[0] ?? '');
          const hit = flowsBySlug[slug];
          return { rows: hit ? [hit] : [] };
        }
        return { rows: [] };
      },
      release() {},
    }),
  } as unknown as Pool;

  const app = createApp({
    pool: mockPool,
    authResolver: createStaticTokenAuthResolver({
      editor: { orgId: 'org_v30_loop', actorId: 'ed_1', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    ingressResolver: () => null,
    internalAuthSecret: 'internal-secret-v30-loop-001',
    workflowStarter: {
      async startWorkflow() {
        throw new Error('unused');
      },
    },
  });

  const headers = { authorization: 'Bearer editor', 'content-type': 'application/json' };
  const triggerPayload = { orders: [{ id: 'ord_1' }] };

  const callAllThreeSurfaces = async (slug: string, pinData?: Record<string, unknown>) => {
    const restRes = await app.request(`/v1/flows/${slug}/simulate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ triggerPayload, ...(pinData ? { pinData } : {}) }),
    });
    assert.equal(restRes.status, 200, await restRes.clone().text());
    const restBody = (await restRes.json()) as Record<string, unknown>;

    const callMcp = async (endpoint: '/v1/mcp/control-plane' | '/v1/mcp/agent') => {
      const res = await app.request(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'archway_flows_simulate',
            arguments: { slug, triggerPayload, ...(pinData ? { pinData } : {}) },
          },
        }),
      });
      assert.equal(res.status, 200, await res.clone().text());
      const rpc = (await res.json()) as { result: { isError: boolean; structuredContent: Record<string, unknown> } };
      assert.equal(rpc.result.isError, false);
      return rpc.result.structuredContent;
    };

    const cpBody = await callMcp('/v1/mcp/control-plane');
    const agentBody = await callMcp('/v1/mcp/agent');
    return [restBody, cpBody, agentBody] as const;
  };

  // Direct lookup and lookup+transform unpinned -> ALL surfaces inconclusive on check_paid, requesting lookup
  for (const slug of ['v30-loop-direct-lookup', 'v30-loop-transform-lookup']) {
    for (const body of await callAllThreeSurfaces(slug)) {
      assert.equal(body.ok, true, slug);
      assert.equal(body.liveProviderVerified, false, slug);
      assert.equal(body.simulatedDecisionPathVerified, false, slug);
      assert.deepEqual((body.provenance_summary as { inconclusive: string[] }).inconclusive, ['check_paid'], slug);
      assert.deepEqual(body.requiredFixtures, ['lookup'], slug);
    }

    // Pinning paid order fixture resolves synthetic taint on ALL surfaces -> verified!
    for (const body of await callAllThreeSurfaces(slug, { lookup: { id: 'ord_1', financial_status: 'paid' } })) {
      assert.equal(body.ok, true, `${slug} pinned`);
      assert.equal(body.liveProviderVerified, false, `${slug} pinned`);
      assert.equal(body.simulatedDecisionPathVerified, true, `${slug} pinned`);
      assert.deepEqual((body.provenance_summary as { inconclusive: string[] }).inconclusive, [], `${slug} pinned`);
      assert.deepEqual(body.requiredFixtures, [], `${slug} pinned`);
      assert.ok((body.steps as Array<{ nodeId: string }>).some(s => s.nodeId === 'paid_done'), `${slug} pinned route`);
    }
  }

  // Branching ONLY on steps.orders.output.count over non-synthetic trigger items -> verified on ALL surfaces!
  for (const body of await callAllThreeSurfaces('v30-loop-count-only')) {
    assert.equal(body.ok, true);
    assert.equal(body.liveProviderVerified, false);
    assert.equal(body.simulatedDecisionPathVerified, true);
    assert.deepEqual((body.provenance_summary as { inconclusive: string[] }).inconclusive, []);
    assert.deepEqual(body.requiredFixtures, []);
    assert.ok((body.steps as Array<{ nodeId: string }>).some(s => s.nodeId === 'has_items'));
  }
});
