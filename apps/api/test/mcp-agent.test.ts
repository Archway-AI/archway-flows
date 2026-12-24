import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { applyControlPlaneSchema, createPool } from '@archwayai/flows-db';
import {
  WorkflowBridgeError,
  createApp,
  createStaticTokenAuthResolver,
  signInternalRequest,
  type StartWorkflowRequest,
} from '../dist/index.js';

test('Postgres 18 API: Agent-first MCP control plane, unified /v1/mcp/agent, async handoff, RBAC, and RLS', async (t) => {
  const adminUrl = process.env.FLOWS_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!adminUrl) {
    t.skip('DATABASE_URL not configured');
    return;
  }
  const appUrlRaw = process.env.FLOWS_APP_DATABASE_URL;
  const parsedAppUrl = appUrlRaw ? new URL(appUrlRaw) : new URL(adminUrl);
  const appPassword = appUrlRaw
    ? decodeURIComponent(parsedAppUrl.password)
    : (process.env.FLOWS_TEST_APP_PASSWORD ?? 'flows_test_app_password_2026');
  if (!appUrlRaw) {
    parsedAppUrl.username = 'flows_app';
    parsedAppUrl.password = appPassword;
  }
  const adminPool = createPool(adminUrl, { connectionTimeoutMillis: 1000 });
  try {
    await adminPool.query('SELECT 1');
  } catch (error) {
    await adminPool.end();
    if (process.env.FLOWS_REQUIRE_PG === '1' || process.env.FLOWS_TEST_DATABASE_URL) throw error;
    t.skip('Postgres unavailable');
    return;
  }
  try {
    const existingRole = await adminPool.query("SELECT 1 FROM pg_roles WHERE rolname='flows_app'");
    if (!existingRole.rows.length || process.env.FLOWS_TEST_BOOTSTRAP === '1') {
      await applyControlPlaneSchema(adminPool, { appPassword });
    }
  } finally {
    await adminPool.end();
  }
  const pool = createPool(parsedAppUrl.toString());
  t.after(async () => {
    await pool.end();
  });

  const orgA = `org_mcp_a_${randomUUID().slice(0, 8)}`;
  const orgB = `org_mcp_b_${randomUUID().slice(0, 8)}`;
  const tokAdminA = `tok_adm_a_${randomUUID()}`;
  const tokEditorA = `tok_ed_a_${randomUUID()}`;
  const tokViewerA = `tok_vw_a_${randomUUID()}`;
  const tokNoScopeA = `tok_ns_a_${randomUUID()}`;
  const tokAdminB = `tok_adm_b_${randomUUID()}`;
  const internalSecret = 'internal_test_secret_agent_mcp_123456';

  const startedAsync: StartWorkflowRequest[] = [];
  const startedSync: Array<StartWorkflowRequest & { readonly timeoutMs?: number }> = [];
  let nextSyncStatus = 'succeeded';
  let nextSyncOutput: unknown = { totalCents: 2500 };
  let nextSyncError: ((req: StartWorkflowRequest & { readonly timeoutMs?: number }) => Promise<void> | void) | null = null;

  const app = createApp({
    pool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    authResolver: createStaticTokenAuthResolver({
      [tokAdminA]: { orgId: orgA, actorId: 'admin-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
      [tokNoScopeA]: { orgId: orgA, actorId: 'noscope-a', orgRole: 'member', scopes: [] },
      [tokAdminB]: { orgId: orgB, actorId: 'admin-b', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        startedAsync.push(req);
        return { workflowId: req.workflowId, runId: `trun_async_${startedAsync.length}` };
      },
      async startSyncWebhook(req) {
        startedSync.push(req);
        if (nextSyncError) {
          const fn = nextSyncError;
          nextSyncError = null;
          await fn(req);
        }
        return {
          status: 200,
          headers: {},
          body: nextSyncOutput,
          output: nextSyncOutput,
          runId: `trun_sync_${startedSync.length}`,
          runStatus: nextSyncStatus,
        };
      },
      async listConnectTools(req) {
        return {
          liveAvailable: true,
          skippedCount: 0,
          truncated: false,
          tools: [
            {
              name: 'shopify.get_order',
              description: `Fetch order for ${req.connectProfileSlug}`,
              schemaHash: `sha256:${'a'.repeat(64)}`,
              inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'], additionalProperties: false },
              annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
            },
          ],
        };
      },
    },
  });

  const rpc = async (path: string, token: string, method: string, params?: unknown) => {
    const res = await app.request(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }),
    });
    return { status: res.status, body: (await res.json()) as any };
  };

  assert.equal((await app.request('/v1/mcp/control-plane', { method: 'POST', body: '{}' })).status, 401);
  assert.equal((await app.request('/v1/mcp/agent', { method: 'POST', body: '{}' })).status, 401);

  const noScopeRes = await rpc('/v1/mcp/agent', tokNoScopeA, 'tools/list');
  assert.equal(noScopeRes.status, 200);
  assert.equal(noScopeRes.body.error.code, -32003);

  const discoverViewer = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_discover_tools',
    arguments: { connectProfileSlug: 'store-primary', includeWebhookProviders: true },
  });
  assert.equal(discoverViewer.status, 200);
  assert.equal(discoverViewer.body.result.isError, false);
  assert.equal(discoverViewer.body.result.structuredContent.liveAvailable, true);
  assert.ok(discoverViewer.body.result.structuredContent.webhookProviders.length >= 15);

  const discoverRefreshViewer = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_discover_tools',
    arguments: { connectProfileSlug: 'store-primary', refresh: true },
  });
  assert.equal(discoverRefreshViewer.body.error.code, -32003);

  const imported = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_import_n8n',
    arguments: {
      slug: 'imported-agent-flow',
      title: 'Imported Agent Flow',
      workflow: {
        name: 'Demo',
        nodes: [
          { id: '1', name: 'Manual Trigger', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
          { id: '2', name: 'Set Fields', type: 'n8n-nodes-base.set', typeVersion: 3, position: [240, 0], parameters: { assignments: { assignments: [{ name: 'ok', value: 'yes', type: 'string' }] } } },
        ],
        connections: {
          'Manual Trigger': { main: [[{ node: 'Set Fields', type: 'main', index: 0 }]] },
        },
      },
    },
  });
  assert.equal(imported.body.result.isError, false);
  assert.equal(imported.body.result.structuredContent.definition.slug, 'imported-agent-flow');

  const rejectedImport = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_import_n8n',
    arguments: {
      slug: 'imported-unlooped-batches',
      workflow: {
        name: 'Unlooped Batches',
        nodes: [
          { id: '1', name: 'Hook', type: 'n8n-nodes-base.webhook', typeVersion: 1, position: [0, 0], parameters: {} },
          { id: '2', name: 'Loop', type: 'n8n-nodes-base.splitInBatches', typeVersion: 3, position: [240, 0], parameters: { batchSize: 1 } },
          { id: '3', name: 'Work', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [480, 0], parameters: {} },
        ],
        connections: {
          Hook: { main: [[{ node: 'Loop', type: 'main', index: 0 }]] },
          Loop: { main: [[], [{ node: 'Work', type: 'main', index: 0 }]] },
        },
      },
    },
  });
  assert.equal(rejectedImport.body.result.isError, true);
  assert.equal(rejectedImport.body.result.structuredContent.ok, false);
  assert.equal(rejectedImport.body.result.structuredContent.report.validation.ok, false);

  const invalidDraft = {
    schema: 'archway.flows.definition.v1',
    slug: 'never-orphaned',
    title: 'Broken',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'missing_node' }],
  };
  const valBad = await rpc('/v1/mcp/control-plane', tokViewerA, 'tools/call', {
    name: 'archway_flows_validate',
    arguments: { definition: invalidDraft },
  });
  assert.equal(valBad.body.result.isError, true);
  assert.equal(valBad.body.result.structuredContent.ok, false);

  const saveBad = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_save_draft',
    arguments: { definition: invalidDraft, createOnly: true },
  });
  assert.equal(saveBad.body.result.isError, true);
  const checkOrphan = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get',
    arguments: { slug: 'never-orphaned' },
  });
  assert.equal(checkOrphan.body.result.isError, true);
  assert.equal(checkOrphan.body.result.structuredContent.error, 'not_found');

  const manualFlowDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'agent-echo',
    title: 'Agent Echo',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'shape',
        type: 'transform',
        input: {},
        fields: {
          echoed: { $expr: 'trigger.note' },
          tag: 'v1',
        },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'shape' }],
  };

  const viewerSave = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_save_draft',
    arguments: { definition: manualFlowDef, createOnly: true },
  });
  assert.equal(viewerSave.body.error.code, -32003);

  const savedV1 = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_save_draft',
    arguments: { definition: manualFlowDef, createOnly: true },
  });
  assert.equal(savedV1.body.result.isError, false);
  assert.equal(savedV1.body.result.structuredContent.created, true);
  assert.equal(savedV1.body.result.structuredContent.versionNum, 1);
  const version1Id = savedV1.body.result.structuredContent.flowVersionId;

  const conflictCreateOnly = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_save_draft',
    arguments: { definition: manualFlowDef, createOnly: true },
  });
  assert.equal(conflictCreateOnly.body.result.isError, true);
  assert.equal(conflictCreateOnly.body.result.structuredContent.error, 'slug_already_exists');

  const savedV2 = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_save_draft',
    arguments: { definition: manualFlowDef },
  });
  assert.equal(savedV2.body.result.isError, false);
  assert.equal(savedV2.body.result.structuredContent.created, false);
  assert.equal(savedV2.body.result.structuredContent.versionNum, 2);
  const version2Id = savedV2.body.result.structuredContent.flowVersionId;
  assert.notEqual(version2Id, version1Id);

  const listedDrafts = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_list',
    arguments: { status: 'draft' },
  });
  assert.equal(listedDrafts.body.result.structuredContent.count, 1);
  assert.equal(listedDrafts.body.result.structuredContent.flows[0].trigger_type, 'manual');

  const testStepDraft = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_test_step',
    arguments: { slug: 'agent-echo', nodeId: 'shape', triggerPayload: { note: 'hello-agent' } },
  });
  assert.equal(testStepDraft.body.result.isError, false);
  assert.equal(testStepDraft.body.result.structuredContent.executedExternalWrites, 0);
  assert.deepEqual(testStepDraft.body.result.structuredContent.output, { echoed: 'hello-agent', tag: 'v1' });

  const simDraft = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_simulate',
    arguments: { slug: 'agent-echo', triggerPayload: { note: 'sim-agent' } },
  });
  assert.equal(simDraft.body.result.isError, false);
  assert.equal(simDraft.body.result.structuredContent.executedExternalWrites, 0);

  const editorPublish = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_publish',
    arguments: { slug: 'agent-echo', flowVersionId: version2Id, confirm: true },
  });
  assert.equal(editorPublish.body.error.code, -32003);

  const adminPublish = await rpc('/v1/mcp/agent', tokAdminA, 'tools/call', {
    name: 'archway_flows_publish',
    arguments: { slug: 'agent-echo', flowVersionId: version2Id, confirm: true },
  });
  assert.equal(adminPublish.body.result.isError, false);

  const draftV3Def = {
    ...manualFlowDef,
    nodes: [
      {
        id: 'shape',
        type: 'transform',
        input: {},
        fields: {
          echoed: { $expr: 'trigger.note' },
          tag: 'v3-draft',
        },
      },
    ],
  };
  const savedV3 = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_save_draft',
    arguments: { definition: draftV3Def },
  });
  const version3Id = savedV3.body.result.structuredContent.flowVersionId;
  const testActiveDefault = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_test_step',
    arguments: { slug: 'agent-echo', nodeId: 'shape', triggerPayload: { note: 'cmp' } },
  });
  assert.equal(testActiveDefault.body.result.structuredContent.output.tag, 'v1');
  const testDraftV3 = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_test_step',
    arguments: { slug: 'agent-echo', nodeId: 'shape', flowVersionId: version3Id, triggerPayload: { note: 'cmp' } },
  });
  assert.equal(testDraftV3.body.result.structuredContent.output.tag, 'v3-draft');
  const simDraftV3 = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_simulate',
    arguments: { slug: 'agent-echo', flowVersionId: version3Id, triggerPayload: { note: 'cmp' } },
  });
  assert.equal(simDraftV3.body.result.isError, false);
  assert.equal(simDraftV3.body.result.structuredContent.steps[0].output.tag, 'v3-draft');

  const syncRun = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'sync-1' }, mode: 'sync', waitTimeoutMs: 120, idempotencyKey: 'idem_001' },
  });
  assert.equal(syncRun.body.result.isError, false);
  assert.equal(syncRun.body.result.structuredContent.mode, 'sync');
  assert.equal(syncRun.body.result.structuredContent.status, 'succeeded');
  assert.equal(startedSync[startedSync.length - 1]?.timeoutMs, 120);
  const syncCountAfterFirst = startedSync.length;

  const dedupedRun = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'sync-1' }, mode: 'sync', idempotencyKey: 'idem_001' },
  });
  assert.equal(dedupedRun.body.result.isError, false);
  assert.equal(dedupedRun.body.result.structuredContent.deduplicated, true);
  assert.equal(dedupedRun.body.result.structuredContent.runRecordId, syncRun.body.result.structuredContent.runRecordId);
  assert.equal(startedSync.length, syncCountAfterFirst);

  nextSyncStatus = 'failed';
  const failedRun = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'fail-1' }, mode: 'sync', idempotencyKey: 'idem_fail_1' },
  });
  assert.equal(failedRun.body.result.isError, true);
  assert.equal(failedRun.body.result.structuredContent.status, 'failed');
  const failedRetry = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'fail-1' }, mode: 'sync', idempotencyKey: 'idem_fail_1' },
  });
  assert.equal(failedRetry.body.result.isError, true);
  assert.equal(failedRetry.body.result.structuredContent.ok, false);
  assert.equal(failedRetry.body.result.structuredContent.deduplicated, true);
  assert.equal(failedRetry.body.result.structuredContent.status, 'failed');

  nextSyncStatus = 'succeeded';
  nextSyncError = () => {
    throw new WorkflowBridgeError('confirmed not started', 422, true, false);
  };
  const notStartedRun = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'recover-1' }, mode: 'sync', idempotencyKey: 'idem_recover_1' },
  });
  assert.equal(notStartedRun.body.result.isError, true);
  assert.equal(notStartedRun.body.result.structuredContent.error, 'workflow_start_failed');
  const recoveredRun = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'recover-1' }, mode: 'sync', idempotencyKey: 'idem_recover_1' },
  });
  assert.equal(recoveredRun.body.result.isError, false);
  assert.equal(recoveredRun.body.result.structuredContent.status, 'succeeded');
  assert.equal(recoveredRun.body.result.structuredContent.deduplicated, undefined);

  nextSyncError = async req => {
    const p = `/internal/runs/${req.runRecordId}/steps`;
    const b = JSON.stringify({
      org_id: orgA,
      run_id: req.runRecordId,
      temporal_run_id: 'trun_approval_504',
      node_id: 'shape',
      attempt: 1,
      status: 'waiting_approval',
      run_status: 'waiting_approval',
    });
    const s = signInternalRequest('POST', p, Buffer.from(b), internalSecret, Math.floor(Date.now() / 1000));
    await app.request(p, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': s },
      body: b,
    });
    throw new WorkflowBridgeError('timeout waiting for approval', 504, false, true);
  };
  const approval504 = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'approval-504' }, mode: 'sync', waitTimeoutMs: 150 },
  });
  assert.equal(approval504.body.result.isError, false);
  assert.equal(approval504.body.result.structuredContent.pendingApproval, true);
  assert.equal(approval504.body.result.structuredContent.status, 'waiting_approval');
  assert.equal(approval504.body.result.structuredContent.runId, 'trun_approval_504');

  nextSyncError = () => {
    throw new WorkflowBridgeError('sync deadline reached', 504, false, true);
  };
  const timeoutHandoff = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'timeout-504' }, mode: 'sync', waitTimeoutMs: 150 },
  });
  assert.equal(timeoutHandoff.body.result.isError, false);
  assert.equal(timeoutHandoff.body.result.structuredContent.asyncAccepted, true);
  assert.equal(timeoutHandoff.body.result.structuredContent.timedOut, true);
  assert.equal(timeoutHandoff.body.result.structuredContent.pollTool, 'archway_flows_get_run');
  assert.ok(timeoutHandoff.body.result.structuredContent.runRecordId);

  nextSyncError = () => {
    throw new WorkflowBridgeError('workflow outcome failed', 422, false, true);
  };
  const failed422 = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'fail-422' }, mode: 'sync', idempotencyKey: 'idem_422_1' },
  });
  assert.equal(failed422.body.result.isError, true);
  assert.equal(failed422.body.result.structuredContent.status, 'failed');
  assert.equal(failed422.body.result.structuredContent.timedOut, false);
  const failed422Retry = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'fail-422' }, mode: 'sync', idempotencyKey: 'idem_422_1' },
  });
  assert.equal(failed422Retry.body.result.isError, true);
  assert.equal(failed422Retry.body.result.structuredContent.deduplicated, true);
  assert.equal(failed422Retry.body.result.structuredContent.status, 'failed');

  nextSyncError = () => {
    throw new WorkflowBridgeError('bad gateway', 502, false, true);
  };
  const failed502 = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'fail-502' }, mode: 'sync' },
  });
  assert.equal(failed502.body.result.isError, true);
  assert.equal(failed502.body.result.structuredContent.error, 'workflow_sync_failed');
  assert.equal(failed502.body.result.structuredContent.bridgeStatus, 502);

  let releaseConcurrentSync: () => void = () => {};
  nextSyncError = async () => {
    await new Promise<void>(resolve => {
      releaseConcurrentSync = resolve;
    });
  };
  const firstConcurrentPromise = rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'conc-1' }, mode: 'sync', idempotencyKey: 'idem_conc_1' },
  });
  await new Promise(resolve => setTimeout(resolve, 40));
  const secondConcurrent = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'conc-1' }, mode: 'sync', idempotencyKey: 'idem_conc_1' },
  });
  assert.equal(secondConcurrent.body.result.isError, true);
  assert.equal(secondConcurrent.body.result.structuredContent.error, 'workflow_start_uncertain');
  assert.equal(secondConcurrent.body.result.structuredContent.deduplicated, true);
  assert.ok(!String(secondConcurrent.body.result.structuredContent.runId).startsWith('pending:'));
  assert.equal(
    secondConcurrent.body.result.structuredContent.runId,
    secondConcurrent.body.result.structuredContent.runRecordId,
  );
  releaseConcurrentSync();
  await firstConcurrentPromise;
  const pollConcurrent = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: secondConcurrent.body.result.structuredContent.runId },
  });
  assert.equal(pollConcurrent.body.result.isError, false);

  const asyncRun = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'async-1' }, mode: 'async', idempotencyKey: 'idem_async_1' },
  });
  assert.equal(asyncRun.body.result.isError, false);
  assert.equal(asyncRun.body.result.structuredContent.asyncAccepted, true);
  assert.equal(asyncRun.body.result.structuredContent.pollTool, 'archway_flows_get_run');
  const asyncRunRecordId = asyncRun.body.result.structuredContent.runRecordId;

  const waitPromise = rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_wait_run',
    arguments: { runId: asyncRunRecordId, timeoutMs: 3000 },
  });

  await new Promise(resolve => setTimeout(resolve, 40));
  const stepPath = `/internal/runs/${asyncRunRecordId}/steps`;
  const stepPayload = JSON.stringify({
    org_id: orgA,
    run_id: asyncRunRecordId,
    node_id: 'shape',
    attempt: 1,
    status: 'succeeded',
    output_json: { echoed: 'async-1', tag: 'v1' },
    ledger_action_id: 'act_agent_001',
    ledger_receipt_id: 'rcpt_agent_001',
    duration_ms: 12,
    run_status: 'succeeded',
  });
  const sig = signInternalRequest('POST', stepPath, Buffer.from(stepPayload), internalSecret, Math.floor(Date.now() / 1000));
  const stepRes = await app.request(stepPath, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-archway-org-id': orgA,
      'x-archway-internal-signature': sig,
    },
    body: stepPayload,
  });
  assert.equal(stepRes.status, 200);

  const waited = await waitPromise;
  assert.equal(waited.body.result.isError, false);
  assert.equal(waited.body.result.structuredContent.completed, true);
  assert.equal(waited.body.result.structuredContent.run.status, 'succeeded');
  assert.equal(waited.body.result.structuredContent.steps[0].ledger_receipt_id, 'rcpt_agent_001');

  const getRunOrgA = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: asyncRunRecordId },
  });
  assert.equal(getRunOrgA.body.result.isError, false);
  assert.equal(getRunOrgA.body.result.structuredContent.steps[0].ledger_receipt_id, 'rcpt_agent_001');

  const getRunOrgB = await rpc('/v1/mcp/agent', tokAdminB, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: asyncRunRecordId },
  });
  assert.equal(getRunOrgB.body.result.isError, true);
  assert.equal(getRunOrgB.body.result.structuredContent.error, 'not_found');

  const listRunsA = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_list_runs',
    arguments: { flowSlug: 'agent-echo', status: 'succeeded', limit: 10 },
  });
  assert.equal(listRunsA.body.result.structuredContent.count, 4);

  const runningForAbort = timeoutHandoff.body.result.structuredContent.runRecordId;
  const controllers = Array.from({ length: 16 }, () => new AbortController());
  const waitPromises = controllers.map(ctrl =>
    Promise.resolve(
      app.request('/v1/mcp/agent', {
        method: 'POST',
        headers: { authorization: `Bearer ${tokViewerA}`, 'content-type': 'application/json' },
        signal: ctrl.signal,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 50,
          method: 'tools/call',
          params: { name: 'archway_flows_wait_run', arguments: { runId: runningForAbort, timeoutMs: 5000 } },
        }),
      }),
    ).catch(() => null),
  );
  await new Promise(resolve => setTimeout(resolve, 40));
  for (const ctrl of controllers) ctrl.abort();
  await Promise.all(waitPromises);
  await new Promise(resolve => setTimeout(resolve, 40));
  const afterAbort = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_wait_run',
    arguments: { runId: runningForAbort, timeoutMs: 100 },
  });
  assert.equal(afterAbort.body.result.isError, false);
  assert.equal(afterAbort.body.result.structuredContent.timedOut, true);

  const mutatingDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'agent-mutate',
    title: 'Agent Mutate',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'post_it',
        type: 'http_request',
        method: 'POST',
        url: 'https://api.example.com/v1/orders',
        sideEffects: 'non_idempotent',
        idempotencyKey: 'ord_static_1',
        body: { ok: true },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'post_it' }],
  };
  const mutDraft = await rpc('/v1/mcp/agent', tokAdminA, 'tools/call', {
    name: 'archway_flows_save_draft',
    arguments: { definition: mutatingDef, createOnly: true },
  });
  await rpc('/v1/mcp/agent', tokAdminA, 'tools/call', {
    name: 'archway_flows_publish',
    arguments: { slug: 'agent-mutate', flowVersionId: mutDraft.body.result.structuredContent.flowVersionId, confirm: true },
  });
  const editorMutateBlocked = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-mutate', mode: 'async' },
  });
  assert.equal(editorMutateBlocked.body.error.code, -32003);
  const adminMutateOk = await rpc('/v1/mcp/agent', tokAdminA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-mutate', mode: 'async' },
  });
  assert.equal(adminMutateOk.body.result.isError, false);
  assert.equal(adminMutateOk.body.result.structuredContent.asyncAccepted, true);

  const webhookDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'webhook-only',
    title: 'Webhook Only',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'webhook', authMode: 'hmac' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  const whDraft = await rpc('/v1/mcp/agent', tokAdminA, 'tools/call', {
    name: 'archway_flows_save_draft',
    arguments: { definition: webhookDef, createOnly: true },
  });
  await rpc('/v1/mcp/agent', tokAdminA, 'tools/call', {
    name: 'archway_flows_publish',
    arguments: { slug: 'webhook-only', flowVersionId: whDraft.body.result.structuredContent.flowVersionId, confirm: true },
  });
  const triggerWebhookBlocked = await rpc('/v1/mcp/agent', tokAdminA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'webhook-only' },
  });
  assert.equal(triggerWebhookBlocked.body.result.isError, true);
  assert.equal(triggerWebhookBlocked.body.result.structuredContent.error, 'trigger_not_supported');

  const mcpToolDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'lookup-order',
    title: 'Lookup Order',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: {
      id: 'start',
      type: 'mcp_tool',
      toolName: 'lookup_order',
      inputSchema: { type: 'object', properties: { orderId: { type: 'string' } }, required: ['orderId'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { totalCents: { type: 'integer' } }, required: ['totalCents'], additionalProperties: false },
    },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  const shadowDef = {
    ...mcpToolDef,
    slug: 'shadow-attempt',
    title: 'Shadow Attempt',
    trigger: { ...mcpToolDef.trigger, toolName: 'archway_flows_shadow' },
  };
  const noSchemaMcpDef = {
    schema: 'archway.flows.definition.v1',
    slug: 'no-schema-mcp',
    title: 'No Schema MCP',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'mcp_tool', toolName: 'no_schema_mcp' },
    nodes: [{ id: 'done', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'done' }],
  };
  for (const def of [mcpToolDef, shadowDef, noSchemaMcpDef]) {
    const d = await rpc('/v1/mcp/agent', tokAdminA, 'tools/call', {
      name: 'archway_flows_save_draft',
      arguments: { definition: def, createOnly: true },
    });
    await rpc('/v1/mcp/agent', tokAdminA, 'tools/call', {
      name: 'archway_flows_publish',
      arguments: { slug: def.slug, flowVersionId: d.body.result.structuredContent.flowVersionId, confirm: true },
    });
  }

  const noSchemaDirect = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'no_schema_mcp',
    arguments: { unexpected: 1 },
  });
  assert.equal(noSchemaDirect.body.error.code, -32602);
  const noSchemaTrigger = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'no-schema-mcp', payload: { unexpected: 1 } },
  });
  assert.equal(noSchemaTrigger.body.error.code, -32602);

  const legacyList = await rpc('/v1/mcp', tokViewerA, 'tools/list');
  const legacyNames = legacyList.body.result.tools.map((x: any) => x.name);
  assert.ok(legacyNames.includes('lookup_order'));
  assert.ok(!legacyNames.includes('archway_flows_publish'));

  const agentList = await rpc('/v1/mcp/agent', tokViewerA, 'tools/list');
  const agentNames = agentList.body.result.tools.map((x: any) => x.name);
  assert.equal(agentNames.length, 25);
  assert.ok(agentNames.includes('lookup_order'));
  assert.ok(agentNames.includes('no_schema_mcp'));
  assert.ok(agentNames.includes('archway_flows_publish'));
  assert.ok(!agentNames.includes('archway_flows_shadow'));

  const asyncBefore = startedAsync.length;
  const agentAsyncCall = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_99' },
    _meta: { executionMode: 'async' },
  });
  assert.equal(agentAsyncCall.body.result.isError, false);
  assert.equal(agentAsyncCall.body.result.structuredContent.asyncAccepted, true);
  assert.equal(startedAsync.length, asyncBefore + 1);
  const asyncLookupRunId = startedAsync[startedAsync.length - 1]!.runRecordId!;
  const cancelAsyncPath = `/internal/runs/${asyncLookupRunId}/steps`;
  const cancelAsyncBody = JSON.stringify({
    org_id: orgA,
    run_id: asyncLookupRunId,
    temporal_run_id: 'trun_async_cancel',
    node_id: 'done',
    attempt: 1,
    status: 'cancelled',
    run_status: 'cancelled',
  });
  await app.request(cancelAsyncPath, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-archway-org-id': orgA,
      'x-archway-internal-signature': signInternalRequest(
        'POST',
        cancelAsyncPath,
        Buffer.from(cancelAsyncBody),
        internalSecret,
        Math.floor(Date.now() / 1000),
      ),
    },
    body: cancelAsyncBody,
  });

  nextSyncStatus = 'succeeded';
  nextSyncOutput = { wrongField: 'bad' };
  const badOutFirst = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'lookup-order', payload: { orderId: 'ord_bad' }, mode: 'sync', idempotencyKey: 'idem_bad_out_1' },
  });
  assert.equal(badOutFirst.body.result.isError, true);
  const badOutRetry = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'lookup-order', payload: { orderId: 'ord_bad' }, mode: 'sync', idempotencyKey: 'idem_bad_out_1' },
  });
  assert.equal(badOutRetry.body.result.isError, true);
  assert.equal(badOutRetry.body.result.structuredContent.ok, false);
  assert.equal(badOutRetry.body.result.structuredContent.deduplicated, true);
  assert.equal(badOutRetry.body.result.structuredContent.status, 'failed');

  let markRaceWorkerCommitted: () => void = () => {};
  const raceWorkerCommitted = new Promise<void>(resolve => {
    markRaceWorkerCommitted = resolve;
  });
  let markDupObservedPending: () => void = () => {};
  const dupObservedPending = new Promise<void>(resolve => {
    markDupObservedPending = resolve;
  });
  let markDupEnteredWaitLoop: () => void = () => {};
  const dupEnteredWaitLoop = new Promise<void>(resolve => {
    markDupEnteredWaitLoop = resolve;
  });
  let releaseRaceOut: (() => void) | null = null;
  const raceReleaseBarrier = new Promise<void>(resolve => {
    releaseRaceOut = resolve;
  });
  let raceRunRecordId = '';
  const sameInstRacePool = {
    async connect() {
      const client = await pool.connect();
      const origQuery = client.query.bind(client);
      return new Proxy(client, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return async (sql: unknown, params?: unknown[]) => {
              const res = await origQuery(sql as any, params as any);
              const sqlText = typeof sql === 'string' ? sql : '';
              if (sqlText.includes('sync_validation_marker') && sqlText.includes('r.workflow_id=$1')) {
                const row = (res as any).rows?.[0];
                if (row?.id === raceRunRecordId && row?.status === 'succeeded' && row?.sync_validation_marker?.pending === true) {
                  markDupObservedPending();
                }
              }
              if (sqlText.includes('sync_validation_marker') && sqlText.includes('r.id=$1')) {
                const row = (res as any).rows?.[0];
                if (row?.id === raceRunRecordId && row?.sync_validation_marker?.pending === true) {
                  markDupEnteredWaitLoop();
                }
              }
              return res;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  } as unknown as typeof pool;
  const sameInstRaceApp = createApp({
    pool: sameInstRacePool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    authResolver: createStaticTokenAuthResolver({
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        return { workflowId: req.workflowId, runId: `trun_race_a_${randomUUID()}` };
      },
      async startSyncWebhook(req) {
        raceRunRecordId = req.runRecordId!;
        const p = `/internal/runs/${req.runRecordId}/steps`;
        const b = JSON.stringify({
          org_id: orgA,
          run_id: req.runRecordId,
          temporal_run_id: 'trun_race_out',
          node_id: 'done',
          attempt: 1,
          status: 'succeeded',
          run_status: 'succeeded',
        });
        const s = signInternalRequest('POST', p, Buffer.from(b), internalSecret, Math.floor(Date.now() / 1000));
        await sameInstRaceApp.request(p, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': s },
          body: b,
        });
        markRaceWorkerCommitted();
        await raceReleaseBarrier;
        return {
          status: 200,
          headers: {},
          body: { wrongField: 'race' },
          output: { wrongField: 'race' },
          runId: 'trun_race_out',
          runStatus: 'succeeded',
        };
      },
    },
  });
  const callSameInstRace = () =>
    Promise.resolve(
      sameInstRaceApp.request('/v1/mcp/agent', {
        method: 'POST',
        headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 75,
          method: 'tools/call',
          params: {
            name: 'archway_flows_trigger_run',
            arguments: { slug: 'lookup-order', payload: { orderId: 'ord_race' }, mode: 'sync', idempotencyKey: 'idem_race_out_1' },
          },
        }),
      }),
    ).then(r => r.json() as Promise<any>);
  const raceFirstPromise = callSameInstRace();
  await raceWorkerCommitted;
  const raceDupPromise = callSameInstRace();
  await dupObservedPending;
  await dupEnteredWaitLoop;
  releaseRaceOut!();
  const [raceFirst, raceDup] = await Promise.all([raceFirstPromise, raceDupPromise]);
  assert.equal(raceFirst.result.isError, true);
  assert.equal(raceDup.result.isError, true);
  assert.equal(raceDup.result.structuredContent.status, 'failed');

  nextSyncStatus = 'succeeded';
  nextSyncOutput = { wrongField: 'direct-bad' };
  const directBadOut = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_direct_bad' },
  });
  assert.equal(directBadOut.body.result.isError, true);
  const directBadRecordId = startedSync[startedSync.length - 1]!.runRecordId!;
  const fetchedDirectBad = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: directBadRecordId },
  });
  assert.equal(fetchedDirectBad.body.result.structuredContent.run.status, 'failed');
  assert.equal(fetchedDirectBad.body.result.structuredContent.run.error_summary, 'output_rejected');

  nextSyncError = () => {
    throw new WorkflowBridgeError('bridge secret rejected', 422, false, true, true);
  };
  const bridgeRejectedDirect = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_bridge_422' },
  });
  assert.equal(bridgeRejectedDirect.body.result.isError, true);
  assert.equal(bridgeRejectedDirect.body.result.content[0].text, 'Flow output was rejected.');
  const bridge422RecordId = startedSync[startedSync.length - 1]!.runRecordId!;
  const fetchedBridge422 = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: bridge422RecordId },
  });
  assert.equal(fetchedBridge422.body.result.structuredContent.run.status, 'failed');
  assert.equal(fetchedBridge422.body.result.structuredContent.run.error_summary, 'output_rejected');

  let secondInstClockOffsetSec = 0;
  const secondInstanceApp = createApp({
    pool,
    internalAuthSecret: internalSecret,
    nowSec: () => Math.floor(Date.now() / 1000) + secondInstClockOffsetSec,
    ingressResolver: async () => null,
    authResolver: createStaticTokenAuthResolver({
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        return { workflowId: req.workflowId, runId: `trun_inst2_${randomUUID()}` };
      },
      async startSyncWebhook(req) {
        return { status: 200, headers: {}, body: {}, output: {}, runId: `trun_inst2_${randomUUID()}`, runStatus: 'succeeded' };
      },
    },
  });
  let releaseCrossInst: (() => void) | null = null;
  let markWorkerCommitted: () => void = () => {};
  const workerCommitted = new Promise<void>(resolve => {
    markWorkerCommitted = resolve;
  });
  let crossRunRecordId = '';
  const releaseBarrier = new Promise<void>(resolve => {
    releaseCrossInst = resolve;
  });
  nextSyncStatus = 'succeeded';
  nextSyncOutput = { wrongField: 'cross-inst-bad' };
  nextSyncError = async req => {
    crossRunRecordId = req.runRecordId!;
    const p = `/internal/runs/${req.runRecordId}/steps`;
    const b = JSON.stringify({
      org_id: orgA,
      run_id: req.runRecordId,
      temporal_run_id: 'trun_cross_inst',
      node_id: 'done',
      attempt: 1,
      status: 'succeeded',
      run_status: 'succeeded',
    });
    const s = signInternalRequest('POST', p, Buffer.from(b), internalSecret, Math.floor(Date.now() / 1000));
    await app.request(p, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': s },
      body: b,
    });
    markWorkerCommitted();
    await releaseBarrier;
  };
  const crossFirstPromise = rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'lookup-order', payload: { orderId: 'ord_ci' }, mode: 'sync', idempotencyKey: 'idem_cross_inst_1' },
  });
  await workerCommitted;
  const getWhilePending = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: crossRunRecordId },
  });
  assert.equal(getWhilePending.body.result.structuredContent.run.status, 'running');
  const restListWhilePending = await (await app.request('/v1/runs?flow=lookup-order&status=succeeded&limit=50', {
    headers: { authorization: `Bearer ${tokViewerA}` },
  })).json() as { runs: Array<{ id: string }> };
  assert.ok(!restListWhilePending.runs.some(r => r.id === crossRunRecordId));
  secondInstClockOffsetSec = 5;
  const newerFailedRun = await Promise.resolve(
    secondInstanceApp.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 76,
        method: 'tools/call',
        params: {
          name: 'archway_flows_trigger_run',
          arguments: { slug: 'lookup-order', payload: { orderId: 'ord_fail_filter' }, mode: 'sync', idempotencyKey: 'idem_fail_filter_1' },
        },
      }),
    }),
  ).then(r => r.json() as Promise<any>);
  secondInstClockOffsetSec = 0;
  assert.equal(newerFailedRun.result.isError, true);
  const unfilteredTopRun = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_list_runs',
    arguments: { flowSlug: 'lookup-order', limit: 1 },
  });
  assert.equal(unfilteredTopRun.body.result.structuredContent.runs[0]?.id, newerFailedRun.result.structuredContent.runRecordId);
  const mcpListWhilePending = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_list_runs',
    arguments: { flowSlug: 'lookup-order', status: 'running', limit: 1 },
  });
  assert.equal(mcpListWhilePending.body.result.structuredContent.runs[0]?.id, crossRunRecordId);
  const waitWhilePending = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_wait_run',
    arguments: { runId: crossRunRecordId, timeoutMs: 120 },
  });
  assert.equal(waitWhilePending.body.result.structuredContent.completed, false);
  assert.equal(waitWhilePending.body.result.structuredContent.timedOut, true);
  assert.equal(waitWhilePending.body.result.structuredContent.run.status, 'running');
  const crossSecondPromise = Promise.resolve(
    secondInstanceApp.request('/v1/mcp/agent', {
      method: 'POST',
      headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 77,
        method: 'tools/call',
        params: {
          name: 'archway_flows_trigger_run',
          arguments: { slug: 'lookup-order', payload: { orderId: 'ord_ci' }, mode: 'sync', idempotencyKey: 'idem_cross_inst_1' },
        },
      }),
    }),
  ).then(r => r.json() as Promise<any>);
  const dupTimeoutCheck = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'lookup-order', payload: { orderId: 'ord_ci' }, mode: 'sync', waitTimeoutMs: 100, idempotencyKey: 'idem_cross_inst_1' },
  });
  assert.equal(dupTimeoutCheck.body.result.structuredContent.status, 'running');
  releaseCrossInst!();
  const [crossFirst, crossSecond] = await Promise.all([crossFirstPromise, crossSecondPromise]);
  assert.equal(crossFirst.body.result.isError, true);
  assert.equal(crossSecond.result.isError, true);
  assert.equal(crossSecond.result.structuredContent.status, 'failed');

  nextSyncOutput = { totalCents: 2500 };
  const prefixedHttpFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'agent-prefixed-http',
    title: 'Agent Prefixed HTTP',
    tenant: { connectProfileSlug: 'store-primary' },
    trigger: { id: 'start', type: 'manual' },
    nodes: [
      {
        id: 'fetch_crm',
        type: 'http_request',
        method: 'GET',
        url: 'https://api.example.com/v1/contacts',
        headers: { Authorization: { $secretRef: 'env:CRM_API_KEY', prefix: 'Bearer ' } },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'fetch_crm' }],
  };
  const valPrefixed = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_validate',
    arguments: { definition: prefixedHttpFlow },
  });
  assert.equal(valPrefixed.body.result.isError, false);
  const savePrefixed = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_save_draft',
    arguments: { definition: prefixedHttpFlow, createOnly: true },
  });
  assert.equal(savePrefixed.body.result.isError, false);
  const getPrefixed = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get',
    arguments: { slug: 'agent-prefixed-http' },
  });
  assert.equal(getPrefixed.body.result.isError, false);

  const legacyIgnoredMeta = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_99b' },
    _meta: { executionMode: 'background', progressToken: 'job-99b' },
  });
  assert.equal(legacyIgnoredMeta.body.result.isError, false);
  assert.equal(legacyIgnoredMeta.body.result.structuredContent.status, 'succeeded');

  const legacyNamespacedAsync = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_99c' },
    _meta: { 'archway.flows/executionMode': 'async' },
  });
  assert.equal(legacyNamespacedAsync.body.result.isError, false);
  assert.equal(legacyNamespacedAsync.body.result.structuredContent.asyncAccepted, true);
  assert.equal(legacyNamespacedAsync.body.result.structuredContent.controlPlaneEndpoint, '/v1/mcp/control-plane');
  assert.match(legacyNamespacedAsync.body.result.structuredContent.pollPath, /^\/v1\/runs\//);

  nextSyncStatus = 'waiting_approval';
  nextSyncOutput = { warrantId: 'war_42' };
  const legacyApproval = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_100' },
  });
  assert.equal(legacyApproval.body.result.isError, false);
  assert.equal(legacyApproval.body.result.structuredContent.pendingApproval, true);
  assert.equal(legacyApproval.body.result.structuredContent.controlPlaneEndpoint, '/v1/mcp/control-plane');
  assert.equal(legacyApproval.body.result.structuredContent.pollTool, 'archway_flows_get_run');

  const fallbackStarted: StartWorkflowRequest[] = [];
  const fallbackApp = createApp({
    pool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    authResolver: createStaticTokenAuthResolver({
      [tokAdminA]: { orgId: orgA, actorId: 'admin-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        fallbackStarted.push(req);
        const runId = `trun_fb_${fallbackStarted.length}`;
        setTimeout(async () => {
          const path = `/internal/runs/${req.runRecordId}/steps`;
          const body = JSON.stringify({
            org_id: orgA,
            run_id: req.runRecordId,
            node_id: 'shape',
            attempt: 1,
            status: 'succeeded',
            output_json: { echoed: 'fallback-ok', tag: 'v1' },
            ledger_receipt_id: 'rcpt_fb_001',
            duration_ms: 8,
            run_status: 'succeeded',
          });
          const s = signInternalRequest('POST', path, Buffer.from(body), internalSecret, Math.floor(Date.now() / 1000));
          await fallbackApp.request(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': s },
            body,
          });
        }, 30);
        return { workflowId: req.workflowId, runId };
      },
    },
  });
  const fbRes = await fallbackApp.request('/v1/mcp/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokAdminA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'archway_flows_trigger_run',
        arguments: { slug: 'agent-echo', payload: { note: 'fallback-ok' }, mode: 'sync', waitTimeoutMs: 2000 },
      },
    }),
  });
  const fbBody = (await fbRes.json()) as any;
  assert.equal(fbRes.status, 200);
  assert.equal(fbBody.result.isError, false);
  assert.equal(fbBody.result.structuredContent.completed, true);
  assert.equal(fbBody.result.structuredContent.steps[0].ledger_receipt_id, 'rcpt_fb_001');

  const quotaApp = createApp({
    pool,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    quotaCeiling: { max_runs_per_day: 1, max_runs_per_month: 1, max_steps_per_month: 100, max_concurrent_runs: 1 },
    authResolver: createStaticTokenAuthResolver({
      [tokAdminA]: { orgId: orgA, actorId: 'admin-a', orgRole: 'admin', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        return { workflowId: req.workflowId, runId: `trun_q_${randomUUID()}` };
      },
    },
  });
  const quotaRes = await quotaApp.request('/v1/mcp/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokAdminA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'archway_flows_trigger_run',
        arguments: { slug: 'agent-echo', mode: 'async' },
      },
    }),
  });
  assert.equal(quotaRes.status, 429);

  const slowPool = {
    async connect() {
      return {
        release() {},
        async query(sql: string) {
          if (sql.includes('FROM fl_runs')) {
            await new Promise(resolve => setTimeout(resolve, 350));
            return { rows: [{ id: 'run-slow-1', org_id: orgA, flow_id: 'f1', flow_slug: 'agent-echo', flow_version_id: 'v1', workflow_id: 'wf-slow', run_id: 'tr-slow', status: 'running' }] };
          }
          return { rows: [] };
        },
      };
    },
  };
  const slowApp = createApp({
    pool: slowPool as any,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    authResolver: createStaticTokenAuthResolver({
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        return { workflowId: req.workflowId, runId: 'tr-slow' };
      },
    },
  });
  const t0 = Date.now();
  const slowWaitRes = await slowApp.request('/v1/mcp/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokViewerA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'archway_flows_wait_run', arguments: { runId: 'run-slow-1', timeoutMs: 100 } },
    }),
  });
  const elapsedMs = Date.now() - t0;
  const slowWaitBody = (await slowWaitRes.json()) as any;
  assert.equal(slowWaitRes.status, 200);
  assert.equal(slowWaitBody.result.isError, false);
  assert.equal(slowWaitBody.result.structuredContent.timedOut, true);
  assert.ok(elapsedMs < 280, `expected bounded wait deadline near 100ms, took ${elapsedMs}ms`);

  let stepQueryCount = 0;
  const slowStepsPool = {
    async connect() {
      return {
        release() {},
        async query(sql: string) {
          if (sql.includes('FROM fl_run_steps')) {
            stepQueryCount += 1;
            await new Promise(resolve => setTimeout(resolve, 350));
            return { rows: [] };
          }
          if (sql.includes('FROM fl_runs')) {
            return { rows: [{ id: 'run-done-1', org_id: orgA, flow_id: 'f1', flow_slug: 'agent-echo', flow_version_id: 'v1', workflow_id: 'wf-done', run_id: 'tr-done', status: 'succeeded' }] };
          }
          return { rows: [] };
        },
      };
    },
  };
  const slowStepsApp = createApp({
    pool: slowStepsPool as any,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    authResolver: createStaticTokenAuthResolver({
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        return { workflowId: req.workflowId, runId: 'tr-done' };
      },
    },
  });
  const t1 = Date.now();
  const slowStepsRes = await slowStepsApp.request('/v1/mcp/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokViewerA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'archway_flows_wait_run', arguments: { runId: 'run-done-1', timeoutMs: 100 } },
    }),
  });
  const stepsElapsedMs = Date.now() - t1;
  const slowStepsBody = (await slowStepsRes.json()) as any;
  assert.equal(slowStepsRes.status, 200);
  assert.equal(slowStepsBody.result.isError, false);
  assert.equal(slowStepsBody.result.structuredContent.completed, true);
  assert.ok(stepsElapsedMs < 260, `expected bounded step loading near 100ms, took ${stepsElapsedMs}ms`);
  assert.equal(stepQueryCount, 1);

  let fallbackQueryCalled = false;
  const expiredDirectMissPool = {
    async connect() {
      return {
        release() {},
        async query(sql: string) {
          if (sql.includes('WHERE r.id=$1')) {
            const spinUntil = Date.now() + 115;
            while (Date.now() < spinUntil) {}
            return { rows: [] };
          }
          if (sql.includes('WHERE r.run_id=$1')) {
            fallbackQueryCalled = true;
            return { rows: [{ id: 'r-temporal', org_id: orgA, flow_id: 'f1', flow_slug: 'agent-echo', flow_version_id: 'v1', workflow_id: 'wf-t', run_id: 'tr-lookup', status: 'running' }] };
          }
          return { rows: [] };
        },
      };
    },
  };
  const expiredMissApp = createApp({
    pool: expiredDirectMissPool as any,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    authResolver: createStaticTokenAuthResolver({
      [tokViewerA]: { orgId: orgA, actorId: 'viewer-a', orgRole: 'viewer', scopes: ['flows:read'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        return { workflowId: req.workflowId, runId: 'tr-lookup' };
      },
    },
  });
  const expiredMissRes = await expiredMissApp.request('/v1/mcp/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokViewerA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'archway_flows_wait_run', arguments: { runId: 'tr-lookup', timeoutMs: 100 } },
    }),
  });
  const expiredMissBody = (await expiredMissRes.json()) as any;
  assert.equal(expiredMissRes.status, 200);
  assert.equal(expiredMissBody.result.isError, false);
  assert.equal(expiredMissBody.result.structuredContent.timedOut, true);
  assert.equal(fallbackQueryCalled, false);

  let fakeNowSec = 1_700_000_000;
  let storedRow: Record<string, unknown> | null = null;
  let storedMarker: Record<string, unknown> | null = null;
  let failOutputRejectedUpdate = true;
  const persistFailPool = {
    async connect() {
      return {
        release() {},
        async query(sql: string, args: unknown[] = []) {
          if (sql.includes('AS mcp_trigger_enabled')) {
            return {
              rows: [
                {
                  id: 'f-pf',
                  slug: 'lookup-order',
                  status: 'active',
                  active_version_id: 'v-pf',
                  definition_json: mcpToolDef,
                  mcp_trigger_enabled: true,
                },
              ],
            };
          }
          if (sql.startsWith('INSERT INTO fl_runs')) {
            if (storedRow) return { rows: [] };
            storedRow = {
              id: args[0],
              org_id: args[1],
              flow_id: args[2],
              flow_version_id: args[3],
              workflow_id: args[4],
              run_id: args[5],
              status: 'pending',
              flow_slug: 'lookup-order',
            };
            return { rows: [{ id: args[0] }] };
          }
          if (sql.includes('fl_consume_run_quota')) {
            return { rows: [{ exceeded_metric: null }] };
          }
          if (sql.includes('INSERT INTO fl_state_kv') && args[1] === '_sync_output_validation') {
            storedMarker = JSON.parse(String(args[3]));
            return { rows: [] };
          }
          if (sql.includes('UPDATE fl_state_kv') && args[0] === '_sync_output_validation') {
            storedMarker = { rejected: true };
            return { rows: [] };
          }
          if (sql.includes('DELETE FROM fl_state_kv') && args[0] === '_sync_output_validation') {
            storedMarker = null;
            return { rows: [] };
          }
          if (sql.includes("error_summary='output_rejected'") && failOutputRejectedUpdate) {
            throw new Error('simulated db failure persisting output_rejected');
          }
          if (sql.includes('FROM fl_runs r')) {
            if (!storedRow) return { rows: [] };
            return { rows: [{ ...storedRow, sync_validation_marker: storedMarker }] };
          }
          return { rows: [] };
        },
      };
    },
  };
  const persistFailApp = createApp({
    pool: persistFailPool as any,
    nowSec: () => fakeNowSec,
    internalAuthSecret: internalSecret,
    ingressResolver: async () => null,
    authResolver: createStaticTokenAuthResolver({
      [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
    }),
    workflowStarter: {
      async startWorkflow(req) {
        return { workflowId: req.workflowId, runId: 'tr-pf' };
      },
      async startSyncWebhook() {
        if (storedRow) {
          storedRow.status = 'succeeded';
          storedRow.run_id = 'tr-pf';
        }
        return { status: 200, headers: {}, body: { wrong: true }, output: { wrong: true }, runId: 'tr-pf', runStatus: 'succeeded' };
      },
    },
  });
  const pfFirstRes = await persistFailApp.request('/v1/mcp/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 90,
      method: 'tools/call',
      params: { name: 'archway_flows_trigger_run', arguments: { slug: 'lookup-order', payload: { orderId: 'o1' }, mode: 'sync', idempotencyKey: 'pf_1' } },
    }),
  });
  const pfFirst = (await pfFirstRes.json()) as any;
  assert.equal(pfFirst.result.isError, true);
  assert.equal(pfFirst.result.structuredContent.error, 'run_persistence_failed');
  const pfRetryRes = await persistFailApp.request('/v1/mcp/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 91,
      method: 'tools/call',
      params: { name: 'archway_flows_trigger_run', arguments: { slug: 'lookup-order', payload: { orderId: 'o1' }, mode: 'sync', idempotencyKey: 'pf_1' } },
    }),
  });
  const pfRetry = (await pfRetryRes.json()) as any;
  assert.equal(pfRetry.result.isError, true);
  assert.equal(pfRetry.result.structuredContent.status, 'failed');
  fakeNowSec += 120;
  const pfAfterExpiryRes = await persistFailApp.request('/v1/mcp/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 92,
      method: 'tools/call',
      params: { name: 'archway_flows_get_run', arguments: { runId: 'tr-pf' } },
    }),
  });
  const pfAfterExpiry = (await pfAfterExpiryRes.json()) as any;
  assert.equal(pfAfterExpiry.result.structuredContent.run.status, 'failed');
  assert.equal(pfAfterExpiry.result.structuredContent.run.error_summary, 'output_rejected');

  storedMarker = { pending: true, lease_until: fakeNowSec - 10 };
  const expiredPendingRes = await persistFailApp.request('/v1/mcp/agent', {
    method: 'POST',
    headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 93,
      method: 'tools/call',
      params: { name: 'archway_flows_get_run', arguments: { runId: 'tr-pf' } },
    }),
  });
  const expiredPending = (await expiredPendingRes.json()) as any;
  assert.equal(expiredPending.result.structuredContent.run.status, 'failed');
  assert.equal(expiredPending.result.structuredContent.run.error_summary, 'output_validation_incomplete');

  const postStepOn = async (targetApp: typeof app, runId: string, runStatus: 'queued' | 'waiting' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled') => {
    const p = `/internal/runs/${runId}/steps`;
    const b = JSON.stringify({
      org_id: orgA,
      run_id: runId,
      temporal_run_id: `trun_rec_${runId}`,
      node_id: runStatus === 'waiting_approval' ? 'gate' : 'done',
      attempt: 1,
      status: runStatus,
      run_status: runStatus,
    });
    const s = signInternalRequest('POST', p, Buffer.from(b), internalSecret, Math.floor(Date.now() / 1000));
    await targetApp.request(p, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-archway-org-id': orgA, 'x-archway-internal-signature': s },
      body: b,
    });
  };
  const postStep = (runId: string, runStatus: 'queued' | 'waiting' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled') =>
    postStepOn(app, runId, runStatus);
  for (const bridgeStatus of [502, 504] as const) {
    let trigRunId = '';
    nextSyncError = async req => {
      trigRunId = req.runRecordId!;
      await postStep(trigRunId, 'running');
      throw new WorkflowBridgeError(`confirmed ${bridgeStatus}`, bridgeStatus, false, true);
    };
    const trigRes = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
      name: 'archway_flows_trigger_run',
      arguments: { slug: 'lookup-order', payload: { orderId: `ord_rec_trig_${bridgeStatus}` }, mode: 'sync' },
    });
    assert.notEqual(trigRes.body.result.structuredContent?.status, 'succeeded');
    await postStep(trigRunId, 'succeeded');
    const trigAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
      name: 'archway_flows_get_run',
      arguments: { runId: trigRunId },
    });
    assert.equal(trigAfter.body.result.structuredContent.run.status, 'failed');
    assert.equal(trigAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

    let directRunId = '';
    nextSyncError = async req => {
      directRunId = req.runRecordId!;
      await postStep(directRunId, 'running');
      throw new WorkflowBridgeError(`confirmed direct ${bridgeStatus}`, bridgeStatus, false, true);
    };
    const directRes = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
      name: 'lookup_order',
      arguments: { orderId: `ord_rec_direct_${bridgeStatus}` },
    });
    assert.equal(directRes.body.error?.code, -32603);
    await postStep(directRunId, 'succeeded');
    const directAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
      name: 'archway_flows_get_run',
      arguments: { runId: directRunId },
    });
    assert.equal(directAfter.body.result.structuredContent.run.status, 'failed');
    assert.equal(directAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

    let preSuccTrigId = '';
    nextSyncError = async req => {
      preSuccTrigId = req.runRecordId!;
      await postStep(preSuccTrigId, 'succeeded');
      throw new WorkflowBridgeError(`confirmed pre-succeeded ${bridgeStatus}`, bridgeStatus, false, true);
    };
    const preSuccTrigRes = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
      name: 'archway_flows_trigger_run',
      arguments: { slug: 'agent-echo', payload: { note: `pre_succ_${bridgeStatus}` }, mode: 'sync' },
    });
    assert.equal(preSuccTrigRes.body.result.isError, true);
    assert.equal(preSuccTrigRes.body.result.structuredContent.status, 'failed');
    const preSuccAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
      name: 'archway_flows_get_run',
      arguments: { runId: preSuccTrigId },
    });
    assert.equal(preSuccAfter.body.result.structuredContent.run.status, 'failed');
    assert.equal(preSuccAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

    let preSuccDirectId = '';
    nextSyncError = async req => {
      preSuccDirectId = req.runRecordId!;
      await postStep(preSuccDirectId, 'succeeded');
      throw new WorkflowBridgeError(`confirmed pre-succeeded direct ${bridgeStatus}`, bridgeStatus, false, true);
    };
    const preSuccDirectRes = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
      name: 'lookup_order',
      arguments: { orderId: `ord_pre_succ_direct_${bridgeStatus}` },
    });
    assert.equal(preSuccDirectRes.body.error?.code, -32603);
    const preSuccDirectAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
      name: 'archway_flows_get_run',
      arguments: { runId: preSuccDirectId },
    });
    assert.equal(preSuccDirectAfter.body.result.structuredContent.run.status, 'failed');
    assert.equal(preSuccDirectAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');
  }

  nextSyncStatus = 'running';
  nextSyncOutput = { accepted: true };
  nextSyncError = null;
  const earlyTrigRes = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'lookup-order', payload: { orderId: 'ord_early_trig' }, mode: 'sync' },
  });
  assert.equal(earlyTrigRes.body.result.structuredContent.status, 'running');
  assert.equal('output' in earlyTrigRes.body.result.structuredContent, false);
  const earlyTrigRunId = earlyTrigRes.body.result.structuredContent.runRecordId;
  await postStep(earlyTrigRunId, 'succeeded');
  const earlyTrigAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: earlyTrigRunId },
  });
  assert.equal(earlyTrigAfter.body.result.structuredContent.run.status, 'failed');
  assert.equal(earlyTrigAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

  const earlyDirectRes = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_early_direct' },
  });
  assert.equal(earlyDirectRes.body.result.structuredContent.status, 'running');
  assert.equal('output' in earlyDirectRes.body.result.structuredContent, false);
  const earlyDirectRunId = startedSync[startedSync.length - 1]!.runRecordId!;
  await postStep(earlyDirectRunId, 'succeeded');
  const earlyDirectAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: earlyDirectRunId },
  });
  assert.equal(earlyDirectAfter.body.result.structuredContent.run.status, 'failed');
  assert.equal(earlyDirectAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

  nextSyncStatus = 'waiting_approval';
  nextSyncOutput = { warrantId: 'war_schema_trig' };
  nextSyncError = async req => {
    await postStepOn(secondInstanceApp, req.runRecordId!, 'waiting_approval');
  };
  const schemaApprTrig = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'lookup-order', payload: { orderId: 'ord_appr_trig' }, mode: 'sync' },
  });
  assert.equal(schemaApprTrig.body.result.isError, false);
  assert.equal(schemaApprTrig.body.result.structuredContent.status, 'waiting_approval');
  const schemaApprTrigId = schemaApprTrig.body.result.structuredContent.runRecordId;
  await postStep(schemaApprTrigId, 'succeeded');
  const schemaApprTrigAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: schemaApprTrigId },
  });
  assert.equal(schemaApprTrigAfter.body.result.structuredContent.run.status, 'failed');
  assert.equal(schemaApprTrigAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

  nextSyncError = async req => {
    await postStepOn(secondInstanceApp, req.runRecordId!, 'waiting_approval');
  };
  const schemaApprDirect = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_appr_direct' },
  });
  assert.equal(schemaApprDirect.body.result.isError, false);
  assert.equal(schemaApprDirect.body.result.structuredContent.status, 'waiting_approval');
  const schemaApprDirectId = startedSync[startedSync.length - 1]!.runRecordId!;
  await postStep(schemaApprDirectId, 'succeeded');
  const schemaApprDirectAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: schemaApprDirectId },
  });
  assert.equal(schemaApprDirectAfter.body.result.structuredContent.run.status, 'failed');
  assert.equal(schemaApprDirectAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

  nextSyncStatus = 'pending';
  nextSyncOutput = { totalCents: 100 };
  let pendTrigId = '';
  nextSyncError = async req => {
    pendTrigId = req.runRecordId!;
    await postStep(pendTrigId, 'succeeded');
  };
  const pendTrigRes = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'lookup-order', payload: { orderId: 'ord_pend_trig' }, mode: 'sync' },
  });
  assert.equal(pendTrigRes.body.result.isError, true);
  const pendTrigAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: pendTrigId },
  });
  assert.equal(pendTrigAfter.body.result.structuredContent.run.status, 'failed');
  assert.equal(pendTrigAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

  let pendDirectId = '';
  nextSyncError = async req => {
    pendDirectId = req.runRecordId!;
    await postStep(pendDirectId, 'succeeded');
  };
  const pendDirectRes = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_pend_direct' },
  });
  assert.equal(pendDirectRes.body.result.isError, true);
  const pendDirectAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: pendDirectId },
  });
  assert.equal(pendDirectAfter.body.result.structuredContent.run.status, 'failed');
  assert.equal(pendDirectAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

  let releaseWatchTrig: () => void = () => {};
  nextSyncError = async req => {
    await postStep(req.runRecordId!, 'waiting_approval');
    await new Promise<void>(resolve => {
      releaseWatchTrig = resolve;
    });
  };
  const watchApprTrig = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'lookup-order', payload: { orderId: 'ord_watch_appr_trig' }, mode: 'sync' },
  });
  assert.equal(watchApprTrig.body.result.isError, false);
  assert.equal(watchApprTrig.body.result.structuredContent.status, 'waiting_approval');
  const watchApprTrigId = watchApprTrig.body.result.structuredContent.runRecordId;
  await postStep(watchApprTrigId, 'succeeded');
  const watchApprTrigAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: watchApprTrigId },
  });
  assert.equal(watchApprTrigAfter.body.result.structuredContent.run.status, 'failed');
  assert.equal(watchApprTrigAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');
  releaseWatchTrig();

  let releaseWatchDirect: () => void = () => {};
  let watchApprDirectId = '';
  nextSyncError = async req => {
    watchApprDirectId = req.runRecordId!;
    await postStep(watchApprDirectId, 'waiting_approval');
    await new Promise<void>(resolve => {
      releaseWatchDirect = resolve;
    });
  };
  const watchApprDirect = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
    name: 'lookup_order',
    arguments: { orderId: 'ord_watch_appr_direct' },
  });
  assert.equal(watchApprDirect.body.result.isError, false);
  assert.equal(watchApprDirect.body.result.structuredContent.status, 'waiting_approval');
  await postStep(watchApprDirectId, 'succeeded');
  const watchApprDirectAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
    name: 'archway_flows_get_run',
    arguments: { runId: watchApprDirectId },
  });
  assert.equal(watchApprDirectAfter.body.result.structuredContent.run.status, 'failed');
  assert.equal(watchApprDirectAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');
  releaseWatchDirect();

  for (const apprErrStatus of [422, 502, 504] as const) {
    let apprErrTrigId = '';
    nextSyncError = async req => {
      apprErrTrigId = req.runRecordId!;
      await postStepOn(secondInstanceApp, apprErrTrigId, 'waiting_approval');
      throw new WorkflowBridgeError(`approval err ${apprErrStatus}`, apprErrStatus, false, true);
    };
    const apprErrTrig = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
      name: 'archway_flows_trigger_run',
      arguments: { slug: 'lookup-order', payload: { orderId: `ord_appr_err_trig_${apprErrStatus}` }, mode: 'sync' },
    });
    assert.equal(apprErrTrig.body.result.isError, false);
    assert.equal(apprErrTrig.body.result.structuredContent.status, 'waiting_approval');
    await postStep(apprErrTrigId, 'succeeded');
    const apprErrTrigAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
      name: 'archway_flows_get_run',
      arguments: { runId: apprErrTrigId },
    });
    assert.equal(apprErrTrigAfter.body.result.structuredContent.run.status, 'failed');
    assert.equal(apprErrTrigAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

    let apprErrDirectId = '';
    nextSyncError = async req => {
      apprErrDirectId = req.runRecordId!;
      await postStepOn(secondInstanceApp, apprErrDirectId, 'waiting_approval');
      throw new WorkflowBridgeError(`approval direct err ${apprErrStatus}`, apprErrStatus, false, true);
    };
    const apprErrDirect = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
      name: 'lookup_order',
      arguments: { orderId: `ord_appr_err_direct_${apprErrStatus}` },
    });
    assert.equal(apprErrDirect.body.result.isError, false);
    assert.equal(apprErrDirect.body.result.structuredContent.status, 'waiting_approval');
    await postStep(apprErrDirectId, 'succeeded');
    const apprErrDirectAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
      name: 'archway_flows_get_run',
      arguments: { runId: apprErrDirectId },
    });
    assert.equal(apprErrDirectAfter.body.result.structuredContent.run.status, 'failed');
    assert.equal(apprErrDirectAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');
  }

  for (const nonPermittedStatus of ['queued', 'waiting'] as const) {
    nextSyncStatus = nonPermittedStatus;
    nextSyncOutput = { ok: true };
    nextSyncError = null;
    const npTrig = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
      name: 'archway_flows_trigger_run',
      arguments: { slug: 'agent-echo', payload: { note: `np_${nonPermittedStatus}` }, mode: 'sync' },
    });
    const npTrigId = npTrig.body.result.structuredContent.runRecordId;
    await postStep(npTrigId, 'succeeded');
    const npTrigAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
      name: 'archway_flows_get_run',
      arguments: { runId: npTrigId },
    });
    assert.equal(npTrigAfter.body.result.structuredContent.run.status, 'failed');
    assert.equal(npTrigAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');

    const npDirect = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
      name: 'no_schema_mcp',
      arguments: {},
    });
    assert.equal(npDirect.body.result.isError, true);
    const npDirectId = startedSync[startedSync.length - 1]!.runRecordId!;
    await postStep(npDirectId, 'succeeded');
    const npDirectAfter = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
      name: 'archway_flows_get_run',
      arguments: { runId: npDirectId },
    });
    assert.equal(npDirectAfter.body.result.structuredContent.run.status, 'failed');
    assert.equal(npDirectAfter.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');
  }

  nextSyncStatus = 'waiting_approval';
  nextSyncOutput = { warrantId: 'war_stale_fail' };
  nextSyncError = async req => {
    await postStep(req.runRecordId!, 'failed');
  };
  const staleTrigRes = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
    name: 'archway_flows_trigger_run',
    arguments: { slug: 'agent-echo', payload: { note: 'stale_fail_trig' }, mode: 'sync' },
  });
  assert.equal(staleTrigRes.body.result.isError, true);
  assert.equal(staleTrigRes.body.result.structuredContent.status, 'failed');
  assert.equal(staleTrigRes.body.result.structuredContent.pendingApproval, undefined);

  nextSyncError = async req => {
    await postStep(req.runRecordId!, 'failed');
  };
  const staleDirectRes = await rpc('/v1/mcp', tokEditorA, 'tools/call', {
    name: 'no_schema_mcp',
    arguments: {},
  });
  assert.equal(staleDirectRes.body.result.isError, true);
  assert.equal(staleDirectRes.body.result.structuredContent.status, 'failed');
  assert.equal(staleDirectRes.body.result.structuredContent.pendingApproval, undefined);
  assert.equal('output' in staleDirectRes.body.result.structuredContent, false);

  for (const timeoutState of ['queued', 'waiting'] as const) {
    let t504Id = '';
    nextSyncError = async req => {
      t504Id = req.runRecordId!;
      await postStepOn(secondInstanceApp, t504Id, timeoutState);
      throw new WorkflowBridgeError(`504 ${timeoutState}`, 504, false, true);
    };
    const t504Res = await rpc('/v1/mcp/agent', tokEditorA, 'tools/call', {
      name: 'archway_flows_trigger_run',
      arguments: { slug: 'agent-echo', payload: { note: `t504_${timeoutState}` }, mode: 'sync' },
    });
    assert.equal(t504Res.body.result.isError, false);
    assert.equal(t504Res.body.result.structuredContent.timedOut, true);
    await postStep(t504Id, 'succeeded');
    const t504After = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
      name: 'archway_flows_get_run',
      arguments: { runId: t504Id },
    });
    assert.equal(t504After.body.result.structuredContent.run.status, 'failed');
    assert.equal(t504After.body.result.structuredContent.run.error_summary, 'output_validation_incomplete');
  }

  for (const postWatchStatus of ['failed', 'cancelled', 'running', 'waiting', 'queued'] as const) {
    let watchRaceArmed = false;
    let watchRaceRunId = '';
    let releaseWatchRace: () => void = () => {};
    const watchRacePool = {
      async connect() {
        const client = await pool.connect();
        const origQuery = client.query.bind(client);
        return new Proxy(client, {
          get(target, prop, receiver) {
            if (prop === 'query') {
              return async (sql: unknown, params?: unknown[]) => {
                const sqlText = typeof sql === 'string' ? sql : '';
                if (watchRaceArmed && sqlText.startsWith('SELECT status') && sqlText.includes('FROM fl_runs WHERE id=$1 FOR UPDATE')) {
                  watchRaceArmed = false;
                  await postStepOn(secondInstanceApp, watchRaceRunId, postWatchStatus);
                }
                return origQuery(sql as any, params as any);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    } as unknown as typeof pool;
    const watchRaceApp = createApp({
      pool: watchRacePool,
      internalAuthSecret: internalSecret,
      ingressResolver: async () => null,
      authResolver: createStaticTokenAuthResolver({
        [tokEditorA]: { orgId: orgA, actorId: 'editor-a', orgRole: 'editor', scopes: ['flows:read', 'flows:write'] },
      }),
      workflowStarter: {
        async startWorkflow(req) {
          return { workflowId: req.workflowId, runId: `trun_wr_${randomUUID()}` };
        },
        async startSyncWebhook(req) {
          watchRaceRunId = req.runRecordId!;
          watchRaceArmed = true;
          await postStepOn(watchRaceApp, watchRaceRunId, 'waiting_approval');
          await new Promise<void>(resolve => {
            releaseWatchRace = resolve;
          });
          return { status: 200, headers: {}, body: {}, output: {}, runId: `trun_wr_${randomUUID()}`, runStatus: 'waiting_approval' };
        },
      },
    });
    const isResumed = postWatchStatus === 'running' || postWatchStatus === 'waiting' || postWatchStatus === 'queued';
    const wrTrigRes = await Promise.resolve(
      watchRaceApp.request('/v1/mcp/agent', {
        method: 'POST',
        headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 95,
          method: 'tools/call',
          params: {
            name: 'archway_flows_trigger_run',
            arguments: { slug: 'agent-echo', payload: { note: `wr_trig_${postWatchStatus}` }, mode: 'sync' },
          },
        }),
      }),
    ).then(r => r.json() as Promise<any>);
    releaseWatchRace();
    assert.equal(wrTrigRes.result.isError, !isResumed);
    assert.equal(wrTrigRes.result.structuredContent.status, postWatchStatus);
    assert.equal(wrTrigRes.result.structuredContent.pendingApproval, undefined);
    if (isResumed) {
      assert.equal(wrTrigRes.result.structuredContent.asyncAccepted, true);
      assert.equal(wrTrigRes.result.structuredContent.pollTool, 'archway_flows_get_run');
      await postStep(watchRaceRunId, 'succeeded');
      const wrTrigPolled = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
        name: 'archway_flows_get_run',
        arguments: { runId: watchRaceRunId },
      });
      assert.equal(wrTrigPolled.body.result.structuredContent.run.status, 'succeeded');
    }

    for (const mcpEndpoint of ['/v1/mcp', '/v1/mcp/agent'] as const) {
      const wrPubRes = await Promise.resolve(
        watchRaceApp.request(mcpEndpoint, {
          method: 'POST',
          headers: { authorization: `Bearer ${tokEditorA}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 96,
            method: 'tools/call',
            params: { name: 'no_schema_mcp', arguments: {} },
          }),
        }),
      ).then(r => r.json() as Promise<any>);
      releaseWatchRace();
      assert.equal(wrPubRes.result.isError, !isResumed);
      assert.equal(wrPubRes.result.structuredContent.status, postWatchStatus);
      assert.equal(wrPubRes.result.structuredContent.pendingApproval, undefined);
      assert.equal('output' in wrPubRes.result.structuredContent, false);
      if (isResumed) {
        assert.equal(wrPubRes.result.structuredContent.asyncAccepted, true);
        assert.equal(wrPubRes.result.structuredContent.pollTool, 'archway_flows_get_run');
        await postStep(watchRaceRunId, 'succeeded');
        const wrPubPolled = await rpc('/v1/mcp/agent', tokViewerA, 'tools/call', {
          name: 'archway_flows_get_run',
          arguments: { runId: watchRaceRunId },
        });
        assert.equal(wrPubPolled.body.result.structuredContent.run.status, 'succeeded');
      }
    }
  }
});
