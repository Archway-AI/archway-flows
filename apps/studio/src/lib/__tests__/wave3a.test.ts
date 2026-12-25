import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createApiDataSource, FlowsApiClient, ReplayConflictError } from '../api-client';
import {
  allocateUniqueSlug,
  commitImportedStudioFlow,
  formatConnectPackJson,
  MAX_IMPORT_FILE_BYTES,
  previewStudioImport,
} from '../import-flow';
import {
  computeRunDiff,
  formatDiffKindLabel,
  formatDurationDelta,
  formatRunStepDiffOutput,
  runDiffMapsEqual,
} from '../run-diff';
import {
  confirmOverrideReplay,
  extractReplayConflict,
  extractReplayedRunId,
  requestNodeReplay,
} from '../run-replay';
import { createStandaloneDataSource } from '../standalone-catalog';
import {
  buildFormTriggerPayload,
  buildManualTriggerPayload,
  buildPollTriggerPayload,
  buildWebhookTriggerPayload,
  createInitialFormDraft,
  createInitialPollDraft,
  createInitialWebhookDraft,
  extractFormFieldSpecs,
  resolveDefaultTriggerMode,
} from '../trigger-tester';
import type { StudioDataSource, StudioFlow, StudioRun, StudioRunStep } from '../types';

function makeRun(id: string, overrides: Partial<StudioRun> = {}): StudioRun {
  return {
    id,
    flowSlug: 'order-triage',
    status: 'succeeded',
    durationMs: 120,
    ...overrides,
  };
}

function makeStep(nodeId: string, overrides: Partial<StudioRunStep> = {}): StudioRunStep {
  return {
    nodeId,
    status: 'succeeded',
    durationMs: 25,
    output: { ok: true },
    ...overrides,
  };
}

function makeTestFlow(overrides: Partial<StudioFlow> = {}): StudioFlow {
  return {
    schema: 'archway.flows.definition.v1',
    slug: 'synthetic-trigger-test',
    title: 'Synthetic Trigger Test',
    tenant: { connectProfileSlug: 'default' },
    trigger: { id: 'start', type: 'webhook', provider: 'shopify' },
    nodes: [
      {
        id: 'shape',
        type: 'transform',
        input: {},
        fields: {
          orderId: { $expr: 'trigger.payload.id' },
          delivery: { $expr: 'trigger.deliveryId' },
        },
      },
    ],
    edges: [{ from: 'start', port: 'out', to: 'shape' }],
    ...overrides,
  };
}

const SYNTHETIC_STRIPE_SECRET = ['sk', 'live', '1234567890abcdefghijklmnop'].join('_');
const SYNTHETIC_GITHUB_TOKEN = ['ghp', '123456789012345678901234567890123456'].join('_');
const SYNTHETIC_BEARER_TOKEN = ['Bearer', 'abcdefghijklmnopqrstuvwxyz1234567890'].join(' ');

describe('Wave 3A Studio: computeRunDiff and canvas divergence', () => {
  it('detects all diff kinds, computes duration deltas, and compares outputs canonically regardless of key order', () => {
    const baseRun = makeRun('run-base', { durationMs: 200 });
    const compareRun = makeRun('run-compare', { status: 'failed', durationMs: 242 });

    const baseSteps: StudioRunStep[] = [
      makeStep('fetch_order', { attempt: 1, status: 'failed', durationMs: 10, error: 'transient' }),
      makeStep('fetch_order', { attempt: 2, status: 'succeeded', durationMs: 40, output: { b: 2, a: 1, nested: { y: true, x: 'ok' } } }),
      makeStep('score_risk', { status: 'succeeded', durationMs: 50, output: { score: 0.2 } }),
      makeStep('notify_slack', { status: 'succeeded', durationMs: 30, output: { sent: true } }),
      makeStep('charge_card', { status: 'failed', durationMs: 60, error: 'insufficient_funds' }),
      makeStep('legacy_branch', { status: 'succeeded', durationMs: 20, output: { path: 'legacy' } }),
    ];

    const compareSteps: StudioRunStep[] = [
      makeStep('fetch_order', { attempt: 1, status: 'succeeded', durationMs: 22, output: { nested: { x: 'ok', y: true }, a: 1, b: 2 } }),
      makeStep('score_risk', { status: 'succeeded', durationMs: 92, output: { score: 0.85 } }),
      makeStep('notify_slack', { status: 'failed', durationMs: 30, error: 'rate_limited' }),
      makeStep('charge_card', { status: 'failed', durationMs: 45, error: 'card_declined' }),
      makeStep('escalate_branch', { status: 'succeeded', durationMs: 53, output: { escalated: true } }),
    ];

    const diff = computeRunDiff(baseRun, baseSteps, compareRun, compareSteps);

    expect(diff.entries.map(entry => [entry.nodeId, entry.kind])).toEqual([
      ['fetch_order', 'unchanged'],
      ['score_risk', 'output_changed'],
      ['notify_slack', 'status_changed'],
      ['charge_card', 'error_changed'],
      ['legacy_branch', 'only_in_base'],
      ['escalate_branch', 'only_in_compare'],
    ]);

    expect(diff.entries[0]?.durationDeltaMs).toBe(-18);
    expect(diff.entries[1]?.durationDeltaMs).toBe(42);
    expect(diff.entries[2]?.durationDeltaMs).toBe(0);
    expect(diff.entries[4]?.durationDeltaMs).toBeUndefined();

    expect(diff.summary).toEqual({
      totalNodes: 6,
      unchangedCount: 1,
      changedCount: 5,
      statusChangedCount: 1,
      outputChangedCount: 1,
      errorChangedCount: 1,
      onlyInBaseCount: 1,
      onlyInCompareCount: 1,
      totalDurationDeltaMs: 42,
    });

    expect(diff.divergedByNode.has('fetch_order')).toBe(false);
    expect(diff.divergedByNode.get('score_risk')).toBe('output_changed');
    expect(diff.divergedByNode.get('notify_slack')).toBe('status_changed');
    expect(diff.divergedByNode.get('charge_card')).toBe('error_changed');
    expect(diff.divergedByNode.get('legacy_branch')).toBe('only_in_base');
    expect(diff.divergedByNode.get('escalate_branch')).toBe('only_in_compare');

    expect(formatDurationDelta(42)).toBe('+42 ms');
    expect(formatDurationDelta(-18)).toBe('-18 ms');
    expect(formatDurationDelta(0)).toBe('0 ms');
    expect(formatDurationDelta(undefined)).toBeNull();
    expect(formatDiffKindLabel('status_changed')).toBe('Status changed');
    expect(formatDiffKindLabel('output_changed')).toBe('Output changed');
    expect(formatDiffKindLabel('only_in_compare')).toBe('Compare only');
    expect(formatRunStepDiffOutput(undefined)).toBe('Not executed');
    expect(formatRunStepDiffOutput({ nodeId: 'x', status: 'succeeded', outputTruncated: true })).toBe('Output omitted (size limit, not comparable)');
  });

  it('aligns diff entries with topological nodeOrder and falls back to step duration sums when run durationMs is absent', () => {
    const baseRun = makeRun('run-1', { durationMs: undefined });
    const compareRun = makeRun('run-2', { durationMs: undefined });
    const diff = computeRunDiff(
      baseRun,
      [makeStep('step_b', { durationMs: 30 }), makeStep('step_a', { durationMs: 10 })],
      compareRun,
      [makeStep('step_a', { durationMs: 15 }), makeStep('step_b', { durationMs: 45, output: { ok: false } })],
      ['start', 'step_a', 'step_b'],
    );
    expect(diff.entries.map(entry => entry.nodeId)).toEqual(['step_a', 'step_b']);
    expect(diff.summary.totalDurationDeltaMs).toBe(20);
  });

  it('wires run diff state through RunInspector, FlowsStudioWorkspace, FlowCanvas, and FlowNodeCard', () => {
    const runInspectorSrc = readFileSync(new URL('../../components/RunInspector.tsx', import.meta.url), 'utf8');
    const workspaceSrc = readFileSync(new URL('../../components/FlowsStudioWorkspace.tsx', import.meta.url), 'utf8');
    const canvasSrc = readFileSync(new URL('../../components/FlowCanvas.tsx', import.meta.url), 'utf8');
    const nodeCardSrc = readFileSync(new URL('../../components/FlowNodeCard.tsx', import.meta.url), 'utf8');

    expect(runInspectorSrc).toContain('Compare with run');
    expect(runInspectorSrc).toContain('computeRunDiff(');
    expect(runInspectorSrc).toContain('studio-run-diff-panes');
    expect(workspaceSrc).toContain('diffByNode={tab === \'runs\' ? runDiffByNode : undefined}');
    expect(canvasSrc).toContain('diffKind: node.data.kind === \'note\' ? undefined : diffByNode?.get(node.id)');
    expect(nodeCardSrc).toContain('studio-node-diff-badge');
    expect(nodeCardSrc).toContain('data-diff-kind={diffKind}');
  });
});

describe('Wave 3A Studio: 1-click node replay and non-idempotent override confirmation', () => {
  it('always sends overridePolicy: false first, surfaces 409 blockedNodes and reason, sends nothing on cancel, and sends overridePolicy: true only on explicit confirmation', async () => {
    const calls: Array<{ url: string; method?: string; body?: Record<string, unknown> }> = [];
    const client = new FlowsApiClient({
      baseUrl: 'https://flows.example.com',
      fetch: async (input, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        calls.push({ url: String(input), method: init?.method, body });
        if (body?.overridePolicy === false) {
          return Response.json(
            {
              ok: false,
              code: 'REPLAY_NON_IDEMPOTENT_REFUSED',
              blockedNodes: ['charge_customer', 'send_receipt'],
              reason: 'Downstream payment side effects require explicit operator override',
            },
            { status: 409 },
          );
        }
        return Response.json(
          {
            ok: true,
            run_record_id: 'run_replayed_99',
            workflow_id: 'wf_replayed_99',
            status: 'running',
          },
          { status: 201 },
        );
      },
    });
    const ds = createApiDataSource(client);

    const firstAttempt = await requestNodeReplay(ds, 'run_orig_42', 'charge_customer');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({ fromNodeId: 'charge_customer', overridePolicy: false });
    expect(firstAttempt.kind).toBe('override_required');
    if (firstAttempt.kind !== 'override_required') throw new Error('Expected override_required');
    expect(firstAttempt.pending.blockedNodes).toEqual(['charge_customer', 'send_receipt']);
    expect(firstAttempt.pending.reason).toBe('Downstream payment side effects require explicit operator override');

    expect(calls).toHaveLength(1);

    const confirmed = await confirmOverrideReplay(ds, firstAttempt.pending);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body).toEqual({ fromNodeId: 'charge_customer', overridePolicy: true });
    expect(confirmed).toMatchObject({
      kind: 'replayed',
      fromNodeId: 'charge_customer',
      newRunId: 'run_replayed_99',
    });
  });

  it('parses ReplayConflictError cleanly with reason fallback and extracts replayed run IDs across response formats', () => {
    const err = new ReplayConflictError(['write_ledger'], { code: 'REPLAY_NON_IDEMPOTENT_REFUSED' }, 'Non-idempotent write');
    expect(extractReplayConflict(err)).toEqual({
      blockedNodes: ['write_ledger'],
      reason: 'Non-idempotent write',
    });
    expect(extractReplayedRunId({ run_record_id: 'rec_1' })).toBe('rec_1');
    expect(extractReplayedRunId({ runId: 'run_2' })).toBe('run_2');
    expect(extractReplayedRunId({ id: 'run_3' })).toBe('run_3');
    expect(extractReplayedRunId(null)).toBeUndefined();

    const runInspectorSrc = readFileSync(new URL('../../components/RunInspector.tsx', import.meta.url), 'utf8');
    expect(runInspectorSrc).toContain('Replay from here');
    expect(runInspectorSrc).toContain('role="dialog"');
    expect(runInspectorSrc).toContain('aria-modal="true"');
    expect(runInspectorSrc).toContain('Confirm override and replay');
    expect(runInspectorSrc).toContain("event.key === 'Escape'");
  });
});

describe('Wave 3A Studio: synthetic trigger tester and dry-run simulation', () => {
  it('builds Webhook, Form, Poll, and Manual synthetic trigger payloads and resolves default modes', () => {
    const webhookTrigger = { id: 'start', type: 'webhook', provider: 'shopify' };
    expect(resolveDefaultTriggerMode(webhookTrigger)).toBe('webhook');
    const initialWebhook = createInitialWebhookDraft(webhookTrigger);
    const builtWebhook = buildWebhookTriggerPayload({
      trigger: webhookTrigger,
      bodyText: '{"id": "ord_9001", "total_price": "199.00"}',
      headers: [...initialWebhook.headers, { id: 'hdr_custom', key: 'X-Custom-Shop', value: 'demo.myshopify.com' }],
      deliveryId: 'del_shopify_9001',
    });
    expect(builtWebhook.ok).toBe(true);
    if (!builtWebhook.ok) throw new Error('Expected ok webhook payload');
    expect(builtWebhook.payload).toMatchObject({
      provider: 'shopify',
      deliveryId: 'del_shopify_9001',
      verified: true,
      headers: { 'x-custom-shop': 'demo.myshopify.com' },
      payload: { id: 'ord_9001', total_price: '199.00' },
    });

    const formTrigger = {
      id: 'start',
      type: 'form',
      fields: [
        { name: 'customerEmail', label: 'Customer Email', type: 'string', required: true },
        { name: 'amount', label: 'Amount', type: 'number', required: true },
        { name: 'urgent', label: 'Urgent', type: 'boolean', required: false },
      ],
    };
    expect(resolveDefaultTriggerMode(formTrigger)).toBe('form');
    const specs = extractFormFieldSpecs(formTrigger);
    expect(specs.map(spec => spec.type)).toEqual(['string', 'number', 'boolean']);
    const initialForm = createInitialFormDraft(formTrigger);
    expect(initialForm.submissionId).toBe('sub_studio_test_01');
    const builtForm = buildFormTriggerPayload({
      fields: specs,
      values: { customerEmail: 'ada@example.com', amount: '250', urgent: true },
      submissionId: 'sub_custom_7',
    });
    expect(builtForm.ok).toBe(true);
    if (!builtForm.ok) throw new Error('Expected ok form payload');
    expect(builtForm.payload).toMatchObject({
      type: 'form',
      submissionId: 'sub_custom_7',
      fields: { customerEmail: 'ada@example.com', amount: 250, urgent: true },
    });

    const missingRequired = buildFormTriggerPayload({
      fields: specs,
      values: { customerEmail: '   ', amount: '250', urgent: false },
    });
    expect(missingRequired.ok).toBe(false);

    const pollTrigger = { id: 'start', type: 'poll', dedupeKeyPath: 'order_id' };
    expect(resolveDefaultTriggerMode(pollTrigger)).toBe('poll');
    const initialPoll = createInitialPollDraft(pollTrigger);
    expect(initialPoll.cursor).toBe('cursor_001');
    const builtPoll = buildPollTriggerPayload({
      itemText: '{"order_id": "ord_55", "status": "open"}',
      cursor: 'cur_next_55',
      key: 'ord_55',
    });
    expect(builtPoll.ok).toBe(true);
    if (!builtPoll.ok) throw new Error('Expected ok poll payload');
    expect(builtPoll.payload).toMatchObject({
      order_id: 'ord_55',
      status: 'open',
      key: 'ord_55',
      cursor: 'cur_next_55',
      item: { order_id: 'ord_55', status: 'open' },
    });

    expect(resolveDefaultTriggerMode({ id: 'start', type: 'manual' })).toBe('manual');
    const builtManual = buildManualTriggerPayload({ payloadText: '{"customerId": "cus_1"}' });
    expect(builtManual.ok).toBe(true);
  });

  it('blocks raw secret literals and forbidden keys across all synthetic trigger builders', () => {
    const webhookSecret = buildWebhookTriggerPayload({
      trigger: { id: 'start', type: 'webhook' },
      bodyText: JSON.stringify({ apiKey: SYNTHETIC_STRIPE_SECRET }),
      headers: [],
    });
    expect(webhookSecret.ok).toBe(false);
    if (!webhookSecret.ok) {
      expect(webhookSecret.error).toContain('Raw secrets are forbidden');
      expect(webhookSecret.secretFindings?.length).toBeGreaterThan(0);
    }

    const headerSecret = buildWebhookTriggerPayload({
      trigger: { id: 'start', type: 'webhook' },
      bodyText: '{"ok": true}',
      headers: [{ id: 'h1', key: 'authorization', value: SYNTHETIC_BEARER_TOKEN }],
    });
    expect(headerSecret.ok).toBe(false);

    const formSecret = buildFormTriggerPayload({
      fields: [{ name: 'token', label: 'Token', type: 'string', required: true }],
      values: { token: SYNTHETIC_GITHUB_TOKEN },
    });
    expect(formSecret.ok).toBe(false);

    const pollSecret = buildPollTriggerPayload({
      itemText: JSON.stringify({ secret: SYNTHETIC_STRIPE_SECRET }),
      cursor: 'c1',
      key: 'k1',
    });
    expect(pollSecret.ok).toBe(false);

    const protoPoison = buildManualTriggerPayload({ payloadText: '{"__proto__": {"admin": true}}' });
    expect(protoPoison.ok).toBe(false);
  });

  it('drives standalone and API dry-run simulations with synthetic triggerPayload and blocks secrets before network calls', async () => {
    const standalone = createStandaloneDataSource();
    const flow = makeTestFlow();
    await standalone.saveDraft(flow);

    const run = await standalone.simulateFlow(flow.slug, {
      triggerPayload: {
        provider: 'shopify',
        deliveryId: 'del_live_test_77',
        payload: { id: 'ord_77' },
      },
    });
    expect(run.status).toBe('succeeded');
    expect(run.executedExternalWrites).toBe(0);
    expect(run.steps?.find(step => step.nodeId === 'shape')?.output).toEqual({
      orderId: 'ord_77',
      delivery: 'del_live_test_77',
    });

    await expect(
      standalone.simulateFlow(flow.slug, { triggerPayload: { secret: SYNTHETIC_STRIPE_SECRET } }),
    ).rejects.toThrow(/Raw secrets/);

    const requests: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const apiClient = new FlowsApiClient({
      baseUrl: 'https://flows.example.com',
      fetch: async (input, init) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        requests.push({ url: String(input), body });
        return Response.json({
          ok: true,
          dryRun: true,
          executedExternalWrites: 0,
          executedReadOnlyHooks: 0,
          finalStatus: 'succeeded',
          steps: [{ nodeId: 'shape', type: 'transform', status: 'succeeded', usedPinData: false, output: { orderId: 'ord_88' } }],
        });
      },
    });
    const apiDs = createApiDataSource(apiClient);

    await expect(
      apiDs.simulateFlow(flow.slug, { triggerPayload: { token: SYNTHETIC_GITHUB_TOKEN } }),
    ).rejects.toThrow(/Raw secrets/);
    expect(requests).toHaveLength(0);

    await apiDs.simulateFlow(flow.slug, { triggerPayload: { payload: { id: 'ord_88' } } });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toEqual({ triggerPayload: { payload: { id: 'ord_88' } } });
  });
});

describe('Wave 3A Studio: unified import helper (n8n v2, Shopify Flow, OpenAPI Connect Pack)', () => {
  it('imports valid n8n v2 workflow, reports stripped credentials, and commits with unique slug allocation', async () => {
    const n8nDoc = {
      name: 'Tier Router v2',
      nodes: [
        { name: 'Start', type: 'n8n-nodes-base.manualTrigger', parameters: {} },
        {
          name: 'Route',
          type: 'n8n-nodes-base.switch',
          typeVersion: 3,
          credentials: { httpHeaderAuth: { id: 'cred_1', name: 'Prod Key' } },
          parameters: {
            rules: {
              values: [
                {
                  outputKey: 'Gold',
                  renameOutput: true,
                  conditions: {
                    combinator: 'and',
                    conditions: [
                      {
                        leftValue: '={{ $json.tier }}',
                        rightValue: 'gold',
                        operator: { type: 'string', operation: 'equals' },
                      },
                    ],
                  },
                },
              ],
            },
            options: { fallbackOutput: 'extra' },
          },
        },
        { name: 'Gold Path', type: 'n8n-nodes-base.noOp', parameters: {} },
        { name: 'Other Path', type: 'n8n-nodes-base.noOp', parameters: {} },
      ],
      connections: {
        Start: { main: [[{ node: 'Route', type: 'main', index: 0 }]] },
        Route: {
          main: [
            [{ node: 'Gold Path', type: 'main', index: 0 }],
            [{ node: 'Other Path', type: 'main', index: 0 }],
          ],
        },
      },
    };

    const preview = previewStudioImport({
      tab: 'n8n',
      rawText: JSON.stringify(n8nDoc),
    });
    expect(preview.kind).toBe('flow');
    if (preview.kind !== 'flow') throw new Error('Expected flow preview');
    expect(preview.ok).toBe(true);
    expect(preview.nodeCount).toBe(3);
    expect(preview.strippedCredentials).toBe(1);
    expect(preview.errors).toEqual([]);
    expect(preview.definition).not.toBeNull();

    const ds = createStandaloneDataSource();
    const first = await commitImportedStudioFlow(ds, preview.definition!);
    const second = await commitImportedStudioFlow(ds, preview.definition!);
    expect(first.slug).toBe('tier-router-v2');
    expect(second.slug).toBe('tier-router-v2-2');
    expect(allocateUniqueSlug('tier-router-v2', ['tier-router-v2', 'tier-router-v2-2'])).toBe('tier-router-v2-3');
  });

  it('imports valid Shopify Flow export and strips HTTP authorization headers safely', () => {
    const shopifyDoc = {
      name: 'Sync Order Webhook',
      steps: [
        { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'notify_erp' },
        {
          id: 'notify_erp',
          type: 'ACTION',
          action: 'shopify:send_http_request',
          properties: {
            method: 'GET',
            url: 'https://erp.example.com/v1/orders',
            headers: [
              { key: 'Authorization', value: SYNTHETIC_BEARER_TOKEN },
              { key: 'Accept', value: 'application/json' },
            ],
          },
        },
      ],
    };

    const preview = previewStudioImport({
      tab: 'shopify',
      rawText: JSON.stringify(shopifyDoc),
      slug: 'sync-order-webhook',
    });
    expect(preview.kind).toBe('flow');
    if (preview.kind !== 'flow') throw new Error('Expected flow preview');
    expect(preview.ok).toBe(true);
    expect(preview.source).toBe('shopify');
    expect(preview.sourceName).toBe('Sync Order Webhook');
    expect(preview.nodeCount).toBeGreaterThan(0);
    expect(preview.strippedCredentials).toBeGreaterThanOrEqual(1);
    expect(preview.definition?.slug).toBe('sync-order-webhook');
  });

  it('imports Shopify .flow exports with a hex checksum prefix and a 32-byte binary digest prefix', () => {
    const body = JSON.stringify({
      __metadata: { source: 'export' },
      name: 'Prefixed Export',
      steps: [
        { id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'tag' },
        { id: 'tag', type: 'ACTION', action: 'add_order_tags', properties: { tags: 'vip' } },
      ],
    });
    const baseline = previewStudioImport({ tab: 'shopify', rawText: body, slug: 'prefixed-export' });
    expect(baseline.ok).toBe(true);
    if (baseline.kind !== 'flow') throw new Error('Expected flow preview');
    const hex = createHash('sha256').update(body).digest('hex');
    const textPrefixed = previewStudioImport({ tab: 'shopify', rawText: `${hex}:${body}`, slug: 'prefixed-export' });
    expect(textPrefixed.ok).toBe(true);
    if (textPrefixed.kind !== 'flow') throw new Error('Expected flow preview');
    expect(textPrefixed.definition).toEqual(baseline.definition);

    const digest = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) digest[i] = i % 2 === 0 ? 0x41 + (i % 20) : 0x80 + i * 3;
    const bytes = new Uint8Array(digest.length + body.length);
    bytes.set(digest, 0);
    bytes.set(new TextEncoder().encode(body), digest.length);
    const byteImport = previewStudioImport({
      tab: 'shopify',
      rawText: new TextDecoder().decode(bytes),
      rawBytes: bytes,
      slug: 'prefixed-export',
    });
    expect(byteImport.ok).toBe(true);
    if (byteImport.kind !== 'flow') throw new Error('Expected flow preview');
    expect(byteImport.definition).toEqual(baseline.definition);

    const fromBuffer = previewStudioImport({ tab: 'shopify', rawText: ' ', rawBytes: bytes.buffer.slice(0), slug: 'prefixed-export' });
    expect(fromBuffer.ok).toBe(true);

    const garbage = previewStudioImport({ tab: 'shopify', rawText: `please import this flow:\n${body}` });
    expect(garbage.ok).toBe(false);
    expect(garbage.errors[0]?.code).toBe('INVALID_JSON');
  });

  it('blocks invalid n8n/Shopify imports, oversize payloads, and raw secrets with ok === false', () => {
    const badJson = previewStudioImport({ tab: 'n8n', rawText: '{not-valid-json' });
    expect(badJson.ok).toBe(false);
    expect(badJson.errors.length).toBeGreaterThan(0);

    const invalidN8n = previewStudioImport({
      tab: 'n8n',
      rawText: JSON.stringify({ name: 'Missing Nodes' }),
    });
    expect(invalidN8n.ok).toBe(false);
    if (invalidN8n.kind === 'flow') expect(invalidN8n.definition).toBeNull();

    const badShopify = previewStudioImport({
      tab: 'shopify',
      rawText: JSON.stringify({ name: 'Broken Wait', steps: [{ id: 'start', type: 'TRIGGER', trigger: 'shopify/orders/create', next: 'w1' }, { id: 'w1', type: 'WAIT', properties: { duration: 'not-a-duration' } }] }),
    });
    expect(badShopify.ok).toBe(false);
    expect(badShopify.errors.length).toBeGreaterThan(0);

    const oversized = previewStudioImport({
      tab: 'n8n',
      rawText: ' '.repeat(MAX_IMPORT_FILE_BYTES + 16),
    });
    expect(oversized.ok).toBe(false);
    expect(oversized.errors[0]?.code).toBe('IMPORT_FILE_TOO_LARGE');

    const badSlug = previewStudioImport({
      tab: 'shopify',
      rawText: '{"name":"ok","steps":[]}',
      slug: 'BAD SLUG!!',
    });
    expect(badSlug.ok).toBe(false);
    expect(badSlug.errors[0]?.code).toBe('INVALID_SLUG');
  });

  it('previews OpenAPI 3.x Connect packs with tool counts, read/write classification, schema hashes, and deterministic JSON output', () => {
    const openApiYaml = [
      'openapi: 3.1.0',
      'info:',
      '  title: Acme Billing API',
      '  version: 1.0.0',
      'servers:',
      '  - url: https://api.acme.example/v1',
      'paths:',
      '  /invoices:',
      '    get:',
      '      operationId: listInvoices',
      '      summary: List invoices',
      '      responses:',
      '        "200":',
      '          description: OK',
      '          content:',
      '            application/json:',
      '              schema:',
      '                type: object',
      '                properties:',
      '                  invoices:',
      '                    type: array',
      '                    items:',
      '                      type: string',
      '    post:',
      '      operationId: createInvoice',
      '      summary: Create invoice',
      '      requestBody:',
      '        required: true',
      '        content:',
      '          application/json:',
      '            schema:',
      '              type: object',
      '              required: [customerId]',
      '              properties:',
      '                customerId:',
      '                  type: string',
      '      responses:',
      '        "201":',
      '          description: Created',
      '          content:',
      '            application/json:',
      '              schema:',
      '                type: object',
      '                properties:',
      '                  id:',
      '                    type: string',
    ].join('\n');

    const preview = previewStudioImport({
      tab: 'openapi',
      rawText: openApiYaml,
      prefix: 'acme',
    });
    expect(preview.kind).toBe('openapi');
    if (preview.kind !== 'openapi') throw new Error('Expected openapi preview');
    expect(preview.ok).toBe(true);
    expect(preview.specVersion).toBe('3.1.0');
    expect(preview.generatedTools).toBe(2);
    expect(preview.readToolCount).toBe(1);
    expect(preview.writeToolCount).toBe(1);
    expect(preview.packDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(preview.tools.every(tool => /^sha256:[0-9a-f]{64}$/.test(tool.schemaHash))).toBe(true);
    expect(preview.pack).not.toBeNull();

    const firstExport = formatConnectPackJson(preview.pack!);
    const secondPreview = previewStudioImport({ tab: 'openapi', rawText: openApiYaml, prefix: 'acme' });
    if (secondPreview.kind !== 'openapi' || !secondPreview.pack) throw new Error('Expected deterministic pack');
    expect(formatConnectPackJson(secondPreview.pack)).toBe(firstExport);

    const unsupportedSwagger = previewStudioImport({
      tab: 'openapi',
      rawText: JSON.stringify({ swagger: '2.0', info: { title: 'Legacy', version: '1.0' }, paths: {} }),
    });
    expect(unsupportedSwagger.ok).toBe(false);
    expect(unsupportedSwagger.errors[0]?.code).toBe('OPENAPI_IMPORT_FAILED');
  });

  it('wires ImportFlowModal and TriggerTesterModal into Overview and Studio Workspace with fail-closed gates', () => {
    const importModalSrc = readFileSync(new URL('../../components/ImportFlowModal.tsx', import.meta.url), 'utf8');
    const triggerModalSrc = readFileSync(new URL('../../components/TriggerTesterModal.tsx', import.meta.url), 'utf8');
    const directorySrc = readFileSync(new URL('../../app/_components/AutomationsPage.tsx', import.meta.url), 'utf8');
    const dialogSrc = readFileSync(new URL('../../app/_components/NewAutomationDialog.tsx', import.meta.url), 'utf8');
    const workspaceSrc = readFileSync(new URL('../../components/FlowsStudioWorkspace.tsx', import.meta.url), 'utf8');

    expect(importModalSrc).toContain('disabled={!canCreateWorkflow}');
    expect(importModalSrc).toContain('Ready to import');
    expect(importModalSrc).toContain('Blocked');
    expect(importModalSrc).toContain('Copy pack JSON');
    expect(importModalSrc).toContain('Download pack JSON');
    expect(dialogSrc).toContain('Import from n8n or a file');
    expect(dialogSrc).toContain('from an OpenAPI file');
    expect(directorySrc).toContain('<ImportFlowModal');
    expect(workspaceSrc).toContain('<ImportFlowModal');
    expect(workspaceSrc).toContain('onOpenCustomData={() => setTriggerTesterOpen(true)}');
    expect(workspaceSrc).toContain('<TriggerTesterModal');
    expect(triggerModalSrc).toContain('Run dry-run with payload');
    expect(triggerModalSrc).toContain('Pin as trigger fixture');
  });

  it('handles 409 slug collision retries cleanly during commitImportedStudioFlow', async () => {
    const attempted: string[] = [];
    const flow = makeTestFlow({ slug: 'imported-flow' });
    const mockDs: Pick<StudioDataSource, 'createNewFlow' | 'saveDraft' | 'listFlowSummaries'> = {
      async listFlowSummaries() {
        return [{ slug: 'imported-flow', title: 'Existing', status: 'draft' }];
      },
      async createNewFlow(candidate) {
        attempted.push(candidate.slug);
        if (candidate.slug === 'imported-flow-2') {
          throw Object.assign(new Error('Conflict'), { status: 409 });
        }
        return candidate;
      },
      async saveDraft(candidate) {
        return candidate;
      },
    };
    const saved = await commitImportedStudioFlow(mockDs, flow);
    expect(attempted).toEqual(['imported-flow-2', 'imported-flow-3']);
    expect(saved.slug).toBe('imported-flow-3');
  });

  it('allocates a unique slug instead of silently overwriting when createNewFlow is unavailable', async () => {
    const flow = makeTestFlow({ slug: 'imported-flow' });
    const savedSlugs: string[] = [];
    const fallbackDs: Pick<StudioDataSource, 'createNewFlow' | 'saveDraft' | 'listFlowSummaries'> = {
      async listFlowSummaries() {
        return [{ slug: 'imported-flow', title: 'Existing', status: 'draft' }];
      },
      async saveDraft(candidate) {
        savedSlugs.push(candidate.slug);
        return candidate;
      },
    };
    const saved = await commitImportedStudioFlow(fallbackDs, flow);
    expect(saved.slug).toBe('imported-flow-2');
    expect(savedSlugs).toEqual(['imported-flow-2']);
    await expect(commitImportedStudioFlow(fallbackDs, flow, 'imported-flow')).rejects.toThrow(/already exists/i);
  });

  it('blocks OpenAPI Connect packs containing embedded server credentials or raw secrets', () => {
    const credentialedSpec = [
      'openapi: 3.1.0',
      'info:',
      '  title: Leaky API',
      '  version: 1.0.0',
      'servers:',
      '  - url: https://user:pass@api.leaky.example/v1',
      'paths:',
      '  /ping:',
      '    get:',
      '      operationId: ping',
      '      responses:',
      '        "200":',
      '          description: OK',
    ].join('\n');
    const credPreview = previewStudioImport({ tab: 'openapi', rawText: credentialedSpec });
    expect(credPreview.ok).toBe(false);
    if (credPreview.kind === 'openapi') expect(credPreview.pack).toBeNull();
    expect(credPreview.errors.length).toBeGreaterThan(0);

    const secretToken = `${'sk_live'}_${'0123456789abcdef0123456789abcdef'}`;
    const secretExampleSpec = [
      'openapi: 3.1.0',
      'info:',
      `  title: Secret ${secretToken}`,
      '  version: 1.0.0',
      'servers:',
      '  - url: https://api.acme.example/v1',
      'paths:',
      '  /ping:',
      '    get:',
      '      operationId: ping',
      '      responses:',
      '        "200":',
      '          description: OK',
    ].join('\n');
    const secretPreview = previewStudioImport({ tab: 'openapi', rawText: secretExampleSpec });
    expect(secretPreview.ok).toBe(false);
    if (secretPreview.kind === 'openapi') expect(secretPreview.pack).toBeNull();
    expect(secretPreview.errors.length).toBeGreaterThan(0);
    expect(secretPreview.errors[0]?.message.includes(secretToken)).toBe(false);
  });

  it('renders absent output distinctly from null output in run diff output formatting', () => {
    const baseRun: StudioRun = { id: 'run_a', flowSlug: 'demo', status: 'succeeded' };
    const compareRun: StudioRun = { id: 'run_b', flowSlug: 'demo', status: 'succeeded' };
    const diff = computeRunDiff(
      baseRun,
      [{ nodeId: 'step_1', status: 'succeeded' }],
      compareRun,
      [{ nodeId: 'step_1', status: 'succeeded', output: null }],
    );
    expect(diff.entries[0]?.kind).toBe('output_changed');
    expect(formatRunStepDiffOutput(diff.entries[0]?.baseStep)).toBe('No output');
    expect(formatRunStepDiffOutput(diff.entries[0]?.compareStep)).toBe('null');

    const truncatedDiff = computeRunDiff(
      baseRun,
      [{ nodeId: 'big_step', status: 'succeeded', outputTruncated: true }],
      compareRun,
      [{ nodeId: 'big_step', status: 'succeeded', outputTruncated: true }],
    );
    expect(truncatedDiff.entries[0]?.kind).toBe('output_changed');
    expect(formatRunStepDiffOutput(truncatedDiff.entries[0]?.baseStep)).toContain('not comparable');
  });

  it('does not surface the raw REPLAY_NON_IDEMPOTENT_REFUSED code as ReplayConflictError.reason', async () => {
    const client = new FlowsApiClient({
      baseUrl: '/api/flows',
      fetch: async () =>
        new Response(
          JSON.stringify({ error: 'REPLAY_NON_IDEMPOTENT_REFUSED', blockedNodes: ['charge_card'] }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
    });
    let caught: unknown;
    try {
      await client.replayRun('run_1', 'charge_card', false);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ReplayConflictError);
    expect((caught as ReplayConflictError).blockedNodes).toEqual(['charge_card']);
    expect((caught as ReplayConflictError).reason).toBeUndefined();
  });

  it('compares run diff maps structurally so identical recomputed diffs never churn workspace state', () => {
    const baseRun: StudioRun = { id: 'run_1', flowSlug: 'demo', status: 'succeeded' };
    const compareRun: StudioRun = { id: 'run_2', flowSlug: 'demo', status: 'failed' };
    const baseSteps: StudioRunStep[] = [{ nodeId: 'n1', status: 'succeeded', output: { ok: true } }];
    const compareSteps: StudioRunStep[] = [{ nodeId: 'n1', status: 'failed', error: 'boom' }];
    const first = computeRunDiff(baseRun, baseSteps, compareRun, compareSteps, ['trig', 'n1']);
    const second = computeRunDiff(baseRun, baseSteps, compareRun, compareSteps, ['trig', 'n1']);
    expect(first.divergedByNode).not.toBe(second.divergedByNode);
    expect(runDiffMapsEqual(first.divergedByNode, second.divergedByNode)).toBe(true);
    expect(runDiffMapsEqual(first.divergedByNode, new Map())).toBe(false);
    expect(runDiffMapsEqual(new Map(), new Map())).toBe(true);
  });

  it('rejects prototype-polluting keys and over-deep nested payloads fail-closed', () => {
    const polluted = '{"name":"Polluted","nodes":[{"name":"Trigger","type":"n8n-nodes-base.manualTrigger","parameters":{"__proto__":{"admin":true}}}],"connections":{}}';
    const preview = previewStudioImport({ tab: 'n8n', rawText: polluted });
    expect(preview.ok).toBe(false);
    if (preview.kind === 'flow') expect(preview.definition).toBeNull();

    const deepJson = `${'{"a":'.repeat(70)}{"__proto__":{"admin":true}}${'}'.repeat(70)}`;
    const deepTrigger = buildManualTriggerPayload({ payloadText: deepJson });
    expect(deepTrigger.ok).toBe(false);
    const deepImport = previewStudioImport({ tab: 'n8n', rawText: deepJson });
    expect(deepImport.ok).toBe(false);
  });
});
