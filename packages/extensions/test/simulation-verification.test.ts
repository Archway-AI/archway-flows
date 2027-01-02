import assert from 'node:assert/strict';
import test from 'node:test';
import { simulateFlowDryRun } from '@archwayai/flows-config';
import {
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
