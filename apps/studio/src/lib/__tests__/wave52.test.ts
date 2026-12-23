import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { BUILTIN_ESTATE_MANIFESTS, computeToolDigest, type ExtensionManifest, type PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import { evaluateKernelExpr, evaluateKernelFilter } from '@archwayai/flows-config';
import { createApiDataSource, FlowsApiClient } from '../api-client';
import {
  applyFilterDraftEdit,
  derivePendingFilterDraftErrors,
  getFilterFieldKey,
  resolveFilterDraftView,
} from '../code-input-draft';
import { createStandaloneDataSource } from '../standalone-catalog';
import { getOutputPortsForNode, isValidPortConnection } from '../graph';
import { computeUpstreamPaths, upstreamIds } from '../upstream-schema';
import { validateStudioFlow } from '../validation';
import {
  buildHoldUntilPreviewPayload,
  buildPreviewContext,
  loadBrowserWasmKernel,
  previewExpression,
  previewFilter,
  resetBrowserWasmKernelForTests,
} from '../wasm-preview';
import type { StudioFlow, StudioRun, StudioRunStep } from '../types';
import { GET, POST } from '../../app/api/flows/[...path]/route';
import { GET as GET_KERNEL_WASM } from '../../app/api/kernel-wasm/route';

const manifests = BUILTIN_ESTATE_MANIFESTS as unknown as ExtensionManifest[];

const customConnectTools: PinnedConnectToolDescriptor[] = [
  {
    name: 'crm_score_account',
    description: 'Return numeric account score',
    inputSchema: { type: 'object', properties: { account_id: { type: 'string' } } },
    outputSchema: {
      type: 'object',
      properties: {
        score: { type: 'number', description: 'Account health score' },
        tier: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

const sampleFlow: StudioFlow = {
  schema: 'archway.flows.definition.v1',
  slug: 'preview-test',
  title: 'Preview Test',
  tenant: { connectProfileSlug: 'store-primary' },
  trigger: {
    id: 'on_order',
    type: 'connections_event',
    eventName: 'order_created',
    filter: { op: 'gte', path: 'properties.total_cents', value: 50000 },
  },
  nodes: [
    {
      id: 'load_order',
      type: 'query',
      title: 'Load order',
      tool: 'commerce_get_order',
      schemaHash: 'sha256:976328e0a37258ca90ed1f211a5b0a6378e97c06c97f9fd80e30c38df53f8e7d',
      sideEffects: 'none',
      args: { order_id: { $expr: 'trigger.properties.order_id' } },
    },
    {
      id: 'score_crm',
      type: 'query',
      title: 'Score CRM',
      tool: 'crm_score_account',
      schemaHash: computeToolDigest(customConnectTools[0]!),
      sideEffects: 'none',
      args: { account_id: 'acc_1' },
    },
    {
      id: 'approve_step',
      type: 'approval',
      title: 'Approve',
      ledgerAction: 'commerce.hold',
      risk: 'high',
      expiresInSec: 3600,
    },
    {
      id: 'check_high_value',
      type: 'branch',
      condition: { op: 'gte', path: 'steps.load_order.output.total_cents', value: 50000 },
    },
  ],
  edges: [
    { from: 'on_order', port: 'out', to: 'load_order' },
    { from: 'load_order', port: 'out', to: 'score_crm' },
    { from: 'score_crm', port: 'out', to: 'approve_step' },
    { from: 'approve_step', port: 'approved', to: 'check_high_value' },
  ],
  pinData: {
    on_order: {
      event_id: 'evt_101',
      properties: { order_id: 'ord_9001', total_cents: 75000, name: 'A😀é', price: 10 },
    },
    load_order: {
      order_id: 'ord_9001',
      order_number: '9001',
      total_cents: 75000,
    },
  },
};

describe('Wave 5.2 zero-guessing authoring, TS/WASM parity, SSE streaming, proxy CSRF, and Copilot', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    resetBrowserWasmKernelForTests();
    vi.restoreAllMocks();
  });

  it('maintains exact expression and FilterNode conformance parity between TS fallback and compiled Rust/WASM kernel', async () => {
    const bundle = buildPreviewContext(sampleFlow, 'check_high_value', manifests, [], customConnectTools);
    const allowed = upstreamIds(sampleFlow, 'check_high_value');

    const wasmPath = path.resolve(process.cwd(), '../../packages/kernel-wasm/dist/flows_kernel.wasm');
    let wasmBytes: Buffer | null = null;
    try {
      wasmBytes = await readFile(wasmPath);
    } catch {
      wasmBytes = null;
    }
    if (process.env.FLOWS_REQUIRE_WASM === '1') {
      expect(wasmBytes, 'FLOWS_REQUIRE_WASM=1 requires compiled flows_kernel.wasm').not.toBeNull();
    }
    const wasmKernel = wasmBytes ? await loadBrowserWasmKernel(new Uint8Array(wasmBytes)) : null;
    if (process.env.FLOWS_REQUIRE_WASM === '1') {
      expect(wasmKernel, 'FLOWS_REQUIRE_WASM=1 requires instantiated flows_kernel.wasm').not.toBeNull();
    }

    const exprCases: Array<{ expr: string; expectOk: boolean; expected?: unknown }> = [
      { expr: 'concat("Order #", steps.load_order.output.order_number)', expectOk: true, expected: 'Order #9001' },
      { expr: 'concat("id-", 9007199254740993)', expectOk: true, expected: 'id-9007199254740993' },
      { expr: 'concat(coalesce(null, coalesce(null, 9007199254740993)))', expectOk: true, expected: '9007199254740993' },
      { expr: 'concat(int("9007199254740993"))', expectOk: true, expected: '9007199254740993' },
      { expr: 'str(int(1e16))', expectOk: true, expected: '10000000000000000' },
      { expr: 'str(int(9007199254740992.0))', expectOk: true, expected: '9007199254740992' },
      { expr: 'len(trigger.properties.name)', expectOk: true, expected: 3 },
      { expr: 'int("12.0")', expectOk: true, expected: 12 },
      { expr: 'int("9007199254740993")', expectOk: false },
      { expr: 'str(int("9007199254740993"))', expectOk: true, expected: '9007199254740993' },
      { expr: '-0', expectOk: false },
      { expr: '-0.0', expectOk: false },
      { expr: 'str(null)', expectOk: true, expected: '' },
      { expr: 'str(9007199254740993)', expectOk: true, expected: '9007199254740993' },
      { expr: 'coalesce(1, int("oops"))', expectOk: true, expected: 1 },
      { expr: 'int(null)', expectOk: false },
      { expr: 'trigger.missing_field', expectOk: true, expected: null },
      { expr: 'coalesce(trigger.missing_field, "fallback")', expectOk: true, expected: 'fallback' },
      { expr: 'steps.approve_step.output.decision', expectOk: true, expected: 'approved' },
      { expr: 'steps.score_crm.output.score', expectOk: true, expected: 1 },
      { expr: 'trigger.properties.price >= 10', expectOk: false },
      { expr: '2 * (1 + 3)', expectOk: false },
      { expr: 'length(trigger.properties.name)', expectOk: false },
      { expr: 'number("12.0")', expectOk: false },
      { expr: 'steps.nonexistent.output.id', expectOk: false },
    ];

    for (const tc of exprCases) {
      const tsRes = previewExpression(tc.expr, bundle.context, allowed, null);
      expect(tsRes.ok, `TS mismatch for ${tc.expr}`).toBe(tc.expectOk);
      if (tc.expectOk && tsRes.ok) {
        expect(tsRes.value, `TS value mismatch for ${tc.expr}`).toEqual(tc.expected);
      }
      if (wasmKernel && tc.expr !== 'steps.nonexistent.output.id') {
        let rawWasmOk = false;
        let rawWasmVal: unknown;
        try {
          rawWasmVal = wasmKernel.evaluateExpr(tc.expr, bundle.context);
          rawWasmOk = true;
        } catch {
          rawWasmOk = false;
        }
        let rawTsOk = false;
        let rawTsVal: unknown;
        try {
          rawTsVal = evaluateKernelExpr(tc.expr, bundle.context);
          rawTsOk = true;
        } catch {
          rawTsOk = false;
        }
        expect(rawWasmOk, `Direct WASM vs TS ok mismatch for ${tc.expr}`).toBe(rawTsOk);
        expect(rawWasmOk, `Direct WASM ok mismatch for ${tc.expr}`).toBe(tc.expectOk);
        if (rawWasmOk) {
          expect(rawWasmVal, `Direct WASM vs TS value mismatch for ${tc.expr}`).toEqual(rawTsVal);
        }
      }
    }

    const badArithFlow: StudioFlow = {
      ...sampleFlow,
      nodes: [{ id: 'bad_transform', type: 'transform', output: { val: { $expr: '2 * (1 + 3)' } } }],
      edges: [{ from: 'on_order', port: 'out', to: 'bad_transform' }],
    };
    expect(validateStudioFlow(badArithFlow).ok).toBe(false);

    const badExistsFlow: StudioFlow = {
      ...sampleFlow,
      nodes: [{ id: 'bad_branch', type: 'branch', condition: { op: 'exists', path: 'trigger.properties' } }],
      edges: [{ from: 'on_order', port: 'out', to: 'bad_branch' }],
    };
    expect(validateStudioFlow(badExistsFlow).ok).toBe(false);

    const badExtraKeyExprFlow: StudioFlow = {
      ...sampleFlow,
      nodes: [{ id: 'bad_expr_obj', type: 'transform', output: { val: { $expr: 'trigger.event_id', extra: 1 } } }],
      edges: [{ from: 'on_order', port: 'out', to: 'bad_expr_obj' }],
    };
    expect(validateStudioFlow(badExtraKeyExprFlow).ok).toBe(false);

    const missingBranchCondFlow: StudioFlow = {
      ...sampleFlow,
      nodes: [{ id: 'empty_branch', type: 'branch' }],
      edges: [{ from: 'on_order', port: 'out', to: 'empty_branch' }],
    };
    expect(validateStudioFlow(missingBranchCondFlow).ok).toBe(false);

    const badSwitchWhenFlow: StudioFlow = {
      ...sampleFlow,
      nodes: [{ id: 'sw', type: 'switch', cases: [{ port: 'a', when: { op: 'exists', path: 'trigger.properties' } }] }],
      edges: [{ from: 'on_order', port: 'out', to: 'sw' }],
    };
    expect(validateStudioFlow(badSwitchWhenFlow).ok).toBe(false);

    const stringSwitchCaseFlow: StudioFlow = {
      ...sampleFlow,
      nodes: [{ id: 'sw', type: 'switch', cases: ['case_a'] }],
      edges: [{ from: 'on_order', port: 'out', to: 'sw' }],
    };
    expect(validateStudioFlow(stringSwitchCaseFlow).ok).toBe(false);

    const bothSwitchCondsFlow: StudioFlow = {
      ...sampleFlow,
      nodes: [{
        id: 'sw',
        type: 'switch',
        cases: [{
          port: 'a',
          condition: { op: 'exists', path: 'trigger.properties', value: true },
          when: { op: 'exists', path: 'trigger.properties', value: true },
        }],
      }],
      edges: [{ from: 'on_order', port: 'out', to: 'sw' }],
    };
    expect(validateStudioFlow(bothSwitchCondsFlow).ok).toBe(false);

    const reservedErrorPortSwitch: StudioFlow = {
      ...sampleFlow,
      nodes: [{
        id: 'sw',
        type: 'switch',
        cases: [{ port: 'error', condition: { op: 'exists', path: 'trigger.properties', value: true } }],
      }],
      edges: [{ from: 'on_order', port: 'out', to: 'sw' }],
    };
    expect(validateStudioFlow(reservedErrorPortSwitch).ok).toBe(false);

    const dualPortNameSwitch: StudioFlow = {
      ...sampleFlow,
      nodes: [{
        id: 'sw',
        type: 'switch',
        cases: [{ port: 'a', name: 'b', condition: { op: 'exists', path: 'trigger.properties', value: true } }],
      }],
      edges: [{ from: 'on_order', port: 'out', to: 'sw' }],
    };
    expect(validateStudioFlow(dualPortNameSwitch).ok).toBe(false);
    expect(
      getOutputPortsForNode({
        id: 'sw',
        type: 'switch',
        cases: [{ name: 'gold', condition: { op: 'exists', path: 'trigger.properties', value: true } }],
      }),
    ).toEqual(['gold', 'default']);

    const badLoopFilterFlow: StudioFlow = {
      ...sampleFlow,
      nodes: [{
        id: 'loop1',
        type: 'for_each',
        items: { $expr: 'trigger.properties.items' },
        body: [{ id: 'inner_b', type: 'branch', condition: { op: 'exists', path: 'loop.item' } }],
      }],
      edges: [{ from: 'on_order', port: 'out', to: 'loop1' }],
    };
    expect(validateStudioFlow(badLoopFilterFlow).ok).toBe(false);

    const filterCases: Array<{ filter: unknown; ctx: unknown; expectOk: boolean; expected?: boolean }> = [
      { filter: { op: 'gte', path: 'steps.load_order.output.total_cents', value: 50000 }, ctx: bundle.context, expectOk: true, expected: true },
      { filter: { op: 'eq', path: 'trigger.missing_field', value: null }, ctx: bundle.context, expectOk: true, expected: true },
      { filter: { op: 'exists', path: 'trigger.missing_field', value: false }, ctx: bundle.context, expectOk: true, expected: true },
      { filter: { op: 'exists', path: 'trigger.missing_field' }, ctx: bundle.context, expectOk: false },
      { filter: { op: 'eq', path: 'tags.length', value: 2 }, ctx: { tags: ['a', 'b'] }, expectOk: true, expected: false },
      { filter: sampleFlow.trigger.filter, ctx: bundle.triggerPayload, expectOk: true, expected: true },
    ];

    for (const fc of filterCases) {
      const tsFilter = previewFilter(fc.filter, fc.ctx, null);
      expect(tsFilter.ok, `TS filter mismatch for ${JSON.stringify(fc.filter)}`).toBe(fc.expectOk);
      if (fc.expectOk && tsFilter.ok) expect(tsFilter.matched).toBe(fc.expected);
      if (wasmKernel) {
        let rawWasmOk = false;
        let rawWasmVal = false;
        try {
          rawWasmVal = wasmKernel.evaluateFilter(fc.filter, fc.ctx);
          rawWasmOk = true;
        } catch {
          rawWasmOk = false;
        }
        let rawTsOk = false;
        let rawTsVal = false;
        try {
          rawTsVal = evaluateKernelFilter(fc.filter, fc.ctx);
          rawTsOk = true;
        } catch {
          rawTsOk = false;
        }
        expect(rawWasmOk, `Direct WASM filter ok mismatch for ${JSON.stringify(fc.filter)}`).toBe(rawTsOk);
        if (rawWasmOk) expect(rawWasmVal).toBe(rawTsVal);
      }
    }

    if (wasmBytes) {
      const evilHost = new NextRequest('http://evil.example/api/kernel-wasm', {
        headers: { host: 'evil.example' },
      });
      expect((await GET_KERNEL_WASM(evilHost)).status).toBe(403);

      const goodReq = new NextRequest('http://127.0.0.1:4102/api/kernel-wasm', {
        headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin' },
      });
      const routeRes = await GET_KERNEL_WASM(goodReq);
      expect(routeRes.status).toBe(200);
      expect(routeRes.headers.get('content-type')).toBe('application/wasm');
      expect(routeRes.headers.get('cache-control')).toBe('no-cache');
      const etag = routeRes.headers.get('etag');
      expect(etag).toMatch(/^"sha256:[0-9a-f]{64}"$/);

      const notModReq = new NextRequest('http://127.0.0.1:4102/api/kernel-wasm', {
        headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin', 'if-none-match': etag! },
      });
      expect((await GET_KERNEL_WASM(notModReq)).status).toBe(304);

      const expectedSha = createHash('sha256').update(wasmBytes).digest('hex');
      let calls = 0;
      globalThis.fetch = vi.fn(async () => {
        calls += 1;
        if (calls === 1) return new Response('busy', { status: 503 });
        return new Response(new Uint8Array(wasmBytes!), {
          status: 200,
          headers: { 'content-type': 'application/wasm', 'x-kernel-wasm-sha256': expectedSha },
        });
      }) as unknown as typeof fetch;

      expect(await loadBrowserWasmKernel('/api/kernel-wasm')).toBeNull();
      const [concurrentGood, concurrentWrongDigest] = await Promise.all([
        loadBrowserWasmKernel('/api/kernel-wasm', { expectedSha256: expectedSha }),
        loadBrowserWasmKernel('/api/kernel-wasm', { expectedSha256: '0'.repeat(64) }),
      ]);
      expect(concurrentGood).not.toBeNull();
      expect(concurrentWrongDigest).toBeNull();
      expect(calls).toBe(2);
      expect(await loadBrowserWasmKernel('/api/kernel-wasm', { expectedSha256: '0'.repeat(64) })).toBeNull();
      expect(await loadBrowserWasmKernel('/api/kernel-wasm', { expectedSha256: 'not-a-valid-hex-digest' })).toBeNull();

      const tampered = new Uint8Array(wasmBytes);
      tampered[tampered.length - 1] ^= 0xff;
      expect(await loadBrowserWasmKernel(tampered, { expectedSha256: expectedSha })).toBeNull();
    }

    const holdEnvelopePayload = buildHoldUntilPreviewPayload(
      { id: 'wait_paid', type: 'hold_until', eventName: 'order_paid', correlationKey: 'ord_9001' },
      { order_id: 'fallback' },
      {
        pinData: {
          wait_paid: {
            matched: true,
            eventName: 'order_paid',
            correlationKey: 'ord_9001',
            payload: { order_id: 'ord_9001', paid: true },
          },
        },
      },
    );
    expect(previewFilter({ op: 'eq', path: 'paid', value: true }, holdEnvelopePayload, wasmKernel)).toMatchObject({
      ok: true,
      matched: true,
    });
    expect(previewFilter({ op: 'eq', path: 'payload.order_id', value: 'ord_9001' }, holdEnvelopePayload, wasmKernel)).toMatchObject({
      ok: true,
      matched: true,
    });
  });

  it('exposes accurate approval outputs, custom Connect tool schemas, hold_until.filter contract, and Undo-synced filter drafts', () => {
    const paths = computeUpstreamPaths(sampleFlow, 'check_high_value', manifests, [], customConnectTools);
    expect(paths.some(p => p.path === 'steps.approve_step.output.decision')).toBe(true);
    expect(paths.some(p => p.path === 'steps.approve_step.output.warrant.actionId')).toBe(true);
    expect(paths.some(p => p.path === 'steps.approve_step.output.approved')).toBe(false);

    const scorePill = paths.find(p => p.path === 'steps.score_crm.output.score');
    expect(scorePill?.type).toBe('number');
    expect(scorePill?.sourceId).toBe('score_crm');

    const hyphenFlow: StudioFlow = {
      ...sampleFlow,
      pinData: {
        ...sampleFlow.pinData,
        load_order: { 'order-id': 'ord_hyphen_1' },
      },
    };
    const hyphenPaths = computeUpstreamPaths(hyphenFlow, 'check_high_value', manifests, [], customConnectTools);
    expect(hyphenPaths.some(p => p.path === 'steps.load_order.output.order-id')).toBe(true);

    expect(
      getOutputPortsForNode({ id: 'fork', type: 'parallel' }, ['branch_a', 'branch_b']),
    ).toEqual(['branch_a', 'branch_b']);
    expect(getOutputPortsForNode({ id: 'fork', type: 'parallel' }, [])).toEqual(['out']);
    expect(
      getOutputPortsForNode({ id: 'fork', type: 'parallel' }, [undefined as unknown as string, 'branch_a']),
    ).toEqual(['branch_a']);

    const clearedSteps: StudioRunStep[] = [
      { nodeId: 'load_order', attempt: 1, status: 'succeeded', output: { total_cents: 99999 } },
      { nodeId: 'load_order', attempt: 2, status: 'succeeded', outputCleared: true },
    ];
    const clearedFlow: StudioFlow = { ...sampleFlow, pinData: { on_order: sampleFlow.pinData!.on_order } };
    const clearedCtx = buildPreviewContext(clearedFlow, 'check_high_value', manifests, clearedSteps, customConnectTools);
    expect(clearedCtx.sources.load_order).toBe('schema');
    const clearedPaths = computeUpstreamPaths(clearedFlow, 'check_high_value', manifests, clearedSteps, customConnectTools);
    expect(clearedPaths.some(p => p.group === 'recorded' && p.sourceId === 'load_order')).toBe(false);

    expect(getFilterFieldKey({ type: 'hold_until' }, false)).toBe('filter');
    const holdPayload = buildHoldUntilPreviewPayload(
      { id: 'wait_ship', type: 'hold_until', eventName: 'shipment_delivered', correlationKey: { $expr: 'trigger.properties.order_id' } },
      { status: 'paid' },
      {
        context: { trigger: { properties: { order_id: 'ord_9001' } }, steps: {}, vars: {}, loop: {} },
        pinData: { wait_ship: { status: 'delivered' } },
      },
    );
    expect(holdPayload.correlationKey).toBe('ord_9001');
    expect(previewFilter({ op: 'eq', path: 'status', value: 'delivered' }, holdPayload, null)).toEqual({
      ok: true,
      matched: true,
      engine: 'ts',
    });

    const initialCondition = { op: 'gte', path: 'steps.load_order.output.total_cents', value: 50000 };
    const view1 = resolveFilterDraftView(initialCondition, undefined, false);
    const badEdit = applyFilterDraftEdit('{ bad json', view1.formatted, false);
    expect(badEdit.ok).toBe(false);
    const badAstEdit = applyFilterDraftEdit('{"op":"exists","path":"trigger.properties"}', view1.formatted, false);
    expect(badAstEdit.ok).toBe(false);
    const pending = derivePendingFilterDraftErrors(sampleFlow, { check_high_value: badEdit.entry });
    expect(pending.check_high_value).toBeTruthy();

    const undoneCondition = { op: 'gte', path: 'steps.load_order.output.total_cents', value: 10000 };
    const afterUndo = resolveFilterDraftView(undoneCondition, badEdit.entry, false);
    expect(afterUndo.error).toBe('');
    expect(afterUndo.raw).toContain('10000');
  });

  it('hardens single-tenant CSRF, preserves Retry-After, streams SSE with X-Accel-Buffering: no, and tracks attempt/EOF/unsubscribe/buffer caps', async () => {
    process.env.ARCHWAY_FLOWS_API_URL = 'http://127.0.0.1:4101';
    process.env.ARCHWAY_FLOWS_TOKEN = 'test-token';
    process.env.ARCHWAY_FLOWS_STUDIO_SINGLE_TENANT_PROXY = '1';

    const noCsrfPost = new NextRequest('http://127.0.0.1:4102/api/flows/v1/copilot/draft', {
      method: 'POST',
      headers: { host: '127.0.0.1:4102', 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'High-value order approval' }),
    });
    expect((await POST(noCsrfPost, { params: Promise.resolve({ path: ['v1', 'copilot', 'draft'] }) })).status).toBe(403);

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: false, error: 'too_many_streams' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '5' },
      }),
    ) as unknown as typeof fetch;
    const capReq = new NextRequest('http://127.0.0.1:4102/api/flows/v1/runs/r1/stream', {
      headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin' },
    });
    const capRes = await GET(capReq, { params: Promise.resolve({ path: ['v1', 'runs', 'r1', 'stream'] }) });
    expect(capRes.status).toBe(429);
    expect(capRes.headers.get('retry-after')).toBe('5');

    const encoder = new TextEncoder();
    const sseChunks = [
      'event: snapshot\ndata: {"run":{"id":"r1","flow_slug":"demo","status":"running"},"steps":[{"node_id":"step_a","attempt":1,"status":"failed","output_json":{"old":true}}]}\n\n',
      'event: step\ndata: {"node_id":"step_a","attempt":1,"status":"failed","output_cleared":true}\n\n',
      'event: step\ndata: {"node_id":"step_a","attempt":2,"status":"succeeded","duration_ms":12,"ledger_receipt_id":"rcpt_2"}\n\n',
    ];

    globalThis.fetch = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    }) as unknown as typeof fetch;

    const sseReq = new NextRequest('http://127.0.0.1:4102/api/flows/v1/runs/r1/stream', {
      headers: { host: '127.0.0.1:4102', 'sec-fetch-site': 'same-origin' },
    });
    const proxyRes = await GET(sseReq, { params: Promise.resolve({ path: ['v1', 'runs', 'r1', 'stream'] }) });
    expect(proxyRes.status).toBe(200);
    expect(proxyRes.headers.get('x-accel-buffering')).toBe('no');

    const steps: StudioRunStep[] = [];
    const doneReasons: string[] = [];
    const client = new FlowsApiClient({ baseUrl: '/api/flows', fetch: async () => proxyRes });
    await new Promise<void>(resolve => {
      client.streamRun('r1', {
        onStep: step => steps.push(step),
        onDone: reason => {
          doneReasons.push(reason);
          resolve();
        },
      });
    });
    expect(steps[0]?.attempt).toBe(1);
    expect(steps[0]?.outputCleared).toBe(true);
    expect(steps[1]?.attempt).toBe(2);
    expect(doneReasons).toEqual(['eof']);

    const combinedChunk = `${sseChunks[0]}${sseChunks[1]}`;
    const unsubSteps: StudioRunStep[] = [];
    const unsubClient = new FlowsApiClient({
      baseUrl: '/api/flows',
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(combinedChunk));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    await new Promise<void>(resolve => {
      let unsub: (() => void) | null = null;
      unsub = unsubClient.streamRun('r1', {
        onSnapshot: () => {
          unsub?.();
          setTimeout(resolve, 20);
        },
        onStep: step => unsubSteps.push(step),
      });
    });
    expect(unsubSteps).toHaveLength(0);

    const overflowClient = new FlowsApiClient({
      baseUrl: '/api/flows',
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${'x'.repeat(1_100_000)}`));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    const overflowErr = await new Promise<Error>(resolve => {
      overflowClient.streamRun('r1', { onError: resolve });
    });
    expect(overflowErr.message).toMatch(/buffer limit/i);

    const exactCapPayload = JSON.stringify({
      run: { id: 'r1', flow_slug: 'order-review-flow', status: 'running' },
      steps: [{ node_id: 'load_order', status: 'succeeded', attempt: 1, output_json: { pad: '' } }],
    });
    const exactPrefix = 'event: snapshot\r\ndata: ';
    const padLen = 1_048_576 - encoder.encode(exactPrefix + exactCapPayload).byteLength;
    const exactBlock = `${exactPrefix}${exactCapPayload.replace('"pad":""', `"pad":"${'a'.repeat(padLen)}"`)}`;
    expect(encoder.encode(exactBlock).byteLength).toBe(1_048_576);
    const crlfSplitSteps: StudioRunStep[] = [];
    const crlfSplitClient = new FlowsApiClient({
      baseUrl: '/api/flows',
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`${exactBlock}\r\n\r`));
              controller.enqueue(encoder.encode('\n'));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    const crlfSplitDone = await new Promise<string>((resolve, reject) => {
      crlfSplitClient.streamRun('r1', {
        onSnapshot: (_run, snapSteps) => crlfSplitSteps.push(...snapSteps),
        onDone: reason => resolve(reason),
        onError: err => reject(err),
      });
    });
    expect(crlfSplitDone).toBe('eof');
    expect(crlfSplitSteps).toHaveLength(1);

    const mixedSplitSteps: StudioRunStep[] = [];
    const mixedSplitClient = new FlowsApiClient({
      baseUrl: '/api/flows',
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`${exactBlock}\n\r`));
              controller.enqueue(encoder.encode('\n'));
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    const mixedSplitDone = await new Promise<string>((resolve, reject) => {
      mixedSplitClient.streamRun('r1', {
        onSnapshot: (_run, snapSteps) => mixedSplitSteps.push(...snapSteps),
        onDone: reason => resolve(reason),
        onError: err => reject(err),
      });
    });
    expect(mixedSplitDone).toBe('eof');
    expect(mixedSplitSteps).toHaveLength(1);
  });

  it('generates semantically valid zero-write drafts in standalone Studio Copilot mode and saves/publishes/simulates cleanly', async () => {
    const ds = createStandaloneDataSource();
    const existing = await ds.getFlow('commerce-high-value-order-hold');
    const draft = await ds.draftWithCopilot!({
      prompt: 'When a high-value order over $500 is created, look up the order, require Action Ledger approval, and hold fulfillment.',
      slug: existing.slug,
      currentFlow: existing,
    });
    expect(draft.ok).toBe(true);
    expect(draft.validation.ok).toBe(true);
    expect(draft.simulation.ok).toBe(true);
    expect(draft.simulation.executedExternalWrites).toBe(0);
    expect(draft.definition.nodes.some(node => node.tool === 'commerce_get_order')).toBe(true);
    expect(draft.definition.nodes.some(node => node.tool === 'commerce_hold_fulfillment')).toBe(true);
    const runStatus: StudioRun['status'] = draft.simulation.finalStatus;
    expect(runStatus).toBe('succeeded');

    await ds.saveDraft(draft.definition);
    await ds.setPinData!(existing.slug, 'removed_old_node_id', null);
    await ds.publishFlow(existing.slug);
    const simRun = await ds.simulateFlow(existing.slug);
    expect(simRun.status).toBe('succeeded');
    expect(simRun.executedExternalWrites).toBe(0);

    const loopFlow: StudioFlow = {
      ...sampleFlow,
      nodes: [
        { id: 'loop1', type: 'for_each', items: { $expr: 'trigger.properties.items' } },
        { id: 'after', type: 'noop' },
      ],
      edges: [{ from: 'on_order', port: 'out', to: 'loop1' }],
    };
    expect(
      isValidPortConnection({ source: 'loop1', sourceHandle: 'done', target: 'after', targetHandle: null }, loopFlow),
    ).toBe(true);
    expect(
      isValidPortConnection({ source: 'loop1', sourceHandle: 'body', target: 'after', targetHandle: null }, loopFlow),
    ).toBe(false);

    const strategyMergeFlow: StudioFlow = {
      ...sampleFlow,
      nodes: [
        { id: 'fork', type: 'parallel', branches: [{ name: 'a' }, { port: 'b' }] },
        { id: 'left', type: 'noop' },
        { id: 'right', type: 'noop' },
        { id: 'join', type: 'merge', strategy: 'wait_all_reachable' },
      ],
      edges: [
        { from: 'on_order', port: 'out', to: 'fork' },
        { from: 'fork', port: 'a', to: 'left' },
        { from: 'fork', port: 'b', to: 'right' },
        { from: 'left', port: 'out', to: 'join' },
        { from: 'right', port: 'out', to: 'join' },
      ],
    };
    expect(validateStudioFlow(strategyMergeFlow).ok).toBe(false);
    expect(
      validateStudioFlow({
        ...strategyMergeFlow,
        nodes: strategyMergeFlow.nodes.map(n => (n.id === 'join' ? { id: 'join', type: 'merge', mode: 'wait_all_reachable' } : n)),
      }).ok,
    ).toBe(true);

    let resolveCreateVersion!: (res: Response) => void;
    const createVersionPromise = new Promise<Response>(resolve => { resolveCreateVersion = resolve; });
    const simBodies: Array<Record<string, unknown>> = [];
    const raceClient = new FlowsApiClient({
      baseUrl: '/api',
      fetch: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url.endsWith('/flows') && method === 'GET') return Response.json({ flows: [{ slug: sampleFlow.slug }] });
        if (url.endsWith('/versions') && method === 'POST') return createVersionPromise;
        if (url.includes('/pin-data/') && method === 'PUT') return Response.json({ ok: true });
        if (url.endsWith('/simulate') && method === 'POST') {
          simBodies.push(JSON.parse(String(init?.body ?? '{}')));
          return Response.json({ finalStatus: 'succeeded', executedExternalWrites: 0, steps: [] });
        }
        return Response.json({});
      },
    });
    const raceDs = createApiDataSource(raceClient);
    const savePromise = raceDs.saveDraft({ ...sampleFlow, pinData: { load_order: { total_cents: 1000 } } });
    await raceDs.setPinData!(sampleFlow.slug, 'load_order', { total_cents: 99999 });
    await raceDs.publishFlow(sampleFlow.slug);
    resolveCreateVersion(Response.json({ id: 'v2', version_num: 2, content_sha256: 'def' }));
    const savedRace = await savePromise;
    expect(savedRace.pinData?.load_order).toEqual({ total_cents: 99999 });
    await raceDs.simulateFlow(sampleFlow.slug);
    expect((simBodies[0]?.pinData as Record<string, unknown> | undefined)?.load_order).toEqual({ total_cents: 99999 });
  });
});
