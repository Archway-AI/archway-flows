import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTROL_PLANE_MCP_TOOLS,
  CONTROL_PLANE_TOOL_PREFIX,
  McpControlPlaneError,
  handleAgentMcpJsonRpc,
  handleControlPlaneMcpJsonRpc,
  handleFlowMcpJsonRpc,
  matchesJsonSchema,
  validateJsonSchema,
  type AgentMcpServices,
  type ConsoleAuthSuccess,
  type ControlPlaneMcpHandlers,
  type PublishedFlowRecord,
} from '../dist/index.js';

function makeAuth(overrides: Partial<ConsoleAuthSuccess> = {}): ConsoleAuthSuccess {
  return {
    ok: true,
    actorKind: 'person',
    subject: 'agent-1',
    orgId: 'org-a',
    orgRole: 'admin',
    scopes: ['flows:read', 'flows:write'],
    expiresAtMs: 9_999_999_999_999,
    ...overrides,
  };
}

function makePublishedFlow(toolName: string, overrides: Partial<PublishedFlowRecord> = {}): PublishedFlowRecord {
  return {
    published: true,
    enabled: true,
    flow: {
      schema: 'archway.flows.definition.v1',
      slug: toolName.replace(/_/g, '-'),
      title: toolName,
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: {
        id: 'start',
        type: 'mcp_tool',
        toolName,
        inputSchema: {
          type: 'object',
          properties: { orderId: { type: 'string' } },
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { totalCents: { type: 'integer' } },
          required: ['totalCents'],
          additionalProperties: false,
        },
      },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    },
    ...overrides,
  };
}

function makeHandlers(auth: ConsoleAuthSuccess, overrides: Partial<ControlPlaneMcpHandlers> = {}): ControlPlaneMcpHandlers {
  return {
    auth,
    async listFlows(_orgId, args) { return { ok: true, status: args.status ?? null, flows: [] }; },
    async getFlow(_orgId, args) { return { ok: true, slug: args.slug }; },
    async discoverTools(_orgId, args) { return { ok: true, profile: args.connectProfileSlug, refresh: args.refresh === true }; },
    async getObservedSchemas(_orgId, args) { return { ok: true, slug: args.slug }; },
    async validateFlow(_orgId, _args) { return { ok: true, findings: [] }; },
    async importN8n(_orgId, _args) { return { ok: true, definition: {} }; },
    async saveDraft(_orgId, args) { return { ok: true, created: true, createOnly: args.createOnly === true }; },
    async testStep(_orgId, args) { return { ok: true, nodeId: args.nodeId }; },
    async simulateFlow(_orgId, args) { return { ok: true, slug: args.slug }; },
    async publishFlow(_orgId, args) { return { ok: true, slug: args.slug, flowVersionId: args.flowVersionId }; },
    async triggerRun(_orgId, args) { return { ok: true, slug: args.slug, mode: args.mode ?? 'sync' }; },
    async listRuns(_orgId, args) { return { ok: true, limit: args.limit ?? 50, runs: [] }; },
    async getRun(_orgId, args) { return { ok: true, runId: args.runId }; },
    async waitRun(_orgId, args) { return { ok: true, runId: args.runId, completed: true }; },
    async mintTriggerToken(_orgId, args) {
      const prefix = args.kind === 'webhook' ? 'flw' : args.kind === 'form' ? 'flf' : 'flc';
      return { ok: true, kind: args.kind, flowSlug: args.slug, token: `${prefix}_${'A'.repeat(32)}`, ingressPath: `/v1/ingress/${args.kind}/${prefix}_${'A'.repeat(32)}` };
    },
    async replayRun(_orgId, args) { return { ok: true, runId: 'run_replayed', workflowId: 'wf_replayed', fromNodeId: args.fromNodeId, overridePolicy: args.overridePolicy === true }; },
    async resumeRun(_orgId, args) { return { ok: true, runId: args.runId, kind: 'event', eventName: args.eventName }; },
    async stateKv(_orgId, args) { return { ok: true, op: args.op, namespace: args.namespace, ...(args.key ? { key: args.key } : {}) }; },
    async emitEvent(_orgId, args) { return { ok: true, status: 'accepted', eventName: args.eventName, eventId: args.eventId }; },
    async opsStatus(orgId) { return { ok: true, orgId, pendingApprovalCount: 0, recentFailureCount: 0, registeredCallbackCount: 0 }; },
    async manageCallbacks(_orgId, args) {
      if (args.op === 'register') {
        return { ok: true, op: 'register', callback: { id: args.id ?? 'cb_1', url: args.url, events: args.events }, signingSecret: `flcb_${'B'.repeat(32)}` };
      }
      if (args.op === 'delete') return { ok: true, op: 'delete', id: args.id, deleted: true };
      return { ok: true, op: 'list', count: 0, callbacks: [] };
    },
    ...overrides,
  };
}

test('CONTROL_PLANE_MCP_TOOLS defines 24 sorted valid tools with pinned digests', () => {
  assert.equal(CONTROL_PLANE_MCP_TOOLS.length, 24);
  const names = CONTROL_PLANE_MCP_TOOLS.map(t => t.name);
  assert.deepEqual(names, [...names].sort());
  assert.equal(new Set(names).size, 24);
  for (const tool of CONTROL_PLANE_MCP_TOOLS) {
    assert.ok(tool.name.startsWith(CONTROL_PLANE_TOOL_PREFIX));
    assert.equal(validateJsonSchema(tool.inputSchema), true);
    assert.match(tool.schemaHash, /^sha256:[a-f0-9]{64}$/);
  }
});

test('handleControlPlaneMcpJsonRpc enforces JSON-RPC, RBAC, confirm gates, and secret guards', async () => {
  const adminHandlers = makeHandlers(makeAuth({ orgRole: 'admin' }));
  const call = async (method: string, params?: unknown, handlers = adminHandlers): Promise<any> =>
    handleControlPlaneMcpJsonRpc(
      { jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) },
      handlers,
    );

  const init = await call('initialize');
  assert.equal(init.result.serverInfo.name, 'archway-flows-control-plane');
  assert.deepEqual((await call('ping')).result, {});
  assert.equal(await handleControlPlaneMcpJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, adminHandlers), null);
  assert.equal((await call('unknown/method')).error.code, -32601);
  assert.equal(((await handleControlPlaneMcpJsonRpc({ jsonrpc: '1.0', id: 1, method: 'ping' }, adminHandlers)) as any).error.code, -32600);
  assert.equal((await call('tools/call', { name: 'archway_flows_list', _meta: 'bad' })).error.code, -32602);

  const listed = await call('tools/list');
  assert.equal(listed.result.tools.length, 24);
  assert.match(listed.result._meta.connectorDigest, /^sha256:[a-f0-9]{64}$/);

  const noScopeHandlers = makeHandlers(makeAuth({ orgRole: 'viewer', scopes: [] }));
  assert.equal((await call('tools/list', undefined, noScopeHandlers)).error.code, -32003);

  const firstPartyViewer = makeHandlers(makeAuth({ orgRole: 'viewer', scopes: [], firstPartyProfileSession: true }));
  assert.equal((await call('tools/list', undefined, firstPartyViewer)).result.tools.length, 24);

  const viewerHandlers = makeHandlers(makeAuth({ orgRole: 'viewer', scopes: ['flows:read'] }));
  assert.equal((await call('tools/call', { name: 'archway_flows_list', arguments: {} }, viewerHandlers)).result.isError, false);
  assert.equal((await call('tools/call', { name: 'archway_flows_discover_tools', arguments: { connectProfileSlug: 'store-primary' } }, viewerHandlers)).result.isError, false);
  assert.equal((await call('tools/call', { name: 'archway_flows_discover_tools', arguments: { connectProfileSlug: 'store-primary', refresh: true } }, viewerHandlers)).error.code, -32003);
  assert.equal((await call('tools/call', { name: 'archway_flows_simulate', arguments: { slug: 'demo-flow' } }, viewerHandlers)).result.isError, false);
  assert.equal((await call('tools/call', { name: 'archway_flows_simulate', arguments: { slug: 'demo-flow', pinData: { n1: {} } } }, viewerHandlers)).error.code, -32003);
  assert.equal((await call('tools/call', { name: 'archway_flows_test_step', arguments: { slug: 'demo-flow', nodeId: 'step_1' } }, viewerHandlers)).result.isError, false);
  assert.equal((await call('tools/call', { name: 'archway_flows_test_step', arguments: { slug: 'demo-flow', nodeId: 'step_1', definition: {} } }, viewerHandlers)).error.code, -32003);
  assert.equal((await call('tools/call', { name: 'archway_flows_save_draft', arguments: { definition: {} } }, viewerHandlers)).error.code, -32003);
  assert.equal((await call('tools/call', { name: 'archway_flows_publish', arguments: { slug: 'demo-flow', flowVersionId: 'ver_1', confirm: true } }, viewerHandlers)).error.code, -32003);

  const editorHandlers = makeHandlers(makeAuth({ orgRole: 'editor', scopes: ['flows:read', 'flows:write'] }));
  assert.equal((await call('tools/call', { name: 'archway_flows_save_draft', arguments: { definition: {} } }, editorHandlers)).result.isError, false);
  assert.equal((await call('tools/call', { name: 'archway_flows_discover_tools', arguments: { connectProfileSlug: 'store-primary', refresh: true } }, editorHandlers)).result.isError, false);
  assert.equal((await call('tools/call', { name: 'archway_flows_publish', arguments: { slug: 'demo-flow', flowVersionId: 'ver_1', confirm: true } }, editorHandlers)).error.code, -32003);

  assert.equal((await call('tools/call', { name: 'archway_flows_publish', arguments: { slug: 'demo-flow', flowVersionId: 'ver_1', confirm: false } })).error.code, -32602);
  assert.equal((await call('tools/call', { name: 'archway_flows_publish', arguments: { slug: 'demo-flow', flowVersionId: 'ver_1' } })).error.code, -32602);
  assert.equal((await call('tools/call', { name: 'archway_flows_publish', arguments: { slug: 'demo-flow', flowVersionId: 'ver_1', confirm: true } })).result.isError, false);

  assert.equal((await call('tools/call', { name: 'archway_flows_validate', arguments: { definition: { apiKey: 'sk_live_12345678901234567890' } } })).error.code, -32602);
  assert.equal((await call('tools/call', { name: 'archway_flows_list', arguments: {}, _meta: { token: 'sk_live_12345678901234567890' } })).error.code, -32602);
  assert.equal((await call('tools/call', { name: 'archway_flows_list', arguments: {}, _meta: { progressToken: 'job-42' } })).result.isError, false);
  assert.equal((await call('tools/call', { name: 'archway_flows_list', arguments: {}, _meta: { progressToken: 42 } })).result.isError, false);
  assert.equal((await call('tools/call', { name: 'archway_flows_list', arguments: {}, _meta: { progressToken: 'sk_live_12345678901234567890' } })).error.code, -32602);

  const prefixedSecretDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'prefixed-http',
    title: 'Prefixed HTTP',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'call_api',
        type: 'http_request',
        method: 'GET',
        url: 'https://api.example.com/v1/items',
        headers: { Authorization: { $secretRef: 'env:API_KEY', prefix: 'Bearer ' } },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'call_api' }],
  };
  const prefixedHandlers = makeHandlers(makeAuth(), {
    async getFlow() { return { ok: true, flow: { slug: 'prefixed-http', definition: prefixedSecretDef } }; },
  });
  assert.equal((await call('tools/call', { name: 'archway_flows_validate', arguments: { definition: prefixedSecretDef } }, prefixedHandlers)).result.isError, false);
  assert.equal((await call('tools/call', { name: 'archway_flows_save_draft', arguments: { definition: prefixedSecretDef } }, prefixedHandlers)).result.isError, false);
  assert.equal((await call('tools/call', { name: 'archway_flows_get', arguments: { slug: 'prefixed-http' } }, prefixedHandlers)).result.isError, false);

  const leakyHandlers = makeHandlers(makeAuth(), {
    async getRun() { return { ok: true, secret: 'sk_live_12345678901234567890' }; },
    async getFlow() { throw new McpControlPlaneError('tool_error', 'not_found', { token: 'sk_live_12345678901234567890' }); },
  });
  const leaked = await call('tools/call', { name: 'archway_flows_get_run', arguments: { runId: 'run-1' } }, leakyHandlers);
  assert.equal(leaked.result.isError, true);
  assert.doesNotMatch(JSON.stringify(leaked), /sk_live_/);

  const leakedErr = await call('tools/call', { name: 'archway_flows_get', arguments: { slug: 'demo-flow' } }, leakyHandlers);
  assert.equal(leakedErr.result.isError, true);
  assert.doesNotMatch(JSON.stringify(leakedErr), /sk_live_/);

  const typedErrHandlers = makeHandlers(makeAuth(), {
    async getFlow() { throw new McpControlPlaneError('tool_error', 'not_found', { slug: 'missing-flow' }); },
    async listFlows() { throw new McpControlPlaneError('forbidden', 'Forbidden'); },
    async listRuns() { throw new McpControlPlaneError('invalid_params', 'Bad filter'); },
  });
  const notFound = await call('tools/call', { name: 'archway_flows_get', arguments: { slug: 'missing-flow' } }, typedErrHandlers);
  assert.equal(notFound.result.isError, true);
  assert.equal(notFound.result.structuredContent.error, 'not_found');
  assert.equal((await call('tools/call', { name: 'archway_flows_list', arguments: {} }, typedErrHandlers)).error.code, -32003);
  assert.equal((await call('tools/call', { name: 'archway_flows_list_runs', arguments: {} }, typedErrHandlers)).error.code, -32602);
});

test('handleAgentMcpJsonRpc blocks archway_flows_ shadowing and supports async and waiting_approval handoff', async () => {
  const skipped: string[] = [];
  let capturedMode: string | undefined;
  let flowStatus = 'succeeded';
  let flowAsyncAccepted = false;
  let flowOutput: unknown = { totalCents: 4200 };

  const services: AgentMcpServices = {
    ...makeHandlers(makeAuth({ orgRole: 'admin' })),
    listPublishedMcpFlows() {
      return [
        makePublishedFlow('lookup_order'),
        makePublishedFlow('archway_flows_publish'),
        makePublishedFlow('archway_flows_shadow'),
      ];
    },
    onSkippedFlow(rec) {
      skipped.push(String(rec.flow.trigger.toolName ?? rec.flow.slug));
    },
    invokePublishedMcpFlow(_orgId, _toolName, _args, _auth, options) {
      capturedMode = options?.executionMode;
      return {
        workflowId: 'wf_1',
        runId: 'run_1',
        status: flowStatus,
        output: flowOutput,
        ...(flowAsyncAccepted ? { asyncAccepted: true } : {}),
      };
    },
  };

  const call = async (method: string, params?: unknown): Promise<any> =>
    handleAgentMcpJsonRpc({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }, services);

  assert.equal((await call('initialize')).result.serverInfo.name, 'archway-flows-agent');
  const listed = await call('tools/list');
  const names = listed.result.tools.map((t: any) => t.name);
  assert.equal(names.length, 25);
  assert.ok(names.includes('lookup_order'));
  assert.ok(names.includes('archway_flows_publish'));
  assert.ok(!names.includes('archway_flows_shadow'));
  assert.deepEqual(skipped.sort(), ['archway_flows_publish', 'archway_flows_shadow']);
  const advertisedLookup = listed.result.tools.find((t: any) => t.name === 'lookup_order');
  assert.equal(validateJsonSchema(advertisedLookup.outputSchema), true);

  const syncRes = await call('tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_1' },
    _meta: { progressToken: 'job-42' },
  });
  assert.equal(syncRes.result.isError, false);
  assert.equal(capturedMode, undefined);
  assert.equal(matchesJsonSchema(syncRes.result.structuredContent, advertisedLookup.outputSchema), true);

  flowStatus = 'running';
  flowAsyncAccepted = true;
  flowOutput = { accepted: true, status: 'running' };
  const asyncRes = await call('tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_1' },
    _meta: { executionMode: 'async', progressToken: 'job-43' },
  });
  assert.equal(capturedMode, 'async');
  assert.equal(asyncRes.result.isError, false);
  assert.equal(asyncRes.result.structuredContent.asyncAccepted, true);
  assert.equal(asyncRes.result.structuredContent.pollTool, 'archway_flows_get_run');
  assert.equal(matchesJsonSchema(asyncRes.result.structuredContent, advertisedLookup.outputSchema), true);

  const unrequestedRunning = await call('tools/call', { name: 'lookup_order', arguments: { orderId: 'ord_1' } });
  assert.equal(unrequestedRunning.result.isError, true);

  flowStatus = 'waiting_approval';
  flowAsyncAccepted = false;
  flowOutput = { pendingWarrantId: 'war_1' };
  const approvalRes = await call('tools/call', { name: 'lookup_order', arguments: { orderId: 'ord_1' } });
  assert.equal(approvalRes.result.isError, false);
  assert.equal(approvalRes.result.structuredContent.pendingApproval, true);
  assert.equal(approvalRes.result.structuredContent.pollTool, 'archway_flows_get_run');
  assert.equal(matchesJsonSchema(approvalRes.result.structuredContent, advertisedLookup.outputSchema), true);

  flowOutput = { token: 'sk_live_12345678901234567890' };
  const leakedApproval = await call('tools/call', { name: 'lookup_order', arguments: { orderId: 'ord_1' } });
  assert.equal(leakedApproval.result.isError, true);
  assert.doesNotMatch(JSON.stringify(leakedApproval), /sk_live_/);

  assert.equal((await call('tools/call', { name: 'lookup_order', arguments: {}, _meta: { executionMode: 'bogus' } })).error.code, -32602);
  assert.equal((await call('tools/call', { name: 'lookup_order', arguments: {}, _meta: [] })).error.code, -32602);

  const directLegacyIgnored: any = await handleFlowMcpJsonRpc(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'lookup_order',
        arguments: { orderId: 'ord_2' },
        _meta: { executionMode: 'background', progressToken: 'job-legacy-2' },
      },
    },
    {
      auth: makeAuth(),
      listFlows: () => [makePublishedFlow('lookup_order')],
      invokeFlow: (_o, _n, _a, _auth, opts) => {
        assert.equal(opts, undefined);
        return {
          workflowId: 'wf_2',
          runId: 'run_2',
          status: 'succeeded',
          output: { totalCents: 100 },
        };
      },
    },
  );
  assert.equal(directLegacyIgnored.result.isError, false);
  assert.equal(directLegacyIgnored.result.structuredContent.status, 'succeeded');

  const directList: any = await handleFlowMcpJsonRpc(
    { jsonrpc: '2.0', id: 20, method: 'tools/list' },
    {
      auth: makeAuth(),
      listFlows: () => [makePublishedFlow('lookup_order')],
      invokeFlow: () => ({ workflowId: 'w', runId: 'r', status: 'succeeded', output: { totalCents: 1 } }),
    },
  );
  const directOutputSchema = directList.result.tools[0].outputSchema;
  assert.equal(validateJsonSchema(directOutputSchema), true);
  assert.equal(matchesJsonSchema(directLegacyIgnored.result.structuredContent, directOutputSchema), true);

  const directAsync: any = await handleFlowMcpJsonRpc(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'lookup_order',
        arguments: { orderId: 'ord_3' },
        _meta: { 'archway.flows/executionMode': 'async', progressToken: 'job-legacy-3' },
      },
    },
    {
      auth: makeAuth(),
      listFlows: () => [makePublishedFlow('lookup_order')],
      invokeFlow: (_o, _n, _a, _auth, opts) => ({
        workflowId: 'wf_3',
        runId: 'run_3',
        status: 'running',
        asyncAccepted: opts?.executionMode === 'async',
        output: { accepted: true },
      }),
    },
  );
  assert.equal(directAsync.result.isError, false);
  assert.equal(directAsync.result.structuredContent.asyncAccepted, true);
  assert.equal(directAsync.result.structuredContent.controlPlaneEndpoint, '/v1/mcp/control-plane');
  assert.equal(directAsync.result.structuredContent.pollTool, 'archway_flows_get_run');
  assert.equal(directAsync.result.structuredContent.pollPath, '/v1/runs/run_3');
  assert.equal(matchesJsonSchema(directAsync.result.structuredContent, directOutputSchema), true);

  const directBadNamespaced: any = await handleFlowMcpJsonRpc(
    {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'lookup_order',
        arguments: { orderId: 'ord_4' },
        _meta: { 'archway.flows/executionMode': 'invalid' },
      },
    },
    {
      auth: makeAuth(),
      listFlows: () => [makePublishedFlow('lookup_order')],
      invokeFlow: () => ({ workflowId: 'w', runId: 'r', status: 'succeeded', output: { totalCents: 1 } }),
    },
  );
  assert.equal(directBadNamespaced.error.code, -32602);

  for (const badMeta of [
    { progressToken: true },
    { progressToken: 'sk_live_12345678901234567890' },
    { token: 'sk_live_12345678901234567890' },
  ]) {
    const rejected: any = await handleFlowMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'lookup_order', arguments: { orderId: 'ord_5' }, _meta: badMeta },
      },
      {
        auth: makeAuth(),
        listFlows: () => [makePublishedFlow('lookup_order')],
        invokeFlow: () => ({ workflowId: 'w', runId: 'r', status: 'succeeded', output: { totalCents: 1 } }),
      },
    );
    assert.equal(rejected.error.code, -32602, JSON.stringify(badMeta));
  }

  let deepSchema: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < 31; i += 1) {
    deepSchema = { type: 'object', properties: { n: deepSchema }, additionalProperties: false };
  }
  assert.equal(validateJsonSchema(deepSchema), true);
  const deepFlow = makePublishedFlow('deep_flow');
  deepFlow.flow.trigger.outputSchema = deepSchema;
  const deepLegacyList: any = await handleFlowMcpJsonRpc(
    { jsonrpc: '2.0', id: 6, method: 'tools/list' },
    {
      auth: makeAuth(),
      listFlows: () => [deepFlow],
      invokeFlow: () => ({ workflowId: 'w', runId: 'r', status: 'succeeded', output: {} }),
    },
  );
  assert.equal(validateJsonSchema(deepLegacyList.result.tools[0].outputSchema), true);
  const deepAgentList: any = await handleAgentMcpJsonRpc(
    { jsonrpc: '2.0', id: 7, method: 'tools/list' },
    {
      ...makeHandlers(makeAuth()),
      listPublishedMcpFlows: () => [deepFlow],
      invokePublishedMcpFlow: () => ({ workflowId: 'w', runId: 'r', status: 'succeeded', output: {} }),
    },
  );
  const deepAgentTool = deepAgentList.result.tools.find((t: any) => t.name === 'deep_flow');
  assert.equal(validateJsonSchema(deepAgentTool.outputSchema), true);
});

test('operational control-plane MCP tools enforce RBAC, confirm gates, op params, namespaces, and minted secret guards', async () => {
  const adminHandlers = makeHandlers(makeAuth({ orgRole: 'admin', scopes: ['flows:read', 'flows:write'] }));
  const editorHandlers = makeHandlers(makeAuth({ orgRole: 'editor', scopes: ['flows:read', 'flows:write'] }));
  const viewerHandlers = makeHandlers(makeAuth({ orgRole: 'viewer', scopes: ['flows:read'] }));
  const call = async (name: string, args: Record<string, unknown>, handlers = adminHandlers): Promise<any> =>
    handleControlPlaneMcpJsonRpc(
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name, arguments: args } },
      handlers,
    );

  assert.equal((await call('archway_flows_ops_status', {}, viewerHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_manage_callbacks', { op: 'list' }, viewerHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_manage_callbacks', { op: 'list', url: 'https://hooks.example.com/cb' }, viewerHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_manage_callbacks', { op: 'register', url: 'https://hooks.example.com/cb', events: ['run.completed'], confirm: true }, editorHandlers)).error.code, -32003);
  assert.equal((await call('archway_flows_manage_callbacks', { op: 'register', url: 'https://hooks.example.com/cb', events: ['run.completed'] }, adminHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_manage_callbacks', { op: 'delete', id: 'cb_1', url: 'https://hooks.example.com/cb', confirm: true }, adminHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_manage_callbacks', { op: 'delete', id: 'cb_1', confirm: false }, adminHandlers)).error.code, -32602);
  const regOk = await call('archway_flows_manage_callbacks', { op: 'register', url: 'https://hooks.example.com/cb', events: ['run.completed'], confirm: true }, adminHandlers);
  assert.equal(regOk.result.isError, false);
  assert.match(regOk.result.structuredContent.signingSecret, /^flcb_[A-Za-z0-9_-]{32}$/);
  assert.equal((await call('archway_flows_manage_callbacks', { op: 'delete', id: 'cb_1', confirm: true }, adminHandlers)).result.isError, false);

  assert.equal((await call('archway_flows_mint_trigger_token', { slug: 'demo-flow', kind: 'webhook', confirm: true }, editorHandlers)).error.code, -32003);
  assert.equal((await call('archway_flows_mint_trigger_token', { slug: 'demo-flow', kind: 'webhook', confirm: false }, adminHandlers)).error.code, -32602);
  for (const kind of ['webhook', 'form', 'chat'] as const) {
    const minted = await call('archway_flows_mint_trigger_token', { slug: 'demo-flow', kind, confirm: true }, adminHandlers);
    assert.equal(minted.result.isError, false);
    assert.match(minted.result.structuredContent.token, /^fl[wfc]_[A-Za-z0-9_-]{32}$/);
  }

  assert.equal((await call('archway_flows_emit_event', { eventName: 'crm_deal_won', eventId: 'evt_12345678', payload: {}, confirm: true }, editorHandlers)).error.code, -32003);
  assert.equal((await call('archway_flows_emit_event', { eventName: 'crm_deal_won', eventId: 'evt_12345678', payload: {} }, adminHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_emit_event', { eventName: 'crm_deal_won', eventId: 'evt_12345678', payload: {}, confirm: true }, adminHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_emit_event', { eventName: 'a', eventId: 'evt_12345678', payload: {}, confirm: true }, adminHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_emit_event', { eventName: `a${'b'.repeat(127)}`, eventId: 'evt_12345678', payload: {}, confirm: true }, adminHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_emit_event', { eventName: 'crm.deal_won', eventId: 'evt_12345678', payload: {}, confirm: true }, adminHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_emit_event', { eventName: 'crm-deal-won', eventId: 'evt_12345678', payload: {}, confirm: true }, adminHandlers)).error.code, -32602);

  assert.equal((await call('archway_flows_replay_run', { runId: 'run_1', fromNodeId: 'step_1', confirm: true }, editorHandlers)).error.code, -32003);
  assert.equal((await call('archway_flows_replay_run', { runId: 'run_1', fromNodeId: 'step_1', confirm: false }, adminHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_replay_run', { runId: 'run_1', fromNodeId: 'step_1', idempotencyKey: 'replay_k1', confirm: true }, adminHandlers)).result.isError, false);

  assert.equal((await call('archway_flows_resume_run', { runId: 'run_1', eventName: 'order_confirmed', payload: { ok: true } }, editorHandlers)).error.code, -32003);
  assert.equal((await call('archway_flows_resume_run', { runId: 'run_1', eventName: 'order_confirmed', payload: { ok: true } }, adminHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_resume_run', { runId: 'run_1', eventName: 'WarehouseAck', payload: { ok: true } }, adminHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_resume_run', { runId: 'run_1', eventName: 'ops:ack:1', payload: { ok: true } }, adminHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_resume_run', { runId: 'run_1', eventName: 'a', payload: { ok: true } }, adminHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_resume_run', { runId: 'run_1', eventName: 'a'.repeat(128), payload: { ok: true } }, adminHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_resume_run', { runId: 'run_1', eventName: 'bad..name', payload: { ok: true } }, adminHandlers)).error.code, -32602);

  assert.equal((await call('archway_flows_state_kv', { op: 'list', namespace: 'poll_cursor' }, viewerHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_state_kv', { op: 'list', namespace: '_agent_callbacks' }, adminHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_state_kv', { op: 'list', namespace: 'agent:crm', key: 'bad' }, viewerHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_state_kv', { op: 'list', namespace: 'agent:crm', cursor: 'k_010', limit: 25 }, viewerHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_state_kv', { op: 'get', namespace: 'agent:crm', key: 'cursor', ttlSeconds: 60 }, viewerHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_state_kv', { op: 'get', namespace: 'agent:crm', key: 'cursor', cursor: 'k_1' }, viewerHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_state_kv', { op: 'set', namespace: 'agent:crm', key: 'cursor', value: { n: 1 }, limit: 10 }, editorHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_state_kv', { op: 'set', namespace: 'agent:crm', key: 'cursor', value: { n: 1 }, cursor: 'k_1' }, editorHandlers)).error.code, -32602);
  assert.equal((await call('archway_flows_state_kv', { op: 'get', namespace: 'agent:crm', key: 'cursor' }, viewerHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_state_kv', { op: 'set', namespace: 'agent:crm', key: 'cursor', value: { n: 1 } }, viewerHandlers)).error.code, -32003);
  assert.equal((await call('archway_flows_state_kv', { op: 'set', namespace: 'agent:crm', key: 'cursor', value: { n: 1 } }, editorHandlers)).result.isError, false);
  assert.equal((await call('archway_flows_state_kv', { op: 'delete', namespace: 'agent:crm', key: 'cursor' }, editorHandlers)).result.isError, false);

  const leakyMintHandlers = makeHandlers(makeAuth({ orgRole: 'admin' }), {
    async mintTriggerToken() { return { ok: true, token: ['sk', 'live', '123456789012345678901234'].join('_') }; },
    async manageCallbacks(_orgId, args) {
      if (args.op === 'list') return { ok: true, op: 'list', signingSecret: `flcb_${'C'.repeat(32)}` };
      return { ok: true, op: 'register', signingSecret: ['ghp', '123456789012345678901234567890123456'].join('_') };
    },
  });
  const badMint = await call('archway_flows_mint_trigger_token', { slug: 'demo-flow', kind: 'webhook', confirm: true }, leakyMintHandlers);
  assert.equal(badMint.result.isError, true);
  assert.doesNotMatch(JSON.stringify(badMint), /sk_live_/);
  const badCbReg = await call('archway_flows_manage_callbacks', { op: 'register', url: 'https://hooks.example.com/cb', events: ['run.completed'], confirm: true }, leakyMintHandlers);
  assert.equal(badCbReg.result.isError, true);
  assert.doesNotMatch(JSON.stringify(badCbReg), /ghp_/);
  const badCbList = await call('archway_flows_manage_callbacks', { op: 'list' }, leakyMintHandlers);
  assert.equal(badCbList.result.isError, true);
  assert.doesNotMatch(JSON.stringify(badCbList), /flcb_/);
});

test('provenance export and shadow replay MCP tools expose closed schemas, read-only annotations, RBAC and dispatch', async () => {
  const exportTool = CONTROL_PLANE_MCP_TOOLS.find(tool => tool.name === 'archway_flows_export_bundle')!;
  const shadowTool = CONTROL_PLANE_MCP_TOOLS.find(tool => tool.name === 'archway_flows_shadow_replay')!;
  assert.ok(exportTool && shadowTool);
  for (const tool of [exportTool, shadowTool]) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.idempotentHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(validateJsonSchema(tool.inputSchema));
    assert.match(tool.schemaHash, /^sha256:[0-9a-f]{64}$/);
  }
  assert.equal(exportTool.requiredAccess, 'read');
  assert.equal(shadowTool.requiredAccess, 'author');
  assert.deepEqual(exportTool.inputSchema.required, ['runId']);
  assert.deepEqual(Object.keys(exportTool.inputSchema.properties ?? {}), ['runId']);
  assert.deepEqual(shadowTool.inputSchema.required, ['slug']);
  assert.ok(matchesJsonSchema({ slug: 'demo-flow', limit: 20, runIds: ['run_1'] }, shadowTool.inputSchema));
  assert.ok(!matchesJsonSchema({ slug: 'demo-flow', limit: 21 }, shadowTool.inputSchema));
  assert.ok(!matchesJsonSchema({ slug: 'demo-flow', limit: 1.5 }, shadowTool.inputSchema));
  assert.ok(!matchesJsonSchema({ slug: 'demo-flow', runIds: Array.from({ length: 21 }, (_, i) => `run_${i}`) }, shadowTool.inputSchema));
  assert.ok(!matchesJsonSchema({ slug: 'demo-flow', extra: true }, shadowTool.inputSchema));
  assert.ok(!matchesJsonSchema({ runId: 'run_1', includeSteps: true }, exportTool.inputSchema));

  const exportCalls: Array<{ orgId: string; runId: string }> = [];
  const shadowCalls: Array<Record<string, unknown>> = [];
  const overrides: Partial<ControlPlaneMcpHandlers> = {
    async exportBundle(orgId, args) {
      exportCalls.push({ orgId, runId: args.runId });
      return { ok: true, bundle: { runId: args.runId, bundleDigest: `sha256:${'a'.repeat(64)}` } };
    },
    async shadowReplay(orgId, args) {
      shadowCalls.push({ orgId, ...args });
      return { ok: true, flowSlug: args.slug, zeroExternalWritesVerified: true, summary: { totalReplayed: 0 }, results: [] };
    },
  };
  const viewer = makeHandlers(makeAuth({ orgRole: 'viewer', scopes: ['flows:read'] }), overrides);
  const editor = makeHandlers(makeAuth({ orgRole: 'editor', scopes: ['flows:read', 'flows:write'] }), overrides);
  const readOnlyEditor = makeHandlers(makeAuth({ orgRole: 'editor', scopes: ['flows:read'] }), overrides);
  const call = async (name: string, args: Record<string, unknown>, handlers: ControlPlaneMcpHandlers): Promise<any> =>
    handleControlPlaneMcpJsonRpc({ jsonrpc: '2.0', id: 77, method: 'tools/call', params: { name, arguments: args } }, handlers);

  const exported = await call('archway_flows_export_bundle', { runId: 'run_42' }, viewer);
  assert.equal(exported.result.isError, false);
  assert.equal(exported.result.structuredContent.bundle.runId, 'run_42');
  assert.deepEqual(exportCalls, [{ orgId: 'org-a', runId: 'run_42' }]);
  assert.equal((await call('archway_flows_export_bundle', { runId: '../etc' }, viewer)).error.code, -32602);
  assert.equal((await call('archway_flows_export_bundle', {}, viewer)).error.code, -32602);

  assert.equal((await call('archway_flows_shadow_replay', { slug: 'demo-flow' }, viewer)).error.code, -32003);
  assert.equal((await call('archway_flows_shadow_replay', { slug: 'demo-flow' }, readOnlyEditor)).error.code, -32003);
  assert.equal((await call('archway_flows_shadow_replay', { slug: 'demo-flow', limit: 25 }, editor)).error.code, -32602);
  assert.equal((await call('archway_flows_shadow_replay', { slug: 'demo-flow', definition: {}, versionId: 'ver_1' }, editor)).error.code, -32602);
  const secretDraft = { slug: 'demo-flow', headers: { authorization: ['Bearer', 'Z'.repeat(32)].join(' ') } };
  assert.equal((await call('archway_flows_shadow_replay', { slug: 'demo-flow', definition: secretDraft }, editor)).error.code, -32602);
  const refDraft = {
    slug: 'demo-flow',
    nodes: [{ id: 'fetch', type: 'http_request', method: 'GET', url: 'https://api.example.test/orders', headers: { Authorization: { $secretRef: 'env:ORDERS_TOKEN', prefix: 'Bearer ' } } }],
  };
  const refAccepted = await call('archway_flows_shadow_replay', { slug: 'demo-flow', definition: refDraft }, editor);
  assert.equal(refAccepted.result.isError, false);
  assert.deepEqual(shadowCalls.pop(), { orgId: 'org-a', slug: 'demo-flow', definition: refDraft });
  const shadowed = await call('archway_flows_shadow_replay', { slug: 'demo-flow', versionId: 'ver_1', limit: 3, runIds: ['run_1', 'run_2'] }, editor);
  assert.equal(shadowed.result.isError, false);
  assert.equal(shadowed.result.structuredContent.zeroExternalWritesVerified, true);
  assert.deepEqual(shadowCalls, [{ orgId: 'org-a', slug: 'demo-flow', versionId: 'ver_1', limit: 3, runIds: ['run_1', 'run_2'] }]);

  const missing = makeHandlers(makeAuth(), {});
  assert.equal((await call('archway_flows_export_bundle', { runId: 'run_1' }, missing)).result.structuredContent.error, 'export_bundle_unavailable');
  assert.equal((await call('archway_flows_shadow_replay', { slug: 'demo-flow' }, missing)).result.structuredContent.error, 'shadow_replay_unavailable');

  const leaky = makeHandlers(makeAuth(), {
    async exportBundle() { return { ok: true, bundle: { note: ['sk', 'live', 'Y'.repeat(24)].join('_') } }; },
  });
  const rejected = await call('archway_flows_export_bundle', { runId: 'run_1' }, leaky);
  assert.equal(rejected.result.isError, true);
  assert.doesNotMatch(JSON.stringify(rejected), /sk_live_/);

  const mintedToken = ['flw', 'm'.repeat(32)].join('_');
  assert.equal((await call('archway_flows_shadow_replay', { slug: 'demo-flow', versionId: mintedToken }, editor)).error.code, -32602);
  const leakyMinted = makeHandlers(makeAuth(), {
    async exportBundle() { return { ok: true, bundle: { workflowId: `org-a:demo-flow:agent:${mintedToken}` } }; },
    async shadowReplay() { return { ok: true, results: [{ workflowId: `org-a:demo-flow:agent:${mintedToken}` }] }; },
  });
  const rejectedMintedBundle = await call('archway_flows_export_bundle', { runId: 'run_1' }, leakyMinted);
  assert.equal(rejectedMintedBundle.result.isError, true);
  assert.equal(JSON.stringify(rejectedMintedBundle).includes(mintedToken), false);
  const rejectedMintedShadow = await call('archway_flows_shadow_replay', { slug: 'demo-flow' }, leakyMinted);
  assert.equal(rejectedMintedShadow.result.isError, true);
  assert.equal(JSON.stringify(rejectedMintedShadow).includes(mintedToken), false);
});

test('archway_flows_handoff exposes a closed non-idempotent open-world write schema, author RBAC, reply channel pairing and dispatch', async () => {
  const tool = CONTROL_PLANE_MCP_TOOLS.find(entry => entry.name === 'archway_flows_handoff')!;
  assert.ok(tool);
  assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  assert.equal(tool.requiredAccess, 'author');
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.required, ['targetFlowSlug', 'senderAgent', 'correlationId', 'input']);
  assert.ok(validateJsonSchema(tool.inputSchema));
  const base = { targetFlowSlug: 'order-router', senderAgent: 'planner', correlationId: 'corr-1', input: { orderId: 'o_1' } };
  assert.ok(matchesJsonSchema(base, tool.inputSchema));
  assert.ok(matchesJsonSchema({ ...base, replyChannel: { kind: 'flow_event', eventName: 'order_routed' }, ttlSeconds: 30 }, tool.inputSchema));
  assert.ok(!matchesJsonSchema({ ...base, ttlSeconds: 29 }, tool.inputSchema));
  assert.ok(!matchesJsonSchema({ ...base, ttlSeconds: 86401 }, tool.inputSchema));
  assert.ok(!matchesJsonSchema({ ...base, targetFlowSlug: 'Bad Slug' }, tool.inputSchema));
  assert.ok(!matchesJsonSchema({ ...base, senderAgent: 'Planner' }, tool.inputSchema));
  assert.ok(!matchesJsonSchema({ ...base, replyChannel: { kind: 'kv_mailbox' } }, tool.inputSchema));
  assert.ok(!matchesJsonSchema({ ...base, extra: true }, tool.inputSchema));

  const handoffCalls: Array<Record<string, unknown>> = [];
  const overrides: Partial<ControlPlaneMcpHandlers> = {
    async handoff(orgId, args) {
      handoffCalls.push({ orgId, ...args });
      return { ok: true, handoff: { handoffId: 'ho-1', envelopeDigest: `sha256:${'c'.repeat(64)}`, signature: 'd'.repeat(64) }, runId: 'run_1', workflowId: 'wf_1', status: 'running' };
    },
  };
  const viewer = makeHandlers(makeAuth({ orgRole: 'viewer', scopes: ['flows:read'] }), overrides);
  const readOnlyEditor = makeHandlers(makeAuth({ orgRole: 'editor', scopes: ['flows:read'] }), overrides);
  const editor = makeHandlers(makeAuth({ orgRole: 'editor', scopes: ['flows:read', 'flows:write'] }), overrides);
  const call = async (args: Record<string, unknown>, handlers: ControlPlaneMcpHandlers): Promise<any> =>
    handleControlPlaneMcpJsonRpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'archway_flows_handoff', arguments: args } }, handlers);

  assert.equal((await call(base, viewer)).error.code, -32003);
  assert.equal((await call(base, readOnlyEditor)).error.code, -32003);
  assert.equal((await call({ ...base, replyChannel: { kind: 'flow_event' } }, editor)).error.code, -32602);
  assert.equal((await call({ ...base, replyChannel: { kind: 'signed_webhook', eventName: 'order_routed' } }, editor)).error.code, -32602);
  assert.equal((await call({ ...base, replyChannel: { kind: 'flow_event', eventName: 'order_routed', url: 'https://hooks.example.com/x' } }, editor)).error.code, -32602);
  assert.equal((await call({ ...base, input: { token: ['sk', 'live', 'Q'.repeat(24)].join('_') } }, editor)).error.code, -32602);
  assert.equal((await call({ ...base, idempotencyKey: ['flw', 'm'.repeat(32)].join('_') }, editor)).error.code, -32602);
  assert.equal(handoffCalls.length, 0);

  const dispatched = await call({
    ...base,
    responderAgent: 'router',
    expectedOutputSchema: { type: 'object' },
    replyChannel: { kind: 'signed_webhook', url: 'https://hooks.example.com/reply' },
    ttlSeconds: 600,
    idempotencyKey: 'key-1',
  }, editor);
  assert.equal(dispatched.result.isError, false);
  assert.equal(dispatched.result.structuredContent.handoff.handoffId, 'ho-1');
  assert.deepEqual(handoffCalls, [{
    orgId: 'org-a',
    targetFlowSlug: 'order-router',
    senderAgent: 'planner',
    responderAgent: 'router',
    correlationId: 'corr-1',
    input: { orderId: 'o_1' },
    expectedOutputSchema: { type: 'object' },
    replyChannel: { kind: 'signed_webhook', url: 'https://hooks.example.com/reply' },
    ttlSeconds: 600,
    idempotencyKey: 'key-1',
  }]);

  const missing = makeHandlers(makeAuth(), {});
  assert.equal((await call(base, missing)).result.structuredContent.error, 'handoff_unavailable');
});
