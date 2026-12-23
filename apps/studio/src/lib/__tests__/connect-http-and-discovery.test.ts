import { describe, expect, it } from 'vitest';
import { computeToolDigest, type PinnedConnectToolDescriptor } from '@archwayai/flows-extensions';
import {
  applyHttpAuthConfig,
  applyHttpPaginationConfig,
  computeLoopDepth,
  defaultHttpIdempotencyKeyForNode,
  extractHttpAuthConfig,
  extractHttpPaginationConfig,
  isDynamicHttpMethod,
} from '../http-node-config';
import {
  computeUpstreamPaths,
  filterCompatibleRecordedSteps,
  mergeLocalObservedSchemas,
} from '../upstream-schema';
import { buildPreviewContext } from '../wasm-preview';
import { buildStudioToolSchemas, validateStudioFlow } from '../validation';
import { fitCopilotConnectToolsToByteBudget, measureCopilotRequestBytes } from '../../components/CopilotPanel';
import { resolveWorkspaceConnectTools, selectCopilotConnectTools } from '../../components/FlowsStudioWorkspace';
import { resolveRunStepsSource } from '../../components/RunInspector';
import { createStandaloneDataSource } from '../standalone-catalog';
import type { ExtensionManifest, StudioFlow, StudioNode } from '../types';

describe('HTTP request auth and pagination config helpers', () => {
  it('writes canonical connect:$profile/$key and env:$NAME $secretRef headers without raw secrets', () => {
    const base: StudioNode = {
      id: 'call_api',
      type: 'http_request',
      method: 'GET',
      url: 'https://api.example.com/orders',
      headers: { Accept: 'application/json' },
    };
    const withConnect = applyHttpAuthConfig(
      base,
      { kind: 'connect', headerName: 'Authorization', prefix: 'Bearer ', key: 'stripe.api_key' },
      'store-primary',
    );
    expect(withConnect.headers).toEqual({
      Accept: 'application/json',
      Authorization: { $secretRef: 'connect:store-primary/stripe.api_key', prefix: 'Bearer ' },
    });
    expect(extractHttpAuthConfig(withConnect, 'store-primary')).toEqual({
      kind: 'connect',
      headerName: 'Authorization',
      prefix: 'Bearer ',
      key: 'stripe.api_key',
      configuredProfile: 'store-primary',
    });

    const mismatch = extractHttpAuthConfig(withConnect, 'other-profile');
    expect(mismatch.profileMismatch).toBe(true);
    expect(mismatch.configuredProfile).toBe('store-primary');

    const withSecondSecret: StudioNode = {
      ...withConnect,
      headers: {
        ...(withConnect.headers as Record<string, unknown>),
        'X-Webhook-Secret': { $secretRef: 'env:WEBHOOK_SIGNING_KEY' },
      },
    };
    const switchedToEnv = applyHttpAuthConfig(
      withSecondSecret,
      { kind: 'env', headerName: 'X-Api-Key', prefix: '', key: 'PARTNER_KEY' },
      'store-primary',
      'Authorization',
    );
    expect(switchedToEnv.headers).toEqual({
      Accept: 'application/json',
      'X-Api-Key': { $secretRef: 'env:PARTNER_KEY' },
      'X-Webhook-Secret': { $secretRef: 'env:WEBHOOK_SIGNING_KEY' },
    });
    expect(Object.keys(switchedToEnv.headers as Record<string, unknown>)).toEqual([
      'Accept',
      'X-Api-Key',
      'X-Webhook-Secret',
    ]);

    // Consecutive edit must keep modifying the primary auth header, never the sibling secret.
    const secondEdit = applyHttpAuthConfig(
      switchedToEnv,
      { kind: 'env', headerName: 'X-Partner-Token', prefix: 'Token ', key: 'PARTNER_KEY_2' },
      'store-primary',
      extractHttpAuthConfig(switchedToEnv, 'store-primary').headerName,
    );
    expect(Object.keys(secondEdit.headers as Record<string, unknown>)).toEqual([
      'Accept',
      'X-Partner-Token',
      'X-Webhook-Secret',
    ]);
    expect(secondEdit.headers).toEqual({
      Accept: 'application/json',
      'X-Partner-Token': { $secretRef: 'env:PARTNER_KEY_2', prefix: 'Token ' },
      'X-Webhook-Secret': { $secretRef: 'env:WEBHOOK_SIGNING_KEY' },
    });

    // Renaming auth header onto an existing sibling header (case-insensitive) must not overwrite the sibling.
    const colliding = applyHttpAuthConfig(
      secondEdit,
      { kind: 'env', headerName: 'x-webhook-secret', prefix: 'Bearer ', key: 'SHOULD_NOT_OVERWRITE' },
      'store-primary',
      'X-Partner-Token',
    );
    expect(colliding.headers).toEqual(secondEdit.headers);

    const cleared = applyHttpAuthConfig(
      secondEdit,
      { kind: 'none', headerName: 'X-Partner-Token', prefix: '', key: '' },
      'store-primary',
      'X-Partner-Token',
    );
    expect(cleared.headers).toEqual({
      Accept: 'application/json',
      'X-Webhook-Secret': { $secretRef: 'env:WEBHOOK_SIGNING_KEY' },
    });
  });

  it('normalizes legacy paginate boolean and writes structured link_header, json_cursor, and offset modes', () => {
    const legacy: StudioNode = { id: 'req', type: 'http_request', paginate: true };
    expect(extractHttpPaginationConfig(legacy)).toEqual({ mode: 'link_header' });

    const cursor = applyHttpPaginationConfig(legacy, {
      mode: 'json_cursor',
      cursorPath: 'meta.next_cursor',
      queryParam: 'cursor',
      maxPages: 8,
    });
    expect(cursor.paginate).toBeUndefined();
    expect(cursor.pagination).toEqual({
      mode: 'json_cursor',
      cursorPath: 'meta.next_cursor',
      queryParam: 'cursor',
      maxPages: 8,
    });

    const offset = applyHttpPaginationConfig(cursor, {
      mode: 'offset',
      offsetParam: 'offset',
      limitParam: 'limit',
      limit: 25,
      startOffset: 10,
      itemsPath: 'data',
      hasMorePath: 'has_more',
      maxPages: 25,
    });
    expect(offset.pagination).toEqual({
      mode: 'offset',
      offsetParam: 'offset',
      limitParam: 'limit',
      limit: 25,
      startOffset: 10,
      itemsPath: 'data',
      hasMorePath: 'has_more',
      maxPages: 10,
    });
    expect(extractHttpPaginationConfig(offset)).toEqual({
      mode: 'offset',
      offsetParam: 'offset',
      limitParam: 'limit',
      limit: 25,
      startOffset: 10,
      itemsPath: 'data',
      hasMorePath: 'has_more',
      maxPages: 10,
    });
  });
});

describe('Live Connect tool merging and observed output schema data pills', () => {
  it('merges live Connect tools ahead of curated fallback tools without duplicates', () => {
    const liveTool: PinnedConnectToolDescriptor = {
      name: 'shopify_get_order',
      title: 'Live Shopify Order',
      inputSchema: { type: 'object', properties: { order_id: { type: 'string' } } },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      schemaHash: 'sha256:' + 'b'.repeat(64),
    };
    const customOnly: PinnedConnectToolDescriptor = {
      name: 'erp_sync_inventory',
      title: 'ERP Sync Inventory',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      schemaHash: 'sha256:' + 'c'.repeat(64),
    };
    const merged = resolveWorkspaceConnectTools(undefined, [liveTool, customOnly]);
    expect(merged[0]?.name).toBe('shopify_get_order');
    expect(merged[0]?.title).toBe('Live Shopify Order');
    expect(merged.filter(t => t.name === 'shopify_get_order')).toHaveLength(1);
    expect(merged.some(t => t.name === 'erp_sync_inventory')).toBe(true);
    expect(merged.length).toBeGreaterThan(2);
  });

  it('populates typed data pills from observed schemas for untyped MCP tools and HTTP responses', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'observed-pills',
      title: 'Observed Pills',
      tenant: { connectProfileSlug: 'primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'untyped_mcp', type: 'connect_tool', tool: 'custom_erp_lookup', schemaHash: 'sha256:' + 'a'.repeat(64), args: {} },
        { id: 'fetch_http', type: 'http_request', method: 'GET', url: 'https://api.example.com/items' },
        { id: 'downstream', type: 'noop' },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'untyped_mcp' },
        { from: 'untyped_mcp', port: 'out', to: 'fetch_http' },
        { from: 'fetch_http', port: 'out', to: 'downstream' },
      ],
    };
    const observed = mergeLocalObservedSchemas(flow, [
      { nodeId: 'untyped_mcp', status: 'succeeded', output: { warehouse: { code: 'us-east', stock: 12 } } },
      { nodeId: 'fetch_http', status: 'succeeded', output: { status: 200, body: { cursor: 'abc', count: 5 } } },
    ]);
    const paths = computeUpstreamPaths(flow, 'downstream', [], [], [], observed);
    const typedPaths = paths.filter(p => p.group === 'typed').map(p => p.path);
    expect(typedPaths).toContain('steps.untyped_mcp.output.warehouse.code');
    expect(typedPaths).toContain('steps.untyped_mcp.output.warehouse.stock');
    expect(typedPaths).toContain('steps.fetch_http.output.status');
    expect(typedPaths).toContain('steps.fetch_http.output.body');
    expect(typedPaths).toContain('steps.fetch_http.output.body.cursor');
    expect(typedPaths).toContain('steps.fetch_http.output.body.count');

    const paginatedFlow: StudioFlow = {
      ...flow,
      nodes: flow.nodes.map(n =>
        n.id === 'fetch_http'
          ? { ...n, pagination: { mode: 'link_header', maxPages: 5 } }
          : n,
      ),
    };
    const paginatedBodyPill = computeUpstreamPaths(paginatedFlow, 'downstream', [], [], [], observed)
      .find(p => p.group === 'typed' && p.path === 'steps.fetch_http.output.body');
    expect(paginatedBodyPill?.type).toBe('array');

    const noDoubleCount = mergeLocalObservedSchemas(
      { ...flow, pinData: { untyped_mcp: { warehouse: { code: 'us-east', stock: 12 } } } },
      [{ nodeId: 'untyped_mcp', status: 'succeeded', output: { warehouse: { code: 'us-east', stock: 12 } } }],
      {
        byNodeId: {
          untyped_mcp: {
            schema: { type: 'object', properties: { warehouse: { type: 'object' } } },
            sampleCount: 2,
            sources: ['pinned', 'recorded'],
          },
        },
        byToolName: {},
      },
    );
    expect(noDoubleCount.byNodeId.untyped_mcp?.sampleCount).toBe(2);

    // Local observed schema merge must exclude $blobRef envelopes just like the API.
    const blobExcluded = mergeLocalObservedSchemas(
      { ...flow, pinData: { untyped_mcp: { $blobRef: { storageKey: 'b1', sha256: 'a'.repeat(64), bytes: 9999 } } } },
      [{ nodeId: 'untyped_mcp', status: 'succeeded', output: { $blobRef: { storageKey: 'b2', sha256: 'b'.repeat(64), bytes: 9999 } } }],
    );
    expect(blobExcluded.byNodeId.untyped_mcp).toBeUndefined();
    // Two nodes sharing the same tool must accumulate sampleCount across both nodes.
    const twoNodeFlow: StudioFlow = {
      ...flow,
      nodes: [
        { id: 'call_a', type: 'connect_tool', tool: 'shared_lookup', schemaHash: 'sha256:' + 'a'.repeat(64), sideEffects: 'none', args: {} },
        { id: 'call_b', type: 'connect_tool', tool: 'shared_lookup', schemaHash: 'sha256:' + 'a'.repeat(64), sideEffects: 'none', args: {} },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'call_a' },
        { from: 'call_a', port: 'out', to: 'call_b' },
      ],
    };
    const mergedTwo = mergeLocalObservedSchemas(twoNodeFlow, [
      { nodeId: 'call_a', status: 'succeeded', output: { id: 'a' } },
      { nodeId: 'call_b', status: 'succeeded', output: { id: 'b', extra: 1 } },
    ]);
    expect(mergedTwo.byToolName.shared_lookup?.sampleCount).toBe(2);
  });

  it('matches API unified tool annotation classification in buildStudioToolSchemas and bounds Copilot tools', () => {
    const schemas = buildStudioToolSchemas([
      // Live tool omitting annotations fails closed (readOnly: false, idempotent: false) matching Rust validate.rs and Worker connect.rs
      { name: 'shopify_get_order', inputSchema: { type: 'object' } },
      // Live tool with explicit readOnlyHint: true && destructiveHint: false is read-only & idempotent
      { name: 'custom_read', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: false } as never },
      // Custom tool with partial annotations fails closed for readOnly, allows idempotent when idempotentHint: true
      { name: 'custom_partial', inputSchema: { type: 'object' }, annotations: { idempotentHint: true } as never },
      // Custom tool marked non-idempotent + destructive
      { name: 'custom_nuke', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true } as never },
    ], { liveOnly: true });
    expect(schemas.get('shopify_get_order')?.readOnly).toBe(false);
    expect(schemas.get('shopify_get_order')?.idempotent).toBe(false);
    expect(schemas.get('custom_read')?.readOnly).toBe(true);
    expect(schemas.get('custom_read')?.idempotent).toBe(true);
    expect(schemas.get('custom_partial')?.readOnly).toBe(false);
    expect(schemas.get('custom_partial')?.idempotent).toBe(true);
    expect(schemas.get('custom_nuke')?.readOnly).toBe(false);
    expect(schemas.get('custom_nuke')?.idempotent).toBe(false);
    expect(schemas.has('stripe_create_refund')).toBe(false);

    // Copilot selection excludes partially-annotated/contradictory tools and caps at 100
    const manyTools: PinnedConnectToolDescriptor[] = [
      { name: 'partial_bad', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } as never },
      { name: 'extra_key_bad', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: 'Extra' } as never },
      { name: 'contra_bad', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true, destructiveHint: true, idempotentHint: false, openWorldHint: false } },
      ...Array.from({ length: 115 }, (_, i) => ({
        name: `ok_tool_${i}`,
        inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      })),
    ];
    const copilotSelected = selectCopilotConnectTools(manyTools);
    expect(copilotSelected).toHaveLength(100);
    expect(copilotSelected.some(t => t.name === 'partial_bad' || t.name === 'extra_key_bad' || t.name === 'contra_bad')).toBe(false);

    const largeTools: PinnedConnectToolDescriptor[] = Array.from({ length: 96 }, (_, i) => ({
      name: `big_tool_${i}`,
      description: 'x'.repeat(3000),
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }));
    const baseBudgetPayload = {
      prompt: 'Create a flow',
      slug: 'budget-flow',
      currentFlow: {
        schema: 'archway.flows.definition.v1',
        slug: 'budget-flow',
        title: 'Budget',
        trigger: { id: 'start', type: 'manual' },
        nodes: [{ id: 'done', type: 'noop' }],
        edges: [{ from: 'start', port: 'out', to: 'done' }],
      } as StudioFlow,
    };
    const fitted = fitCopilotConnectToolsToByteBudget(baseBudgetPayload, largeTools);
    expect(fitted.ok).toBe(true);
    if (fitted.ok) {
      expect(fitted.connectTools.length).toBeLessThan(largeTools.length);
      expect(fitted.connectTools.length).toBeGreaterThan(0);
      const serializedBytes = measureCopilotRequestBytes({
        ...baseBudgetPayload,
        connectTools: fitted.connectTools,
      });
      expect(serializedBytes).toBeLessThanOrEqual(240 * 1024);
    }

    // Multibyte UTF-8 base payload over 240 KiB fails before submission even with 0 connectTools
    const oversizedBasePayload = {
      ...baseBudgetPayload,
      currentFlow: {
        ...baseBudgetPayload.currentFlow,
        pinData: { done: { blob: '€'.repeat(85_000) } },
      },
    };
    const overResult = fitCopilotConnectToolsToByteBudget(oversizedBasePayload, []);
    expect(overResult.ok).toBe(false);
    expect(overResult.bytes).toBeGreaterThan(240 * 1024);

    // Just below 240 KiB multibyte UTF-8 base payload passes
    const nearLimitPayload = {
      ...baseBudgetPayload,
      currentFlow: {
        ...baseBudgetPayload.currentFlow,
        pinData: { done: { blob: '€'.repeat(78_000) } },
      },
    };
    const underResult = fitCopilotConnectToolsToByteBudget(nearLimitPayload, []);
    expect(underResult.ok).toBe(true);
    expect(underResult.bytes).toBeLessThanOrEqual(240 * 1024);
  });

  it('generates loop-aware HTTP idempotency keys and rejects loop-invariant or nested-loop-colliding keys', () => {
    const loopFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'order-batch',
      title: 'Order Batch',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'connections_event', eventName: 'batch_created' },
      nodes: [
        { id: 'top_post', type: 'http_request', method: 'POST', url: 'https://api.example.test/top', sideEffects: 'non_idempotent', idempotencyKey: { $expr: "concat('order-batch:top_post:', trigger.event_id)" } },
        { id: 'outer_loop', type: 'for_each', items: { $expr: 'trigger.properties.orders' } },
        { id: 'in_loop_post', type: 'http_request', method: 'POST', url: 'https://api.example.test/item', sideEffects: 'non_idempotent', idempotencyKey: { $expr: "concat('order-batch:in_loop_post:', trigger.event_id)" } },
        { id: 'after_post', type: 'http_request', method: 'POST', url: 'https://api.example.test/after', sideEffects: 'non_idempotent', idempotencyKey: { $expr: "concat('order-batch:after_post:', trigger.event_id)" } },
        { id: 'inner_loop', type: 'for_each', items: { $expr: 'loop.item.lines' } },
        { id: 'nested_post', type: 'http_request', method: 'POST', url: 'https://api.example.test/line', sideEffects: 'non_idempotent', idempotencyKey: { $expr: "concat('order-batch:nested_post:', trigger.event_id, ':', loop.index)" } },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'top_post' },
        { from: 'top_post', port: 'out', to: 'outer_loop' },
        { from: 'outer_loop', port: 'item', to: 'in_loop_post' },
        { from: 'outer_loop', port: 'after_loop', to: 'after_post' },
        { from: 'in_loop_post', port: 'out', to: 'inner_loop' },
        { from: 'inner_loop', port: 'item', to: 'nested_post' },
      ],
    };
    expect(computeLoopDepth(loopFlow, 'top_post')).toBe(0);
    expect(computeLoopDepth(loopFlow, 'after_post')).toBe(0);
    expect(computeLoopDepth(loopFlow, 'in_loop_post')).toBe(1);
    expect(computeLoopDepth(loopFlow, 'nested_post')).toBe(2);

    expect(defaultHttpIdempotencyKeyForNode(loopFlow, 'top_post')).toEqual({
      $expr: "concat('order-batch:top_post:', trigger.event_id)",
    });
    expect(defaultHttpIdempotencyKeyForNode(loopFlow, 'in_loop_post')).toEqual({
      $expr: "concat('order-batch:in_loop_post:', trigger.event_id, ':', loop.index)",
    });
    expect(defaultHttpIdempotencyKeyForNode(loopFlow, 'nested_post')).toBeUndefined();

    const invalid = validateStudioFlow(loopFlow);
    expect(invalid.ok).toBe(false);
    expect(invalid.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY')).toBe(true);
    expect(invalid.findings.some(f => f.rule === 'NESTED_LOOP_IDEMPOTENCY_KEY')).toBe(true);

    const fixedLoopFlow: StudioFlow = {
      ...loopFlow,
      nodes: loopFlow.nodes.map(node => {
        if (node.id === 'in_loop_post') {
          return { ...node, idempotencyKey: { $expr: "concat('order-batch:in_loop_post:', trigger.event_id, ':', loop.index)" } };
        }
        if (node.id === 'nested_post') {
          return { ...node, idempotencyKey: { $expr: "concat('order-batch:nested_post:', trigger.event_id, ':', loop.item.id)" } };
        }
        return node;
      }),
    };
    const fixed = validateStudioFlow(fixedLoopFlow);
    expect(fixed.findings.some(f => f.rule === 'LOOP_INVARIANT_IDEMPOTENCY_KEY' || f.rule === 'NESTED_LOOP_IDEMPOTENCY_KEY')).toBe(false);

    // Non-string profile slug never crashes auth helpers; dynamic HTTP method detected explicitly
    expect(() => extractHttpAuthConfig({ id: 'h', type: 'http_request', headers: { Authorization: { $secretRef: 'connect:primary/k' } } }, 12345)).not.toThrow();
    expect(isDynamicHttpMethod({ $expr: 'trigger.method' })).toBe(true);
    expect(isDynamicHttpMethod('GET')).toBe(false);
  });

  it('prefers live tool schemas over manifests, excludes simulated pin steps, and suppresses incompatible paginated HTTP descendants', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'schema-reconcile',
      title: 'Schema Reconcile',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'fetch_order', type: 'connect_tool', tool: 'commerce_get_order', schemaHash: 'sha256:' + 'e'.repeat(64), sideEffects: 'none', args: {} },
        { id: 'fetch_pages', type: 'http_request', method: 'GET', url: 'https://api.example.test/pages', sideEffects: 'none', pagination: { mode: 'link_header' } },
        { id: 'after', type: 'transform', output: {} },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'fetch_order' },
        { from: 'fetch_order', port: 'out', to: 'fetch_pages' },
        { from: 'fetch_pages', port: 'out', to: 'after' },
      ],
    };
    const fakeManifest = {
      appSlug: 'commerce',
      queries: [
        {
          toolOrOperation: 'commerce_get_order',
          outputSchema: { type: 'object', properties: { oldManifestField: { type: 'string' } } },
        },
      ],
    } as never;
    const liveTools: PinnedConnectToolDescriptor[] = [
      {
        name: 'commerce_get_order',
        schemaHash: 'sha256:' + 'e'.repeat(64),
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object', properties: { newLiveField: { type: 'string' } } },
      },
    ];
    // Simulated step marked usedPinData must not leak as recorded once pin is cleared
    const observed = mergeLocalObservedSchemas(flow, [
      { nodeId: 'fetch_order', status: 'succeeded', usedPinData: true, output: { stalePinnedLeak: 1 } },
      { nodeId: 'fetch_pages', status: 'succeeded', output: { status: 200, headers: {}, body: { oldField: 'stale' }, trace: {} } },
    ]);
    expect(observed.byNodeId.fetch_order).toBeUndefined();
    const paths = computeUpstreamPaths(flow, 'after', [fakeManifest], [
      { nodeId: 'fetch_order', status: 'succeeded', usedPinData: true, output: { stalePinnedLeak: 1 } },
      { nodeId: 'fetch_pages', status: 'succeeded', output: { status: 200, headers: {}, body: { oldField: 'stale' }, trace: {} } },
    ], liveTools, observed);
    expect(paths.some(p => p.path === 'steps.fetch_order.output.newLiveField')).toBe(true);
    expect(paths.some(p => p.path === 'steps.fetch_order.output.oldManifestField')).toBe(false);
    expect(paths.some(p => p.path === 'steps.fetch_order.output.stalePinnedLeak')).toBe(false);
    expect(paths.some(p => p.path === 'steps.fetch_pages.output.body' && p.type === 'array')).toBe(true);
    expect(paths.some(p => p.path === 'steps.fetch_pages.output.body.oldField')).toBe(false);
  });

  it('falls back to observed schemas for empty MCP outputSchema and refines non-paginated HTTP body type', () => {
    const flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'empty-schema-fallback',
      title: 'Empty Schema Fallback',
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'fetch_erp', type: 'connect_tool', tool: 'erp_empty_out', schemaHash: 'sha256:' + 'a'.repeat(64), sideEffects: 'none', args: {} },
        { id: 'fetch_http', type: 'http_request', method: 'GET', url: 'https://api.example.test/list', sideEffects: 'none' },
        { id: 'after', type: 'transform', output: {} },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'fetch_erp' },
        { from: 'fetch_erp', port: 'out', to: 'fetch_http' },
        { from: 'fetch_http', port: 'out', to: 'after' },
      ],
    };
    const emptyOutputTools: PinnedConnectToolDescriptor[] = [
      { name: 'erp_empty_out', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } },
    ];
    const observed = mergeLocalObservedSchemas(flow, [
      { nodeId: 'fetch_erp', status: 'succeeded', output: { amount: 125 } },
      { nodeId: 'fetch_http', status: 'succeeded', output: { status: 200, headers: {}, body: [{ id: '1' }], trace: {} } },
    ]);
    const paths = computeUpstreamPaths(flow, 'after', [], [], emptyOutputTools, observed);
    expect(paths.some(p => p.path === 'steps.fetch_erp.output.amount' && p.group === 'typed')).toBe(true);
    const httpBodyPath = paths.find(p => p.path === 'steps.fetch_http.output.body' && p.group === 'typed');
    expect(httpBodyPath?.type).toBe('array');
  });

  it('matches Rust canonical tool_digest for unannotated tools with untrimmed descriptions', () => {
    const tool: PinnedConnectToolDescriptor = {
      name: 'plain_lookup',
      description: '  Keep leading and trailing whitespace  ',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    };
    // Exact SHA-256 of canonical JSON:
    // {"description":"  Keep leading and trailing whitespace  ","inputSchema":{"properties":{"id":{"type":"string"}},"type":"object"},"name":"plain_lookup"}
    expect(computeToolDigest(tool)).toBe(
      'sha256:4024f2b3f31425b37019f4b0efae1843db554cef52d8bda9f0b355e5c69db3d2',
    );
  });

  it('does not inherit stale manifest outputSchema in poll or preview paths when live descriptor digest differs, and defaults offset itemsPath', () => {
    const manifest = {
      schema: 'archway.flow-extension.v1',
      title: 'Test',
      description: 'Test extension',
      appSlug: 'test',
      version: '1.0.0',
      triggers: [],
      queries: [
        {
          id: 'q_items',
          title: 'List Items',
          description: 'List items',
          connectToolName: 'test.list_items',
          toolOrOperation: 'test.list_items',
          schemaHash: 'sha256:' + '1'.repeat(64),
          inputSchema: { type: 'object', properties: {} },
          outputSchema: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: { type: 'object', properties: { staleKey: { type: 'string' } } },
              },
              staleTop: { type: 'string' },
            },
          },
        },
      ],
      actions: [],
      pickers: [],
    } as unknown as ExtensionManifest;
    const liveWithoutOutput: PinnedConnectToolDescriptor[] = [
      {
        name: 'test.list_items',
        schemaHash: 'sha256:' + '2'.repeat(64),
        inputSchema: { type: 'object', properties: { limit: { type: 'integer' } } },
      },
    ];
    const pollFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'poll-stale',
      title: 'Poll Stale',
      tenant: { connectProfileSlug: 'primary' },
      trigger: {
        id: 'start',
        type: 'poll',
        intervalSec: 60,
        itemsPath: 'items',
        dedupeKeyPath: 'id',
        source: { kind: 'connect_tool', tool: 'test.list_items', schemaHash: 'sha256:' + '2'.repeat(64) },
      },
      nodes: [
        { id: 'lookup', type: 'query', tool: 'test.list_items', schemaHash: 'sha256:' + '2'.repeat(64), args: {} },
        { id: 'next', type: 'transform', output: {} },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'lookup' },
        { from: 'lookup', port: 'out', to: 'next' },
      ],
    };
    const paths = computeUpstreamPaths(pollFlow, 'next', [manifest], [], liveWithoutOutput);
    expect(paths.some(p => p.path === 'trigger.staleKey')).toBe(false);
    expect(paths.some(p => p.path === 'steps.lookup.output.staleTop')).toBe(false);

    const preview = buildPreviewContext(pollFlow, 'next', [manifest], [], liveWithoutOutput);
    expect((preview.context.steps as Record<string, unknown>).lookup).toBeUndefined();

    // When discovery has no candidates, mismatched pinned digest must NOT inherit manifest outputSchema
    const offlineMismatchPaths = computeUpstreamPaths(pollFlow, 'next', [manifest], [], []);
    expect(offlineMismatchPaths.some(p => p.path === 'trigger.staleKey')).toBe(false);
    expect(offlineMismatchPaths.some(p => p.path === 'steps.lookup.output.staleTop')).toBe(false);
    const offlineMismatchPreview = buildPreviewContext(pollFlow, 'next', [manifest], [], []);
    expect((offlineMismatchPreview.context.steps as Record<string, unknown>).lookup).toBeUndefined();

    // Matching pinned digest still resolves manifest outputSchema when discovery is unavailable
    const matchingPinFlow: StudioFlow = {
      ...pollFlow,
      trigger: {
        ...pollFlow.trigger,
        source: { kind: 'connect_tool', tool: 'test.list_items', schemaHash: 'sha256:' + '1'.repeat(64) },
      },
      nodes: [
        { id: 'lookup', type: 'query', tool: 'test.list_items', schemaHash: 'sha256:' + '1'.repeat(64), args: {} },
        { id: 'next', type: 'transform', output: {} },
      ],
    };
    const offlineMatchPaths = computeUpstreamPaths(matchingPinFlow, 'next', [manifest], [], []);
    expect(offlineMatchPaths.some(p => p.path === 'trigger.staleKey')).toBe(true);
    expect(offlineMatchPaths.some(p => p.path === 'steps.lookup.output.staleTop')).toBe(true);
    const offlineMatchPreview = buildPreviewContext(matchingPinFlow, 'next', [manifest], [], []);
    expect((offlineMatchPreview.context.steps as Record<string, unknown>).lookup).toBeDefined();

    // Offset pagination unconditionally defaults itemsPath even when hasMorePath is set
    const offsetNode = applyHttpPaginationConfig(
      { id: 'get_pages', type: 'http_request', method: 'GET', url: 'https://api.example.test/items' },
      { mode: 'offset', offsetParam: 'offset', limit: 25, itemsPath: '', hasMorePath: 'has_more' },
    );
    expect((offsetNode.pagination as Record<string, unknown>).itemsPath).toBe('items');
    expect((offsetNode.pagination as Record<string, unknown>).hasMorePath).toBe('has_more');
  });

  it('preserves simulated step provenance when reopening a simulation in Runs', async () => {
    const ds = createStandaloneDataSource();
    const simFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'sim-runs-provenance',
      title: 'Sim Runs Provenance',
      tenant: { connectProfileSlug: 'store-primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'shape', type: 'transform', output: { syntheticField: 'from-sim' } }],
      edges: [{ from: 'start', port: 'out', to: 'shape' }],
    };
    await ds.saveDraft(simFlow);
    const simRun = await ds.simulateFlow(simFlow.slug);
    const runs = await ds.listRuns({ flow: simFlow.slug });
    const reopened = runs.find(item => item.id === simRun.id);
    expect(reopened?.dryRun).toBe(true);
    expect(resolveRunStepsSource(reopened)).toBe('simulated');
    expect(resolveRunStepsSource({ dryRun: false })).toBe('recorded');
    expect(resolveRunStepsSource({ dryRun: false, isEmbeddedChild: true })).toBe('simulated');
    expect(resolveRunStepsSource(undefined)).toBe('recorded');
  });

  it('rejects mismatched live/built-in descriptor pins and isolates repurposed node observations', () => {
    const digestA = 'sha256:' + 'a'.repeat(64);
    const digestB = 'sha256:' + 'b'.repeat(64);
    const mismatchedLive: PinnedConnectToolDescriptor[] = [
      {
        name: 'crm.get_contact',
        schemaHash: digestB,
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object', properties: { exclusiveToB: { type: 'string' } } },
      },
    ];
    const pinnedToAFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'pin-mismatch-live',
      title: 'Pin Mismatch Live',
      tenant: { connectProfileSlug: 'primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'lookup', type: 'connect_tool', tool: 'crm.get_contact', schemaHash: digestA, sideEffects: 'none', args: {} },
        { id: 'next', type: 'transform', output: {} },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'lookup' },
        { from: 'lookup', port: 'out', to: 'next' },
      ],
    };
    const mismatchPaths = computeUpstreamPaths(pinnedToAFlow, 'next', [], [], mismatchedLive);
    expect(mismatchPaths.some(p => p.path === 'steps.lookup.output.exclusiveToB')).toBe(false);
    const mismatchPreview = buildPreviewContext(pinnedToAFlow, 'next', [], [], mismatchedLive);
    expect((mismatchPreview.context.steps as Record<string, unknown>).lookup).toBeUndefined();

    // Repurposing node "lookup" from old_tool to new_tool must not attribute old recorded steps to new_tool or lookup
    const baselineFlow: StudioFlow = {
      ...pinnedToAFlow,
      nodes: [
        { id: 'lookup', type: 'connect_tool', tool: 'old_tool', schemaHash: digestA, sideEffects: 'none', args: {} },
        { id: 'next', type: 'transform', output: {} },
      ],
    };
    const editedFlow: StudioFlow = {
      ...pinnedToAFlow,
      nodes: [
        { id: 'lookup', type: 'connect_tool', tool: 'new_tool', schemaHash: digestB, sideEffects: 'none', args: {} },
        { id: 'next', type: 'transform', output: {} },
      ],
    };
    const oldRecordedSteps = [{ nodeId: 'lookup', status: 'succeeded', output: { oldOnly: 'stale' } }];
    const serverObs = {
      flowVersionId: 'ver_1',
      connectProfileSlug: 'primary',
      nodeMetadata: { lookup: { type: 'connect_tool', tool: 'old_tool', schemaHash: digestA } },
      byNodeId: {
        lookup: {
          schema: { type: 'object', properties: { oldOnly: { type: 'string' } } },
          sampleCount: 1,
          sources: ['recorded' as const],
        },
      },
      byToolName: {
        old_tool: {
          schema: { type: 'object', properties: { oldOnly: { type: 'string' } } },
          sampleCount: 1,
          sources: ['recorded' as const],
        },
      },
    };
    const filteredSteps = filterCompatibleRecordedSteps(editedFlow, oldRecordedSteps, {
      baselineFlow,
      serverObserved: serverObs,
      runFlowVersionId: 'ver_1',
      currentFlowVersionId: 'ver_1',
    });
    expect(filteredSteps).toHaveLength(0);
    const merged = mergeLocalObservedSchemas(editedFlow, oldRecordedSteps, serverObs, {
      baselineFlow,
      runFlowVersionId: 'ver_1',
      currentFlowVersionId: 'ver_1',
    });
    expect(merged.byNodeId.lookup).toBeUndefined();
    expect(merged.byToolName.new_tool).toBeUndefined();
    const editedPaths = computeUpstreamPaths(editedFlow, 'next', [], filteredSteps, [], merged);
    expect(editedPaths.some(p => p.path === 'steps.lookup.output.oldOnly')).toBe(false);

    // Server observation from v1 rejected in v2 editor, and recorded steps rejected on server profile mismatch
    const v1ObsInV2 = mergeLocalObservedSchemas(baselineFlow, [], serverObs, {
      baselineFlow,
      currentFlowVersionId: 'ver_2',
    });
    expect(v1ObsInV2.byNodeId.lookup).toBeUndefined();
    const mismatchProfileSteps = filterCompatibleRecordedSteps(baselineFlow, oldRecordedSteps, {
      serverObserved: { ...serverObs, connectProfileSlug: 'other-profile' },
    });
    expect(mismatchProfileSteps).toHaveLength(0);

    // Two query nodes with same tool name and different schema hashes never cross-contaminate observations
    const splitHashFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'split-hash-obs',
      title: 'Split Hash Obs',
      tenant: { connectProfileSlug: 'primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'q_a', type: 'query', tool: 'shared_tool', schemaHash: digestA, sideEffects: 'none', args: {} },
        { id: 'q_b', type: 'query', tool: 'shared_tool', schemaHash: digestB, sideEffects: 'none', args: {} },
        { id: 'after', type: 'transform', output: {} },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'q_a' },
        { from: 'q_a', port: 'out', to: 'q_b' },
        { from: 'q_b', port: 'out', to: 'after' },
      ],
    };
    const splitSteps = [{ nodeId: 'q_a', status: 'succeeded', output: { onlyInDigestA: 123 } }];
    const splitMerged = mergeLocalObservedSchemas(splitHashFlow, splitSteps);
    expect(splitMerged.byNodeId.q_a).toBeDefined();
    expect(splitMerged.byNodeId.q_b).toBeUndefined();
    const splitPaths = computeUpstreamPaths(splitHashFlow, 'after', [], splitSteps, [], splitMerged);
    expect(splitPaths.some(p => p.path === 'steps.q_a.output.onlyInDigestA')).toBe(true);
    expect(splitPaths.some(p => p.path === 'steps.q_b.output.onlyInDigestA')).toBe(false);

    // Server observations drop HTTP node schemas when method changes from GET to POST
    const editedPostFlow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'http-method-edit',
      title: 'HTTP Method Edit',
      tenant: { connectProfileSlug: 'primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'req', type: 'http_request', method: 'POST', url: 'https://api.example.test/orders', sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.id' } },
        { id: 'after', type: 'transform', output: {} },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'req' },
        { from: 'req', port: 'out', to: 'after' },
      ],
    };
    const getServerObs = {
      flowVersionId: 'ver_1',
      connectProfileSlug: 'primary',
      nodeMetadata: { req: { type: 'http_request', method: 'GET', paginationMode: 'none' } },
      byNodeId: {
        req: {
          schema: { type: 'object', properties: { body: { type: 'object', properties: { order_id: { type: 'string' } } } } },
          sampleCount: 1,
          sources: ['recorded' as const],
        },
      },
      byToolName: {},
    };
    const mergedAfterMethodEdit = mergeLocalObservedSchemas(editedPostFlow, [], getServerObs, {
      currentFlowVersionId: 'ver_1',
    });
    expect(mergedAfterMethodEdit.byNodeId.req).toBeUndefined();

    // Dynamic expression HTTP method drops observation on edit to POST, retains on cloned identical expression
    const dynamicMethodServerObs = {
      ...getServerObs,
      nodeMetadata: { req: { type: 'http_request', method: { $expr: 'trigger.method' }, url: 'https://api.example.test/orders', paginationMode: 'none' } },
    };
    expect(
      mergeLocalObservedSchemas(editedPostFlow, [], dynamicMethodServerObs, { currentFlowVersionId: 'ver_1' }).byNodeId.req,
    ).toBeUndefined();
    const clonedDynamicFlow: StudioFlow = {
      ...editedPostFlow,
      nodes: [
        { id: 'req', type: 'http_request', method: { $expr: 'trigger.method' }, url: 'https://api.example.test/orders', sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.id' } },
        { id: 'after', type: 'transform', output: {} },
      ],
    };
    const dynSteps = [{ nodeId: 'req', status: 'succeeded', output: { body: { order_id: 'ord-1' } } }];
    expect(
      filterCompatibleRecordedSteps(clonedDynamicFlow, dynSteps, { baselineFlow: structuredClone(clonedDynamicFlow) }),
    ).toHaveLength(1);
    expect(
      mergeLocalObservedSchemas(clonedDynamicFlow, [], dynamicMethodServerObs, { currentFlowVersionId: 'ver_1' }).byNodeId.req,
    ).toBeDefined();

    // Endpoint URL-only change drops stale HTTP observations (both server and local baseline)
    const urlServerObs = {
      ...getServerObs,
      nodeMetadata: {
        req: {
          type: 'http_request',
          method: 'POST',
          paginationMode: 'none',
          url: 'https://api.example.test/orders',
        },
      },
    };
    const editedUrlFlow: StudioFlow = {
      ...editedPostFlow,
      nodes: [
        { id: 'req', type: 'http_request', method: 'POST', url: 'https://api.example.test/invoices', sideEffects: 'non_idempotent', idempotencyKey: { $expr: 'trigger.id' } },
        { id: 'after', type: 'transform', output: {} },
      ],
    };
    expect(
      mergeLocalObservedSchemas(editedUrlFlow, [], urlServerObs, { currentFlowVersionId: 'ver_1' }).byNodeId.req,
    ).toBeUndefined();
    expect(
      filterCompatibleRecordedSteps(editedUrlFlow, dynSteps, { baselineFlow: editedPostFlow }),
    ).toHaveLength(0);
    expect(
      mergeLocalObservedSchemas(editedPostFlow, [], urlServerObs, { currentFlowVersionId: 'ver_1' }).byNodeId.req,
    ).toBeDefined();

    // Unchanged baseline HTTP pinData is suppressed after URL change across observed schemas, field picker, and preview
    const pinnedOldUrlFlow: StudioFlow = {
      ...editedPostFlow,
      pinData: { req: { status: 200, body: { oldOrderField: 'stale' } } },
    };
    const editedUrlWithOldPin: StudioFlow = {
      ...editedUrlFlow,
      pinData: { req: { status: 200, body: { oldOrderField: 'stale' } } },
    };
    const stalePinObserved = mergeLocalObservedSchemas(editedUrlWithOldPin, [], urlServerObs, {
      baselineFlow: pinnedOldUrlFlow,
      currentFlowVersionId: 'ver_1',
    });
    expect(stalePinObserved.byNodeId.req).toBeUndefined();
    expect(stalePinObserved.suppressedPinNodeIds).toContain('req');
    const stalePickerPaths = computeUpstreamPaths(editedUrlWithOldPin, 'after', [], [], [], stalePinObserved);
    expect(stalePickerPaths.some(p => p.path.includes('oldOrderField'))).toBe(false);
    const stalePreview = buildPreviewContext(editedUrlWithOldPin, 'after', [], [], [], stalePinObserved);
    expect((stalePreview.context.steps as Record<string, unknown>).req).toBeUndefined();

    const editedUrlWithFreshPin: StudioFlow = {
      ...editedUrlFlow,
      pinData: { req: { status: 200, body: { invoiceId: 'inv-1' } } },
    };
    const freshPinObserved = mergeLocalObservedSchemas(editedUrlWithFreshPin, [], urlServerObs, {
      baselineFlow: pinnedOldUrlFlow,
      currentFlowVersionId: 'ver_1',
    });
    expect(freshPinObserved.byNodeId.req).toBeDefined();
    const freshPickerPaths = computeUpstreamPaths(editedUrlWithFreshPin, 'after', [], [], [], freshPinObserved);
    expect(freshPickerPaths.some(p => p.path.includes('invoiceId'))).toBe(true);
  });

  it('clears stale session draft on explicit rollback publish while preserving concurrent newer drafts', async () => {
    const v1Flow: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'rollback-flow',
      title: 'Rollback Flow v1',
      tenant: { connectProfileSlug: 'primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [{ id: 'done', type: 'noop' }],
      edges: [{ from: 'start', port: 'out', to: 'done' }],
    };
    const v2Flow: StudioFlow = { ...v1Flow, title: 'Rollback Flow v2' };
    let activeVersionId = 'ver_1';
    let serverReadbacks = 0;
    const { createApiDataSource, FlowsApiClient } = await import('../api-client');
    const ds = createApiDataSource(
      new FlowsApiClient({
        baseUrl: 'http://127.0.0.1:4101',
        fetch: async (input, init) => {
          const url = String(input);
          const method = init?.method ?? 'GET';
          if (url.endsWith('/v1/flows') && method === 'GET') {
            return new Response(JSON.stringify({ flows: [{ slug: 'rollback-flow', title: 'Rollback Flow' }] }), { status: 200 });
          }
          if (url.endsWith('/v1/flows/rollback-flow/versions') && method === 'POST') {
            return new Response(JSON.stringify({ id: 'ver_2' }), { status: 201 });
          }
          if (url.endsWith('/v1/flows/rollback-flow/publish') && method === 'POST') {
            const body = JSON.parse(String(init?.body ?? '{}')) as { flow_version_id?: string };
            activeVersionId = body.flow_version_id ?? 'ver_1';
            return new Response(JSON.stringify({ ok: true, flow_version_id: activeVersionId }), { status: 200 });
          }
          if (url.endsWith('/v1/flows/rollback-flow') && method === 'GET') {
            serverReadbacks += 1;
            return new Response(
              JSON.stringify({
                slug: 'rollback-flow',
                active_version_id: activeVersionId,
                definition: activeVersionId === 'ver_1' ? v1Flow : v2Flow,
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      }),
    );
    await ds.saveDraft(v2Flow);
    expect(ds.getLoadedVersionId?.('rollback-flow')).toBe('ver_2');
    await ds.publishFlow('rollback-flow', 'ver_1');
    const reloaded = await ds.getFlow('rollback-flow');
    expect(reloaded.title).toBe('Rollback Flow v1');
    expect(ds.getLoadedVersionId?.('rollback-flow')).toBe('ver_1');
    expect(serverReadbacks).toBe(1);
  });

  it('prunes suppressed stale HTTP pins before saving so they do not resurface on the new baseline', async () => {
    const { pruneSuppressedFlowPins } = await import('../upstream-schema');
    const baseline: StudioFlow = {
      schema: 'archway.flows.definition.v1',
      slug: 'prune-pin-flow',
      title: 'Prune Pin Flow',
      tenant: { connectProfileSlug: 'primary' },
      trigger: { id: 'start', type: 'manual' },
      nodes: [
        { id: 'req', type: 'http_request', method: 'GET', url: 'https://api.example.test/v1/old' },
        { id: 'after', type: 'transform', output: {} },
      ],
      edges: [
        { from: 'start', port: 'out', to: 'req' },
        { from: 'req', port: 'out', to: 'after' },
      ],
      pinData: { req: { oldOnlyField: 'stale' } },
    };
    const edited: StudioFlow = {
      ...baseline,
      nodes: [
        { id: 'req', type: 'http_request', method: 'GET', url: 'https://api.example.test/v2/new' },
        { id: 'after', type: 'transform', output: {} },
      ],
    };
    const mergedBeforeSave = mergeLocalObservedSchemas(edited, [], null, { baselineFlow: baseline });
    expect(mergedBeforeSave.suppressedPinNodeIds).toContain('req');
    const pruned = pruneSuppressedFlowPins(edited, mergedBeforeSave.suppressedPinNodeIds);
    expect(pruned.pinData).toBeUndefined();
    const mergedAfterSave = mergeLocalObservedSchemas(pruned, [], null, { baselineFlow: pruned });
    expect(mergedAfterSave.byNodeId.req).toBeUndefined();
    const pathsAfterSave = computeUpstreamPaths(pruned, 'after', [], [], [], mergedAfterSave);
    expect(pathsAfterSave.some(p => p.path.includes('oldOnlyField'))).toBe(false);

    // Newly pinned HTTP node identity invalidates immediately when URL, $expr URL, or pagination options change
    const { captureNodeObservationIdentity, nodeIdentityMatches } = await import('../upstream-schema');
    const pinIdentity = captureNodeObservationIdentity(baseline.nodes[0]!);
    expect(nodeIdentityMatches(baseline.nodes[0]!, pinIdentity)).toBe(true);
    expect(nodeIdentityMatches(edited.nodes[0]!, pinIdentity)).toBe(false);

    const exprUrlNode = {
      id: 'expr_req',
      type: 'http_request',
      method: { $expr: 'trigger.method' },
      url: { $expr: 'trigger.url' },
      pagination: { mode: 'link_header', maxPages: 2 },
    };
    const exprIdentity = captureNodeObservationIdentity(exprUrlNode);
    // Unchanged $expr node (even with title edit) keeps its pin
    expect(nodeIdentityMatches({ ...exprUrlNode, title: 'Renamed' }, exprIdentity)).toBe(true);
    // Changing $expr URL invalidates
    expect(
      nodeIdentityMatches({ ...exprUrlNode, url: { $expr: 'trigger.otherUrl' } }, exprIdentity),
    ).toBe(false);
    // Changing maxPages invalidates
    expect(
      nodeIdentityMatches({ ...exprUrlNode, pagination: { mode: 'link_header', maxPages: 7 } }, exprIdentity),
    ).toBe(false);
  });
});
