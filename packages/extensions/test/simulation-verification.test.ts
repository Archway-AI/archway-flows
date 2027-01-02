import assert from 'node:assert/strict';
import test from 'node:test';
import { simulateFlowDryRun } from '@archwayai/flows-config';
import {
  analyzeSimulationInconclusiveProvenance,
  attachSimulationVerificationSummary,
  computeSimulationVerificationSummary,
  exportTop25ConnectTools,
  handleAgentMcpJsonRpc,
  handleControlPlaneMcpJsonRpc,
  type AgentMcpServices,
  type ConsoleAuthSuccess,
  type ControlPlaneMcpHandlers,
} from '../dist/index.js';
import {
  attachSimulationVerificationSummary as browserAttachSimulationVerificationSummary,
  computeSimulationVerificationSummary as browserComputeSimulationVerificationSummary,
} from '../dist/browser.js';

function makeAuth(overrides: Partial<ConsoleAuthSuccess> = {}): ConsoleAuthSuccess {
  return {
    ok: true,
    actorKind: 'person',
    subject: 'agent-verify-1',
    orgId: 'org-verify',
    orgRole: 'admin',
    scopes: ['flows:read', 'flows:write'],
    expiresAtMs: 9_999_999_999_999,
    ...overrides,
  };
}

function makeControlPlaneHandlers(
  simulateFlow: ControlPlaneMcpHandlers['simulateFlow'],
): ControlPlaneMcpHandlers {
  return {
    auth: makeAuth(),
    async listFlows() { return { ok: true, flows: [] }; },
    async getFlow(_orgId, args) { return { ok: true, slug: args.slug }; },
    async discoverTools(_orgId, args) { return { ok: true, profile: args.connectProfileSlug }; },
    async getObservedSchemas(_orgId, args) { return { ok: true, slug: args.slug }; },
    async validateFlow() { return { ok: true, findings: [] }; },
    async importN8n() { return { ok: true, definition: {} }; },
    async saveDraft() { return { ok: true, created: true }; },
    async testStep(_orgId, args) { return { ok: true, nodeId: args.nodeId }; },
    simulateFlow,
    async publishFlow(_orgId, args) { return { ok: true, slug: args.slug, flowVersionId: args.flowVersionId }; },
    async triggerRun(_orgId, args) { return { ok: true, slug: args.slug }; },
    async listRuns() { return { ok: true, runs: [] }; },
    async getRun(_orgId, args) { return { ok: true, runId: args.runId }; },
    async waitRun(_orgId, args) { return { ok: true, runId: args.runId, completed: true }; },
  };
}

test('browser entrypoint exports identical simulation verification helpers', () => {
  assert.equal(browserComputeSimulationVerificationSummary, computeSimulationVerificationSummary);
  assert.equal(browserAttachSimulationVerificationSummary, attachSimulationVerificationSummary);
});

test('computeSimulationVerificationSummary enforces canonical liveProviderVerified and simulatedDecisionPathVerified rules', () => {
  // Valid deterministic dry-run
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      finalStatus: 'succeeded',
      executedExternalWrites: 0,
      provenance_summary: {
        executed: 2,
        simulated: 0,
        pinned: 1,
        suppressed: 1,
        skipped: 0,
        executed_external_writes: 0,
        inconclusive: [],
      },
      steps: [{ nodeId: 'route', type: 'branch', status: 'succeeded' }],
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: true },
  );

  // liveProviderVerified is always false even if caller mistakenly supplies true
  assert.deepEqual(
    attachSimulationVerificationSummary({
      ok: true,
      liveProviderVerified: true,
      executedExternalWrites: 0,
      provenance_summary: { inconclusive: [], executed_external_writes: 0 },
    }),
    {
      ok: true,
      liveProviderVerified: false,
      simulatedDecisionPathVerified: true,
      executedExternalWrites: 0,
      provenance_summary: { inconclusive: [], executed_external_writes: 0 },
    },
  );

  // Inconclusive array or boolean fails simulatedDecisionPathVerified
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      provenance_summary: { inconclusive: ['branch_vip'], executed_external_writes: 0 },
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      provenance_summary: { inconclusive: true, executed_external_writes: 0 },
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      provenanceSummary: { inconclusive: ['switch_tier'] },
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );

  // Shadowed static pinWarnings fail simulatedDecisionPathVerified
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      pinWarnings: ['Static definition.pinData shadowed custom triggerPayload on step(s): fetch_order.'],
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );

  // Code execution disabled or step failure/inconclusive flag fails simulatedDecisionPathVerified
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      steps: [
        {
          nodeId: 'calc',
          type: 'code',
          status: 'succeeded',
          output: { dryRun: true, codeExecutionDisabled: true },
        },
      ],
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      trace: [{ nodeId: 'branch_1', type: 'branch', status: 'succeeded', inconclusive: true }],
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      steps: [{ nodeId: 'step_1', type: 'transform', status: 'failed' }],
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );

  // Failed simulation, non-zero external writes, upstream false flag, or non-object fail closed
  assert.deepEqual(
    computeSimulationVerificationSummary({ ok: false, finalStatus: 'failed', error: 'INVALID_APPROVAL' }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
  assert.deepEqual(
    computeSimulationVerificationSummary({ ok: true, executedExternalWrites: 1 }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
  assert.deepEqual(
    computeSimulationVerificationSummary({ ok: true, simulatedDecisionPathVerified: false }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
  assert.deepEqual(
    computeSimulationVerificationSummary(null),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
});

test('MCP archway_flows_simulate preserves canonical verification contract on governed, inconclusive, code-disabled, and failing workflows', async () => {
  const top25 = exportTop25ConnectTools();
  const shopifyGetOrder = top25.find(t => t.name === 'shopify_get_order');
  const shopifyCapture = top25.find(t => t.name === 'shopify_capture_payment');
  assert.ok(shopifyGetOrder, 'shopify_get_order descriptor must exist');
  assert.ok(shopifyCapture, 'shopify_capture_payment descriptor must exist');

  const governedFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'governed-capture-mcp-sim',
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
        instructions: 'Capture the approved payment if still authorized.',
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
    slug: 'inconclusive-branch-mcp-sim',
    title: 'Inconclusive branch workflow',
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

  const codeDisabledFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'code-disabled-mcp-sim',
    title: 'Code disabled workflow',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'calc',
        type: 'code',
        language: 'javascript',
        sideEffects: 'none',
        input: { amount: { $expr: 'trigger.amount' } },
        code: 'export default function run(input) { return { high: input.amount > 100 }; }',
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'calc' }],
  };

  const handlers = makeControlPlaneHandlers(async (_orgId, args) => {
    if (args.slug === 'governed-capture-mcp-sim') {
      const sim = await simulateFlowDryRun(governedFlow, {
        strictKernelExpr: true,
        triggerPayload: args.triggerPayload,
        ...(args.pinData ? { pinData: args.pinData } : {}),
      });
      return sim as unknown as Record<string, unknown>;
    }
    if (args.slug === 'inconclusive-branch-mcp-sim') {
      const sim = await simulateFlowDryRun(inconclusiveFlow, {
        strictKernelExpr: true,
        triggerPayload: args.triggerPayload,
        ...(args.pinData ? { pinData: args.pinData } : {}),
      });
      return sim as unknown as Record<string, unknown>;
    }
    if (args.slug === 'code-disabled-mcp-sim') {
      const sim = await simulateFlowDryRun(codeDisabledFlow, {
        strictKernelExpr: true,
        allowCodeExecution: false,
        triggerPayload: args.triggerPayload,
      });
      return sim as unknown as Record<string, unknown>;
    }
    return { ok: false, finalStatus: 'failed', executedExternalWrites: 0, error: 'INVALID_APPROVAL', steps: [] };
  });

  const agentServices: AgentMcpServices = {
    ...handlers,
    listPublishedMcpFlows: () => [],
    invokePublishedMcpFlow: () => {
      throw new Error('unused');
    },
  };

  const callControlPlane = async (argumentsObj: Record<string, unknown>): Promise<any> =>
    handleControlPlaneMcpJsonRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'archway_flows_simulate', arguments: argumentsObj } },
      handlers,
    );
  const callAgent = async (argumentsObj: Record<string, unknown>): Promise<any> =>
    handleAgentMcpJsonRpc(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'archway_flows_simulate', arguments: argumentsObj } },
      agentServices,
    );

  // 1. Valid governed workflow -> liveProviderVerified: false, simulatedDecisionPathVerified: true on both control-plane & unified agent MCP
  const validPayload = {
    payload: {
      id: 5678905099,
      admin_graphql_api_id: 'gid://shopify/Order/5678905099',
      name: '#1042',
      total_price: '920.00',
      currency: 'USD',
    },
  };
  for (const res of [
    await callControlPlane({ slug: 'governed-capture-mcp-sim', triggerPayload: validPayload }),
    await callAgent({ slug: 'governed-capture-mcp-sim', triggerPayload: validPayload }),
  ]) {
    assert.equal(res.result.isError, false);
    assert.equal(res.result.structuredContent.ok, true);
    assert.equal(res.result.structuredContent.executedExternalWrites, 0);
    assert.equal(res.result.structuredContent.liveProviderVerified, false);
    assert.equal(res.result.structuredContent.simulatedDecisionPathVerified, true);
  }

  // 2. Unpinned inconclusive branch -> liveProviderVerified: false, simulatedDecisionPathVerified: false
  const inconclusiveRes = await callControlPlane({
    slug: 'inconclusive-branch-mcp-sim',
    triggerPayload: { order_id: 'ord_1' },
  });
  assert.equal(inconclusiveRes.result.isError, false);
  assert.equal(inconclusiveRes.result.structuredContent.ok, true);
  assert.equal(inconclusiveRes.result.structuredContent.liveProviderVerified, false);
  assert.equal(inconclusiveRes.result.structuredContent.simulatedDecisionPathVerified, false);

  // 3. Pinning upstream resolves inconclusive -> simulatedDecisionPathVerified: true
  const pinnedRes = await callControlPlane({
    slug: 'inconclusive-branch-mcp-sim',
    triggerPayload: { order_id: 'ord_1' },
    pinData: { fetch_order: { tier: 'vip' } },
  });
  assert.equal(pinnedRes.result.isError, false);
  assert.equal(pinnedRes.result.structuredContent.liveProviderVerified, false);
  assert.equal(pinnedRes.result.structuredContent.simulatedDecisionPathVerified, true);

  // 4. Code-execution-disabled simulation -> liveProviderVerified: false, simulatedDecisionPathVerified: false
  const disabledCodeRes = await callControlPlane({
    slug: 'code-disabled-mcp-sim',
    triggerPayload: { amount: 250 },
  });
  assert.equal(disabledCodeRes.result.isError, false);
  assert.equal(disabledCodeRes.result.structuredContent.liveProviderVerified, false);
  assert.equal(disabledCodeRes.result.structuredContent.simulatedDecisionPathVerified, false);

  // 5. Failing simulation -> isError: true, liveProviderVerified: false, simulatedDecisionPathVerified: false
  const failedRes = await callControlPlane({ slug: 'failing-flow' });
  assert.equal(failedRes.result.isError, true);
  assert.equal(failedRes.result.structuredContent.ok, false);
  assert.equal(failedRes.result.structuredContent.liveProviderVerified, false);
  assert.equal(failedRes.result.structuredContent.simulatedDecisionPathVerified, false);
});

test('V30-P1-02 / V30-P2-03: authoritative provenance propagates for_each output.results taint, keeps output.count clean, and honors simulator inconclusive markers', () => {
  const top25 = exportTop25ConnectTools();
  const shopifyGetOrder = top25.find(t => t.name === 'shopify_get_order');
  assert.ok(shopifyGetOrder, 'shopify_get_order descriptor must exist');

  // Simulator-emitted missingFixtures / inconclusiveReasons / step.inconclusive force simulatedDecisionPathVerified: false
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      executedExternalWrites: 0,
      missingFixtures: ['lookup'],
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      executedExternalWrites: 0,
      inconclusiveReasons: ['SYNTHETIC_IDEMPOTENCY_KEY'],
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      executedExternalWrites: 0,
      provenance_summary: { inconclusive: [], missingFixtures: ['lookup'], executed_external_writes: 0 },
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );
  assert.deepEqual(
    computeSimulationVerificationSummary({
      ok: true,
      executedExternalWrites: 0,
      steps: [{ nodeId: 'write_order', type: 'connect_tool', status: 'succeeded', inconclusiveReasons: ['SYNTHETIC_IDEMPOTENCY_KEY'] }],
    }),
    { liveProviderVerified: false, simulatedDecisionPathVerified: false },
  );

  // Case A: Direct unpinned connect_tool inside for_each -> branch reading steps.orders.output.results
  const directLoopDef = {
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
    ],
    edges: [{ from: 'orders', port: 'after_loop', to: 'check_paid' }],
  };
  const directAnalysis = analyzeSimulationInconclusiveProvenance({
    definition: directLoopDef,
    steps: [
      { nodeId: 'lookup', type: 'connect_tool', executionKind: 'simulated' },
      { nodeId: 'orders', type: 'for_each', executionKind: 'executed' },
      { nodeId: 'check_paid', type: 'branch', executionKind: 'executed' },
    ],
    resolveExecutionKind: step => (step.executionKind as 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped') ?? 'executed',
  });
  assert.deepEqual(directAnalysis.inconclusive, ['check_paid']);
  assert.deepEqual(directAnalysis.inconclusiveByStep.get('check_paid'), ['lookup']);
  assert.deepEqual(directAnalysis.requiredFixtures, ['lookup']);

  // Case B: Unpinned connect_tool + transform inside for_each -> branch reading steps.orders.output.results
  const transformLoopDef = {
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
            output: { financial_status: { $expr: 'steps.lookup.output.financial_status' } },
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
    ],
    edges: [{ from: 'orders', port: 'after_loop', to: 'check_paid' }],
  };
  const transformAnalysis = analyzeSimulationInconclusiveProvenance({
    definition: transformLoopDef,
    steps: [
      { nodeId: 'lookup', type: 'connect_tool', executionKind: 'simulated' },
      { nodeId: 'extract', type: 'transform', executionKind: 'executed' },
      { nodeId: 'orders', type: 'for_each', executionKind: 'executed' },
      { nodeId: 'check_paid', type: 'branch', executionKind: 'executed' },
    ],
    resolveExecutionKind: step => (step.executionKind as 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped') ?? 'executed',
  });
  assert.deepEqual(transformAnalysis.inconclusive, ['check_paid']);
  assert.deepEqual(transformAnalysis.inconclusiveByStep.get('check_paid'), ['lookup']);
  assert.deepEqual(transformAnalysis.requiredFixtures, ['lookup']);

  // Case C: Pinning lookup clears synthetic taint completely
  const pinnedAnalysis = analyzeSimulationInconclusiveProvenance({
    definition: transformLoopDef,
    steps: [
      { nodeId: 'lookup', type: 'connect_tool', executionKind: 'pinned' },
      { nodeId: 'extract', type: 'transform', executionKind: 'executed' },
      { nodeId: 'orders', type: 'for_each', executionKind: 'executed' },
      { nodeId: 'check_paid', type: 'branch', executionKind: 'executed' },
    ],
    resolveExecutionKind: step => (step.executionKind as 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped') ?? 'executed',
  });
  assert.deepEqual(pinnedAnalysis.inconclusive, []);
  assert.deepEqual(pinnedAnalysis.requiredFixtures, []);

  // Case D: Branching ONLY on steps.orders.output.count / batchCount over non-synthetic trigger items stays clean
  const countOnlyDef = {
    nodes: [
      directLoopDef.nodes[0],
      {
        id: 'check_count',
        type: 'branch',
        condition: {
          op: 'and',
          children: [
            { op: 'gt', path: 'steps.orders.output.count', value: 0 },
            { op: 'gte', path: 'steps.orders.output.batchCount', value: 1 },
          ],
        },
      },
    ],
    edges: [{ from: 'orders', port: 'after_loop', to: 'check_count' }],
  };
  const countOnlyAnalysis = analyzeSimulationInconclusiveProvenance({
    definition: countOnlyDef,
    steps: [
      { nodeId: 'lookup', type: 'connect_tool', executionKind: 'simulated' },
      { nodeId: 'orders', type: 'for_each', executionKind: 'executed' },
      { nodeId: 'check_count', type: 'branch', executionKind: 'executed' },
    ],
    resolveExecutionKind: step => (step.executionKind as 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped') ?? 'executed',
  });
  assert.deepEqual(countOnlyAnalysis.inconclusive, []);
  assert.deepEqual(countOnlyAnalysis.requiredFixtures, []);

  // Synthetic items taint even steps.orders.output.count
  const syntheticItemsDef = {
    nodes: [
      { id: 'fetch_orders', type: 'connect_tool', sideEffects: 'none' },
      {
        id: 'orders',
        type: 'for_each',
        items: { $expr: 'steps.fetch_orders.output.orders' },
        body: [{ id: 'shape', type: 'transform', output: { id: { $expr: 'loop.item.id' } } }],
      },
      {
        id: 'check_count',
        type: 'branch',
        condition: { op: 'gt', path: 'steps.orders.output.count', value: 0 },
      },
    ],
    edges: [
      { from: 'fetch_orders', port: 'out', to: 'orders' },
      { from: 'orders', port: 'after_loop', to: 'check_count' },
    ],
  };
  const syntheticItemsAnalysis = analyzeSimulationInconclusiveProvenance({
    definition: syntheticItemsDef,
    steps: [
      { nodeId: 'fetch_orders', type: 'connect_tool', executionKind: 'simulated' },
      { nodeId: 'shape', type: 'transform', executionKind: 'executed' },
      { nodeId: 'orders', type: 'for_each', executionKind: 'executed' },
      { nodeId: 'check_count', type: 'branch', executionKind: 'executed' },
    ],
    resolveExecutionKind: step => (step.executionKind as 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped') ?? 'executed',
  });
  assert.deepEqual(syntheticItemsAnalysis.inconclusive, ['check_count']);
  assert.deepEqual(syntheticItemsAnalysis.requiredFixtures, ['fetch_orders']);

  // Downstream synthetic idempotencyKey, approval, and agent reading synthetic step data are marked inconclusive,
  // while clean approval warrant bindings (steps.approve.output.warrant / actionId) remain verified.
  const downstreamDef = {
    nodes: [
      { id: 'lookup', type: 'connect_tool', sideEffects: 'none' },
      {
        id: 'write_bad_key',
        type: 'connect_tool',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('order:', steps.lookup.output.id)" },
      },
      {
        id: 'approve_tainted',
        type: 'approval',
        target: { $expr: 'steps.lookup.output.id' },
      },
      {
        id: 'agent_tainted',
        type: 'agent',
        input: { order: { $expr: 'steps.lookup.output' } },
      },
    ],
    edges: [],
  };
  const downstreamAnalysis = analyzeSimulationInconclusiveProvenance({
    definition: downstreamDef,
    steps: [
      { nodeId: 'lookup', type: 'connect_tool', executionKind: 'simulated' },
      { nodeId: 'write_bad_key', type: 'connect_tool', executionKind: 'suppressed' },
      { nodeId: 'approve_tainted', type: 'approval', executionKind: 'suppressed' },
      { nodeId: 'agent_tainted', type: 'agent', executionKind: 'simulated' },
    ],
    resolveExecutionKind: step => (step.executionKind as 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped') ?? 'executed',
  });
  assert.deepEqual(downstreamAnalysis.inconclusive, ['write_bad_key', 'approve_tainted', 'agent_tainted']);
  assert.deepEqual(downstreamAnalysis.requiredFixtures, ['lookup']);

  // Authoritative simulator-emitted step.inconclusive + missingFixtures preserved without definition
  const simEmittedAnalysis = analyzeSimulationInconclusiveProvenance({
    steps: [
      { nodeId: 'write_order', type: 'connect_tool', executionKind: 'suppressed', inconclusive: true, missingFixtures: ['lookup'] },
    ],
    resolveExecutionKind: step => (step.executionKind as 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped') ?? 'executed',
  });
  assert.deepEqual(simEmittedAnalysis.inconclusive, ['write_order']);
  assert.deepEqual(simEmittedAnalysis.requiredFixtures, ['lookup']);

  // V31-P1-02: transform.output containing op/path sibling keys MUST NOT drop $expr dependencies
  const opPathDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'op-path-transform-provenance',
    title: 'op/path transform sibling $expr taint',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'lookup_order',
        type: 'connect_tool',
        tool: 'shopify_get_order',
        schemaHash: 'sha256:60b186462a419b272936f5f8bd73ba31c6d04f92778aeb4cd3fc77be39db7dc0',
        sideEffects: 'none',
        args: { order_id: { $expr: 'trigger.order_id' } },
      },
      {
        id: 'shape_patch',
        type: 'transform',
        output: {
          op: 'copy',
          path: 'order',
          financial_status: { $expr: 'steps.lookup_order.output.financial_status' },
        },
      },
      {
        id: 'check_paid',
        type: 'branch',
        condition: { op: 'eq', path: 'steps.shape_patch.output.financial_status', value: 'paid' },
      },
      {
        id: 'capture_write',
        type: 'connect_tool',
        tool: 'shopify_capture_payment',
        schemaHash: 'sha256:d49ef615d54851dbf3ec36e084120ccda67ad6299876dbd1cd27c3ead776d3ca',
        sideEffects: 'non_idempotent',
        idempotencyKey: { $expr: "concat('cap:', coalesce(steps.shape_patch.output.financial_status, 'fallback'))" },
      },
    ],
    edges: [
      { from: 'start', port: 'out', to: 'lookup_order' },
      { from: 'lookup_order', port: 'out', to: 'shape_patch' },
      { from: 'shape_patch', port: 'out', to: 'check_paid' },
      { from: 'check_paid', port: 'false', to: 'capture_write' },
    ],
  };

  const unpinnedOpPath = analyzeSimulationInconclusiveProvenance({
    definition: opPathDef,
    steps: [
      { nodeId: 'lookup_order', type: 'connect_tool', executionKind: 'simulated' },
      { nodeId: 'shape_patch', type: 'transform', executionKind: 'executed' },
      { nodeId: 'check_paid', type: 'branch', executionKind: 'executed' },
      { nodeId: 'capture_write', type: 'connect_tool', executionKind: 'suppressed' },
    ],
    resolveExecutionKind: step => (step.executionKind as 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped') ?? 'executed',
  });
  assert.deepEqual(unpinnedOpPath.inconclusive, ['check_paid', 'capture_write']);
  assert.deepEqual(unpinnedOpPath.requiredFixtures, ['lookup_order']);

  const pinnedOpPath = analyzeSimulationInconclusiveProvenance({
    definition: opPathDef,
    steps: [
      { nodeId: 'lookup_order', type: 'connect_tool', executionKind: 'pinned' },
      { nodeId: 'shape_patch', type: 'transform', executionKind: 'executed' },
      { nodeId: 'check_paid', type: 'branch', executionKind: 'executed' },
    ],
    resolveExecutionKind: step => (step.executionKind as 'executed' | 'simulated' | 'pinned' | 'suppressed' | 'skipped') ?? 'executed',
  });
  assert.deepEqual(pinnedOpPath.inconclusive, []);
  assert.deepEqual(pinnedOpPath.requiredFixtures, []);
});
